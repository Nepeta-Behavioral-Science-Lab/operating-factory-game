import { expect, it } from 'vitest';
import { RoomCore, resultsCsv, studentRows, type RoomMeta } from '../server/room-core';
import { serialize, deserialize } from '../src/engine';

const start = 1_000_000;
const room = (overrides: Partial<RoomMeta> = {}) => new RoomCore({
  code: 'ABC234', title: 'Room', hostKey: 'key', mapId: 'starter-workshop', durationSec: 600,
  status: 'lobby', createdAt: start, startedAt: 0, endedAt: 0, seed: 7, scenario: { advanced: true }, ...overrides,
});

it('closes enrollment exactly at production start, keeping saved seats and paused preparation open', () => {
  const core = room({ preparationSec: 120, lockEnrollment: true });
  const first = core.join('Ann', start);
  if (!first.ok) throw new Error(first.error);
  expect(core.start(start)).toBeNull();
  expect(core.info(true).lockEnrollment).toBe(true);
  core.setPaused(true, start + 60_000);
  expect(core.join('Ben', start + 240_000).ok).toBe(true);
  core.setPaused(false, start + 240_000);
  expect(core.join('Cam', start + 299_999).ok).toBe(true);
  expect(core.join('Dan', start + 300_000).ok).toBe(false);
  core.setPaused(true, start + 301_000);
  expect(core.join('Eva', start + 310_000).ok).toBe(false);
  expect(core.auth(first.player.id, first.player.token)).toEqual(first.player);
  expect(core.players.size).toBe(3);
});

it('reports factory exposure and settled orders after reload without revealing live results', () => {
  const core = room();
  core.join('Ann', start);
  core.start(start);
  core.setPaused(true, start + 240_000);
  const late = core.join('Ben', start + 270_000);
  if (!late.ok) throw new Error(late.error);
  core.setPaused(false, start + 300_000);
  const id = late.player.id;
  core.states.set(id, deserialize(serialize(core.states.get(id)!)));
  expect(studentRows(core.leaderboard(), false)[0].costs).toBeUndefined();
  core.end(start + 660_000);
  const rows = core.leaderboard();
  expect(rows.find(r => r.id !== id)?.costs).toMatchObject({ participationTicks: 6000, eligibleOrders: 10 });
  expect(rows.find(r => r.id === id)?.costs).toMatchObject({
    elapsedTicks: 6000, participationTicks: 3600, eligibleOrders: 6, ordersMissed: 6,
  });
  const [, head, ...records] = resultsCsv(core, rows).trim().split(/\r?\n/).map(line => line.split(','));
  const row = records.find(cells => cells[1] === 'Ben')!;
  expect(row).toHaveLength(head.length);
  expect(row[head.indexOf('factory_entry_seconds')]).toBe('240');
  expect(row[head.indexOf('participation_seconds')]).toBe('360');
  expect(row[head.indexOf('eligible_orders')]).toBe('6');
});

it('retains the original factory start time when a teammate arrives late', () => {
  const core = room({ teamSize: 2, teamCount: 1 });
  core.join('Ann', start);
  expect(core.start(start, true)).toBeNull();
  expect(core.join('Ben', start + 77_000).ok).toBe(true);
  core.end(start + 90_000);
  expect(core.leaderboard()[0].costs).toMatchObject({ participationTicks: 900, eligibleOrders: 1 });
});
