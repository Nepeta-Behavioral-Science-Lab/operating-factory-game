// One campaign owns enrollment, the official clock and standings. Each room owns its factories.
import { DurableObject } from 'cloudflare:workers';
import { CODE_ALPHABET, CODE_LENGTH, TICK_MS, cancellationError, validName, type BoardRow, type JoinResponse, type RoomInfo } from '../src/shared/protocol';
import { MAPS, boardCsv, randomId, rankBoardRows, studentRows, setClockPaused } from './room-core';
import type { Env, RoomSettings } from './worker';

const FACTORIES_PER_ROOM = 25;
const REFRESH_MS = 10_000;
const RETENTION_MS = 3 * 24 * 3600 * 1000;

interface Heat { code: string; ready: boolean; players: number; cancelled?: boolean }
interface CampaignMeta {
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
interface Standing { rows: BoardRow[]; byHeat: Map<number, BoardRow[]>; asOf: number; final: boolean }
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
    code: m.code, title: m.title, durationSec: m.durationSec, preparationSec: s.preparationSec, mission: s.mission, scoring: s.scoring, challenge: s.challenge,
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
    await this.room(code).campaignClock(m.code, m.startedAt, m.endedAt, m.pausedAt, m.clockRevision);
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
    await Promise.all(active.map(async i => this.syncClock(i, await this.ensureHeat(i), m)));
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
      return this.room(code).campaignFreeze(closing.code, closing.closingAt);
    }));
    const current = this.meta();
    // A pause and resume can move the deadline while a previous clock update is in flight.
    current.endedAt = Math.min(current.startedAt + current.durationSec * 1000, Math.max(current.closingAt, ...ends));
    this.kv.put('meta', current);
    await Promise.all(activeHeats(current).map(async i => this.syncClock(i, await this.ensureHeat(i), current)));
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
    const now = Date.now();
    const deadline = m.startedAt + m.durationSec * 1000;
    const cutoff = m.closingAt || (m.startedAt && m.pausedAt === undefined && now >= deadline ? deadline : 0);
    // The dashboard and the alarm share one sample per clock interval.
    const interval = cutoff ? 0 : Math.floor((now - m.startedAt) / REFRESH_MS);
    const epoch = `${m.startedAt}/${cutoff}/${interval}/${m.clockRevision ?? 0}`;
    if (this.refresh?.epoch === epoch) return this.refresh.board;
    const promise = this.readBoard();
    const cached = { epoch, board: promise };
    this.refresh = cached;
    try {
      return await promise;
    } catch (e) {
      if (this.refresh === cached) this.refresh = undefined;
      throw e;
    }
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
    if (m.endedAt && !m.published) {
      this.ctx.storage.transactionSync(() => {
        const current = this.meta();
        if (current.published) return;
        chunks.forEach((rows, j) => this.kv.put(`final:${active[j]}`, rows));
        current.published = true;
        current.pendingFinal = active;
        this.kv.put('meta', current);
      });
    }
    const rows = rankBoardRows(chunks.flat(), m.settings.mission, m.settings.scoring);
    // Only the overall winner's plan belongs in the class debrief.
    if (m.endedAt) for (const row of rows) {
      if (row.rank === 1) continue;
      delete row.winnerLayout;
      delete row.productiveLayout;
    }
    return { rows, byHeat: new Map(active.map((heat, j) => [heat, chunks[j]])), asOf, final: Boolean(m.endedAt) };
  }

  private async pushStandings(board: Standing) {
    const m = this.meta();
    if (m.cancelledAt || (!board.final && m.closingAt)) return;
    const top = studentRows(board.rows.slice(0, 10), board.final);
    const targets = board.final ? m.pendingFinal ?? [] : [...board.byHeat.keys()];
    const deliveries = await Promise.allSettled(targets.map(i => this.room(m.heats[i].code).campaignStandings({
      code: m.code, asOf: board.asOf, final: board.final, top, total: board.rows.length, own: studentRows(board.byHeat.get(i)!, board.final),
    })));
    if (board.final && targets.length) {
      // Retry only unacknowledged rooms, including after coordinator eviction.
      const delivered = new Set(targets.filter((_, j) => deliveries[j].status === 'fulfilled'));
      const current = this.meta();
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
    const body = await req.json().catch(() => null) as { confirmation?: unknown } | null;
    const m = this.meta();
    if (m.closingAt || m.published) throw new ApiError('This competition has ended.', 409);
    if (!m.cancelledAt) {
      const error = cancellationError(m.code, !!m.startedAt, body?.confirmation);
      if (error) throw new ApiError(error, 409);
      m.cancelledAt = Date.now();
      this.kv.put('meta', m);
    }
    await this.stopHeats();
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
        const { rows, final, asOf } = await this.board();
        const room = info(this.meta());
        if (room.status === 'cancelled') {
          const empty = { rows: [], total: 0, final: true, cancelled: true, asOf: room.endedAt };
          return json(host ? { ...empty, room, final: !room.cancellationPending, serverTime: Date.now() } : empty);
        }
        if (host) {
          const enrollments = room.status === 'lobby' ? this.lobbyRoster() : undefined;
          return json({ room, rows, total: rows.length, final, enrollments, asOf, serverTime: Date.now() });
        }
        const own = rows.find(r => r.id === player!.factory);
        const top = studentRows(rows.slice(0, 10), final);
        return json({ rows: top, you: own && studentRows([own], final)[0], total: rows.length, final, asOf });
      }
      if (!host) throw new ApiError('Host key required.', 403);
      if (path === 'cancel' && req.method === 'POST') return await this.cancel(req);
      if (m.cancelledAt) throw new ApiError('This competition was cancelled.', 409);
      if (path === 'start' && req.method === 'POST') {
        if (!m.startedAt) {
          if (!m.admitted) throw new ApiError('Enroll at least one player before starting.', 409);
          m.startedAt = Date.now() + (m.settings.preparationSec ?? 0) * 1000;
          m.standingsScheduled = true;
          this.kv.put('meta', m);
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
        }
        if (!m.published) await this.ctx.storage.setAlarm(Date.now() + REFRESH_MS);
        await this.pushStandings(await this.board());
        return json({ room: info(this.meta()) });
      }
      if (path === 'results.csv' && req.method === 'GET') {
        const { rows } = await this.board();
        if (this.meta().cancelledAt) throw new ApiError('This competition was cancelled.', 409);
        // Solo factory reservations are unique across rooms, even when two students share a name.
        const seats = new Map<string, number>();
        if (m.settings.teamSize === 1) {
          for (const [, { factory, ticket }] of this.kv.list<Reservation>({ prefix: 'join:' })) {
            if (ticket) seats.set(`${ticket.roomCode}:${ticket.playerId}`, factory + 1);
          }
        }
        const csv = boardCsv({ ...m.settings, code: m.code, title: m.title, durationSec: m.durationSec }, rows, seats);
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
    if (!m.startedAt || (m.published && m.standingsScheduled && !m.pendingFinal?.length)) {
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
