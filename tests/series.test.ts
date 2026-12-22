import { expect, it } from 'vitest';
import { roundResult, scoreSeries } from '../server/series';
import type { BoardRow } from '../src/shared/protocol';

const board = (n: number) => Array.from({length:n}, (_, i) => ({id:'T'+(i+1),rank:i+1} as BoardRow));

it.each([3, 26, 125, 500])('preserves distinct placements for %i factories through a five-round series', n => {
  const rows = board(n);
  const past = [7,8,9,10].map(seed => roundResult(rows, seed));
  scoreSeries(rows, 11, past);
  expect(rows.map(r=>r.series?.rank)).toEqual(rows.map(r=>r.rank));
  expect(rows[0].series?.points).toBe(500);
  if (n === 500) {
    expect(rows[1].series?.points).toBe(499);
    expect(rows.at(-1)?.series?.points).toBe(1);
  }
});

it('keeps genuine ties regardless of the sequence of ranks and gives no points for missed rounds', () => {
  const rows = board(500);
  const past = [1, 2, 3].map((rank,i) => {
    const other = [3, 2, 1][i];
    return roundResult(rows.map((r,j) => ({ ...r, rank:j === 0 ? rank : j === 1 ? other : 0 })), i+1);
  });
  rows[1].rank = 1;
  rows[2].rank = 0;
  rows[499] = { id:'Late', rank:0 } as BoardRow;
  scoreSeries(rows,4,past);
  expect(rows[0].series?.rank).toBe(1);
  expect(rows[1].series?.rank).toBe(1);
  expect(rows[0].series?.points).toBe(399.4);
  expect(rows.at(-1)?.series).toMatchObject({rank:0, points:0});
});
