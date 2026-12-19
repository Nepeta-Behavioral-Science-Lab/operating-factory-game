import { describe, expect, it } from 'vitest';
import { DEFAULT_DATA as data, STARTER_MAP, applyAction, createGame, kpis, purchasable, stepMany, type GameState } from '../src/engine';

const y0 = (s: GameState, id: number) => s.floors.find((f) => f.id === id)!.y0;

describe('purchasing dock', () => {
  it('buys only parts of lower tiers, and not on floor 1', () => {
    expect(purchasable(data, 1)).toEqual([]);
    const two = purchasable(data, 2);
    expect(two).toContain('frame');
    expect(two).toContain('storage_shelf');
    expect(two).not.toContain('steel_scrap');
    expect(two).not.toContain('chip');
    expect(purchasable(data, 3)).toContain('circuit_board');
    expect(purchasable(data, 3)).not.toContain('servo');
    const s = createGame(STARTER_MAP, 1, { openFloors: true, openMap: true });
    s.cash = 1e5;
    expect(applyAction(s, data, { type: 'place', machine: 'purchasing_dock', x: 6, y: 6, dir: 0 })).toEqual({ ok: false, error: 'Nothing can be bought on this floor.' });
    expect(applyAction(s, data, { type: 'place', machine: 'purchasing_dock', x: 6, y: y0(s, 2) + 6, dir: 0 }).ok).toBe(true);
    expect(applyAction(s, data, { type: 'setPurchase', x: 6, y: y0(s, 2) + 6, item: 'chip' }).ok).toBe(false);
  });

  it('pays 1.5 times the price for each unit it releases, at the chosen rate', () => {
    const s = createGame(STARTER_MAP, 1, { openFloors: true, openMap: true });
    s.cash = 1e5;
    const y = y0(s, 2) + 6;
    for (const a of [
      { type: 'place', machine: 'purchasing_dock', x: 6, y, dir: 0 },
      { type: 'setPurchase', x: 6, y, item: 'steel_rod' },
      { type: 'setRate', x: 6, y, perMin: 36 },
      { type: 'place', machine: 'sales_dock', x: 8, y, dir: 0 },
    ] as const) expect(applyAction(s, data, a).ok).toBe(true);
    stepMany(s, data, 60 * 10);
    const bought = s.stats.purchaseCost / 9;
    expect(bought).toBe(36);
    expect(s.stats.runningCost).toBeCloseTo(data.machines.purchasing_dock.runCostPerMin * 36 / 60);
    // Reselling bought parts loses money: the operating profit counts the purchases.
    expect(kpis(s, data).operatingProfit).toBeLessThan(0);
  });

  it('stops without cash and waits without a chosen part', () => {
    const s = createGame(STARTER_MAP, 1, { openFloors: true, openMap: true });
    s.cash = 1e5;
    const y = y0(s, 2) + 6;
    applyAction(s, data, { type: 'place', machine: 'purchasing_dock', x: 6, y, dir: 0 });
    stepMany(s, data, 50);
    expect(s.entities[y * s.width + 6].status).toBe('idle');
    applyAction(s, data, { type: 'setPurchase', x: 6, y, item: 'desk' });
    s.cash = 100;
    stepMany(s, data, 50);
    expect(s.entities[y * s.width + 6].status).toBe('noCash');
    expect(s.stats.purchaseCost).toBe(0);
  });
});
