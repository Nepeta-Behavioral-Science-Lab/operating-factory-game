import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DATA, applyAction, createGame, deserialize, floorAt, getEntity, serialize, stepMany,
  type Action, type GameData, type GameState, type MapDef,
} from '../src/engine';

const base = DEFAULT_DATA;
/** Floor 2 opens with the First customers milestone in these tests. */
const data: GameData = { ...base, floors: [{ id: 1, name: 'Floor 1' }, { id: 2, name: 'Floor 2', milestone: 'first_customers' }] };

const map: MapDef = {
  id: 'two', name: 'two', width: 12, height: 6, startCash: 1e5, blocked: [],
  deposits: [0, 1].flatMap((x) => [0, 1].map((y) => ({ x, y, item: 'steel_scrap' }))),
  floors: [{ width: 10, height: 5, deposits: [], blocked: [{ x: 9, y: 4, kind: 'pillar' }] }],
};

function run(s: GameState, d: GameData, acts: Action[]) {
  for (const a of acts) {
    const r = applyAction(s, d, a);
    if (!r.ok) throw new Error(`${a.type} ${'machine' in a ? a.machine : ''} failed: ${r.error}`);
  }
}

describe('floors', () => {
  it('bills an elevator for travel only, including after a blocked landing clears', () => {
    const s = createGame(map, 1, { openFloors: true });
    run(s, data, [{ type: 'place', machine: 'lift_up', x: 3, y: 1, dir: 0 }]);
    const lift = getEntity(s, 3, 1)!;
    lift.belt = { item: 'steel_scrap', progress: 0, birth: 0 };
    stepMany(s, data, data.liftTicks);
    expect(lift.belt?.progress).toBe(data.liftTicks);
    const travelCost = data.machines.lift_up.runCostPerMin * data.liftTicks / (60 * data.tickRate);
    expect(s.stats.runningCost).toBeCloseTo(travelCost, 8);
    stepMany(s, data, 60 * data.tickRate);
    expect(s.stats.runningCost).toBeCloseTo(travelCost, 8);
    expect(s.stats.holdingCost).toBeGreaterThan(0);
    run(s, data, [{ type: 'place', machine: 'sales_dock', x: 4, y: 8, dir: 0 }]);
    stepMany(s, data, 1);
    expect(lift.belt).toBeNull();
    expect(s.stats.sold.steel_scrap).toBe(1);
    expect(s.stats.runningCost).toBeCloseTo(travelCost, 8);
  });

  it('stacks floors in one grid with a void row between them', () => {
    const s = createGame(map);
    expect(s.floors).toEqual([{ id: 1, y0: 0, width: 12, height: 6 }, { id: 2, y0: 7, width: 10, height: 5 }]);
    expect(s.width).toBe(12);
    expect(s.height).toBe(12);
    expect(floorAt(s, 6)).toBeUndefined();
    expect(s.terrain[6 * 12 + 3]).toBe('void');
    // Floor 2 is narrower: its cells beyond x = 9 are void.
    expect(s.terrain[8 * 12 + 11]).toBe('void');
    expect(s.terrain[11 * 12 + 9]).toBe('pillar');
    expect(applyAction(s, data, { type: 'place', machine: 'conveyor', x: 3, y: 6, dir: 0 }).ok).toBe(false);
  });

  it('opens a floor only when its milestone is reached', () => {
    const s = createGame(map);
    expect(applyAction(s, data, { type: 'place', machine: 'conveyor', x: 3, y: 8, dir: 0 })).toEqual({ ok: false, error: 'This floor is not open yet.' });
    expect(applyAction(s, data, { type: 'place', machine: 'lift_up', x: 3, y: 2, dir: 0 })).toEqual({ ok: false, error: 'This floor is not open yet.' });
    s.milestones.push('first_customers');
    expect(applyAction(s, data, { type: 'place', machine: 'conveyor', x: 3, y: 8, dir: 0 }).ok).toBe(true);
    const open = createGame(map, 1, { openFloors: true });
    expect(applyAction(open, data, { type: 'place', machine: 'conveyor', x: 3, y: 8, dir: 0 }).ok).toBe(true);
  });

  it('keeps floor machines on their own floor', () => {
    const s = createGame(map, 1, { openFloors: true });
    expect(applyAction(s, data, { type: 'place', machine: 'melter', x: 3, y: 8, dir: 0 })).toEqual({ ok: false, error: 'This machine is built on floor 1.' });
    expect(applyAction(s, data, { type: 'place', machine: 'melter', x: 3, y: 2, dir: 0 }).ok).toBe(true);
    // Logistics and sales machines can stand on any floor.
    expect(applyAction(s, data, { type: 'place', machine: 'sales_dock', x: 3, y: 8, dir: 0 }).ok).toBe(true);
  });

  it('carries items up to the other floor with a freight elevator', () => {
    const s = createGame(map, 1, { openFloors: true });
    run(s, data, [
      { type: 'place', machine: 'extractor', x: 0, y: 0, dir: 0 },
      { type: 'place', machine: 'melter', x: 2, y: 0, dir: 0 },
      { type: 'place', machine: 'conveyor', x: 4, y: 0, dir: 0 },
      { type: 'place', machine: 'lift_up', x: 5, y: 0, dir: 0 },
      // The landing is at (5, 7) on floor 2; billets come out to its right.
      { type: 'place', machine: 'conveyor', x: 6, y: 7, dir: 0 },
      { type: 'place', machine: 'sales_dock', x: 7, y: 7, dir: 0 },
    ]);
    const lift = getEntity(s, 5, 0)!;
    expect(lift.lift).toBe(7);
    expect(getEntity(s, 5, 7)).toBe(lift);
    // The landing cell is taken, so nothing else can be built there.
    expect(applyAction(s, data, { type: 'place', machine: 'conveyor', x: 5, y: 7, dir: 0 }).ok).toBe(false);
    stepMany(s, data, 60 * 10);
    expect(s.stats.sold.steel_billet ?? 0).toBeGreaterThan(15);
    // Selling the elevator frees both cells.
    run(s, data, [{ type: 'remove', x: 5, y: 7 }]);
    expect(getEntity(s, 5, 0)).toBeUndefined();
    expect(s.occ[7 * s.width + 5]).toBe(-1);
  });

  it.each(['lift_up', 'lift_down'])('%s rejects cargo at the landing but accepts it at the origin', machine => {
    const s = createGame(map, 1, { openFloors: true });
    const [origin, landing] = machine === 'lift_up' ? [1, 8] : [8, 1];
    run(s, data, [
      { type: 'place', machine, x: 3, y: origin, dir: 0 },
      { type: 'place', machine: 'conveyor', x: 2, y: landing, dir: 0 },
      { type: 'place', machine: 'conveyor', x: 2, y: origin, dir: 0 },
      { type: 'place', machine: 'sales_dock', x: 4, y: landing, dir: 0 },
    ]);
    const wrongFloor = getEntity(s, 2, landing)!;
    wrongFloor.belt = { item: 'copper_ore', progress: 0, birth: 0 };
    stepMany(s, data, data.beltTicks + data.liftTicks);
    expect(s.stats.exits).toBe(0);
    expect(s.stats.runningCost).toBe(0);
    getEntity(s, 2, origin)!.belt = { item: 'steel_scrap', progress: 0, birth: s.tick };
    stepMany(s, data, data.beltTicks + data.liftTicks);
    expect(s.stats.sold).toEqual({ steel_scrap: 1 });
    expect(wrongFloor.belt?.item).toBe('copper_ore');
  });

  it('needs a free landing and a floor to reach', () => {
    const s = createGame(map, 1, { openFloors: true });
    run(s, data, [{ type: 'place', machine: 'conveyor', x: 4, y: 8, dir: 0 }]);
    expect(applyAction(s, data, { type: 'place', machine: 'lift_up', x: 4, y: 1, dir: 0 }).ok).toBe(false);
    // Floor 2 is the top floor and floor 1 the ground floor.
    expect(applyAction(s, data, { type: 'place', machine: 'lift_up', x: 2, y: 8, dir: 0 })).toEqual({ ok: false, error: 'There is no floor to reach.' });
    expect(applyAction(s, data, { type: 'place', machine: 'lift_down', x: 2, y: 2, dir: 0 })).toEqual({ ok: false, error: 'There is no floor to reach.' });
    // Floor 1 is wider than floor 2, so a landing beyond x = 9 is outside floor 2.
    expect(applyAction(s, data, { type: 'place', machine: 'lift_up', x: 11, y: 1, dir: 0 }).ok).toBe(false);
    expect(applyAction(s, data, { type: 'place', machine: 'lift_down', x: 2, y: 8, dir: 1 }).ok).toBe(true);
    expect(getEntity(s, 2, 1)?.type).toBe('lift_down');
  });

  it('survives a save and load, and old saves get one floor', () => {
    const s = createGame(map, 1, { openFloors: true });
    run(s, data, [{ type: 'place', machine: 'lift_up', x: 5, y: 0, dir: 0 }]);
    const t = deserialize(serialize(s));
    expect(t.floors).toEqual(s.floors);
    expect(getEntity(t, 5, 7)?.type).toBe('lift_up');
    const old = JSON.parse(serialize(createGame({ ...map, floors: undefined })));
    delete old.floors;
    expect(deserialize(JSON.stringify(old)).floors).toEqual([{ id: 1, y0: 0, width: 12, height: 6 }]);
  });
});
