import { countWip, WIP_STAGES, type GameState, type WipStage } from './engine';
import type { GameData } from './data';
import { states } from './analysis';

/** Three distinct inventory means. Grades always use the shared round clock.
 * - rolling60: end-of-tick counts over the most recent minute (or less, early on).
 * - participation: unit-ticks ÷ ticks since this factory entered the round.
 * - round: unit-ticks ÷ all elapsed round ticks (the shared clock used for grading).
 * A late entrant has zero inventory before entry, so the participation mean
 * is never lower than the round mean. Null means not measured, never zero. */
export function inventoryMeans(s: GameState, entryTick?: number) {
  const values = s.stats.wipWindow?.values;
  const rolling60 = values?.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  const participationTicks = entryTick == null ? null : Math.max(0, s.tick - entryTick);
  return {
    rolling60,
    participation: participationTicks ? s.stats.wipIntegral / participationTicks : null,
    round: s.tick ? s.stats.wipIntegral / s.tick : null,
  };
}

export type LossKey = 'working' | 'starved' | 'blocked' | 'broken' | 'noCash' | 'idle' | 'off';
/** Station-seconds by observed state, summed over processing and supply stations
 * installed at the close. Measured time only: no estimate of units that were
 * never made. Removed stations and belts are not included. */
export function stationTime(s: GameState, d: GameData) {
  const { stations, ticks } = installedTicks(s, d);
  return { stations, seconds: toSeconds(ticks, d) };
}

function installedTicks(s: GameState, d: GameData) {
  const ticks: Record<LossKey, number> = { working: 0, starved: 0, blocked: 0, broken: 0, noCash: 0, idle: 0, off: 0 };
  let stations = 0;
  for (const e of Object.values(s.entities)) {
    const kind = d.machines[e.type].kind;
    if (kind !== 'converter' && kind !== 'extractor' && kind !== 'purchaser' && kind !== 'inspector') continue;
    if (!e.times) continue;
    stations++;
    for (const key of states) ticks[key] += e.times[key] ?? 0;
  }
  return { stations, ticks };
}

const toSeconds = (ticks: Record<LossKey, number>, d: GameData) =>
  Object.fromEntries(Object.entries(ticks).map(([k, v]) => [k, v / d.tickRate])) as Record<LossKey, number>;

/** Station-seconds over the factory's life: stations installed at the close plus
 * those removed or replaced earlier. Utilization is working ÷ all measured time.
 * Null for an older save without the removal record: nothing is reconstructed. */
export function lifetimeStationTime(s: GameState, d: GameData) {
  const retired = s.stats.retired;
  if (!retired) return null;
  const { stations, ticks } = installedTicks(s, d);
  for (const key of states) ticks[key] += retired.times[key] ?? 0;
  const total = states.reduce((n, key) => n + ticks[key], 0);
  return { stations, removed: retired.stations, seconds: toSeconds(ticks, d), utilization: total ? ticks.working / total : null };
}

/** Good sales by price since the factory was created. Contract orders are counted
 * separately from spot sales. Null for an older save without the counts. */
export function salesMix(s: GameState) {
  const m = s.stats.salesMix;
  return m ? { full: m.full, discounted: m.discounted, contract: m.contract } : null;
}

const round4 = (n: number) => Math.round(n * 1e4) / 1e4;

/** Holding cost split by where the units sat at the end of each tick. Integer
 * unit-ticks reconcile exactly with the inventory integral; costs are rounded to
 * 1/100 cent for the payload. Null for an older save without the stage counts. */
export function holdingByStage(s: GameState, d: GameData) {
  const w = s.stats.wipStages;
  if (!w) return null;
  const rate = d.holdingCostPerItemSec / d.tickRate;
  const unitTicks = Object.fromEntries(WIP_STAGES.map(k => [k, w[k]])) as Record<WipStage, number>;
  const cost = Object.fromEntries(WIP_STAGES.map(k => [k, round4(w[k] * rate)])) as Record<WipStage, number>;
  const staged = WIP_STAGES.reduce((n, k) => n + w[k], 0);
  return { unitTicks, cost, total: round4(staged * rate), recorded: round4(s.stats.holdingCost),
    unitDifference: staged - s.stats.wipIntegral };
}

/** Units in, conversions, units out and closing balance since the factory was created.
 * Null for an older save that lacks the counters: nothing is reconstructed.
 * Inventory counts units held on belts and stations (a running batch counts as one),
 * finished stock in advanced rooms, and parts ordered but not yet received. */
export function materialBalance(s: GameState) {
  const l = s.stats.ledger;
  if (!l) return null;
  const st = s.stats;
  const inTransit = Object.values(s.entities).reduce((n, e) => n + (e.inbound?.length ?? 0), 0);
  const onSite = countWip(s);
  const row = {
    opening: 0,
    released: l.released,
    bought: l.bought,
    joined: l.joined,
    split: l.split,
    scrapped: st.scrapped,
    studied: st.labUnits,
    sold: st.exits,
    returned: st.defectsShipped,
    onSite,
    inTransit,
    closing: onSite + inTransit,
  };
  const expected = row.opening + row.released + row.bought - row.joined + row.split
    - row.scrapped - row.studied - row.sold - row.returned;
  return { ...row, expected, difference: row.closing - expected };
}
