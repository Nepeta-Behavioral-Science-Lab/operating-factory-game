import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BoardRow } from '../src/shared/protocol';
import { getLang, setLang } from '../src/client/i18n';
import { holdingReview, lifetimeReview, salesReview } from '../src/client/measures-review';
import { seriesTable, seriesTrend } from '../src/client/competition-series';
import { rankingRules } from '../src/client/competition-debrief';

const previous = getLang();
beforeEach(() => { vi.stubGlobal('document', { documentElement: {} }); });
afterEach(() => { setLang(previous); vi.unstubAllGlobals(); });

const seconds = { working: 30, starved: 10, blocked: 0, broken: 0, noCash: 0, idle: 0, off: 0 };
const measures = {
  inventory: { rolling60: 1, participation: 2, round: 2 },
  stationTime: { stations: 1, seconds: { ...seconds, working: 20 } },
  lifetime: { stations: 1, removed: 2, seconds, utilization: 0.75 },
  sales: { full: 6, discounted: 3, contract: 1 },
  holding: {
    unitTicks: { inputs: 600, active: 300, outputs: 0, transport: 300, stock: 0 },
    cost: { inputs: 0.3, active: 0.15, outputs: 0, transport: 0.15, stock: 0 },
    total: 0.6, recorded: 0.6, unitDifference: 0,
  },
};
const row = { debrief: { measures }, costs: { elapsedTicks: 600 } } as unknown as BoardRow;
const older = { debrief: { measures: { inventory: measures.inventory } } } as unknown as BoardRow;

it.each(['en', 'zh'] as const)('shows lifetime utilization, the sales mix and holding by stage in %s', lang => {
  setLang(lang);
  const html = lifetimeReview(row) + salesReview(row) + holdingReview(row);
  expect(html).toContain('75.0%'); // lifetime utilization
  expect(html).toContain(lang === 'en' ? '2 removed or replaced' : '已移除或更換 2 台');
  expect(html).toContain(lang === 'en' ? 'Spot sales at reduced price (above demand)' : '現貨降價銷售（超過需求）');
  expect(html).toContain(lang === 'en' ? 'Contract orders' : '合約訂單');
  expect(html).toContain('30.0%'); // discounted share of 10 good sales
  expect(html).toContain(lang === 'en' ? 'Input queues' : '投入佇列');
  expect(html).toContain('1.00'); // mean input units over 600 ticks
  expect(html).toContain('50.0%'); // input share of holding cost
  expect(html).not.toContain(lang === 'en' ? 'Output queues' : '產出佇列'); // nothing held there
  expect(html).toContain(lang === 'en' ? 'recorded holding cost of $0.60' : '帳列持有成本 $0.60');
  expect(html).not.toMatch(/should|try |建議/i);
});

it('says older saves lack the new measures instead of showing zeros', () => {
  setLang('en');
  for (const render of [lifetimeReview, salesReview, holdingReview]) {
    expect(render(older)).toContain('Unavailable for this older save.');
    expect(render({} as BoardRow)).toBe('');
  }
  const off = { debrief: { measures: { ...measures, holding: { ...measures.holding, unitDifference: 3 } } }, costs: row.costs } as unknown as BoardRow;
  expect(holdingReview(off)).toContain('Unreconciled: 3 unit-ticks');
});

it.each(['en', 'zh'] as const)('explains the actual ranking rules in %s', lang => {
  setLang(lang);
  const en = lang === 'en';
  expect(rankingRules({})).toContain(en ? 'net worth to the cent' : '淨值（計至分）');
  expect(rankingRules({})).toContain('50%');
  expect(rankingRules({ scoring: 'profit' })).toContain(en ? 'change in cash to the cent' : '現金變動（計至分）');
  expect(rankingRules({ scoring: 'profit' })).toContain(en ? 'revenue in whole dollars, then by name' : '營收（取整數元）及名稱');
  const efficiency = rankingRules({ scoring: 'efficiency', challenge: { item: 'steel_sheet', quantity: 160, minQuality: 95 } });
  expect(efficiency).toContain(en ? 'highest first' : '越高越前');
  expect(efficiency).toContain(en ? 'at least 160 good' : '至少 160 件自製良品');
  expect(efficiency).toContain('95%');
  expect(efficiency).toContain(en ? 'more good units made on site rank higher' : '自製良品較多者名次較前');
  expect(rankingRules({ scoring: 'wip', challenge: { item: 'steel_sheet', quantity: 5, minQuality: 0 } })).toContain(en ? 'lowest first' : '越低越前');
  expect(rankingRules({ scoring: 'roi' })).toContain(en ? 'capital spent above $0' : '資本支出大於零');
  expect(rankingRules({ scoring: 'operating' })).not.toContain(en ? 'more good units' : '自製良品較多');
  const mission = rankingRules({ mission: { item: 'steel_sheet', quantity: 20, manufacturedOnly: true } });
  expect(mission).toContain(en ? 'earliest first' : '越早越前');
  expect(mission).not.toContain(en ? 'revenue' : '營收');
  expect(rankingRules({ scoring: 'throughput' })).not.toMatch(/undefined|\s{2}/);
});

const seriesRow = (id: string, points: number, rounds: NonNullable<BoardRow['series']>['rounds']) =>
  ({ id, name: id, rank: 1, series: { rank: 1, points, rounds } }) as unknown as BoardRow;

it.each(['en', 'zh'] as const)('adds operating results to the series table and a cross-round trend in %s', lang => {
  setLang(lang);
  const you = seriesRow('you', 150, [
    { seed: 1, rank: 2, points: 50 },
    { seed: 2, rank: 1, points: 100, output: 30, inventory: 4.1, profit: -12.35 },
    { seed: 3, rank: 0, points: 0, output: 42, inventory: 3.21, profit: 120.5 },
  ]);
  const html = seriesTable([you], you);
  expect(html).toContain('30 · 4.10 · −$12.35');
  expect(html).toContain(lang === 'en' ? 'good deliveries · round mean inventory · profit' : '良品交貨量 · 整場平均存貨 · 利潤');
  expect(html).toContain('30 → 42');
  expect(html).toContain('4.10 → 3.21');
  expect(html).toContain('−$12.35 → $120.50');
  expect(html).toContain(lang === 'en' ? 'Rounds 2, 3' : '第 2、3 回合');
  // Older rounds only: unchanged table, no legend and no trend.
  const legacy = seriesRow('old', 100, [{ seed: 1, rank: 1, points: 100 }, { seed: 2, rank: 2, points: 50 }]);
  const plain = seriesTable([legacy], legacy);
  expect(plain).not.toContain('·  ');
  expect(plain).not.toContain(lang === 'en' ? 'round mean inventory' : '整場平均存貨');
  expect(seriesTrend(legacy)).toBe('');
  expect(seriesTrend(undefined)).toBe('');
});
