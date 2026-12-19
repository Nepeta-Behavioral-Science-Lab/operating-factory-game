import { describe, expect, it, vi } from 'vitest';
import worker, { Room } from '../server/worker';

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
      kv: { put: (key, value) => values.set(key, structuredClone(value)) },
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
      expect(JSON.parse(messages.at(-1).state)).toEqual(JSON.parse(snapshot));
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

describe('delivery mission after room hibernation', () => {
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
      expect(final.map(({ winnerLayout, ...result }) => result)).toEqual(rows);
    } finally {
      vi.useRealTimers();
    }
  });
});
