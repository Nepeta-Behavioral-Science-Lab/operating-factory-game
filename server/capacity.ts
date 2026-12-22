import {
  DEFAULT_DATA as data, extractorCapacity, extractorSource, floorAt, getEntity, machineSpeed,
  outputPorts, productionRates, type GameState, type Entity,
} from '../src/engine';
import { observed } from '../src/engine/analysis';
import type { BoardRow } from '../src/shared/protocol';

type Capacity = NonNullable<NonNullable<BoardRow['debrief']>['capacity']>;
type Station = Capacity['stations'][number];
const minute = 60 * data.tickRate;
const maxStations = 12;

function nominal(s: GameState, e: Entity) {
  const def = data.machines[e.type];
  if (def.kind === 'converter') {
    const recipe = e.recipe && data.recipes[e.recipe];
    return recipe ? productionRates(s, data, e.type, e.level, recipe).gross : null;
  }
  if (def.kind === 'inspector') return minute / Math.ceil((def.extractTicks ?? 8) / machineSpeed(s, data, e));
  if (def.kind === 'purchaser' && !e.recipe) return null;
  return extractorCapacity(s, data, e) || null;
}

// Avoid inferring a relationship solely from adjacent coordinates or a busy station.
// Only consider active, directly facing ports and compatible closing recipes.
function compatible(s: GameState, from: Entity, to: Entity) {
  const kind = data.machines[from.type].kind;
  const products = kind === 'converter' && from.recipe ? Object.keys(data.recipes[from.recipe].outputs)
    : [kind === 'extractor' ? extractorSource(s, data, from).item : from.recipe];
  const dest = data.machines[to.type].kind;
  if (dest === 'inspector') return products.some(Boolean);
  if (dest !== 'converter' || !to.recipe) return false;
  const inputs = data.recipes[to.recipe].inputs;
  return products.some(item => item && inputs[item]);
}

/** Bounded evidence for class discussion. These measurements describe installed
 * stations only. Multiple lines and routing changes preclude proving causality. */
export function capacitySummary(s: GameState): Capacity | undefined {
  const stations = Object.values(s.entities)
    .filter(e => ['extractor','purchaser','converter','inspector'].includes(data.machines[e.type].kind))
    .map(e => ({e, ...observed(e)}))
    .sort((a, b) => (b.busy ?? -1) - (a.busy ?? -1) || b.total - a.total);
  if (!stations.length) return;
  const report: Capacity = { installed: stations.length, idleCount: 0, idleCost: 0, stations: [] };
  const records = new Map(stations.map(x => [x.e.id, x]));
  type Observation = typeof stations[number];
  const stable = (x: Observation) => x.total >= minute && x.total * 2 >= s.tick && x.e.completedUnits != null;
  let evidence: { busy: Observation; waiting: Observation; signal: 'blocked' | 'starved' } | undefined;
  function check(busy: Observation, waiting: Observation, signal: 'blocked' | 'starved') {
    if ((busy.busy ?? 0) < 0.9 || !busy.e.completedUnits || (waiting.e.times?.[signal] ?? 0) < 0.1 * waiting.total) return;
    if (!evidence || busy.busy! > evidence.busy.busy!) evidence = { busy, waiting, signal };
  }
  for (const source of stations) {
    if (source.total >= minute && source.busy === 0 && source.e.completedUnits === 0) {
      report.idleCount++;
      report.idleCost += source.e.spent;
    }
    if (!stable(source)) continue;
    for (const {x, y} of outputPorts(s, data, source.e)) {
      const next = getEntity(s, x, y);
      const dest = next && records.get(next.id);
      if (!dest || !stable(dest) || !compatible(s, source.e, dest.e)) continue;
      check(dest, source, 'blocked');
      check(source, dest, 'starved');
    }
  }
  const selected = new Set<Observation>();
  if (evidence) {
    report.signal = evidence.signal;
    selected.add(evidence.busy);
    selected.add(evidence.waiting);
  }
  for (const station of stations) {
    if (selected.size >= maxStations) break;
    selected.add(station);
  }
  report.stations = Array.from(selected, ({e, total}): Station => {
    const floor = floorAt(s, e.y)!;
    return [e.type, floor.id, e.x+1, e.y-floor.y0+1, e.level, total, e.times?.working ?? 0,
      e.times?.starved ?? 0, e.times?.blocked ?? 0, e.completedUnits ?? null, nominal(s,e)];
  });
  return report;
}
