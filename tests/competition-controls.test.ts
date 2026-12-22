import { expect, it, vi } from 'vitest';
import { scoreDigits, targetGap } from '../src/client/competition-controls';
import type { BoardRow } from '../src/shared/protocol';
const lang = vi.hoisted(() => ({ code: 'en' }));
vi.mock('../src/client/i18n', () => ({ getLang: () => lang.code }));
const target = { item:'steel_sheet', quantity:160, minQuality:100 };
it('reports quantity and quality separately, including at the deadline', () => {
  const row = { manufacturedSold:157, qualityPct:99.999, score:null } as BoardRow;
  expect(targetGap(row,target,false)).toContain('3 more good units');
  expect(targetGap(row,target,true)).toContain('Short by 3');
  expect(targetGap({...row,manufacturedSold:160},target,false)).toContain('Below required acceptance');
  expect(targetGap({...row,manufacturedSold:162,qualityPct:100,score:0},target,true)).toContain('Qualified');
});

it('distinguishes close results in both standings and the final comparison', () => {
  const rows = [9.0466,9.0467,9.0466,null].map(score => ({score} as BoardRow));
  expect(scoreDigits(rows, 'efficiency')).toBe(4);
  expect(scoreDigits(rows, 'weighted')).toBe(4);
  expect(scoreDigits(rows.slice(2), 'efficiency')).toBe(3);
});

it('explains the irreversible threshold and the recoverable shortfall without advice', () => {
  const row = { manufacturedSold: 160, qualityPct: 97.56, score: null } as BoardRow;
  const impossible = { ...row, additionalGoodRequired: null };
  expect(targetGap(impossible, target, false)).toContain('100% acceptance is unreachable this round');
  expect(targetGap(impossible, target, true)).toContain('ruled out 100% acceptance');
  const recovery = { ...row, additionalGoodRequired: 36 };
  const lower = { ...target, minQuality: 98 };
  expect(targetGap(recovery, lower, false)).toContain('36 more good units needed if there are no further returns');
  expect(targetGap(recovery, lower, true)).toContain('Short by 36 good units');
  expect(targetGap({ ...recovery, additionalGoodRequired: 0, qualityPct: 98 }, lower, false))
    .toContain('Check scoring requirements');
});

it('shows the same recovery requirement in Traditional Chinese', () => {
  lang.code = 'zh';
  const row = { manufacturedSold: 160, qualityPct: 97.56, score: null, additionalGoodRequired: 36 } as BoardRow;
  expect(targetGap(row, { ...target, minQuality: 98 }, false)).toContain('若不再退貨，還需 36 件良品');
  expect(targetGap({ ...row, additionalGoodRequired: null }, target, true)).toContain('無法達到 100% 交貨良率');
  lang.code = 'en';
});
