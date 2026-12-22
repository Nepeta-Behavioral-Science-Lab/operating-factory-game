import { expect, it } from 'vitest';
import { RoomCore, rankBoardRows, resultsCsv, studentRows, type RoomMeta } from '../server/room-core';
import { lifetimeHead } from '../server/measures-csv';
import { roundResult, scoreSeries, type RoundResult } from '../server/series';
import {
  applyAction, countWip, createGame, DEFAULT_DATA as data, deserialize, getEntity, serialize, step, stepMany,
  STARTER_MAP, WIP_STAGES, type Action, type GameState, type Unit,
} from '../src/engine';
import { marketPeriod } from '../src/engine/market';
import { holdingByStage, lifetimeStationTime, salesMix, stationTime } from '../src/engine/round-measures';
import type { BoardRow } from '../src/shared/protocol';

const act = (s: GameState, a: Action) => expect(applyAction(s, data, a).ok).toBe(true);
const total = (seconds: Record<string, number>) => Object.values(seconds).reduce((a, b) => a + b, 0);

function line(legacy = false) {
  const s = createGame(STARTER_MAP, 1, { openMap: true });
  s.cash = 1e5;
  if (legacy) {
    delete s.stats.wipStages;
    delete s.stats.salesMix;
    delete s.stats.retired;
  }
  for (const [machine, x] of [['extractor', 1], ['melter', 3], ['conveyor', 5], ['sales_dock', 6]] as const) {
    act(s, { type: 'place', machine, x, y: 2, dir: 0 });
  }
  return s;
}

it('leaves cash, holding cost and inventory unchanged while adding the new counters', () => {
  const tracked = line(), legacy = line(true);
  for (let i = 0; i < 120; i++) {
    stepMany(tracked, data, 10);
    stepMany(legacy, data, 10);
    expect(holdingByStage(tracked, data)!.unitDifference).toBe(0);
  }
  for (const key of ['holdingCost', 'wipIntegral', 'revenue', 'runningCost', 'exits'] as const) {
    expect(tracked.stats[key]).toBe(legacy.stats[key]);
  }
  expect(tracked.cash).toBe(legacy.cash);
  expect(holdingByStage(legacy, data)).toBeNull();
  expect(salesMix(legacy)).toBeNull();
  expect(lifetimeStationTime(legacy, data)).toBeNull();
});

it('splits each tick of held inventory by stage and reconciles with the recorded holding cost', () => {
  const s = line();
  stepMany(s, data, 600);
  const before = { ...s.stats.wipStages! };
  step(s, data);
  const added = WIP_STAGES.reduce((n, k) => n + s.stats.wipStages![k] - before[k], 0);
  expect(added).toBe(countWip(s));
  stepMany(s, data, 600);
  const h = holdingByStage(s, data)!;
  expect(h.unitTicks.inputs).toBeGreaterThan(0);
  expect(h.unitTicks.active).toBeGreaterThan(0);
  expect(h.unitTicks.transport).toBeGreaterThan(0);
  expect(h.unitTicks.stock).toBe(0);
  expect(WIP_STAGES.reduce((n, k) => n + h.unitTicks[k], 0)).toBe(s.stats.wipIntegral);
  expect(h.total).toBeCloseTo(s.stats.holdingCost, 3);
  expect(h.recorded).toBeCloseTo(s.stats.holdingCost, 3);
  // Restored saves keep counting from the same totals.
  const restored = deserialize(serialize(s));
  stepMany(restored, data, 100);
  expect(holdingByStage(restored, data)!.unitDifference).toBe(0);
});

it('counts full-price, reduced-price and contract sales separately and puts finished stock in its own stage', () => {
  const s = createGame(STARTER_MAP, 10, { advanced: true, openMap: true });
  for (const [machine, x] of [['conveyor', 6], ['sales_dock', 7]] as const) act(s, { type: 'place', machine, x, y: 2, dir: 0 });
  const dock = (details: Partial<Unit> = {}) => {
    getEntity(s, 6, 2)!.belt = { item: 'steel_sheet', birth: s.tick, progress: data.beltTicks, ...details };
    step(s, data);
  };
  act(s, { type: 'setFulfillment', policy: 'orders' });
  const first = marketPeriod(s.tick, data);
  s.tick = first.dueTick - first.quantity;
  for (let i = 0; i < first.quantity; i++) dock({ item: first.item });
  dock(); // the order is complete: an ordinary spot sale at full price
  expect(salesMix(s)).toEqual({ full: 1, discounted: 0, contract: first.quantity });
  act(s, { type: 'setFulfillment', policy: 'spot' });
  s.rules.demand = { steel_sheet: 0 };
  dock();
  dock();
  expect(salesMix(s)).toEqual({ full: 1, discounted: 2, contract: first.quantity });
  const mix = salesMix(s)!;
  expect(mix.full + mix.discounted + mix.contract).toBe(s.stats.exits);
  act(s, { type: 'setFulfillment', policy: 'stock' });
  dock();
  dock();
  expect(holdingByStage(s, data)!.unitTicks.stock).toBeGreaterThan(0);
  expect(holdingByStage(s, data)!.unitDifference).toBe(0);
});

it('keeps the measured time of removed and replaced stations, and returns it on undo', () => {
  const s = createGame(STARTER_MAP, 1, { openMap: true });
  s.cash = 1e5;
  const at = { x: 1, y: 2 };
  act(s, { type: 'place', machine: 'extractor', ...at, dir: 0 });
  stepMany(s, data, 100);
  act(s, { type: 'remove', ...at });
  expect(stationTime(s, data).stations).toBe(0);
  expect(lifetimeStationTime(s, data)).toMatchObject({ stations: 0, removed: 1 });
  expect(total(lifetimeStationTime(s, data)!.seconds)).toBe(10);
  act(s, { type: 'undoSell' });
  expect(s.stats.retired!.stations).toBe(0);
  expect(total(s.stats.retired!.times as Record<string, number>)).toBe(0);
  expect(total(stationTime(s, data).seconds)).toBe(10);
  expect(total(lifetimeStationTime(s, data)!.seconds)).toBe(10);
  // Replace the station: the new one starts its own count.
  act(s, { type: 'remove', ...at });
  act(s, { type: 'place', machine: 'extractor', ...at, dir: 0 });
  stepMany(s, data, 50);
  const life = lifetimeStationTime(s, data)!;
  expect(total(stationTime(s, data).seconds)).toBe(5);
  expect(life).toMatchObject({ stations: 1, removed: 1 });
  expect(total(life.seconds)).toBe(15);
  expect(life.utilization).toBeCloseTo(life.seconds.working / 15, 12);
  // Older saves never gain a guessed lifetime record.
  delete s.stats.retired;
  const loaded = deserialize(serialize(s));
  act(loaded, { type: 'remove', ...at });
  expect(lifetimeStationTime(loaded, data)).toBeNull();
  expect(loaded.stats.retired).toBeUndefined();
});

const start = 1_000_000;
const room = (overrides: Partial<RoomMeta> = {}) => new RoomCore({
  code: 'ABC234', title: 'Room', hostKey: 'key', mapId: 'starter-workshop', durationSec: 600,
  status: 'lobby', createdAt: start, startedAt: 0, endedAt: 0, seed: 7, ...overrides,
});

it('reports revenue to the cent with an integer audit column, after every earlier CSV column', () => {
  const core = room({ teamSize: 1 });
  const joined = ['Ann', 'Ben'].map(n => { const j = core.join(n, start); if (!j.ok) throw new Error(j.error); return j.player.id; });
  core.start(start);
  for (const [machine, x] of [['extractor', 1], ['conveyor', 3], ['sales_dock', 4]] as const) {
    expect(core.act(joined[0], { type: 'place', machine, x, y: 2, dir: 0 }, 0, start).ok).toBe(true);
  }
  core.end(start + 120_000);
  core.states.get(joined[1])!.stats.revenue = 212.1;
  const legacy = core.states.get(joined[1])!;
  delete legacy.stats.wipStages;
  delete legacy.stats.salesMix;
  delete legacy.stats.retired;
  const rows = core.leaderboard();
  const ben = rows.find(r => r.name === 'Ben')!, ann = rows.find(r => r.name === 'Ann')!;
  expect(ben.revenue).toBe(212.1);
  expect(ann.debrief!.measures).toMatchObject({ sales: { contract: 0 }, lifetime: { removed: 0 }, holding: { unitDifference: 0 } });
  expect(ben.debrief!.measures!.sales).toBeUndefined();
  expect(ben.debrief!.measures!.holding).toBeUndefined();
  const [, head, ...records] = resultsCsv(core, rows).trim().split('\n').map(l => l.split(','));
  expect(head.slice(0, 5)).toEqual(['rank', 'name', 'net_worth', 'revenue', 'profit']);
  expect(head.slice(-lifetimeHead.length)).toEqual(lifetimeHead);
  const cells = (name: string) => {
    const r = records.find(c => c[1] === name)!;
    expect(r).toHaveLength(head.length);
    return (k: string) => r[head.indexOf(k)];
  };
  const b = cells('Ben'), a = cells('Ann');
  expect(b('revenue')).toBe('212.1');
  expect(b('revenue_cents')).toBe('21210');
  expect(b('sales_full_price')).toBe('');
  expect(b('holding_cost_inputs')).toBe('');
  expect(Number(a('sales_full_price')) + Number(a('sales_discounted')) + Number(a('sales_contract'))).toBe(Number(a('good_sold')));
  const staged = ['inputs', 'active', 'outputs', 'transport', 'stock'].reduce((n, k) => n + Number(a('holding_cost_' + k)), 0);
  expect(staged).toBeCloseTo(Number(a('holding')), 1);
  expect(Number(a('revenue_cents'))).toBe(Math.round(ann.revenue * 100));
});

const boardRow = (name: string, revenue: number, netWorth = 100): BoardRow => ({
  id: name, name, rank: 0, netWorth, revenue, profit: netWorth, throughputPerMin: 0, wip: 0, leadSec: 0, machines: 0,
  defectsReturned: 0, defectsCaught: 0,
});

it.each(['worth', 'profit'] as const)('lists %s ties by whole-dollar revenue and leaves ranks to the score', mode => {
  const names = (rows: BoardRow[]) => rankBoardRows(rows, undefined, mode).map(r => [r.name, r.rank]);
  // Cents alone never reorder a tie that rounds to the same dollar.
  expect(names([boardRow('Zed', 120.4), boardRow('Amy', 120.3)])).toEqual([['Amy', 1], ['Zed', 1]]);
  expect(names([boardRow('Amy', 120.4), boardRow('Zed', 120.6)])).toEqual([['Zed', 1], ['Amy', 1]]);
  // Revenue cannot change a rank decided by the score.
  expect(names([boardRow('Amy', 9_999.99, 100), boardRow('Zed', 0, 100.01)])).toEqual([['Zed', 1], ['Amy', 2]]);
});

function seriesRow(id: string, rank: number, deliveries: number, inventoryTicks: number, profit: number): BoardRow {
  return { ...boardRow(id, 0), rank, profit, roundFlow: { deliveries }, costs: { elapsedTicks: 6000, inventoryTicks } as BoardRow['costs'] };
}

it('stores bounded cross-round operating results and keeps older rounds and absent factories unmeasured', () => {
  const legacy: RoundResult = { seed: 1, places: { A: [1, 100], B: [2, 50] } };
  const second = roundResult([seriesRow('A', 2, 30, 24_600, -12.346), seriesRow('B', 1, 42, 19_260, 120.5)], 2);
  expect(second.places.A).toEqual([2, 50, 30, 4.1, -12.35]);
  const rows = [seriesRow('B', 1, 50, 18_000, 300), seriesRow('A', 2, 31, 30_000, 10), seriesRow('C', 3, 0, 0, 0)];
  rows[2].costs = undefined;
  rows[2].roundFlow = undefined;
  scoreSeries(rows, 3, [legacy, second]);
  const b = rows.find(r => r.id === 'B')!.series!;
  expect(b.rounds[0]).toEqual({ seed: 1, rank: 2, points: 50 });
  expect(b.rounds[1]).toEqual({ seed: 2, rank: 1, points: 100, output: 42, inventory: 3.21, profit: 120.5 });
  expect(b.rounds[2]).toMatchObject({ output: 50, inventory: 3, profit: 300 });
  const c = rows.find(r => r.id === 'C')!.series!;
  expect(c.rounds[1]).toEqual({ seed: 2, rank: 0, points: 0 });
  expect(c.rounds[2]).toMatchObject({ output: null, inventory: null, profit: 0 });
  // Points come from placings only.
  expect(b.points).toBe(250);
  // Held or live student rows keep only official placings.
  const held = studentRows(rows, false).find(r => r.id === 'B')!.series!;
  expect(held.rounds.every(r => Object.keys(r).sort().join() === 'points,rank,seed')).toBe(true);
  expect(studentRows(rows, true).find(r => r.id === 'B')!.series!.rounds[1].output).toBe(42);
  expect(rows.find(r => r.id === 'B')!.series!.rounds[1].output).toBe(42); // host rows are not mutated
  // About 25 extra bytes per factory: a 500-factory round stays small in storage.
  const big = Array.from({ length: 500 }, (_, i) => seriesRow('C1234567:abcdefghij' + i, i + 1, 1234, 987_654, -123_456.78));
  expect(JSON.stringify(roundResult(big, 0xffffffff)).length).toBeLessThan(500 * 70);
});
