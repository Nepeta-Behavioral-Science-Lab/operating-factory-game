// Phase 6 large-scale validation on the real RoomCore + engine (in-process, virtual clock).
//
// Quick mode (part of npm test): 500 synthetic students in one campaign of 20 heats,
// the full default challenge (2 min preparation + 10 min production, 160 sheets, $500),
// plus a three-round standalone series.
//
// Larger aggregates (independent 500-player campaigns, never one 2000-player competition):
//   SCALE_PLAYERS=1000 npx vitest run tests/scale-validation.test.ts
//   SCALE_PLAYERS=2000 npx vitest run tests/scale-validation.test.ts
// Optional: SCALE_SERIES_PLAYERS=400 (standalone room cap). Each run prints one bounded
// latency line (p50/p95/max in ms). Real-time loopback Worker soak: tests/worker-scale.mjs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { rankBoardRows, studentRows } from '../server/room-core';
import { MAX_CAMPAIGN_PLAYERS, type BoardRow } from '../src/shared/protocol';
import {
  DEFAULT_RULES, HEAT_SIZE, STRATEGIES, expectedEfficiency, parseCsv, percentiles, replay, restoreHeat,
  SERIES_PAUSE_SEC, WORKER_PLANS, layoutSignature, runScale, runSeries, strategyOf, workerCampaignBody, workerLayouts,
  workerQualifyingSec, workerReference, type ScaleReport, type Strategy,
} from './scale-harness';

const env = (key: string, fallback: number) => {
  const raw = typeof process !== 'undefined' ? process.env[key] : undefined;
  const n = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(key + ' must be a positive integer');
  return n;
};
const PLAYERS = env('SCALE_PLAYERS', 500);
const SERIES_PLAYERS = env('SCALE_SERIES_PLAYERS', 70);
const TIMEOUT = 60_000 + PLAYERS * 300;

let report: ScaleReport;
const strategyRows = (rows: BoardRow[], seats: { id: string; strategy: Strategy }[]) => {
  const by = new Map(seats.map(s => [s.id, s.strategy]));
  return rows.map(r => ({ strategy: by.get(r.id)!, row: r }));
};

describe(`scale validation: ${PLAYERS} synthetic students in ${Math.ceil(PLAYERS / MAX_CAMPAIGN_PLAYERS)} campaign(s)`, () => {
  it('runs the full default round with preparation, burst, pause, reconnects and a heat restore', () => {
    expect(DEFAULT_RULES).toMatchObject({ durationSec: 600, preparationSec: 120, scoring: 'efficiency',
      challenge: { quantity: 160 }, scenario: { capitalBudget: 500 } });
    report = runScale({
      players: PLAYERS, pause: { atSec: 180, forSec: 45 }, faultAtSec: 240, reconnectAtSec: [90, 300, 450],
    });
    expect(report.campaigns).toHaveLength(Math.ceil(PLAYERS / MAX_CAMPAIGN_PLAYERS));
    for (const c of report.campaigns) {
      expect(c.seats.length).toBeLessThanOrEqual(MAX_CAMPAIGN_PLAYERS);
      expect(c.heats).toHaveLength(Math.ceil(c.seats.length / HEAT_SIZE));
      for (const h of c.heats) {
        expect(h.meta.status).toBe('ended');
        for (const s of h.states.values()) expect(s.tick).toBe(6000);
      }
    }
    // Paused production froze every heat at the same tick.
    expect(new Set(report.pausedTicks)).toEqual(new Set([1800]));
    // One bounded summary line (latency in ms of in-process wall time).
    console.log('[scale] ' + JSON.stringify({ players: PLAYERS, wallMs: report.wallMs, latencyMs: report.latency,
      rejectedKinds: Object.keys(report.rejected).length }));
    // Latency is reported, never asserted: the outcome must not depend on host speed.
    // Sample counts are structural: one burst edit and three reconnects per student.
    expect(report.latency.burstQueue.n).toBe(PLAYERS);
    expect(report.latency.reconnect.n).toBe(PLAYERS * 3);
    expect(report.latency.board.n).toBe(report.campaigns.length);
  }, TIMEOUT);

  it('produces meaningful standings: several graded factories, ordered by score, with unqualified ranked last', () => {
    for (const rows of report.boards) {
      const graded = rows.filter(r => r.score != null);
      expect(new Set(graded.map(r => r.score)).size).toBeGreaterThan(1);
      expect(rows.some(r => r.score == null)).toBe(true);
      for (const r of graded) {
        expect(r.manufacturedSold!).toBeGreaterThanOrEqual(DEFAULT_RULES.challenge.quantity);
        expect(r.rank).toBeGreaterThan(0);
        expect(r.costs!.capitalSpent ?? 0).toBeLessThanOrEqual(DEFAULT_RULES.scenario.capitalBudget);
      }
      for (const r of rows.filter(x => x.score == null)) expect(r.rank).toBe(0);
      // Higher efficiency never ranks below lower efficiency; ties share a rank.
      for (let i = 1; i < graded.length; i++) {
        expect(graded[i - 1].score!).toBeGreaterThanOrEqual(graded[i].score!);
        expect(graded[i - 1].rank).toBeLessThanOrEqual(graded[i].rank);
        if (graded[i - 1].score === graded[i].score) expect(graded[i].rank).toBe(graded[i - 1].rank);
      }
      expect(rows.filter(r => r.rank === 1).length).toBeGreaterThan(0);
    }
  });

  it('keeps identical strategies identical across heats, campaigns and the restored heat', () => {
    const reference = new Map<Strategy, string>();
    for (const [c, rows] of report.boards.entries()) {
      const { seats } = report.campaigns[c];
      expect(rows).toHaveLength(seats.length);
      expect(new Set(rows.map(r => r.id)).size).toBe(seats.length);
      for (const { strategy, row } of strategyRows(rows, seats)) {
        const key = JSON.stringify([row.score, row.manufacturedSold, row.costs?.inventoryTicks, row.costs?.capitalSpent, row.netWorth]);
        if (!reference.has(strategy)) reference.set(strategy, key);
        expect(key, strategy).toBe(reference.get(strategy));
      }
      // Same strategy shares one rank; unqualified factories rank 0.
      const ranks = new Map<Strategy, Set<number>>();
      for (const { strategy, row } of strategyRows(rows, seats)) (ranks.get(strategy) ?? ranks.set(strategy, new Set()).get(strategy)!).add(row.rank);
      for (const [strategy, set] of ranks) expect([...set], strategy).toHaveLength(1);
    }
    expect(reference.size).toBe(STRATEGIES.length);
    // The rejection counts are deterministic per strategy (all copies were treated alike).
    for (const [key, n] of Object.entries(report.rejected)) {
      const strategy = key.split(':')[0] as Strategy;
      const copies = report.campaigns.reduce((sum, c) => sum + c.seats.filter(s => s.strategy === strategy).length, 0);
      expect(n % copies, key).toBe(0);
    }
  });

  it('matches an independent engine replay and the documented efficiency formula', () => {
    let qualified = 0;
    for (const strategy of STRATEGIES) {
      const ref = report.references.get(strategy)!;
      const replayed = replay(strategy, ref.start);
      expect(replayed.tick).toBe(ref.final.tick);
      expect(replayed.cash).toBeCloseTo(ref.final.cash, 6);
      expect(replayed.stats.manufacturedSold ?? {}).toEqual(ref.final.stats.manufacturedSold ?? {});
      expect(replayed.stats.wipIntegral).toBe(ref.final.stats.wipIntegral);
      expect(replayed.stats.capitalSpent ?? 0).toBe(ref.final.stats.capitalSpent ?? 0);
      const row = report.boards[0].find(r => report.campaigns[0].seats.find(s => s.id === r.id)?.strategy === strategy)!;
      const expected = expectedEfficiency(replayed);
      if (expected === null) expect(row.score).toBeNull();
      else {
        qualified++;
        expect(row.score!).toBeCloseTo(expected, 9);
        expect(row.costs!.capitalSpent!).toBeLessThanOrEqual(DEFAULT_RULES.scenario.capitalBudget);
      }
    }
    expect(qualified).toBeGreaterThan(0);
    expect(qualified).toBeLessThan(STRATEGIES.length);
  });

  it('grades every factory consistently in the instructor CSV and keeps live rows private', () => {
    for (const [c, rows] of report.boards.entries()) {
      const records = parseCsv(report.csv[c]);
      expect(records).toHaveLength(rows.length);
      records.forEach((rec, i) => {
        const row = rows[i];
        expect(rec.rank).toBe(row.rank ? String(row.rank) : '');
        expect(rec.name).toBe(row.name);
        expect(rec.scoring).toBe('efficiency');
        expect(rec.challenge_quantity).toBe('160');
        expect(rec.capital_budget).toBe('500');
        expect(rec.eligible).toBe(row.score == null ? 'no' : 'yes');
        expect(rec.manufactured_good_sales).toBe(String(row.manufacturedSold ?? ''));
        expect(Number(rec.elapsed_seconds)).toBe(DEFAULT_RULES.durationSec);
        expect(Number(rec.inventory_unit_ticks)).toBe(row.costs!.inventoryTicks);
        expect(rec.eligible === 'yes').toBe((row.manufacturedSold ?? 0) >= DEFAULT_RULES.challenge.quantity);
        if (row.score != null) {
          expect(Number(rec.score)).toBeCloseTo(row.score, 6);
          const score = Number(rec.score_numerator) * Number(rec.score_multiplier) / Number(rec.score_denominator);
          expect(score).toBeCloseTo(row.score, 9);
          expect(Number(rec.round_mean_inventory)).toBeCloseTo(row.costs!.inventoryTicks! / row.costs!.elapsedTicks!, 9);
        }
      });
      // Re-ranking the merged rows in any heat order gives the same standings.
      const shuffled = rankBoardRows(structuredClone(rows).reverse(), undefined, 'efficiency');
      expect(shuffled.map(r => [r.id, r.rank])).toEqual(rows.map(r => [r.id, r.rank]));
      for (const live of studentRows(structuredClone(rows), false)) {
        expect(live).not.toHaveProperty('costs');
        expect(live).not.toHaveProperty('condition');
        expect(live).not.toHaveProperty('winnerLayout');
      }
    }
  });

  it('rebuilds a finished heat from persisted values with identical standings', () => {
    const heat = report.campaigns[0].heats[1];
    const restored = restoreHeat(heat);
    expect(restored.leaderboard().map(r => [r.id, r.rank, r.score])).toEqual(heat.leaderboard().map(r => [r.id, r.rank, r.score]));
  });
});

describe(`three-round series with ${SERIES_PLAYERS} synthetic students`, () => {
  it('advances 3 rounds, rotates seeds and totals points in CSV', () => {
    const { room, seats, perRound, csv, expectedPast, pausedTicks } = runSeries(SERIES_PLAYERS, 3);
    expect(room.meta.round).toBe(3);
    // Round 2 was paused and rebuilt from persisted values without losing ticks or seats.
    expect(new Set(pausedTicks)).toEqual(new Set([SERIES_PAUSE_SEC * 10]));
    for (const rows of perRound) {
      expect(rows.every(r => r.costs?.elapsedTicks === 6000)).toBe(true);
      expect(new Set(rows.filter(r => r.score != null).map(r => r.score)).size).toBeGreaterThan(1);
      expect(rows.some(r => r.score == null && r.rank === 0)).toBe(true);
    }
    expect(room.meta.past?.map(p => p.seed)).toEqual([7, 8]);
    expect(room.meta.past).toEqual(expectedPast);
    const final = perRound[2];
    expect(final).toHaveLength(seats.length);
    const records = parseCsv(csv);
    expect(records).toHaveLength(seats.length);
    for (const row of final) {
      const rounds = row.series!.rounds;
      expect(rounds.map(r => r.seed)).toEqual([7, 8, 9]);
      expect(row.series!.points).toBeCloseTo(rounds.reduce((n, r) => n + r.points, 0), 6);
      const rec = records.find(r => r.name === row.name)!;
      expect(Number(rec.series_points)).toBeCloseTo(row.series!.points, 6);
      expect(rec.round).toBe('3');
    }
    // Rotated strategies change the round winners, so standings vary between rounds.
    const winners = perRound.map(rows => rows[0].id);
    expect(new Set(winners).size).toBeGreaterThan(1);
    expect(strategyOf(0)).toBe('line');
  }, 120_000);
});

describe('Worker plan reference', () => {
  it('produces stable expectations and accepts every preparation decision', () => {
    const full = workerReference(6000);
    expect(Object.keys(full).sort()).toEqual(['batch', 'idle', 'line', 'partial', 'throttle', 'upgrade']);
    expect(workerReference(6000)).toEqual(full);
    expect(full.idle.score).toBeNull();
    expect(full.partial.manufacturedSold).toBe(0);
    for (const r of Object.values(full)) expect(r.capitalSpent ?? 0).toBeLessThanOrEqual(DEFAULT_RULES.scenario.capitalBudget);
    // Shorter quick-mode rounds use the same rules with the reported production ticks.
    expect(workerReference(450, 180, 60).line.manufacturedSold!).toBeLessThan(full.line.manufacturedSold!);
  });

  it('creates Worker campaigns with exactly the default challenge settings', () => {
    const body = workerCampaignBody('Scale', 500, 3);
    expect(body).toMatchObject({ durationMin: 10, preparationSec: 120, assistance: 'standard', scoring: 'efficiency', capacity: 500, teamSize: 1, rounds: 3,
      challenge: DEFAULT_RULES.challenge, scenario: DEFAULT_RULES.scenario, expansion: false, defectRate: 0, creditLimit: 0, startTier: 1, maxTier: 1 });
    expect(workerCampaignBody('Scale', 25)).not.toHaveProperty('rounds');
  });

  it('gives each plan a distinct layout and a qualification second for early host ends', () => {
    const layouts = workerLayouts();
    const planned = Object.keys(WORKER_PLANS).filter(n => !WORKER_PLANS[n].late);
    expect(Object.keys(layouts).sort()).toEqual(planned.sort());
    // Reconnect checks need every non-empty plan to be distinguishable from the others.
    const nonEmpty = planned.filter(n => WORKER_PLANS[n].prep.length);
    expect(new Set(nonEmpty.map(n => layouts[n])).size).toBe(nonEmpty.length);
    // Snapshot JSON (engine serialize is JSON.stringify) and live state give the same signature.
    const lineStart = report.references.get('line')!.start;
    expect(layoutSignature(JSON.stringify(lineStart))).toBe(layoutSignature(lineStart));
    expect(layoutSignature(lineStart)).toContain('extractor');
    const qualify = workerQualifyingSec();
    const reached = Object.values(qualify).filter((s): s is number => s !== null);
    expect(reached.length).toBeGreaterThan(1);
    expect(qualify.idle).toBeNull();
    expect(qualify.partial).toBeNull();
    // The full-round reference grades exactly the plans that qualify by the end.
    const full = workerReference(6000);
    for (const [name, sec] of Object.entries(qualify)) expect(full[name].score == null, name).toBe(sec === null);
    // Ending just after the slowest qualifying plan grades the same plans as the full round.
    const end = Math.max(...reached) + 1;
    const early = workerReference(end * 10);
    for (const [name, sec] of Object.entries(qualify)) expect(early[name].score == null, name).toBe(sec === null);
  });
});

describe('Worker soak script', () => {
  it('parses and stays on loopback only', () => {
    const source = readFileSync(fileURLToPath(new URL('./worker-scale.mjs', import.meta.url)), 'utf8');
    expect(() => transformSync(source, { format: 'esm', loader: 'js' })).not.toThrow();
    expect(source).toContain("const base = 'http://127.0.0.1:' + port;");
    expect(source.match(/(?:https?|wss?):\/\/[^'"`\s]+/g)?.filter(u => !u.startsWith('http://127.0.0.1'))).toEqual([]);
    expect(source).not.toMatch(/args\.host|args\.url/);
  });
});

describe('percentile helper', () => {
  it('reports nearest-rank p50/p95/max', () => {
    expect(percentiles(Array.from({ length: 100 }, (_, i) => i + 1))).toEqual({ n: 100, p50: 50, p95: 95, max: 100 });
    expect(percentiles([])).toEqual({ n: 0, p50: 0, p95: 0, max: 0 });
  });
});
