// Periodic heat saves store the latest tick and replay untouched factories after a restart.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compactSnapshot, readSnapshot } from '../src/shared/grid-sync';
import { Room } from '../server/worker';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(ctx) { this.ctx = ctx; }
  },
}));

const START = 1_000_000;
const CODE = 'CABCDEF';
const LINE = ['extractor', 'melter', 'roller', 'sales_dock'];

/** Only storage survives a restart. Counts factory rows written. */
function context() {
  let values = new Map();
  const ctx = {
    factoryWrites: 0,
    values: () => values,
    getWebSockets: () => [],
    storage: {
      kv: {
        get: key => structuredClone(values.get(key)),
        put(key, value) {
          if (key.startsWith('s:')) ctx.factoryWrites++;
          values.set(key, structuredClone(value));
        },
      },
      transactionSync(write) {
        const before = new Map(values);
        try { return write(); } catch (err) { values = before; throw err; }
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
  return ctx;
}

const stored = (ctx, id) => readSnapshot(ctx.values().get('s:' + id));
const failNextWrite = ctx => vi.spyOn(ctx.storage.kv, 'put').mockImplementationOnce(() => { throw new Error('write failed'); });

async function heat(ctx, settings = {}, names = ['Amy', 'Bo']) {
  const room = new Room(ctx);
  await room.campaignInit('ABC234', CODE, 'Class', 600, { expansion: false, defectRate: 0.1, ...settings }, 7);
  const ids = [];
  for (const name of names) ids.push((await room.campaignJoin(CODE, name, name, null)).playerId);
  return { room, ids };
}

function player(id, acks) {
  return { deserializeAttachment: () => ({ role: 'player', id }), send: raw => acks.push(JSON.parse(raw)) };
}

/** Two delivery lines; only Amy edits after the opening build. */
async function session({ reloadEvery = 0, failAlarm = 0 } = {}) {
  vi.setSystemTime(START);
  const ctx = context();
  let { room, ids } = await heat(ctx, { mission: { item: 'steel_sheet', quantity: 10 } });
  await room.campaignClock(CODE, START, 0);
  const acks = [];
  const act = (id, action) => room.webSocketMessage(player(id, acks), JSON.stringify({ t: 'act', seq: acks.length, tick: 0, action }));
  for (const id of ids) {
    for (const [i, machine] of LINE.entries()) await act(id, { type: 'place', machine, x: 1 + 2 * i, y: 2, dir: 0 });
  }
  const lag = [];
  for (let k = 1; k <= 40; k++) {
    vi.setSystemTime(START + k * 5000);
    if (reloadEvery && k % reloadEvery === 0) room = new Room(ctx);
    if (k === failAlarm) {
      const failure = failNextWrite(ctx);
      await expect(room.alarm()).rejects.toThrow('write failed');
      failure.mockRestore();
      room = new Room(ctx);
    }
    await room.alarm();
    if (k % 2 === 0) await room.campaignBoard(CODE, Date.now() - 50);
    if (k === 13) await act(ids[0], { type: 'setRate', x: 1, y: 2, id: 1, perMin: 10 });
    // How far a restart would replay the untouched factory.
    lag.push(room.core.latestTick - stored(ctx, ids[1]).tick);
  }
  expect(acks.filter(a => a.t === 'ack' && !a.ok)).toEqual([]);
  vi.setSystemTime(START + 203_000);
  if (reloadEvery) room = new Room(ctx);
  // A request behind the last board must not roll back the observed tick, even after a restart.
  const end = await room.campaignFreeze(CODE, START + 190_000);
  await room.campaignClock(CODE, START, end);
  // Seat ids are random. Everything else must match exactly.
  const board = (await new Room(ctx).campaignBoard(CODE)).map(({ id, ...row }) => row);
  return { end, board, lag, factoryWrites: ctx.factoryWrites };
}

describe('heat checkpoints', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('replays untouched factories exactly through restarts and failed periodic writes', async () => {
    const control = await session();
    expect(control.end).toBe(START + 200_000);
    expect(control.board.map(r => r.costs.elapsedTicks)).toEqual([2000, 2000]);
    expect(control.board.every(r => r.mission.finishTick > 0 && r.debrief.samples.length > 1)).toBe(true);
    // The untouched factory is stored once it is 30 s behind, not on every sample.
    expect(Math.max(...control.lag)).toBe(250);
    // 8 builds, 1 edit, start, 6 checkpoints of each factory and the end.
    expect(control.factoryWrites).toBeLessThan(30);
    for (const variant of [{ reloadEvery: 1 }, { reloadEvery: 3 }, { failAlarm: 17 }]) {
      const run = await session(variant);
      expect(run.end).toBe(control.end);
      expect(run.board).toEqual(control.board);
      // Restarts never reset a factory's checkpoint age.
      expect(Math.max(...run.lag)).toBeLessThan(300);
    }
  });

  it('never stores a rejected edit through a later checkpoint or restart', async () => {
    vi.setSystemTime(START);
    const ctx = context();
    const { room, ids: [id] } = await heat(ctx, {}, ['Sam']);
    await room.campaignClock(CODE, START, 0);
    const acks = [];
    const act = action => room.webSocketMessage(player(id, acks), JSON.stringify({ t: 'act', seq: acks.length, tick: 0, action }));
    await act({ type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 });
    vi.setSystemTime(START + 40_000);
    const failure = failNextWrite(ctx);
    await act({ type: 'place', machine: 'melter', x: 3, y: 2, dir: 0 });
    failure.mockRestore();
    expect(acks.map(a => a.ok)).toEqual([true, false]);
    await room.alarm();
    expect(stored(ctx, id).tick).toBe(400);
    expect(Object.keys(stored(ctx, id).entities)).toHaveLength(1);
    const restored = new Room(ctx);
    await restored.campaignPresence(CODE);
    expect(compactSnapshot(restored.core.states.get(id))).toBe(compactSnapshot(room.core.states.get(id)));
  });

  it('replays only within the current round', async () => {
    vi.setSystemTime(START);
    const ctx = context();
    const { room, ids: [id] } = await heat(ctx, { rounds: 3 }, ['Sam']);
    await room.campaignClock(CODE, START, 0, undefined, 1, { round: 1, seed: 7 });
    vi.setSystemTime(START + 95_000);
    await room.alarm();
    expect(ctx.values().get('meta').observedTick).toBe(950);
    const end = await room.campaignFreeze(CODE, Date.now());
    await room.campaignClock(CODE, START, end, undefined, 1, { round: 1, seed: 7 });
    const second = START + 200_000;
    vi.setSystemTime(second - 5000);
    await room.campaignClock(CODE, second, 0, undefined, 2, { round: 2, seed: 8 });
    expect(ctx.values().get('meta')).toMatchObject({ round: 2, status: 'running' });
    expect(ctx.values().get('meta')).not.toHaveProperty('observedTick');
    let restored = new Room(ctx);
    await restored.campaignPresence(CODE);
    expect(restored.core.states.get(id).tick).toBe(0);
    vi.setSystemTime(second + 10_000);
    await restored.alarm();
    restored = new Room(ctx);
    await restored.campaignPresence(CODE);
    expect(restored.core.states.get(id).tick).toBe(100);
  });

  it('loads factories saved before the tick watermark without replay', async () => {
    vi.setSystemTime(START);
    const ctx = context();
    const { room, ids: [id] } = await heat(ctx, {}, ['Sam']);
    await room.campaignClock(CODE, START, 0);
    vi.setSystemTime(START + 20_000);
    await room.alarm();
    expect(stored(ctx, id).tick).toBe(0);
    const replayed = new Room(ctx);
    await replayed.campaignPresence(CODE);
    expect(replayed.core.states.get(id).tick).toBe(200);
    const { observedTick, ...legacy } = ctx.values().get('meta');
    ctx.values().set('meta', legacy);
    const old = new Room(ctx);
    await old.campaignPresence(CODE);
    expect(old.core.states.get(id).tick).toBe(0);
    expect((await old.campaignBoard(CODE))[0].costs.elapsedTicks).toBe(200);
  });
});
