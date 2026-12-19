// Competition room logic with no Cloudflare dependencies, so it can be unit tested.
// The Durable Object in worker.ts stores and loads this state and handles the sockets.
//
// Teams: in a solo competition (teamSize 1) every player has a factory of their own,
// keyed by the player id. In a team competition the room has a fixed set of teams,
// each with one shared factory keyed by the team id; every member acts on it.
//
// Time model: the room clock starts when the host presses Start. Tick n of every
// player's factory happens at startedAt + n * TICK_MS. A player's factory is only
// simulated when needed (an action arrives, or the leaderboard is refreshed), so an
// idle room costs nothing. All players use the same map and random seed.

import {
  DEFAULT_DATA, STARTER_MAP, applyAction, createGame, kpis, startAtTier, step, withExpansion,
  type Action, type ExpansionLayout, type GameState,
} from '../src/engine';
import type { MapDef } from '../src/engine/map';
import {
  missionDelivered, MIN_GOOD_SALES, CODE_ALPHABET, MAX_PLAYERS, TEAM_CODE_LENGTH, TICK_MS, normaliseTeamCode, validName,
  type BoardRow, type DeliveryMission, type RoomInfo, type RoomStatus, type TeamInfo,
} from '../src/shared/protocol';

const data = DEFAULT_DATA;
export const MAPS: Record<string, MapDef> = { [STARTER_MAP.id]: STARTER_MAP };

export interface RoomMeta {
  scenario?: RoomInfo['scenario'];
  assistance?: RoomInfo['assistance'];
  campaignCode?: string;
  teamOffset?: number;
  /** An early end fences actions here until all heats agree on the common cutoff. */
  frozenAt?: number;
  code: string;
  title: string;
  hostKey: string;
  mapId: string;
  durationSec: number;
  mission?: DeliveryMission;
  scoring?: RoomInfo['scoring'];
  status: RoomStatus;
  createdAt: number;
  startedAt: number;
  pausedAt?: number;
  clockRevision?: number;
  endedAt: number;
  seed: number;
  /** Players per team; 1 (or missing, in rooms made before teams) is a solo competition. */
  teamSize?: number;
  teamCount?: number;
  lobbyPick?: boolean;
  /** Players buy extra floor areas; missing (rooms made before expansion) opens the whole map. */
  expansion?: boolean;
  /** Tier every factory starts at; missing means 1. */
  startTier?: number;
  /** Highest unlockable tier. Missing allows all tiers. */
  maxTier?: number;
  /** How the host divided the floors for expansion; missing uses the map's own layout. */
  layout?: ExpansionLayout;
  /** Defect rate of every processing machine; missing (rooms made before it) means no defects. */
  defectRate?: number;
  /** Credit for materials below zero cash; missing (rooms made before it) means none. */
  creditLimit?: number;
}

export interface PlayerRec {
  campaignReceipt?: string;
  id: string;
  name: string;
  token: string;
  joinedAt: number;
  /** Team id in a team competition; null while unassigned. Unused in a solo competition. */
  team?: string | null;
}

export interface TeamRec {
  id: string;
  no: number;
  code: string;
  /** The members said the team is complete: no auto-placement, team-code joins or late joiners. */
  complete?: boolean;
}

/** Actions may name a tick this far ahead of the server clock (client clock skew). */
const FUTURE_SLACK_TICKS = 20;
/** The leaderboard refresh stops this far behind the clock, so actions in flight still land on time. */
export const BOARD_LAG_TICKS = 20;

export function randomId(len = 16): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(bytes, (b) => abc[b % abc.length]).join('');
}

function randomCode(len: number): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

interface CompetitionFactory extends GameState {
  /** Stored alongside the engine state so a reload restores the first finish and its deliveries together. */
  missionFinishTick?: number;
}

/** Negative means a ranks ahead. Equal scores share a rank regardless of display order. */
function compareMission(a: NonNullable<BoardRow['mission']>, b: NonNullable<BoardRow['mission']>): number {
  if (a.finishTick === null) return b.finishTick === null ? b.delivered - a.delivered : 1;
  if (b.finishTick === null) return -1;
  return a.finishTick - b.finishTick;
}

/** Preserve the partial tick too. Duplicate commands must not change elapsed time. */
export function setClockPaused(clock: { startedAt: number; pausedAt?: number }, paused: boolean, now: number) {
  if (paused) clock.pausedAt ??= now;
  else if (clock.pausedAt !== undefined) {
    clock.startedAt += Math.max(0, now - clock.pausedAt);
    delete clock.pausedAt;
  }
}

export class RoomCore {
  meta: RoomMeta;
  players = new Map<string, PlayerRec>();
  /** Teams of a team competition, in team-number order. */
  teams = new Map<string, TeamRec>();
  /** Factory states by factory id (team id, or player id in a solo competition). */
  states = new Map<string, CompetitionFactory>();
  /** Factories whose state changed since it was last saved. */
  dirty = new Set<string>();

  constructor(meta: RoomMeta) {
    this.meta = meta;
    if (this.teamMode && !this.teams.size) {
      const used = new Set<string>();
      for (let no = 1; no <= (meta.teamCount ?? 2); no++) {
        let code = randomCode(TEAM_CODE_LENGTH);
        while (used.has(code)) code = randomCode(TEAM_CODE_LENGTH);
        used.add(code);
        this.teams.set(`T${no}`, { id: `T${no}`, no, code });
      }
    }
  }

  get teamMode(): boolean {
    return (this.meta.teamSize ?? 1) > 1;
  }

  get teamSize(): number {
    return this.meta.teamSize ?? 1;
  }

  get capacity(): number {
    if (!this.teamMode) return MAX_PLAYERS;
    // A complete team holds only the members it has.
    let n = 0;
    for (const t of this.teams.values()) n += t.complete ? this.members(t.id).length : this.teamSize;
    return Math.min(MAX_PLAYERS, n);
  }

  /** The factory a player works on: their team's, or their own in a solo competition. */
  factoryOf(playerId: string): string | null {
    const p = this.players.get(playerId);
    if (!p) return null;
    return this.teamMode ? p.team ?? null : p.id;
  }

  /** Member ids of a team, in joining order. */
  members(teamId: string): string[] {
    const out: PlayerRec[] = [];
    for (const p of this.players.values()) if (p.team === teamId) out.push(p);
    return out.sort((a, b) => a.joinedAt - b.joinedAt).map((p) => p.id);
  }

  private hasRoom(teamId: string): boolean {
    return this.members(teamId).length < this.teamSize;
  }

  /** Whether a team takes new members from auto-placement, team codes or the team list. */
  private isOpen(teamId: string): boolean {
    return !this.teams.get(teamId)?.complete && this.hasRoom(teamId);
  }

  /**
   * Teams that hold back a normal start: teams with members that are neither full nor
   * marked complete, counted after the players without a team are placed as Start would
   * place them. Empty teams are not counted; they simply get no factory.
   */
  notReady(): { id: string; no: number; members: number }[] {
    if (!this.teamMode) return [];
    const size = new Map<string, number>();
    for (const t of this.teams.values()) size.set(t.id, this.members(t.id).length);
    let waiting = [...this.players.values()].filter((p) => !p.team).length;
    for (; waiting > 0; waiting--) {
      let best: string | null = null;
      for (const t of this.teams.values()) {
        const n = size.get(t.id)!;
        if (!t.complete && n < this.teamSize && (best === null || n < size.get(best)!)) best = t.id;
      }
      if (!best) break;
      size.set(best, size.get(best)! + 1);
    }
    const out: { id: string; no: number; members: number }[] = [];
    for (const t of this.teams.values()) {
      const n = size.get(t.id)!;
      if (n > 0 && n < this.teamSize && !t.complete) out.push({ id: t.id, no: t.no, members: n });
    }
    return out;
  }

  /** A member (or the host) marks a team complete, or opens it again. */
  setComplete(teamId: string | null | undefined, complete: boolean): string | null {
    if (!this.teamMode) return 'This is a solo competition.';
    if (this.meta.status === 'cancelled') return 'This competition was cancelled.';
    if (this.meta.status === 'ended') return 'This competition has ended.';
    const t = teamId ? this.teams.get(teamId) : undefined;
    if (!t) return 'Team not found.';
    if (complete && !this.members(t.id).length) return 'An empty team cannot be marked complete.';
    t.complete = complete;
    return null;
  }

  /** The team with the fewest members that still has room (lowest number on a tie), or null. */
  private smallestTeam(): string | null {
    let best: string | null = null;
    let bestN = Infinity;
    for (const t of this.teams.values()) {
      const n = this.members(t.id).length;
      if (!t.complete && n < this.teamSize && n < bestN) {
        best = t.id;
        bestN = n;
      }
    }
    return best;
  }

  get durationTicks(): number {
    return Math.round((this.meta.durationSec * 1000) / TICK_MS);
  }

  /** The room tick for a wall-clock time, from 0 at the start to the end of the competition. */
  clockTick(now: number): number {
    if (this.meta.pausedAt !== undefined) now = Math.min(now, this.meta.pausedAt);
    if (this.meta.frozenAt !== undefined) now = Math.min(now, this.meta.frozenAt);
    if (this.meta.status === 'lobby') return 0;
    if (this.meta.status === 'cancelled') return this.meta.startedAt ? Math.max(0, this.endTick()) : 0;
    if (this.meta.status === 'ended') return this.endTick();
    return Math.max(0, Math.min(this.durationTicks, Math.floor((now - this.meta.startedAt) / TICK_MS)));
  }

  private endTick(): number {
    return Math.min(this.durationTicks, Math.floor((this.meta.endedAt - this.meta.startedAt) / TICK_MS));
  }

  info(forHost: boolean, online: Set<string> = new Set()): RoomInfo {
    const m = this.meta;
    return {
      code: m.code,
      ...(m.campaignCode && { campaignCode: m.campaignCode, campaignBoardPush: true }),
      title: m.title,
      status: m.status,
      mapId: m.mapId,
      durationSec: m.durationSec,
      assistance: m.assistance ?? 'standard',
      ...(m.mission && { mission: m.mission }),
      ...(m.scoring && { scoring: m.scoring }),
      startedAt: m.startedAt,
      pausedAt: m.status === 'running' ? m.pausedAt : undefined,
      endedAt: m.endedAt,
      playerCount: this.players.size,
      teamSize: this.teamSize,
      teamCount: this.teamMode ? this.teams.size : 0,
      lobbyPick: this.teamMode && this.meta.lobbyPick !== false,
      expansion: this.meta.expansion === true,
      startTier: this.meta.startTier ?? 1,
      maxTier: this.meta.maxTier,
      expansionLayout: this.meta.expansion === true ? this.layout : undefined,
      defectRate: this.meta.defectRate ?? 0,
      creditLimit: this.meta.creditLimit ?? 0,
      scenario: m.scenario,
      players: forHost
        ? [...this.players.values()].map((p) => ({ id: p.id, name: p.name, online: online.has(p.id), team: p.team ?? null }))
        : undefined,
    };
  }

  /** Room information for one receiver: the host (forPlayer undefined) or a player. */
  infoFor(forPlayer: string | undefined, online: Set<string> = new Set()): RoomInfo {
    const info = this.info(forPlayer === undefined, online);
    if (!this.teamMode) return info;
    const mine = forPlayer === undefined ? undefined : this.players.get(forPlayer)?.team ?? null;
    info.teams = [...this.teams.values()].map((t): TeamInfo => ({
      id: t.id,
      no: t.no,
      code: forPlayer === undefined || mine === t.id ? t.code : undefined,
      complete: t.complete === true,
      members: this.members(t.id).map((id) => ({ id, name: this.players.get(id)!.name })),
    }));
    if (forPlayer === undefined && this.meta.status === 'lobby') {
      info.capacity = this.capacity;
      info.notReady = this.notReady();
    }
    if (forPlayer !== undefined) info.yourTeam = mine;
    return info;
  }

  join(rawName: string, now: number, teamCode = ''): { ok: true; player: PlayerRec } | { ok: false; error: string } {
    if (this.meta.status === 'cancelled') return { ok: false, error: 'This competition was cancelled.' };
    if (this.meta.status === 'ended') return { ok: false, error: 'This competition has ended.' };
    if (this.players.size >= this.capacity) return { ok: false, error: 'This room is full.' };
    const base = validName(rawName);
    if (!base) return { ok: false, error: 'Please enter a name of 1 to 24 characters.' };
    let team: string | null = null;
    if (this.teamMode) {
      const code = normaliseTeamCode(teamCode);
      if (code) {
        const t = [...this.teams.values()].find((x) => x.code === code);
        if (!t) return { ok: false, error: 'Team code not found.' };
        if (t.complete) return { ok: false, error: 'This team has said it is complete.' };
        if (!this.hasRoom(t.id)) return { ok: false, error: 'This team is full.' };
        team = t.id;
      } else if (this.meta.status === 'running') {
        // Teams are fixed once the competition starts: a late joiner fills the smallest team.
        team = this.smallestTeam();
        if (!team) return { ok: false, error: 'This room is full.' };
      }
    }
    // Keep names unique so the leaderboard is readable: "Amy", "Amy (2)", ...
    const taken = new Set([...this.players.values()].map((p) => p.name.toLowerCase()));
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} (${n})`;
    const player: PlayerRec = { id: randomId(10), name, token: randomId(24), joinedAt: now };
    if (this.teamMode) player.team = team;
    this.players.set(player.id, player);
    if (this.meta.status === 'running') {
      const f = this.factoryOf(player.id);
      if (f && !this.states.has(f)) this.newFactory(f, now);
    }
    return { ok: true, player };
  }

  /** A player chooses a team (or leaves one) in the lobby. */
  pickTeam(playerId: string, teamId: string | null): string | null {
    if (!this.teamMode) return 'This is a solo competition.';
    if (this.meta.lobbyPick === false) return 'The host assigns the teams.';
    if (teamId !== null && this.players.get(playerId)?.team !== teamId && this.teams.get(teamId)?.complete) {
      return 'This team has said it is complete.';
    }
    return this.assign(playerId, teamId);
  }

  /** The host moves a player to a team (or makes them unassigned) in the lobby. */
  move(playerId: string, teamId: string | null): string | null {
    if (!this.teamMode) return 'This is a solo competition.';
    return this.assign(playerId, teamId);
  }

  private assign(playerId: string, teamId: string | null): string | null {
    if (this.meta.status !== 'lobby') return 'Teams are locked once the competition starts.';
    const p = this.players.get(playerId);
    if (!p) return 'Player not found.';
    if (teamId !== null) {
      if (!this.teams.has(teamId)) return 'Team not found.';
      if (p.team !== teamId && !this.hasRoom(teamId)) return 'This team is full.';
    }
    const before = p.team ?? null;
    p.team = teamId;
    // A complete team whose last member leaves is open again.
    const left = before ? this.teams.get(before) : undefined;
    if (left && !this.members(left.id).length) left.complete = false;
    return null;
  }

  /** Put every unassigned player, in random order, into the team with the fewest members. */
  balance(): number {
    if (!this.teamMode) return 0;
    const waiting = [...this.players.values()].filter((p) => !p.team);
    const rnd = new Uint32Array(waiting.length);
    crypto.getRandomValues(rnd);
    for (let i = waiting.length - 1; i > 0; i--) {
      const j = rnd[i] % (i + 1);
      [waiting[i], waiting[j]] = [waiting[j], waiting[i]];
    }
    let n = 0;
    for (const p of waiting) {
      const t = this.smallestTeam();
      if (!t) break;
      p.team = t;
      n++;
    }
    return n;
  }

  auth(id: string, token: string): PlayerRec | null {
    const p = this.players.get(id);
    return p && p.token === token ? p : null;
  }

  /** The expansion layout the factories use. */
  get layout(): ExpansionLayout | undefined {
    return this.meta.layout ?? MAPS[this.meta.mapId].expansion;
  }

  private newFactory(id: string, now: number) {
    const map = withExpansion(MAPS[this.meta.mapId], this.layout);
    const scenario = this.meta.scenario;
    const s = createGame(map, scenario?.seed ?? this.meta.seed, {
      ...(scenario?.advanced && { advanced: true }),
      openMap: this.meta.expansion !== true,
      defectRate: this.meta.defectRate ?? 0,
      creditLimit: this.meta.creditLimit ?? 0,
      maxTier: this.meta.maxTier,
    });
    startAtTier(s, data, this.meta.startTier ?? 1);
    if (scenario?.startCash !== undefined) s.cash = scenario.startCash;
    if (scenario?.demand) s.rules.demand = { ...scenario.demand };
    if (scenario?.machineCosts) s.rules.machineCosts = { ...scenario.machineCosts };
    if (scenario?.mtbfSec && scenario.repairSec) {
      const { mtbfSec, repairSec } = scenario;
      s.rules.breakdowns = Object.fromEntries(Object.values(data.machines)
        .filter(machine => machine.kind === 'converter')
        .map(machine => [machine.id, { mtbfSec, repairSec }]));
    }
    // A late joiner starts with an empty factory at the current room time.
    s.tick = this.clockTick(now);
    this.states.set(id, s);
    this.dirty.add(id);
  }

  /**
   * Start the competition. Without force it refuses while a team with members is neither
   * full nor complete; the host's force start goes ahead anyway.
   */
  start(now: number, force = false): string | null {
    if (this.meta.status !== 'lobby') return 'The competition has already started.';
    if (this.teamMode) {
      // Teams can close after players join. Even a forced start must seat everyone.
      if (this.players.size > this.capacity) return 'Reopen a team so every player has a seat.';
      if (!force && this.notReady().length) return 'Some teams are not complete yet.';
      this.balance();
      this.meta.status = 'running';
      this.meta.startedAt = now;
      for (const t of this.teams.values()) {
        const [first] = this.members(t.id);
        if (first) this.newFactory(t.id, Math.max(now, this.players.get(first)!.joinedAt));
      }
      return null;
    }
    this.meta.status = 'running';
    this.meta.startedAt = now;
    for (const p of this.players.values()) this.newFactory(p.id, Math.max(now, p.joinedAt));
    return null;
  }

  setPaused(paused: boolean, now: number): string | null {
    if (this.meta.status !== 'running') return 'The competition is not running.';
    if (this.timeUp(now)) return 'Time is up.';
    setClockPaused(this.meta, paused, now);
    this.advanceAll(now, 0);
    return null;
  }

  /** Simulate one factory up to a tick (never past the end of the competition). */
  advance(id: string, tick: number) {
    if (this.meta.status === 'cancelled') return;
    const s = this.states.get(id);
    if (!s) return;
    const limit = this.meta.status === 'ended' ? this.endTick()
      : this.meta.pausedAt === undefined ? this.durationTicks : this.clockTick(this.meta.pausedAt);
    const target = Math.min(tick, limit);
    if (s.tick >= target) return;
    const mission = this.meta.mission;
    while (s.tick < target) {
      step(s, data);
      if (mission && s.missionFinishTick === undefined && missionDelivered(s.stats, mission) >= mission.quantity) {
        // step() increments the factory tick after processing deliveries. This is elapsed room time.
        s.missionFinishTick = s.tick;
      }
    }
    this.dirty.add(id);
  }

  advanceAll(now: number, lag = BOARD_LAG_TICKS) {
    const t = Math.max(0, this.clockTick(now) - (this.meta.status === 'running' && this.meta.pausedAt === undefined ? lag : 0));
    for (const id of this.states.keys()) this.advance(id, t);
  }

  /**
   * Apply a player's action. The client proposes the tick at which it applied the action
   * locally; the server uses it when it is not in the past for this factory and not too far
   * ahead of the clock. Otherwise the action lands at the current tick and the client resyncs.
   */
  act(playerId: string, action: Action, proposedTick: number, now: number): { ok: boolean; error?: string; tick: number; factory?: string } {
    const id = this.factoryOf(playerId) ?? '';
    const s = this.states.get(id);
    if (this.meta.status !== 'running' || !s) return { ok: false, error: 'The competition is not running.', tick: s?.tick ?? 0 };
    if (this.meta.pausedAt !== undefined) return { ok: false, error: 'The competition is paused.', tick: s.tick };
    const clock = this.clockTick(now);
    if (clock >= this.durationTicks) return { ok: false, error: 'Time is up.', tick: s.tick };
    // Mission races timestamp builds on receipt, including after a factory was idle.
    let at = !this.meta.mission && !this.meta.campaignCode && Number.isInteger(proposedTick) ? proposedTick : clock;
    if (at < s.tick || at > clock + FUTURE_SLACK_TICKS) at = Math.max(s.tick, clock);
    this.advance(id, at);
    const r = applyAction(s, data, action);
    this.dirty.add(id);
    return r.ok ? { ok: true, tick: s.tick, factory: id } : { ok: false, error: r.error, tick: s.tick };
  }

  cancel(now: number) {
    if (this.meta.status === 'cancelled') return;
    this.meta.status = 'cancelled';
    this.meta.endedAt = now;
  }

  end(now: number) {
    if (this.meta.status === 'ended' || this.meta.status === 'cancelled') return;
    if (this.meta.status === 'lobby') this.meta.startedAt = now;
    if (this.meta.frozenAt === undefined) now = this.meta.pausedAt ?? now;
    delete this.meta.pausedAt;
    this.meta.status = 'ended';
    this.meta.endedAt = Math.min(now, this.meta.startedAt + this.meta.durationSec * 1000);
    const t = this.endTick();
    for (const id of this.states.keys()) this.advance(id, t);
  }

  /** True once the clock has passed the competition's length. */
  timeUp(now: number): boolean {
    return this.meta.status === 'running' && this.meta.pausedAt === undefined && now - this.meta.startedAt >= this.meta.durationSec * 1000;
  }

  leaderboard(): BoardRow[] {
    const rows: BoardRow[] = [];
    for (const [id, s] of this.states) {
      const team = this.teams.get(id);
      const p = team ? null : this.players.get(id);
      if (!team && !p) continue;
      const k = kpis(s, data);
      let equipment = 0;
      let machines = 0;
      const condition = { working: 0, blocked: 0, starved: 0, broken: 0, noCash: 0 };
      for (const key in s.entities) {
        equipment += s.entities[key].spent;
        const { type, status } = s.entities[key];
        if (type === 'conveyor') continue;
        machines++;
        if (status === 'working' || status === 'blocked' || status === 'starved' || status === 'broken' || status === 'noCash') {
          condition[status]++;
        }
      }
      const worth = {
        cash: s.cash,
        equipment: equipment * data.refundRate,
        land: s.zones.reduce((total, zone) => total + zone.paid, 0),
      };
      const { materialCost, purchaseCost, runningCost, holdingCost, returnsCost, buildCost, made, defectsMade, scrapped, exits } = s.stats;
      rows.push({
        id,
        costs: { materialCost, purchaseCost, runningCost, holdingCost, returnsCost, buildCost, made, defectsMade, scrapped, exits,
          ...(s.rules.advanced && {
            wages: s.stats.wageCost ?? 0, electricity: s.stats.energyCost ?? 0,
            kWh: s.stats.energyKWh ?? 0, kgCO2: s.stats.emissionsKg ?? 0,
            stock: s.market?.stock.length ?? 0, ordersCompleted: s.market?.completed ?? 0, ordersMissed: s.market?.missed ?? 0,
          }) },
        name: team ? `Team ${team.no}` : p!.name,
        ...(team ? { teamNo: team.no, members: this.members(id).map((m) => this.players.get(m)!.name) } : {}),
        rank: 0,
        // Apply the refund rate to total equipment cost before rounding the score.
        netWorth: Math.round(worth.cash + worth.equipment + worth.land),
        worth,
        ...(this.meta.mission && {
          mission: {
            delivered: Math.min(missionDelivered(s.stats, this.meta.mission), this.meta.mission.quantity),
            finishTick: s.missionFinishTick ?? null,
          },
        }),
        ...(!this.meta.mission && competitionScore(this.meta.scoring, s, k.profit)),
        revenue: Math.round(k.revenue),
        profit: Math.round(k.profit),
        throughputPerMin: Math.round(k.throughputPerMin * 10) / 10,
        wip: k.wip,
        leadSec: Math.round(k.avgLeadSec * 10) / 10,
        machines,
        defectsReturned: s.stats.defectsShipped,
        defectsCaught: s.stats.defectsCaught,
        condition,
        goodSold: Object.values(s.stats.sold).reduce((n, count) => n + count, 0),
      });
    }
    rankBoardRows(rows, this.meta.mission, this.meta.scoring);
    if (this.meta.status === 'ended' && rows[0]?.rank === 1) {
      const winner = this.states.get(rows[0].id)!;
      rows[0].winnerLayout = {
        floors: winner.floors,
        stations: Object.values(winner.entities).map(({type,x,y,dir,level,recipe}) => ({type,x,y,dir,level,recipe})),
      };
    }
    return rows;
  }
}

/** Use the full round, so a last-minute burst or emptying buffers cannot erase prior performance. */
function competitionScore(mode: RoomMeta['scoring'], state: GameState, profit: number): Partial<BoardRow> {
  if (!mode || mode === 'worth') return {};
  if (mode === 'profit') return { score: Math.round(profit) };
  const stats = state.stats;
  const good = Object.values(stats.manufacturedSold ?? {}).reduce((sum, count) => sum + count, 0);
  const perMinute = 60 * data.tickRate;
  let score: number | null = null;
  if (mode === 'throughput') score = state.tick ? good * perMinute / state.tick : 0;
  else if (good >= MIN_GOOD_SALES) {
    if (mode === 'quality') score = 100 * good / (good + (stats.manufacturedReturns ?? 0));
    else if (stats.wipIntegral > 0) score = good * perMinute / stats.wipIntegral;
  }
  return { manufacturedSold: good, score: score === null ? null : Math.round(score * 1000) / 1000 };
}

/** The coordinator repeats the same comparison across all heats. */
export function rankBoardRows(rows: BoardRow[], mission?: DeliveryMission, mode: RoomMeta['scoring'] = 'worth'): BoardRow[] {
  const unqualified = (r: BoardRow) => !mission && (mode === 'quality' || mode === 'efficiency') && r.score == null;
  const score = (a: BoardRow, b: BoardRow) => {
    if (mission && a.mission && b.mission) return compareMission(a.mission, b.mission);
    if (mode === 'worth') return b.netWorth - a.netWorth;
    if (mode === 'profit') return b.profit - a.profit;
    return Number(unqualified(a)) - Number(unqualified(b)) || (b.score ?? 0) - (a.score ?? 0)
      || (b.manufacturedSold ?? 0) - (a.manufacturedSold ?? 0);
  };
  rows.sort((a, b) => score(a, b) || (mission ? 0 : b.revenue - a.revenue) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  rows.forEach((r, i) => { r.rank = unqualified(r) ? 0 : i > 0 && score(r, rows[i - 1]) === 0 ? rows[i - 1].rank : i + 1; });
  return rows;
}

/** Strip instructor-only details before sending any live standings to students. */
export function studentRows(rows: BoardRow[], final: boolean): BoardRow[] {
  if (final) return rows;
  return rows.map(({ condition, goodSold, ...visible }) => {
    if ('costs' in visible) delete visible.costs;
    if ('winnerLayout' in visible) delete visible.winnerLayout;
    return visible;
  });
}

/** Results as CSV for the instructor's records. */
export function resultsCsv(core: RoomCore, rows: BoardRow[]): string {
  return boardCsv(core.meta, rows);
}

export function boardCsv(meta: Pick<RoomMeta, 'title' | 'code' | 'durationSec' | 'teamSize' | 'mission' | 'scoring' | 'defectRate'>, rows: BoardRow[]): string {
  const teamMode = (meta.teamSize ?? 1) > 1;
  const esc = (v: string | number) => {
    let s = String(v);
    // Spreadsheet programs run text that starts with = + - @ (or a tab or carriage return) as a
    // formula. Player names are typed by students, so such text is kept as plain text.
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['rank', 'name', 'net_worth', 'revenue', 'profit', 'throughput_per_min', 'wip', 'avg_lead_time_sec', 'machines', 'defects_returned', 'defects_caught'];
  head.push('cash', 'equipment_resale', 'land', 'raw_materials', 'purchases', 'running', 'holding', 'returns', 'net_construction', 'made', 'defects_made', 'scrapped', 'good_sold');
  const advanced = rows.some(r=>r.costs?.stock !== undefined);
  if (advanced) head[head.indexOf('wip')] = 'on_site_inventory';
  if (advanced) head.push('wages_in_running','power_in_running','kwh','kg_co2e','finished_stock','orders_met','orders_missed');
  const mission = meta.mission;
  if (mission) head.push('mission_item', 'mission_target', 'delivered', 'finish_seconds');
  if (mission?.manufacturedOnly) head.push('manufactured_only');
  const custom = !mission && meta.scoring && meta.scoring !== 'worth';
  if (custom) head.push('scoring', 'score', 'manufactured_good_sales');
  if (teamMode) head.push('members');
  const lines = rows.map((r) => {
    const cells: (string | number)[] = [r.rank || '', r.name, r.netWorth, r.revenue, r.profit, r.throughputPerMin, r.wip, r.throughputPerMin ? r.leadSec : '', r.machines, r.defectsReturned, r.defectsCaught];
    const c = r.costs;
    const amount = (v?: number) => v == null ? '' : Number(v.toFixed(2));
    cells.push(amount(r.worth?.cash), amount(r.worth?.equipment), amount(r.worth?.land),
      amount(c?.materialCost), amount(c?.purchaseCost), amount(c?.runningCost), amount(c?.holdingCost),
      amount(c?.returnsCost), amount(c?.buildCost), c?.made ?? '', c?.defectsMade ?? '', c?.scrapped ?? '', c?.exits ?? '');
    if (advanced) cells.push(amount(c?.wages), amount(c?.electricity), amount(c?.kWh), amount(c?.kgCO2),
      c?.stock ?? '', c?.ordersCompleted ?? '', c?.ordersMissed ?? '');
    if (mission && r.mission) {
      const { delivered, finishTick } = r.mission;
      cells.push(mission.item, mission.quantity, delivered, finishTick === null ? '' : (finishTick * TICK_MS) / 1000);
    }
    if (mission?.manufacturedOnly) cells.push('yes');
    if (custom) cells.push(meta.scoring!, r.score ?? '', r.manufacturedSold ?? '');
    if (teamMode) cells.push((r.members ?? []).join('; '));
    return cells.map(esc).join(',');
  });
  const format = teamMode ? `, teams of up to ${meta.teamSize}` : ', solo';
  const quality = `, defect rate ${Math.round((meta.defectRate ?? 0) * 100)}%`;
  return [`# ${meta.title.replace(/[\r\n]+/g, ' ')} (${meta.code}), ${Math.round(meta.durationSec / 60)} min${format}${quality}`, head.join(','), ...lines].join('\n') + '\n';
}
