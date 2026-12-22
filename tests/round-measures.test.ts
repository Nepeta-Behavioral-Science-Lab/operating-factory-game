import { expect, it } from 'vitest';
import {
  applyAction, createGame, DEFAULT_DATA as data, deserialize, getEntity, serialize, STARTER_MAP, stepMany, type Action, type GameState,
} from '../src/engine';
import { inventoryMeans, materialBalance, stationTime } from '../src/engine/round-measures';
import { PLAN } from '../e2e/plan';
import { runPlan } from '../e2e/engine-runner';

const act = (s: GameState, a: Action) => expect(applyAction(s, data, a).ok).toBe(true);

it('reconciles opening, inflows, merges, splits, scrap, research, sales and returns over the full plan', () => {
  const { state } = runPlan(PLAN);
  const b = materialBalance(state)!;
  expect(b.released).toBeGreaterThan(0);
  expect(b.bought).toBeGreaterThan(0);
  expect(b.joined).toBeGreaterThan(0); // merging recipes such as melt and weld
  expect(b.split).toBeGreaterThan(0); // splitting recipes such as bolts and planks
  expect(b.sold).toBe(Object.values(state.stats.sold).reduce((a, n) => a + n, 0));
  expect(b.difference).toBe(0);
}, 60_000);

it('reconciles a plain line at every second, including running batches and removal of a busy station', () => {
  const s = createGame(STARTER_MAP, 1, { openMap: true });
  s.cash = 1e5;
  const y = 2;
  for (const [machine, x] of [['extractor', 1], ['melter', 3], ['conveyor', 5], ['sales_dock', 6]] as const) {
    applyAction(s, data, { type: 'place', machine, x, y, dir: 0 });
  }
  for (let i = 0; i < 60; i++) {
    stepMany(s, data, 10);
    expect(materialBalance(s)!.difference).toBe(0);
  }
  expect(materialBalance(s)!.joined).toBeGreaterThan(0);
  const melter = Object.values(s.entities).find(e => e.type === 'melter')!;
  act(s, { type: 'remove', x: melter.x, y: melter.y });
  stepMany(s, data, 50);
  expect(materialBalance(s)).toMatchObject({ difference: 0 });
});

it('counts supplier parts in transit and finished stock in storage (advanced)', () => {
  const s = createGame(STARTER_MAP, 1, { openFloors: true, openMap: true, advanced: true });
  s.cash = 1e5;
  const at = { x: 6, y: s.floors[1].y0 + 6 };
  act(s, { type: 'place', machine: 'purchasing_dock', ...at, dir: 0 });
  act(s, { type: 'setPurchase', ...at, item: 'steel_rod' });
  const dock = getEntity(s, at.x, at.y)!;
  act(s, { type: 'setSupply', id: dock.id, ...at, cards: 2, express: false });
  act(s, { type: 'place', machine: 'conveyor', x: at.x + 2, y: at.y, dir: 0 });
  act(s, { type: 'place', machine: 'conveyor', x: at.x + 2, y: at.y + 1, dir: 0 });
  act(s, { type: 'place', machine: 'sales_dock', x: at.x + 3, y: at.y, dir: 0 });
  act(s, { type: 'setFulfillment', policy: 'stock' });
  stepMany(s, data, 40);
  expect(materialBalance(s)!.inTransit).toBeGreaterThan(0);
  expect(materialBalance(s)!.difference).toBe(0);
  stepMany(s, data, 600);
  const b = materialBalance(s)!;
  expect(b.bought).toBeGreaterThan(0);
  expect(s.market!.stock.length).toBeGreaterThan(0);
  expect(b.closing).toBe(b.onSite + b.inTransit);
  expect(b.difference).toBe(0);
  act(s, { type: 'remove', ...at });
  expect(materialBalance(s)!.difference).toBe(0);
});

it('does not fabricate a balance for an older save without counts', () => {
  const s = createGame(STARTER_MAP, 1);
  delete s.stats.ledger;
  const loaded = deserialize(serialize(s));
  expect(materialBalance(loaded)).toBeNull();
});

it('separates rolling, participation and round means for a late entrant on the shared clock', () => {
  const s = createGame(STARTER_MAP, 1, { openMap: true });
  s.tick = 540 * data.tickRate; // entered in minute nine of a ten-minute round
  const entry = s.tick;
  for (const [machine, x] of [['extractor', 1], ['conveyor', 3], ['sales_dock', 4]] as const) {
    applyAction(s, data, { type: 'place', machine, x, y: 2, dir: 0 });
  }
  stepMany(s, data, 60 * data.tickRate);
  const m = inventoryMeans(s, entry);
  expect(m.round).toBeCloseTo(s.stats.wipIntegral / s.tick, 12);
  expect(m.participation).toBeCloseTo(s.stats.wipIntegral / (60 * data.tickRate), 12);
  expect(m.participation! / m.round!).toBeCloseTo(10, 9);
  expect(m.rolling60).not.toBeNull();
  expect(inventoryMeans(s).participation).toBeNull();
  expect(inventoryMeans(createGame(STARTER_MAP, 1)).round).toBeNull();
});

it('reports measured station time by state without inferring lost units', () => {
  const s = createGame(STARTER_MAP, 1, { openMap: true });
  applyAction(s, data, { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 });
  stepMany(s, data, 100);
  const t = stationTime(s, data);
  expect(t.stations).toBe(1);
  const total = Object.values(t.seconds).reduce((a, b) => a + b, 0);
  expect(total).toBeGreaterThan(0);
  expect(t.seconds.blocked).toBeGreaterThan(0); // no outlet
  expect(Object.keys(t)).not.toContain('lostUnits');
});
