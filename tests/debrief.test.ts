import { expect, it } from 'vitest';
import { RoomCore, studentRows, type RoomMeta } from '../server/room-core';
import { deserialize, getEntity, serialize, type Action } from '../src/engine';

const start = 1_000_000;
function factory(overrides: Partial<RoomMeta> = {}) {
  const room = new RoomCore({
    code: 'ABC234', title: 'Class', hostKey: 'k', mapId: 'starter-workshop', durationSec: 600,
    status: 'lobby', createdAt: start, startedAt: 0, endedAt: 0, seed: 7, defectRate: 0,
    challenge: { item: 'steel_sheet', quantity: 160, minQuality: 100 }, scoring: 'efficiency', ...overrides,
  });
  const joined = room.join('Amy', start);
  if (!joined.ok) throw new Error(joined.error);
  const id = joined.player.id;
  expect(room.start(start)).toBeNull();
  const act = (action: Action, ms = 0) => expect(room.act(id, action, 0, start + ms).ok).toBe(true);
  const state = () => room.states.get(id)!;
  const line = () => ['extractor', 'melter', 'roller', 'sales_dock'].forEach((machine, i) =>
    act({ type: 'place', x: 1 + i * 2, y: 2, dir: 0, machine }));
  return { room, id, act, state, line };
}

it('only releases cumulative samples, decisions and closing settings after production ends', () => {
  const { room, id, line, act, state } = factory({ preparationSec: 120 });
  line();
  act({ type: 'setRate', x: 1, y: 2, perMin: 40 });
  act({ type: 'setBufferCap', x: 5, y: 2, cap: 1 });
  act({ type: 'upgrade', x: 3, y: 2 });
  const production = start + 120_000;
  room.advanceAll(production + 10_000);
  const first = [100, state().stats.wipIntegral, state().stats.sold.steel_sheet];
  expect(first[2]).toBeGreaterThan(0);
  expect(room.leaderboard()[0]).not.toHaveProperty('debrief');
  expect(room.setPaused(true, production + 11_000)).toBeNull();
  room.states.set(id, deserialize(serialize(state())));
  expect(room.setPaused(false, production + 71_000)).toBeNull();
  act({ type: 'setBatch', id: getEntity(state(), 1, 2)!.id, x: 1, y: 2, size: 2, intervalSec: 3 }, 193_000);
  act({ type: 'setPower', x: 5, y: 2, on: false }, 201_000);
  room.end(production + 82_999);
  const rows = room.leaderboard();
  const d = rows[0].debrief!;
  expect(d.samples).toHaveLength(4);
  expect(d.samples[0]).toEqual([0, 0, 0]);
  expect(d.samples[1]).toEqual(first);
  expect(d.samples[2][0]).toEqual(200);
  expect(d.samples[3]).toEqual([229, rows[0].costs!.inventoryTicks, rows[0].manufacturedSold]);
  expect(d.settings).toEqual([
    ['extractor', 1, 2, 1, null, 2, 3, null, false],
    ['melter', 3, 2, 2, null, null, null, 4, false],
    ['roller', 5, 2, 1, null, null, null, 1, true],
  ]);
  expect(d.events.map(([tick, kind]) => [tick, kind]).slice(-2)).toEqual([[130, 'setBatch'], [210, 'setPower']]);
  expect(d.partial).toBeUndefined();
  expect(studentRows(rows, false)[0]).not.toHaveProperty('debrief');
  expect(studentRows(rows, true)[0].debrief).toEqual(d);
  expect(room.leaderboard()).toEqual(rows);
});

it('keeps the known idle interval for late entrants and flags incomplete legacy histories', () => {
  const { room, id, state, line } = factory();
  line();
  room.advanceAll(start + 25_000);
  delete state().roundTrace;
  const late = room.join('Bo', start + 25_000);
  expect(late.ok).toBe(true);
  room.end(start + 30_000);
  const rows = room.leaderboard();
  const restored = rows.find(r => r.id === id)!.debrief!;
  expect(restored.partial).toBe(true);
  expect(restored.samples.map(([tick]) => tick)).toEqual([0, 250, 300]);
  const idle = rows.find(r => r.id !== id)!.debrief!;
  expect(idle.samples).toEqual([[0, 0, 0], [250, 0, 0], [300, 0, 0]]);
  expect(idle.partial).toBeUndefined();
});

it.each([
  ['challenge', 5], ['mission-made', 5], ['mission-all', 7], ['open', 10],
] as const)('counts the right deliveries for %s even after the target is met', (mode, expected) => {
  const { room, state } = factory(mode === 'challenge' ? {} : {
    challenge: undefined, scoring: 'worth', mission: mode === 'open' ? undefined :
      { item: 'steel_sheet', quantity: 1, manufacturedOnly: mode === 'mission-made' },
  });
  state().stats.sold = { steel_sheet: 7, steel_billet: 3 };
  state().stats.manufacturedSold = { steel_sheet: 5, steel_billet: 1 };
  room.end(start + 10_000);
  expect(room.leaderboard()[0].debrief!.samples).toEqual([[0, 0, 0], [100, 0, expected]]);
});

it('bounds even long rounds and keeps early placements and the latest control edits', () => {
  const { room, line, act } = factory({ durationSec: 10_800 });
  line();
  for (let i = 0; i < 50; i++) act({ type: 'setPower', x: 1, y: 2, on: i % 2 === 0 }, i * 1000);
  act({ type: 'setRate', x: 1, y: 2, perMin: 40 }, 50_000);
  room.end(start + 10_800_000);
  const d = room.leaderboard()[0].debrief!;
  expect(d.partial).toBe(true);
  expect(d.samples).toHaveLength(61);
  expect(d.samples.at(-1)![0]).toBe(108_000);
  expect(d.events).toHaveLength(24);
  expect(d.events.slice(0, 4).every(([, kind]) => kind === 'place')).toBe(true);
  expect(d.events.at(-1)!.slice(0, 3)).toEqual([500, 'setRate', '40']);
  expect(d.settings[0][4]).toBe(40);
  expect(JSON.stringify(d).length).toBeLessThan(4500);
});

it.each(['efficiency','quality','throughput','roi'] as const)('excludes resold materials from %s charts without a common product', scoring => {
  const { room, state } = factory({ scoring, challenge: undefined });
  state().stats.sold = { steel_scrap: 30, steel_sheet: 12 };
  state().stats.manufacturedSold = { steel_sheet: 12 };
  room.end(start + 10_000);
  const [row] = room.leaderboard();
  expect(row.manufacturedSold).toBe(12);
  expect(row.debrief!.samples.at(-1)![2]).toBe(row.manufacturedSold);
});

it('rejects incomplete or unsupported actions without interrupting a team before or after the countdown', () => {
  const { room, id, state } = factory({ preparationSec: 120 });
  for (const now of [start, start+120_000]) {
    for (const action of [null, undefined, { type: 'unsupported' }]) {
      expect(room.act(id, action as unknown as Action, 0, now).ok).toBe(false);
    }
  }
  expect(state().stats.capitalSpent).toBe(0);
  expect(room.act(id, { type:'place', machine:'melter', x:3, y:2, dir:0 }, 0, start+120_000).ok).toBe(true);
});

it('tracks actual investment changes without charging preparation refunds, cancelled actions or sales twice', () => {
  const { room, line, act, state, id } = factory({preparationSec: 120, scenario: {capitalBudget: 500}});
  line();
  act({ type:'remove', x: 3, y: 2 });
  act({ type:'place', machine: 'melter', x: 3, y: 2, dir: 0 });
  act({ type:'upgrade', x: 3, y: 2 }, 240_000);
  const spent = state().stats.capitalSpent!;
  expect(spent).toBeGreaterThan(400);
  expect(room.act(id, {type:'upgrade', x:3,y:2}, 0, start + 240_001).ok).toBe(false);
  room.states.set(id, deserialize(serialize(state())));
  act({ type:'remove', x: 3, y: 2 }, 300_000);
  room.end(start + 480_000);
  const row = room.leaderboard()[0];
  expect(row.debrief?.investments).toEqual({opening:400, changes:[[1200,spent - 400]]});
  expect(row.costs?.capitalSpent).toBe(spent);
});
