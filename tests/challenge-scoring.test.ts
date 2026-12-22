import { expect, it } from 'vitest';
import { rankBoardRows, resultsCsv, RoomCore, studentRows } from '../server/room-core';
import type { BoardRow, Challenge, Scoring } from '../src/shared/protocol';

const start = 1_000_000;
const target = { item: 'steel_sheet', quantity: 10, minQuality: 90 };
function setup(scoring: Scoring, challenge: Challenge | null = target) {
  const room = new RoomCore({ code: 'ABC234', title: 'Review', hostKey: 'hidden', mapId: 'starter-workshop',
    durationSec: 1200, status: 'lobby', createdAt: start, startedAt: 0, endedAt: 0, seed: 7,
    scenario: { capitalBudget: 500 }, scoring, challenge: challenge ?? undefined });
  for (const name of ['Alpha', 'Beta']) expect(room.join(name, start).ok).toBe(true);
  expect(room.start(start)).toBeNull();
  room.end(start + 120_000);
  const [a,b] = [...room.states.values()];
  for (const { stats } of [a,b]) {
    Object.assign(stats, {
      manufacturedSold: { steel_sheet: 19, other: 1000 }, sold: { steel_sheet: 5000, other: 1000 },
      manufacturedReturns: 500, manufacturedReturnsByItem: { steel_sheet: 1, other: 499 },
      manufacturedLeadTicks: { steel_sheet: 950, other: 100000 }, wipIntegral: 2400,
      capitalSpent: 200, buildCost: 50, revenue: 120.999, purchaseCost: 20,
    });
  }
  return { room, a: a.stats, b: b.stats };
}

function merged(rows: BoardRow[], mode: Scoring) {
  const heats = JSON.parse(JSON.stringify([...rows].reverse().map(r => ({ ...r, rank: 1 }))));
  return rankBoardRows(heats, undefined, mode).map(r => [r.name, r.rank]);
}

it.each([
  ['operating', 101], ['roi', 50.5], ['quality', 95], ['throughput', 9.5], ['efficiency', 4.75],
  ['wip', 2], ['lead', 5], ['investment', 200], ['balanced', 2.375],
] as const)('scores %s from accepted local product sales and whole-factory costs in rooms and merged heats', (mode, expected) => {
  const { room, a } = setup(mode);
  // More unrelated sales and purchased items cannot make up a production shortfall.
  a.manufacturedSold = { steel_sheet: 9, other: 9000 };
  const rows = room.leaderboard();
  expect(rows[0]).toMatchObject({ name: 'Beta', rank: 1, score: expected, qualityPct: 95, manufacturedSold: 19,
    costs: { operatingProfit: 101, capitalSpent: 200, manufacturedLeadTicks: 950, manufacturedReturns: 1 } });
  expect(rows[1]).toMatchObject({ rank: 0, score: null, qualityPct: 90 });
  expect(merged(rows, mode)).toEqual([['Beta', 1], ['Alpha', 0]]);
  const [live] = studentRows(rows, false);
  expect(live.qualityPct).toBe(95);
  expect(live.costs).toBeUndefined();
  const [, headings, winner, loser] = resultsCsv(room, rows).trimEnd().split('\n');
  const fields = headings.split(',');
  const cells = winner.split(',');
  const field = (key: string) => cells[fields.indexOf(key)];
  expect(cells).toHaveLength(fields.length);
  expect(field('capital_budget')).toBe('500');
  expect(field('challenge_item')).toBe(target.item);
  expect(field('challenge_quantity')).toBe('10');
  expect(field('challenge_min_quality_pct')).toBe('90');
  expect(field('quality_pct')).toBe('95');
  expect(field('eligible')).toBe('yes');
  expect(loser.split(',')[fields.indexOf('eligible')]).toBe('no');
  expect(Number(field('score_numerator')) * Number(field('score_multiplier')) / Number(field('score_denominator'))).toBe(expected);
});

it.each(['operating', 'roi', 'wip', 'lead', 'investment', 'balanced'] as const)('uses the correct ranking direction and exact ties for %s', mode => {
  const { room, a } = setup(mode);
  expect(room.leaderboard().map(r => r.rank)).toEqual([1, 1]);
  if (mode === 'operating' || mode === 'roi') a.purchaseCost += 0.01;
  if (mode === 'wip' || mode === 'balanced') a.wipIntegral++;
  if (mode === 'lead') a.manufacturedLeadTicks!.steel_sheet++;
  if (mode === 'investment') a.capitalSpent = 201;
  const rows = room.leaderboard();
  expect(rows.map(r => [r.name, r.rank])).toEqual([['Beta', 1], ['Alpha', 2]]);
  expect(merged(rows, mode)).toEqual([['Beta', 1], ['Alpha', 2]]);
});

it('rejects quality just below the threshold even when displayed as a pass and ranks qualifying losses first', () => {
  const { room, a, b } = setup('roi');
  a.manufacturedSold = { steel_sheet: 89999 };
  a.manufacturedReturnsByItem = { steel_sheet: 10000 };
  b.manufacturedSold = { steel_sheet: 18 };
  b.manufacturedReturnsByItem = { steel_sheet: 2 };
  b.purchaseCost += 200;
  const rows = room.leaderboard();
  expect(rows[0]).toMatchObject({ score: -49.5, qualityPct: 90 });
  expect(rows[1].qualityPct!.toFixed(3)).toBe('90.000');
  expect(rows[1]).toMatchObject({ score: null, rank: 0 });
  expect(merged(rows, 'roi')).toEqual([['Beta', 1], ['Alpha', 0]]);
});

it('preserves an exact balanced comparison even for indistinguishable floating-point scores', () => {
  const { room, a, b } = setup('balanced');
  room.meta.scenario = { capitalBudget: 1_000_000_000 };
  a.capitalSpent = a.wipIntegral = 1_000_000_000;
  b.capitalSpent = 999_999_999;
  b.wipIntegral = 1_000_000_001;
  const rows = room.leaderboard();
  expect(rows[0].score).toBe(rows[1].score);
  expect(rows.map(r => r.name)).toEqual(['Beta', 'Alpha']);
  expect(merged(rows, 'balanced')).toEqual([['Beta', 1], ['Alpha', 2]]);
  expect(resultsCsv(room, rows)).toContain(',999999999999999999,');
});

it.each(['quality', 'efficiency', 'roi'] as const)('applies a custom quantity under ten for %s except the ROI minimum', mode => {
  const { room, a } = setup(mode, { ...target, quantity: 2, minQuality: 0 });
  a.manufacturedSold = { steel_sheet: 2 };
  const row = room.leaderboard().find(r => r.name === 'Alpha')!;
  expect(row.score === null).toBe(mode === 'roi');
});

it.each(['balanced', 'roi'] as const)('requires positive gross investment for %s', mode => {
  const { room, a } = setup(mode);
  a.capitalSpent = 0;
  expect(room.leaderboard()[1]).toMatchObject({ name: 'Alpha', score: null, rank: 0 });
});

it('keeps ordinary operating scores on cents and applies the open ROI volume minimum', () => {
  const { room, a } = setup('operating', null);
  a.revenue += 0.001;
  a.manufacturedSold = { steel_sheet: 9 };
  expect(room.leaderboard().map(r => [r.score, r.rank])).toEqual([[101, 1], [101, 1]]);
  room.meta.scoring = 'roi';
  expect(room.leaderboard()[1]).toMatchObject({ name: 'Alpha', score: null, rank: 0 });
});

it.each(['operating', 'roi', 'wip', 'lead', 'investment', 'balanced'] as const)('breaks %s ties using only the selected product quantity', mode => {
  const { room, b } = setup(mode);
  b.manufacturedSold = { steel_sheet: 38 };
  b.manufacturedLeadTicks = { steel_sheet: 1900 };
  if (mode === 'balanced') b.wipIntegral *= 2;
  const rows = room.leaderboard();
  expect(rows[0].score).toBe(rows[1].score);
  expect(merged(rows, mode)).toEqual([['Beta', 1], ['Alpha', 2]]);
  expect(rows.map(r => [r.name, r.rank])).toEqual([['Beta', 1], ['Alpha', 2]]);
});

it.each(['wip', 'lead', 'investment', 'balanced'] as const)('never crowns factories without a required %s challenge', mode => {
  const { room } = setup(mode, null);
  for (const row of room.leaderboard()) {
    expect(row).toMatchObject({ score: null, rank: 0 });
    expect(row.winnerLayout).toBeUndefined();
  }
});

it('requires a measured inventory integral and product-specific lead times', () => {
  const { room, a, b } = setup('balanced');
  a.wipIntegral = 0;
  b.manufacturedLeadTicks = { other: 600 };
  expect(room.leaderboard()[1]).toMatchObject({ name: 'Alpha', score: null, rank: 0 });
  room.meta.scoring = 'lead';
  expect(room.leaderboard()[1]).toMatchObject({ name: 'Beta', score: null, rank: 0 });
});

it.each([
  // [percentage, delivered, returned, minimum further good deliveries]
  [100, 0, 1, null],
  [100, 159, 0, 1],
  [100, 100_000, 1, null], // displays as 100.00% without threshold-aware formatting
  [98, 160, 4, 36],
  [98, 0, 4, 196],
  [98, 195, 4, 1],
  [98, 196, 4, 0],
  [97, 160, 5, 2],
  [95, 159, 1, 1],
  [0, 0, 100, 160],
] as const)('counts only eligible units at %i%% with %i good and %i returned', (minQuality, good, returned, needed) => {
  const { room, a } = setup('throughput', { ...target, quantity: 160, minQuality });
  a.manufacturedSold!.steel_sheet = good;
  a.manufacturedReturnsByItem!.steel_sheet = returned;
  const read = () => studentRows(room.leaderboard(), false).find(row => row.name === 'Alpha')!;
  const row = read();
  expect(row.additionalGoodRequired).toBe(needed);
  expect(row.score != null).toBe(needed === 0);
  expect(row.costs).toBeUndefined();
  if (needed) {
    a.manufacturedSold!.steel_sheet += needed - 1;
    expect(read().score).toBeNull();
    a.manufacturedSold!.steel_sheet++;
    expect(read().score).not.toBeNull();
  }
});
