import { expect, it } from 'vitest';
import { RoomCore, studentRows, type RoomMeta } from '../server/room-core';
import { winningPlan } from '../src/client/winning-plan';
import { deserialize, serialize, type Action } from '../src/engine';

const start = 1_000_000;
const teardown: Action = { type: 'sell', x: 1, y: 2, w: 8, h: 2 };
const upgrade: Action = { type: 'upgrade', x: 1, y: 2 };

function buildLine(settings: Partial<RoomMeta>) {
  const room = new RoomCore({
    code: 'ABC234', title: 'Class', hostKey: 'k', mapId: 'starter-workshop', durationSec: 600,
    status: 'lobby', createdAt: start, startedAt: 0, endedAt: 0, seed: 7, defectRate: 0, ...settings,
  });
  const joined = room.join('Amy', start);
  if (!joined.ok) throw new Error(joined.error);
  const id = joined.player.id;
  room.start(start);
  const act = (action: Action, ms: number) => expect(room.act(id, action, 0, start + ms).ok).toBe(true);
  for (const [i, machine] of ['extractor', 'melter', 'roller', 'sales_dock'].entries()) {
    act({ type: 'place', x: 1 + i * 2, y: 2, dir: 0, machine }, 0);
  }
  return { room, act, state: room.states.get(id)! };
}

it('shows the latest shipping line alongside an empty closing floor only after the round ends', () => {
  const { room, act } = buildLine({ scoring: 'throughput' });
  act(upgrade, 30_000);
  act(teardown, 90_000);
  expect(winningPlan(room.leaderboard())).toBe('');
  room.end(start + 91_000);
  const rows = room.leaderboard();
  expect(rows[0].winnerLayout?.stations).toEqual([]);
  expect(rows[0].productiveLayout?.stations).toHaveLength(4);
  expect(rows[0].productiveLayout?.stations[0]).toMatchObject({ type: 'extractor', level: 2 });
  expect(studentRows(rows, false)[0]).not.toHaveProperty('productiveLayout');
  const html = winningPlan(rows);
  expect(html).toContain('<rect');
  expect(html).toContain('last qualifying shipment');
  expect(html).toContain('Closing layout');
});

it('ignores unrelated manufactured output and purchases in a product challenge', () => {
  const { room, act, state } = buildLine({ scoring: 'throughput',
    challenge: { item: 'steel_sheet', quantity: 1, minQuality: 0 } });
  act(upgrade, 30_000);
  // Other product sales and resold sheets share the same simulation tick.
  state.stats.manufacturedSold!.steel_billet = 1;
  state.stats.sold.steel_billet = 1;
  state.stats.sold.steel_sheet += 1;
  state.stats.exits += 2;
  act(teardown, 30_000);
  room.end(start + 31_000);
  expect(room.leaderboard()[0].productiveLayout?.stations[0]).toMatchObject({ type: 'extractor', level: 1 });
});

it.each([['throughput', 1], ['profit', 2]] as const)('applies the %s sale rule after an upgrade', (scoring, level) => {
  const { room, act, state } = buildLine({ scoring });
  act(upgrade, 30_000);
  state.stats.sold.steel_sheet += 1; // resale, no additional manufacturing
  state.stats.exits += 1;
  act(teardown, 30_000);
  room.end(start + 31_000);
  expect(room.leaderboard()[0].productiveLayout?.stations[0].level).toBe(level);
});

it('does not show an obsolete line after a new qualifying sale from the closing layout', () => {
  const { room, act } = buildLine({ scoring: 'profit' });
  act(upgrade, 30_000);
  room.end(start + 90_000);
  const [winner] = room.leaderboard();
  expect(winner.productiveLayout).toBeUndefined();
  expect(winner.winnerLayout?.stations[0].level).toBe(2);
});

it.each([false, true])('can debrief goods shipped from storage after a teardown and restart (mission %s)', delivery => {
  const item = 'steel_sheet';
  const { room, act, state } = buildLine({
    scenario: { advanced: true, seed: 7, mtbfSec: 86400, repairSec: 5 },
    ...(delivery ? { mission: { item, quantity: 10, manufacturedOnly: true } }
      : { scoring: 'lead' as const, challenge: { item, quantity: 10, minQuality: 100 } }),
  });
  act({ type: 'setFulfillment', policy: 'stock' }, 0);
  act(teardown, 60_000);
  expect(state.market!.stock).toHaveLength(19);
  expect(state.stats.exits).toBe(0);
  const id = [...room.states.keys()][0];
  room.states.set(id, deserialize(serialize(state)));
  act({ type: 'setFulfillment', policy: 'spot' }, 61_000);
  room.end(start + 180_000);
  const [winner] = room.leaderboard();
  expect(winner.rank).toBe(1);
  expect(winner.winnerLayout?.stations).toHaveLength(0);
  expect(winner.productiveLayout?.stations).toHaveLength(4);
  expect(winner.productiveLayout?.fromStock).toBe(true);
  expect(winningPlan([winner])).toContain('qualifying finished stock');
});
