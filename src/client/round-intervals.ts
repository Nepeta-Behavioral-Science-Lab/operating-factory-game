import { TICK_MS, type BoardRow } from '../shared/protocol';

type Samples = NonNullable<BoardRow['debrief']>['samples'];

// A partial last interval and a round stopped early use their actual tick counts.
export function intervals(samples: Samples) {
  return samples.slice(1).flatMap(([end, sum, delivered], i) => {
    const [start, priorSum, priorDelivered] = samples[i];
    const span = end - start;
    if (span <= 0) return [];
    return [{start, end, inventory: (sum - priorSum) / span, throughput: (delivered - priorDelivered) * 60_000 / (TICK_MS * span)}];
  });
}

/** A late entry or restored checkpoint can fall inside another factory's
 * sampling interval. Only subtract cumulative totals at shared boundaries.
 * Splitting an interval would invent the timing of its deliveries. */
export function alignedIntervals(traces: Samples[]) {
  const available = traces.map(trace => new Set(trace.map(([tick]) => tick)));
  return traces.map(trace => intervals(trace.filter(([tick]) => available.every(set => set.has(tick)))));
}
