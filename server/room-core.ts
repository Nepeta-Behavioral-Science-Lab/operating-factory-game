import { roundResult, scoreSeries, type RoundResult } from './series';
// Competition room logic with no Cloudflare dependencies, so it can be unit tested.
// The Durable Object in worker.ts stores and loads this state and handles the sockets.
//
// Teams: in a solo competition (teamSize 1) every player has a factory of their own,
// keyed by the player id. In a team competition the room has a fixed set of teams,
// each with one shared factory keyed by the team id; every member acts on it.
//
// Time model: production starts after optional preparation. Tick n of every
// player's factory happens at startedAt + n * TICK_MS. A player's factory is only
// simulated when needed (an action arrives, or the leaderboard is refreshed), so an
// idle room costs nothing. All players use the same map and random seed.

import {
  DEFAULT_DATA, STARTER_MAP, applyAction, applyPreparationAction, createGame, kpis, placementNonceError, sameActionTargets, STALE_TARGET, startAtTier, step, withExpansion,
  type Action, type ExpansionLayout, type GameState,
} from '../src/engine';
import { roundFlow } from '../src/shared/round-flow';
import { lifetimeCells, lifetimeHead, measureCells, measureHead } from './measures-csv';
import { beginTrace, finalDebrief, recordInvestment, ROUND_INTERVALS, sampleRound, type RoundTrace } from './debrief';
import type { MapDef } from '../src/engine/map';
import {
  missionDelivered, MIN_GOOD_SALES, requiresChallenge, CODE_ALPHABET, MAX_PLAYERS, TEAM_CODE_LENGTH, TICK_MS, normaliseTeamCode, validName,
  automationLocked, UNPLAYED_APPROVAL_ERROR, type BoardRow, type DeliveryMission, type LateKind, type RoomInfo, type RoomStatus, type TeamInfo,
} from '../src/shared/protocol';

export const AUTOMATED_ERROR = 'Production is automated. Edits are only allowed during preparation.';
const data = DEFAULT_DATA;
export const MAPS: Record<string, MapDef> = { [STARTER_MAP.id]: STARTER_MAP };

export interface RoomMeta {
  round?: number;
  /** Opt-in formal format. Missing means classroom. */
  competitionFormat?: RoomInfo['competitionFormat'];
  /** Voided and restarted attempts. Never decreases, so stale commands can be recognised. Missing means 0. */
  attempt?: number;
  /** The attempt token when the current round began. Missing means 0. */
  attemptBase?: number;
  /** Formal formats: the instructor approved the current round's results. */
  resultsReleased?: boolean;
  /** Formal formats: no new seats after a restart or a later round. */
  rosterFixed?: boolean;
  rounds?: RoomInfo['rounds'];
  past?: RoundResult[];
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
  preparationSec?: number;
  /** Close new seats at the scheduled production start. Existing seats may always reconnect. */
  lockEnrollment?: boolean;
  automatedProduction?: boolean;
  mission?: DeliveryMission;
  scoring?: RoomInfo['scoring'];
  challenge?: RoomInfo['challenge'];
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
  /** Latest simulated tick of the current round. Factories not saved since then are replayed
   *  to it after a restart. Missing (lobby, or rooms saved before it) means no replay. */
  observedTick?: number;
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

type ShipmentPlan = { units: number; stations: NonNullable<BoardRow['winnerLayout']>['stations']; fromStock?: true };
interface CompetitionFactory extends GameState {
  /** Private sample checkpoint persisted alongside the factory. */
  roundTrace?: RoundTrace & { entryTick?: number };
  /** Stored alongside the engine state so a reload restores the first finish and its deliveries together. */
  missionFinishTick?: number;
  /** Private checkpoint of the most recent productive layout before an edit. */
  deliveredPlan?: ShipmentPlan;
  /** FIFO stock may ship after the line is dismantled. Keep one pending plan,
   * independently of the last confirmed delivery. Never grade unsold stock. */
  heldPlan?: ShipmentPlan & { after: number };
}

function stationsOf(s: GameState) {
  return Object.values(s.entities).map(({ type, x, y, dir, level, recipe }) => {
    // Inspectors and labs store their current workpiece here, not a configured recipe.
    const kind = data.machines[type].kind;
    return { type, x, y, dir, level, recipe: kind === 'inspector' || kind === 'lab' ? null : recipe };
  });
}

function qualifyingSales(s: GameState, { mission, challenge, scoring }: RoomMeta) {
  if (mission) return Math.min(mission.quantity, missionDelivered(s.stats, mission));
  if (challenge) return s.stats.manufacturedSold?.[challenge.item] ?? 0;
  if (!scoring || scoring === 'worth' || scoring === 'profit' || scoring === 'operating') return s.stats.exits;
  return Object.values(s.stats.manufacturedSold ?? {}).reduce((sum, count) => sum + count, 0);
}

function shipmentPlan(s: CompetitionFactory, units: number): ShipmentPlan {
  const held = s.heldPlan;
  if (held && units > held.after && units <= held.units) return { units, stations: held.stations, fromStock: true };
  return { units, stations: stationsOf(s) };
}

function rememberLayout(s: CompetitionFactory, meta: RoomMeta) {
  const units = qualifyingSales(s, meta);
  if (units > (s.deliveredPlan?.units ?? 0)) s.deliveredPlan = shipmentPlan(s, units);
  if (!s.market?.stock.length || s.missionFinishTick !== undefined) return;
  const { challenge, mission, scoring } = meta;
  const item = challenge?.item ?? mission?.item;
  const local = mission ? mission.manufacturedOnly : challenge ||
    (scoring && !['worth','profit','operating'].includes(scoring));
  const good = s.market.stock.filter(u => !u.defect && (!item || u.item === item) && (!local || u.manufactured)).length;
  const through = Math.min(units + good, mission?.quantity ?? Infinity);
  // A partial FIFO dispatch reduces the queue by the same amount as sales rise.
  // Only new qualifying output can advance this upper bound.
  if (good && through > (s.heldPlan?.units ?? units)) {
    s.heldPlan = { after: units, units: through, stations: stationsOf(s) };
  }
}

// Only these actions can change fields shown in a floor plan.
const layoutEdits = new Set<Action['type']>([
  'place', 'remove', 'sell', 'undoSell', 'rotate', 'upgrade', 'setRecipe', 'setPurchase', 'research',
]);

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
  /** Dirty factories changed by more than deterministic simulation (a new factory, or an
   *  edit, even a rejected one). Replay cannot rebuild them, so every save writes them. */
  edited = new Set<string>();
  /** The tick of each factory's stored state. */
  savedTicks = new Map<string, number>();

  /** The latest tick any factory has simulated. Boards never go back from it. */
  get latestTick(): number {
    let tick = 0;
    for (const s of this.states.values()) tick = Math.max(tick, s.tick);
    return tick;
  }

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
    return Math.max(0, Math.min(this.durationTicks, Math.floor((this.meta.endedAt - this.meta.startedAt) / TICK_MS)));
  }

  info(forHost: boolean, online: Set<string> = new Set()): RoomInfo {
    const m = this.meta;
    return {
      code: m.code, round: m.round, rounds: m.rounds,
      ...(m.campaignCode && { campaignCode: m.campaignCode, campaignBoardPush: true }),
      ...(m.competitionFormat && { competitionFormat: m.competitionFormat }),
      ...(m.attempt && { attempt: m.attempt, roundAttempt: this.roundAttempt }),
      ...(this.resultsHeld && { resultsHeld: true }),
      title: m.title,
      status: m.status,
      mapId: m.mapId,
      durationSec: m.durationSec,
      preparationSec: m.preparationSec,
      lockEnrollment: m.lockEnrollment, automatedProduction: m.automatedProduction,
      assistance: m.assistance ?? 'standard',
      ...(m.mission && { mission: m.mission }),
      ...(m.scoring && { scoring: m.scoring }),
      ...(m.challenge && { challenge: m.challenge }),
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
    if (this.meta.status === 'ended' || this.meta.frozenAt !== undefined || this.timeUp(now)) {
      return { ok: false, error: 'This competition has ended.' };
    }
    // Campaigns decide admission when the coordinator reserves a seat. A
    // previously reserved request may reach this heat after the deadline.
    if (!this.meta.campaignCode && this.meta.status === 'running' && this.meta.lockEnrollment &&
        (this.meta.pausedAt ?? now) >= this.meta.startedAt) {
      return { ok: false, error: 'Enrollment closed at production start. Rejoin with your saved seat.' };
    }
    if (!this.meta.campaignCode && this.meta.competitionFormat && this.meta.rosterFixed) {
      return { ok: false, error: 'The roster is fixed for this competition. Rejoin with your saved seat.' };
    }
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
    const s: CompetitionFactory = createGame(map, scenario?.seed ?? this.meta.seed, {
      ...(scenario?.advanced && { advanced: true }),
      openMap: this.meta.expansion !== true,
      defectRate: this.meta.defectRate ?? 0,
      creditLimit: this.meta.creditLimit ?? 0,
      maxTier: this.meta.maxTier,
    });
    startAtTier(s, data, this.meta.startTier ?? 1);
    if (scenario?.startCash !== undefined) s.cash = scenario.startCash;
    if (scenario?.capitalBudget !== undefined) s.rules.capitalBudget = scenario.capitalBudget;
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
    // Later teammates share the original factory's production time.
    s.roundTrace = { ...beginTrace(s, this.meta, true), entryTick: s.tick };
    this.states.set(id, s);
    this.dirty.add(id);
    this.edited.add(id);
  }

  /**
   * Start the competition. Without force it refuses while a team with members is neither
   * full nor complete; the host's force start goes ahead anyway.
   */
  start(now: number, force = false): string | null {
    if (this.meta.status !== 'lobby') return 'The competition has already started.';
    const productionAt = now + (this.meta.preparationSec ?? 0) * 1000;
    if (this.teamMode) {
      // Teams can close after players join. Even a forced start must seat everyone.
      if (this.players.size > this.capacity) return 'Reopen a team so every player has a seat.';
      if (!force && this.notReady().length) return 'Some teams are not complete yet.';
      this.balance();
      this.meta.status = 'running';
      this.meta.startedAt = productionAt;
      for (const t of this.teams.values()) {
        const [first] = this.members(t.id);
        if (first) this.newFactory(t.id, Math.max(now, this.players.get(first)!.joinedAt));
      }
      return null;
    }
    this.meta.status = 'running';
    this.meta.startedAt = productionAt;
    for (const p of this.players.values()) this.newFactory(p.id, Math.max(now, p.joinedAt));
    return null;
  }

  /** Keep seats, factory IDs and team membership. Each factory is rebuilt by start(). */
  resetRound(round: number | undefined, seed: number) {
    this.states.clear();
    this.dirty.clear();
    this.edited.clear();
    this.savedTicks.clear();
    const m = this.meta;
    m.status = 'lobby';
    m.startedAt = m.endedAt = 0;
    delete m.observedTick;
    delete m.frozenAt;
    delete m.pausedAt;
    delete m.resultsReleased;
    m.round = round;
    m.seed = seed;
    if (m.scenario) m.scenario = { ...m.scenario, seed };
  }

  nextRound(now: number, completed: number): string | null {
    const m = this.meta;
    if (m.campaignCode || m.status !== 'ended' || completed !== (m.round ?? 1) || completed >= (m.rounds ?? 1)) {
      return 'Round unavailable.';
    }
    if (this.resultsHeld) return 'Release the results before the next round.';
    const seed = m.scenario?.seed ?? m.seed;
    (m.past ??= []).push(roundResult(this.leaderboard(), seed));
    this.resetRound(completed + 1, (seed + 1) >>> 0);
    // The token keeps increasing so stale commands stay fenced. The display restarts at the first attempt.
    if (m.attempt) m.attemptBase = m.attempt;
    if (m.competitionFormat) m.rosterFixed = true;
    return this.start(now, true);
  }

  /** Voided attempts within the current round only, for display. */
  get roundAttempt(): number {
    return Math.max(0, (this.meta.attempt ?? 0) - (this.meta.attemptBase ?? 0));
  }

  /** Formal formats hold an ended round's results until the instructor releases them. */
  get resultsHeld(): boolean {
    return !!this.meta.competitionFormat && this.meta.status === 'ended' && !this.meta.resultsReleased;
  }

  /** The round ended before production ran, so nobody was scored (matches voidUnplayedRound). */
  get unplayedRound(): boolean {
    if (this.meta.status !== 'ended') return false;
    let rows = 0;
    for (const [id, s] of this.states) {
      if (!this.teams.has(id) && !this.players.has(id)) continue;
      if (s.tick !== 0) return false;
      rows++;
    }
    return rows > 0;
  }

  /** An ended competition may only be cancelled while its round is unplayed and its results unapproved. */
  endedCancelError(): string | null {
    const m = this.meta;
    if (m.status !== 'ended') return null;
    if (m.competitionFormat && m.resultsReleased) return 'Released results cannot be cancelled.';
    return this.unplayedRound ? null : 'This competition has ended.';
  }

  /** Void the current round and replay it with the same seats, teams and seed. The voided
   * attempt consumes no series points. A new attempt number fences stale client actions. */
  restartError(): string | null {
    const m = this.meta;
    if (m.campaignCode) return 'Use the campaign dashboard.';
    if (m.status !== 'running' && m.status !== 'ended') return 'There is no round to restart.';
    if (m.competitionFormat && m.status === 'ended' && m.resultsReleased) return 'Released results cannot be voided.';
    return null;
  }

  restartRound(now: number): string | null {
    const m = this.meta;
    const err = this.restartError();
    if (err) return err;
    this.voidAttempt(m.round, m.scenario?.seed ?? m.seed);
    return this.start(now, true);
  }

  /** Shared by standalone rooms and campaign heats. Seats and team membership are kept. */
  voidAttempt(round: number | undefined, seed: number, attempt = (this.meta.attempt ?? 0) + 1) {
    this.resetRound(round, seed);
    this.meta.attempt = attempt;
    if (this.meta.competitionFormat) this.meta.rosterFixed = true;
  }

  releaseResults(): string | null {
    if (!this.meta.competitionFormat) return 'Classroom results are released automatically.';
    if (this.meta.status !== 'ended') return 'The round has not ended.';
    // Approval would make an unscored round official. Void and replay it, or cancel, instead.
    if (!this.meta.resultsReleased && this.unplayedRound) return UNPLAYED_APPROVAL_ERROR;
    this.meta.resultsReleased = true;
    return null;
  }

  setPaused(paused: boolean, now: number): string | null {
    if (this.meta.status !== 'running') return 'The competition is not running.';
    if (this.timeUp(now)) return 'Time is up.';
    setClockPaused(this.meta, paused, now);
    this.advanceAll(now);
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
    const interval = Math.max(1, Math.ceil(this.durationTicks / ROUND_INTERVALS));
    const trace = s.roundTrace ??= beginTrace(s, this.meta);
    while (s.tick < target) {
      step(s, data);
      if (s.tick % interval === 0) trace.samples.push(sampleRound(s, this.meta));
      if (mission && s.missionFinishTick === undefined && missionDelivered(s.stats, mission) >= mission.quantity) {
        // step() increments the factory tick after processing deliveries. This is elapsed room time.
        s.missionFinishTick = s.tick;
        s.deliveredPlan = shipmentPlan(s, mission.quantity);
      }
    }
    this.dirty.add(id);
  }

  /** Use the same official tick for active and untouched factories. */
  advanceAll(now: number) {
    const t = this.clockTick(now);
    for (const id of this.states.keys()) this.advance(id, t);
  }

  /** The client tick describes its prediction. Only server receipt time can advance production. */
  act(playerId: string, action: Action, _proposedTick: number, now: number, preparing = false): { ok: boolean; error?: string; tick: number; factory?: string; nonce?: string; late?: LateKind } {
    const id = this.factoryOf(playerId) ?? '';
    const s = this.states.get(id);
    if (this.meta.status !== 'running' || !s) return { ok: false, error: 'The competition is not running.', tick: s?.tick ?? 0 };
    if (this.meta.pausedAt !== undefined) return { ok: false, error: 'The competition is paused.', tick: s.tick };
    const clock = this.clockTick(now);
    if (clock >= this.durationTicks) return { ok: false, error: 'Time is up.', tick: s.tick, late: 'end' };
    this.advance(id, clock);
    // A delayed planning sale must never become a production sale. Even during
    // tick zero the deadline is authoritative, regardless of the client's clock.
    if (automationLocked(this.meta, now)) return { ok: false, error: AUTOMATED_ERROR, tick: s.tick, late: 'preparation' };
    const planning = !!this.meta.preparationSec && now < this.meta.startedAt && s.tick === 0;
    if (!action || typeof action.type !== 'string') {
      return { ok: false, error: 'Invalid action.', tick: s.tick };
    }
    if (preparing && !planning) {
      // Received after the cutoff, whatever the client's clock said when it was sent.
      return { ok: false, error: 'Preparation has ended. Check your layout before continuing.', tick: s.tick, late: 'preparation' };
    }
    if (!sameActionTargets(s, action, this.teamMode)) return { ok: false, error: STALE_TARGET, tick: s.tick };
    const nonceError = placementNonceError(s, action);
    if (nonceError) return { ok: false, error: nonceError, tick: s.tick };
    // Geometry stays fixed between edits. Save it only on the first edit after
    // qualifying sales, never on each tick, shipment, or subsequent teardown.
    if (layoutEdits.has(action?.type)) rememberLayout(s, this.meta);
    const spent = s.stats.capitalSpent ?? 0;
    const r = planning ? applyPreparationAction(s, data, action) : applyAction(s, data, action);
    this.dirty.add(id);
    this.edited.add(id);
    if (r.ok) recordInvestment(s.roundTrace, s.tick, spent, s.stats.capitalSpent ?? 0);
    // Echo the stored placement nonce so the client can release commands that depend on it.
    const placed = r.ok && action.type === 'place' ? s.entities[s.occ[action.y * s.width + action.x]]?.nonce : undefined;
    return r.ok ? { ok: true, tick: s.tick, factory: id, ...(placed && { nonce: placed }) } : { ok: false, error: r.error, tick: s.tick };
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
      // Only shipment counts and their lead times use the challenge item. All
      // inventory, capital and operating costs belong to the entire factory.
      const challenge = this.meta.mission ? undefined : this.meta.challenge;
      const item = challenge?.item;
      const lead = s.stats.manufacturedLeadTicks;
      const round = {
        elapsedTicks: s.tick, inventoryTicks: s.stats.wipIntegral,
        participationTicks: s.roundTrace?.entryTick == null ? undefined : s.tick - s.roundTrace.entryTick,
        capitalSpent: s.stats.capitalSpent,
        operatingProfit: Math.round(k.operatingProfit * 100) / 100,
        manufacturedReturns: item ? s.stats.manufacturedReturnsByItem?.[item] ?? 0 : s.stats.manufacturedReturns ?? 0,
        manufacturedLeadTicks: lead && (item ? lead[item] : sumCounts(lead)),
      };
      rows.push({
        id,
        ...(this.meta.status === 'ended' && { debrief: finalDebrief(s, this.meta, s.roundTrace) }),
        roundFlow: roundFlow(s, this.meta),
        costs: { ...round, materialCost, purchaseCost, runningCost, holdingCost, returnsCost, buildCost, made, defectsMade, scrapped, exits,
          ...(s.rules.advanced && {
            wages: s.stats.wageCost ?? 0, electricity: s.stats.energyCost ?? 0,
            kWh: s.stats.energyKWh ?? 0, kgCO2: s.stats.emissionsKg ?? 0,
            stock: s.market?.stock.length ?? 0, ordersCompleted: s.market?.completed ?? 0, ordersMissed: s.market?.missed ?? 0,
            eligibleOrders: (s.market?.completed ?? 0) + (s.market?.missed ?? 0),
          }) },
        name: team ? `Team ${team.no}` : p!.name,
        ...(team ? { teamNo: team.no, members: this.members(id).map((m) => this.players.get(m)!.name) } : {}),
        rank: 0,
        // Apply the refund rate to total equipment cost before rounding the score to cents.
        netWorth: cents(worth.cash + worth.equipment + worth.land),
        worth,
        ...(this.meta.mission && {
          mission: {
            delivered: Math.min(missionDelivered(s.stats, this.meta.mission), this.meta.mission.quantity),
            finishTick: s.missionFinishTick ?? null,
          },
        }),
        ...(!this.meta.mission && competitionScore(this.meta.scoring, s, k.profit, round, challenge)),
        // Exact to the cent for reports. Ranking never uses it (see rankBoardRows).
        revenue: cents(k.revenue),
        // Cash change ranks to the cent, so nearly identical lines do not tie by rounding.
        profit: cents(k.profit),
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
    const unplayed = this.meta.status === 'ended' && voidUnplayedRound(rows);
    if (this.meta.status === 'ended' && !this.meta.campaignCode && (this.meta.rounds ?? 1) > 1) {
      scoreSeries(rows, this.meta.scenario?.seed ?? this.meta.seed, this.meta.past);
    }
    if (this.meta.status === 'ended' && !unplayed && rows[0]?.rank === 1 && !noMissionFinisher(rows)) {
      const winner = this.states.get(rows[0].id)!;
      const stations = stationsOf(winner);
      rows[0].winnerLayout = { floors: winner.floors, stations };
      // A subsequent shipment from the closing layout supersedes the saved plan.
      const units = qualifyingSales(winner, this.meta);
      const saved = winner.deliveredPlan?.units === units ? winner.deliveredPlan
        : winner.heldPlan && shipmentPlan(winner, units);
      if (saved && JSON.stringify(saved.stations) !== JSON.stringify(stations)) {
        rows[0].productiveLayout = { floors: winner.floors, stations: saved.stations,
          ...(saved.fromStock && { fromStock: true }) };
      }
    }
    return rows;
  }
}

const sumCounts = (items: Record<string, number>) => Object.values(items).reduce((sum, n) => sum + n, 0);
const cents = (n: number) => Math.round(n * 100) / 100;

/** Production never ran (ended during preparation or at tick zero): nobody is ranked,
 * scored or awarded series points. Returns whether the round was void. Older rows
 * without elapsed time are never voided. */
export function voidUnplayedRound(rows: BoardRow[]): boolean {
  if (!unplayedRows(rows)) return false;
  for (const r of rows) {
    r.rank = 0;
    r.unplayed = true;
    if (r.score !== undefined) r.score = null;
    delete r.winnerLayout;
    delete r.productiveLayout;
  }
  return true;
}

/** The condition voidUnplayedRound applies, without changing the rows. */
export const unplayedRows = (rows: readonly BoardRow[]) => rows.length > 0 && rows.every(r => r.costs?.elapsedTicks === 0);

/** A delivery race where nobody reached the target has progress ranks but no winner. */
export function noMissionFinisher(rows: BoardRow[]): boolean {
  return rows.some(r => r.mission) && rows.every(r => !r.mission || r.mission.finishTick === null);
}
type RoundTotals = Pick<NonNullable<BoardRow['costs']>,
  'elapsedTicks' | 'inventoryTicks' | 'manufacturedReturns' | 'capitalSpent' | 'manufacturedLeadTicks' | 'operatingProfit'>;

/** These integer counts drive ranking and the instructor export. BigInt stays
 * internal. Weighted sales squared and denominators can exceed Number.MAX_SAFE_INTEGER.
 * Comparisons omit the target because it is identical for all factories across heats. */
function scoreBasis(mode: RoomMeta['scoring'], good: number | undefined, totals?: RoundTotals, target = 1) {
  if (!totals) return;
  const { elapsedTicks, inventoryTicks, capitalSpent, manufacturedLeadTicks, operatingProfit, manufacturedReturns } = totals;
  const minute = 60 * data.tickRate;
  const basis = (numerator: number | bigint, denominator: number | bigint, multiplier = 1) => ({ numerator, denominator, multiplier });
  if (mode === 'operating' && operatingProfit != null) return basis(Math.round(operatingProfit * 100), 100);
  if (mode === 'roi' && operatingProfit != null && capitalSpent != null) return basis(Math.round(operatingProfit * 100), capitalSpent);
  if (mode === 'investment' && capitalSpent != null) return basis(capitalSpent, 1);
  if (mode === 'wip' && inventoryTicks != null && elapsedTicks != null) return basis(inventoryTicks, elapsedTicks);
  if (good == null) return;
  if (mode === 'quality' && manufacturedReturns != null) return basis(good, good + manufacturedReturns, 100);
  if (mode === 'throughput' && elapsedTicks != null) return basis(good, elapsedTicks, minute);
  if (mode === 'efficiency' && inventoryTicks != null) return basis(good, inventoryTicks, minute);
  if (mode === 'weighted' && inventoryTicks != null) {
    return basis(BigInt(good) ** 2n, BigInt(inventoryTicks) * BigInt(target), minute);
  }
  if (mode === 'lead' && manufacturedLeadTicks != null) return basis(manufacturedLeadTicks, good * data.tickRate);
  if (mode === 'balanced' && inventoryTicks != null && capitalSpent != null) {
    return basis(good, BigInt(inventoryTicks) * BigInt(capitalSpent), minute * 100);
  }
}

// For a required percentage q, (100 - q) × good must cover q × returns.
// Use actual product counts even when no good units have shipped yet.
function challengeGap(target: NonNullable<RoomMeta['challenge']>, good: number, returned: number) {
  const q = target.minQuality;
  if (q === 100 && returned > 0) return null;
  const minimumGood = q === 100 ? 0 : Math.ceil(q * returned / (100 - q));
  return Math.max(0, Math.max(target.quantity, minimumGood) - good);
}

function competitionScore(mode: RoomMeta['scoring'], state: GameState, profit: number,
    totals: RoundTotals, challenge?: RoomMeta['challenge']): Partial<BoardRow> {
  if (!mode || mode === 'worth') return {};
  if (mode === 'profit') return { score: cents(profit) };
  if (mode === 'operating' && !challenge) return { score: totals.operatingProfit };
  const local = state.stats.manufacturedSold ?? {};
  const good = challenge ? local[challenge.item] ?? 0 : sumCounts(local);
  const shipments = good + (totals.manufacturedReturns ?? 0);
  const qualityPct = shipments ? 100 * good / shipments : undefined;
  const additionalGoodRequired = challenge && challengeGap(challenge, good, totals.manufacturedReturns ?? 0);
  const required = mode === 'quality' || mode === 'efficiency' ? MIN_GOOD_SALES : 0;
  const basis = scoreBasis(mode, good, totals, challenge?.quantity);
  const eligible = (challenge ? additionalGoodRequired === 0 : good >= required)
    && (mode !== 'roi' || good >= MIN_GOOD_SALES)
    && ((mode !== 'roi' && mode !== 'balanced') || (totals.capitalSpent ?? 0) > 0)
    && (challenge || !requiresChallenge(mode));
  const score = eligible && basis?.denominator
    ? Number(basis.numerator) * basis.multiplier / Number(basis.denominator)
    : mode === 'throughput' && !challenge ? 0 : null;
  return { manufacturedSold: good, score, ...(challenge && { qualityPct, additionalGoodRequired }) };
}

function compareRatios(mode: RoomMeta['scoring'], a: BoardRow, b: BoardRow) {
  const x = scoreBasis(mode, a.manufacturedSold, a.costs);
  const y = scoreBasis(mode, b.manufacturedSold, b.costs);
  // Older campaigns lack the full-round counts. Use their recorded scores.
  if (!x?.denominator || !y?.denominator) return (b.score ?? 0) - (a.score ?? 0);
  // The multiplier is common to all factories under a given scoring rule.
  return Number(BigInt(y.numerator) * BigInt(x.denominator) - BigInt(x.numerator) * BigInt(y.denominator));
}

/** The coordinator repeats the same comparison across all heats. */
export function rankBoardRows(rows: BoardRow[], mission?: DeliveryMission, mode: RoomMeta['scoring'] = 'worth'): BoardRow[] {
  const unqualified = (r: BoardRow) => !mission && mode !== 'worth' && mode !== 'profit' && r.score == null;
  const direction = mode === 'wip' || mode === 'lead' || mode === 'investment' ? -1 : 1;
  const score = (a: BoardRow, b: BoardRow) => {
    if (mission && a.mission && b.mission) return compareMission(a.mission, b.mission);
    if (mode === 'worth') return b.netWorth - a.netWorth;
    if (mode === 'profit') return b.profit - a.profit;
    // A missing score must lose even against negative returns or a high cost.
    if (unqualified(a) || unqualified(b)) return Number(unqualified(a)) - Number(unqualified(b));
    return direction * compareRatios(mode, a, b) || (b.manufacturedSold ?? 0) - (a.manufacturedSold ?? 0);
  };
  // Revenue only orders the display of tied rows. Whole dollars keep the order used
  // before revenue was reported in cents; score() alone decides shared ranks.
  rows.sort((a, b) => score(a, b) || (mission ? 0 : Math.round(b.revenue) - Math.round(a.revenue))
    || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  rows.forEach((r, i) => { r.rank = unqualified(r) ? 0 : i > 0 && score(r, rows[i - 1]) === 0 ? rows[i - 1].rank : i + 1; });
  return rows;
}

/** Strip instructor-only details before sending any live standings to students. */
export function studentRows(rows: BoardRow[], final: boolean): BoardRow[] {
  if (final) return rows;
  return rows.map(({ condition, goodSold, ...visible }) => {
    if ('costs' in visible) delete visible.costs;
    delete visible.debrief;
    delete visible.roundFlow;
    if ('winnerLayout' in visible) delete visible.winnerLayout;
    if ('productiveLayout' in visible) delete visible.productiveLayout;
    // Held results keep official placings only. Operating results wait for release.
    if (visible.series) visible.series = { ...visible.series,
      rounds: visible.series.rounds.map(({ seed, rank, points }) => ({ seed, rank, points })) };
    return visible;
  });
}

/** Results as CSV for the instructor's records. */
export function resultsCsv(core: RoomCore, rows: BoardRow[]): string {
  // Roster insertion order survives reloads and stays independent of standings.
  const seats = new Map(Array.from(core.players.keys(), (id, index) => [id, index + 1]));
  return boardCsv(core.meta, rows, seats);
}

export function boardCsv(meta: Pick<RoomMeta, 'title' | 'code' | 'durationSec' | 'preparationSec' | 'teamSize' | 'mission' | 'scoring' | 'challenge' | 'scenario' | 'defectRate' | 'round' | 'rounds'>, rows: BoardRow[], seats: ReadonlyMap<string, number>): string {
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
  // Keep the original throughput and lead columns for existing gradebooks.
  head.push('recent_window_seconds', 'recent_all_throughput_per_min', 'recent_all_avg_lead_time_sec',
    'round_eligible_deliveries', 'round_eligible_throughput_per_min', 'round_eligible_avg_lead_time_sec');
  const advanced = rows.some(r=>r.costs?.stock !== undefined);
  if (advanced) head[head.indexOf('wip')] = 'on_site_inventory';
  if (advanced) head.push('wages_in_running','power_in_running','kwh','kg_co2e','finished_stock','orders_met','orders_missed');
  head.push('factory_entry_seconds', 'participation_seconds');
  if (advanced) head.push('eligible_orders');
  head.push('seat', 'elapsed_seconds', 'round_mean_inventory', 'manufactured_returns');
  head.push('operating_profit', 'capital_spent', 'inventory_unit_ticks', 'manufactured_lead_ticks');
  // Final measures after the always-present columns. Blank means not measured.
  head.push(...measureHead);
  const budget = meta.scenario?.capitalBudget;
  if (budget != null) head.push('capital_budget');
  const mission = meta.mission;
  const challenge = !mission && meta.challenge;
  if (challenge) head.push('challenge_item', 'challenge_quantity', 'challenge_min_quality_pct', 'quality_pct');
  if (mission) head.push('mission_item', 'mission_target', 'delivered', 'finish_seconds');
  if (mission?.manufacturedOnly) head.push('manufactured_only');
  const custom = !mission && meta.scoring && meta.scoring !== 'worth';
  if (custom) head.push('scoring', 'score', 'manufactured_good_sales', 'eligible');
  const ratio = custom && meta.scoring !== 'profit';
  if (ratio) head.push('score_numerator', 'score_denominator', 'score_multiplier');
  const rounds = meta.rounds ?? 1;
  if (rounds > 1) {
    head.push('round', 'series_rank', 'series_points');
    for (let i = 1; i <= rounds; i++) head.push(`round_${i}_seed`, `round_${i}_rank`, `round_${i}_points`);
  }
  if (teamMode) head.push('members');
  head.push(...lifetimeHead);
  const lines = rows.map((r) => {
    const cells: (string | number)[] = [r.rank || '', r.name, r.netWorth, r.revenue, r.profit, r.throughputPerMin, r.wip, r.throughputPerMin ? r.leadSec : '', r.machines, r.defectsReturned, r.defectsCaught];
    const c = r.costs;
    const amount = (v?: number) => v == null ? '' : Number(v.toFixed(2));
    cells.push(amount(r.worth?.cash), amount(r.worth?.equipment), amount(r.worth?.land),
      amount(c?.materialCost), amount(c?.purchaseCost), amount(c?.runningCost), amount(c?.holdingCost),
      amount(c?.returnsCost), amount(c?.buildCost), c?.made ?? '', c?.defectsMade ?? '', c?.scrapped ?? '', c?.exits ?? '');
    cells.push(c?.elapsedTicks == null ? '' : Math.min(60, c.elapsedTicks / data.tickRate),
      r.throughputPerMin, r.throughputPerMin ? r.leadSec : '',
      r.roundFlow?.deliveries ?? '', r.roundFlow?.throughputPerMin ?? '', r.roundFlow?.leadSec ?? '');
    if (advanced) cells.push(amount(c?.wages), amount(c?.electricity), amount(c?.kWh), amount(c?.kgCO2),
      c?.stock ?? '', c?.ordersCompleted ?? '', c?.ordersMissed ?? '');
    cells.push(c?.participationTicks == null || c.elapsedTicks == null ? '' : (c.elapsedTicks - c.participationTicks) / data.tickRate,
      c?.participationTicks == null ? '' : c.participationTicks / data.tickRate);
    if (advanced) cells.push(c?.eligibleOrders ?? '');
    const seat = r.teamNo !== undefined ? 'T' + r.teamNo : seats.has(r.id) ? 'S' + seats.get(r.id) : '';
    cells.push(seat, c?.elapsedTicks == null ? '' : c.elapsedTicks / data.tickRate,
      c?.elapsedTicks && c.inventoryTicks != null ? c.inventoryTicks / c.elapsedTicks : '', c?.manufacturedReturns ?? '');
    cells.push(c?.operatingProfit ?? '', c?.capitalSpent ?? '', c?.inventoryTicks ?? '', c?.manufacturedLeadTicks ?? '');
    cells.push(...measureCells(r));
    if (budget != null) cells.push(budget);
    if (challenge) cells.push(challenge.item, challenge.quantity, challenge.minQuality, r.qualityPct ?? '');
    if (mission && r.mission) {
      const { delivered, finishTick } = r.mission;
      cells.push(mission.item, mission.quantity, delivered, finishTick === null ? '' : (finishTick * TICK_MS) / 1000);
    }
    if (mission?.manufacturedOnly) cells.push('yes');
    if (custom) cells.push(meta.scoring!, r.score ?? '', r.manufacturedSold ?? '', r.score == null ? 'no' : 'yes');
    if (ratio) {
      const basis = scoreBasis(meta.scoring, r.manufacturedSold, c, meta.challenge?.quantity);
      cells.push(basis?.numerator.toString() ?? '', basis?.denominator.toString() ?? '', basis?.multiplier ?? '');
    }
    if (rounds > 1) {
      cells.push(meta.round ?? 1, r.series?.rank || '', r.series?.points ?? '');
      for (let i = 0; i < rounds; i++) {
        const result = r.series?.rounds[i];
        cells.push(result?.seed ?? '', result?.rank || '', result?.points ?? '');
      }
    }
    if (teamMode) cells.push((r.members ?? []).join('; '));
    cells.push(...lifetimeCells(r));
    return cells.map(esc).join(',');
  });
  const format = teamMode ? `, teams of up to ${meta.teamSize}` : ', solo';
  const quality = `, defect rate ${Math.round((meta.defectRate ?? 0) * 100)}%`;
  return [`# ${meta.title.replace(/[\r\n]+/g, ' ')} (${meta.code}), scheduled ${meta.durationSec / 60} min${meta.preparationSec ? ', preparation ' + meta.preparationSec / 60 + ' min' : ''}${format}${quality}`, head.join(','), ...lines].join('\n') + '\n';
}
