import { topRows } from './series';
// Cloudflare Worker entry: serves the game files and the competition API.
// Each competition room is one Durable Object, addressed by its room code.
//
//   POST /api/rooms                      create a room            -> { code, hostKey }
//   GET  /api/rooms/:code/info           public competition brief
//   POST /api/rooms/:code/join           join as a player         -> { playerId, token }
//   GET  /api/rooms/:code/ws?...         WebSocket (player: id & token, host: key)
//   GET  /api/rooms/:code/results.csv?key=...   results for the host

import { Campaign } from './campaign';
import { SnapshotSync, type SyncBatch } from './sync';
export { Campaign };
import { compactSnapshot, readSnapshot } from '../src/shared/grid-sync';
import { DurableObject } from 'cloudflare:workers';
import { CREDIT_LIMIT_CHOICES, DEFAULT_CREDIT_LIMIT, DEFAULT_DATA, DEFAULT_DEFECT_RATE, DEFECT_RATE_CHOICES, EXPANSION_PRESETS, expansionLayoutError, maxStartTier, serialize, STALE_TARGET, type Action, type ExpansionLayout } from '../src/engine';
import {
  SCORING_MODES, automatedProductionError, automationLocked, challengeError, scenarioError, CODE_ALPHABET, CODE_LENGTH, MAX_DURATION_MIN, MIN_DURATION_MIN, MAX_PREPARATION_MIN, cancellationError, deliveryItems, deliveryMissionError, normaliseCode, teamSettingsError, MAX_CAMPAIGN_PLAYERS, MAX_CAMPAIGN_TEAMS, MAX_TEAM_SIZE, TICK_MS, isCampaignCode,
  type BoardRow, type CampaignStandings, type ClientMsg, type CreateRoomRequest, type JoinResponse, type RoomInfo, type DeliveryMission, type ServerMsg,
} from '../src/shared/protocol';
import { AUTOMATED_ERROR, MAPS, RoomCore, randomId, resultsCsv, studentRows, type PlayerRec, type RoomMeta, type TeamRec } from './room-core';
import {
  ARCHIVE_ERROR, cleanReason, competitionFormatError, formalFormat, journalCsv, journalView, noteArchiveFailure, readJournal, recordEvent, snapshotTop,
  type AuditAction, type Journal,
} from './governance';

/** Team settings of a new room, as stored in its metadata. */
export interface RoomSettings {
  rounds?: CreateRoomRequest['rounds'];
  /** Formal or tournament. Missing means classroom. */
  competitionFormat?: RoomInfo['competitionFormat'];
  preparationSec?: number;
  /** Close new seats at the scheduled production start. Existing seats may always reconnect. */
  lockEnrollment?: boolean;
  /** Students only prepare; production runs hands-off. Missing means off. */
  automatedProduction?: boolean;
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

/** One heat's connection counts. Older heats lack the RPC; the coordinator then reports them as unknown. */
export interface HeatPresence { enrolled: number; online: number; round: number; attempt: number }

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
      if (body.lockEnrollment !== undefined && typeof body.lockEnrollment !== 'boolean') {
        return json({ error: 'Invalid enrollment setting.' }, 400);
      }
      if (body.rounds !== undefined && ![1, 3, 5].includes(body.rounds)) return json({ error: 'Choose 1, 3 or 5 rounds.' }, 400);
      const formatErr = competitionFormatError(body.competitionFormat, body.rounds);
      if (formatErr) return json({ error: formatErr }, 400);
      const competitionFormat = formalFormat(body.competitionFormat);
      const { preparationSec } = body;
      if (preparationSec !== undefined && (!Number.isInteger(preparationSec) || preparationSec < 0 ||
          preparationSec > MAX_PREPARATION_MIN * 60 || preparationSec % 60 !== 0)) {
        return json({ error: `Preparation must be 0 to ${MAX_PREPARATION_MIN} whole minutes.` }, 400);
      }
      const automationErr = automatedProductionError(body.automatedProduction, preparationSec);
      if (automationErr) return json({ error: automationErr }, 400);
      const automatedProduction = body.automatedProduction === true;
      const title = String(body.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Factory competition';
      const highestTier = maxStartTier(MAPS[Object.keys(MAPS)[0]], DEFAULT_DATA);
      const maxTier = body.maxTier ?? highestTier;
      const teams: RoomSettings = {
        rounds: body.rounds, preparationSec,
        // Formal formats fix the roster at production. Existing seats may always reconnect.
        lockEnrollment: competitionFormat || automatedProduction ? true : body.lockEnrollment,
        ...(competitionFormat && { competitionFormat }),
        ...(automatedProduction && { automatedProduction }),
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

    const campaignRoute = /^\/api\/campaigns\/([A-Za-z0-9]+)\/(?:info|join|board|start|next|pause|resume|end|cancel|restart|release|history|history\.csv|results\.csv)$/.exec(url.pathname);
    if (campaignRoute) {
      const code = campaignRoute[1].toUpperCase();
      if (!isCampaignCode(code)) return json({ error: 'Campaign not found.' }, 404);
      return env.CAMPAIGN.get(env.CAMPAIGN.idFromName(code)).fetch(req);
    }

    const m = /^\/api\/rooms\/([A-Za-z0-9]+)\/(info|join|ws|cancel|history|history\.csv|results\.csv)$/.exec(url.pathname);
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
/** Periodic saves store only the room's latest tick. Simulation is deterministic, so a restart
 *  replays an untouched factory from its stored state. Each factory is stored again once it is
 *  this many ticks (30 s of simulation) behind, which bounds that replay. */
const CHECKPOINT_TICKS = 30_000 / TICK_MS;
/** In a team competition, members get the shared factory this long after a teammate's action
 *  (several quick actions, such as a conveyor drag, share one snapshot). */
const TEAM_SYNC_MS = 35;

/** Fixed when the socket is accepted. */
type Attachment = { role: 'host' | 'player'; id?: string; delta?: true | 2 };

export class Room extends DurableObject<Env> {
  private core: RoomCore | null = null;
  private loading?: Promise<void>;
  private alarmCount = 0;
  private refreshTeamsOnAlarm = false;
  private finalSavePending = false;
  private campaignStartPending = false;
  private standings?: CampaignStandings;
  /** Team factories waiting to be sent to their members after an action. */
  private teamSyncPending = new Set<string>();
  private teamSyncTimer: ReturnType<typeof setTimeout> | null = null;
  /** Decoded socket attachments. They never change after acceptance; hibernation starts a new instance. */
  private attachments = new WeakMap<WebSocket, Attachment | null>();
  /** Incremental snapshot baselines of sockets that negotiated them. */
  private sync = new SnapshotSync();
  private journal?: Journal;
  /** The metadata as last stored by save or checkpoint. */
  private storedMeta = '';

  /** Audit trail and round snapshots for grading and disputes. Never blocks gameplay,
   *  but a failed write is kept as an issue and the instructor is told. */
  private record(action: AuditAction, detail?: string, snapshot?: 'completed' | 'voided') {
    const core = this.core!;
    if (core.meta.campaignCode) return;
    const kv = this.ctx.storage.kv;
    const m = core.meta;
    const event = { at: Date.now(), action, round: m.round ?? 1, attempt: m.attempt ?? 0, roundAttempt: core.roundAttempt, ...(detail && { detail }) };
    let ok = false;
    try {
      const journal = this.journal ??= readJournal(kv);
      ok = recordEvent(kv, journal, event, snapshot && m.startedAt ? () => {
        if (m.status === 'running') core.advanceAll(Date.now());
        const rows = core.leaderboard();
        return {
          record: { seed: m.scenario?.seed ?? m.seed, startedAt: m.startedAt, endedAt: m.endedAt || Date.now(),
            outcome: snapshot, factories: rows.length, top: snapshotTop(rows) },
          csv: resultsCsv(core, rows),
        };
      } : undefined);
    } catch {
      noteArchiveFailure(kv, { ...event, part: 'journal' }, this.journal);
    }
    if (!ok) for (const ws of this.ctx.getWebSockets('host')) this.send(ws, { t: 'error', message: ARCHIVE_ERROR });
  }

  /** Formal standalone rooms tell players whether the instructor dashboard is connected. */
  private hostOnline(except?: WebSocket) {
    return this.ctx.getWebSockets('host').some(ws => ws !== except);
  }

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
      rounds: teams?.rounds, round: (teams?.rounds ?? 1) > 1 ? 1 : undefined,
      ...(teams?.competitionFormat && { competitionFormat: teams.competitionFormat }),
      preparationSec: teams?.preparationSec, lockEnrollment: teams?.lockEnrollment,
      ...(teams?.automatedProduction && { automatedProduction: true }),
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
      for (const [k, v] of got) core.states.set(k.slice(2), readSnapshot(v));
    }
    for (const [id, s] of core.states) core.savedTicks.set(id, s.tick);
    // Replay untouched factories to the latest tick any board or player saw. Never rewinds.
    if (meta.observedTick) for (const id of core.states.keys()) core.advance(id, meta.observedTick);
    if (meta.campaignCode) {
      const saved = await this.ctx.storage.get<CampaignStandings>('standings');
      if ((saved?.round ?? 1) === (meta.round ?? 1) && (saved?.attempt ?? 0) === (meta.attempt ?? 0)) {
        this.standings = saved;
        // Older workers wrote the approved board before its release flag. Repair an interrupted write.
        if (saved?.final && meta.competitionFormat && !meta.resultsReleased && meta.status === 'ended') {
          meta.resultsReleased = true;
          this.ctx.storage.kv.put('meta', meta);
        }
      }
    }
    this.core = core;
    this.storedMeta = JSON.stringify(meta);
    // A restart can lose the short broadcast timer after a successful save.
    // Refresh surviving teammates on the first alarm, even if production is paused.
    this.refreshTeamsOnAlarm = core.teamMode && meta.status === 'running';
  }

  // Storage keeps the complete factory, including scoring and review history. Compact
  // only the five grids. readSnapshot also accepts pre-upgrade full-grid records.
  private save(roster = false) {
    this.write([...this.core!.dirty], roster);
  }

  /** Periodic save: the latest tick, edited factories and factories a full checkpoint behind.
   *  Untouched factories are replayed after a restart, so most alarms store one row. */
  private checkpoint() {
    const core = this.core!;
    this.observe();
    const tick = core.meta.observedTick ?? 0;
    const due = [...core.dirty].filter(id => core.edited.has(id) || tick - (core.savedTicks.get(id) ?? -Infinity) >= CHECKPOINT_TICKS);
    if (due.length || JSON.stringify(core.meta) !== this.storedMeta) this.write(due);
  }

  /** Record the latest simulated tick, which a restart must not lose. */
  private observe() {
    const core = this.core!;
    const tick = core.meta.status === 'lobby' ? 0 : core.latestTick;
    if (tick > 0) core.meta.observedTick = tick;
    else delete core.meta.observedTick;
  }

  private write(factories: string[], roster = false) {
    const core = this.core!;
    const storage = this.ctx.storage;
    this.observe();
    const meta = JSON.stringify(core.meta);
    const written: [string, number][] = [];
    // The room status, latest tick, delivery counts and first finish ticks must survive as one checkpoint.
    storage.transactionSync(() => {
      storage.kv.put('meta', core.meta);
      if (roster) {
        storage.kv.put('players', [...core.players.values()]);
        storage.kv.put('teams', [...core.teams.values()]);
      }
      for (const id of factories) {
        const state = core.states.get(id);
        if (!state) continue;
        storage.kv.put(`s:${id}`, compactSnapshot(state));
        written.push([id, state.tick]);
      }
    });
    this.storedMeta = meta;
    for (const id of factories) {
      core.dirty.delete(id);
      core.edited.delete(id);
    }
    for (const [id, tick] of written) core.savedTicks.set(id, tick);
  }

  /** A belt drag can generate many actions. Persist just the changed factory before each acknowledgement. */
  private saveAction(factory: string, tick: number): boolean {
    const core = this.core!;
    const key = `s:${factory}`;
    const kv = this.ctx.storage.kv;
    try {
      const state = core.states.get(factory)!;
      kv.put(key, compactSnapshot(state));
      core.dirty.delete(factory);
      core.edited.delete(factory);
      core.savedTicks.set(factory, state.tick);
      return true;
    } catch {
      // The stored state replaces any unsaved edit, including the rejected one.
      core.edited.delete(factory);
      // Restore the last accepted action and replay only elapsed simulation time.
      // A retry or the next alarm must never commit the rejected change.
      try {
        const saved = kv.get<string>(key);
        if (!saved) throw new Error('Missing factory checkpoint.');
        core.states.set(factory, readSnapshot(saved));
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
        const id = this.playerOf(ws);
        if (core.players.get(id)?.team === team.id) this.send(ws, { t: 'room', room: this.playerInfo(id), serverTime: Date.now() });
      }
    }
    return { playerId: result.player.id, token: result.player.token };
  }

  async campaignClock(code: string, startedAt: number, endedAt: number, pausedAt?: number, revision = 0,
    series?: { round?: number; seed: number; attempt?: number; attemptBase?: number }): Promise<void> {
    const core = await this.campaignCore(code);
    if (core.meta.status === 'cancelled') return;
    // A slower RPC from a previous board refresh must not undo a newer host command.
    if (revision < (core.meta.clockRevision ?? 0)) return;
    if (series && (series.round ?? 1) > (core.meta.round ?? 1)) {
      core.resetRound(series.round, series.seed);
      this.sync.reset();
      if (series.attempt !== undefined) core.meta.attempt = series.attempt;
      // The replay token never decreases. Only the displayed attempt restarts with the round.
      if (series.attemptBase) core.meta.attemptBase = series.attemptBase;
      else delete core.meta.attemptBase;
      this.standings = undefined;
      this.finalSavePending = false;
    } else if (series && (series.round ?? 1) === (core.meta.round ?? 1) && (series.attempt ?? 0) > (core.meta.attempt ?? 0)) {
      // The coordinator voided this round. Replay it with the same seats and seed.
      core.voidAttempt(series.round, series.seed, series.attempt);
      this.sync.reset();
      this.standings = undefined;
      this.finalSavePending = false;
    }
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
      for (const ws of this.ctx.getWebSockets('player')) this.sendSnapshot(ws, this.playerOf(ws));
    }
    if (revision !== (core.meta.clockRevision ?? 0)) return;
    if (endedAt && (core.meta.status !== 'ended' || this.finalSavePending)) await this.finish(endedAt);
  }

  async campaignCancel(code: string, cancelledAt: number): Promise<void> {
    await this.campaignCore(code);
    await this.cancelRoom(cancelledAt);
  }

  async campaignFreeze(code: string, requestedEnd: number, attempt?: number): Promise<number> {
    const core = await this.campaignCore(code);
    // A fence from a voided attempt must not stop the replayed round.
    if (attempt !== undefined && attempt !== (core.meta.attempt ?? 0)) return requestedEnd;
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

  /** Aggregate connection counts for the coordinator's host-only health panel. No names or ids. */
  async campaignPresence(code: string): Promise<HeatPresence> {
    const core = await this.campaignCore(code);
    let online = 0;
    for (const id of this.onlinePlayers()) if (core.players.has(id)) online++;
    return { enrolled: core.players.size, online, round: core.meta.round ?? 1, attempt: core.meta.attempt ?? 0 };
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
      this.checkpoint();
    }
    return core.leaderboard();
  }

  async campaignStandings(update: CampaignStandings): Promise<void> {
    const core = await this.campaignCore(update.code);
    if (core.meta.status === 'cancelled') return;
    if ((update.round ?? 1) !== (core.meta.round ?? 1) || (update.attempt ?? 0) !== (core.meta.attempt ?? 0)) return;
    // A late live update or retried RPC must never replace a newer board or a recorded final.
    if (this.standings && (this.standings.final || (!update.final && this.standings.asOf >= update.asOf))) return;
    // Only acknowledge an approved final after both records commit. Failed writes must
    // leave the prior in-memory board intact so a retry can still notify the students.
    const storage = this.ctx.storage;
    const release = update.final && core.meta.competitionFormat && !core.meta.resultsReleased;
    if (release) {
      storage.transactionSync(() => {
        storage.kv.put('standings', update);
        storage.kv.put('meta', { ...core.meta, resultsReleased: true });
      });
      core.meta.resultsReleased = true;
    } else {
      storage.kv.put('standings', update);
    }
    this.standings = update;
    if (release) this.broadcastRoom();
    for (const ws of this.ctx.getWebSockets('player')) {
      this.sendCampaignBoard(ws, this.playerOf(ws));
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
      t: 'board', round: board.round, ...(board.attempt && { attempt: board.attempt }), campaignCode: board.code, serverTime: board.asOf, final: board.final,
      total: board.total, rows: board.top, you: board.own.find(row => row.id === globalId),
    });
  }

  private playerInfo(id: string, except?: WebSocket): RoomInfo {
    const core = this.core!;
    if (!core.meta.campaignCode) return this.withHostState(core.infoFor(id), except);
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
      const a = this.attachment(ws);
      if (a?.role === 'player' && a.id) set.add(a.id);
    }
    return set;
  }

  private send(ws: WebSocket, msg: ServerMsg | string) {
    try {
      ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
    } catch {
      /* socket already closed */
    }
  }

  private withHostState(info: RoomInfo, except?: WebSocket): RoomInfo {
    if (this.core!.meta.competitionFormat && !this.core!.meta.campaignCode) info.hostOnline = this.hostOnline(except);
    return info;
  }

  private broadcastRoom(except?: WebSocket) {
    const core = this.core!;
    const now = Date.now();
    const hostInfo = core.infoFor(undefined, this.onlinePlayers());
    for (const ws of this.ctx.getWebSockets('host')) this.send(ws, { t: 'room', room: hostInfo, serverTime: now });
    // In a team competition each player also learns their own team (and its join code).
    const shared = core.teamMode ? null : this.withHostState(core.info(false), except);
    for (const ws of this.ctx.getWebSockets('player')) {
      const id = this.playerOf(ws);
      this.send(ws, { t: 'room', room: shared ?? this.playerInfo(id, except), serverTime: now });
    }
  }

  private attachment(ws: WebSocket): Attachment | null {
    let a = this.attachments.get(ws);
    if (a === undefined) {
      a = (ws.deserializeAttachment() as Attachment | null) ?? null;
      this.attachments.set(ws, a);
    }
    return a;
  }

  /** The id of a player socket. */
  private playerOf(ws: WebSocket): string {
    return this.attachment(ws)?.id ?? '';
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
      // Serialize each changed factory only once per burst, regardless of team size.
      const batch = new Map<string, string>();
      for (const ws of this.ctx.getWebSockets('player')) {
        const id = this.playerOf(ws);
        if (due.has(core.factoryOf(id) ?? '')) this.sendSnapshot(ws, id, batch);
      }
    }, TEAM_SYNC_MS);
  }

  private sendAllSnapshots() {
    const batch: SyncBatch = new Map();
    for (const ws of this.ctx.getWebSockets('player')) this.sendSnapshot(ws, this.playerOf(ws), batch);
  }

  private broadcastBoard(withSnapshots = false) {
    const core = this.core!;
    if (core.meta.status === 'cancelled') return;
    if (core.meta.campaignCode) {
      // Campaign standings come from the coordinator. Keep periodic team snapshots local.
      if (withSnapshots) this.sendAllSnapshots();
      return;
    }
    // A reconnect can trigger a board between alarms, just after one player has acted.
    const now = Date.now();
    if (core.meta.status === 'running') core.advanceAll(now);
    const rows = core.leaderboard();
    const final = core.meta.status === 'ended';
    // Formal formats: until the instructor approves, each player sees only a private provisional row.
    const held = core.resultsHeld;
    const tag = { round: core.meta.round, ...(core.meta.attempt && { attempt: core.meta.attempt }) };
    const visible = studentRows(rows, final && !held);
    const top = held ? [] : topRows(visible);
    for (const ws of this.ctx.getWebSockets('host')) this.send(ws, { t: 'board', ...tag, final, rows, total: rows.length, serverTime: now });
    const byId = new Map(visible.map((r) => [r.id, r]));
    const batch: SyncBatch = new Map();
    for (const ws of this.ctx.getWebSockets('player')) {
      const id = this.playerOf(ws);
      this.send(ws, { t: 'board', ...tag, final: final && !held, ...(held && { provisional: true }), rows: top, total: rows.length, you: byId.get(core.factoryOf(id) ?? ''), serverTime: now });
      if (withSnapshots) this.sendSnapshot(ws, id, batch);
    }
  }

  /** Send a player the factory they work on (their team's, in a team competition). */
  private sendSnapshot(ws: WebSocket, playerId: string, batch?: SyncBatch) {
    const core = this.core!;
    if (core.meta.status === 'cancelled') return;
    const factory = core.factoryOf(playerId) ?? '';
    const format = this.attachment(ws)?.delta;
    const compact = format === 2;
    // A team can contain legacy, full-grid delta and compact delta clients at once.
    const wireFactory = compact ? 'compact/' + factory : factory;
    const stateKey = `${compact ? 1 : 0}s\u0000${factory}`;
    let state = batch?.get(stateKey);
    if (state === undefined) {
      const s = core.states.get(factory);
      if (!s) return;
      // Only the released review needs lifetime totals. Keep them off the live wire,
      // including full and compact snapshots sent during an instructor hold.
      const { deliveredPlan, heldPlan, roundTrace, ...snapshot } = s;
      const { salesMix, wipStages, retired, ...liveStats } = s.stats;
      snapshot.stats = liveStats;
      state = compact ? compactSnapshot(snapshot) : serialize(snapshot);
      batch?.set(stateKey, state);
    }
    this.send(ws, this.sync.message(ws, wireFactory, state, Date.now(), !!format, batch));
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
    // Also on a retried end after a failed save. The journal ignores a repeated end.
    this.record('end', undefined, 'completed');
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
        this.broadcastBoard(this.refreshTeamsOnAlarm || this.alarmCount % SNAPSHOT_EVERY === 0);
        this.checkpoint();
      }
    } else if (this.refreshTeamsOnAlarm && core.meta.status === 'running') {
      this.sendAllSnapshots();
    }
    this.refreshTeamsOnAlarm = false;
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
      const { title, round, rounds, durationSec, preparationSec, lockEnrollment, automatedProduction, competitionFormat, mission, scoring, challenge, scenario, startTier, maxTier, status } = core.meta;
      return json({ title, round, rounds, durationSec, preparationSec, lockEnrollment, automatedProduction, competitionFormat, mission, scoring, challenge, scenario, startTier, maxTier, ...(status === 'cancelled' && { status }) });
    }

    if (url.pathname.endsWith('/cancel') && req.method === 'POST') {
      if (url.searchParams.get('key') !== core.meta.hostKey) return json({ error: 'Host key required.' }, 403);
      const body = await req.json().catch(() => null) as { confirmation?: unknown; round?: unknown; attempt?: unknown } | null;
      if (core.meta.status !== 'cancelled') {
        // Evaluate after the body read so a concurrent end, release or next round is seen. Older tabs omit round/attempt.
        if ((body?.round !== undefined && body.round !== (core.meta.round ?? 1)) ||
            (body?.attempt !== undefined && body.attempt !== (core.meta.attempt ?? 0))) return json({ error: 'Round changed.' }, 409);
        const ended = core.endedCancelError();
        if (ended) return json({ error: ended }, 409);
        const error = cancellationError(core.meta.code, core.meta.status === 'running', body?.confirmation);
        if (error) return json({ error }, 409);
      }
      await this.cancelRoom(Date.now());
      this.record('cancel');
      return json({ room: core.infoFor(undefined, this.onlinePlayers()) });
    }

    if ((url.pathname.endsWith('/history') || url.pathname.endsWith('/history.csv')) && req.method === 'GET') {
      if (url.searchParams.get('key') !== core.meta.hostKey) return json({ error: 'Host key required.' }, 403);
      const journal = this.journal ??= readJournal(this.ctx.storage.kv);
      if (url.pathname.endsWith('/history')) return json(journalView(journal));
      return journalCsv(this.ctx.storage.kv, journal, core.meta.code, url.searchParams.get('n'));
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
      // Only clients that ask for incremental updates get them; older clients keep full snapshots.
      const delta = url.searchParams.get('delta');
      server.serializeAttachment(role === 'host' ? { role } : { role, id, ...(delta === '1' && { delta: true }), ...(delta === '2' && { delta: 2 }) });
      this.send(server, { t: 'room', room: role === 'host' ? core.infoFor(undefined, this.onlinePlayers()) : this.playerInfo(id), serverTime: now });
      if (role === 'player') {
        if (core.meta.status !== 'lobby') {
          if (!core.meta.campaignCode || !core.timeUp(now)) core.advance(core.factoryOf(id) ?? '', core.clockTick(now));
          this.sendSnapshot(server, id);
        }
        if (core.meta.campaignCode) this.sendCampaignBoard(server, id);
        else this.broadcastRoom();
      } else if (core.meta.competitionFormat && !core.meta.campaignCode) {
        this.broadcastRoom(); // Players see that the instructor is connected again.
      }
      if (!core.meta.campaignCode && core.meta.status !== 'lobby') this.broadcastBoard();
      return new Response(null, { status: 101, webSocket: client });
    }

    return json({ error: 'Not found.' }, 404);
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    await this.load();
    const core = this.core;
    // A rectangular sale can carry up to 400 ID and placement nonce pairs.
    if (!core || typeof raw !== 'string' || raw.length > 32768) return;
    let msg: ClientMsg;
    try {
      msg = JSON.parse(raw) as ClientMsg;
    } catch {
      return;
    }
    const a = this.attachment(ws);
    if (!a) return;
    const now = Date.now();
    if (!msg) return;
    if (msg.t === 'ping') {
      if (typeof msg.id === 'number' && Number.isSafeInteger(msg.id)) this.send(ws, { t: 'pong', id: msg.id, serverTime: now });
      return;
    }
    if (core.meta.status === 'cancelled') {
      if (msg.t === 'act') return this.send(ws, { t: 'ack', seq: msg.seq, ok: false, error: 'This competition was cancelled.', tick: core.clockTick(now) });
      return;
    }
    if (core.meta.campaignCode && (a.role === 'host' || (msg.t !== 'act' && msg.t !== 'sync'))) {
      return this.send(ws, { t: 'error', message: 'Use the campaign dashboard.' });
    }
    if ((core.meta.rounds ?? 1) > 1 && msg.round !== (core.meta.round ?? 1)) {
      if (msg.t === 'act') {
        this.send(ws, { t: 'ack', seq: msg.seq, ok: false, error: 'Round changed.', tick: core.clockTick(now) });
        return this.sendSnapshot(ws, a.id!);
      }
      if (['next', 'pause', 'resume', 'end', 'restartRound', 'releaseResults'].includes(msg.t)) return this.send(ws, { t: 'error', message: 'Round changed.' });
    }
    // A voided round invalidates every action predicted against the previous attempt.
    const attempt = core.meta.attempt ?? 0;
    if (msg.t === 'act' && (msg.attempt ?? 0) !== attempt) {
      this.send(ws, { t: 'ack', seq: msg.seq, ok: false, error: 'Round restarted.', tick: core.clockTick(now) });
      return this.sendSnapshot(ws, a.id!);
    }
    if (a.role === 'host' && (msg.attempt ?? 0) !== attempt &&
        ['next', 'pause', 'resume', 'end', 'restartRound', 'releaseResults'].includes(msg.t)) {
      return this.send(ws, { t: 'error', message: 'Round changed.' });
    }
    if (msg.t === 'act' && core.meta.frozenAt !== undefined) {
      return this.send(ws, { t: 'ack', seq: msg.seq, ok: false, error: 'Time is up.', tick: core.clockTick(now), late: 'end' });
    }

    if (a.role === 'host') {
      if (msg.t === 'start' || msg.t === 'next') {
        const err = msg.t === 'next' ? core.nextRound(now, msg.round) : core.start(now, msg.force === true);
        if (err) return this.send(ws, { t: 'error', message: err });
        this.sync.reset();
        this.save();
        await this.saveRoster(); // unassigned players were placed in teams at the start
        this.record(msg.t);
        await this.ctx.storage.setAlarm(now + TICK_ALARM_MS);
        this.broadcastRoom();
        for (const p of this.ctx.getWebSockets('player')) this.sendSnapshot(p, this.playerOf(p));
        this.broadcastBoard();
      } else if (msg.t === 'restartRound') {
        const err = core.restartError();
        if (err) return this.send(ws, { t: 'error', message: err });
        const reason = cleanReason(msg.reason);
        // Keep the voided attempt re-viewable for disputes before its factories are rebuilt.
        this.record('void', reason, 'voided');
        const restartErr = core.restartRound(now);
        if (restartErr) return this.send(ws, { t: 'error', message: restartErr });
        this.finalSavePending = false;
        this.sync.reset();
        this.save(true);
        await this.ctx.storage.setAlarm(now + TICK_ALARM_MS);
        this.broadcastRoom();
        for (const p of this.ctx.getWebSockets('player')) this.sendSnapshot(p, this.playerOf(p));
        this.broadcastBoard();
      } else if (msg.t === 'releaseResults') {
        const err = core.releaseResults();
        if (err) return this.send(ws, { t: 'error', message: err });
        this.save();
        this.record('release');
        this.broadcastRoom();
        this.broadcastBoard(true);
      } else if (msg.t === 'pause' || msg.t === 'resume') {
        const err = core.setPaused(msg.t === 'pause', now);
        if (err) return this.send(ws, { t: 'error', message: err });
        this.record(msg.t);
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
      if (core.meta.status === 'running' && automationLocked(core.meta, now)) {
        return this.send(ws, { t: 'error', message: AUTOMATED_ERROR });
      }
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
      if (msg.full === true) this.sync.forget(ws);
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
        return this.send(ws, { t: 'ack', seq: msg.seq, ok: false, error: 'Time is up.', tick: core.clockTick(now), late: 'end' });
      }
      const r = core.act(id, msg.action as Action, msg.tick, now, msg.preparing === true);
      if (r.ok && r.factory && !this.saveAction(r.factory, r.tick)) {
        return this.send(ws, { t: 'ack', seq: msg.seq, ok: false, error: 'The change could not be saved. Please try again.', tick: r.tick });
      }
      this.send(ws, { t: 'ack', seq: msg.seq, ok: r.ok, error: r.error, tick: r.tick, ...(r.nonce && { nonce: r.nonce }), ...(r.late && { late: r.late }) });
      if (!r.ok && (msg.preparing || r.error === STALE_TARGET)) this.sendSnapshot(ws, id);
      // Teammates (and the sender, whose view may have missed a teammate's change) get the shared factory.
      if (r.ok && r.factory && core.teamMode) this.queueTeamSync(r.factory);
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    // A hibernating Durable Object must acknowledge the peer's close frame.
    ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    this.sync.forget(ws);
    await this.load();
    const role = (ws.deserializeAttachment() as { role: string } | null)?.role;
    if (this.core && !this.core.meta.campaignCode && (role === 'player' || (role === 'host' && this.core.meta.competitionFormat))) this.broadcastRoom(ws);
  }
}
