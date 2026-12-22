import type { BoardRow } from '../src/shared/protocol';

/** Official placing and points, then optional final operating results for the
 * cross-round comparison: eligible good deliveries, round mean inventory and
 * profit. Results stored by older servers hold only the first two values. */
export type Placing = [rank: number, points: number, output?: number | null, inventory?: number | null, profit?: number | null];

// Persist only the official global placing, points and three rounded final measures
// (about 25 bytes more per factory). A late entrant has no result for earlier
// rounds and receives zero for them.
export interface RoundResult {
  seed: number;
  places: Record<string, Placing>;
}

const finite = (v: number | null | undefined, digits: number) =>
  v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** digits) / 10 ** digits;

/** Measured values only. A missing counter is stored as null, never zero. */
function operations(r: BoardRow): [number | null, number | null, number | null] {
  const c = r.costs;
  const inventory = c?.elapsedTicks && c.inventoryTicks != null ? c.inventoryTicks / c.elapsedTicks : null;
  return [r.roundFlow?.deliveries ?? null, finite(inventory, 2), finite(r.profit, 2)];
}

export function roundResult(rows: BoardRow[], seed: number): RoundResult {
  const places: RoundResult['places'] = {};
  for (const r of rows) {
    const rank = r.mission?.finishTick === null ? 0 : r.rank;
    // At 500 factories adjacent ranks are 0.20 points apart. Whole-point
    // rounding would award first-place points to the next two ranks as well.
    places[r.id] = [rank, rank ? Math.round(10_000 * (rows.length + 1 - rank) / rows.length) / 100 : 0, ...operations(r)];
  }
  return { seed, places };
}

type SeriesRound = NonNullable<BoardRow['series']>['rounds'][number];

/** Attach cumulative results without changing the order of the round leaderboard. */
export function scoreSeries(rows: BoardRow[], seed: number, past: RoundResult[] = []) {
  const results = [...past, roundResult(rows, seed)];
  for (const r of rows) {
    const rounds = results.map(({ seed, places }): SeriesRound => {
      const placing = places[r.id];
      const [rank, points] = placing ?? [0, 0];
      // Absent factories and older stored results have no measured operations.
      return { seed, rank, points, ...(placing && placing.length > 2 && {
        output: placing[2] ?? null, inventory: placing[3] ?? null, profit: placing[4] ?? null }) };
    });
    // Add integer hundredths so replaying the same results in another order
    // cannot break a genuine tie due to floating point accumulation.
    const hundredths = rounds.reduce((sum, x) => sum + Math.round(x.points * 100), 0);
    r.series = { rank: 0, points: hundredths / 100, rounds };
  }
  const ordered = rows.map(r => r.series!).sort((a, b) => b.points - a.points);
  ordered.forEach((s, i) => {
    if (s.points) s.rank = i && s.points === ordered[i - 1].points ? ordered[i - 1].rank : i + 1;
  });
}

// Keep the student payload bounded even for a 500-way tie.
export function topRows(rows: BoardRow[]) {
  return rows.slice(0, 10).concat(rows.slice(10).filter(r => r.series?.rank === 1).slice(0, 10));
}
