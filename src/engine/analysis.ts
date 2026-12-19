import { flowSource, visitHeld, sampleFlow, type Entity, type GameState, type MachineStatus } from './engine';
import type { GameData } from './data';

export const states: MachineStatus[] = ['working', 'starved', 'blocked', 'broken', 'noCash', 'idle', 'off'];

export function observed(e: Entity) {
  const ticks = states.map(key => e.times?.[key] ?? 0);
  const total = ticks.reduce((a,b) => a+b, 0);
  return { ticks, total, busy: total ? ticks[0] / total : null };
}

/** Compare only a conserved one-to-one stream over a full minute. Each selected
 * unit occupies the factory from release or receipt (inclusive) to sale (exclusive).
 * Reconstruct its exact time in the window on demand, without a per-source tick log. */
export function littleCheck(s: GameState, d: GameData, source?: number) {
  const p = sampleFlow(s,d);
  const minute = 60 * d.tickRate, start = s.tick - minute, middle = s.tick - minute / 2;
  const sales = s.stats.recentSales.filter(r => source === undefined || r.flowSource === source);
  const sources = new Set(sales.map(r => r.flowSource));
  const mixed = new Set(sales.map(r => r.item)).size > 1;
  const losses = Object.entries(s.stats.flowBreaks ?? {}).some(([id, tick]) =>
    tick >= start && (source === undefined || source === Number(id)));
  let current = 0, lead = 0, earlierSales = 0, first = 0, second = 0;
  let stranded = false, changingUnits = false, newSource = source !== undefined;
  function interval(birth: number, end: number) {
    first += Math.max(0, Math.min(end, middle) - Math.max(birth, start));
    second += Math.max(0, end - Math.max(birth, middle));
  }
  for (const sale of sales) {
    const ticks = sale.leadTicks ?? 0;
    if (sale.tick < middle) earlierSales++;
    lead += ticks;
    interval(sale.tick - ticks, sale.tick);
  }
  function held(id: number | undefined, birth: number) {
    if (source !== undefined && id !== source) return;
    // Batch conversions are logged when inputs are consumed. A machine merely
    // capable of splitting or merging units does not invalidate another line.
    if (id === undefined) changingUnits = true;
    if (birth < start || (sales.length && !sources.has(id))) stranded = true;
    current++;
    interval(birth, s.tick);
  }
  for (const e of Object.values(s.entities)) {
    visitHeld(e, held);
    if (e.id === source) newSource = e.flowSince === undefined || e.flowSince > start;
  }
  for (const u of s.market?.stock ?? []) held(flowSource(u), u.birth);
  if (source !== undefined) {
    p.rate = sales.length * minute / Math.max(1, Math.min(s.tick, minute));
    p.lead = sales.length ? lead / sales.length / d.tickRate : null;
    p.wip = (first + second) / Math.max(1, Math.min(s.tick, minute));
  }
  const estimate = p.lead === null ? null : p.rate * p.lead / 60;
  const delta = estimate === null ? null : Math.abs(estimate - p.wip);
  const unstable = Math.abs(sales.length - 2 * earlierSales) > Math.max(1, sales.length * 0.1)
    || Math.abs(first - second) * 2 / minute > Math.max(0.25, p.wip * 0.2)
    || Math.abs(current - p.wip) > Math.max(1, p.wip * 0.2)
    || (delta !== null && delta > Math.max(0.1, p.wip * 0.1));
  const reason = mixed || changingUnits || losses || sources.has(undefined) || sales.some(r => r.leadTicks == null) ? 'mixed'
    : stranded ? 'stranded'
    : newSource || p.lead === null || (s.stats.wipWindow?.values.length ?? 0) < minute ? 'startup'
    : unstable ? 'unstable' : null;
  return { p, predicted: reason ? null : estimate, error: reason ? null : delta, reason };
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
