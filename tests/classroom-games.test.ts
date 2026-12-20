import { expect, it, vi } from 'vitest';
import { RoomCore, type RoomMeta } from '../server/room-core';
import { DEFAULT_DATA, kpis, type Action } from '../src/engine';
import { DEFAULT_COMPETITION } from '../src/client/scenario';
import { finalComparison } from '../src/client/class-report';

vi.mock('../src/client/i18n', () => ({ getLang: () => 'en', t: (s: string) => s }));

const start = 1_000_000;
const challenge = { item: 'steel_sheet', quantity: 40, minQuality: 100 };
function classroom(setup: Partial<RoomMeta>, setupMs = 0, names = ['A', 'B']) {
  const room = new RoomCore({
    code: 'ABC234', title: 'Sheet factory', hostKey: 'test', mapId: 'starter-workshop',
    durationSec: 300, status: 'lobby', createdAt: start, startedAt: 0, endedAt: 0, seed: 7,
    expansion: false, startTier: 1, maxTier: 1, defectRate: 0, creditLimit: 0, scenario: { capitalBudget: 400 }, ...setup,
  });
  const ids = names.map(name => {
    const joined = room.join(name, start);
    if (!joined.ok) throw new Error('Could not join');
    return joined.player.id;
  });
  expect(room.start(start)).toBeNull();
  const act = (id: string, action: Action, elapsedMs = setupMs) =>
    expect(room.act(id, action, 0, start + elapsedMs).ok).toBe(true);
  for (const id of ids) {
    for (const [i, machine] of ['extractor','melter','roller','sales_dock'].entries()) {
      act(id, { type: 'place', machine, x: 1 + 2*i, y: 2, dir: 0 });
    }
    expect(room.act(id, { type: 'place', machine: 'roller', x: 10, y: 2, dir: 0 }, 0, start + setupMs))
      .toMatchObject({ ok: false, error: 'Capital budget exceeded.' });
  }
  return { room, ids, act };
}

it('ranks three release rates under the default competition rules with a separate preparation clock', () => {
  const { room, ids, act } = classroom(DEFAULT_COMPETITION, 60_000, ['Full', 'Paced', 'Slow']);
  act(ids[1], { type: 'setRate', x: 1, y: 2, perMin: 40 });
  act(ids[2], { type: 'setRate', x: 1, y: 2, perMin: 30 });
  room.end(start + 720_000);
  const rows = room.leaderboard();
  expect(rows.map(r => [r.name, r.manufacturedSold, r.rank])).toEqual([
    ['Paced', 198, 1], ['Full', 199, 2], ['Slow', 148, 0],
  ]);
  expect(rows[0].score).toBeCloseTo(9.047, 3);
  expect(rows[1].score).toBeCloseTo(1.626, 3);
  expect(rows[2].score).toBeNull();
});

it.each(['delivery', 'efficiency', 'balanced', 'wip', 'lead', 'operating', 'roi'] as const)(
  'matches a five-minute sheet exercise scored by %s', scoring => {
    const { room, ids, act } = classroom(scoring === 'delivery'
      ? { mission: { item: challenge.item, quantity: challenge.quantity, manufacturedOnly: true } }
      : { scoring, challenge });
    act(ids[1], { type: 'setRate', x: 1, y: 2, perMin: 40 });
    room.end(start + 300_000);
    const rows = room.leaderboard();
    const [fast, paced] = ids.map(id => kpis(room.states.get(id)!, DEFAULT_DATA));
    expect(fast.operatingProfit).toBeCloseTo(451.33, 2);
    expect(paced.operatingProfit).toBeCloseTo(475.33, 2);
    expect(fast.throughputPerMin).toBe(20);
    expect(paced.throughputPerMin).toBe(20);
    expect(rows.map(r => r.rank)).toEqual([1, 2]);
    if (scoring === 'delivery') {
      expect(rows.map(r => r.mission?.finishTick)).toEqual([1230, 1250]);
      expect(rows[0].id).toBe(ids[0]);
    } else {
      expect(rows.map(r => r.manufacturedSold)).toEqual([98, 99]);
      expect(rows[0].id).toBe(ids[1]);
      expect(rows[0].qualityPct).toBe(100);
      expect(rows[0].costs?.capitalSpent).toBe(400);
      const comparison = finalComparison(rows, rows[1], String);
      expect(comparison).toContain('Round mean inventory');
      expect(comparison).toContain('475.33');
      expect(comparison).not.toMatch(/NaN|Infinity|undefined/);
    }
  },
);

it.each(['operating', 'roi', 'investment'] as const)(
  'selling all machines at the cutoff cannot improve %s or erase the working line', scoring => {
    const { room, ids, act } = classroom({ scoring, challenge });
    act(ids[0], { type: 'sell', x: 1, y: 2, w: 8, h: 2 }, 180_000);
    room.end(start + 180_000);
    const [sold, kept] = room.leaderboard();
    expect(sold.name).toBe('A');
    expect(sold.rank).toBe(1);
    expect(kept.rank).toBe(1);
    expect(sold.score).toBe(kept.score);
    expect(sold.profit - kept.profit).toBe(200);
    expect(sold.productiveLayout?.stations).toHaveLength(4);
    expect(sold.winnerLayout?.stations).toHaveLength(0);
    expect(sold.costs?.capitalSpent).toBe(400);
  },
);
