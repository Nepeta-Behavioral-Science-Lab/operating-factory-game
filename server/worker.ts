// Cloudflare Worker entry: serves the game files and the competition API.
// Each competition room is one Durable Object, addressed by its room code.
//
//   POST /api/rooms                      create a room            -> { code, hostKey }
//   GET  /api/rooms/:code/info           public competition brief
//   POST /api/rooms/:code/join           join as a player         -> { playerId, token }
//   GET  /api/rooms/:code/ws?...         WebSocket (player: id & token, host: key)
//   GET  /api/rooms/:code/results.csv?key=...   results for the host

import { Campaign } from './campaign';
export { Campaign };
import { DurableObject } from 'cloudflare:workers';
import { CREDIT_LIMIT_CHOICES, DEFAULT_CREDIT_LIMIT, DEFAULT_DATA, DEFAULT_DEFECT_RATE, DEFECT_RATE_CHOICES, EXPANSION_PRESETS, deserialize, expansionLayoutError, maxStartTier, serialize, type Action, type ExpansionLayout } from '../src/engine';
import {
  SCORING_MODES, challengeError, scenarioError, CODE_ALPHABET, CODE_LENGTH, MAX_DURATION_MIN, MIN_DURATION_MIN, MAX_PREPARATION_MIN, cancellationError, deliveryItems, deliveryMissionError, normaliseCode, teamSettingsError, MAX_CAMPAIGN_PLAYERS, MAX_CAMPAIGN_TEAMS, MAX_TEAM_SIZE, TICK_MS, isCampaignCode,
  type BoardRow, type CampaignStandings, type ClientMsg, type CreateRoomRequest, type JoinResponse, type RoomInfo, type DeliveryMission, type ServerMsg,
} from '../src/shared/protocol';
import { MAPS, RoomCore, randomId, resultsCsv, studentRows, type PlayerRec, type RoomMeta, type TeamRec } from './room-core';

/** Team settings of a new room, as stored in its metadata. */
export interface RoomSettings {
  preparationSec?: number;
  scenario?: CreateRoomRequest['scenario'];
  assistance?: CreateRoomRequest['assistance'];
  mission?: DeliveryMission;
  scoring?: CreateRoomRequest['scoring'];
  challenge?: CreateRoomRequest['challenge'];
  teamSize: number;
  teamCount: number;
  lobbyPick: boolean;
  expansion: boolean;
  startTier: number;
  maxTier?: number;
  layout: ExpansionLayout;
  defectRate: number;
  /** Missing in campaigns made before credit: no credit. */
  creditLimit?: number;
}

export interface Env {
  ROOM: DurableObjectNamespace<Room>;
  CAMPAIGN: DurableObjectNamespace<Campaign>;
  ASSETS: Fetcher;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

function newCode(): string {
  const bytes = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);

    const campaign = url.pathname === '/api/campaigns';
    if ((campaign || url.pathname === '/api/rooms') && req.method === 'POST') {
      let body: Partial<CreateRoomRequest>;
      try {
        body = (await req.json()) as Partial<CreateRoomRequest>;
      } catch {
        return json({ error: 'Invalid request.' }, 400);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Invalid request.' }, 400);
      if (body.assistance !== undefined && !['guided', 'standard', 'exam'].includes(body.assistance)) {
        return json({ error: 'Invalid assistance level.' }, 400);
      }
      if (body.scoring !== undefined && !SCORING_MODES.includes(body.scoring)) return json({ error: 'Invalid scoring mode.' }, 400);
      const scenarioErr = scenarioError(body.scenario);
      if (scenarioErr) return json({ error: scenarioErr }, 400);
      const missionErr = deliveryMissionError(body.mission);
      if (missionErr) return json({ error: missionErr }, 400);
      const durationMin = Number(body.durationMin);
      if (!(durationMin >= MIN_DURATION_MIN && durationMin <= MAX_DURATION_MIN)) {
        return json({ error: `Duration must be ${MIN_DURATION_MIN} to ${MAX_DURATION_MIN} minutes.` }, 400);
      }
      const { preparationSec } = body;
      if (preparationSec !== undefined && (!Number.isInteger(preparationSec) || preparationSec < 0 ||
          preparationSec > MAX_PREPARATION_MIN * 60 || preparationSec % 60 !== 0)) {
        return json({ error: `Preparation must be 0 to ${MAX_PREPARATION_MIN} whole minutes.` }, 400);
      }
      const title = String(body.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Factory competition';
      const highestTier = maxStartTier(MAPS[Object.keys(MAPS)[0]], DEFAULT_DATA);
      const maxTier = body.maxTier ?? highestTier;
      const teams: RoomSettings = {
        preparationSec,
        scenario: body.scenario,
        assistance: body.assistance ?? 'standard',
        scoring: body.mission ? undefined : body.scoring,
        challenge: body.challenge,
        mission: body.mission && { item: body.mission.item, quantity: body.mission.quantity,
          ...(body.mission.manufacturedOnly && { manufacturedOnly: true }) },
        teamSize: Number(body.teamSize ?? 1),
        teamCount: Number(body.teamCount ?? 0),
        lobbyPick: body.lobbyPick !== false,
        expansion: body.expansion !== false,
        startTier: Number(body.startTier ?? 1),
        maxTier,
        layout: body.expansionLayout ?? EXPANSION_PRESETS.standard,
        defectRate: Number(body.defectRate ?? DEFAULT_DEFECT_RATE),
        creditLimit: Number(body.creditLimit ?? DEFAULT_CREDIT_LIMIT),
      };
      const layoutErr = expansionLayoutError(teams.layout);
      if (layoutErr) return json({ error: layoutErr }, 400);
      teams.layout = { areas: teams.layout.areas, startShare: teams.layout.startShare, sizes: teams.layout.sizes };
      if (!(DEFECT_RATE_CHOICES as readonly number[]).includes(teams.defectRate)) {
        return json({ error: 'Unknown defect rate.' }, 400);
      }
      if (!(CREDIT_LIMIT_CHOICES as readonly number[]).includes(teams.creditLimit!)) {
        return json({ error: 'Unknown credit limit.' }, 400);
      }
      if (!(Number.isInteger(teams.startTier) && teams.startTier >= 1 && teams.startTier <= highestTier)) {
        return json({ error: 'Unknown start tier.' }, 400);
      }
      if (!(Number.isInteger(maxTier) && maxTier >= 1 && maxTier <= highestTier)) {
        return json({ error: 'Unknown max tier.' }, 400);
      }
      if (teams.startTier > maxTier) return json({ error: 'Start tier must be at or below max tier.' }, 400);
      if (teams.mission && !deliveryItems(maxTier).includes(teams.mission.item)) {
        return json({ error: 'The mission item is above the maximum tier.' }, 400);
      }
      const challengeErr = challengeError(teams.challenge, teams.scoring, maxTier);
      if (challengeErr) return json({ error: challengeErr }, 400);
      let capacity = Number(body.capacity ?? MAX_CAMPAIGN_PLAYERS);
      if (campaign) {
        if (!Number.isInteger(teams.teamSize) || teams.teamSize < 1 || teams.teamSize > MAX_TEAM_SIZE) return json({ error: 'Invalid team size.' }, 400);
        if (teams.teamSize > 1) {
          if (!Number.isInteger(teams.teamCount) || teams.teamCount < 2 || teams.teamCount > MAX_CAMPAIGN_TEAMS) return json({ error: 'Invalid team count.' }, 400);
          capacity = teams.teamCount * teams.teamSize;
        }
        if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAMPAIGN_PLAYERS) return json({ error: 'Invalid campaign capacity.' }, 400);
      } else {
        const teamErr = teamSettingsError(teams.teamSize, teams.teamCount);
        if (teamErr) return json({ error: teamErr }, 400);
      }
      if (teams.teamSize === 1) teams.teamCount = 0;
      // Retry on the rare code collision.
      for (let i = 0; i < 5; i++) {
        if (campaign) {
          const code = 'C' + newCode();
          const coordinator = env.CAMPAIGN.get(env.CAMPAIGN.idFromName(code));
          const r = await coordinator.init(code, title, Math.round(durationMin * 60), teams, capacity);
          if (r) return json(r);
          continue;
        }
        const code = newCode();
        const stub = env.ROOM.get(env.ROOM.idFromName(code));
        const r = await stub.init(code, title, Math.round(durationMin * 60), teams);
        if (r) return json(r);
      }
      return json({ error: 'Could not create a room. Please try again.' }, 503);
    }

    const campaignRoute = /^\/api\/campaigns\/([A-Za-z0-9]+)\/(?:info|join|board|start|pause|resume|end|cancel|results\.csv)$/.exec(url.pathname);
    if (campaignRoute) {
      const code = campaignRoute[1].toUpperCase();
      if (!isCampaignCode(code)) return json({ error: 'Campaign not found.' }, 404);
      return env.CAMPAIGN.get(env.CAMPAIGN.idFromName(code)).fetch(req);
    }

    const m = /^\/api\/rooms\/([A-Za-z0-9]+)\/(info|join|ws|cancel|results\.csv)$/.exec(url.pathname);
    if (!m) return json({ error: 'Not found.' }, 404);
    const code = normaliseCode(m[1]);
    if (code.length !== CODE_LENGTH) return json({ error: 'Room not found.' }, 404);
    const stub = env.ROOM.get(env.ROOM.idFromName(code));
    return stub.fetch(req);
  },
} satisfies ExportedHandler<Env>;

/** How often the leaderboard is refreshed and states are saved while a competition runs. */
const TICK_ALARM_MS = 5000;
/** Every this many alarms, each player also gets a full snapshot to correct any drift. */
const SNAPSHOT_EVERY = 12;
/** In a team competition, members get the shared factory this long after a teammate's action
 *  (several quick actions, such as a conveyor drag, share one snapshot). */
const TEAM_SYNC_MS = 150;

export class Room extends DurableObject<Env> {
  private core: RoomCore | null = null;
  private loading?: Promise<void>;
  private alarmCount = 0;
  private finalSavePending = false;
  private campaignStartPending = false;
  private standings?: CampaignStandings;
  /** Team factories waiting to be sent to their members after an action. */
  private teamSyncPending = new Set<string>();
  private teamSyncTimer: ReturnType<typeof setTimeout> | null = null;

  /** Create the room. Returns null if the code is already in use. */
  async init(code: string, title: string, durationSec: number, teams?: RoomSettings): Promise<{ code: string; hostKey: string } | null> {
    await this.load();
    if (this.core) return null;
    return this.createRoom(code, title, durationSec, teams);
  }

  private async createRoom(code: string, title: string, durationSec: number, teams?: RoomSettings,
    campaign?: { code: string; seed: number; teamOffset: number }) {
    const now = Date.now();
    const meta: RoomMeta = {
      code, title, hostKey: randomId(24), mapId: Object.keys(MAPS)[0], durationSec,
      preparationSec: teams?.preparationSec,
      assistance: teams?.assistance ?? 'standard',
      mission: teams?.mission,
      scoring: teams?.scoring,
      challenge: teams?.challenge,
      status: 'lobby', createdAt: now, startedAt: 0, endedAt: 0, seed: campaign?.seed ?? teams?.scenario?.seed ?? ((now ^ 0x5bd1e995) >>> 0),
      ...(campaign && { campaignCode: campaign.code, teamOffset: campaign.teamOffset }),
      teamSize: teams?.teamSize ?? 1, teamCount: teams?.teamCount ?? 0, lobbyPick: teams?.lobbyPick ?? true,
      expansion: teams?.expansion ?? true,
      startTier: teams?.startTier ?? 1,
      maxTier: teams?.maxTier,
      layout: teams?.layout,
      defectRate: teams?.defectRate ?? DEFAULT_DEFECT_RATE,
      creditLimit: teams?.creditLimit ?? 0,
      scenario: teams?.scenario,
    };
    this.core = new RoomCore(meta);
    this.save(true);
    // Rooms clean themselves up three days after creation.
    await this.ctx.storage.setAlarm(now + TICK_ALARM_MS);
    return { code, hostKey: meta.hostKey };
  }

  private load(): Promise<void> {
    return this.loading ??= this.restore().catch(err => { this.loading = undefined; throw err; });
  }

  private async restore() {
    const meta = await this.ctx.storage.get<RoomMeta>('meta');
    if (!meta) return;
    const core = new RoomCore(meta);
    const players = (await this.ctx.storage.get<PlayerRec[]>('players')) ?? [];
    for (const p of players) core.players.set(p.id, p);
    const teams = await this.ctx.storage.get<TeamRec[]>('teams');
    if (teams?.length) {
      core.teams.clear();
      for (const t of teams) {
        // Older rooms could persist a closed team after its last member left.
        if (t.complete && !core.members(t.id).length) t.complete = false;
        core.teams.set(t.id, t);
      }
    }
    const factories = core.teamMode ? [...core.teams.keys()] : players.map((p) => p.id);
    const keys = factories.map((id) => `s:${id}`);
    for (let i = 0; i < keys.length; i += 128) {
      const got = await this.ctx.storage.get<string>(keys.slice(i, i + 128));
      for (const [k, v] of got) core.states.set(k.slice(2), deserialize(v));
    }
    if (meta.campaignCode) this.standings = await this.ctx.storage.get<CampaignStandings>('standings');
    this.core = core;
  }

  private save(roster = false) {
    const core = this.core!;
    const storage = this.ctx.storage;
    // The room status, delivery counts and first finish ticks must survive as one checkpoint.
    storage.transactionSync(() => {
      storage.kv.put('meta', core.meta);
      if (roster) {
        storage.kv.put('players', [...core.players.values()]);
        storage.kv.put('teams', [...core.teams.values()]);
      }
      for (const id of core.dirty) {
        const state = core.states.get(id);
        if (state) storage.kv.put(`s:${id}`, serialize(state));
      }
    });
    core.dirty.clear();
  }

  /** A belt drag can generate many actions. Persist just the changed factory before each acknowledgement. */
  private saveAction(factory: string, tick: number): boolean {
    const core = this.core!;
    const key = `s:${factory}`;
    const kv = this.ctx.storage.kv;
    try {
      kv.put(key, serialize(core.states.get(factory)!));
      core.dirty.delete(factory);
      return true;
    } catch {
      // Restore the last accepted action and replay only elapsed simulation time.
      // A retry or the next alarm must never commit the rejected change.
      try {
        const saved = kv.get<string>(key);
        if (!saved) throw new Error('Missing factory checkpoint.');
        core.states.set(factory, deserialize(saved));
        core.advance(factory, tick);
      } catch {
        this.ctx.abort('Unable to recover the factory checkpoint.');
      }
      return false;
    }
  }

  /** Internal RPCs called by the campaign coordinator. They are not public HTTP routes. */
  async campaignInit(code: string, campaignCode: string, title: string, durationSec: number, settings: RoomSettings, seed: number, teamOffset = 0): Promise<boolean> {
    await this.load();
    if (this.core) return this.core.meta.campaignCode === campaignCode && this.core.meta.teamOffset === teamOffset;
    await this.createRoom(code, title, durationSec, settings, { code: campaignCode, seed, teamOffset });
    return true;
  }

  private async campaignCore(code: string) {
    await this.load();
    if (!this.core || this.core.meta.campaignCode !== code) throw new Error('Campaign room unavailable.');
    return this.core;
  }

  async campaignJoin(code: string, requestId: string, name: string, localTeamNo: number | null): Promise<JoinResponse | { error: string }> {
    const core = await this.campaignCore(code);
    if (core.meta.status === 'cancelled') return { error: 'This competition was cancelled.' };
    const prior = [...core.players.values()].find(p => p.campaignReceipt === requestId);
    if (prior) {
      // A storage error may have interrupted the first request after it allocated this seat in memory.
      this.save(true);
      return { playerId: prior.id, token: prior.token };
    }
    if (core.meta.frozenAt !== undefined || core.timeUp(Date.now())) return { error: 'This competition has ended.' };
    const team = localTeamNo === null ? undefined : core.teams.get(`T${localTeamNo}`);
    if (core.teamMode !== !!team) return { error: 'Team not found.' };
    const result = core.join(name, Date.now(), team?.code);
    if (!result.ok) return { error: result.error };
    result.player.campaignReceipt = requestId;
    this.save(true);
    if (team) {
      for (const ws of this.ctx.getWebSockets('player')) {
        const id = (ws.deserializeAttachment() as { id: string }).id;
        if (core.players.get(id)?.team === team.id) this.send(ws, { t: 'room', room: this.playerInfo(id), serverTime: Date.now() });
      }
    }
    return { playerId: result.player.id, token: result.player.token };
  }

  async campaignClock(code: string, startedAt: number, endedAt: number, pausedAt?: number, revision = 0): Promise<void> {
    const core = await this.campaignCore(code);
    if (core.meta.status === 'cancelled') return;
    // A slower RPC from a previous board refresh must not undo a newer host command.
    if (revision < (core.meta.clockRevision ?? 0)) return;
    if (revision > (core.meta.clockRevision ?? 0) && core.meta.status !== 'ended') {
      core.meta.clockRevision = revision;
      core.meta.startedAt = startedAt;
      core.meta.pausedAt = pausedAt;
      core.advanceAll(Date.now());
      this.campaignStartPending = true;
    }
    if (startedAt && core.meta.status === 'lobby') {
      // The coordinator sends production time. RoomCore.start expects the
      // opening of preparation, even when a new heat joins after production.
      const err = core.start(startedAt - (core.meta.preparationSec ?? 0) * 1000, true);
      if (err) throw new Error(err);
      this.campaignStartPending = true;
    }
    if (this.campaignStartPending) {
      this.save(true);
      const next = Date.now() + TICK_ALARM_MS;
      await this.ctx.storage.setAlarm(pausedAt === undefined ? Math.min(next, startedAt + core.meta.durationSec * 1000) : next);
      if (!this.campaignStartPending) return;
      this.campaignStartPending = false;
      this.broadcastRoom();
      for (const ws of this.ctx.getWebSockets('player')) this.sendSnapshot(ws, (ws.deserializeAttachment() as { id: string }).id);
    }
    if (endedAt && (core.meta.status !== 'ended' || this.finalSavePending)) await this.finish(endedAt);
  }

  async campaignCancel(code: string, cancelledAt: number): Promise<void> {
    await this.campaignCore(code);
    await this.cancelRoom(cancelledAt);
  }

  async campaignFreeze(code: string, requestedEnd: number): Promise<number> {
    const core = await this.campaignCore(code);
    if (core.meta.status === 'ended' || core.meta.status === 'cancelled') return core.meta.endedAt;
    if (core.meta.frozenAt !== undefined) {
      this.save();
      return core.meta.frozenAt;
    }
    // Never roll back a previously acknowledged simulation tick when the host ends a campaign.
    let cutoff = requestedEnd;
    for (const state of core.states.values()) {
      if (state.tick > 0) cutoff = Math.max(cutoff, core.meta.startedAt + state.tick * TICK_MS);
    }
    core.meta.frozenAt = Math.min(cutoff, core.meta.startedAt + core.meta.durationSec * 1000);
    this.save();
    return core.meta.frozenAt;
  }

  async campaignBoard(code: string, asOf = Date.now()): Promise<BoardRow[]> {
    const core = await this.campaignCore(code);
    if (core.meta.status === 'cancelled') return [];
    if (core.meta.status === 'running') {
      // An action can cross a tick boundary while the coordinator's RPC is in flight.
      // No factory can rewind. Bring its peers up to the latest official tick instead.
      let sample = Math.min(asOf, Date.now());
      for (const state of core.states.values()) {
        if (state.tick > 0) sample = Math.max(sample, core.meta.startedAt + state.tick * TICK_MS);
      }
      core.advanceAll(sample);
      this.save();
    }
    return core.leaderboard();
  }

  async campaignStandings(update: CampaignStandings): Promise<void> {
    const core = await this.campaignCore(update.code);
    if (core.meta.status === 'cancelled') return;
    // A late live update or retried RPC must never replace a newer board or a recorded final.
    if (this.standings && (this.standings.final || (!update.final && this.standings.asOf >= update.asOf))) return;
    this.ctx.storage.kv.put('standings', update);
    this.standings = update;
    for (const ws of this.ctx.getWebSockets('player')) {
      this.sendCampaignBoard(ws, (ws.deserializeAttachment() as { id: string }).id);
    }
  }

  private sendCampaignBoard(ws: WebSocket, id: string) {
    const board = this.standings;
    const core = this.core!;
    if (!board || core.meta.status === 'cancelled' || !core.players.has(id)) return;
    const factory = core.factoryOf(id);
    const team = factory && core.teams.get(factory);
    const globalId = team ? `T${team.no + (core.meta.teamOffset ?? 0)}` : `${core.meta.code}:${id}`;
    this.send(ws, {
      t: 'board', campaignCode: board.code, serverTime: board.asOf, final: board.final,
      total: board.total, rows: board.top, you: board.own.find(row => row.id === globalId),
    });
  }

  private playerInfo(id: string): RoomInfo {
    const core = this.core!;
    if (!core.meta.campaignCode) return core.infoFor(id);
    const info = core.info(false);
    const team = core.teams.get(core.players.get(id)?.team ?? '');
    info.yourTeam = team?.id;
    if (team) info.teams = [{
      id: team.id, no: team.no + (core.meta.teamOffset ?? 0), complete: team.complete === true,
      members: core.members(team.id).map(member => ({ id: member, name: core.players.get(member)!.name })),
    }];
    return info;
  }

  private async saveTeams() {
    await this.ctx.storage.put('teams', [...this.core!.teams.values()]);
  }

  private async saveRoster() {
    const core = this.core!;
    await this.ctx.storage.put({ players: [...core.players.values()], teams: [...core.teams.values()] });
  }

  private onlinePlayers(): Set<string> {
    const set = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as { role: string; id?: string } | null;
      if (a?.role === 'player' && a.id) set.add(a.id);
    }
    return set;
  }

  private send(ws: WebSocket, msg: ServerMsg) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* socket already closed */
    }
  }

  private broadcastRoom() {
    const core = this.core!;
    const now = Date.now();
    const hostInfo = core.infoFor(undefined, this.onlinePlayers());
    for (const ws of this.ctx.getWebSockets('host')) this.send(ws, { t: 'room', room: hostInfo, serverTime: now });
    // In a team competition each player also learns their own team (and its join code).
    const shared = core.teamMode ? null : core.info(false);
    for (const ws of this.ctx.getWebSockets('player')) {
      const id = (ws.deserializeAttachment() as { id: string }).id;
      this.send(ws, { t: 'room', room: shared ?? this.playerInfo(id), serverTime: now });
    }
  }

  /** Send a team's shared factory to all of its connected members, shortly after a change. */
  private queueTeamSync(factory: string) {
    this.teamSyncPending.add(factory);
    if (this.teamSyncTimer) return;
    this.teamSyncTimer = setTimeout(() => {
      this.teamSyncTimer = null;
      const due = new Set(this.teamSyncPending);
      this.teamSyncPending.clear();
      const core = this.core;
      if (!core) return;
      for (const ws of this.ctx.getWebSockets('player')) {
        const id = (ws.deserializeAttachment() as { id: string }).id;
        if (due.has(core.factoryOf(id) ?? '')) this.sendSnapshot(ws, id);
      }
    }, TEAM_SYNC_MS);
  }

  private broadcastBoard(withSnapshots = false) {
    const core = this.core!;
    if (core.meta.status === 'cancelled') return;
    if (core.meta.campaignCode) {
      // Campaign standings come from the coordinator. Keep periodic team snapshots local.
      if (withSnapshots) {
        for (const ws of this.ctx.getWebSockets('player')) this.sendSnapshot(ws, (ws.deserializeAttachment() as { id: string }).id);
      }
      return;
    }
    // A reconnect can trigger a board between alarms, just after one player has acted.
    const now = Date.now();
    if (core.meta.status === 'running') core.advanceAll(now);
    const rows = core.leaderboard();
    const final = core.meta.status === 'ended';
    const visible = studentRows(rows, final);
    const top = visible.slice(0, 10);
    for (const ws of this.ctx.getWebSockets('host')) this.send(ws, { t: 'board', final, rows, total: rows.length, serverTime: now });
    const byId = new Map(visible.map((r) => [r.id, r]));
    for (const ws of this.ctx.getWebSockets('player')) {
      const a = ws.deserializeAttachment() as { id: string };
      this.send(ws, { t: 'board', final, rows: top, total: rows.length, you: byId.get(core.factoryOf(a.id) ?? ''), serverTime: now });
      if (withSnapshots) this.sendSnapshot(ws, a.id);
    }
  }

  /** Send a player the factory they work on (their team's, in a team competition). */
  private sendSnapshot(ws: WebSocket, playerId: string) {
    const core = this.core!;
    if (core.meta.status === 'cancelled') return;
    const s = core.states.get(core.factoryOf(playerId) ?? '');
    if (!s) return;
    const { deliveredPlan, heldPlan, roundTrace, ...snapshot } = s;
    this.send(ws, { t: 'snapshot', state: serialize(snapshot), serverTime: Date.now() });
  }

  private async cancelRoom(now: number) {
    const core = this.core!;
    const { status, endedAt } = core.meta;
    core.cancel(now);
    try {
      this.save();
    } catch (e) {
      Object.assign(core.meta, { status, endedAt });
      throw e;
    }
    this.finalSavePending = false;
    this.campaignStartPending = false;
    this.broadcastRoom();
    await this.ctx.storage.setAlarm(core.meta.createdAt + 3 * 24 * 3600 * 1000 + 1000);
  }

  private async finish(now: number) {
    const core = this.core!;
    if (core.meta.status === 'cancelled') return;
    core.end(now);
    this.finalSavePending = true;
    this.save();
    this.finalSavePending = false;
    this.broadcastRoom();
    this.broadcastBoard(true);
  }

  async alarm() {
    await this.load();
    const core = this.core;
    if (!core) return;
    const now = Date.now();
    if (now - core.meta.createdAt > 3 * 24 * 3600 * 1000) {
      await this.ctx.storage.deleteAll();
      this.core = null;
      return;
    }
    if (this.finalSavePending) await this.finish(now);
    if (core.meta.status === 'running' && core.meta.pausedAt === undefined) {
      if (core.timeUp(now)) {
        // A host pause may still be in flight. Only the campaign coordinator can end a heat.
        if (!core.meta.campaignCode) await this.finish(now);
      } else {
        if (core.meta.campaignCode) core.advanceAll(now);
        this.alarmCount++;
        this.broadcastBoard(this.alarmCount % SNAPSHOT_EVERY === 0);
        this.save();
      }
    }
    if (core.meta.status === 'running') {
      const endAt = core.meta.startedAt + core.meta.durationSec * 1000;
      const waiting = core.meta.campaignCode || core.meta.pausedAt !== undefined;
      await this.ctx.storage.setAlarm(waiting ? now + TICK_ALARM_MS : Math.min(now + TICK_ALARM_MS, endAt));
    } else {
      await this.ctx.storage.setAlarm(core.meta.createdAt + 3 * 24 * 3600 * 1000 + 1000);
    }
  }

  async fetch(req: Request): Promise<Response> {
    await this.load();
    const core = this.core;
    if (!core) return json({ error: 'Room not found.' }, 404);
    const url = new URL(req.url);
    const now = Date.now();

    if (core.meta.campaignCode && !url.pathname.endsWith('/ws')) return json({ error: 'Use the campaign code.' }, 403);
    if (url.pathname.endsWith('/info') && req.method === 'GET') {
      const { title, durationSec, preparationSec, mission, scoring, challenge, scenario, startTier, maxTier, status } = core.meta;
      return json({ title, durationSec, preparationSec, mission, scoring, challenge, scenario, startTier, maxTier, ...(status === 'cancelled' && { status }) });
    }

    if (url.pathname.endsWith('/cancel') && req.method === 'POST') {
      if (url.searchParams.get('key') !== core.meta.hostKey) return json({ error: 'Host key required.' }, 403);
      const body = await req.json().catch(() => null) as { confirmation?: unknown } | null;
      if (core.meta.status === 'ended') return json({ error: 'This competition has ended.' }, 409);
      if (core.meta.status !== 'cancelled') {
        const error = cancellationError(core.meta.code, core.meta.status === 'running', body?.confirmation);
        if (error) return json({ error }, 409);
      }
      await this.cancelRoom(Date.now());
      return json({ room: core.infoFor(undefined, this.onlinePlayers()) });
    }

    if (url.pathname.endsWith('/join') && req.method === 'POST') {
      let name = '';
      let team = '';
      try {
        const body = (await req.json()) as { name?: string; team?: string };
        name = String(body.name ?? '');
        team = String(body.team ?? '');
      } catch {
        return json({ error: 'Invalid request.' }, 400);
      }
      const r = core.join(name, Date.now(), team);
      if (!r.ok) return json({ error: r.error }, 400);
      await this.saveRoster();
      this.save();
      this.broadcastRoom();
      return json({ playerId: r.player.id, token: r.player.token });
    }

    if (url.pathname.endsWith('/results.csv')) {
      if (url.searchParams.get('key') !== core.meta.hostKey) return json({ error: 'Not allowed.' }, 403);
      if (core.meta.status === 'cancelled') return json({ error: 'This competition was cancelled.' }, 409);
      if (core.meta.status === 'running') core.advanceAll(now);
      return new Response(resultsCsv(core, core.leaderboard()), {
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="results-${core.meta.code}.csv"`,
        },
      });
    }

    if (url.pathname.endsWith('/ws')) {
      if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'Expected a WebSocket.' }, 426);
      const key = url.searchParams.get('key');
      const id = url.searchParams.get('id') ?? '';
      const token = url.searchParams.get('token') ?? '';
      let role: 'host' | 'player';
      if (key && key === core.meta.hostKey) role = 'host';
      else if (core.auth(id, token)) role = 'player';
      else return json({ error: 'Not allowed.' }, 403);
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, [role]);
      server.serializeAttachment(role === 'host' ? { role } : { role, id });
      this.send(server, { t: 'room', room: role === 'host' ? core.infoFor(undefined, this.onlinePlayers()) : this.playerInfo(id), serverTime: now });
      if (role === 'player') {
        if (core.meta.status !== 'lobby') {
          if (!core.meta.campaignCode || !core.timeUp(now)) core.advance(core.factoryOf(id) ?? '', core.clockTick(now));
          this.sendSnapshot(server, id);
        }
        if (core.meta.campaignCode) this.sendCampaignBoard(server, id);
        else this.broadcastRoom();
      }
      if (!core.meta.campaignCode && core.meta.status !== 'lobby') this.broadcastBoard();
      return new Response(null, { status: 101, webSocket: client });
    }

    return json({ error: 'Not found.' }, 404);
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    await this.load();
    const core = this.core;
    if (!core || typeof raw !== 'string' || raw.length > 4096) return;
    let msg: ClientMsg;
    try {
      msg = JSON.parse(raw) as ClientMsg;
    } catch {
      return;
    }
    const a = ws.deserializeAttachment() as { role: 'host' | 'player'; id?: string };
    const now = Date.now();
    if (!msg || msg.t === 'ping') return;
    if (core.meta.status === 'cancelled') {
      if (msg.t === 'act') return this.send(ws, { t: 'ack', seq: msg.seq, ok: false, error: 'This competition was cancelled.', tick: core.clockTick(now) });
      return;
    }
    if (core.meta.campaignCode && (a.role === 'host' || (msg.t !== 'act' && msg.t !== 'sync'))) {
      return this.send(ws, { t: 'error', message: 'Use the campaign dashboard.' });
    }
    if (msg.t === 'act' && core.meta.frozenAt !== undefined) {
      return this.send(ws, { t: 'ack', seq: msg.seq, ok: false, error: 'Time is up.', tick: core.clockTick(now) });
    }

    if (a.role === 'host') {
      if (msg.t === 'start') {
        const err = core.start(now, msg.force === true);
        if (err) return this.send(ws, { t: 'error', message: err });
        this.save();
        await this.saveRoster(); // unassigned players were placed in teams at the start
        await this.ctx.storage.setAlarm(now + TICK_ALARM_MS);
        this.broadcastRoom();
        for (const p of this.ctx.getWebSockets('player')) this.sendSnapshot(p, (p.deserializeAttachment() as { id: string }).id);
        this.broadcastBoard();
      } else if (msg.t === 'pause' || msg.t === 'resume') {
        const err = core.setPaused(msg.t === 'pause', now);
        if (err) return this.send(ws, { t: 'error', message: err });
        this.save();
        this.broadcastRoom();
        this.broadcastBoard(true);
        if (core.meta.pausedAt === undefined) {
          await this.ctx.storage.setAlarm(Math.min(now + TICK_ALARM_MS, core.meta.startedAt + core.meta.durationSec * 1000));
        }
      } else if (msg.t === 'end') {
        await this.finish(now);
      } else if (msg.t === 'teamComplete') {
        const err = core.setComplete(String(msg.team ?? ''), msg.complete === true);
        if (err) return this.send(ws, { t: 'error', message: err });
        await this.saveTeams();
        this.broadcastRoom();
      } else if (msg.t === 'move' || msg.t === 'balance') {
        const err = msg.t === 'move' ? core.move(String(msg.player), msg.team === null ? null : String(msg.team)) : (core.balance(), null);
        if (err) return this.send(ws, { t: 'error', message: err });
        await this.saveRoster();
        this.broadcastRoom();
      }
      return;
    }

    const id = a.id!;
    if (msg.t === 'teamComplete') {
      const err = core.setComplete(core.players.get(id)?.team, msg.complete === true);
      if (err) return this.send(ws, { t: 'error', message: err });
      await this.saveTeams();
      this.broadcastRoom();
      return;
    }
    if (msg.t === 'pickTeam') {
      const err = core.pickTeam(id, msg.team === null ? null : String(msg.team));
      if (err) return this.send(ws, { t: 'error', message: err });
      await this.saveRoster();
      this.broadcastRoom();
      return;
    }
    if (msg.t === 'sync') {
      if (core.meta.status !== 'lobby') {
        if (!core.meta.campaignCode || !core.timeUp(now)) core.advance(core.factoryOf(id) ?? '', core.clockTick(now));
        this.sendSnapshot(ws, id);
        if (core.meta.campaignCode) this.sendCampaignBoard(ws, id);
      }
      return;
    }
    if (msg.t === 'act') {
      if (core.timeUp(now)) {
        if (!core.meta.campaignCode) await this.finish(now);
        return this.send(ws, { t: 'ack', seq: msg.seq, ok: false, error: 'Time is up.', tick: core.clockTick(now) });
      }
      const r = core.act(id, msg.action as Action, msg.tick, now, msg.preparing === true);
      if (r.ok && r.factory && !this.saveAction(r.factory, r.tick)) {
        return this.send(ws, { t: 'ack', seq: msg.seq, ok: false, error: 'The change could not be saved. Please try again.', tick: r.tick });
      }
      this.send(ws, { t: 'ack', seq: msg.seq, ok: r.ok, error: r.error, tick: r.tick });
      if (!r.ok && msg.preparing) this.sendSnapshot(ws, id);
      // Teammates (and the sender, whose view may have missed a teammate's change) get the shared factory.
      if (r.ok && r.factory && core.teamMode) this.queueTeamSync(r.factory);
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    // A hibernating Durable Object must acknowledge the peer's close frame.
    ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    await this.load();
    if (this.core && !this.core.meta.campaignCode && (ws.deserializeAttachment() as { role: string } | null)?.role === 'player') this.broadcastRoom();
  }
}
