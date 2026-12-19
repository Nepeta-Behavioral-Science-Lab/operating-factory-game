import { expect, it, vi } from 'vitest';
import {
  applyAction, countWip, createGame, DEFAULT_DATA as data, demandOf, deserialize, getEntity,
  marketQuote, serialize, STARTER_MAP, step, stepMany, type GameState, type Unit,
} from '../src/engine';
import { marketPeriod, STOCK_LIMIT, type Fulfillment } from '../src/engine/market';
import { marketAction, marketHtml, marketPolicyHtml } from '../src/client/market-controls';

const locale = vi.hoisted(() => ({ current: 'en' }));
vi.mock('../src/client/i18n', () => ({ getLang: () => locale.current, itemName: (s: string) => s }));

function factory(advanced = true) {
  const s = createGame(STARTER_MAP, 10, { advanced, openMap: true });
  for (const [machine, x] of [['conveyor', 6], ['sales_dock', 7]] as const) {
    expect(applyAction(s, data, { type: 'place', machine, x, y: 2, dir: 0 }).ok).toBe(true);
  }
  return s;
}

function dock(s: GameState, details: Partial<Unit> = {}) {
  const belt = getEntity(s, 6, 2)!;
  expect(belt.belt).toBeFalsy();
  belt.belt = { item: 'steel_sheet', birth: s.tick, progress: data.beltTicks, ...details };
  step(s, data);
}

const policy = (s: GameState, value: Fulfillment) => applyAction(s, data, { type: 'setFulfillment', policy: value });

it('keeps regular play unchanged, rejects invalid policies and applies the same clock to late factories', () => {
  const normal = factory(false);
  expect(policy(normal, 'orders').ok).toBe(false);
  expect(marketHtml(normal)).toBe('');
  dock(normal);
  expect(normal.stats.revenue).toBe(7);
  stepMany(normal, data, 600);
  expect(normal.market).toBeUndefined();
  expect(demandOf(normal, data, 'steel_sheet')).toBe(30);
  const s = factory();
  expect(policy(s, 'bogus' as Fulfillment).ok).toBe(false);
  s.rules.demand = { steel_sheet: 14, steel_rod: 0 };
  const rates = [0, 600, 1200, 1800].map(t => {
    s.tick = t;
    expect(demandOf(s, data, 'steel_rod')).toBe(0);
    return demandOf(s, data, 'steel_sheet');
  });
  expect(rates).toEqual([14, 7, 21, 14]);
  step(s, data);
  expect(s.market!.missed).toBe(0);
  expect(s.rng).toBe(10);
});

it('stores FIFO with paid holding, preserves age and production credit, and returns defects after reload', () => {
  const s = factory();
  policy(s, 'stock');
  dock(s, { manufactured: true });
  dock(s);
  dock(s, { manufactured: true, defect: true });
  expect(s.stats.revenue).toBe(0);
  expect(countWip(s)).toBe(3);
  expect(s.stats.wipIntegral).toBe(6);
  expect(s.stats.holdingCost).toBeCloseTo(6 * data.holdingCostPerItemSec / data.tickRate, 8);
  const restored = deserialize(serialize(s));
  policy(restored, 'orders');
  step(restored, data);
  expect(restored.stats.manufacturedSold?.steel_sheet).toBe(1);
  expect(restored.stats.recentLead).toEqual([3]);
  stepMany(restored, data, 2);
  expect(countWip(restored)).toBe(0);
  expect(restored.stats.manufacturedSold?.steel_sheet).toBe(1);
  expect(restored.stats.manufacturedReturns).toBe(1);
  expect(restored.market!.delivered).toBe(2);
  expect(restored.stats.revenue).toBe(17.5);
  expect(marketQuote(restored, data, 'steel_sheet').fullSales).toBe(0);
});

it('blocks an incoming load at capacity and releases without losing or duplicating any units', () => {
  const s = factory();
  policy(s, 'stock');
  for (let i = 0; i <= STOCK_LIMIT; i++) dock(s);
  expect(s.market!.stock).toHaveLength(STOCK_LIMIT);
  expect(getEntity(s, 6, 2)!.belt?.item).toBe('steel_sheet');
  expect(countWip(s)).toBe(STOCK_LIMIT + 1);
  policy(s, 'spot');
  stepMany(s, data, STOCK_LIMIT + 1);
  expect(s.stats.sold.steel_sheet).toBe(STOCK_LIMIT + 1);
  expect(countWip(s)).toBe(0);
});

it('counts the last eligible shipment and misses once at each unfilled deadline', () => {
  const s = factory();
  policy(s, 'orders');
  const first = marketPeriod(s.tick, data);
  s.tick = first.dueTick - first.quantity;
  for (let i = 0; i < first.quantity; i++) dock(s);
  expect(s.market).toMatchObject({ completed: 1, delivered: 0, missed: 0 });
  dock(s);
  expect(s.market!.delivered).toBe(0);
  expect(s.stats.revenue).toBe(4 * 8.75 + 7);
  const next = marketPeriod(s.tick, data);
  dock(s, { item: next.item });
  stepMany(s, data, next.dueTick - s.tick);
  expect(s.market).toMatchObject({ completed: 1, delivered: 0, missed: 1 });
  step(s, data);
  expect(s.market!.missed).toBe(1);
});

it('renders bilingual forecasts and only parses supported policies', () => {
  const s = factory();
  for (const lang of ['en', 'zh']) {
    locale.current = lang;
    const html = marketHtml(s);
    expect(html).toContain(lang === 'zh' ? '優先完成訂單' : 'Fill orders first');
    expect(html).toContain('150%');
    expect(html).not.toMatch(/undefined|NaN/);
  }
  const form = new FormData();
  expect(marketAction(form)).toBeUndefined();
  form.set('fulfillment', 'stock');
  expect(marketAction(form)).toEqual({ type: 'setFulfillment', policy: 'stock' });
});

it.each(['en','zh'])('distinguishes spot sales, premium quantity and held stock in the inspector (%s)', lang => {
  locale.current = lang;
  expect(marketPolicyHtml(factory(false), 'steel_sheet')).toBe('');
  const s = factory();
  const quote = (item = 'steel_sheet') => marketPolicyHtml(s, item);
  const spot = lang === 'en' ? 'spot' : '現貨';
  expect(quote()).toContain(spot);
  policy(s, 'orders');
  expect(quote()).toContain('$8.75');
  expect(quote('steel_billet')).not.toContain('$8.75');
  dock(s);
  expect(s.stats.revenue).toBe(8.75);
  expect(quote()).toContain(lang === 'en' ? '3 left' : '剩餘 3 件');
  for (let i = 0; i < 3; i++) dock(s);
  expect(quote()).not.toContain('$8.75');
  expect(quote().toLowerCase()).toContain(spot);
  stepMany(s, data, 600 - s.tick);
  expect(quote('steel_billet')).toContain('$5.00');
  policy(s, 'stock');
  dock(s);
  expect(quote()).toContain(lang === 'en' ? 'no sale' : '暫不出售');
  expect(quote()).toContain('1/24');
  expect(quote('steel_scrap')).toContain(spot);
  policy(s, 'orders');
  expect(quote()).toContain(lang === 'en' ? 'Oldest stock' : '庫存先進先出');
});
