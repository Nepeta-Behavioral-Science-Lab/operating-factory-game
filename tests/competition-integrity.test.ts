import { describe, expect, it } from 'vitest';
import { RoomCore, boardCsv, rankBoardRows, resultsCsv, voidUnplayedRound, type RoomMeta } from '../server/room-core';
import {
  DEFAULT_DATA as data, STALE_TARGET, applyAction, bindActionTargets, createGame, getEntity, newPlacementNonce,
  sameActionTargets, STARTER_MAP, targetNonces, validNonce, type Action,
} from '../src/engine';
import type { BoardRow } from '../src/shared/protocol';

const T0 = 3_000_000;
const meta = (over: Partial<RoomMeta> = {}): RoomMeta => ({
  code: 'FAIR23', title: 'Integrity', hostKey: 'k', mapId: 'starter-workshop', durationSec: 600,
  status: 'lobby', createdAt: T0, startedAt: 0, endedAt: 0, seed: 5, ...over,
});

function teamRoom() {
  const r = new RoomCore(meta({ teamSize: 2, teamCount: 2 }));
  const code = r.teams.get('T1')!.code;
  const ids = ['Amy', 'Ben'].map(n => { const j = r.join(n, T0, code); if (!j.ok) throw new Error(j.error); return j.player.id; });
  expect(r.start(T0)).toBeNull();
  return { r, a: ids[0], b: ids[1], s: () => r.states.get('T1')! };
}

const place = (nonce?: string): Action => ({ type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0, ...(nonce && { nonce }) });

describe('placement nonces', () => {
  it('rejects commands aimed at a rival prediction with the same type, cell and numeric id', () => {
    const { r, a, b, s } = teamRoom();
    // Both clients predict from the same board: nextId 1 and an empty tile.
    const predictedA = createGame(STARTER_MAP, 5), predictedB = createGame(STARTER_MAP, 5);
    const na = newPlacementNonce(), nb = newPlacementNonce();
    expect(na).not.toBe(nb);
    expect(applyAction(predictedA, data, place(na)).ok).toBe(true);
    expect(applyAction(predictedB, data, place(nb)).ok).toBe(true);
    expect(getEntity(predictedB, 1, 1)!.id).toBe(getEntity(predictedA, 1, 1)!.id);
    expect(r.act(a, place(na), 0, T0 + 100)).toMatchObject({ ok: true, nonce: na });
    expect(r.act(b, place(nb), 0, T0 + 110).ok).toBe(false);
    for (const action of [
      { type: 'remove', x: 1, y: 1 },
      { type: 'sell', x: 1, y: 1, w: 1, h: 1 },
      { type: 'rotate', x: 1, y: 1 },
      { type: 'setPower', x: 1, y: 1, on: false },
    ] as Action[]) {
      const ghost = bindActionTargets(predictedB, action);
      expect(targetNonces(ghost)).toEqual([nb]);
      expect(r.act(b, ghost, 0, T0 + 120)).toMatchObject({ ok: false, error: STALE_TARGET });
    }
    expect(getEntity(s(), 1, 1)).toMatchObject({ type: 'extractor', nonce: na, off: false });
    // Teammates still edit the confirmed station, bound from the shared snapshot.
    const shared = JSON.parse(JSON.stringify(s()));
    expect(r.act(b, bindActionTargets(shared, { type: 'setPower', x: 1, y: 1, on: false }), 0, T0 + 130).ok).toBe(true);
    expect(r.act(a, bindActionTargets(predictedA, { type: 'remove', x: 1, y: 1 }), 0, T0 + 140).ok).toBe(true);
    expect(getEntity(s(), 1, 1)).toBeUndefined();
    // Undo restores the station with its nonce, and the undo names it exactly.
    expect(r.act(a, bindActionTargets(s(), { type: 'undoSell' }), 0, T0 + 150).ok).toBe(true);
    expect(getEntity(s(), 1, 1)?.nonce).toBe(na);
  });

  it('server verifies nonce format and uniqueness and keeps legacy commands working', () => {
    const { r, a, b, s } = teamRoom();
    expect(r.act(a, place('bad nonce!'), 0, T0 + 100)).toMatchObject({ ok: false, error: 'Invalid action.' });
    expect(validNonce('short')).toBe(false);
    expect(r.act(a, place('abcdefgh1234'), 0, T0 + 110).ok).toBe(true);
    const again = { type: 'place', machine: 'conveyor', x: 3, y: 1, dir: 0, nonce: 'abcdefgh1234' } as Action;
    expect(r.act(b, again, 0, T0 + 120)).toMatchObject({ ok: false, error: 'Invalid action.' });
    // A legacy client without nonces: place, then a server-verified id still works.
    const legacy = { type: 'place', machine: 'conveyor', x: 3, y: 1, dir: 0 } as Action;
    const res = r.act(b, legacy, 0, T0 + 130);
    expect(res.ok).toBe(true);
    expect(res.nonce).toBeUndefined();
    const id = getEntity(s(), 3, 1)!.id;
    expect(r.act(a, { type: 'rotate', x: 3, y: 1, id }, 0, T0 + 140).ok).toBe(true);
    // A null nonce names a station without one; it never matches a nonce-bearing station.
    expect(sameActionTargets(s(), { type: 'rotate', x: 3, y: 1, id, nonce: null }, true)).toBe(true);
    expect(sameActionTargets(s(), { type: 'rotate', x: 1, y: 1, id: getEntity(s(), 1, 1)!.id, nonce: null }, true)).toBe(false);
    // Missing ids are still required for team commands.
    expect(r.act(a, { type: 'remove', x: 3, y: 1 }, 0, T0 + 150)).toMatchObject({ ok: false, error: STALE_TARGET });
  });

  it('free play ignores nonces and synthetic solo commands stay valid', () => {
    const g = createGame(STARTER_MAP, 1);
    expect(applyAction(g, data, place()).ok).toBe(true);
    expect(getEntity(g, 1, 1)?.nonce).toBeUndefined();
    expect(sameActionTargets(g, { type: 'remove', x: 1, y: 1 })).toBe(true);
    const solo = new RoomCore(meta());
    const j = solo.join('Solo', T0); if (!j.ok) throw new Error(j.error);
    solo.start(T0);
    expect(solo.act(j.player.id, place(), 0, T0 + 100).ok).toBe(true);
    expect(solo.act(j.player.id, { type: 'remove', x: 1, y: 1 }, 0, T0 + 200).ok).toBe(true);
  });
});

describe('unplayed rounds', () => {
  function prepRoom(over: Partial<RoomMeta> = {}) {
    const r = new RoomCore(meta({ preparationSec: 120, ...over }));
    const ids = ['Amy', 'Ben'].map(n => { const j = r.join(n, T0, ''); if (!j.ok) throw new Error(j.error); return j.player.id; });
    r.start(T0);
    return { r, ids };
  }

  it.each(['worth', 'profit', 'operating', 'throughput'] as const)('awards no rank, winner or score for %s when ended during preparation', scoring => {
    const { r, ids } = prepRoom({ scoring });
    expect(r.act(ids[0], { type: 'place', machine: 'conveyor', x: 3, y: 1, dir: 0 }, 0, T0 + 5_000, true).ok).toBe(true);
    r.end(T0 + 15_000);
    const rows = r.leaderboard();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ rank: 0, unplayed: true });
      expect(row.winnerLayout).toBeUndefined();
      if (row.score !== undefined) expect(row.score).toBeNull();
    }
    const csv = resultsCsv(r, rows).split('\n');
    expect(csv[2].startsWith(',')).toBe(true);
  });

  it('gives zero series points for the void round and still allows the next round', () => {
    const { r } = prepRoom({ rounds: 3 });
    r.end(T0 + 15_000);
    const rows = r.leaderboard();
    expect(rows.every(row => row.series?.points === 0 && row.series.rank === 0)).toBe(true);
    expect(r.nextRound(T0 + 20_000, 1)).toBeNull();
    // Placing and points, then operations. No production time leaves the mean inventory unmeasured.
    expect(Object.values(r.meta.past![0].places).map(p => p.slice(0, 2))).toEqual([[0, 0], [0, 0]]);
    expect(Object.values(r.meta.past![0].places).every(p => p[3] === null)).toBe(true);
  });

  it('keeps played rounds and rows without elapsed time unchanged', () => {
    const { r } = prepRoom();
    r.end(T0 + 125_000);
    expect(r.leaderboard().some(row => row.rank === 1 && !row.unplayed)).toBe(true);
    const legacy = [{ id: 'a', name: 'A', rank: 1 }] as BoardRow[];
    expect(voidUnplayedRound(legacy)).toBe(false);
    expect(legacy[0].rank).toBe(1);
  });
});

describe('delivery race without a finisher', () => {
  it('keeps progress ranks but no winner layout or series points', () => {
    const r = new RoomCore(meta({ mission: { item: 'copper_wire', quantity: 50 }, rounds: 3 }));
    for (const n of ['Amy', 'Ben']) { const j = r.join(n, T0); if (!j.ok) throw new Error(j.error); }
    r.start(T0);
    r.end(T0 + 60_000);
    const rows = r.leaderboard();
    expect(rows.every(row => row.rank === 1 && row.mission?.finishTick === null)).toBe(true);
    expect(rows.some(row => row.winnerLayout || row.productiveLayout)).toBe(false);
    expect(rows.every(row => row.series?.points === 0)).toBe(true);
  });
});

describe('cent precision', () => {
  const row = (id: string, profit: number, netWorth: number): BoardRow => ({
    id, name: id, rank: 0, profit, netWorth, revenue: 1000, throughputPerMin: 0, wip: 0, leadSec: 0, machines: 0,
    defectsReturned: 0, defectsCaught: 0, score: profit,
  });

  it('ranks cash change and net worth by cents and exports them', () => {
    const rows = rankBoardRows([row('a', 518.19, 5518.19), row('b', 518.25, 5518.25), row('c', 518.25, 5518.25)], undefined, 'profit');
    expect(rows.map(r => [r.id, r.rank])).toEqual([['b', 1], ['c', 1], ['a', 3]]);
    expect(rankBoardRows([row('a', 0, 5518.19), row('b', 0, 5518.2)]).map(r => r.id)).toEqual(['b', 'a']);
    const csv = boardCsv({ title: 'T', code: 'C', durationSec: 600, scoring: 'profit' }, rows, new Map());
    expect(csv).toContain(',518.25,');
    expect(csv).toContain(',5518.19,');
  });

  it('reports leaderboard net worth and cash change to the cent', () => {
    const r = new RoomCore(meta({ scoring: 'profit' }));
    const j = r.join('Amy', T0); if (!j.ok) throw new Error(j.error);
    r.start(T0);
    expect(r.act(j.player.id, { type: 'place', machine: 'conveyor', x: 3, y: 1, dir: 0 }, 0, T0 + 100).ok).toBe(true);
    const [lead] = r.leaderboard();
    const w = lead.worth!;
    expect(lead.netWorth).toBe(Math.round((w.cash + w.equipment + w.land) * 100) / 100);
    expect(Math.round(lead.profit * 100) / 100).toBe(lead.profit);
    expect(lead.score).toBe(lead.profit);
  });
});
