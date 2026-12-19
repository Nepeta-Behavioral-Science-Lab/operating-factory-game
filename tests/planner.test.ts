import { describe, expect, it } from 'vitest';
import { DEFAULT_DATA as d, LEVELS, STARTER_MAP, bomTotals, createGame, createLevelGame } from '../src/engine';
import { productionPlan } from '../src/engine/planner';

describe('capacity and cost planner', () => {
  it('aggregates shared parts and multi-unit batches before rounding equipment counts', () => {
    const plan = productionPlan(createGame(STARTER_MAP), d, 'storage_shelf', 6, 1)!;
    const row = (id: string) => plan.rows.find(r => r.item === id);
    expect(row('steel_billet')).toMatchObject({ machines: 1, needed: 30 });
    expect(row('steel_sheet')).toMatchObject({ machines: 2, needed: 24 });
    expect(row('bolt')).toMatchObject({ machines: 1, needed: 24, good: 120 });
    expect(row('steel_scrap')).toMatchObject({ needed: 60 });
    expect(plan.materialCost).toBe(10);
  });

  it('matches all catalog bills with no rejects and produces finite estimates under tuning', () => {
    const s = createGame(STARTER_MAP);
    for (const item of Object.values(d.items).filter(i => i.kind !== 'raw')) {
      expect(productionPlan(s, d, item.id, 1, 1)!.materialCost).toBeCloseTo(bomTotals(d, item.id).rawCost, 8);
    }
    s.researched.push('tuning_1');
    s.rules.defectRate = 0.05;
    for (const item of Object.values(d.items).filter(i => i.kind !== 'raw')) {
      const plan = productionPlan(s, d, item.id, 17, 3)!;
      expect(Number.isFinite(plan.make)).toBe(true);
      for (const row of plan.rows) expect(row.machines * row.good + 1e-8).toBeGreaterThanOrEqual(row.needed);
    }
    expect(productionPlan(s, d, 'bolt', 1, 3)!.rows[0].good).toBeCloseTo(4 * 600 / 11 * 0.974);
  });

  it('allows for rejects at every stage, discounts excess sales and includes operating time', () => {
    const s = createGame(STARTER_MAP, 1, { defectRate: 0.1, openFloors: true });
    const plan = productionPlan(s, d, 'steel_sheet', 60, 1)!;
    expect(plan.materialCost).toBeCloseTo(2 / 0.9 ** 2);
    expect(plan.activeCost).toBeCloseTo(1/18 + 0.5/(30*0.81) + 2*0.5/(120*0.81));
    expect(plan.sale).toBeCloseTo((7 + 7*0.3)/2);
    expect(plan.buy).toBeCloseTo(10.5 + 1/60);
    expect(productionPlan(s, d, 'e_car', 1, 1)!.buy).toBeNull();
  });

  it('uses the level 4 billet supply and refuses invalid targets', () => {
    const s = createLevelGame(LEVELS[3], d);
    const p = productionPlan(s, d, 'steel_sheet', 30, 3)!;
    expect(p.rows.map(r => r.machine)).toEqual(['roller', 'extractor']);
    expect(p.rows[0].machines).toBe(1);
    expect(p.materialCost).toBe(0);
    expect(p.buy).toBeNull();
    for (const n of [0, -1, Infinity, NaN]) expect(productionPlan(s, d, 'steel_sheet', n, 1)).toBeNull();
    expect(productionPlan(s, d, 'unknown', 1, 1)).toBeNull();
  });
});
