import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Campaign } from '../server/campaign';
import { campaignHealthView } from '../src/client/campaign-health';
import { setLang } from '../src/client/i18n';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } },
}));

function storage() {
  let data = new Map();
  return {
    kv: {
      get(key) { return structuredClone(data.get(key)); },
      put(key, value) { data.set(key, structuredClone(value)); },
      delete(key) { return data.delete(key); },
      list({ prefix }) { return [...data].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)]); },
    },
    transactionSync(fn) {
      const before = new Map(data);
      try { return fn(); } catch (e) { data = before; throw e; }
    },
    setAlarm: vi.fn(async () => {}),
    deleteAll: async () => { data.clear(); },
  };
}

function room() {
  const roster = new Map();
  return {
    roster, rows: [], startedAt: 0, endedAt: 0,
    campaignInit: vi.fn(async () => true),
    campaignJoin: vi.fn(async (_campaign, id, name, team) => {
      if (!roster.has(id)) roster.set(id, { playerId: 'p' + roster.size, token: crypto.randomUUID(), name, team });
      return roster.get(id);
    }),
    campaignClock: vi.fn(async function (_code, start, end, pausedAt) { this.startedAt = start; this.endedAt = end; this.pausedAt = pausedAt; }),
    async campaignFreeze(_code, requested) { return requested; },
    campaignCancel: vi.fn(async () => {}),
    campaignStandings: vi.fn(async () => {}),
    campaignBoard: vi.fn(async function () { return structuredClone(this.rows); }),
  };
}

async function fixture() {
  const rooms = new Map();
  const ctx = { storage: storage() };
  const env = { ROOM: { idFromName: name => name, get(code) { if (!rooms.has(code)) rooms.set(code, room()); return rooms.get(code); } } };
  let coordinator = new Campaign(ctx, env);
  const code = 'CABCDEF';
  const { hostKey } = await coordinator.init(code, 'Race', 180, {
    teamSize: 2, teamCount: 26, lobbyPick: true, mission: { item: 'steel_sheet', quantity: 5 },
    expansion: false, startTier: 1, defectRate: 0, layout: {},
  }, 52);
  const call = (path, body) => coordinator.fetch(new Request('https://test.example/api/campaigns/' + code + '/' + path,
    body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }));
  return {
    rooms, ctx, call, reload() { coordinator = new Campaign(ctx, env); },
    alarm: () => coordinator.alarm(),
    host: (path, body) => call(path + (path.includes('?') ? '&' : '?') + 'key=' + hostKey, body),
    join: (name, team) => call('join', { name, team, requestId: crypto.randomUUID() }),
  };
}
const row = (teamNo, delivered, tick) => ({
  id: 'T' + teamNo, name: 'Team ' + teamNo, teamNo, rank: 1, members: [], netWorth: 100, revenue: 50,
  profit: 0, throughputPerMin: 0, wip: 0, leadSec: 0, machines: 0, defectsReturned: 0, defectsCaught: 0,
  mission: { delivered, finishTick: null }, costs: { elapsedTicks: tick },
});

const START = 1_000_000;
async function running() {
  vi.setSystemTime(START);
  const c = await fixture();
  const a = await (await c.join('A', 'T1')).json();
  const b = await (await c.join('B', 'T26')).json();
  const first = c.rooms.get(a.roomCode);
  const second = c.rooms.get(b.roomCode);
  first.rows = [row(1, 1, 0)];
  second.rows = [row(1, 2, 0)];
  await c.host('start', {});
  await c.alarm();
  return { c, a, b, first, second };
}

describe('campaign reliability under heat faults', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
  afterEach(() => vi.useRealTimers());

  it('serves the last complete live sample, flagged stale, when a heat fails and never pushes it', async () => {
    const { c, b, first, second } = await running();
    const pushes = second.campaignStandings.mock.calls.length;
    expect(pushes).toBe(1);
    vi.setSystemTime(START + 10_500);
    first.rows = [row(1, 3, 105)];
    second.campaignBoard.mockRejectedValue(new Error('Heat offline'));
    const host = await (await c.host('board')).json();
    expect(host).toMatchObject({ stale: true, final: false, asOf: START });
    expect(host.health).toMatchObject({ servingStale: true, consecutiveFailures: 1, activeHeats: 2, heats: 2 });
    const student = new URLSearchParams({ room: b.roomCode, id: b.playerId, token: b.token });
    const view = await (await c.call('board?' + student)).json();
    expect(view).toMatchObject({ stale: true, final: false, asOf: START });
    expect(view).not.toHaveProperty('health');
    // The alarm retries the fan-out but never forwards stale standings to the rooms.
    await expect(c.alarm()).rejects.toThrow('Heat offline');
    expect(second.campaignStandings).toHaveBeenCalledTimes(pushes);
    expect(first.campaignStandings).toHaveBeenCalledTimes(pushes);
  });

  it('bounds dashboard waiting for a stalled heat without replacing the active refresh', async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    const { c, second } = await running();
    vi.setSystemTime(START + 10_500);
    let finish;
    second.campaignBoard.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = c.host('board');
    await vi.advanceTimersByTimeAsync(2100);
    expect(await (await pending).json()).toMatchObject({ stale: true, final: false, asOf: START });
    finish(second.rows);
    const fresh = await (await c.host('board')).json();
    expect(fresh.stale).toBeUndefined();
    expect(fresh.asOf).toBeGreaterThan(START);
    expect(second.campaignBoard).toHaveBeenCalledTimes(2);
  });

  it('absorbs a reconnect storm after a failure without fanning out to every heat again', async () => {
    const { c, b, first, second } = await running();
    vi.setSystemTime(START + 10_500);
    second.campaignBoard.mockRejectedValue(new Error('Heat offline'));
    expect((await c.host('board')).status).toBe(200);
    const reads = first.campaignBoard.mock.calls.length + second.campaignBoard.mock.calls.length;
    const student = new URLSearchParams({ room: b.roomCode, id: b.playerId, token: b.token });
    const storm = await Promise.all(Array.from({ length: 40 }, () => c.call('board?' + student)));
    expect(storm.every(r => r.status === 200)).toBe(true);
    expect(first.campaignBoard.mock.calls.length + second.campaignBoard.mock.calls.length).toBe(reads);
    // After the backoff the next read retries and a recovered heat clears the stale flag.
    second.campaignBoard.mockImplementation(async function () { return structuredClone(this.rows); });
    first.rows = [row(1, 3, 125)];
    second.rows = [row(1, 4, 125)];
    vi.setSystemTime(START + 12_600);
    const fresh = await (await c.host('board')).json();
    expect(fresh).not.toHaveProperty('stale');
    expect(fresh.asOf).toBe(START + 12_600);
    expect(fresh.health).toMatchObject({ servingStale: false, consecutiveFailures: 0, failures: 1 });
  });

  it('returns 503 rather than a stale sample from before a pause', async () => {
    const { c, second } = await running();
    vi.setSystemTime(START + 5_000);
    second.campaignBoard.mockRejectedValue(new Error('Heat offline'));
    // The pause is persisted even though the immediate standings push fails.
    expect((await c.host('pause', {})).status).toBe(503);
    expect(c.ctx.storage.kv.get('meta').pausedAt).toBe(START + 5_000);
    expect((await c.host('board')).status).toBe(503);
  });

  it('never certifies a final while a heat is unreachable, then publishes once it recovers', async () => {
    const { c, first, second } = await running();
    vi.setSystemTime(START + 30_000);
    second.campaignBoard.mockRejectedValue(new Error('Heat offline'));
    expect((await c.host('end', {})).status).toBe(503);
    const pending = await (await c.host('board')).json();
    expect(pending.final).toBe(false);
    expect(c.ctx.storage.kv.get('meta').published).toBe(false);
    for (const heat of [first, second]) expect(heat.campaignStandings.mock.calls.every(([u]) => !u.final)).toBe(true);
    second.campaignBoard.mockImplementation(async function () { return structuredClone(this.rows); });
    vi.setSystemTime(START + 41_000);
    c.reload();
    await c.alarm();
    const final = await (await c.host('board')).json();
    expect(final).toMatchObject({ final: true });
    expect(final).not.toHaveProperty('stale');
    expect(second.campaignStandings.mock.lastCall[0]).toMatchObject({ final: true });
  });

  it('skips a repeated fan-out of a sample the rooms already hold', async () => {
    const { c, first, second } = await running();
    await c.alarm();
    await c.alarm();
    expect(first.campaignStandings).toHaveBeenCalledTimes(1);
    expect(second.campaignStandings).toHaveBeenCalledTimes(1);
    expect((await (await c.host('board')).json()).health.skippedPushes).toBe(2);
    vi.setSystemTime(START + 10_000);
    await c.alarm();
    expect(second.campaignStandings).toHaveBeenCalledTimes(2);
  });

  it('still delivers the shared clock to healthy heats when one heat fails', async () => {
    vi.setSystemTime(START);
    const c = await fixture();
    const a = await (await c.join('A', 'T1')).json();
    const b = await (await c.join('B', 'T26')).json();
    const broken = c.rooms.get(a.roomCode);
    broken.campaignClock.mockRejectedValueOnce(new Error('Clock RPC lost'));
    expect((await c.host('start', {})).status).toBe(503);
    expect(c.rooms.get(b.roomCode).startedAt).toBe(START);
    expect(c.ctx.storage.kv.get('meta').startedAt).toBe(START);
    await c.alarm();
    expect(broken.startedAt).toBe(START);
    expect((await (await c.host('board')).json()).health.clockSyncFailures).toBe(1);
  });
});

describe('host health panel', () => {
  const base = {
    heats: 20, activeHeats: 18, readyHeats: 18, pendingJoins: 0, pendingFinal: 0, pendingCancel: 0,
    sampleAgeMs: 4_200, servingStale: false, consecutiveFailures: 0, failures: 0, lastFailureAt: null,
    coalescedReads: 31, skippedPushes: 0, clockSyncFailures: 0,
  };
  beforeEach(() => vi.stubGlobal('document', { documentElement: {} }));
  afterEach(() => { setLang('en'); vi.unstubAllGlobals(); });
  it('summarises healthy and degraded states in English and Traditional Chinese', () => {
    setLang('en');
    const ok = campaignHealthView(base);
    expect(ok).toMatchObject({ degraded: false, summary: 'All rooms responding' });
    expect(ok.rows).toContainEqual(['Rooms in use', '18 / 20']);
    expect(ok.rows).toContainEqual(['Last complete sample', 'Updated 4s ago']);
    setLang('zh');
    const bad = campaignHealthView({ ...base, servingStale: true, consecutiveFailures: 2, pendingFinal: 3 });
    expect(bad.degraded).toBe(true);
    expect(bad.summary).toBe('部分房間未回應，系統正自動重試。');
    expect(bad.rows).toContainEqual(['尚待送達最終成績的房間', '3']);
    expect(bad.rows).toContainEqual(['連續更新失敗次數', '2']);
  });
});
