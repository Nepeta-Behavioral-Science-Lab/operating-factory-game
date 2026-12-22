import { expect, it } from 'vitest';
import { RoomCore, resultsCsv, studentRows, type RoomMeta } from '../server/room-core';
import { measureHead } from '../server/measures-csv';
import { DEFAULT_DATA as data, type Action } from '../src/engine';

const start = 1_000_000;
const room = (overrides: Partial<RoomMeta> = {}) => new RoomCore({
  code: 'ABC234', title: 'Room', hostKey: 'key', mapId: 'starter-workshop', durationSec: 600,
  status: 'lobby', createdAt: start, startedAt: 0, endedAt: 0, seed: 7, ...overrides,
});
const line: Action[] = [
  { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 },
  { type: 'place', machine: 'conveyor', x: 3, y: 2, dir: 0 },
  { type: 'place', machine: 'sales_dock', x: 4, y: 2, dir: 0 },
];

it('reports rolling, participation and shared-clock means for a late entrant after an early stop', () => {
  const core = room();
  const ann = core.join('Ann', start);
  if (!ann.ok) throw new Error(ann.error);
  core.start(start);
  const late = core.join('Ben', start + 420_000);
  if (!late.ok) throw new Error(late.error);
  for (const a of line) core.act(late.player.id, a, 0, start + 420_000);
  expect(studentRows(core.leaderboard(), false).every(r => !r.debrief)).toBe(true);
  core.end(start + 480_000); // stopped two minutes early
  const rows = core.leaderboard();
  const ben = rows.find(r => r.id === late.player.id)!;
  const m = ben.debrief!.measures!;
  const c = ben.costs!;
  expect(c.elapsedTicks).toBe(480 * data.tickRate);
  expect(c.participationTicks).toBe(60 * data.tickRate);
  expect(m.inventory.round).toBeCloseTo(c.inventoryTicks! / c.elapsedTicks!, 12);
  expect(m.inventory.participation).toBeCloseTo(c.inventoryTicks! / c.participationTicks!, 12);
  expect(m.inventory.participation! / m.inventory.round!).toBeCloseTo(8, 9);
  expect(m.inventory.rolling60).not.toBeNull();
  expect(m.materials?.difference).toBe(0);
  expect(m.materials?.released).toBeGreaterThan(0);
  expect(m.stationTime?.stations).toBe(1);
  const annRow = rows.find(r => r.id === ann.player.id)!;
  expect(annRow.debrief!.measures!.inventory.round).toBe(0);
  expect(annRow.debrief!.measures!.stationTime?.stations).toBe(0);

  const [, head, ...records] = resultsCsv(core, rows).trim().split(/\r?\n/).map(l => l.split(','));
  const at = head.indexOf('manufactured_lead_ticks') + 1;
  expect(head.slice(at, at + measureHead.length)).toEqual(measureHead);
  const row = records.find(cells => cells[1] === 'Ben')!;
  expect(row).toHaveLength(head.length);
  const col = (k: string) => row[head.indexOf(k)];
  expect(Number(col('participation_mean_inventory'))).toBeCloseTo(m.inventory.participation!, 3);
  expect(Number(col('round_mean_inventory_shared_clock'))).toBeCloseTo(Number(col('round_mean_inventory')), 3);
  expect(col('units_difference')).toBe('0');
  expect(col('participation_seconds')).toBe('60');
});

it('leaves measure columns blank for results without measures', () => {
  const core = room();
  core.join('Ann', start);
  core.start(start);
  const rows = core.leaderboard().map(({ debrief, ...r }) => r);
  const [, head, record] = resultsCsv(core, rows).trim().split(/\r?\n/).map(l => l.split(','));
  const at = head.indexOf('rolling_60s_mean_inventory');
  expect(record.slice(at, at + measureHead.length).every(v => v === '')).toBe(true);
});
