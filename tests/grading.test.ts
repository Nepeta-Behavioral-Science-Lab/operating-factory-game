import { expect, it } from 'vitest';
import { rankBoardRows, resultsCsv, RoomCore } from '../server/room-core';
import type { Scoring } from '../src/shared/protocol';

const start = 1_000_000;
function roomWith(scoring: Scoring, names: string[]) {
  const room = new RoomCore({ code: 'ABC234', title: 'Review', hostKey: 'hidden', mapId: 'starter-workshop',
    durationSec: 1200, status: 'lobby', createdAt: start, startedAt: 0, endedAt: 0, seed: 7, scoring });
  for (const name of names) expect(room.join(name, start).ok).toBe(true);
  expect(room.start(start)).toBeNull();
  return room;
}

it.each(['quality', 'efficiency'] as const)('compares precise %s ratios before volume in rooms and across heats', mode => {
  const room = roomWith(mode, ['Higher ratio', 'Higher volume']);
  const [a,b] = [...room.states.values()];
  a.stats.manufacturedSold = { steel_sheet: 337 };
  a.stats.manufacturedReturns = 16;
  a.stats.wipIntegral = 35300;
  b.stats.manufacturedSold = { steel_sheet: 358 };
  b.stats.manufacturedReturns = 17;
  b.stats.wipIntegral = 37500;
  room.end(start + 60_000);
  const rows = room.leaderboard();
  expect(rows[0].score!.toFixed(3)).toBe(rows[1].score!.toFixed(3));
  expect(rows[0].score!).toBeGreaterThan(rows[1].score!);
  expect(rows.map(r => [r.name, r.rank])).toEqual([['Higher ratio', 1], ['Higher volume', 2]]);
  // Heat-local results can both be first. Merge the wire-format rows again.
  const merged = JSON.parse(JSON.stringify(rows.reverse().map(r => ({ ...r, rank: 1 }))));
  expect(rankBoardRows(merged, undefined, mode).map(r => r.name)).toEqual(['Higher ratio', 'Higher volume']);
  b.stats.manufacturedSold = { steel_sheet: 674 };
  b.stats.manufacturedReturns = 32;
  b.stats.wipIntegral = 70600;
  expect(room.leaderboard()[0].name).toBe('Higher volume');
});

it.each(['quality', 'efficiency', 'throughput'] as const)('provides stable seats and the whole-round %s calculation after an early end', mode => {
  const room = roomWith(mode, ['Later in standings', 'First in standings']);
  const [a,b] = [...room.states.values()];
  a.stats.manufacturedSold = { steel_sheet: 2 };
  b.stats.manufacturedSold = { steel_sheet: 19 };
  b.stats.manufacturedReturns = 1;
  b.stats.wipIntegral = 1200;
  room.setPaused(true, start + 60_050);
  room.end(start + 360_000);
  const rows = room.leaderboard();
  const csv = resultsCsv(room, rows);
  const [summary, columns, first, second] = csv.trimEnd().split('\n');
  const names = columns.split(',');
  const cells = first.split(',');
  const field = (key: string) => cells[names.indexOf(key)];
  expect(summary).toContain('scheduled 20 min');
  expect(cells).toHaveLength(names.length);
  expect(field('seat')).toBe('S2');
  expect(second.split(',')[names.indexOf('seat')]).toBe('S1');
  expect(resultsCsv(room, rows.reverse()).split('\n')[3]).toBe(first);
  expect(field('elapsed_seconds')).toBe('60');
  expect(field('round_mean_inventory')).toBe('2');
  expect(field('manufactured_returns')).toBe('1');
  expect(field('score_numerator')).toBe('19');
  expect(field('score_denominator')).toBe({ quality: '20', efficiency: '1200', throughput: '600' }[mode]);
  expect(Number(field('score'))).toBe(Number(field('score_numerator')) * Number(field('score_multiplier')) / Number(field('score_denominator')));
  for (const p of room.players.values()) {
    expect(csv).not.toContain(p.token);
    expect(csv).not.toContain(p.id);
  }
});
