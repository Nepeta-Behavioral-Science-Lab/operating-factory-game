import { expect, it } from 'vitest';
import {
  DEFAULT_DATA as data, applyAction, createGame, deserialize, entityFront, getEntity,
  machineFor, productionRates, serialize, step, stepMany, type Action, type GameState, type MapDef,
} from '../src/engine';
import { productionPlan } from '../src/engine/planner';

const floor = { width: 14, height: 6, blocked: [], deposits: [] };
const map: MapDef = {
  ...floor, id: 'capacity', name: 'Capacity', startCash: 1e6, floors: [floor, floor],
  deposits: [0, 1].flatMap(x => [0, 1].map(y => ({ x, y, item: 'steel_scrap' }))),
};
const factory = () => createGame(map, 1, { allowed: Object.keys(data.machines), openFloors: true, defectRate: 0 });
const minute = 60 * data.tickRate;

function act(s: GameState, action: Action) {
  const result = applyAction(s, data, action);
  if (!result.ok) throw new Error(result.error);
}

function place(s: GameState, machine: string, x: number, y = 0, level = 1) {
  act(s, { type: 'place', machine, x, y, dir: 0 });
  for (let i = 1; i < level; i++) act(s, { type: 'upgrade', x, y });
  return getEntity(s, x, y)!;
}

it.each(Object.values(data.recipes))('sustains the planned capacity for $id across all levels and tuning', recipe => {
  const machine = machineFor(data, recipe.id)!;
  const [[item, batch]] = Object.entries(recipe.outputs);
  const inputs = Object.entries(recipe.inputs);
  for (const tuned of [false, true]) {
    for (let level = 1; level <= data.maxLevel; level++) {
      const s = factory();
      if (tuned) s.researched.push('tuning_1');
      const e = place(s, machine.id, 0, s.floors[machine.floor! - 1].y0, level);
      act(s, { type: 'setRecipe', x: e.x, y: e.y, recipe: recipe.id });
      const dock = entityFront(data, e);
      place(s, 'sales_dock', dock.x, dock.y);
      const rates = productionRates(s, data, e.type, level, recipe);
      const cycles = 10;
      const ticks = Math.round(rates.seconds * data.tickRate) * cycles;
      // Keep a full batch ready and measure ten consecutive cycles, including every unload.
      for (let i = 0; i < ticks; i++) {
        for (const [part, n] of inputs) {
          const buffer = e.inBuf[part] ??= [];
          while (buffer.length < n) buffer.push({ item: part, birth: s.tick });
        }
        step(s, data);
      }
      const label = 'Level ' + level + ', tuned ' + tuned;
      expect(s.stats.made, label).toBe(cycles * batch);
      expect(e.times?.working, label).toBe(ticks);
      expect(e.outBuf, label).toHaveLength(batch - 1);
      expect(s.stats.sold[item] + e.outBuf.length, label).toBe(s.stats.made);
      const measured = s.stats.made * minute / ticks;
      expect(measured, label).toBeCloseTo(rates.gross, 8);
      expect(productionPlan(s, data, item, measured, level)?.rows[0], label)
        .toMatchObject({ item, machine: e.type, good: measured, machines: 1 });
    }
  }
});

it.each([[1, 120], [5, 240]])('sustains rated sales on the full scrap-to-bolt line at level %i', (level, rate) => {
  const s = factory();
  place(s, 'extractor', 0, 0, level);
  place(s, 'melter', 2, 0, level);
  place(s, 'rod_drawer', 4, 0, level);
  const header = place(s, 'bolt_header', 7, 0, level);
  place(s, 'sales_dock', 8);
  stepMany(s, data, minute);
  const before = s.stats.sold.bolt;
  stepMany(s, data, 5 * minute);
  expect(s.stats.sold.bolt - before).toBe(5 * rate);
  expect(header.times?.blocked ?? 0).toBe(0);
  expect(productionPlan(s, data, 'bolt', rate - 10, level)?.rows[0].machines).toBe(1);
  expect(productionPlan(s, data, 'bolt', rate + 1, level)?.rows[0].machines).toBe(2);
});

it('holds the last processing tick until an entire batch fits and charges working time exactly once', () => {
  const s = factory();
  const header = place(s, 'bolt_header', 0);
  header.inBuf.steel_rod = [{ item: 'steel_rod', birth: 0 }];
  header.outBuf = Array.from({ length: 3 }, () => ({ item: 'bolt', birth: 0 }));
  const cycle = data.recipes.head_bolts.ticks;
  stepMany(s, data, cycle + minute);
  expect(header).toMatchObject({ status: 'blocked', working: true, progress: cycle - 1 });
  expect(header.times).toMatchObject({ working: cycle - 1, blocked: minute + 1 });
  expect(s.stats.made).toBe(0);
  expect(s.stats.runningCost).toBeCloseTo((cycle - 1) * data.machines.bolt_header.runCostPerMin / minute);
  const back = deserialize(serialize(s));
  place(back, 'sales_dock', 1);
  stepMany(back, data, 3);
  expect(back.stats.sold.bolt).toBe(3);
  expect(back.stats.made).toBe(0);
  stepMany(back, data, 4);
  expect(back.stats.sold.bolt).toBe(7);
  expect(back.stats.made).toBe(4);
  expect(back.stats.runningCost).toBeCloseTo(cycle * data.machines.bolt_header.runCostPerMin / minute);
  expect(getEntity(back, 0, 0)?.times?.working).toBe(cycle);
});

it('leaves the input untouched when a single-unit machine has a full output buffer', () => {
  const s = factory();
  const roller = place(s, 'roller', 0);
  roller.inBuf.steel_billet = [{ item: 'steel_billet', birth: 0 }];
  roller.outBuf = Array.from({ length: 4 }, () => ({ item: 'steel_sheet', birth: 0 }));
  stepMany(s, data, minute);
  expect(roller.status).toBe('blocked');
  expect(roller.inBuf.steel_billet).toHaveLength(1);
  expect(s.stats.runningCost).toBe(0);
});
