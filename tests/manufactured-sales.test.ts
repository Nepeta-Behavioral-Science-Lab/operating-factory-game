import { expect, it } from 'vitest';
import {
  DEFAULT_DATA as data, STARTER_MAP, applyAction, createGame, deserialize, getEntity, serialize,
  step, stepMany, type Action, type GameState, type Unit,
} from '../src/engine';

const act = (s: GameState, a: Action) => expect(applyAction(s, data, a)).toEqual({ ok: true });
function line(s: GameState, machines: [string, number][], y = 2) {
  for (const [machine, x] of machines) act(s, { type: 'place', machine, x, y, dir: 0 });
}

it('counts from the oldest input through inspection and storage to the good sale', () => {
  const s = createGame(STARTER_MAP, 1, { advanced: true, openMap: true, allowed: Object.keys(data.machines) });
  line(s, [['melter', 3], ['inspector', 5], ['sales_dock', 6]]);
  act(s, { type: 'setFulfillment', policy: 'stock' });
  s.tick = 10;
  getEntity(s, 3, 2)!.inBuf.steel_scrap = [{ item: 'steel_scrap', birth: 3 }, { item: 'steel_scrap', birth: 9 }];
  stepMany(s, data, 60);
  expect(s.market!.stock).toHaveLength(1);
  expect(s.stats.manufacturedLeadTicks?.steel_billet ?? 0).toBe(0);
  const restored = deserialize(serialize(s));
  act(restored, { type: 'setFulfillment', policy: 'spot' });
  step(restored, data);
  expect(restored.stats).toMatchObject({
    sold: { steel_billet: 1 }, manufacturedSold: { steel_billet: 1 },
    manufacturedLeadTicks: { steel_billet: 67 }, leadSum: 67,
  });
});

it('keeps per-product good lead times and returns separate through reload and beyond the rolling window', () => {
  const s = createGame(STARTER_MAP, 1, { openMap: true });
  line(s, [['conveyor', 6], ['sales_dock', 7]]);
  function dock(unit: Unit) {
    getEntity(s, 6, 2)!.belt = { ...unit, progress: data.beltTicks };
    step(s, data);
  }
  s.tick = 100;
  dock({ item: 'steel_sheet', birth: 98, manufactured: true });
  dock({ item: 'steel_rod', birth: 94, manufactured: true });
  dock({ item: 'steel_sheet', birth: 99, manufactured: true });
  dock({ item: 'steel_sheet', birth: 0, manufactured: true, defect: true });
  dock({ item: 'steel_sheet', birth: 0, manufactured: true, defect: true });
  dock({ item: 'steel_rod', birth: 0, manufactured: true, defect: true });
  dock({ item: 'steel_rod', birth: 0, defect: true });
  dock({ item: 'steel_sheet', birth: 0 });
  stepMany(s, data, 61 * data.tickRate);
  const stats = deserialize(serialize(s)).stats;
  expect(stats.recentSales).toHaveLength(0);
  expect(stats.sold).toEqual({ steel_sheet: 3, steel_rod: 1 });
  expect(stats.manufacturedSold).toEqual({ steel_sheet: 2, steel_rod: 1 });
  expect(stats.manufacturedLeadTicks).toEqual({ steel_sheet: 5, steel_rod: 7 });
  expect(stats.leadSum).toBe(119);
  expect(stats.defectsShipped).toBe(4);
  expect(stats.manufacturedReturns).toBe(3);
  expect(stats.manufacturedReturnsByItem).toEqual({ steel_sheet: 2, steel_rod: 1 });
});

it.each([false, true])('does not credit purchased goods as manufactured (inspection %s)', inspect => {
  const s = createGame(STARTER_MAP, 1, { openMap: true, openFloors: true, allowed: Object.keys(data.machines) });
  s.cash = 1e5;
  const y = s.floors[1].y0 + 6;
  line(s, [['purchasing_dock', 6]], y);
  if (inspect) line(s, [['inspector', 8]], y);
  line(s, [['sales_dock', inspect ? 9 : 8]], y);
  act(s, { type: 'setPurchase', item: 'steel_sheet', x: 6, y });
  const spent = s.stats.capitalSpent;
  s.rules.capitalBudget = spent;
  stepMany(s, data, 60 * data.tickRate);
  expect(s.stats.purchaseCost).toBeGreaterThan(0);
  expect(s.stats.capitalSpent).toBe(spent);
  expect(s.stats.sold.steel_sheet).toBeGreaterThan(0);
  expect(s.stats.manufacturedSold?.steel_sheet ?? 0).toBe(0);
  expect(s.stats.manufacturedLeadTicks?.steel_sheet ?? 0).toBe(0);
});

it('counts returns on stock release and keeps rejected inspections out of customer quality', () => {
  const s = createGame(STARTER_MAP, 1, { advanced: true, openMap: true, allowed: Object.keys(data.machines) });
  line(s, [['conveyor', 6], ['sales_dock', 7]]);
  line(s, [['inspector', 5], ['sales_dock', 6]], 9);
  act(s, { type: 'setFulfillment', policy: 'stock' });
  const defect = { item: 'steel_sheet', birth: 0, manufactured: true, defect: true } as const;
  getEntity(s, 6, 2)!.belt = { ...defect, progress: data.beltTicks };
  getEntity(s, 5, 9)!.inBuf.any = [{ ...defect }];
  stepMany(s, data, 30);
  expect(s.stats.defectsCaught).toBe(1);
  expect(s.stats.manufacturedReturnsByItem?.steel_sheet ?? 0).toBe(0);
  const restored = deserialize(serialize(s));
  act(restored, { type: 'setFulfillment', policy: 'orders' });
  stepMany(restored, data, 10);
  expect(restored.stats.manufacturedReturnsByItem).toEqual({ steel_sheet: 1 });
  expect(restored.stats.manufacturedLeadTicks?.steel_sheet ?? 0).toBe(0);
  expect(restored.stats.manufacturedSold?.steel_sheet ?? 0).toBe(0);
});
