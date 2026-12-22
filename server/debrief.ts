import { capacitySummary } from './capacity';
import { DEFAULT_DATA as data, inputCap, type Action, type Entity, type GameState } from '../src/engine';
import type { Decision } from '../src/engine/replay';
import { littleCheck } from '../src/engine/analysis';
import { holdingByStage, inventoryMeans, lifetimeStationTime, materialBalance, salesMix, stationTime } from '../src/engine/round-measures';
import { roundFlow } from '../src/shared/round-flow';
import type { BoardRow } from '../src/shared/protocol';
import type { RoomMeta } from './room-core';

type Debrief = NonNullable<BoardRow['debrief']>;
type Sample = Debrief['samples'][number];
export type RoundTrace = Pick<Debrief, 'samples' | 'partial' | 'investments'>;

// Fixed-size per factory so even the longest campaigns can archive each heat.
export const ROUND_INTERVALS = 60;
const MAX_SETTINGS = 24;
const MAX_EVENTS = 24;
const MAX_PIECES = 36;

/** Measured final values only. A missing counter stays absent. */
export function finalMeasures(s: GameState, entryTick?: number): NonNullable<Debrief['measures']> {
  const materials = materialBalance(s);
  const lifetime = lifetimeStationTime(s, data);
  const sales = salesMix(s);
  const holding = holdingByStage(s, data);
  const { p, predicted, error, reason } = littleCheck(s, data);
  return {
    inventory: inventoryMeans(s, entryTick),
    stationTime: stationTime(s, data),
    ...(lifetime && { lifetime }),
    ...(sales && { sales }),
    ...(holding && { holding }),
    ...(materials && { materials }),
    little: { reason, predicted, error, wip: p.wip, rate: p.rate, lead: p.lead },
  };
}

export function sampleRound(s: GameState, meta: RoomMeta): Sample {
  return [s.tick, s.stats.wipIntegral, roundFlow(s, meta).deliveries];
}

/** Late joiners begin with a known zero-output interval. For an older checkpoint
 * we only know the cumulative totals at restore time, not their distribution. */
export function beginTrace(s: GameState, meta: RoomMeta, fresh = false): RoundTrace {
  const samples: Sample[] = [[0, 0, 0]];
  if (s.tick) samples.push(sampleRound(s, meta));
  return { samples, ...(fresh && { investments: { opening: 0, changes: [] } }), ...(!fresh && s.tick > 0 && { partial: true }) };
}

// Track gross outlays only after a successful action. Preparation sales refund
// the capital limit. Production resale proceeds do not replenish it.
export function recordInvestment(trace: RoundTrace | undefined, tick: number, before: number, after: number) {
  if (!trace?.investments) return;
  if (!tick) {
    trace.investments.opening = after;
    return;
  }
  if (after <= before) return;
  const changes = trace.investments.changes;
  const last = changes.at(-1);
  if (last?.[0] === tick) last[1] += after - before;
  else changes.push([tick, after - before]);
  if (changes.length > 12) {
    changes.shift();
    trace.partial = true;
  }
}

function bufferSize(e: Entity): number | null {
  if (data.machines[e.type].kind === 'inspector') return e.bufferCap ?? 2;
  if (!e.recipe || data.machines[e.type].kind !== 'converter') return null;
  const recipe = data.recipes[e.recipe];
  // The panel uses the largest per-material cap for multi-input recipes.
  return Math.max(...Object.keys(recipe.inputs).map(item => inputCap(recipe, item, e)));
}

const priority = new Set<Action['type']>(['setRate', 'setBatch', 'setBufferCap', 'setPower', 'upgrade']);

/** Keep early station installs and recent release decisions when a factory's
 * action log is busy. A single area sale must not consume all payload space. */
function controls(s: GameState): Decision[] {
  const log = s.replay?.events ?? [];
  const initial = log.filter(([, kind, , pieces]) => kind === 'place' && pieces[0]?.[0] !== 'conveyor').slice(0, 4);
  const newest = [...log].reverse();
  const chosen = new Set<Decision>();
  let remaining = MAX_PIECES;
  for (const event of [...initial, ...newest.filter(([, kind]) => priority.has(kind)), ...newest]) {
    if (chosen.size === MAX_EVENTS) break;
    const pieces = event[3];
    if (chosen.has(event) || pieces.length > remaining || (pieces.length && pieces.every(p => p[0] === 'conveyor'))) continue;
    chosen.add(event);
    remaining -= pieces.length;
  }
  return log.filter(event => chosen.has(event));
}

export function finalDebrief(s: GameState, meta: RoomMeta, trace: RoundTrace & { entryTick?: number } = beginTrace(s, meta)): Debrief {
  // An early finish may split an interval. Do not mutate an archived factory
  // when a host refreshes the final board.
  const samples = trace.samples.filter(([tick]) => tick < s.tick);
  samples.push(sampleRound(s, meta));
  const settings: Debrief['settings'] = [];
  let partial = trace.partial || !s.replay || s.replay.partial;
  for (const e of Object.values(s.entities)) {
    const kind = data.machines[e.type].kind;
    if (kind !== 'extractor' && kind !== 'purchaser' && kind !== 'converter' && kind !== 'inspector') continue;
    if (settings.length === MAX_SETTINGS) { partial = true; break; }
    settings.push([e.type, e.x, e.y, e.level, e.rateLimit, e.batch?.size ?? null, e.batch?.intervalSec ?? null, bufferSize(e), e.off]);
  }
  const events = controls(s);
  if (events.length !== s.replay?.events.length) partial = true;
  const quality = {
    defectsScrapped: s.stats.defectsScrapped,
    ...(s.stats.qualityCosts && { spending: { ...s.stats.qualityCosts } }),
  };
  return { samples, settings, events, investments: trace.investments, quality, capacity: capacitySummary(s),
    measures: finalMeasures(s, trace.entryTick), ...(partial && { partial: true }) };
}
