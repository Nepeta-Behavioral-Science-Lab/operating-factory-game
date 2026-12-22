import { expect, it, vi } from 'vitest';
import type { BoardRow } from '../src/shared/protocol';

const lang = vi.hoisted(() => ({ value: 'en' }));
vi.mock('../src/client/i18n', () => ({ getLang: () => lang.value }));
const { inventoryMeansList, littleReview, lossBreakdown, materialReview } = await import('../src/client/measures-review');

const measures = {
  inventory: { rolling60: 0, participation: 10.503, round: 1.0503 },
  stationTime: { stations: 2, seconds: { working: 30, starved: 10, blocked: 0, broken: 0, noCash: 0, idle: 0, off: 0 } },
  materials: { opening: 0, released: 20, bought: 0, joined: 10, split: 0, scrapped: 0, studied: 0, sold: 9, returned: 0,
    onSite: 1, inTransit: 0, closing: 1, expected: 1, difference: 0 },
  little: { reason: 'startup', predicted: null, error: null, wip: 1, rate: 9, lead: 3 },
};
const row = { debrief: { measures } } as unknown as BoardRow;

it.each(['en', 'zh'])('labels each mean and reconciliation line in %s without coaching', l => {
  lang.value = l;
  const html = inventoryMeansList(measures) + lossBreakdown(row) + materialReview(row) + littleReview(row);
  expect(html).toContain('10.503');
  expect(html).toContain('1.050');
  expect(html).toContain(l === 'en' ? 'Round mean inventory (shared clock, graded)' : '整場平均存貨（共同時鐘，計分用）');
  expect(html).toContain(l === 'en' ? 'Last 60 s mean inventory' : '近 60 秒平均存貨');
  expect(html).toContain('75.0%');
  expect(html).not.toMatch(/should|try |建議/i);
});

it('keeps older results blank and says counts are unavailable', () => {
  lang.value = 'en';
  expect(inventoryMeansList(undefined)).toBe('');
  expect(materialReview({} as BoardRow)).toBe('');
  const old = { debrief: { measures: { inventory: measures.inventory } } } as unknown as BoardRow;
  expect(materialReview(old)).toContain('unavailable');
  expect(lossBreakdown(old)).toBe('');
});
