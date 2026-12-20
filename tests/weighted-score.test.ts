import { expect, it } from 'vitest';
import { rankBoardRows, resultsCsv, RoomCore, studentRows } from '../server/room-core';
import { challengeError, SCORING_MODES, type BoardRow } from '../src/shared/protocol';

const start = 1_000_000;
function setup(quantity = 160) {
  const room = new RoomCore({ code: 'ABC234', title: 'Output', hostKey: 'test', mapId: 'starter-workshop',
    durationSec: 600, status: 'lobby', createdAt: start, startedAt: 0, endedAt: 0, seed: 7, scoring: 'weighted',
    challenge: { item: 'steel_sheet', quantity, minQuality: 100 } });
  for (const name of ['Alpha', 'Beta']) expect(room.join(name, start).ok).toBe(true);
  expect(room.start(start)).toBeNull();
  room.end(start + 600_000);
  const [a, b] = [...room.states.values()].map(s => s.stats);
  for (const stats of [a, b]) {
    stats.manufacturedSold = { steel_sheet: quantity, steel_billet: 1000 };
    stats.sold = { steel_sheet: quantity + 1000 };
    stats.manufacturedReturnsByItem = { steel_billet: 50 };
    stats.wipIntegral = 12_000;
  }
  return { room, a, b };
}

function rerank(rows: BoardRow[]) {
  const merged = JSON.parse(JSON.stringify([...rows].reverse().map(row => ({ ...row, rank: 1 }))));
  return rankBoardRows(merged, undefined, 'weighted').map(r => [r.name, r.rank]);
}

it('multiplies round efficiency by output relative to the target, including sales above the target', () => {
  const { room, b } = setup();
  b.manufacturedSold = { steel_sheet: 180 };
  // At the same efficiency, the extra sales are worth an additional 12.5%.
  b.wipIntegral = 13_500;
  const rows = room.leaderboard();
  expect(rows[0]).toMatchObject({ name: 'Beta', score: 9, rank: 1, qualityPct: 100 });
  expect(rows[1]).toMatchObject({ name: 'Alpha', score: 8, rank: 2, qualityPct: 100 });
  expect(rerank(rows)).toEqual([['Beta', 1], ['Alpha', 2]]);
  expect(studentRows(rows, false)[0].costs).toBeUndefined();
  const [, head, winner] = resultsCsv(room, rows).trimEnd().split('\n');
  const field = (key: string) => winner.split(',')[head.split(',').indexOf(key)];
  expect(field('scoring')).toBe('weighted');
  expect(field('score_numerator')).toBe(String(180 ** 2));
  expect(field('score_multiplier')).toBe('600');
  expect(field('score_denominator')).toBe(String(13_500 * 160));
});

it('requires the selected product, quantity, acceptance and positive inventory', () => {
  const { room, a, b } = setup(5);
  expect(SCORING_MODES).toContain('weighted');
  expect(challengeError(room.meta.challenge, 'weighted')).toBeNull();
  expect(challengeError(undefined, 'weighted')).toBeTruthy();
  expect(room.leaderboard().map(r => r.rank)).toEqual([1, 1]);
  a.manufacturedSold!.steel_sheet--;
  b.manufacturedReturnsByItem!.steel_sheet = 1;
  expect(room.leaderboard().map(r => [r.score, r.rank])).toEqual([[null, 0], [null, 0]]);
  a.manufacturedSold!.steel_sheet++;
  a.wipIntegral = 0;
  expect(room.leaderboard().every(r => !r.rank)).toBe(true);
  a.wipIntegral = 6000;
  room.meta.challenge = undefined;
  expect(room.leaderboard().every(r => !r.rank)).toBe(true);
});

it('shares exact ties and uses eligible volume to break otherwise equal ratios', () => {
  const { room, b } = setup();
  expect(rerank(room.leaderboard())).toEqual([['Alpha', 1], ['Beta', 1]]);
  b.manufacturedSold = { steel_sheet: 320 };
  b.wipIntegral *= 4;
  expect(room.leaderboard().map(r => [r.name, r.score])).toEqual([['Beta', 8], ['Alpha', 8]]);
  expect(rerank(room.leaderboard())).toEqual([['Beta', 1], ['Alpha', 2]]);
});

it('preserves large squared counts and compares them exactly even when displayed scores coincide', () => {
  const n = 1_000_000_005;
  const { room, a, b } = setup(n);
  // Alpha has n²/(n−1), strictly greater than Beta’s n+1, despite lower output.
  a.wipIntegral = n - 1;
  b.manufacturedSold = { steel_sheet: n + 1 };
  b.wipIntegral = n + 1;
  const rows = room.leaderboard();
  expect(rows[0].score).toBe(rows[1].score);
  expect(rows.map(r => [r.name, r.rank])).toEqual([['Alpha', 1], ['Beta', 2]]);
  expect(rerank(rows)).toEqual([['Alpha', 1], ['Beta', 2]]);
  expect(resultsCsv(room, rows)).toContain(`,${BigInt(n) ** 2n},${BigInt(n - 1) * BigInt(n)},600`);
});
