import { roundResult, scoreSeries, topRows, type RoundResult } from './series';
// One campaign owns enrollment, the official clock and standings. Each room owns its factories.
import { DurableObject } from 'cloudflare:workers';
import {
  CODE_ALPHABET, CODE_LENGTH, FINAL_PENDING_ERROR, TICK_MS, UNPLAYED_APPROVAL_ERROR, cancellationError, validName,
  type BoardRow, type JoinResponse, type RoomInfo,
} from '../src/shared/protocol';
import { MAPS, boardCsv, noMissionFinisher, randomId, rankBoardRows, studentRows, setClockPaused, unplayedRows, voidUnplayedRound } from './room-core';
import type { Env, RoomSettings } from './worker';
import {
  cleanReason, journalCsv, journalView, noteArchiveFailure, readJournal, recordEvent, snapshotTop, type AuditAction,
} from './governance';

const FACTORIES_PER_ROOM = 25;
const REFRESH_MS = 10_000;
const RETENTION_MS = 3 * 24 * 3600 * 1000;
// After a failed heat read, a reconnect storm reuses the last outcome instead of fanning out again.
const RETRY_BACKOFF_MS = 2_000;

interface Heat { code: string; ready: boolean; players: number; cancelled?: boolean }
interface CampaignMeta {
  round?: number;
  /** Voided and restarted attempts. Never decreases, so stale heat RPCs can be recognised. */
  attempt?: number;
  /** The attempt token when the current round began, so the displayed attempt restarts each round. Missing means 0. */
  attemptBase?: number;
  /** Formal formats: the instructor approved the current round's final standings. */
  resultsReleased?: boolean;
  /** Formal formats: no new reservations after a restart or a later round. */
  rosterFixed?: boolean;
  code: string; title: string; hostKey: string; durationSec: number; settings: RoomSettings;
  capacity: number; seed: number; createdAt: number; startedAt: number; closingAt: number; endedAt: number;
  pausedAt?: number;
  clockRevision?: number;
  // Older deployments only scheduled the deadline and never distributed their final board.
  standingsScheduled?: boolean;
  pendingFinal?: number[];
  cancelledAt?: number;
  published: boolean; heats: Heat[]; occupancy: number[]; admitted: number;
}
interface Ticket extends JoinResponse { roomCode: string; teamNo?: number }
interface Reservation { name: string; requestedTeam: number | null; factory: number; ticket?: Ticket }
interface Standing { attempt?: number; round?: number; rows: BoardRow[]; byHeat: Map<number, BoardRow[]>; asOf: number; final: boolean; revision?: number; startedAt?: number; stale?: boolean }
/**
 * Host-only coordinator health, returned as `health` by the host board endpoint.
 * Counters cover the coordinator's current activation and reset when it is evicted.
 */
export interface CampaignHealth {
  heats: number; activeHeats: number; readyHeats: number;
  pendingJoins: number; pendingFinal: number; pendingCancel: number;
  sampleAgeMs: number | null; servingStale: boolean;
  consecutiveFailures: number; failures: number; lastFailureAt: number | null;
  coalescedReads: number; skippedPushes: number; clockSyncFailures: number;
  /** Connected and disconnected students, sampled from the heats at most every PRESENCE_MS.
   *  unknown counts students in heats that did not answer (slow, failing or older code). Null before the first sample. */
  presence?: { online: number; offline: number; unknown: number; unknownHeats: number; heats: number; ageMs: number } | null;
  /** Final standings delivery once published. held: a formal result awaiting the instructor's release. */
  delivery?: { confirmed: number; total: number; held: boolean };
  /** The last live standings fan-out to the heats. */
  livePush?: { delivered: number; total: number; ageMs: number };
}
/** Host dashboards poll every 5 s. Heats are asked for connection counts at most this often. */
export const PRESENCE_MS = 15_000;
/** The board response waits no longer than this for a presence sample; a slow one finishes in the background. */
const PRESENCE_WAIT_MS = 1_500;
interface PresenceSample { at: number; online: number; offline: number; unknown: number; unknownHeats: number; heats: number }
/** Formal formats keep final standings private until the instructor releases them. */
const resultsHeld = (m: CampaignMeta) => !!m.settings.competitionFormat && m.published && !m.cancelledAt && !m.resultsReleased;
const roundAttempt = (m: CampaignMeta) => Math.max(0, (m.attempt ?? 0) - (m.attemptBase ?? 0));
class ApiError extends Error { constructor(message: string, readonly status: number) { super(message); } }

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}
function roomCode(heats: Heat[]) {
  let code: string;
  do {
    code = Array.from(crypto.getRandomValues(new Uint8Array(CODE_LENGTH)), n => CODE_ALPHABET[n % CODE_ALPHABET.length]).join('');
  } while (heats.some(h => h.code === code));
  return code;
}
function activeHeats(meta: CampaignMeta) {
  return meta.heats.map((_, i) => i).filter(i => meta.heats[i].players > 0);
}
function info(m: CampaignMeta): RoomInfo {
  const s = m.settings;
  return {
    round: m.round, rounds: s.rounds,
    ...(s.competitionFormat && { competitionFormat: s.competitionFormat }),
    ...(m.attempt && { attempt: m.attempt, roundAttempt: roundAttempt(m) }),
    ...(resultsHeld(m) && { resultsHeld: true }),
    code: m.code, title: m.title, durationSec: m.durationSec, preparationSec: s.preparationSec, lockEnrollment: s.lockEnrollment, automatedProduction: s.automatedProduction, mission: s.mission, scoring: s.scoring, challenge: s.challenge,
    mapId: Object.keys(MAPS)[0], status: m.cancelledAt ? 'cancelled' : m.published ? 'ended' : m.startedAt ? 'running' : 'lobby',
    pausedAt: m.cancelledAt || m.published ? undefined : m.pausedAt,
    startedAt: m.startedAt, endedAt: m.cancelledAt ?? m.endedAt, playerCount: m.admitted, capacity: m.capacity,
    cancellationPending: !!m.cancelledAt && m.heats.some(h => h.ready && !h.cancelled),
    teamSize: s.teamSize, teamCount: s.teamCount, lobbyPick: s.lobbyPick, startTier: s.startTier, maxTier: s.maxTier,
    expansion: s.expansion, expansionLayout: s.expansion ? s.layout : undefined, defectRate: s.defectRate,
    assistance: s.assistance ?? 'standard', creditLimit: s.creditLimit ?? 0, scenario: s.scenario,
  };
}

export class Campaign extends DurableObject<Env> {
  private initializing = new Map<number, Promise<string>>();
  private enrolling = new Map<string, Promise<Ticket>>();
  private phase?: Promise<void>;
  private cancelling?: Promise<void>;
  private refresh?: { epoch: string; board: Promise<Standing> };
  private synced = new Map<number, string>();
  // Last complete live sample. It is served only as a labelled, uncertified fallback.
  private lastGood?: Standing;
  private failure?: { epoch: string; at: number; error: unknown };
  private pushed?: string;
  private stats = { failures: 0, consecutive: 0, lastFailureAt: 0, coalesced: 0, skippedPushes: 0, clockFailures: 0, stale: false };
  private lastPush?: { at: number; delivered: number; total: number };
  private presenceSample?: PresenceSample;
  private presenceWork?: Promise<PresenceSample>;

  private get kv() { return this.ctx.storage.kv; }
  private meta() {
    const m = this.kv.get<CampaignMeta>('meta');
    if (!m) throw new ApiError('Campaign not found.', 404);
    return m;
  }
  private room(code: string) { return this.env.ROOM.get(this.env.ROOM.idFromName(code)); }

  async init(code: string, title: string, durationSec: number, settings: RoomSettings, capacity: number) {
    if (this.kv.get('meta')) return null;
    const factories = settings.teamSize > 1 ? settings.teamCount : capacity;
    const heats: Heat[] = [];
    for (let i = 0; i < factories; i += FACTORIES_PER_ROOM) heats.push({ code: roomCode(heats), ready: false, players: 0 });
    const meta: CampaignMeta = {
      round: (settings.rounds ?? 1) > 1 ? 1 : undefined,
      code, title, hostKey: randomId(24), durationSec, settings, capacity: Math.min(capacity, factories * settings.teamSize),
      seed: settings.scenario?.seed ?? crypto.getRandomValues(new Uint32Array(1))[0], createdAt: Date.now(), startedAt: 0, closingAt: 0, endedAt: 0,
      published: false, occupancy: Array(factories).fill(0), heats, admitted: 0,
    };
    this.kv.put('meta', meta);
    await this.ctx.storage.setAlarm(meta.createdAt + RETENTION_MS);
    return { code, hostKey: meta.hostKey };
  }

  private ensureHeat(i: number): Promise<string> {
    const h = this.meta().heats[i];
    if (h.ready) return Promise.resolve(h.code);
    const existing = this.initializing.get(i);
    if (existing) return existing;
    const work = this.createHeat(i).finally(() => this.initializing.delete(i));
    this.initializing.set(i, work);
    return work;
  }
  private async createHeat(i: number) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const m = this.meta();
      if (m.cancelledAt) throw new ApiError('This competition was cancelled.', 409);
      const code = m.heats[i].code;
      const offset = i * FACTORIES_PER_ROOM;
      const teamCount = Math.min(FACTORIES_PER_ROOM, Math.max(0, m.settings.teamCount - offset));
      const ok = await this.room(code).campaignInit(code, m.code, m.title, m.durationSec, { ...m.settings, teamCount, lobbyPick: false }, m.seed, offset);
      const current = this.meta();
      current.heats[i].code = ok ? code : roomCode(current.heats);
      current.heats[i].ready = ok;
      this.kv.put('meta', current);
      if (ok) return code;
    }
    throw new ApiError('Could not allocate a competition room. Retry your join.', 503);
  }

  // Reserve synchronously before crossing an object boundary. A lost response retains the same seat and receipt.
  private reserve(id: string, name: string, requestedTeam: number | null): Reservation {
    return this.ctx.storage.transactionSync(() => {
      const m = this.meta();
      if (m.cancelledAt) throw new ApiError('This competition was cancelled.', 409);
      const existing = this.kv.get<Reservation>(`join:${id}`);
      if (existing) {
        if (existing.name !== name || existing.requestedTeam !== requestedTeam) throw new ApiError('Join request already used.', 409);
        return existing;
      }
      if (m.closingAt || (m.startedAt && m.pausedAt === undefined && Date.now() >= m.startedAt + m.durationSec * 1000)) throw new ApiError('This campaign has ended.', 409);
      // Check the coordinator clock only for new reservations. Retries and
      // reconnects retain their seat even when a heat starts asynchronously.
      if (m.settings.lockEnrollment && m.startedAt && (m.pausedAt ?? Date.now()) >= m.startedAt) {
        throw new ApiError('Enrollment closed at production start. Rejoin with your saved seat.', 409);
      }
      if (m.settings.competitionFormat && m.rosterFixed) {
        throw new ApiError('The roster is fixed for this competition. Rejoin with your saved seat.', 409);
      }
      if (requestedTeam !== null && (m.settings.teamSize === 1 || !m.settings.lobbyPick || requestedTeam > m.occupancy.length)) {
        throw new ApiError('Team number unavailable.', 400);
      }
      if (m.occupancy.reduce((a, b) => a + b, 0) >= m.capacity) throw new ApiError('This campaign is full.', 409);
      const factory = requestedTeam === null ? m.occupancy.indexOf(Math.min(...m.occupancy)) : requestedTeam - 1;
      if (m.occupancy[factory] >= m.settings.teamSize) throw new ApiError('This team is full.', 409);
      m.occupancy[factory]++;
      const res = { name, requestedTeam, factory };
      this.kv.put(`join:${id}`, res);
      this.kv.put(`pending:${id}`, res);
      this.kv.put('meta', m);
      return res;
    });
  }
  private async join(req: Request) {
    const body = await req.json().catch(() => null) as { name?: unknown; team?: unknown; requestId?: unknown } | null;
    const name = typeof body?.name === 'string' && validName(body.name);
    if (!name) throw new ApiError('Please enter a name of 1 to 24 characters.', 400);
    const id = body?.requestId ?? crypto.randomUUID();
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) throw new ApiError('Invalid join request ID.', 400);
    const team = String(body?.team ?? '').trim();
    if (team && !/^T?[1-9]\d{0,2}$/i.test(team)) throw new ApiError('Enter a valid team number.', 400);
    const r = this.reserve(id, name, team ? Number(team.replace(/^T/i, '')) : null);
    if (r.ticket) {
      const m = this.meta();
      if (!m.published) await this.syncClock(Math.floor(r.factory / FACTORIES_PER_ROOM), r.ticket.roomCode, m);
      if (this.meta().cancelledAt) throw new ApiError('This competition was cancelled.', 409);
      return r.ticket;
    }
    return this.enroll(id, r);
  }
  private enroll(id: string, r: Reservation) {
    const pending = this.enrolling.get(id);
    if (pending) return pending;
    const work = this.admit(id, r).finally(() => this.enrolling.delete(id));
    this.enrolling.set(id, work);
    return work;
  }
  private async admit(id: string, r: Reservation) {
    const i = Math.floor(r.factory / FACTORIES_PER_ROOM);
    const code = await this.ensureHeat(i);
    const m = this.meta();
    if (m.cancelledAt) throw new ApiError('This competition was cancelled.', 409);
    const teamNo = m.settings.teamSize > 1 ? r.factory + 1 : undefined;
    const joined = await this.room(code).campaignJoin(m.code, id, r.name, teamNo ? r.factory % FACTORIES_PER_ROOM + 1 : null);
    if ('error' in joined) {
      this.ctx.storage.transactionSync(() => {
        const latest = this.meta();
        latest.occupancy[r.factory]--;
        this.kv.put('meta', latest);
        this.kv.delete(`join:${id}`);
        this.kv.delete(`pending:${id}`);
      });
      throw new ApiError(joined.error, 409);
    }
    const ticket: Ticket = { playerId: joined.playerId, token: joined.token, roomCode: code, teamNo };
    this.ctx.storage.transactionSync(() => {
      const current = this.meta();
      if (current.cancelledAt) throw new ApiError('This competition was cancelled.', 409);
      current.admitted++;
      current.heats[i].players++;
      this.kv.delete(`pending:${id}`);
      this.kv.put('meta', current);
      this.kv.put(`join:${id}`, { ...r, ticket });
      this.kv.put(`player:${code}:${ticket.playerId}`, { token: ticket.token, factory: teamNo ? `T${teamNo}` : `${code}:${ticket.playerId}` });
    });
    // A late arrival may be the first student in a previously empty heat. Start it after admission.
    await this.syncClock(i, code, this.meta());
    if (this.meta().cancelledAt) throw new ApiError('This competition was cancelled.', 409);
    return ticket;
  }

  private async syncClock(i: number, code: string, m: CampaignMeta) {
    const epoch = `${m.startedAt}/${m.endedAt}/${m.clockRevision ?? 0}`;
    if (this.synced.get(i) === epoch || !m.startedAt || this.meta().cancelledAt) return;
    const heat = this.room(code);
    const clock = [m.code, m.startedAt, m.endedAt, m.pausedAt, m.clockRevision] as const;
    if (m.attempt) await heat.campaignClock(...clock, { round: m.round, seed: m.seed, attempt: m.attempt, ...(m.attemptBase && { attemptBase: m.attemptBase }) });
    else if (m.round) await heat.campaignClock(...clock, { round: m.round, seed: m.seed });
    else await heat.campaignClock(...clock);
    this.synced.set(i, epoch);
  }
  private advance() {
    if (!this.phase) this.phase = this.advanceClock().finally(() => { this.phase = undefined; });
    return this.phase;
  }
  private async advanceClock() {
    const m = this.meta();
    if (!m.startedAt || m.published || m.cancelledAt) return;
    const deadline = m.startedAt + m.durationSec * 1000;
    if (m.pausedAt === undefined && Date.now() >= deadline && !m.closingAt) { m.closingAt = deadline; this.kv.put('meta', m); }
    const active = activeHeats(m);
    await this.syncAll(active, m);
    const closing = this.meta();
    if (!closing.closingAt || closing.endedAt || closing.cancelledAt) return;
    // Resolve pre-cutoff reservations, including a child admission whose reply was lost before a restart.
    const pending = Array.from(this.kv.list({ prefix: 'pending:' }), ([key]) => key);
    for (const key of pending) {
      const reservation = this.kv.get<Reservation>(key);
      if (!reservation) continue;
      try { await this.enroll(key.slice('pending:'.length), reservation); }
      catch (e) { if (!(e instanceof ApiError && e.status === 409)) throw e; }
    }
    // Fence all shards before choosing the common cutoff. One shard may have accepted a later tick.
    const ends = await Promise.all(activeHeats(this.meta()).map(async i => {
      const code = await this.ensureHeat(i);
      await this.syncClock(i, code, closing);
      return this.room(code).campaignFreeze(closing.code, closing.closingAt, closing.attempt ?? 0);
    }));
    const current = this.meta();
    // A void and restart during the fan-out starts a new attempt. Never end it with the old cutoff.
    if ((current.attempt ?? 0) !== (closing.attempt ?? 0) || !current.closingAt) return;
    // A pause and resume can move the deadline while a previous clock update is in flight.
    current.endedAt = Math.min(current.startedAt + current.durationSec * 1000, Math.max(current.closingAt, ...ends));
    this.kv.put('meta', current);
    await this.syncAll(activeHeats(current), current);
  }
  // One unavailable heat must not keep the shared clock from the others. Report the failure afterwards.
  private async syncAll(heats: number[], m: CampaignMeta) {
    const results = await Promise.allSettled(heats.map(async i => this.syncClock(i, await this.ensureHeat(i), m)));
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) {
      this.stats.clockFailures++;
      throw failed.reason;
    }
  }

  private async board(): Promise<Standing> {
    const m = this.meta();
    if (m.cancelledAt) return { rows: [], byHeat: new Map(), asOf: m.cancelledAt, final: true };
    if (m.startedAt && !m.standingsScheduled) {
      m.standingsScheduled = true;
      if (m.published) m.pendingFinal = activeHeats(m);
      this.kv.put('meta', m);
      await this.ctx.storage.setAlarm(Date.now());
    }
    const epoch = this.epochOf(m);
    if (this.refresh?.epoch === epoch) {
      this.stats.coalesced++;
      return this.refresh.board;
    }
    const promise = this.readBoard();
    const cached = { epoch, board: promise };
    this.refresh = cached;
    try {
      const board = await promise;
      this.stats.consecutive = 0;
      this.failure = undefined;
      if (!board.final && board.startedAt) this.lastGood = board;
      return board;
    } catch (e) {
      if (this.refresh === cached) this.refresh = undefined;
      this.stats.failures++;
      this.stats.consecutive++;
      this.stats.lastFailureAt = Date.now();
      this.failure = { epoch, at: Date.now(), error: e };
      throw e;
    }
  }
  private epochOf(m: CampaignMeta) {
    const now = Date.now();
    const deadline = m.startedAt + m.durationSec * 1000;
    const cutoff = m.closingAt || (m.startedAt && m.pausedAt === undefined && now >= deadline ? deadline : 0);
    // The dashboard and the alarm share one sample per clock interval.
    const interval = cutoff ? 0 : Math.floor((now - m.startedAt) / REFRESH_MS);
    return `${m.startedAt}/${cutoff}/${interval}/${m.clockRevision ?? 0}`;
  }
  /**
   * Board reads for dashboards and reconnecting students. When heats are slow or failing,
   * serve the last complete live sample of the same round and clock revision, flagged stale.
   * Never certify it: a stale board is always non-final and is never pushed to rooms.
   */
  private async readableBoard(): Promise<Standing> {
    const f = this.failure;
    if (f && Date.now() - f.at < RETRY_BACKOFF_MS && f.epoch === this.epochOf(this.meta())) {
      const stale = this.staleBoard();
      if (stale) return stale;
      throw f.error;
    }
    // Keep one in-flight refresh for the alarm and other readers. If a heat is
    // hanging, bound the dashboard wait while the coordinator continues to retry.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const refresh = this.board();
      const board = !this.lastGood ? await refresh : await Promise.race([
        refresh,
        new Promise<Standing>((_, reject) => {
          timer = setTimeout(() => reject(new ApiError('Standings are still synchronizing.', 503)), RETRY_BACKOFF_MS);
        }),
      ]);
      this.stats.stale = false;
      return board;
    } catch (e) {
      const stale = this.staleBoard();
      if (stale) return stale;
      throw e;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  private staleBoard(): Standing | undefined {
    const g = this.lastGood;
    const m = this.meta();
    if (!g || g.final || m.cancelledAt || m.published || g.round !== m.round ||
        g.revision !== (m.clockRevision ?? 0) || g.startedAt !== m.startedAt) return undefined;
    this.stats.stale = true;
    return { ...g, stale: true };
  }
  private health(m: CampaignMeta, presence?: PresenceSample): CampaignHealth {
    const pendingJoins = Array.from(this.kv.list({ prefix: 'pending:' })).length;
    const now = Date.now();
    const active = activeHeats(m).length;
    return {
      heats: m.heats.length, activeHeats: active, readyHeats: m.heats.filter(h => h.ready).length,
      pendingJoins, pendingFinal: m.pendingFinal?.length ?? 0,
      pendingCancel: m.cancelledAt ? m.heats.filter(h => h.ready && !h.cancelled).length : 0,
      sampleAgeMs: this.lastGood && !m.published ? Math.max(0, now - this.lastGood.asOf) : null,
      servingStale: this.stats.stale, consecutiveFailures: this.stats.consecutive, failures: this.stats.failures,
      lastFailureAt: this.stats.lastFailureAt || null, coalescedReads: this.stats.coalesced,
      skippedPushes: this.stats.skippedPushes, clockSyncFailures: this.stats.clockFailures,
      presence: m.cancelledAt ? undefined : presence ? {
        // A new arrival between samples has no known connection state yet.
        online: presence.online, offline: presence.offline,
        unknown: Math.max(presence.unknown, m.admitted - presence.online - presence.offline),
        unknownHeats: presence.unknownHeats, heats: presence.heats, ageMs: Math.max(0, now - presence.at),
      } : null,
      // pendingFinal lists the published heats that have not acknowledged the final standings.
      ...(m.published && !m.cancelledAt && m.pendingFinal && {
        delivery: { confirmed: Math.max(0, active - m.pendingFinal.length), total: active, held: resultsHeld(m) },
      }),
      ...(this.lastPush && !m.published && !m.cancelledAt && {
        livePush: { delivered: this.lastPush.delivered, total: this.lastPush.total, ageMs: Math.max(0, now - this.lastPush.at) },
      }),
    };
  }

  /** Host reads share one throttled sample. A slow heat never holds the board response beyond PRESENCE_WAIT_MS. */
  private presence(): Promise<PresenceSample | undefined> {
    if (this.meta().cancelledAt) return Promise.resolve(undefined);
    const sample = this.presenceSample;
    if (sample && Date.now() - sample.at < PRESENCE_MS) return Promise.resolve(sample);
    const work = this.presenceWork ??= this.readPresence()
      .then(next => { this.presenceSample = next; return next; })
      .finally(() => { this.presenceWork = undefined; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([work, new Promise<PresenceSample | undefined>(resolve => {
      timer = setTimeout(() => resolve(this.presenceSample), PRESENCE_WAIT_MS);
    })]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  }

  /** One RPC per heat with students. Never rejects: a heat that fails, is not ready or predates
   *  the RPC counts its students as unknown rather than offline. */
  private async readPresence(): Promise<PresenceSample> {
    const m = this.meta();
    const at = Date.now();
    const heats = activeHeats(m);
    const results = await Promise.allSettled(heats.map(async i => {
      const h = m.heats[i];
      if (!h.ready) throw new Error('Heat not ready.');
      return this.room(h.code).campaignPresence(m.code);
    }));
    const sample: PresenceSample = { at, online: 0, offline: 0, unknown: 0, unknownHeats: 0, heats: heats.length };
    const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
    results.forEach((r, j) => {
      const p = r.status === 'fulfilled' ? r.value : undefined;
      if (!p || !count(p.online) || !count(p.enrolled)) {
        sample.unknownHeats++;
        sample.unknown += m.heats[heats[j]].players;
        return;
      }
      const enrolled = m.heats[heats[j]].players;
      if (p.enrolled !== enrolled || p.online > enrolled) {
        sample.unknownHeats++;
        sample.unknown += enrolled;
        return;
      }
      const online = p.online;
      sample.online += online;
      sample.offline += p.enrolled - online;
    });
    return sample;
  }
  private async readBoard(): Promise<Standing> {
    await this.advance();
    if (this.meta().closingAt && !this.meta().endedAt) await this.advance();
    const m = this.meta();
    if (m.cancelledAt) return { rows: [], byHeat: new Map(), asOf: m.cancelledAt, final: true };
    let asOf = m.endedAt || Date.now();
    const active = activeHeats(m);
    const collect = async (i: number) => {
      if (m.published) {
        const archived = this.kv.get<BoardRow[]>(`final:${i}`);
        if (!archived) throw new Error('Missing final room standings.');
        return archived;
      }
      const code = await this.ensureHeat(i);
      await this.syncClock(i, code, m);
      // Worker RPC maps tuples to plain arrays in its TypeScript result type.
      // The heat sends the exact serializable BoardRow tuples from RoomCore.
      const rows = await this.room(code).campaignBoard(m.code, asOf) as BoardRow[];
      return rows.map(row => {
        // Publish layouts only once every room has received its official cutoff.
        if (!m.endedAt) {
          delete row.winnerLayout;
          delete row.productiveLayout;
          delete row.debrief;
        }
        if (row.teamNo === undefined) return { ...row, id: `${code}:${row.id}` };
        const teamNo = i * FACTORIES_PER_ROOM + row.teamNo;
        return { ...row, teamNo, name: `Team ${teamNo}`, id: `T${teamNo}` };
      });
    };
    const chunks = await Promise.all(active.map(collect));
    // A heat may have already processed an action just beyond the requested sample.
    // Catch up only the lagging heats. Under sustained contention skip a sample
    // rather than publish a ranking based on different amounts of production time.
    for (let retry = 0; ; retry++) {
      const latest = this.meta();
      if ((!m.closingAt && latest.closingAt) || m.clockRevision !== latest.clockRevision || latest.cancelledAt) return this.readBoard();
      if (!m.startedAt || m.endedAt) break;
      const ticks = chunks.flatMap(rows => rows.map(row => row.costs?.elapsedTicks ?? 0));
      const newest = Math.max(0, ...ticks);
      // During planning, tick 0 is a valid sample even though the scheduled
      // production start is in the future. Do not advance an earlier pause.
      if (newest === 0) break;
      const sample = m.startedAt + newest * TICK_MS;
      if (sample > Date.now() || sample > m.startedAt + m.durationSec * 1000) {
        throw new ApiError('Standings are still synchronizing.', 503);
      }
      // A late pause can arrive after a heat acknowledged a newer tick. All
      // heats have stopped now. Bring the common freeze point forward once.
      if (latest.pausedAt !== undefined && sample > latest.pausedAt) {
        latest.pausedAt = sample;
        latest.clockRevision = (latest.clockRevision ?? 0) + 1;
        this.kv.put('meta', latest);
        return this.readBoard();
      }
      asOf = Math.max(asOf, sample);
      const lagging = active.map((_, j) => j).filter(j => chunks[j].some(row =>
        row.costs?.elapsedTicks != null && row.costs.elapsedTicks < newest));
      if (!lagging.length) break;
      if (retry === 2) throw new ApiError('Standings are still synchronizing.', 503);
      await Promise.all(lagging.map(async j => { chunks[j] = await collect(active[j]); }));
    }
    let publishing = false;
    if (m.endedAt && !m.published) {
      this.ctx.storage.transactionSync(() => {
        const current = this.meta();
        if (current.published || (current.attempt ?? 0) !== (m.attempt ?? 0) || current.clockRevision !== m.clockRevision) return;
        chunks.forEach((rows, j) => this.kv.put(`final:${active[j]}`, rows));
        current.published = true;
        current.pendingFinal = active;
        this.kv.put('meta', current);
        publishing = true;
      });
    }
    const rows = rankBoardRows(chunks.flat(), m.settings.mission, m.settings.scoring);
    // A round closed before production is unscored, including its series points.
    if (m.endedAt) voidUnplayedRound(rows);
    if (m.endedAt && m.round) scoreSeries(rows, m.seed, this.kv.get<RoundResult[]>('series'));
    if (publishing) this.record('end', 'Results recorded', { outcome: 'completed', rows });
    // Only the overall winner's plan belongs in the class debrief. An unfinished race has no winner.
    const noWinner = noMissionFinisher(rows);
    if (m.endedAt) for (const row of rows) {
      if (row.rank === 1 && !noWinner) continue;
      delete row.winnerLayout;
      delete row.productiveLayout;
    }
    return {
      round: m.round, attempt: m.attempt, rows, byHeat: new Map(active.map((heat, j) => [heat, chunks[j]])), asOf, final: Boolean(m.endedAt),
      revision: m.clockRevision ?? 0, startedAt: m.startedAt,
    };
  }

  /** The archived final rows of every occupied heat, as stored when the round was published. */
  private finalRows(m: CampaignMeta) {
    return activeHeats(m).flatMap(i => {
      const rows = this.kv.get<BoardRow[]>(`final:${i}`);
      if (!rows) throw new ApiError('Final standings are still unavailable.', 503);
      return rows;
    });
  }

  /** Solo factory reservations are unique across rooms, even when two students share a name. */
  private seats() {
    const seats = new Map<string, number>();
    if (this.meta().settings.teamSize === 1) {
      for (const [, { factory, ticket }] of this.kv.list<Reservation>({ prefix: 'join:' })) {
        if (ticket) seats.set(`${ticket.roomCode}:${ticket.playerId}`, factory + 1);
      }
    }
    return seats;
  }

  /** Audit trail and bounded round snapshots for grading and disputes. Never blocks the
   *  campaign. A failed write is kept as an issue shown in the instructor's history. */
  private record(action: AuditAction, detail?: string, snapshot?: { outcome: 'completed' | 'voided'; rows: BoardRow[] }) {
    let event = { at: Date.now(), action, round: 1, attempt: 0, roundAttempt: 0, ...(detail && { detail }) };
    try {
      const m = this.meta();
      event = { ...event, round: m.round ?? 1, attempt: m.attempt ?? 0, roundAttempt: roundAttempt(m) };
      recordEvent(this.kv, readJournal(this.kv), event, snapshot && (() => ({
        record: { seed: m.seed, startedAt: m.startedAt, endedAt: m.endedAt || Date.now(), outcome: snapshot.outcome,
          factories: snapshot.rows.length, top: snapshotTop(snapshot.rows) },
        csv: boardCsv({ ...m.settings, round: m.round, code: m.code, title: m.title, durationSec: m.durationSec }, snapshot.rows, this.seats()),
      })));
    } catch {
      noteArchiveFailure(this.kv, { ...event, part: 'journal' });
    }
  }

  private async pushStandings(board: Standing) {
    const m = this.meta();
    if (m.round !== board.round || (m.attempt ?? 0) !== (board.attempt ?? 0) || m.cancelledAt || (!board.final && m.closingAt)) return;
    // Formal formats: the final board waits for the instructor. Heats keep their provisional view.
    if (board.final && resultsHeld(m)) return;
    if (board.stale) return;
    // A live sample from before a pause, resume or new round must not be delivered afterwards.
    if (!board.final && board.revision !== undefined && board.revision !== (m.clockRevision ?? 0)) return;
    // The alarm and a host command can share one sample. Rooms already hold it, so skip the repeat fan-out.
    const key = `${board.round}/${board.revision}/${board.asOf}`;
    if (!board.final && this.pushed === key) { this.stats.skippedPushes++; return; }
    const top = studentRows(topRows(board.rows), board.final);
    const targets = board.final ? m.pendingFinal ?? [] : [...board.byHeat.keys()];
    const deliveries = await Promise.allSettled(targets.map(i => this.room(m.heats[i].code).campaignStandings({
      round: m.round, ...(m.attempt && { attempt: m.attempt }), code: m.code, asOf: board.asOf, final: board.final, top, total: board.rows.length, own: studentRows(board.byHeat.get(i)!, board.final),
    })));
    if (!board.final && deliveries.every(d => d.status === 'fulfilled')) this.pushed = key;
    if (!board.final) {
      this.lastPush = { at: Date.now(), total: targets.length, delivered: deliveries.filter(d => d.status === 'fulfilled').length };
    }
    if (board.final && targets.length) {
      // Retry only unacknowledged rooms, including after coordinator eviction.
      const delivered = new Set(targets.filter((_, j) => deliveries[j].status === 'fulfilled'));
      const current = this.meta();
      if (current.round !== board.round || (current.attempt ?? 0) !== (board.attempt ?? 0)) return;
      current.pendingFinal = (current.pendingFinal ?? []).filter(i => !delivered.has(i));
      this.kv.put('meta', current);
    }
  }

  private stopHeats() {
    this.cancelling ??= this.propagateCancellation().finally(() => { this.cancelling = undefined; });
    return this.cancelling;
  }

  private async propagateCancellation() {
    // Record a retry before crossing an object boundary. Rooms acknowledge independently.
    await this.ctx.storage.setAlarm(Date.now() + REFRESH_MS);
    await Promise.allSettled(this.initializing.values());
    const m = this.meta();
    const targets = m.heats.filter(h => h.ready && !h.cancelled);
    const stopped = await Promise.allSettled(targets.map(h => this.room(h.code).campaignCancel(m.code, m.cancelledAt!)));
    const acknowledged = new Set(targets.filter((_, i) => stopped[i].status === 'fulfilled').map(h => h.code));
    const current = this.meta();
    for (const h of current.heats) if (acknowledged.has(h.code)) h.cancelled = true;
    this.kv.put('meta', current);
    if (!info(current).cancellationPending) await this.ctx.storage.setAlarm(current.createdAt + RETENTION_MS);
  }

  private async cancel(req: Request) {
    const body = await req.json().catch(() => null) as { confirmation?: unknown; round?: unknown; attempt?: unknown } | null;
    const m = this.meta();
    if (!m.cancelledAt) {
      // Older tabs omit round/attempt. A stale tab must not cancel a later or replayed round.
      if ((body?.round !== undefined && body.round !== (m.round ?? 1)) ||
          (body?.attempt !== undefined && body.attempt !== (m.attempt ?? 0))) throw new ApiError('Round changed.', 409);
      if (m.settings.competitionFormat && m.published && m.resultsReleased) throw new ApiError('Released results cannot be cancelled.', 409);
    }
    // A round closed before production is unscored. The host may still cancel it.
    const unplayed = !!m.closingAt && Math.floor((m.closingAt - m.startedAt) / TICK_MS) <= 0;
    if ((m.closingAt || m.published) && !unplayed && !m.cancelledAt) throw new ApiError('This competition has ended.', 409);
    if (!m.cancelledAt) {
      // A dashboard still showing the closing round as running confirms with the code.
      const confirmation = unplayed && body?.confirmation === m.code ? true : body?.confirmation;
      const error = cancellationError(m.code, !!m.startedAt && !unplayed, confirmation);
      if (error) throw new ApiError(error, 409);
      m.cancelledAt = Date.now();
      this.kv.put('meta', m);
    }
    await this.stopHeats();
    return json({ room: info(this.meta()) });
  }

  /** Void the current round and replay it with the same seats, teams and seed. No series points are consumed. */
  private async restart(req: Request) {
    const body = await req.json().catch(() => null) as { reason?: unknown } | null;
    const reason = cleanReason(body?.reason);
    const m = this.meta();
    if (!m.startedAt) throw new ApiError('There is no round to restart.', 409);
    if (m.settings.competitionFormat && m.published && m.resultsReleased) throw new ApiError('Released results cannot be voided.', 409);
    // Let an in-flight clock fan-out or board read settle against the old attempt first.
    await this.phase?.catch(() => {});
    let rows: BoardRow[] = [];
    try { rows = (await this.board()).rows; } catch { /* Record the void even while standings synchronize. */ }
    if (this.meta().cancelledAt) throw new ApiError('This competition was cancelled.', 409);
    const current = this.meta();
    if (current.attempt !== m.attempt || current.round !== m.round || current.resultsReleased)
      throw new ApiError('Round changed.', 409);
    this.record('void', reason, { outcome: 'voided', rows });
    const now = Date.now();
    current.attempt = (current.attempt ?? 0) + 1;
    current.clockRevision = (current.clockRevision ?? 0) + 1;
    current.startedAt = now + (current.settings.preparationSec ?? 0) * 1000;
    current.endedAt = current.closingAt = 0;
    current.published = false;
    current.standingsScheduled = true;
    delete current.pausedAt;
    delete current.pendingFinal;
    delete current.resultsReleased;
    if (current.settings.competitionFormat) current.rosterFixed = true;
    this.ctx.storage.transactionSync(() => {
      current.heats.forEach((_, i) => this.kv.delete(`final:${i}`));
      this.kv.put('meta', current);
    });
    this.synced.clear();
    this.lastGood = this.failure = this.lastPush = undefined;
    this.refresh = undefined;
    await this.ctx.storage.setAlarm(now);
    await this.advance();
    return json({ room: info(this.meta()) });
  }

  private lobbyRoster() {
    const players = [];
    for (const [, { name, ticket }] of this.kv.list<Reservation>({ prefix: 'join:' })) {
      if (ticket) players.push({
        id: `${ticket.roomCode}:${ticket.playerId}`, name, team: ticket.teamNo ? `T${ticket.teamNo}` : null,
      });
    }
    return players;
  }

  async fetch(req: Request): Promise<Response> {
    try {
      const m = this.meta();
      const url = new URL(req.url);
      const path = url.pathname.split('/').at(-1);
      if (path === 'info' && req.method === 'GET') return json({ ...info(m), capacity: m.capacity, campaign: true });
      if (path === 'join' && req.method === 'POST') return json(await this.join(req));
      const host = url.searchParams.get('key') === m.hostKey;
      if (path === 'board' && req.method === 'GET') {
        const player = host ? undefined : this.kv.get<{token: string; factory: string}>(`player:${url.searchParams.get('room')}:${url.searchParams.get('id')}`);
        if (!host && (!player || player.token !== url.searchParams.get('token'))) throw new ApiError('Invalid credentials.', 403);
        // Only instructor reads sample connections, in parallel with the standings.
        const presence = host ? this.presence() : undefined;
        const [{ rows, final, asOf, round, stale, attempt }, sample] =
          await Promise.all([this.readableBoard(), presence]);
        const room = info(this.meta());
        if (room.status === 'cancelled') {
          const empty = { rows: [], total: 0, final: true, cancelled: true, asOf: room.endedAt };
          return json(host ? { ...empty, room, final: !room.cancellationPending, serverTime: Date.now() } : empty);
        }
        if (room.round !== round || (room.attempt ?? 0) !== (attempt ?? 0)) throw new ApiError('Round changed.', 409);
        if (host) {
          const enrollments = room.status === 'lobby' ? this.lobbyRoster() : undefined;
          return json({ room, rows, total: rows.length, final, enrollments, asOf, serverTime: Date.now(), ...(stale && { stale }), health: this.health(this.meta(), sample) });
        }
        const own = rows.find(r => r.id === player!.factory);
        if (final && resultsHeld(this.meta())) {
          // Private provisional result until the instructor approves the standings.
          return json({ round, attempt, rows: [], you: own && studentRows([own], false)[0], total: rows.length, final: false, provisional: true, asOf });
        }
        const top = studentRows(topRows(rows), final);
        return json({ round, attempt, rows: top, you: own && studentRows([own], final)[0], total: rows.length, final, asOf, ...(stale && { stale }) });
      }
      if (!host) throw new ApiError('Host key required.', 403);
      if ((path === 'history' || path === 'history.csv') && req.method === 'GET') {
        const journal = readJournal(this.kv);
        return path === 'history' ? json(journalView(journal)) : journalCsv(this.kv, journal, m.code, url.searchParams.get('n'));
      }
      if (path === 'cancel' && req.method === 'POST') {
        const cancelled = !!m.cancelledAt;
        const res = await this.cancel(req);
        if (!cancelled) this.record('cancel');
        return res;
      }
      if (m.cancelledAt) throw new ApiError('This competition was cancelled.', 409);
      const commands = ['next', 'pause', 'resume', 'end', 'restart', 'release'];
      if (m.round && commands.includes(path ?? '') &&
          Number(url.searchParams.get('round')) !== m.round) throw new ApiError('Round changed.', 409);
      // A stale dashboard tab must not act on a replayed attempt. Older tabs omit the parameter.
      if (commands.includes(path ?? '') &&
          Number(url.searchParams.get('attempt')) !== (m.attempt ?? 0)) throw new ApiError('Round changed.', 409);
      if (path === 'restart' && req.method === 'POST') return await this.restart(req);
      if (path === 'release' && req.method === 'POST') {
        if (!m.settings.competitionFormat) throw new ApiError('Classroom results are released automatically.', 409);
        if (!m.published) throw new ApiError('The round has not ended.', 409);
        if (!m.resultsReleased) {
          // The same rule voidUnplayedRound applies to the archived final of every heat.
          if (unplayedRows(this.finalRows(m))) throw new ApiError(UNPLAYED_APPROVAL_ERROR, 409);
          m.resultsReleased = true;
          this.kv.put('meta', m);
          this.record('release');
        }
        await this.ctx.storage.setAlarm(Date.now());
        await this.pushStandings(await this.board());
        return json({ room: info(this.meta()) });
      }
      if (path === 'next' && req.method === 'POST') {
        if (!m.published || !m.round || m.round >= (m.settings.rounds ?? 1)) throw new ApiError('Round unavailable.', 409);
        if (resultsHeld(m)) throw new ApiError('Release the results before the next round.', 409);
        const board = await this.board();
        // A heat resets when the next round reaches it. Redeliver the final to unconfirmed heats first.
        if (this.meta().pendingFinal?.length) {
          // Keep the alarm retrying even if this request is interrupted.
          await this.ctx.storage.setAlarm(Date.now() + REFRESH_MS);
          await this.pushStandings(board);
        }
        // Re-read after every await: a restart, cancel or another tab may have changed the round.
        const current = this.meta();
        if (current.cancelledAt) throw new ApiError('This competition was cancelled.', 409);
        if (!board.final || board.round !== m.round || (board.attempt ?? 0) !== (m.attempt ?? 0) ||
            current.round !== m.round || (current.attempt ?? 0) !== (m.attempt ?? 0) || !current.published) {
          throw new ApiError('Round changed.', 409);
        }
        if (resultsHeld(current)) throw new ApiError('Release the results before the next round.', 409);
        if (current.pendingFinal?.length) throw new ApiError(FINAL_PENDING_ERROR, 409);
        const past = this.kv.get<RoundResult[]>('series') ?? [];
        past.push(roundResult(board.rows, current.seed));
        current.round = m.round + 1;
        // The replay token keeps increasing to fence stale commands. The display restarts at the first attempt.
        if (current.attempt) current.attemptBase = current.attempt;
        current.seed = (current.seed + 1) >>> 0;
        if (current.settings.scenario) current.settings.scenario.seed = current.seed;
        current.clockRevision = (current.clockRevision ?? 0) + 1;
        current.startedAt = Date.now() + (current.settings.preparationSec ?? 0) * 1000;
        current.endedAt = current.closingAt = 0;
        current.published = false;
        delete current.pausedAt;
        delete current.pendingFinal;
        delete current.resultsReleased;
        if (current.settings.competitionFormat) current.rosterFixed = true;
        this.ctx.storage.transactionSync(() => {
          this.kv.put('series', past);
          this.kv.put('meta', current);
        });
        this.synced.clear();
        this.refresh = undefined;
        this.lastGood = this.failure = this.lastPush = undefined;
        this.record('next');
        await this.ctx.storage.setAlarm(Date.now());
        await this.pushStandings(await this.board());
        return json({ room: info(this.meta()) });
      }
      if (path === 'start' && req.method === 'POST') {
        if (!m.startedAt) {
          if (!m.admitted) throw new ApiError('Enroll at least one player before starting.', 409);
          m.startedAt = Date.now() + (m.settings.preparationSec ?? 0) * 1000;
          m.standingsScheduled = true;
          this.kv.put('meta', m);
          this.record('start');
        }
        if (!m.published) await this.ctx.storage.setAlarm(Date.now());
        await this.advance();
        return json({ room: info(this.meta()) });
      }
      if ((path === 'pause' || path === 'resume') && req.method === 'POST') {
        const now = Date.now();
        if (!m.startedAt || m.closingAt) throw new ApiError('The competition is not running.', 409);
        if (m.pausedAt === undefined && now >= m.startedAt + m.durationSec * 1000) throw new ApiError('Time is up.', 409);
        if ((m.pausedAt !== undefined) !== (path === 'pause')) {
          setClockPaused(m, path === 'pause', now);
          m.clockRevision = (m.clockRevision ?? 0) + 1;
          this.kv.put('meta', m);
          this.record(path);
        }
        // Persist first so an interrupted fan-out can be retried by the next alarm.
        await this.ctx.storage.setAlarm(now);
        await this.pushStandings(await this.board());
        return json({ room: info(this.meta()) });
      }
      if (path === 'end' && req.method === 'POST') {
        if (!m.startedAt) throw new ApiError('Start the competition first.', 409);
        if (!m.closingAt) {
          m.closingAt = Math.min(m.pausedAt ?? Date.now(), m.startedAt + m.durationSec * 1000);
          this.kv.put('meta', m);
          this.record('end', 'Ended by the instructor');
        }
        if (!m.published) await this.ctx.storage.setAlarm(Date.now() + REFRESH_MS);
        await this.pushStandings(await this.board());
        return json({ room: info(this.meta()) });
      }
      if (path === 'results.csv' && req.method === 'GET') {
        const { rows } = await this.board();
        if (this.meta().cancelledAt) throw new ApiError('This competition was cancelled.', 409);
        const csv = boardCsv({ ...m.settings, round: m.round, code: m.code, title: m.title, durationSec: m.durationSec }, rows, this.seats());
        return new Response(csv, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="campaign-${m.code}.csv"`, 'cache-control': 'no-store' } });
      }
      throw new ApiError('Not found.', 404);
    } catch (e) {
      if (e instanceof ApiError) return json({ error: e.message }, e.status);
      return json({ error: 'Campaign update temporarily unavailable. Please retry.' }, 503);
    }
  }

  async alarm() {
    const m = this.meta();
    if (Date.now() >= m.createdAt + RETENTION_MS) { await this.ctx.storage.deleteAll(); return; }
    if (m.cancelledAt) { await this.stopHeats(); return; }
    // A held formal result has nothing to deliver until the instructor releases it.
    if (!m.startedAt || (m.published && m.standingsScheduled && (!m.pendingFinal?.length || resultsHeld(m)))) {
      await this.ctx.storage.setAlarm(m.createdAt + RETENTION_MS);
      return;
    }
    // Schedule recovery before any inter-room RPC. This also retries a disconnected host's partial command.
    const deadline = m.startedAt + m.durationSec * 1000;
    const now = Date.now();
    const next = m.startedAt + (Math.floor((now - m.startedAt) / REFRESH_MS) + 1) * REFRESH_MS;
    await this.ctx.storage.setAlarm(m.pausedAt !== undefined || now >= deadline || m.closingAt ? now + REFRESH_MS : Math.min(next, deadline));
    await this.pushStandings(await this.board());
  }
}
