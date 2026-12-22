import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Campaign, PRESENCE_MS } from '../server/campaign';
import { Room } from '../server/worker';
import { campaignHealthView, presenceText } from '../src/client/campaign-health';
import { campaignStatusExtras, deliveryIncomplete } from '../src/client/campaign-dashboard';
import { readinessChecks, readinessHtml } from '../src/client/readiness';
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

/** A heat stub. `online` is how many of its students hold a socket. */
function heat() {
  const roster = new Map();
  return {
    roster, rows: [], online: undefined,
    campaignInit: vi.fn(async () => true),
    campaignJoin: vi.fn(async (_campaign, id, name, team) => {
      if (!roster.has(id)) roster.set(id, { playerId: 'p' + roster.size, token: crypto.randomUUID(), name, team });
      return roster.get(id);
    }),
    campaignClock: vi.fn(async () => {}),
    async campaignFreeze(_code, requested) { return requested; },
    campaignCancel: vi.fn(async () => {}),
    campaignStandings: vi.fn(async () => {}),
    campaignBoard: vi.fn(async function () { return structuredClone(this.rows); }),
    campaignPresence: vi.fn(async function () { return { enrolled: this.roster.size, online: this.online ?? this.roster.size, round: 1, attempt: 0 }; }),
  };
}

const START = 1_000_000;
/** Five heats: 125 teams of four, 25 teams per heat, 500 students. */
async function fullCampaign(settings = {}) {
  vi.setSystemTime(START);
  const heats = new Map();
  const ctx = { storage: storage() };
  const env = { ROOM: { idFromName: name => name, get(code) { if (!heats.has(code)) heats.set(code, heat()); return heats.get(code); } } };
  const coordinator = new Campaign(ctx, env);
  const code = 'CABCDEF';
  const { hostKey } = await coordinator.init(code, 'Plant', 600, {
    teamSize: 4, teamCount: 125, lobbyPick: true, expansion: false, startTier: 1, defectRate: 0, layout: {}, ...settings,
  }, 500);
  const call = (path, body) => coordinator.fetch(new Request(`https://test.example/api/campaigns/${code}/${path}`,
    body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }));
  const tickets = [];
  for (let i = 0; i < 500; i++) tickets.push(await (await call('join', { name: 'S' + i, requestId: crypto.randomUUID() })).json());
  const meta = () => ctx.storage.kv.get('meta');
  const byIndex = meta().heats.map(h => heats.get(h.code));
  return {
    ctx, tickets, meta, byIndex, call,
    host: async (path, body) => (await call(path + '?key=' + hostKey, body)).json(),
    alarm: () => coordinator.alarm(),
    presenceCalls: () => byIndex.reduce((n, h) => n + (h.campaignPresence?.mock.calls.length ?? 0), 0),
  };
}

describe('campaign presence and delivery health at 500 students', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
  afterEach(() => vi.useRealTimers());

  it('counts online, disconnected and unknown students in the lobby with one bounded sample per interval', async () => {
    const c = await fullCampaign();
    expect(c.meta().heats.map(h => h.players)).toEqual([100, 100, 100, 100, 100]);
    c.byIndex[1].online = 97;
    // A heat still running older code has no presence RPC; its students are unknown, never offline.
    delete c.byIndex[4].campaignPresence;
    const first = await c.host('board');
    expect(first.room.status).toBe('lobby');
    expect(first.health.presence).toEqual({ online: 397, offline: 3, unknown: 100, unknownHeats: 1, heats: 5, ageMs: 0 });
    expect(c.presenceCalls()).toBe(4);
    // Polling dashboards share the sample: 40 concurrent reads add no RPCs.
    await Promise.all(Array.from({ length: 40 }, () => c.host('board')));
    expect(c.presenceCalls()).toBe(4);
    vi.setSystemTime(START + PRESENCE_MS - 1);
    expect((await c.host('board')).health.presence.ageMs).toBe(PRESENCE_MS - 1);
    vi.setSystemTime(START + PRESENCE_MS);
    c.byIndex[1].online = 100;
    c.byIndex[2].campaignPresence.mockRejectedValueOnce(new Error('Heat offline'));
    expect((await c.host('board')).health.presence).toMatchObject({ online: 300, offline: 0, unknown: 200, unknownHeats: 2, ageMs: 0 });
    expect(c.presenceCalls()).toBe(8);
    // Students see no health, presence or delivery data.
    const t0 = c.tickets[0];
    const student = await (await c.call('board?' + new URLSearchParams({ room: t0.roomCode, id: t0.playerId, token: t0.token }))).json();
    expect(student).not.toHaveProperty('health');
    expect(JSON.stringify(student)).not.toMatch(/online|presence|delivery/);
  });

  it('serves the previous sample, labelled with its age, while a heat hangs', async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    const c = await fullCampaign();
    await c.host('board');
    vi.setSystemTime(START + 40_000);
    let release;
    c.byIndex[3].campaignPresence.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = c.host('board');
    await vi.advanceTimersByTimeAsync(1_600);
    const slow = await pending;
    expect(slow.health.presence).toMatchObject({ online: 500, ageMs: 41_500 });
    release({ enrolled: 100, online: 60 });
    await vi.advanceTimersByTimeAsync(0);
    expect((await c.host('board')).health.presence).toMatchObject({ online: 460, offline: 40, ageMs: 1_600 });
  });

  it('reports live standings delivery during play and final delivery as 4 of 5 until the last room confirms', async () => {
    const c = await fullCampaign();
    await c.host('start', {});
    await c.alarm();
    expect((await c.host('board')).health.livePush).toEqual({ delivered: 5, total: 5, ageMs: 0 });
    c.byIndex[2].campaignStandings.mockRejectedValue(new Error('Heat offline'));
    vi.setSystemTime(START + 10_000);
    await c.alarm();
    const live = await c.host('board');
    expect(live.health.livePush).toMatchObject({ delivered: 4, total: 5 });
    expect(live.health.delivery).toBeUndefined();
    expect(campaignHealthView(live.health).degraded).toBe(true);
    vi.setSystemTime(START + 30_000);
    expect((await c.call('end?key=' + c.ctx.storage.kv.get('meta').hostKey, {})).status).toBe(200);
    const ended = await c.host('board');
    expect(ended).toMatchObject({ final: true, room: { status: 'ended' } });
    expect(ended.health.delivery).toEqual({ confirmed: 4, total: 5, held: false });
    expect(ended.health).not.toHaveProperty('livePush');
    expect(deliveryIncomplete(ended)).toBe(true);
    c.byIndex[2].campaignStandings.mockResolvedValue(undefined);
    vi.setSystemTime(START + 40_000);
    await c.alarm();
    const done = await c.host('board');
    expect(done.health.delivery).toEqual({ confirmed: 5, total: 5, held: false });
    expect(deliveryIncomplete(done)).toBe(false);
    for (const h of c.byIndex) expect(h.campaignStandings.mock.lastCall[0]).toMatchObject({ final: true });
  });

  it('shows a held formal result as undelivered until the instructor releases it', async () => {
    const c = await fullCampaign({ competitionFormat: 'formal', lockEnrollment: true });
    await c.host('start', {});
    vi.setSystemTime(START + 30_000);
    await c.host('end', {});
    const held = await c.host('board');
    expect(held.room.resultsHeld).toBe(true);
    expect(held.health.delivery).toEqual({ confirmed: 0, total: 5, held: true });
    expect(deliveryIncomplete(held)).toBe(false);
    expect(campaignHealthView(held.health).degraded).toBe(false);
    for (const h of c.byIndex) expect(h.campaignStandings.mock.calls.some(([u]) => u.final)).toBe(false);
    await c.host('release', {});
    expect((await c.host('board')).health.delivery).toEqual({ confirmed: 5, total: 5, held: false });
  });
});

describe('heat presence RPC', () => {
  it('counts distinct connected students of this heat only, without names', async () => {
    let values = new Map();
    const sockets = [];
    const ctx = {
      getWebSockets: role => sockets.filter(ws => !role || ws.deserializeAttachment().role === role),
      storage: {
        kv: { get: k => structuredClone(values.get(k)), put: (k, v) => values.set(k, structuredClone(v)) },
        transactionSync(write) { const before = new Map(values); try { return write(); } catch (e) { values = before; throw e; } },
        get: async k => structuredClone(values.get(k)), put: async () => {}, setAlarm: async () => {},
      },
    };
    const room = new Room(ctx);
    const code = 'CABCDEF';
    await room.campaignInit('ABC234', code, 'Plant', 600, { teamSize: 4, teamCount: 25, expansion: false }, 7);
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push((await room.campaignJoin(code, 'r' + i, 'S' + i, 1 + (i % 2))).playerId);
    const ws = attachment => ({ deserializeAttachment: () => attachment, send: vi.fn() });
    sockets.push(ws({ role: 'host' }), ws({ role: 'player', id: ids[0] }), ws({ role: 'player', id: ids[0] }),
      ws({ role: 'player', id: ids[3] }), ws({ role: 'player', id: 'someone-else' }));
    const presence = await room.campaignPresence(code);
    expect(presence).toEqual({ enrolled: 6, online: 2, round: 1, attempt: 0 });
    await expect(room.campaignPresence('COTHER1')).rejects.toThrow();
  });
});

describe('instructor readiness and health text', () => {
  beforeEach(() => vi.stubGlobal('document', { documentElement: {} }));
  afterEach(() => { setLang('en'); vi.unstubAllGlobals(); });
  const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  it('checks a standalone team lobby in English and Traditional Chinese', () => {
    setLang('en');
    const input = { enrolled: 7, online: 6, teamSize: 4, capacity: 8, shortTeams: 1, unassigned: 2, missingSeats: 0, hostConnected: true, preparationSec: 120, lockEnrollment: true };
    const view = readinessChecks(input);
    expect(view.level).toBe('warn');
    expect(view.summary).toBe('Ready, but check these items');
    expect(view.checks.map(c => [c.key, c.level])).toEqual([
      ['enrolled', 'ok'], ['offline', 'warn'], ['teams', 'warn'], ['unassigned', 'info'], ['lock', 'info'],
    ]);
    expect(view.checks[1].text).toBe('Disconnected students · 1 of 7. They can rejoin with their saved seat.');
    expect(view.checks[4].text).toBe('Enrollment closes when production starts, 2 min after Start.');
    setLang('zh');
    const zh = readinessChecks(input);
    expect(zh.summary).toBe('可以開始，但請先確認以下事項');
    expect(zh.checks[1].text).toBe('7 位學生中有 1 位未連線，可使用原席位重新加入。');
    expect(readinessHtml(zh, esc)).toContain('data-readiness="warn"');
  });

  it('blocks only on conditions the server would refuse or cannot judge', () => {
    setLang('en');
    expect(readinessChecks({ enrolled: 0, teamSize: 1 })).toMatchObject({ level: 'block', summary: 'Not ready to start' });
    expect(readinessChecks({ enrolled: 4, online: 4, teamSize: 1, hostConnected: false }).checks[0]).toMatchObject({ key: 'host', level: 'block' });
    expect(readinessChecks({ enrolled: 9, online: 9, teamSize: 4, missingSeats: 1 }).level).toBe('block');
    const ready = readinessChecks({ enrolled: 30, online: 30, teamSize: 1 });
    expect(ready).toMatchObject({ level: 'ok', summary: 'Ready to start' });
    expect(ready.checks.map(c => c.text)).toEqual(['30 students joined.', 'All 30 students are connected.']);
    // Older servers report no connections; first sample still pending.
    expect(readinessChecks({ enrolled: 5, teamSize: 1 }).checks[1]).toMatchObject({ key: 'online', level: 'info', text: expect.stringContaining('does not report connections') });
    expect(readinessChecks({ enrolled: 5, teamSize: 1, counting: true }).checks[1].text).toBe('Counting connected students…');
    expect(readinessChecks({ enrolled: 5, online: 5, teamSize: 1, lockEnrollment: true }).checks.at(-1)).toMatchObject({ key: 'lock', level: 'warn' });
  });

  it('renders campaign lobby readiness, presence and released delivery from host health only', () => {
    setLang('en');
    const room = { status: 'lobby', playerCount: 500, capacity: 500, teamSize: 4, teamCount: 125, lockEnrollment: false };
    const health = { consecutiveFailures: 0, servingStale: false, pendingJoins: 2,
      presence: { online: 397, offline: 3, unknown: 100, unknownHeats: 1, heats: 5, ageMs: 0 } };
    const lobby = campaignStatusExtras({ room, health }, esc);
    expect(lobby).toContain('Students connected: 397 / 500 online · 3 disconnected · 100 unknown');
    expect(lobby).toContain('Disconnected students · 3 of 500.');
    expect(lobby).toContain('Connection state unknown for 100 students');
    expect(lobby).toContain('Pending room assignments · 2.');
    expect(lobby).toContain('Some rooms are not answering yet.');
    const oldSample = { ...health, presence: { online: 500, offline: 0, unknown: 0, unknownHeats: 0, ageMs: 32000 } };
    expect(campaignStatusExtras({ room, health: oldSample }, esc)).not.toContain('All 500 students are connected.');
    expect(campaignStatusExtras({ room, health: { ...health, presence: null } }, esc)).toContain('Counting…');
    expect(campaignStatusExtras({ room }, esc)).toContain('does not report connections');
    const ended = { ...room, status: 'ended' };
    const delivery = { confirmed: 4, total: 5, held: false };
    const released = campaignStatusExtras({ room: ended, health: { ...health, presence: { ...health.presence, ageMs: 31_000 }, delivery } }, esc);
    expect(released).toContain('Final results delivered: 4 of 5 rooms confirmed');
    expect(released).toContain('as of 31s ago');
    expect(released).not.toContain('data-readiness');
    setLang('zh');
    expect(campaignStatusExtras({ room: ended, health: { delivery: { ...delivery, confirmed: 0, held: true } } }, esc))
      .toContain('最終成績送達: 等待你公布 · 5 個房間中已送達 0 個');
    expect(presenceText({ online: 20, offline: 5, unknown: 0, unknownHeats: 0, heats: 1, ageMs: 0 })).toBe('20 / 25 人在線 · 5 人離線');
    expect(presenceText(undefined)).toBeNull();
  });

  it('adds presence and delivery rows to the health panel without changing older payloads', () => {
    setLang('en');
    const base = {
      heats: 5, activeHeats: 5, readyHeats: 5, pendingJoins: 0, pendingFinal: 0, pendingCancel: 0,
      sampleAgeMs: 2_000, servingStale: false, consecutiveFailures: 0, failures: 0, lastFailureAt: null,
      coalescedReads: 3, skippedPushes: 0, clockSyncFailures: 0,
    };
    const legacy = campaignHealthView(base);
    expect(legacy.degraded).toBe(false);
    expect(legacy.rows.map(([k]) => k)).not.toContain('Students connected');
    const current = campaignHealthView({ ...base, presence: { online: 480, offline: 20, unknown: 0, unknownHeats: 0, heats: 5, ageMs: 3_000 },
      livePush: { delivered: 5, total: 5, ageMs: 1_000 } });
    expect(current.degraded).toBe(false);
    expect(current.rows).toContainEqual(['Students connected', '480 / 500 online · 20 disconnected']);
    expect(current.rows).toContainEqual(['Rooms with the latest standings', '5 / 5']);
    const final = campaignHealthView({ ...base, pendingFinal: 1, delivery: { confirmed: 4, total: 5, held: false } });
    expect(final.degraded).toBe(true);
    expect(final.rows).toContainEqual(['Final results delivered', '4 of 5 rooms confirmed']);
  });
});
