import type { GameState } from '../engine';
import type { BoardRow } from '../shared/protocol';
import { TICK_MS } from '../shared/protocol';
import { tr } from './ops-common';
import { intervals } from './round-intervals';
import { decisionLabel } from './replay';

type Trace = NonNullable<BoardRow['debrief']>;
type Samples = Trace['samples'];

// Do not assign any part of a sample straddling the change to either side.
// Compare equal durations, ending and starting on observed sample boundaries.
export function decisionWindows(samples: Samples, tick: number, entry: number) {
  const before = samples.filter(([at]) => at >= entry && at <= tick);
  const after = samples.filter(([at]) => at >= tick);
  if (before.length < 2 || after.length < 2) return;
  const left = before.at(-1)!;
  const right = after[0];
  const minute = 60_000 / TICK_MS;
  let pair;
  for (let i = before.length - 2; i >= 0; i--) {
    const span = left[0] - before[i][0];
    if (pair && span > minute) break;
    const end = after.find(([at]) => at === right[0] + span);
    if (end) pair = intervals([before[i], left]).concat(intervals([right, end]));
  }
  return pair;
}

function compareDecisions(trace: Trace, entry: number, floors: GameState['floors'], time: (tick: number) => string) {
  const decisions = new Map<number, string>();
  for (const event of trace.events) {
    if (event[0] > entry && (event[1].startsWith('set') || event[1] === 'service')) {
      decisions.set(event[0], decisionLabel(floors, event));
    }
  }
  const changes = trace.investments?.changes ?? [];
  const examples: string[] = [];
  for (const ticks of [changes.map(([tick]) => tick), [...decisions.keys()]]) {
    for (const at of ticks.reverse()) {
      const pair = decisionWindows(trace.samples, at, entry);
      if (!pair) continue;
      const spent = changes.find(([tick]) => tick === at)?.[1];
      const label = [spent && tr(`Investment $${spent}`, `投資 ${spent} 元`), decisions.get(at)].filter(Boolean).join(' · ');
      decisions.delete(at);
      if (!label) continue;
      const rows = pair.map(({start, end, inventory, throughput}) =>
        `<tr><th scope="row">${time(start)} – ${time(end)}</th><td>${throughput.toFixed(2)}</td><td>${inventory.toFixed(2)}</td></tr>`).join('');
      examples.push(`<table><caption>${time(at)} · ${label}</caption><thead><tr><th>${tr('Interval','區間')}</th>
        <th>${tr('Good units/min','良品／分')}</th><th>${tr('Mean inventory','平均存貨')}</th></tr></thead><tbody>${rows}</tbody></table>`);
      break;
    }
  }
  return examples.join('');
}

export function investmentReview(row: BoardRow, floors: GameState['floors'], time: (tick: number) => string) {
  const trace = row.debrief!, c = row.costs;
  if (!c) return '';
  const entry = c.elapsedTicks != null && c.participationTicks != null ? c.elapsedTicks - c.participationTicks : 0;
  const observed = intervals(trace.samples).filter(x => x.start >= entry);
  const peak = observed.reduce<typeof observed[number] | undefined>((p, x) => !p || x.inventory > p.inventory ? x : p, undefined);
  const noSales = observed.reduce((sum, x) => sum + (x.inventory && !x.throughput ? x.end - x.start : 0), 0);
  const capital = c.capitalSpent;
  const windows = compareDecisions(trace, entry, floors, time);
  const fields = [
    [tr('Gross investment','累計投資'), capital == null ? '—' : '$' + capital],
    [tr('Good deliveries per $100','每百元良品交貨量'), capital && row.roundFlow ? (100 * row.roundFlow.deliveries / capital).toFixed(2) : '—'],
    [tr('Holding cost','持有成本'), '$' + c.holdingCost.toFixed(2)],
    [tr('Discarded units, all causes','各原因報廢總件數'), c.scrapped],
  ];
  if (trace.investments && capital != null) fields.push(
    [tr('Capital at tick zero','開場資本投入'), '$'+trace.investments.opening],
    [tr('Added during production','生產中追加投資'), '$'+(capital - trace.investments.opening)]);
  return `<dl>${fields.map(([k,v])=>`<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>
    ${peak && peak.inventory ? `<p>${tr(
      `Highest interval mean inventory was ${peak.inventory.toFixed(2)} units (${time(peak.start)} – ${time(peak.end)}). Intervals with inventory but no eligible deliveries totalled ${time(noSales)}. Check for startup, batching or excess stock.`,
      `區間平均存貨最高為 ${peak.inventory.toFixed(2)} 件（${time(peak.start)} – ${time(peak.end)}）。有存貨但未交付計分良品的區間合計 ${time(noSales)}。請檢視啟動時間、批次作業或存貨過多等因素。`
    )}</p>` : ''}
    ${windows}`;
}
