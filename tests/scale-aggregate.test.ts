// Aggregate in-process validation for 1000 and 2000 synthetic students.
// Each aggregate is independent 500-player campaigns (the public cap), compared with
// each other; it is never ranked as a single 1000- or 2000-player competition.
// Run alone: npm test -- tests/scale-aggregate.test.ts
// Skip inside a full npm test with SCALE_AGGREGATE=0. Prints one bounded latency line per size.
import { describe, expect, it } from 'vitest';
import { MAX_CAMPAIGN_PLAYERS } from '../src/shared/protocol';
import { DEFAULT_RULES, STRATEGIES, runScale } from './scale-harness';

const enabled = typeof process === 'undefined' || process.env.SCALE_AGGREGATE !== '0';

describe.skipIf(!enabled)('aggregate scale (multiple 500-player campaigns)', () => {
  it.each([1000, 2000])('%i students: every campaign grades identical strategies identically', players => {
    const report = runScale({ players, pause: { atSec: 200, forSec: 30 }, faultAtSec: 320, reconnectAtSec: [120, 420] });
    expect(report.campaigns).toHaveLength(players / MAX_CAMPAIGN_PLAYERS);
    const signature = (c: number) => {
      const by = new Map(report.campaigns[c].seats.map(s => [s.id, s.strategy]));
      const out: Record<string, string> = {};
      for (const row of report.boards[c]) out[by.get(row.id)!] = JSON.stringify([row.rank, row.score, row.manufacturedSold, row.costs?.inventoryTicks]);
      return out;
    };
    const first = signature(0);
    expect(Object.keys(first)).toHaveLength(STRATEGIES.length);
    for (let c = 1; c < report.campaigns.length; c++) expect(signature(c)).toEqual(first);
    const ids = new Set<string>();
    for (const [c, rows] of report.boards.entries()) {
      // Each campaign is full, ranked on its own, and shares no factory with another.
      expect(rows).toHaveLength(MAX_CAMPAIGN_PLAYERS);
      const own = new Set(report.campaigns[c].seats.map(s => report.campaigns[c].code + '/' + s.id));
      for (const r of rows) {
        expect(own.has(report.campaigns[c].code + '/' + r.id)).toBe(true);
        ids.add(r.id);
      }
      for (const h of report.campaigns[c].heats) {
        expect(h.meta.status).toBe('ended');
        for (const s of h.states.values()) expect(s.tick).toBe(DEFAULT_RULES.durationSec * 10);
      }
      // Meaningful scoring: several distinct graded scores, a winner, and unqualified rank 0.
      const graded = rows.filter(r => r.score != null);
      expect(new Set(graded.map(r => r.score)).size).toBeGreaterThan(1);
      expect(graded.every(r => r.rank > 0 && r.manufacturedSold! >= DEFAULT_RULES.challenge.quantity)).toBe(true);
      expect(rows.filter(r => r.score == null).every(r => r.rank === 0)).toBe(true);
      expect(rows.some(r => r.rank === 1)).toBe(true);
    }
    expect(ids.size).toBe(players);
    expect(new Set(report.pausedTicks)).toEqual(new Set([2000]));
    // Latency is reported for the record, never asserted: results must not depend on host speed.
    console.log('[scale] ' + JSON.stringify({ players, campaigns: report.campaigns.length, wallMs: report.wallMs, latencyMs: report.latency }));
    expect(report.latency.reconnect.n).toBe(players * 2);
  }, 600_000);
});
