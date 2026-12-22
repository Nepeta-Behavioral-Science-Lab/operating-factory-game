import { describe, expect, it, vi } from 'vitest';
import { readSnapshot } from '../src/shared/grid-sync';
import worker, { Room } from '../server/worker';
import { UNPLAYED_APPROVAL_ERROR } from '../src/shared/protocol';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(ctx) { this.ctx = ctx; }
  },
}));

// Only storage survives creation of a new Worker instance.
function context() {
  let values = new Map();
  return {
    getWebSockets: () => [],
    storage: {
      kv: {
        get: key => structuredClone(values.get(key)),
        put: (key, value) => values.set(key, structuredClone(value)),
      },
      transactionSync(write) {
        const before = new Map(values);
        try { write(); } catch (err) { values = before; throw err; }
      },
      get: async key => Array.isArray(key)
        ? new Map(key.filter(k => values.has(k)).map(k => [k, structuredClone(values.get(k))]))
        : structuredClone(values.get(key)),
      put: async (key, value) => {
        const entries = typeof key === 'string' ? [[key, value]] : Object.entries(key);
        for (const [k, v] of entries) values.set(k, structuredClone(v));
      },
      setAlarm: async () => {},
    },
  };
}

async function join(room, name, team) {
  const res = await room.fetch(new Request('https://room.test/join', {
    method: 'POST', body: JSON.stringify({ name, team }),
  }));
  expect(res.status).toBe(200);
  return (await res.json()).playerId;
}

describe('authoritative competition clock', () => {
  const start = 1_000_000;
  const host = { deserializeAttachment: () => ({ role: 'host' }) };
  const socket = id => ({ deserializeAttachment: () => ({ role: 'player', id }), send: vi.fn() });

  it.each(['rooms', 'campaigns'])('validates whole-minute preparation before allocating %s', async route => {
    const init = vi.fn(async () => ({ code: 'test' }));
    const ns = { idFromName: name => name, get: () => ({ init }) };
    const create = preparationSec => worker.fetch(new Request('https://room.test/api/' + route, {
      method: 'POST', body: JSON.stringify({ durationMin: 10, preparationSec }),
    }), { ROOM: ns, CAMPAIGN: ns });
    for (const invalid of [null, '60', false, -60, 59, 60.5, 1860]) {
      expect((await create(invalid)).status).toBe(400);
    }
    expect(init).not.toHaveBeenCalled();
    for (const sec of [undefined, 0, 120, 1800]) {
      expect((await create(sec)).status).toBe(200);
      expect(init.mock.lastCall[3].preparationSec).toBe(sec);
    }
  });

  it('keeps preparation editable without production, including pause, reload and a stale sale at tick zero', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start);
      const ctx = context();
      const room = new Room(ctx);
      await room.init('ABC234', 'Class', 600, { preparationSec: 120, expansion: false, scenario: { capitalBudget: 500 } });
      expect(await (await room.fetch(new Request('https://room.test/info'))).json())
        .toMatchObject({ durationSec: 600, preparationSec: 120 });
      const id = await join(room, 'Sam');
      const student = socket(id);
      const place = { type: 'place', x: 1, y: 2, dir: 0, machine: 'extractor' };
      const remove = { type: 'remove', x: 1, y: 2 };
      const act = (r, action, preparing = true) => r.webSocketMessage(student, JSON.stringify({
        t: 'act', seq: 1, action, tick: 5999, preparing,
      }));
      const saved = () => JSON.parse(ctx.storage.kv.get('s:' + id));
      await room.webSocketMessage(host, '{"t":"start"}');
      await act(room, place);
      vi.setSystemTime(start + 60_500);
      await room.webSocketMessage(host, '{"t":"pause"}');
      vi.setSystemTime(start + 360_500);
      const restored = new Room(ctx);
      await restored.webSocketMessage(host, '{"t":"resume"}');
      const production = start + 420_000;
      expect(ctx.storage.kv.get('meta').startedAt).toBe(production);
      vi.setSystemTime(production - 1);
      await restored.alarm();
      expect(saved()).toMatchObject({ tick: 0, cash: 750, stats: { capitalSpent: 50, materialCost: 0 } });
      await act(restored, remove);
      expect(saved()).toMatchObject({ cash: 800, stats: { capitalSpent: 0 } });
      await act(restored, place);
      vi.setSystemTime(production);
      await act(restored, remove);
      expect(JSON.parse(student.send.mock.calls.at(-2)[0])).toMatchObject({ t: 'ack', ok: false, tick: 0 });
      expect(JSON.parse(student.send.mock.lastCall[0]).t).toBe('snapshot');
      expect(Object.keys(saved().entities)).toHaveLength(1);
      await act(restored, remove, false);
      expect(Object.keys(saved().entities)).toHaveLength(0);
      expect(saved().stats.capitalSpent).toBe(50);
      vi.setSystemTime(production + 600_000);
      await restored.alarm();
      expect(saved().tick).toBe(6000);
    } finally { vi.useRealTimers(); }
  });

  it('applies a campaign preparation period only once and can end before production', async () => {
    const ctx = context();
    const room = new Room(ctx);
    const code = 'CABCDEF';
    const production = Date.now() + 120_000;
    await room.campaignInit('ABC234', code, 'Class', 600, { preparationSec: 120 }, 7);
    await room.campaignJoin(code, 'first', 'Sam', null);
    await room.campaignClock(code, production, 0);
    expect(ctx.storage.kv.get('meta').startedAt).toBe(production);
    const cutoff = Date.now();
    expect(await room.campaignFreeze(code, cutoff)).toBe(cutoff);
    await room.campaignClock(code, production, cutoff);
    expect(ctx.storage.kv.get('meta')).toMatchObject({ status: 'ended', endedAt: cutoff });
    expect(room.core.clockTick(Date.now())).toBe(0);
    expect((await room.campaignBoard(code))[0].costs.elapsedTicks).toBe(0);
  });

  it('rejects ordinary admissions once the clock expires, even before the alarm or during body parsing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start);
      const ctx = context();
      const room = new Room(ctx);
      await room.init('ABC234', 'Class', 600);
      await join(room, 'Early');
      await room.webSocketMessage(host, '{"t":"start"}');
      vi.setSystemTime(start + 599_999);
      const req = new Request('https://room.test/join', { method: 'POST' });
      vi.spyOn(req, 'json').mockImplementation(async () => {
        vi.setSystemTime(start + 600_000);
        return { name: 'Late' };
      });
      expect((await room.fetch(req)).status).toBe(400);
      vi.setSystemTime(start + 600_001);
      expect((await room.fetch(new Request(req.url, { method: 'POST', body: '{"name":"Late"}' }))).status).toBe(400);
      await room.alarm();
      expect((await ctx.storage.get('players')).map(p => p.name)).toEqual(['Early']);
    } finally { vi.useRealTimers(); }
  });

  it('advances every row together on a reconnect broadcast and the next alarm', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start);
      const ctx = context();
      const room = new Room(ctx);
      await room.init('ABC234', 'Class', 600, { scoring: 'throughput', expansion: false, defectRate: 0 });
      const students = [socket(await join(room, 'Amy')), socket(await join(room, 'Bo'))];
      ctx.getWebSockets = role => role === 'player' ? students : [];
      await room.webSocketMessage(host, '{"t":"start"}');
      for (const student of students) {
        for (const [i, machine] of ['extractor', 'melter', 'roller', 'sales_dock'].entries()) {
          await room.webSocketMessage(student, JSON.stringify({
            t: 'act', seq: i, tick: 0, action: { type: 'place', machine, x: 1 + i * 2, y: 2, dir: 0 },
          }));
        }
      }
      vi.setSystemTime(start + 6000);
      await room.webSocketMessage(students[0], '{"t":"sync"}');
      // WebSocket attachment triggers this broadcast after sending the new player's snapshot.
      room.broadcastBoard();
      const board = () => JSON.parse(students[0].send.mock.lastCall[0]).rows;
      expect(board().map(row => [row.rank, row.score])).toEqual([[1, 10], [1, 10]]);
      vi.setSystemTime(start + 10_000);
      await room.webSocketMessage(students[0], JSON.stringify({
        t: 'act', seq: 5, tick: 100, action: { type: 'setBufferCap', x: 3, y: 2, cap: 4 },
      }));
      await room.alarm();
      expect(board().map(row => [row.rank, row.score])).toEqual([[1, 12], [1, 12]]);
    } finally { vi.useRealTimers(); }
  });

  it('aligns an in-flight campaign sample to the latest official action within a heat', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start);
      const room = new Room(context());
      const code = 'CABCDEF';
      await room.campaignInit('ABC234', code, 'Class', 600, { scoring: 'throughput', expansion: false, defectRate: 0 }, 7);
      const players = [];
      for (const name of ['Amy', 'Bo']) players.push(socket((await room.campaignJoin(code, name, name, null)).playerId));
      await room.campaignClock(code, start, 0);
      for (const player of players) {
        for (const [i, machine] of ['extractor', 'melter', 'roller', 'sales_dock'].entries()) {
          await room.webSocketMessage(player, JSON.stringify({
            t: 'act', seq: i, tick: 0, action: { type: 'place', machine, x: 1 + i * 2, y: 2, dir: 0 },
          }));
        }
      }
      vi.setSystemTime(start + 9001);
      await room.webSocketMessage(players[0], JSON.stringify({
        t: 'act', seq: 5, tick: 999, action: { type: 'setBufferCap', x: 3, y: 2, cap: 4 },
      }));
      const board = await room.campaignBoard(code, start + 8990);
      expect(board.map(r => [r.costs.elapsedTicks, r.manufacturedSold, r.rank])).toEqual([[90, 2, 1], [90, 2, 1]]);
      const ahead = await room.campaignBoard(code, start + 99_000);
      expect(ahead.map(r => r.costs.elapsedTicks)).toEqual([90, 90]);
    } finally { vi.useRealTimers(); }
  });

  it('holds a heat at its local deadline while a delayed campaign pause is in flight', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start);
      const ctx = context();
      const room = new Room(ctx);
      const code = 'CABCDEF';
      await room.campaignInit('ABC234', code, 'Class', 600, { expansion: false }, 123);
      const { playerId } = await room.campaignJoin(code, 'ticket', 'Sam', null);
      const student = socket(playerId);
      const action = JSON.stringify({ t: 'act', seq: 1, tick: 5999,
        action: { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 } });
      await room.campaignClock(code, start, 0);
      const pausedAt = start + 599_900;
      vi.setSystemTime(pausedAt + 155);
      await room.alarm();
      await room.webSocketMessage(student, action);
      expect(JSON.parse(student.send.mock.lastCall[0])).toMatchObject({ t: 'ack', ok: false });
      expect((await ctx.storage.get('meta')).status).toBe('running');
      await room.campaignClock(code, start, 0, pausedAt, 1);
      expect(JSON.parse(await ctx.storage.get('s:' + playerId)).tick).toBe(5999);
      vi.setSystemTime(start + 660_000);
      const shifted = start + Date.now() - pausedAt;
      const restored = new Room(ctx);
      await restored.campaignClock(code, shifted, 0, undefined, 2);
      await restored.webSocketMessage(student, action);
      expect(JSON.parse(student.send.mock.lastCall[0])).toMatchObject({ t: 'ack', ok: true, tick: 5999 });
      vi.setSystemTime(shifted + 600_000);
      const finish = await restored.campaignFreeze(code, Date.now());
      await restored.campaignClock(code, shifted, finish, undefined, 2);
      expect((await ctx.storage.get('meta')).status).toBe('ended');
      expect(JSON.parse(await ctx.storage.get('s:' + playerId)).tick).toBe(6000);
    } finally { vi.useRealTimers(); }
  });
});

describe('instructor pause', () => {
  it('keeps a stopped factory unchanged through reload and restores the exact remaining time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1_000_000);
      const ctx = context();
      const room = new Room(ctx);
      await room.init('TEAM22', 'Class', 600, { expansion: false });
      const id = await join(room, 'Sam');
      const host = { deserializeAttachment: () => ({ role: 'host' }) };
      const messages = [];
      const player = { deserializeAttachment: () => ({ role: 'player', id }), send: s => messages.push(JSON.parse(s)) };
      ctx.getWebSockets = role => role === 'player' ? [player] : [];
      await room.webSocketMessage(host, '{"t":"start"}');
      const place = { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 };
      await room.webSocketMessage(player, JSON.stringify({ t: 'act', seq: 1, action: place, tick: 0 }));
      expect(messages.at(-1)).toMatchObject({ t: 'ack', ok: true });
      vi.setSystemTime(1_010_045);
      await room.webSocketMessage(host, '{"t":"pause"}');
      expect(messages).toContainEqual(expect.objectContaining({ t: 'room', room: expect.objectContaining({ pausedAt: 1_010_045 }) }));
      const snapshot = await ctx.storage.get('s:' + id);
      expect(JSON.parse(snapshot).tick).toBe(100);
      vi.setSystemTime(2_010_045);
      const restored = new Room(ctx);
      await restored.webSocketMessage(player, '{"t":"resume"}');
      await restored.webSocketMessage(player, JSON.stringify({ t: 'act', seq: 2, action: { ...place, x: 3 }, tick: 101 }));
      expect(messages.at(-1)).toMatchObject({ t: 'ack', ok: false, error: 'The competition is paused.' });
      await restored.alarm();
      await restored.webSocketMessage(player, '{"t":"sync"}');
      const { roundTrace, ...factory } = readSnapshot(snapshot);
      expect(roundTrace.samples.length).toBeGreaterThan(1);
      expect(JSON.parse(messages.at(-1).state)).not.toHaveProperty('roundTrace');
      const { salesMix, wipStages, retired, ...liveStats } = factory.stats;
      expect([salesMix, wipStages, retired].every(Boolean)).toBe(true);
      expect(JSON.parse(messages.at(-1).state)).toEqual({ ...factory, stats: liveStats });
      const late = await join(restored, 'Jo');
      expect(JSON.parse(await ctx.storage.get('s:' + late)).tick).toBe(100);
      await restored.webSocketMessage(host, '{"t":"pause"}');
      await restored.webSocketMessage(host, '{"t":"resume"}');
      expect((await ctx.storage.get('meta')).startedAt).toBe(2_000_000);
      vi.setSystemTime(2_599_999);
      await restored.alarm();
      expect((await ctx.storage.get('meta')).status).toBe('running');
      vi.setSystemTime(2_600_000);
      await restored.alarm();
      expect((await ctx.storage.get('meta')).status).toBe('ended');
    } finally { vi.useRealTimers(); }
  });

  it('starts a late heat at the paused tick and ignores stale clock messages', async () => {
    const ctx = context();
    const room = new Room(ctx);
    const code = 'CABCDEF';
    const now = Date.now();
    await room.campaignInit('TEAM22', code, 'Class', 600, {}, 123);
    const { playerId } = await room.campaignJoin(code, 'first', 'Sam', null);
    await room.campaignClock(code, now - 700_000, 0, now - 695_000, 1);
    expect(JSON.parse(await ctx.storage.get('s:' + playerId)).tick).toBe(50);
    const restored = new Room(ctx);
    await restored.campaignClock(code, now - 5000, 0, undefined, 2);
    await restored.campaignClock(code, now - 700_000, 0, now - 695_000, 1);
    expect((await ctx.storage.get('meta')).pausedAt).toBeUndefined();
    expect((await ctx.storage.get('meta')).startedAt).toBe(now - 5000);
  });
});

describe('room roster after reload', () => {
  it.each(['student leaves', 'host moves student'])('%s reopens the empty team', async event => {
    const ctx = context();
    const room = new Room(ctx);
    await room.init('TEAM22', 'Class', 600, { teamSize: 2, teamCount: 2, lobbyPick: true });
    const [first, second] = await ctx.storage.get('teams');
    const id = await join(room, 'Sam', first.code);
    const student = { deserializeAttachment: () => ({ role: 'player', id }) };
    await room.webSocketMessage(student, JSON.stringify({ t: 'teamComplete', complete: true }));
    if (event === 'student leaves') {
      await room.webSocketMessage(student, JSON.stringify({ t: 'pickTeam', team: null }));
    } else {
      const host = { deserializeAttachment: () => ({ role: 'host' }) };
      await room.webSocketMessage(host, JSON.stringify({ t: 'move', player: id, team: second.id }));
    }
    expect((await ctx.storage.get('teams'))[0].complete).toBe(false);
    const restored = new Room(ctx);
    await join(restored, 'Alex', first.code);
    await join(restored, 'Kai', first.code);
    await join(restored, 'Jo', second.code);
    expect((await ctx.storage.get('players'))).toHaveLength(4);
  });
});

describe('ordinary competition action checkpoints', () => {
  it.each([false, true])('restores every acknowledged change before the first alarm (team=%s)', async team => {
    vi.useFakeTimers();
    try {
      const ctx = context();
      const room = new Room(ctx);
      await room.init('TEAM23', 'Class', 600, { expansion: false, teamSize: team ? 2 : 1, teamCount: team ? 2 : 0 });
      const group = team ? (await ctx.storage.get('teams'))[0] : undefined;
      const id = await join(room, 'Jo', group?.code);
      const partner = team ? await join(room, 'Sam', group.code) : id;
      const key = 's:' + (group?.id ?? id);
      await room.webSocketMessage({ deserializeAttachment: () => ({ role: 'host' }) }, '{"t":"start"}');
      const messages = [];
      const socket = member => ({
        deserializeAttachment: () => ({ role: 'player', id: member }),
        send(raw) {
          const msg = JSON.parse(raw);
          if (msg.t === 'ack') msg.savedCount = Object.keys(JSON.parse(ctx.storage.kv.get(key)).entities).length;
          messages.push(msg);
        },
      });
      const place = (member, x, tick = 0) => room.webSocketMessage(socket(member), JSON.stringify({
        t: 'act', seq: x, tick, action: { type: 'place', machine: 'conveyor', x, y: 2, dir: 0 },
      }));
      // Simulate a quick belt drag from either member of a shared factory.
      for (const x of [3, 4, 5]) {
        await place(x % 2 ? id : partner, x);
        expect(messages.at(-1)).toMatchObject({ t: 'ack', seq: x, ok: true, savedCount: x - 2 });
      }
      const saved = JSON.parse(ctx.storage.kv.get(key));
      vi.advanceTimersByTime(400);
      const failed = vi.spyOn(ctx.storage.kv, 'put').mockImplementationOnce(() => { throw new Error('interrupted'); });
      await place(id, 6, 4);
      failed.mockRestore();
      expect(messages.at(-1)).toMatchObject({ t: 'ack', seq: 6, ok: false, savedCount: 3 });
      vi.advanceTimersByTime(100);
      for (const current of [room, new Room(ctx)]) {
        await current.webSocketMessage(socket(partner), '{"t":"sync"}');
        expect(messages.at(-1).t).toBe('snapshot');
        const snapshot = JSON.parse(messages.at(-1).state);
        expect(snapshot.tick).toBeGreaterThanOrEqual(4);
        expect(snapshot.cash).toEqual(saved.cash);
        expect(snapshot.replay).toEqual(saved.replay);
        expect(Object.values(snapshot.entities).map(e => e.x)).toEqual([3, 4, 5]);
      }
      await place(partner, 6, 5);
      expect(messages.at(-1)).toMatchObject({ t: 'ack', seq: 6, ok: true, savedCount: 4 });
    } finally { vi.useRealTimers(); }
  });
});

describe('delivery mission after room hibernation', () => {
  it('keeps the mission finish layout private through a teardown and reload', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = 1_000_000;
      vi.setSystemTime(start);
      const ctx = context();
      const room = new Room(ctx);
      const code = 'CABCDEF';
      await room.campaignInit('ABC234', code, 'Class', 600, {
        expansion: false, defectRate: 0, mission: { item: 'steel_sheet', quantity: 1, manufacturedOnly: true },
      }, 7);
      const { playerId } = await room.campaignJoin(code, 'ticket', 'Sam', null);
      const messages = [];
      const player = { deserializeAttachment: () => ({ role: 'player', id: playerId }),
        send: raw => messages.push(JSON.parse(raw)) };
      const act = async action => {
        await room.webSocketMessage(player, JSON.stringify({ t: 'act', seq: messages.length, tick: 0, action }));
        expect(messages.at(-1)).toMatchObject({ t: 'ack', ok: true });
      };
      await room.campaignClock(code, start, 0);
      for (const [i, machine] of ['extractor', 'melter', 'roller', 'sales_dock'].entries()) {
        await act({ type: 'place', machine, x: 1 + 2 * i, y: 2, dir: 0 });
      }
      vi.setSystemTime(start + 30_000);
      await act({ type: 'upgrade', x: 1, y: 2 });
      vi.setSystemTime(start + 90_000);
      await act({ type: 'sell', x: 1, y: 2, w: 8, h: 2 });
      const restored = new Room(ctx);
      await restored.webSocketMessage(player, '{"t":"sync"}');
      expect(JSON.parse(messages.at(-1).state)).not.toHaveProperty('deliveredPlan');
      expect(JSON.parse(messages.at(-1).state)).not.toHaveProperty('heldPlan');
      const [live] = await restored.campaignBoard(code);
      expect(live).not.toHaveProperty('productiveLayout');
      expect(live).not.toHaveProperty('winnerLayout');
      const end = await restored.campaignFreeze(code, Date.now());
      await restored.campaignClock(code, start, end);
      const [final] = await new Room(ctx).campaignBoard(code);
      expect(final.winnerLayout.stations).toEqual([]);
      expect(final.productiveLayout.stations).toHaveLength(4);
      expect(final.productiveLayout.stations[0]).toMatchObject({ type: 'extractor', level: 1 });
    } finally { vi.useRealTimers(); }
  });

  it('keeps one elapsed finish time for a shared factory across reconnects and the final CSV', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1_000_000);
      const ctx = context();
      const room = new Room(ctx);
      const { hostKey } = await room.init('TEAM23', 'Delivery race', 600, {
        teamSize: 2, teamCount: 2, expansion: false, defectRate: 0,
        mission: { item: 'steel_sheet', quantity: 1 },
      });
      const [team] = await ctx.storage.get('teams');
      const a = await join(room, 'Sam', team.code);
      const b = await join(room, 'Jo', team.code);
      const host = { deserializeAttachment: () => ({ role: 'host' }) };
      const player = id => ({ deserializeAttachment: () => ({ role: 'player', id }), send() {} });
      await room.webSocketMessage(host, JSON.stringify({ t: 'start' }));
      for (const [member, machine, x] of [[a, 'extractor', 1], [b, 'melter', 3], [a, 'roller', 5], [b, 'sales_dock', 7]]) {
        await room.webSocketMessage(player(member), JSON.stringify({
          t: 'act', seq: x, tick: 0, action: { type: 'place', machine, x, y: 2, dir: 0 },
        }));
      }
      vi.setSystemTime(1_090_000);
      await room.alarm();
      const baseline = JSON.parse(await ctx.storage.get('s:' + team.id));
      expect(baseline.missionFinishTick).toBeGreaterThan(0);
      expect(baseline.missionFinishTick).toBeLessThan(baseline.tick);
      const restored = new Room(ctx);
      vi.setSystemTime(1_100_000);
      for (const id of [a, b]) {
        const messages = [];
        await restored.webSocketMessage({
          ...player(id), send: data => messages.push(JSON.parse(data)),
        }, JSON.stringify({ t: 'sync' }));
        const state = JSON.parse(messages.find(m => m.t === 'snapshot').state);
        expect(state.missionFinishTick).toBe(baseline.missionFinishTick);
      }
      // A failed factory write must also roll back the room's final status. The alarm retries both.
      const put = ctx.storage.kv.put;
      const failOnce = vi.spyOn(ctx.storage.kv, 'put').mockImplementation((key, value) => {
        if (key.startsWith('s:')) throw new Error('checkpoint interrupted');
        put(key, value);
      });
      await expect(restored.webSocketMessage(host, JSON.stringify({ t: 'end' }))).rejects.toThrow('checkpoint interrupted');
      expect((await ctx.storage.get('meta')).status).toBe('running');
      failOnce.mockRestore();
      await restored.alarm();
      expect((await ctx.storage.get('meta')).status).toBe('ended');
      const response = await restored.fetch(new Request('https://room.test/results.csv?key=' + hostKey));
      expect(response.status).toBe(200);
      const rows = (await response.text()).trimEnd().split('\n');
      expect(rows).toHaveLength(3);
      expect(rows[2]).toContain(',steel_sheet,1,1,' + baseline.missionFinishTick / 10 + ',Sam; Jo');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('host mission setup', () => {
  it('rejects invalid goals before allocating a room and previews only the public brief', async () => {
    const room = new Room(context());
    const env = { ROOM: { idFromName: code => code, get: vi.fn(() => room) } };
    const create = mission => worker.fetch(new Request('https://room.test/api/rooms', {
      method: 'POST', body: JSON.stringify({ title: 'Steel order', durationMin: 20, mission }),
    }), env);
    expect((await worker.fetch(new Request('https://room.test/api/rooms', {
      method: 'POST', body: JSON.stringify({ durationMin: 20, scoring: 'unknown' }),
    }), env)).status).toBe(400);
    for (const mission of [null, {}, { item: 'steel_scrap', quantity: 1, manufacturedOnly: true },
      { item: 'steel_sheet', quantity: 1, manufacturedOnly: 'true' }, { item: 'unknown', quantity: 100 }, { item: 'steel_sheet', quantity: 0 },
      { item: 'steel_sheet', quantity: 0.5 }, { item: 'steel_sheet', quantity: '100' }]) {
      expect((await create(mission)).status).toBe(400);
    }
    expect(env.ROOM.get).not.toHaveBeenCalled();
    const mission = { item: 'steel_sheet', quantity: 100 };
    const response = await create(mission);
    expect(response.status).toBe(200);
    const { code } = await response.json();
    const preview = await worker.fetch(new Request(`https://room.test/api/rooms/${code}/info`), env);
    expect(await preview.json()).toEqual({ title: 'Steel order', durationSec: 1200, mission, startTier: 1, maxTier: 3 });
  });
});


describe('common-product challenges', () => {
  const challenge = { item: 'steel_sheet', quantity: 20, minQuality: 95 };
  const settings = { challenge, scoring: 'balanced', maxTier: 1, scenario: { capitalBudget: 600 } };
  it.each(['rooms', 'campaigns'])('validates targets and capital before allocating %s', async route => {
    const init = vi.fn(async () => ({ code: 'test', hostKey: 'test-key' }));
    const ns = { idFromName: code => code, get: vi.fn(() => ({ init })) };
    const create = changes => worker.fetch(new Request('https://room.test/api/' + route, {
      method: 'POST', body: JSON.stringify({ durationMin: 10, ...settings, ...changes }),
    }), { ROOM: ns, CAMPAIGN: ns });
    for (const invalid of [
      ...['wip', 'lead', 'investment', 'balanced'].map(scoring => ({ scoring, challenge: undefined })),
      { challenge: null }, { scoring: 'profit' }, { scoring: 'worth' },
      { mission: { item: 'steel_sheet', quantity: 10 } },
      { scoring: 'roi', challenge: { ...challenge, quantity: 9 } },
      ...[{ item: 'steel_scrap' }, { item: 'copper_wire' }, { item: 'constructor' }, { quantity: -1 },
        { quantity: 1.1 }, { minQuality: -1 }, { minQuality: '90' }, { minQuality: 100.1 }, { minQuality: 2.5 },
        { minQuality: undefined }, { other: 2 }].map(o => ({ challenge: { ...challenge, ...o } })),
      ...[0, 1.2, '100', 1_000_000_001].map(capitalBudget => ({ scenario: { capitalBudget } })),
    ]) expect((await create(invalid)).status, JSON.stringify(invalid)).toBe(400);
    expect(ns.get).not.toHaveBeenCalled();
    for (const scoring of ['wip','lead','investment','balanced','quality','efficiency','throughput','roi','operating']) {
      expect((await create({ scoring })).status).toBe(200);
      expect(init.mock.calls.at(-1)[3]).toMatchObject({ ...settings, scoring });
    }
  });

  it('preserves the public brief and the enforced limit across a worker restart', async () => {
    const ctx = context();
    const room = new Room(ctx);
    await room.init('ABC234', 'Challenge', 600, settings);
    const player = await join(room, 'Student');
    const fresh = new Room(ctx);
    const preview = await fresh.fetch(new Request('https://room.test/info'));
    const brief = await preview.json();
    expect(brief).toMatchObject(settings);
    expect(brief).not.toHaveProperty('hostKey');
    await fresh.webSocketMessage({ deserializeAttachment: () => ({ role: 'host' }) }, JSON.stringify({ t: 'start' }));
    expect(JSON.parse(await ctx.storage.get('s:' + player)).rules.capitalBudget).toBe(600);
  });
});

describe('host scenario setup', () => {
  it.each(['rooms', 'campaigns'])('rejects invalid settings before allocation and forwards valid overrides for %s', async route => {
    const init = vi.fn(async () => ({ code: 'test', hostKey: 'test-key' }));
    const namespace = { idFromName: code => code, get: vi.fn(() => ({ init })) };
    const env = { ROOM: namespace, CAMPAIGN: namespace };
    const create = scenario => worker.fetch(new Request('https://room.test/api/' + route, {
      method: 'POST', body: JSON.stringify({ title: 'Custom', durationMin: 20, scenario }),
    }), env);
    for (const invalid of [null, [], { seed: -1 }, { seed: 2 ** 32 }, { startCash: 0 }, { startCash: '500' },
      { demand: { unknown: 1 } }, { demand: { steel_sheet: 0.1 } }, { demand: { constructor: 1 } },
      { machineCosts: { roller: -1 } }, { machineCosts: [] }, { mtbfSec: 5 }, { repairSec: 6 },
      { mtbfSec: 1, repairSec: 0 }, { unexpected: true }]) {
      expect((await create(invalid)).status).toBe(400);
    }
    expect(init).not.toHaveBeenCalled();
    const scenario = { seed: 0, startCash: 900, demand: { steel_sheet: 0 }, machineCosts: { roller: 222 } };
    expect((await create(scenario)).status).toBe(200);
    expect(init.mock.calls[0][3].scenario).toEqual(scenario);
  });
});

describe('host tier setup', () => {
  it.each(['rooms', 'campaigns'])('validates and forwards the tier range for %s', async route => {
    const init = vi.fn(async () => ({ code: 'test', hostKey: 'test-key' }));
    const namespace = { idFromName: code => code, get: vi.fn(() => ({ init })) };
    const env = { ROOM: namespace, CAMPAIGN: namespace };
    const create = settings => worker.fetch(new Request('https://room.test/api/' + route, {
      method: 'POST', body: JSON.stringify({ title: 'Electronics class', durationMin: 20, ...settings }),
    }), env);
    for (const settings of [
      { maxTier: 0 }, { maxTier: 4 }, { maxTier: 1.5 }, { maxTier: '2' },
      { startTier: 3, maxTier: 2 }, { maxTier: 2, mission: { item: 'e_car', quantity: 1 } },
    ]) {
      expect((await create(settings)).status).toBe(400);
    }
    expect(namespace.get).not.toHaveBeenCalled();

    const mission = { item: 'desk_fan', quantity: 1 };
    expect((await create({ startTier: 2, maxTier: 2, mission })).status).toBe(200);
    expect(init.mock.calls[0][3]).toMatchObject({ startTier: 2, maxTier: 2, mission });
  });
});

describe('competition cancellation', () => {
  it('checks confirmation against current status, stops players and preserves cancellation after restart', async () => {
    const ctx = context();
    const room = new Room(ctx);
    const { hostKey } = await room.init('ABC234', 'Class', 600);
    const id = await join(room, 'Sam', '');
    const player = { deserializeAttachment: () => ({ role: 'player', id }), send: vi.fn() };
    const host = { deserializeAttachment: () => ({ role: 'host' }), send: vi.fn() };
    ctx.getWebSockets = role => role === 'player' ? [player] : role === 'host' ? [host] : [player, host];
    const cancel = (worker, key, confirmation) => worker.fetch(new Request('https://room.test/api/rooms/ABC234/cancel?key=' + key, {
      method: 'POST', body: JSON.stringify({ confirmation }),
    }));
    expect((await cancel(room, 'wrong', true)).status).toBe(403);
    await room.webSocketMessage(host, JSON.stringify({ t: 'start' }));
    expect((await cancel(room, hostKey, true)).status).toBe(409);
    expect((await cancel(room, hostKey, 'WRONG1')).status).toBe(409);
    expect((await (await cancel(room, hostKey, 'ABC234')).json()).room.status).toBe('cancelled');
    expect(player.send.mock.calls.map(([raw]) => JSON.parse(raw))).toContainEqual(
      expect.objectContaining({ t: 'room', room: expect.objectContaining({ status: 'cancelled' }) }),
    );

    const restored = new Room(ctx);
    await restored.webSocketMessage(host, JSON.stringify({ t: 'end' }));
    await restored.webSocketMessage(player, JSON.stringify({ t: 'act', seq: 3 }));
    expect(JSON.parse(player.send.mock.lastCall[0])).toMatchObject({ t: 'ack', seq: 3, ok: false });
    expect((await ctx.storage.get('meta')).status).toBe('cancelled');
    expect((await restored.fetch(new Request('https://room.test/results.csv?key=' + hostKey))).status).toBe(409);
    expect((await restored.fetch(new Request('https://room.test/join', {
      method: 'POST', body: JSON.stringify({ name: 'Another' }),
    }))).status).toBe(400);
    expect((await cancel(restored, hostKey, 'ABC234')).status).toBe(200);
  });

  const host = { deserializeAttachment: () => ({ role: 'host' }), send: vi.fn() };
  const cancelBody = (room, key, body) => room.fetch(new Request('https://room.test/api/rooms/ABC234/cancel?key=' + key, {
    method: 'POST', body: JSON.stringify(body),
  }));
  async function endedRoom(settings, played) {
    const ctx = context();
    const room = new Room(ctx);
    const { hostKey } = await room.init('ABC234', 'Class', 600, { expansion: false, ...settings });
    await join(room, 'Sam');
    await room.webSocketMessage(host, '{"t":"start"}');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(room.core.meta.startedAt + (played ? 1000 : 0));
    try { await room.webSocketMessage(host, '{"t":"end"}'); } finally { clock.mockRestore(); }
    expect(room.core.meta.status).toBe('ended');
    return { ctx, room, hostKey };
  }

  it('cancels an ended round only while it is unplayed, with the same confirmation as the dashboard', async () => {
    const { ctx, room, hostKey } = await endedRoom({ preparationSec: 120 }, false);
    expect(room.core.leaderboard().every(r => r.unplayed)).toBe(true);
    expect((await cancelBody(room, hostKey, {})).status).toBe(409);
    // A stale tab from another round or attempt cannot cancel. Older tabs omit both.
    expect(await (await cancelBody(room, hostKey, { confirmation: true, round: 2 })).json()).toEqual({ error: 'Round changed.' });
    expect((await cancelBody(room, hostKey, { confirmation: true, attempt: 1 })).status).toBe(409);
    expect((await (await cancelBody(new Room(ctx), hostKey, { confirmation: true, round: 1, attempt: 0 })).json()).room.status).toBe('cancelled');
    expect((await ctx.storage.get('meta')).status).toBe('cancelled');
    expect((await cancelBody(new Room(ctx), hostKey, { confirmation: true })).status).toBe(200);
  });

  it.each([true, false])('never cancels a scored round (code confirmation=%s)', async code => {
    const { ctx, room, hostKey } = await endedRoom({}, true);
    expect(room.core.leaderboard()[0].unplayed).toBeUndefined();
    const res = await cancelBody(room, hostKey, { confirmation: code ? 'ABC234' : true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This competition has ended.' });
    expect((await ctx.storage.get('meta')).status).toBe('ended');
  });

  it('keeps released official results of a played round', async () => {
    const { ctx, room, hostKey } = await endedRoom({ preparationSec: 60, competitionFormat: 'formal' }, true);
    await room.webSocketMessage(host, '{"t":"releaseResults"}');
    expect(room.core.meta.resultsReleased).toBe(true);
    const res = await cancelBody(new Room(ctx), hostKey, { confirmation: true });
    expect(await res.json()).toEqual({ error: 'Released results cannot be cancelled.' });
    expect((await ctx.storage.get('meta')).status).toBe('ended');
  });

  it('refuses approval of an unplayed formal round but keeps void-and-replay and cancellation', async () => {
    const { ctx, room, hostKey } = await endedRoom({ preparationSec: 60, competitionFormat: 'formal' }, false);
    host.send.mockClear();
    await room.webSocketMessage(host, '{"t":"releaseResults"}');
    expect(JSON.parse(host.send.mock.lastCall[0])).toEqual({ t: 'error', message: UNPLAYED_APPROVAL_ERROR });
    const reloaded = new Room(ctx);
    await reloaded.webSocketMessage(host, '{"t":"releaseResults"}');
    expect((await ctx.storage.get('meta')).resultsReleased).toBeUndefined();
    expect(reloaded.core.info(true)).toMatchObject({ status: 'ended', resultsHeld: true });
    expect(reloaded.core.leaderboard().every(r => r.unplayed)).toBe(true);
    // The instructor can still void and replay the round.
    await reloaded.webSocketMessage(host, '{"t":"restartRound"}');
    expect(reloaded.core.meta).toMatchObject({ status: 'running', attempt: 1 });
    // A second unplayed attempt can be cancelled instead.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(reloaded.core.meta.startedAt - 1000);
    try { await reloaded.webSocketMessage(host, '{"t":"end","attempt":1}'); } finally { clock.mockRestore(); }
    expect(reloaded.core.resultsHeld).toBe(true);
    const res = await cancelBody(new Room(ctx), hostKey, { confirmation: true, round: 1, attempt: 1 });
    expect((await res.json()).room.status).toBe('cancelled');
  });

  it('re-checks the status after reading the body, so an end during the request is respected', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1_000_000);
      const ctx = context();
      const room = new Room(ctx);
      const { hostKey } = await room.init('ABC234', 'Class', 600, { expansion: false });
      await join(room, 'Sam');
      await room.webSocketMessage(host, '{"t":"start"}');
      vi.setSystemTime(1_005_000);
      const req = new Request('https://room.test/api/rooms/ABC234/cancel?key=' + hostKey, { method: 'POST' });
      vi.spyOn(req, 'json').mockImplementation(async () => {
        await room.webSocketMessage(host, '{"t":"end"}');
        return { confirmation: 'ABC234' };
      });
      expect(await (await room.fetch(req)).json()).toEqual({ error: 'This competition has ended.' });
      expect((await ctx.storage.get('meta')).status).toBe('ended');
    } finally { vi.useRealTimers(); }
  });

  it('restarts the displayed attempt in a campaign heat on the next round while fencing the old token', async () => {
    const ctx = context();
    const heat = new Room(ctx);
    const code = 'CABCDEF';
    await heat.campaignInit('ABC234', code, 'Campaign', 600, { rounds: 3, expansion: false }, 123);
    const { playerId } = await heat.campaignJoin(code, 'ticket', 'Sam', null);
    const now = Date.now();
    await heat.campaignClock(code, now, 0, undefined, 1, { round: 1, seed: 123 });
    await heat.campaignClock(code, now, 0, undefined, 2, { round: 1, seed: 123, attempt: 1 });
    expect(heat.core.info(false)).toMatchObject({ round: 1, attempt: 1, roundAttempt: 1 });
    await heat.campaignClock(code, now, now + 1000, undefined, 3, { round: 1, seed: 123, attempt: 1 });
    await heat.campaignClock(code, now + 2000, 0, undefined, 4, { round: 2, seed: 124, attempt: 1, attemptBase: 1 });
    const restored = new Room(ctx);
    await restored.campaignClock(code, now + 2000, 0, undefined, 4, { round: 2, seed: 124, attempt: 1, attemptBase: 1 });
    expect(restored.core.info(false)).toMatchObject({ round: 2, attempt: 1, roundAttempt: 0, status: 'running' });
    const student = { deserializeAttachment: () => ({ role: 'player', id: playerId }), send: vi.fn() };
    const action = { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 };
    await restored.webSocketMessage(student, JSON.stringify({ t: 'act', seq: 1, round: 2, attempt: 0, action }));
    expect(JSON.parse(student.send.mock.calls[0][0])).toMatchObject({ t: 'ack', seq: 1, ok: false, error: 'Round restarted.' });
    // A void in round 2 counts from the start of round 2.
    await restored.campaignClock(code, now + 3000, 0, undefined, 5, { round: 2, seed: 124, attempt: 2, attemptBase: 1 });
    expect(restored.core.info(false)).toMatchObject({ round: 2, attempt: 2, roundAttempt: 1 });
    // A heat that first hears of round 3 takes the coordinator's base.
    await restored.campaignClock(code, now + 4000, 0, undefined, 6, { round: 3, seed: 125, attempt: 2, attemptBase: 2 });
    expect(restored.core.info(false)).toMatchObject({ round: 3, attempt: 2, roundAttempt: 0 });
  });

  it('shows the first attempt of the next standalone round after a replay, in the room and the audit history', async () => {
    const ctx = context();
    const room = new Room(ctx);
    const { hostKey } = await room.init('ABC234', 'Series', 600, { rounds: 3, expansion: false, competitionFormat: 'tournament' });
    const id = await join(room, 'Sam');
    const player = { deserializeAttachment: () => ({ role: 'player', id }), send: vi.fn() };
    const send = (socket, message) => room.webSocketMessage(socket, JSON.stringify(message));
    await send(host, { t: 'start', round: 1 });
    await send(host, { t: 'restartRound', round: 1, reason: 'Projector failed' });
    expect(room.core.info(false)).toMatchObject({ attempt: 1, roundAttempt: 1 });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(room.core.meta.startedAt + 1000);
    try { await send(host, { t: 'end', round: 1, attempt: 1 }); } finally { clock.mockRestore(); }
    await send(host, { t: 'releaseResults', round: 1, attempt: 1 });
    expect(room.core.meta.resultsReleased).toBe(true);
    await send(host, { t: 'next', round: 1, attempt: 1 });
    const restored = new Room(ctx);
    await restored.webSocketMessage(host, '{"t":"pause","round":2,"attempt":1}');
    expect(restored.core.meta.pausedAt).toBeDefined();
    expect(restored.core.info(false)).toMatchObject({ round: 2, attempt: 1, roundAttempt: 0 });
    // The token, not the visible number, still fences commands from before the replay.
    host.send.mockClear();
    await restored.webSocketMessage(host, '{"t":"resume","round":2,"attempt":0}');
    expect(JSON.parse(host.send.mock.lastCall[0])).toEqual({ t: 'error', message: 'Round changed.' });
    await restored.webSocketMessage(player, JSON.stringify({ t: 'act', seq: 1, round: 2, attempt: 0, action: { type: 'remove', x: 1, y: 2 } }));
    expect(JSON.parse(player.send.mock.calls[0][0])).toMatchObject({ ok: false, error: 'Round restarted.' });
    const history = await (await restored.fetch(new Request('https://room.test/api/rooms/ABC234/history?key=' + hostKey))).json();
    expect(history.history.map(r => [r.round, r.attempt, r.roundAttempt, r.outcome, r.released])).toEqual([
      [1, 0, 0, 'voided', undefined], [1, 1, 1, 'completed', true],
    ]);
    expect(history.audit.at(-2)).toMatchObject({ action: 'next', round: 2, attempt: 1, roundAttempt: 0 });
    const log = await (await restored.fetch(new Request('https://room.test/api/rooms/ABC234/history.csv?n=audit&key=' + hostKey))).text();
    expect(log).toMatch(/,next,2,1,/);
    expect(log).toMatch(/,release,1,2,/);
  });

  it('keeps a cancelled campaign heat stopped when clock and standings updates arrive late', async () => {
    const ctx = context();
    const heat = new Room(ctx);
    await heat.campaignInit('ABC234', 'CABCDEF', 'Campaign', 600, {}, 123);
    const student = await heat.campaignJoin('CABCDEF', 'ticket', 'Sam', null);
    await heat.campaignCancel('CABCDEF', Date.now());
    const restored = new Room(ctx);
    await restored.campaignClock('CABCDEF', Date.now(), Date.now() + 1000);
    await restored.campaignStandings({ code: 'CABCDEF', asOf: Date.now(), final: true, top: [], total: 0, own: [] });
    expect(await ctx.storage.get('standings')).toBeUndefined();
    expect(await restored.campaignJoin('CABCDEF', 'ticket', 'Sam', null)).toMatchObject({ error: 'This competition was cancelled.' });
    expect(await restored.campaignBoard('CABCDEF')).toEqual([]);
    expect((await ctx.storage.get('meta')).status).toBe('cancelled');
    expect(await ctx.storage.get('s:' + student.playerId)).toBeUndefined();
  });
});

describe('campaign room checkpoints', () => {
  it('commits a formal final with its release flag and retries after a failed flag write', async () => {
    const ctx = context();
    const room = new Room(ctx);
    const code = 'CABCDEF';
    await room.campaignInit('TEAM23', code, 'Class', 600, {
      teamSize: 1, expansion: false, defectRate: 0, competitionFormat: 'formal',
    }, 123);
    await room.campaignJoin(code, 'seat-A', 'Sam', null);
    const now = Date.now();
    await room.campaignClock(code, now - 1000, now);
    const final = { code, asOf: now, final: true, top: [], own: [], total: 1 };
    const kv = ctx.storage.kv;
    const put = kv.put;
    kv.put = (key, value) => {
      if (key === 'meta') throw Error('failed approval write');
      return put(key, value);
    };
    await expect(room.campaignStandings(final)).rejects.toThrow('failed approval write');
    kv.put = put;
    expect(kv.get('standings')?.final).not.toBe(true);
    expect(kv.get('meta').resultsReleased).not.toBe(true);
    await room.campaignStandings(final);
    expect(kv.get('standings')).toEqual(final);
    expect(kv.get('meta').resultsReleased).toBe(true);

    // A checkpoint from an older worker could contain just the approved board.
    kv.put('meta', { ...kv.get('meta'), resultsReleased: false });
    await new Room(ctx).campaignStandings(final);
    expect(kv.get('meta').resultsReleased).toBe(true);
  });

  it.each([true, false])('restores the global final and only sends the authenticated factory row (teams=%s)', async teams => {
    const ctx = context();
    const room = new Room(ctx);
    const code = 'CABCDEF';
    const heat = 'TEAM23';
    await room.campaignInit(heat, code, 'Class', 600, {
      teamSize: teams ? 2 : 1, teamCount: teams ? 2 : 0, expansion: false, defectRate: 0,
    }, 123, 25);
    const a = await room.campaignJoin(code, 'seat-A', 'Sam', teams ? 1 : null);
    const b = await room.campaignJoin(code, 'seat-B', 'Lee', teams ? 2 : null);
    await room.campaignClock(code, Date.now(), 0);
    const sockets = [a, b].map(player => ({
      deserializeAttachment: () => ({ role: 'player', id: player.playerId }),
      send: vi.fn(),
    }));
    ctx.getWebSockets = role => role === 'player' ? sockets : [];
    const ids = teams ? ['T26', 'T27'] : [a, b].map(p => heat + ':' + p.playerId);
    const top = Array.from({ length: 10 }, (_, i) => ({ id: 'top-' + i, rank: i + 1 }));
    const own = ids.map((id, i) => ({ id, rank: i + 11 }));
    const update = { code, asOf: 123, final: false, top, own, total: 12 };
    await expect(room.campaignStandings({ ...update, code: 'COOOOOO' })).rejects.toThrow();
    const failed = vi.spyOn(ctx.storage.kv, 'put').mockImplementationOnce(() => { throw new Error('write failed'); });
    await expect(room.campaignStandings(update)).rejects.toThrow('write failed');
    expect(sockets[0].send).not.toHaveBeenCalled();
    failed.mockRestore();
    await room.campaignStandings(update);
    await room.campaignStandings({ ...update, asOf: 122 });
    await room.campaignStandings({ ...update, asOf: 124, final: true });
    const restored = new Room(ctx);
    await restored.campaignStandings({ ...update, asOf: 130 });
    for (const [i, socket] of sockets.entries()) {
      const messages = socket.send.mock.calls.map(([data]) => JSON.parse(data));
      expect(messages.map(m => m.final)).toEqual([false, true]);
      socket.send.mockClear();
      await restored.webSocketMessage(socket, JSON.stringify({ t: 'sync' }));
      const result = socket.send.mock.calls.map(([data]) => JSON.parse(data)).find(m => m.t === 'board');
      expect(result).toEqual({
        t: 'board', campaignCode: code, serverTime: 124, final: true,
        total: 12, rows: top, you: own[i],
      });
    }
  });

  it('starts a newly occupied room at the late arrivals’ official ticks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const ctx = context();
      const room = new Room(ctx);
      const start = 1_000_000;
      vi.setSystemTime(start + 30_000);
      await room.campaignInit('TEAM23', 'CABCDEF', 'Late arrivals', 600, {
        teamSize: 1, teamCount: 0, expansion: false, defectRate: 0,
      }, 123);
      const a = await room.campaignJoin('CABCDEF', 'seat-A', 'Sam', null);
      vi.setSystemTime(start + 30_100);
      const b = await room.campaignJoin('CABCDEF', 'seat-B', 'Kai', null);
      await room.campaignClock('CABCDEF', start, 0);
      expect(JSON.parse(await ctx.storage.get('s:' + a.playerId)).tick).toBe(300);
      expect(JSON.parse(await ctx.storage.get('s:' + b.playerId)).tick).toBe(301);
    } finally { vi.useRealTimers(); }
  });

  it('recovers duplicate joins and serializes two teams finishing together across a cutoff retry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = 1_000_000;
      vi.setSystemTime(start);
      const ctx = context();
      const room = new Room(ctx);
      const code = 'CABCDEF';
      await room.campaignInit('TEAM23', code, 'Class', 600, {
        teamSize: 2, teamCount: 2, expansion: false, defectRate: 0,
        mission: { item: 'steel_sheet', quantity: 1 },
      }, 123, 25);
      const joinA = () => room.campaignJoin(code, 'seat-A', 'Sam', 1);
      const failure = vi.spyOn(ctx.storage.kv, 'put').mockImplementationOnce(() => { throw new Error('interrupted'); });
      await expect(joinA()).rejects.toThrow('interrupted');
      failure.mockRestore();
      const [a, again] = await Promise.all([joinA(), joinA()]);
      expect(a).toEqual(again);
      expect(await new Room(ctx).campaignJoin(code, 'seat-A', 'Sam', 1)).toEqual(a);
      const b = await room.campaignJoin(code, 'seat-B', 'Kai', 2);
      expect(await ctx.storage.get('players')).toHaveLength(2);
      expect((await room.fetch(new Request('https://room.test/join', { method: 'POST' }))).status).toBe(403);
      await room.campaignClock(code, start, 0);
      const send = (member, machine, x) => room.webSocketMessage({
        deserializeAttachment: () => ({ role: 'player', id: member.playerId }), send() {},
      }, JSON.stringify({ t: 'act', seq: x, tick: 100, action: { type: 'place', machine, x, y: 2, dir: 0 } }));
      for (const [machine, x] of [['extractor', 1], ['melter', 3], ['roller', 5], ['sales_dock', 7]]) {
        vi.setSystemTime(start + 1);
        await send(a, machine, x);
        vi.setSystemTime(start + 4);
        await send(b, machine, x);
      }
      const resumed = new Room(ctx);
      vi.setSystemTime(start + 90_008);
      const rows = await resumed.campaignBoard(code);
      expect(rows.map(row => row.rank)).toEqual([1, 1]);
      expect(rows[0].mission.finishTick).toBeGreaterThan(0);
      expect(rows[0].mission).toEqual(rows[1].mission);
      // A board checkpoint already simulated tick 900. The early stop cannot go backwards.
      const end = await resumed.campaignFreeze(code, start + 89_900);
      expect(end).toBe(start + 90_000);
      const failed = vi.spyOn(ctx.storage.kv, 'put').mockImplementationOnce(() => { throw new Error('end interrupted'); });
      await expect(resumed.campaignClock(code, start, end)).rejects.toThrow('end interrupted');
      failed.mockRestore();
      expect((await ctx.storage.get('meta')).status).toBe('running');
      await resumed.campaignClock(code, start, end);
      expect((await ctx.storage.get('meta')).status).toBe('ended');
      const final = await new Room(ctx).campaignBoard(code);
      expect(rows.every(row => !row.winnerLayout)).toBe(true);
      expect(final[0].winnerLayout.stations.map(e => e.type)).toEqual(['extractor', 'melter', 'roller', 'sales_dock']);
      expect(rows.every(row => !row.debrief)).toBe(true);
      expect(final.every(row => row.debrief?.samples.at(-1)[0] === 900)).toBe(true);
      expect(final.map(({ winnerLayout, debrief, ...result }) => result)).toEqual(rows);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('shared factory controls', () => {
  it.each([0, 120])('coalesces team updates, allows shared editing and refreshes stale commands (preparation=%i)', async preparationSec => {
    vi.useFakeTimers();
    try {
      const ctx = context();
      const room = new Room(ctx);
      await room.init('TEAM23', 'Workshop', 600, { teamSize: 2, teamCount: 2, preparationSec, expansion: false });
      const [team, other] = await ctx.storage.get('teams');
      const connect = async (name, group) => {
        const id = await join(room, name, group.code);
        const messages = [];
        return {
          deserializeAttachment: () => ({ role: 'player', id }),
          send: raw => messages.push(JSON.parse(raw)),
          messages,
          snapshots: () => messages.filter(m => m.t === 'snapshot').map(m => JSON.parse(m.state)),
        };
      };
      const a = await connect('Ada', team);
      const b = await connect('Bea', team);
      const c = await connect('Chris', other);
      await room.webSocketMessage({ deserializeAttachment: () => ({ role: 'host' }) }, '{"t":"start","force":true}');
      ctx.getWebSockets = role => role === 'player' ? [a, b, c] : [];
      let seq = 0;
      const edit = async (socket, action, ok = true) => {
        const start = socket.messages.length;
        await room.webSocketMessage(socket, JSON.stringify({ t: 'act', seq: ++seq, tick: 0, action, preparing: !!preparationSec }));
        expect(socket.messages[start]).toMatchObject({ t: 'ack', seq, ok });
        if (!ok) {
          expect(socket.messages[start].error).toMatch(/station has changed/);
          expect(socket.messages[start + 1]).toMatchObject({ t: 'snapshot' });
        }
      };
      const at = { x: 1, y: 2 };
      const place = { type: 'place', machine: 'extractor', dir: 0, ...at };
      const rate = { type: 'setRate', ...at, perMin: 30 };
      await edit(a, place);
      await edit(b, { ...rate, id: 1 });
      await edit(a, { ...rate, id: 1, perMin: 20 });
      // Several edits share one authoritative update, sent within 40 ms of the first edit.
      expect(b.snapshots()).toHaveLength(0);
      vi.advanceTimersByTime(40);
      expect(a.snapshots()).toHaveLength(1);
      expect(b.snapshots()).toEqual(a.snapshots());
      expect(Object.values(b.snapshots()[0].entities)[0]).toMatchObject({ id: 1, rateLimit: 20 });
      await edit(b, { type: 'remove', ...at, id: 1 });
      await edit(b, place);
      await edit(b, { type: 'setBatch', ...at, id: 2, size: 2, intervalSec: 3 });
      for (const stale of [rate, { ...rate, id: 1 }, { type: 'remove', ...at, id: 1 },
        { type: 'sell', ...at, w: 2, h: 2, ids: [1] }]) {
        await edit(a, stale, false);
        expect(Object.values(a.snapshots().at(-1).entities)[0]).toMatchObject({ id: 2, batch: { size: 2 } });
      }
      await edit(a, { ...rate, id: 2 });
      vi.advanceTimersByTime(75);
      expect(b.snapshots()).toHaveLength(2);
      expect(Object.values(b.snapshots().at(-1).entities)[0]).toMatchObject({ id: 2, rateLimit: 30 });
      expect(c.messages).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('preserves seats and points across five fresh rounds, fences delayed commands and wraps the seed', async () => {
  const ctx = context();
  let room = new Room(ctx);
  await room.init('ABC234', 'Series', 600, { rounds: 5, teamSize: 1, preparationSec: 60, scenario: { seed: 0xffffffff } });
  const id = await join(room, 'Student');
  const host = { deserializeAttachment: () => ({ role: 'host' }), send: vi.fn() };
  const player = { deserializeAttachment: () => ({ role: 'player', id }), send: vi.fn() };
  const send = (socket, t, round, extra) => room.webSocketMessage(socket, JSON.stringify({ t, round, ...extra }));
  for (let round = 1; round <= 5; round++) {
    await send(host, round === 1 ? 'start' : 'next', round === 1 ? 1 : round - 1);
    room = new Room(ctx);
    const action = { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 };
    await send(player, 'act', round - 1, { action, preparing: true, seq: 1 });
    expect(JSON.parse(player.send.mock.calls.at(-2)[0])).toMatchObject({ t: 'ack', ok: false });
    expect(room.core.meta.scenario.seed).toBe((round - 2) >>> 0);
    expect(room.core.leaderboard()[0]).toMatchObject({ id, machines: 0 });
    await send(player, 'act', round, { action, preparing: true, seq: 2 });
    expect(JSON.parse(player.send.mock.lastCall[0])).toMatchObject({ t: 'ack', ok: true });
    // Score a real production interval. A round stopped during preparation is void.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(room.core.meta.startedAt + 1000);
    try { await send(host, 'end', round); } finally { clock.mockRestore(); }
    expect(room.core.leaderboard()[0].series).toMatchObject({ rank: 1, points: 100 * round });
  }
  await send(host, 'next', 5);
  expect(room.core.meta.status).toBe('ended');
});
