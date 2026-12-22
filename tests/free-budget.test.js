// Cloudflare Workers Free plan resource benchmark (local only).
//
// Run:  npm test -- tests/free-budget.test.js --reporter=verbose --silent=false
// Set BUDGET_PREP_ONLY=1 to move every student action into preparation.
// Defaults to on-time room alarms and then 100 ms late. Set ROOM_ALARM_LAG_MS
// to measure a single delay instead.
// This separates campaign and heat sampling, which can otherwise share a tick.
// https://developers.cloudflare.com/durable-objects/platform/pricing/
//
// Drives the real Worker router, Campaign coordinator and Room heats in-process on a virtual
// clock, with an instrumented in-memory storage that counts logical SQLite KV rows. Two
// sessions of the default classroom challenge ($500 capital, 160 steel sheets, efficiency,
// 2 min preparation + 10 min production): 500 solo students, and 125 teams of 4.
// Each student joins over HTTP, keeps a WebSocket (25 s pings, as src/client/net.ts), and
// sends 60 successful actions by default (10 in preparation, 50 in production).
// Set ACTIONS_PER_STUDENT=120 or 160 for more production edits. The host dashboard
// polls the board every 5 s (src/client/campaign-dashboard.ts), starts, ends at the deadline
// and downloads the CSV. Alarms fire when the code schedules them (5 s heats, 10 s campaign).
//
// Counts are LOGICAL ESTIMATES of billable metrics, not Cloudflare's own meters:
// - rows written: kv.put / kv.delete / storage.put = 1 row per key, setAlarm = 1 row,
//   deleteAll = rows held (deferred: retention cleanup three days later, reported separately).
// - rows read: kv.get / storage.get = 1 row per key (also for a missing key), kv.list = rows returned.
//   SQLite may bill extra rows for index maintenance or upserts; real meters can be higher.
// - DO requests: every Worker->DO and DO->DO RPC/fetch, alarm invocation and WebSocket
//   connect counts 1; inbound WebSocket messages count 1/20.
// - GB-s: full-residency estimate at 0.128 GB per object, assuming every
//   object resident from creation to the end of the session (5 s / 10 s alarms keep them warm).
// The WebSocket upgrade handler itself is not executed (Node has no WebSocketPair or 101
// responses); it writes no storage (server/worker.ts fetch '/ws'), so it is counted as requests only.
import { describe, expect, it, vi } from 'vitest';
import worker, { Room, Campaign } from '../server/worker';
import { DEFAULT_RULES, workerCampaignBody } from './scale-harness';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } },
}));

const FREE_DAILY = { rowsWritten: 100_000, rowsRead: 5_000_000, doRequests: 100_000, gbSeconds: 13_000, workerRequests: 100_000 };
const GB_PER_OBJECT = 0.128;
const delays = process.env.ROOM_ALARM_LAG_MS === undefined ? [0, 100] : [Number(process.env.ROOM_ALARM_LAG_MS)];
if (!delays.every(ms => Number.isInteger(ms) && ms >= 0 && ms <= 500)) throw Error('ROOM_ALARM_LAG_MS must be 0..500');
const WS_MESSAGES_PER_REQUEST = 20;
const PING_MS = 25_000;
const HOST_POLL_MS = 5_000;
const STUDENTS = 500;
const ACTIONS = Number(process.env.ACTIONS_PER_STUDENT ?? 60);
if (![60, 120, 160].includes(ACTIONS)) throw Error('Use ACTIONS_PER_STUDENT=60, 120 or 160');
// A class may build entirely during preparation, leaving production to run unattended.
const prepOnly = process.env.BUDGET_PREP_ONLY === '1';
const PREP_ACTIONS = prepOnly ? ACTIONS : 10;
const T0 = 1_800_000_000_000;
const S = 1000;
const LINE = ['extractor', 'melter', 'roller', 'sales_dock'];

const sum = o => Object.values(o).reduce((a, b) => a + b, 0);
const add = (o, k, n = 1) => { o[k] = (o[k] ?? 0) + n; };

function meter() {
  const m = {
    cause: 'setup', written: {}, read: {}, writtenBy: {}, readBy: {}, doRequests: {}, workerRequests: {},
    wsIn: { act: 0, ping: 0 }, wsOut: { messages: 0, characters: 0 },
  };
  m.write = (cls, op, n = 1) => { add(m.written, cls + ' ' + op, n); add(m.writtenBy, m.cause, n); };
  m.readRows = (cls, op, n = 1) => { add(m.read, cls + ' ' + op, n); add(m.readBy, m.cause, n); };
  return m;
}

/** SQLite-backed Durable Object storage surface used by the server, with row counters. */
function storage(cls, m, object, lag) {
  let data = new Map();
  const copy = v => (v === undefined || typeof v === 'string' ? v : structuredClone(v));
  return {
    rows: () => data,
    kv: {
      get(key) { m.readRows(cls, 'kv.get'); return copy(data.get(key)); },
      put(key, value) { m.write(cls, key.startsWith('s:') ? 'factory' : key === 'meta' ? 'metadata' : 'other kv.put'); data.set(key, copy(value)); },
      delete(key) { m.write(cls, 'kv.delete'); return data.delete(key); },
      list({ prefix = '' } = {}) {
        const rows = [...data].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, copy(v)]);
        m.readRows(cls, 'kv.list', rows.length);
        return rows;
      },
    },
    transactionSync(fn) {
      const before = new Map(data);
      try { return fn(); } catch (e) { data = before; throw e; }
    },
    async get(key) {
      if (!Array.isArray(key)) { m.readRows(cls, 'get'); return copy(data.get(key)); }
      m.readRows(cls, 'get', key.length);
      return new Map(key.filter(k => data.has(k)).map(k => [k, copy(data.get(k))]));
    },
    async put(key, value) {
      const entries = typeof key === 'string' ? [[key, value]] : Object.entries(key);
      m.write(cls, 'put', entries.length);
      for (const [k, v] of entries) data.set(k, copy(v));
    },
    async setAlarm(at) { m.write(cls, 'setAlarm'); object.alarmAt = at + (cls === 'Room' ? lag : 0); },
    async deleteAll() { m.write(cls, 'deleteAll', data.size); data.clear(); },
  };
}

/** Durable Object namespaces whose stubs count each RPC and clone arguments and results. */
function cluster(m, lag) {
  const objects = new Map();
  const env = { ASSETS: { fetch: async () => new Response('') } };
  const object = (cls, id) => {
    let o = objects.get(cls + ':' + id);
    if (!o) {
      o = { cls, id, alarmAt: null, sockets: [], createdAt: Date.now() };
      o.ctx = {
        storage: storage(cls, m, o, lag),
        getWebSockets: tag => (tag ? o.sockets.filter(s => s.tag === tag) : o.sockets),
        abort(reason) { throw new Error(reason); },
      };
      o.instance = new (cls === 'Room' ? Room : Campaign)(o.ctx, env);
      objects.set(cls + ':' + id, o);
    }
    return o;
  };
  const namespace = cls => ({
    idFromName: name => name,
    get: id => new Proxy({}, {
      get: (_, name) => (name === 'then' ? undefined : async (...args) => {
        const o = object(cls, id);
        add(m.doRequests, `rpc ${cls}.${String(name)}`);
        if (name === 'fetch') return o.instance.fetch(...args);
        return structuredClone(await o.instance[name](...structuredClone(args)));
      }),
    }),
  });
  env.ROOM = namespace('Room');
  env.CAMPAIGN = namespace('Campaign');
  const api = (route, path, body) => {
    add(m.workerRequests, route);
    return worker.fetch(new Request('https://bench.test' + path,
      body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }), env);
  };
  return { objects, object, api };
}

async function session(teamSize, lag) {
  const m = meter();
  const c = cluster(m, lag);
  const factories = STUDENTS / teamSize;
  const prepMs = DEFAULT_RULES.preparationSec * S;
  const JOIN_AT = 5 * S, JOIN_GAP = 240, START = 140 * S, PROD = START + prepMs;
  const END = PROD + DEFAULT_RULES.durationSec * S, HORIZON = END + 40 * S;
  const began = performance.now();
  let clock = T0;
  vi.setSystemTime(clock);

  m.cause = 'create';
  const body = { ...workerCampaignBody('Free budget', STUDENTS), ...(teamSize > 1 && { teamSize, teamCount: factories }) };
  const created = await c.api('POST /api/campaigns', '/api/campaigns', body);
  expect(created.status).toBe(200);
  const { code, hostKey } = await created.json();
  const base = `/api/campaigns/${code}/`;
  const host = (path, post) => c.api(`${post ? 'POST' : 'GET'} ${path.split('?')[0]} (host)`,
    base + path + (path.includes('?') ? '&' : '?') + 'key=' + hostKey, post ? {} : undefined);

  const events = [];
  const at = (ms, cause, run) => events.push({ at: T0 + ms, seq: events.length, cause, run });
  const students = Array.from({ length: STUDENTS }, (_, i) => ({
    i, factory: Math.floor(i / teamSize), member: i % teamSize, seq: 0, ok: 0, failed: {}, pings: 0,
  }));
  const message = (s, msg) => {
    m.wsIn[msg.t]++;
    return s.room.instance.webSocketMessage(s.socket, JSON.stringify(msg));
  };
  const act = (s, action, preparing) => message(s, { t: 'act', seq: ++s.seq, tick: 0, action, preparing });
  const rate = j => ({ type: 'setRate', x: 1, y: 2, id: 1, perMin: j % 2 ? null : 600 });

  for (const s of students) {
    const joinAt = JOIN_AT + s.i * JOIN_GAP;
    at(joinAt, 'join', async () => {
      expect((await c.api('GET info', base + 'info')).status).toBe(200);
      const res = await c.api('POST join', base + 'join', {
        name: 'Student ' + (s.i + 1), team: teamSize > 1 ? 'T' + (s.factory + 1) : '', requestId: crypto.randomUUID(),
      });
      expect(res.status).toBe(200);
      s.ticket = await res.json();
      // WebSocket upgrade: one Worker request and one DO request (see header).
      add(m.workerRequests, 'GET ws upgrade');
      add(m.doRequests, 'ws connect');
      s.room = c.object('Room', s.ticket.roomCode);
      s.socket = {
        tag: 'player',
        deserializeAttachment: () => ({ role: 'player', id: s.ticket.playerId, delta: 2 }),
        send(raw) {
          m.wsOut.messages++;
          m.wsOut.characters += raw.length;
          if (!raw.startsWith('{"t":"ack"')) return;
          const ack = JSON.parse(raw);
          if (ack.ok) s.ok++;
          else add(s.failed, ack.error);
        },
        close() {},
      };
      s.room.sockets.push(s.socket);
      await message(s, { t: 'ping', id: ++s.pings });
    });
    for (let t = joinAt + PING_MS; t < HORIZON; t += PING_MS) at(t, 'ws ping', () => message(s, { t: 'ping', id: ++s.pings }));
    // Preparation: the first member builds the line, everyone tunes the release limit.
    const slot = s.factory % 250;
    const builder = s.member === 0;
    if (builder) LINE.forEach((machine, k) => at(START + S + slot * 200 + k * 50, 'ws act (preparation)',
      () => act(s, { type: 'place', machine, x: 1 + 2 * k, y: 2, dir: 0 }, true)));
    for (let j = 0; j < PREP_ACTIONS - (builder ? LINE.length : 0); j++) {
      at(START + 55 * S + slot * 100 + s.member * 20 + (prepOnly ? Math.floor(j * 32_000 / ACTIONS) : j * 4 * S), 'ws act (preparation)', () => act(s, rate(j), true));
    }
    for (let j = 0; j < ACTIONS - PREP_ACTIONS; j++) {
      at(PROD + 3 * S + Math.floor(j * 575_000 / (ACTIONS - PREP_ACTIONS)) + s.i * 10, 'ws act (production)', () => act(s, rate(j), false));
    }
  }
  let hostDone = false;
  let final;
  for (let t = 2 * S; t < HORIZON; t += HOST_POLL_MS) {
    at(t, 'host board', async () => {
      if (hostDone) return;
      const board = await (await host('board')).json();
      const delivery = board.health?.delivery;
      // The dashboard stops polling once the final is delivered (src/client/campaign-dashboard.ts).
      if (board.final && (!delivery || delivery.confirmed === delivery.total)) { hostDone = true; final = board; }
    });
  }
  at(START, 'host start', async () => expect((await host('start', true)).status).toBe(200));
  at(END, 'host end', async () => expect((await host('end', true)).status).toBe(200));
  let csv = '';
  at(END + 5 * S, 'host results.csv', async () => { csv = await (await host('results.csv')).text(); });

  // Discrete-event loop. Scripted events win ties; an alarm set in the past fires at once.
  events.sort((a, b) => a.at - b.at || a.seq - b.seq);
  const alarms = { Room: 0, Campaign: 0 };
  for (let next = 0; ;) {
    let due = null;
    for (const o of c.objects.values()) if (o.alarmAt !== null && o.alarmAt <= T0 + HORIZON && (!due || o.alarmAt < due.alarmAt)) due = o;
    const e = events[next];
    if (!e && !due) break;
    if (e && (!due || e.at <= Math.max(clock, due.alarmAt))) {
      next++;
      clock = Math.max(clock, e.at);
      vi.advanceTimersByTime(clock - Date.now());
      m.cause = e.cause;
      await e.run();
    } else {
      clock = Math.max(clock, due.alarmAt);
      vi.advanceTimersByTime(clock - Date.now());
      due.alarmAt = null;
      m.cause = 'alarm ' + due.cls;
      alarms[due.cls]++;
      add(m.doRequests, 'alarm ' + due.cls);
      await due.instance.alarm();
    }
  }
  // Let virtual team sync timers (35 ms) flush their snapshots.
  vi.advanceTimersByTime(60);
  const wallMs = Math.round(performance.now() - began);

  // Workload actually happened as specified.
  for (const s of students) expect({ i: s.i, ok: s.ok, failed: s.failed }).toEqual({ i: s.i, ok: ACTIONS, failed: {} });
  expect(final?.final).toBe(true);
  expect(final.rows).toHaveLength(factories);
  const sold = final.rows.map(r => r.manufacturedSold ?? 0);
  expect(Math.min(...sold)).toBeGreaterThanOrEqual(DEFAULT_RULES.challenge.quantity);
  expect(final.rows.every(r => r.score != null && r.costs?.elapsedTicks === 6000)).toBe(true);
  expect(csv.trimEnd().split('\n').length).toBeGreaterThanOrEqual(factories + 1);
  const heats = [...c.objects.values()].filter(o => o.cls === 'Room');
  expect(heats).toHaveLength(Math.ceil(factories / 25));
  for (const h of heats) expect(h.ctx.storage.rows().get('meta').status).toBe('ended');

  // Totals and free-plan headroom.
  const wsMessages = m.wsIn.act + m.wsIn.ping;
  m.doRequests['ws inbound messages / 20'] = Math.ceil(wsMessages / WS_MESSAGES_PER_REQUEST);
  const rowsWritten = sum(m.written), rowsRead = sum(m.read), doRequests = sum(m.doRequests), workerRequests = sum(m.workerRequests);
  const residentSec = [...c.objects.values()].reduce((a, o) => a + (T0 + HORIZON - o.createdAt) / S, 0);
  const gbSeconds = Math.ceil(residentSec * GB_PER_OBJECT);
  const deferredCleanupRows = [...c.objects.values()].reduce((a, o) => a + o.ctx.storage.rows().size, 0);
  // Reserve the same amount for prior runs expiring today when estimating repeat use.
  const usage = { rowsWritten: rowsWritten + deferredCleanupRows, rowsRead, doRequests, gbSeconds, workerRequests };
  const sessionsPerDay = Object.fromEntries(Object.entries(usage).map(([k, v]) => [k, +(FREE_DAILY[k] / v).toFixed(2)]));
  const binding = Object.entries(sessionsPerDay).sort((a, b) => a[1] - b[1])[0];
  const sorted = o => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]));
  return {
    scenario: teamSize > 1 ? `${factories} teams x ${teamSize}` : `${STUDENTS} solo`,
    prepOnly, roomAlarmLagMs: lag, students: STUDENTS, factories, heats: heats.length, wallMs,
    actionsOk: STUDENTS * ACTIONS, sheetsSold: { min: Math.min(...sold), max: Math.max(...sold), qualified: final.rows.filter(r => r.score != null).length },
    alarms, wsInbound: m.wsIn, wsOutbound: m.wsOut,
    rowsWritten: { total: rowsWritten, byOp: sorted(m.written), byCause: sorted(m.writtenBy) },
    rowsRead: { total: rowsRead, byOp: sorted(m.read), byCause: sorted(m.readBy) },
    doRequests: { total: doRequests, byKind: sorted(m.doRequests) },
    workerRequests: { total: workerRequests, byRoute: sorted(m.workerRequests) },
    gbSeconds, deferredCleanupRows,
    sessionsPerDay, binding: binding[0],
  };
}

describe('Cloudflare Free plan resource benchmark (logical estimates, virtual time)', () => {
  const cases = delays.flatMap(lag => [[1, lag], [4, lag]]);
  it.each(cases)('measures 500 students, team size %i, room alarms delayed by %i ms', async (teamSize, lag) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const report = await session(teamSize, lag);
      console.log('[free-budget] ' + JSON.stringify(report));
      // All accepted edits must be saved, even when the workload exceeds a cap.
      expect(report.rowsWritten.byOp['Room factory']).toBeGreaterThanOrEqual(report.actionsOk);
      expect(report.alarms.Room).toBeGreaterThanOrEqual(report.heats * Math.floor((DEFAULT_RULES.preparationSec + DEFAULT_RULES.durationSec) * S / (5000 + lag)));
      expect(report.alarms.Campaign).toBeGreaterThanOrEqual((DEFAULT_RULES.preparationSec + DEFAULT_RULES.durationSec) / 10);
      // Protect 30% of the daily write allowance at the 60-action reference workload.
      // Stress runs intentionally explore the point where the free tier is exhausted.
      if (ACTIONS === 60) {
        expect(report.rowsWritten.total + report.deferredCleanupRows).toBeLessThan(FREE_DAILY.rowsWritten * 0.7);
      }
    } finally {
      vi.useRealTimers();
    }
  }, 600_000);
});
