import type { BoardRow } from '../src/shared/protocol';
import { states } from '../src/engine/analysis';
import { WIP_STAGES } from '../src/engine/engine';

const materialKeys = ['opening', 'released', 'bought', 'joined', 'split', 'scrapped', 'studied', 'sold', 'returned',
  'onSite', 'inTransit', 'closing', 'difference'] as const;
const snake = (k: string) => k.replace(/[A-Z]/g, c => '_' + c.toLowerCase());

/** Final measures appended after the existing instructor columns. Rolling, participation
 * and round means are labelled separately; grades always use the round mean. */
export const measureHead = [
  'rolling_60s_mean_inventory', 'participation_mean_inventory', 'round_mean_inventory_shared_clock',
  ...materialKeys.map(k => 'units_' + snake(k)),
  ...states.map(k => `station_${snake(k)}_seconds`),
  'little_law_status', 'little_law_predicted_inventory', 'little_law_measured_inventory',
];

/** Added after every earlier column, including team members, so existing column
 * positions never move. Blank means not measured (older saves), never zero. */
export const lifetimeHead = [
  ...states.map(k => `station_lifetime_${snake(k)}_seconds`), 'station_lifetime_utilization_pct', 'stations_removed',
  'sales_full_price', 'sales_discounted', 'sales_contract',
  ...WIP_STAGES.map(k => `holding_cost_${k}`),
  'revenue_cents',
];

export function lifetimeCells(r: BoardRow): (string | number)[] {
  const m = r.debrief?.measures;
  const n = (v: number | null | undefined) => v == null ? '' : Number(v.toFixed(4));
  const life = m?.lifetime, sales = m?.sales, holding = m?.holding;
  return [
    ...states.map(k => life ? n(life.seconds[k]) : ''),
    n(life?.utilization == null ? null : 100 * life.utilization), life?.removed ?? '',
    sales?.full ?? '', sales?.discounted ?? '', sales?.contract ?? '',
    ...WIP_STAGES.map(k => holding ? n(holding.cost[k]) : ''),
    Number.isFinite(r.revenue) ? Math.round(r.revenue * 100) : '',
  ];
}

export function measureCells(r: BoardRow): (string | number)[] {
  const m = r.debrief?.measures;
  const n = (v: number | null | undefined) => v == null ? '' : Number(v.toFixed(4));
  const mat = m?.materials;
  const time = m?.stationTime?.seconds;
  const little = m?.little;
  return [
    n(m?.inventory.rolling60), n(m?.inventory.participation), n(m?.inventory.round),
    ...materialKeys.map(k => mat ? mat[k] : ''),
    ...states.map(k => time ? n(time[k]) : ''),
    little ? little.reason ?? 'valid' : '', n(little?.predicted), little && little.reason === null ? n(little.wip) : '',
  ];
}
