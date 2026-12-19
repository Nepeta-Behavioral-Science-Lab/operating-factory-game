import { machineFor, recipeFor } from './bom';
import type { GameData } from './data';
import {
  canBuild, dimsOf, floorOpen, marketQuote, productionRates, purchasable, purchasePrice, releaseCapacity,
  type GameState,
} from './engine';

interface Stage {
  item: string;
  machine: string;
  needed: number; // good units per minute, aggregated across all downstream recipes
  gross: number; // gross output of one continuously working machine per minute
  good: number;
}

/** Expected steady-state requirements. Every recipe in the catalog produces a single item type.
 * Rejects are discarded before the next process. Round counts only after combining shared parts. */
export function productionPlan(s: GameState, d: GameData, item: string, rate: number, level: number) {
  if (!recipeFor(d, item) || !Number.isFinite(rate) || rate < 0.01 || rate > 600
      || !Number.isInteger(level) || level < 1 || level > d.maxLevel) return null;
  const stages = new Map<string, Stage>();
  const extractor = d.machines.extractor;
  const { w, h } = dimsOf(d, extractor.id, 0);
  const extracted = releaseCapacity(s, d, extractor, level, w * h);
  const deposits = new Set(s.deposits);
  let materials = 0;

  function need(id: string, qty: number): boolean {
    // Some lessons supply an intermediate directly from a deposit.
    const recipe = id !== item && deposits.has(id) ? undefined : recipeFor(d, id);
    const machine = recipe ? machineFor(d, recipe.id)! : extractor;
    const { gross, good } = recipe ? productionRates(s, d, machine.id, level, recipe)
      : { gross: extracted, good: extracted };
    if (!(good > 0)) return false;
    const previous = stages.get(id)?.needed ?? 0;
    stages.set(id, { item: id, machine: machine.id, needed: previous + qty, gross, good });
    if (!recipe) {
      materials += qty * (d.items[id].buyPrice ?? 0);
      return true;
    }
    const batches = qty * gross / good / recipe.outputs[id];
    return Object.entries(recipe.inputs).every(([part, units]) => need(part, units * batches));
  }
  if (!need(item, rate)) return null;

  const rows = [...stages.values()].map(stage => {
    const load = stage.needed / stage.good;
    const machines = Math.max(1, Math.ceil(load - 1e-10)); // ignore floating-point noise at full loads
    const activeCost = load * d.machines[stage.machine].runCostPerMin;
    return { ...stage, load, machines, activeCost };
  });
  const materialCost = materials / rate;
  const activeCost = rows.reduce((sum, row) => sum + row.activeCost, 0) / rate;
  const make = materialCost + activeCost;
  const dock = d.machines.purchasing_dock;
  const floor = s.floors.find(f => floorOpen(s, d, f.id) && purchasable(d, f.id).includes(item));
  const dockRate = releaseCapacity(s, d, dock, level, 1);
  const buy = floor && canBuild(s, dock) ? purchasePrice(d, item) + dock.runCostPerMin / dockRate : null;
  const quote = marketQuote(s, d, item);
  const fullShare = Math.min(1, quote.demand / rate);
  const sale = fullShare * quote.fullPrice + (1 - fullShare) * quote.excessPrice;
  return { rows, materialCost, activeCost, make, buy, sale, demand: quote.demand, fullShare };
}
