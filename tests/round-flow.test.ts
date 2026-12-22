import { expect, it } from 'vitest';
import { resultsCsv, RoomCore, studentRows } from '../server/room-core';
import { getEntity, type Action } from '../src/engine';
import { alignedIntervals } from '../src/client/round-intervals';
import { roundFlow } from '../src/shared/round-flow';

it('compares a late start and a restored checkpoint only on shared intervals, retaining the short final bin', () => {
  const lines = alignedIntervals([
    [[0,0,0], [100,156,2], [200,344,5], [229,402,6]],
    [[0,0,0], [150,0,0], [200,20,1], [229,49,1]],
    [[0,0,0], [170,290,2], [200,320,4], [229,349,5]],
  ]);
  expect(lines.map(l => l.map(p => [p.start,p.end]))).toEqual(Array(3).fill([[0,200], [200,229]]));
  expect(lines[0][0]).toMatchObject({ inventory: 1.72, throughput: 15 });
  expect(lines[1][0]).toMatchObject({ inventory: 0.1, throughput: 3 });
  expect(lines[0][1].throughput).toBeCloseTo(600/29);
  expect(lines[2][1].inventory).toBe(1);
});

it('reports whole-round eligible sales separately after a factory stops selling, including in CSV', () => {
  const start = 1_000_000;
  const room = new RoomCore({
    code: 'ABC234', title: 'Class', hostKey: 'k', mapId: 'starter-workshop', durationSec: 600,
    status: 'lobby', createdAt: start, startedAt: 0, endedAt: 0, seed: 7, defectRate: 0,
    challenge: { item: 'steel_sheet', quantity: 160, minQuality: 100 }, scoring: 'efficiency',
  });
  const joined = room.join('Amy', start);
  if (!joined.ok) throw new Error(joined.error);
  const id = joined.player.id;
  expect(room.start(start)).toBeNull();
  const act = (action: Action, ms = 0) => expect(room.act(id, action, 0, start + ms).ok).toBe(true);
  const state = room.states.get(id)!;
  expect(roundFlow(state, room.meta).throughputPerMin).toBeUndefined();
  ['extractor', 'melter', 'roller', 'sales_dock'].forEach((machine, i) =>
    act({ type: 'place', x: 1 + i * 2, y: 2, dir: 0, machine }));
  act({ type: 'upgrade', x: 3, y: 2 });
  act({ type: 'setBatch', id: getEntity(state, 1, 2)!.id, x: 1, y: 2, size: 2, intervalSec: 3 });
  act({ type: 'setPower', x: 1, y: 2, on: false }, 480_000);
  expect(studentRows(room.leaderboard(), false)[0]).not.toHaveProperty('roundFlow');
  room.end(start + 600_000);
  const rows = studentRows(room.leaderboard(), true);
  expect(rows[0].throughputPerMin).toBe(0);
  expect(rows[0].roundFlow).toEqual({ deliveries: 160, throughputPerMin: 16, leadSec: 5.1 });
  const [, head, line] = resultsCsv(room, rows).trimEnd().split('\n');
  const read = (key: string) => line.split(',')[head.split(',').indexOf(key)];
  expect(read('recent_window_seconds')).toBe('60');
  expect(read('recent_all_throughput_per_min')).toBe('0');
  expect(read('recent_all_avg_lead_time_sec')).toBe('');
  expect(read('round_eligible_throughput_per_min')).toBe('16');
  expect(read('round_eligible_avg_lead_time_sec')).toBe('5.1');

  // A resale-eligible race includes the requested item alone. Older saves
  // without its historical lead time must leave that field unavailable.
  const mission = { item: 'steel_sheet', quantity: 10, manufacturedOnly: false };
  state.stats.sold.other = 5;
  expect(roundFlow(state, { mission })).toEqual(rows[0].roundFlow);
  delete state.stats.soldLeadTicks;
  expect(roundFlow(state, { mission }).leadSec).toBeUndefined();
});
