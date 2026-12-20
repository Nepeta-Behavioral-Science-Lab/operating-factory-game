import { describe, expect, it } from 'vitest';
import { RoomCore } from '../server/room-core';
import { copyBlueprint, pasteBlueprint } from '../src/client/blueprint';
import {
  DEFAULT_DATA as data, STARTER_MAP, applyAction, batchCapacity, createGame, deserialize, getEntity,
  serialize, step, stepMany, type Action, type Entity, type GameState,
} from '../src/engine';

const at = { x: 1, y: 2 };
const place = (machine: string, x: number, y = 2): Action => ({ type: 'place', machine, x, y, dir: 0 });
const batch = ({ x, y, id }: Entity, size: number, intervalSec: number): Action => ({ type: 'setBatch', x, y, id, size, intervalSec });
const edit = (s: GameState, a: Action) => expect(applyAction(s, data, a)).toEqual({ ok: true });
const source = (s: GameState) => getEntity(s, at.x, at.y)!;
const power = (on: boolean): Action => ({ type: 'setPower', ...at, on });
function factory(sell = true) {
  const s = createGame(STARTER_MAP, 7, { openMap: true, defectRate: 0, creditLimit: 0 });
  edit(s, place('extractor', 1));
  if (sell) edit(s, place('sales_dock', 3));
  return s;
}

describe('batch release scheduling', () => {
  it('runs two full-speed cycles each three seconds, like one second on and two off', () => {
    const s = factory(false);
    edit(s, place('melter', 3));
    edit(s, place('roller', 5));
    edit(s, place('sales_dock', 7));
    const manual = structuredClone(s);
    edit(s, batch(source(s), 2, 3));
    for (let i = 0; i < 200; i++) {
      if (i) edit(manual, power(true));
      stepMany(manual, data, 10);
      edit(manual, power(false));
      stepMany(manual, data, 20);
      stepMany(s, data, 30);
    }
    expect(s.stats.materialCost).toBe(400);
    expect(s.stats.manufacturedSold?.steel_sheet).toBe(199);
    expect(s.stats).toEqual(manual.stats);
    expect(s.cash).toBe(manual.cash);
    expect(source(s).times?.working).toBe(2000);
    expect(source(s).times?.idle).toBe(4000);
  });

  it('checks the exact cycle capacity and rejects invalid, stale and wrong-station edits atomically', () => {
    const s = factory();
    const e = source(s);
    expect(batchCapacity(s, data, e, 1)).toBe(2);
    expect(batchCapacity(s, data, e, 600)).toBe(600);
    edit(s, batch(e, 600, 600));
    const before = serialize(s);
    for (const [size, seconds] of [[0,1],[1,0],[1.5,30],[1,2.1],[NaN,5],[5,Infinity],[-1,5],[601,600],[1,601],[3,1]]) {
      expect(applyAction(s, data, batch(e, size, seconds)).ok).toBe(false);
    }
    expect(applyAction(s, data, batch(getEntity(s, 3, 2)!, 1, 1)).ok).toBe(false);
    expect(serialize(s)).toBe(before);
    edit(s, { type: 'remove', ...at });
    edit(s, place('extractor', 1));
    expect(applyAction(s, data, batch(e, 1, 1)).ok).toBe(false);
    edit(s, { type: 'upgrade', ...at });
    expect(batchCapacity(s, data, source(s), 1)).toBe(2);
    expect(batchCapacity(s, data, source(s), 2)).toBe(5);
  });

  it('clears rate credit on policy changes and never restarts an identical schedule', () => {
    const s = factory(), e = source(s);
    edit(s, { type: 'setRate', ...at, perMin: 20 });
    stepMany(s, data, 20);
    expect(e.releaseCredit).toBeGreaterThan(0);
    edit(s, batch(e, 1, 3));
    expect(e.rateLimit).toBeNull();
    expect(e.releaseCredit).toBe(0);
    stepMany(s, data, 5);
    edit(s, batch(e, 1, 3));
    stepMany(s, data, 25);
    expect(s.stats.materialCost).toBe(1);
    edit(s, { type: 'setRate', ...at, perMin: 20 });
    expect(e.batch).toBeUndefined();
    stepMany(s, data, 29);
    expect(s.stats.materialCost).toBe(1);
    step(s, data);
    expect(s.stats.materialCost).toBe(2);
    edit(s, batch(e, 1, 10));
    edit(s, batch(e, 0, 0));
    expect(e.batch).toBeUndefined();
    expect(e.rateLimit).toBeNull();
    stepMany(s, data, 10);
    expect(s.stats.materialCost).toBe(4);
  });

  it('loses unused quota while blocked, short of cash or powered down', () => {
    const s = factory(false), e = source(s);
    edit(s, batch(e, 1, 2));
    stepMany(s, data, 100);
    expect(s.stats.materialCost).toBe(2);
    edit(s, place('sales_dock', 3));
    stepMany(s, data, 20);
    expect(s.stats.materialCost).toBe(3);
    edit(s, power(false));
    stepMany(s, data, 60);
    edit(s, power(true));
    stepMany(s, data, 20);
    expect(s.stats.materialCost).toBe(4);
    s.cash = 0;
    stepMany(s, data, 60);
    s.cash = 100;
    stepMany(s, data, 20);
    expect(s.stats.materialCost).toBe(5);
  });

  it('preserves the remaining quota after save and reload and keeps window boundaries across sale undo', () => {
    const s = factory();
    edit(s, batch(source(s), 2, 3));
    stepMany(s, data, 7);
    const loaded = deserialize(serialize(s));
    expect(source(loaded).batch).toMatchObject({ remaining: 1, nextTick: 30 });
    for (const run of [s, loaded]) stepMany(run, data, 34);
    expect(serialize(loaded)).toBe(serialize(s));
    expect(loaded.stats.materialCost).toBe(4);
    edit(loaded, { type: 'remove', ...at });
    stepMany(loaded, data, 80);
    edit(loaded, { type: 'undoSell' });
    stepMany(loaded, data, 29);
    expect(source(loaded).batch).toMatchObject({ remaining: 0, nextTick: 150 });
    expect(loaded.stats.materialCost).toBe(6);
  });

  it('keeps the batch clock stationary during preparation and host pauses', () => {
    const now = 1_000_000;
    const room = new RoomCore({ code: 'ABC234', title: 'Batch', hostKey: 'test', mapId: STARTER_MAP.id,
      status: 'lobby', seed: 7, createdAt: now, startedAt: 0, endedAt: 0, durationSec: 600, preparationSec: 120 });
    const join = room.join('Player', now);
    if (!join.ok) throw Error(join.error);
    const id = join.player.id;
    expect(room.start(now)).toBeNull();
    const s = room.states.get(id)!;
    for (const a of [place('extractor', 1), place('sales_dock', 3)]) expect(room.act(id, a, 0, now, true).ok).toBe(true);
    expect(room.act(id, batch(source(s), 1, 3), 0, now, true).ok).toBe(true);
    room.advanceAll(now + 120000);
    expect(s.stats.materialCost).toBe(0);
    expect(room.setPaused(true, now + 121000)).toBeNull();
    room.advanceAll(now + 180000);
    expect(s.tick).toBe(10);
    expect(room.setPaused(false, now + 181000)).toBeNull();
    room.advanceAll(now + 183400);
    expect(s.stats.materialCost).toBe(1);
    room.advanceAll(now + 183500);
    expect(s.stats.materialCost).toBe(2);
  });

  it('applies the purchasing schedule to orders and still receives parts between batches', () => {
    const s = createGame(STARTER_MAP, 7, { advanced: true, openFloors: true, openMap: true });
    const y = s.floors[1].y0 + 6;
    edit(s, place('purchasing_dock', 6, y));
    const e = getEntity(s, 6, y)!;
    edit(s, { type: 'setPurchase', x: 6, y, item: 'steel_rod' });
    edit(s, batch(e, 1, 20));
    stepMany(s, data, 110);
    expect(e.outBuf).toHaveLength(1);
    expect(s.stats.purchaseCost).toBe(9);
    stepMany(s, data, 100);
    expect(s.stats.purchaseCost).toBe(18);
  });

  it('records batch decisions and copies only the schedule into a new blueprint', () => {
    const s = factory();
    edit(s, batch(source(s), 2, 1));
    stepMany(s, data, 6);
    expect(s.replay?.events.at(-1)?.slice(0, 3)).toEqual([0, 'setBatch', '2/1']);
    const plan = copyBlueprint(s, data, [source(s)]);
    expect(plan.pieces[0].batch).toEqual({ size: 2, intervalSec: 1 });
    const before = serialize(s);
    expect(pasteBlueprint(s, data, plan, { x: 0, y: 9 }).ok).toBe(false);
    expect(serialize(s)).toBe(before);
    expect(pasteBlueprint(s, data, plan, { x: 1, y: 10 }).ok).toBe(true);
    expect(getEntity(s, 1, 10)?.batch).toEqual({ size: 2, intervalSec: 1, remaining: 2, nextTick: 16 });
  });
});
