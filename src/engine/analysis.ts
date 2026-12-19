import { countWip, sampleFlow, type Entity, type GameState, type MachineStatus } from './engine';
import type { GameData } from './data';

export const states: MachineStatus[] = ['working', 'starved', 'blocked', 'broken', 'noCash', 'idle', 'off'];

export function observed(e: Entity) {
  const ticks = states.map(key => e.times?.[key] ?? 0);
  const total = ticks.reduce((a,b) => a+b, 0);
  return { ticks, total, busy: total ? ticks[0] / total : null };
}

/** A consistency check, restricted to a single conserved unit of flow. */
export function littleCheck(s: GameState, d: GameData) {
  const p = sampleFlow(s,d);
  const predicted = p.lead === null ? null : p.rate * p.lead / 60;
  const error = predicted === null ? null : Math.abs(predicted - p.wip);
  const mixed = new Set(s.stats.recentSales.map(r => r.item)).size > 1;
  const changingUnits = Object.values(s.entities).some(e => {
    const kind = d.machines[e.type].kind;
    if (kind === 'lab') return true;
    if (kind !== 'converter' || !e.recipe) return false;
    const r = d.recipes[e.recipe];
    return [r.inputs, r.outputs].some(parts => Object.values(parts).reduce((x,y) => x+y, 0) !== 1);
  });
  const history = s.stats.history ?? [];
  const recent = history.filter(h => s.tick - h.tick <= 30 * d.tickRate);
  const unstable = recent.some(h => Math.abs(h.rate - p.rate) > Math.max(1, p.rate * 0.1)
    || Math.abs(h.wip - p.wip) > Math.max(0.25, p.wip * 0.1));
  const reason = mixed || changingUnits || s.stats.scrapped || s.stats.defectsShipped ? 'mixed'
    : p.lead === null || (s.stats.wipWindow?.values.length ?? 0) < 60*d.tickRate ? 'startup'
    : unstable || !recent.length || Math.abs(countWip(s) - p.wip) > Math.max(1, p.wip * 0.2) ? 'unstable' : null;
  return { p, predicted, error, reason };
}

/** Compare complete, non-overlapping one-minute windows ending at sampled ticks. */
export function comparisons(s: GameState, d: GameData) {
  const minute = 60*d.tickRate;
  const samples = s.stats.history ?? [];
  const byTick = new Map(samples.map(p=>[p.tick,p]));
  return samples.flatMap(p=>{
    const start = byTick.get(p.tick-minute);
    if (!start && p.tick !== minute) return [];
    return [{ ...p, operatingPerMin:p.profit - (start?.profit ?? 0) }];
  });
}

type Period = ReturnType<typeof comparisons>[number];
export function comparePeriods(a: Period, b: Period, d: GameData) {
  if (b.tick - a.tick < 60*d.tickRate) return null;
  const invested = b.spent - a.spent;
  const gain = b.operatingPerMin - a.operatingPerMin;
  // Incremental operating return over one game minute. Negative returns remain meaningful.
  return {
    invested, gain,
    returnPercent: invested > 0 ? 100 * gain / invested : null,
    payback: invested > 0 && gain > 1e-8 ? invested/gain : null,
  };
}
