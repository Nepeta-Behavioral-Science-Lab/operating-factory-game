import { expect, it, vi } from 'vitest';
import { scoreDigits, targetGap } from '../src/client/competition-controls';
import type { BoardRow } from '../src/shared/protocol';
vi.mock('../src/client/i18n', () => ({ getLang: () => 'en' }));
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
