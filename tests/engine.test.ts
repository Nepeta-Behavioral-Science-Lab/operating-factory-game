import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DATA, DX, DY, STARTER_MAP, applyAction, checksum, createGame, dimsOf, entityFront, getEntity, kpis, stepMany, validateMap,
  type Action, type GameData, type GameState, type MapDef,
} from '../src/engine';

const data = DEFAULT_DATA;

function run(state: GameState, d: GameData, actions: Action[]) {
  for (const a of actions) {
    const r = applyAction(state, d, a);
    if (!r.ok) throw new Error(`${a.type} failed: ${r.error}`);
  }
}

/** Sheet line along row 2: 2x2 extractor, melter, roller, sales dock, joined by conveyors. */
function sheetLine(): Action[] {
  const y = 2;
  return [
    { type: 'place', machine: 'extractor', x: 1, y, dir: 0 },
    { type: 'place', machine: 'conveyor', x: 3, y, dir: 0 },
    { type: 'place', machine: 'conveyor', x: 4, y, dir: 0 },
    { type: 'place', machine: 'melter', x: 5, y, dir: 0 },
    { type: 'place', machine: 'conveyor', x: 7, y, dir: 0 },
    { type: 'place', machine: 'conveyor', x: 8, y, dir: 0 },
    { type: 'place', machine: 'roller', x: 9, y, dir: 0 },
    { type: 'place', machine: 'conveyor', x: 11, y, dir: 0 },
    { type: 'place', machine: 'conveyor', x: 12, y, dir: 0 },
    { type: 'place', machine: 'sales_dock', x: 13, y, dir: 0 },
  ];
}

describe('starter map', () => {
  it('is valid', () => {
    expect(validateMap(STARTER_MAP, Object.keys(data.items))).toEqual([]);
  });
});

describe('actions', () => {
  it('rejects invalid placements', () => {
    const s = createGame(STARTER_MAP);
    expect(applyAction(s, data, { type: 'place', machine: 'extractor', x: 10, y: 10, dir: 0 })).toEqual({ ok: false, error: 'Extractors must be placed on a deposit.' });
    expect(applyAction(s, data, { type: 'place', machine: 'welder', x: 10, y: 10, dir: 0 }).ok).toBe(false);
    expect(applyAction(s, data, { type: 'place', machine: 'conveyor', x: 15, y: 0, dir: 0 }).ok).toBe(false);
    // A 2x2 melter cannot overlap the wall at (15, 1), a pillar, or the void outside the floor.
    expect(applyAction(s, data, { type: 'place', machine: 'melter', x: 14, y: 1, dir: 0 }).ok).toBe(false);
    expect(applyAction(s, data, { type: 'place', machine: 'melter', x: 8, y: 6, dir: 0 }).ok).toBe(false);
    expect(applyAction(s, data, { type: 'place', machine: 'conveyor', x: 27, y: 2, dir: 0 }).ok).toBe(false);
    expect(s.terrain[2 * s.width + 27]).toBe('void');
    expect(s.terrain[7 * s.width + 9]).toBe('pillar');
    expect(applyAction(s, data, { type: 'place', machine: 'conveyor', x: 99, y: 0, dir: 0 }).ok).toBe(false);
    s.cash = 10;
    expect(applyAction(s, data, { type: 'place', machine: 'melter', x: 10, y: 10, dir: 0 })).toEqual({ ok: false, error: 'Not enough money.' });
  });

  it('charges, refunds and upgrades correctly', () => {
    const s = createGame(STARTER_MAP);
    run(s, data, [{ type: 'place', machine: 'melter', x: 10, y: 10, dir: 0 }]);
    expect(s.cash).toBe(700);
    run(s, data, [{ type: 'upgrade', x: 10, y: 10 }]);
    expect(s.cash).toBe(600);
    run(s, data, [{ type: 'remove', x: 10, y: 10 }]);
    expect(s.cash).toBe(700); // half of 200 spent
  });

  it('requires research prerequisites and points', () => {
    const s = createGame(STARTER_MAP);
    expect(applyAction(s, data, { type: 'research', node: 'welding' }).ok).toBe(false);
    s.rp = 100;
    run(s, data, [{ type: 'research', node: 'rods_bolts' }, { type: 'research', node: 'welding' }]);
    expect(s.rp).toBe(20);
    expect(applyAction(s, data, { type: 'place', machine: 'welder', x: 10, y: 10, dir: 0 }).ok).toBe(true);
  });
});

describe('simulation', () => {
  it('includes every good sale in the minute even at more than 100 sales/min', () => {
    const s = createGame(STARTER_MAP);
    s.tick = 600;
    for (let tick = 0; tick < 600; tick += 5) {
      s.stats.recentSales.push({ tick, item: 'steel_scrap', leadTicks: tick < 100 ? 35 : 5 });
    }
    s.stats.recentLead = Array(100).fill(5);
    expect(kpis(s, data)).toMatchObject({ throughputPerMin: 120, avgLeadSec: 1 });
  });

  it('uses the same 60 seconds for average WIP, good sales and lead time after a line drains', () => {
    const s = createGame(STARTER_MAP);
    run(s, data, sheetLine());
    stepMany(s, data, 1800);
    expect(kpis(s, data).avgLeadSec).toBeGreaterThan(0);
    run(s, data, [{ type: 'setPower', x: 1, y: 2, on: false }]);
    stepMany(s, data, 1800);
    expect(kpis(s, data)).toMatchObject({ throughputPerMin: 0, avgLeadSec: 0 });
    // An unmatched leftover piece of scrap may still be held.
    expect(kpis(s, data).wipAvg).toBe(kpis(s, data).wip);
  });

  it.each([0, 1, 2, 3] as const)('gives an adjacent roller the full 3 seconds in direction %i', dir => {
    const map: MapDef = {
      id: 'direct', name: 'Direct', width: 12, height: 12, startCash: 5000, blocked: [],
      deposits: [5, 6].flatMap(x => [5, 6].map(y => ({ x, y, item: 'steel_billet' }))),
    };
    const s = createGame(map);
    const at = (n: number) => ({ x: 5 + n * DX[dir], y: 5 + n * DY[dir] });
    run(s, data, [
      { type: 'place', machine: 'extractor', ...at(0), dir },
      { type: 'setRate', ...at(0), perMin: 10 },
      { type: 'place', machine: 'roller', ...at(2), dir },
      { type: 'place', machine: 'sales_dock', ...at(4), dir },
    ]);
    stepMany(s, data, 1800);
    expect(s.stats.exits).toBe(29);
    expect(new Set(s.stats.recentLead)).toEqual(new Set([30]));
  });

  it.each([0, 1, 2, 3] as const)('moves a full belt one tile per cycle in direction %i', dir => {
    const map: MapDef = {
      id: 'mirror', name: 'Mirror', width: 24, height: 24, startCash: 5000, blocked: [],
      deposits: [11, 12].flatMap(x => [11, 12].map(y => ({ x, y, item: 'steel_scrap' }))),
    };
    const s = createGame(map);
    run(s, data, [{ type: 'place', machine: 'extractor', x: 11, y: 11, dir }]);
    const front = entityFront(data, getEntity(s, 11, 11)!);
    const cell = (n: number) => ({ x: front.x + n * DX[dir], y: front.y + n * DY[dir] });
    for (let n = 0; n < 8; n++) run(s, data, [{ type: 'place', machine: 'conveyor', ...cell(n), dir }]);
    const end = cell(8);
    run(s, data, [{ type: 'place', machine: 'sales_dock', x: end.x - Number(dir === 2), y: end.y - Number(dir === 3), dir }]);
    stepMany(s, data, 60 * data.tickRate);
    expect(s.stats.exits).toBe(112);
    expect(new Set(s.stats.recentLead)).toEqual(new Set([8 * data.beltTicks]));
  });

  it('is deterministic', () => {
    const a = createGame(STARTER_MAP, 42);
    const b = createGame(STARTER_MAP, 42);
    run(a, data, sheetLine());
    run(b, data, sheetLine());
    stepMany(a, data, 3000);
    stepMany(b, data, 3000);
    expect(checksum(a)).toBe(checksum(b));
  });

  it('matches the hand calculation for the first line (roller is the bottleneck)', () => {
    // Hand calculation: extractor 1 scrap/s; melter needs 2 scrap per 2 s => 0.5 billet/s;
    // roller 3 s per sheet => 0.333 sheet/s = 20 sheets per minute. The roller limits output.
    const s = createGame(STARTER_MAP);
    run(s, data, sheetLine());
    stepMany(s, data, 10 * 60 * 5);
    const k = kpis(s, data);
    expect(k.throughputPerMin).toBeGreaterThanOrEqual(19);
    expect(k.throughputPerMin).toBeLessThanOrEqual(21);
    const roller = Object.values(s.entities).find((e) => e.type === 'roller')!;
    expect(k.bottleneckId).toBe(roller.id);
    expect(roller.util).toBeGreaterThan(0.95);
  });

  it('upgrading the bottleneck raises throughput; upgrading a non-bottleneck does not', () => {
    const base = createGame(STARTER_MAP);
    run(base, data, sheetLine());
    const nonBottleneck = structuredClone(base);
    run(base, data, [{ type: 'upgrade', x: 10, y: 3 }]); // roller, addressed by any of its cells
    run(nonBottleneck, data, [{ type: 'upgrade', x: 5, y: 2 }]); // melter
    stepMany(base, data, 3000);
    stepMany(nonBottleneck, data, 3000);
    expect(kpis(base, data).throughputPerMin).toBeGreaterThan(23);
    expect(kpis(nonBottleneck, data).throughputPerMin).toBeLessThanOrEqual(21);
  });

  it("satisfies Little's Law (WIP = throughput x lead time) on a one-for-one line", () => {
    const d: GameData = structuredClone(DEFAULT_DATA);
    d.items.a = { id: 'a', name: 'A', kind: 'raw', price: 1, demandPerMin: 1e9, color: '#000' };
    d.items.b = { id: 'b', name: 'B', kind: 'part', price: 1, demandPerMin: 1e9, color: '#000' };
    d.recipes.ab = { id: 'ab', name: 'A to B', inputs: { a: 1 }, outputs: { b: 1 }, ticks: 13 };
    d.machines.ab_machine = { id: 'ab_machine', name: 'AB', kind: 'converter', cost: 0, runCostPerMin: 0, recipes: ['ab'], label: 'AB', color: '#000', category: 'metal' };
    const map: MapDef = { id: 't', name: 't', width: 14, height: 3, startCash: 1e6, deposits: [{ x: 0, y: 0, item: 'a' }], blocked: [] };
    const s = createGame(map);
    const line: Action[] = [{ type: 'place', machine: 'extractor', x: 0, y: 0, dir: 0 }];
    for (let x = 2; x <= 5; x++) line.push({ type: 'place', machine: 'conveyor', x, y: 0, dir: 0 });
    line.push({ type: 'place', machine: 'ab_machine', x: 6, y: 0, dir: 0 });
    for (let x = 7; x <= 10; x++) line.push({ type: 'place', machine: 'conveyor', x, y: 0, dir: 0 });
    line.push({ type: 'place', machine: 'sales_dock', x: 11, y: 0, dir: 0 });
    run(s, d, line);
    stepMany(s, d, 2000); // warm-up
    const t0 = s.tick, w0 = s.stats.wipIntegral, e0 = s.stats.exits, l0 = s.stats.leadSum;
    stepMany(s, d, 20000);
    const T = s.tick - t0;
    const L = (s.stats.wipIntegral - w0) / T;
    const lambda = (s.stats.exits - e0) / T;
    const W = (s.stats.leadSum - l0) / (s.stats.exits - e0);
    expect(lambda).toBeGreaterThan(0);
    expect(Math.abs(L - lambda * W) / L).toBeLessThan(0.03);
  });

  it('runs the full metal chain to storage shelves after research', () => {
    const map: MapDef = {
      id: 'open', name: 'open', width: 20, height: 12, startCash: 1e6, blocked: [],
      deposits: [0, 4, 8].flatMap((y0) => [0, 1].flatMap((dx) => [0, 1].map((dy) => ({ x: dx, y: y0 + dy, item: 'steel_scrap' })))),
    };
    const s = createGame(map);
    s.rp = 1000;
    run(s, data, [{ type: 'research', node: 'rods_bolts' }, { type: 'research', node: 'welding' }]);
    const acts: Action[] = [
      // Sheets into the 2x3 welder (row 0), welder into the 3x3 assembly bench, bench into the sales dock.
      { type: 'place', machine: 'extractor', x: 0, y: 0, dir: 0 },
      { type: 'place', machine: 'melter', x: 2, y: 0, dir: 0 },
      { type: 'place', machine: 'roller', x: 4, y: 0, dir: 0 },
      { type: 'place', machine: 'welder', x: 6, y: 0, dir: 0 },
      { type: 'place', machine: 'assembly_bench', x: 8, y: 0, dir: 0 },
      { type: 'place', machine: 'sales_dock', x: 11, y: 0, dir: 0 },
      // Bolts into the welder from below.
      { type: 'place', machine: 'extractor', x: 0, y: 4, dir: 0 },
      { type: 'place', machine: 'melter', x: 2, y: 4, dir: 0 },
      { type: 'place', machine: 'rod_drawer', x: 4, y: 4, dir: 0 },
      // The rod drawer is 3x1 and the welder 2x3, so the bolts climb one conveyor into the welder.
      { type: 'place', machine: 'bolt_header', x: 7, y: 4, dir: 3 },
      { type: 'place', machine: 'conveyor', x: 7, y: 3, dir: 3 },
      // Second sheet line into the bench from below.
      { type: 'place', machine: 'extractor', x: 0, y: 8, dir: 0 },
      { type: 'place', machine: 'melter', x: 2, y: 8, dir: 0 },
      { type: 'place', machine: 'roller', x: 4, y: 8, dir: 0 },
      { type: 'place', machine: 'conveyor', x: 6, y: 8, dir: 0 },
      { type: 'place', machine: 'conveyor', x: 7, y: 8, dir: 0 },
      { type: 'place', machine: 'conveyor', x: 8, y: 8, dir: 0 },
    ];
    for (let y = 8; y >= 3; y--) acts.push({ type: 'place', machine: 'conveyor', x: 9, y, dir: 3 });
    run(s, data, acts);
    stepMany(s, data, 10 * 60 * 10);
    expect(s.stats.sold.storage_shelf ?? 0).toBeGreaterThan(5);
  });
});

describe('rectangular machines', () => {
  const open: MapDef = { id: 'o', name: 'o', width: 10, height: 10, startCash: 1e6, blocked: [], deposits: [] };

  it('turns the footprint with the machine and checks room before turning', () => {
    const s = createGame(open);
    s.rp = 1000;
    run(s, data, [{ type: 'research', node: 'rods_bolts' }, { type: 'research', node: 'welding' }, { type: 'research', node: 'woodworking' }]);
    // Sawmill is 3 long and 2 wide; facing down it covers 2 columns and 3 rows.
    expect(dimsOf(data, 'sawmill', 0)).toEqual({ w: 3, h: 2 });
    expect(dimsOf(data, 'sawmill', 1)).toEqual({ w: 2, h: 3 });
    run(s, data, [{ type: 'place', machine: 'sawmill', x: 0, y: 0, dir: 1 }]);
    expect(getEntity(s, 1, 2)?.type).toBe('sawmill');
    expect(getEntity(s, 2, 0)).toBeUndefined();
    expect(entityFront(data, getEntity(s, 0, 0)!)).toEqual({ x: 0, y: 3 });
    // Once placed it keeps its cells: it is turned only before placement.
    expect(applyAction(s, data, { type: 'rotate', x: 1, y: 1 }).ok).toBe(false);
    expect(getEntity(s, 0, 0)!.dir).toBe(1);
    expect(getEntity(s, 2, 0)).toBeUndefined();
  });
});
