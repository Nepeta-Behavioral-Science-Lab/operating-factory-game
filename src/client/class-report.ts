import { TICK_MS, type BoardRow } from '../shared/protocol';
import { statusName, t } from './i18n';
import { safe, tr } from './ops-common';

const statusOrder = ['broken', 'noCash', 'blocked', 'starved', 'working'] as const;
const currentWip = (row: BoardRow) => row.costs?.stock === undefined ? tr('WIP now', '目前在製品') : tr('On site now','目前廠內存貨');
const sold = () => tr('Good units sold', '售出良品數');
const rates = () => tr(
  'Round figures use eligible deliveries since production started. Recent throughput and lead time use all good sales in the last 60 seconds, or elapsed time for shorter runs. A dash indicates missing data.',
  '全場數據採開賽以來的計分良品交貨量計算。近期產出率與前置時間採最近 60 秒售出的全部良品計算，未滿 60 秒則採實際經過時間。長橫線表示尚無資料。',
);

export const conditionHeading = () => tr('Factory snapshot', '工廠概況');

/** Campaign search filters the table and these counts together. Count each factory once per category. */
export function hostSummary(rows: BoardRow[]): string {
  const sampled = rows.filter(r => r.condition);
  if (!sampled.length) return '';
  const categories: [string, number][] = [
    [tr('Factories shown', '顯示的工廠數'), rows.length],
    [tr('No recent sales', '近期無銷售'), rows.filter(r => !r.throughputPerMin).length],
    ...statusOrder.map((key): [string, number] => [
      statusName(key), sampled.filter(r => r.condition![key] > 0).length,
    ]),
  ];
  return `<section class="factory-summary"><div class="lobby-attendance">${categories.map(([label, n]) =>
    `<div><strong>${n}</strong><span>${safe(label)}</span></div>`).join('')}</div>
    <p class="small muted">${tr('Each status counts factories with at least one machine in that state in the latest sample. A factory can appear in several counts.',
      '各狀態顯示最近一次取樣時至少有一台機台為該狀態的工廠數，同一工廠可列入多個狀態。')} ${rates()}</p></section>`;
}

/** Show station counts on each instructor row, including in delivery races. */
export function factorySnapshot(r: BoardRow, mission: boolean, money: (n: number) => string): string {
  const counts = statusOrder.filter(key => r.condition?.[key]).map(key =>
    `<span class="kpi-state status-${key}">${safe(statusName(key))} <b>${Number(r.condition![key])}</b></span>`);
  const details = [
    `${t('profit')} ${money(r.profit)}`,
    `${t('returnedByCustomers')} ${Number(r.defectsReturned)}`,
  ];
  if (r.costs?.participationTicks != null && r.costs.elapsedTicks != null) {
    const seconds = r.costs.participationTicks * TICK_MS / 1000;
    const entry = (r.costs.elapsedTicks - r.costs.participationTicks) * TICK_MS / 1000;
    if (entry) details.push(tr(`Joined at ${entry} s`, `第 ${entry} 秒加入`));
    details.push(tr(`Participation ${seconds} s`, `參與 ${seconds} 秒`));
  }
  if (r.costs?.eligibleOrders != null) {
    const orders = `${r.costs.ordersCompleted}/${r.costs.eligibleOrders}`;
    details.push(tr(`Orders met / settled ${orders}`, `完成／已結算訂單 ${orders}`));
  }
  if (mission) details.push(
    `${tr('All sales · 60 s','全部良品銷售 · 近 60 秒')} ${r.throughputPerMin.toFixed(1)}${t('perMin')}`,
    `${t('lead')} ${r.throughputPerMin ? r.leadSec.toFixed(1) + ' s' : '—'}`, `${currentWip(r)} ${Number(r.wip)}`,
  );
  const round = r.roundFlow;
  if (round) details.push(
    `${tr('Round · eligible sales','全場計分良品銷售')} ${round.throughputPerMin == null ? '—' : round.throughputPerMin.toFixed(2) + t('perMin')}`,
    `${tr('Round lead time','全場前置時間')} ${round.leadSec == null ? '—' : round.leadSec.toFixed(2) + ' s'}`,
  );
  return `<div class="factory-states">${counts.join('')}</div><small class="members">${safe(details.join(' · '))}</small>`;
}

/** A winner sees the next ranked factory or a co-winner. Never invent a winner when nobody qualified. */
export function finalComparison(rows: BoardRow[], own: BoardRow, money: (n: number) => string): string {
  const peer = rows.find(r => r.rank > 0 && r.id !== own.id);
  if (!peer || !rows.some(r => r.rank === 1)) return '';
  const name = peer.teamNo === undefined ? peer.name : t('teamN').replace('{n}', String(peer.teamNo));
  // In a delivery race nobody finished, rank 1 means the most progress, not a winner.
  const unfinished = rows.some(r => r.mission) && rows.every(r => !r.mission || r.mission.finishTick === null);
  const benchmark = peer.rank !== 1 ? tr('Next place', '下一名')
    : unfinished ? tr('Most progress', '進度最多') : tr('First place', '第一名');
  const metric = (label: string, value: (r: BoardRow) => number | undefined, format: (v: number) => string = String) => {
    const a = value(own), b = value(peer);
    const show = (n?: number) => n === undefined ? '—' : safe(format(n));
    const gap = a === undefined || b === undefined ? undefined : a - b;
    return `<tr><th scope="row">${safe(label)}</th><td>${show(a)}</td><td>${show(b)}</td><td>${gap && gap > 0 ? '+' : ''}${show(gap)}</td></tr>`;
  };
  const seconds = (n: number) => n.toFixed(1) + tr(' s', ' 秒');
  const metrics = [
    own.mission && peer.mission ? metric(t('deliveryProgress'), r => r.mission?.delivered)
      + metric(t('finishTime'), r => r.mission?.finishTick == null ? undefined : r.mission.finishTick * TICK_MS / 1000, seconds) : '',
    ...(own.costs?.participationTicks == null ? [] : [
      metric(tr('Entry after production start', '生產開始後加入時間'), r =>
        r.costs?.participationTicks != null && r.costs.elapsedTicks != null
          ? (r.costs.elapsedTicks - r.costs.participationTicks) * TICK_MS / 1000 : undefined, seconds),
      metric(tr('Participation time', '參與時間'), r =>
        r.costs?.participationTicks == null ? undefined : r.costs.participationTicks * TICK_MS / 1000, seconds),
    ]),
    metric(t('netWorth'), r => r.netWorth, money),
    metric(t('revenue'), r => r.revenue, money),
    metric(t('profit'), r => r.profit, money),
    ...(own.costs?.operatingProfit === undefined ? [] : [
      metric(t('operatingProfit'), r => r.costs?.operatingProfit, n => '$' + n.toFixed(2)),
      metric(tr('Capital spent', '資本支出'), r => r.costs?.capitalSpent, money),
    ]),
    ...(own.costs?.elapsedTicks ? [
      metric(tr('Round mean inventory', '全場平均存貨'), r =>
        r.costs?.elapsedTicks && r.costs.inventoryTicks != null ? r.costs.inventoryTicks / r.costs.elapsedTicks : undefined,
      n => n.toFixed(2)),
    ] : []),
    ...(own.manufacturedSold === undefined ? [] : [
      metric(tr('Eligible good deliveries', '符合條件的自製良品交貨量'), r => r.manufacturedSold),
      metric(tr('Returns on eligible products', '計分品項退貨量'), r => r.costs?.manufacturedReturns),
      ...(own.roundFlow || own.costs?.manufacturedLeadTicks === undefined ? [] : [
        metric(tr('Round lead time for eligible sales', '計分良品全場平均前置時間'), r =>
          r.manufacturedSold && r.costs?.manufacturedLeadTicks != null
            ? r.costs.manufacturedLeadTicks * TICK_MS / (1000 * r.manufacturedSold) : undefined, seconds),
      ]),
    ]),
    own.goodSold !== undefined || peer.goodSold !== undefined ? metric(sold(), r => r.goodSold) : '',
    ...(own.roundFlow ? [
      metric(tr('Round · eligible sales', '全場計分良品銷售'), r => r.roundFlow?.throughputPerMin, n => n.toFixed(2) + t('perMin')),
      metric(tr('Round lead time for eligible sales', '計分良品全場平均前置時間'), r => r.roundFlow?.leadSec, seconds),
    ] : []),
    metric(tr('All good sales · 60 s', '全部良品銷售 · 近 60 秒'), r => r.throughputPerMin, n => n.toFixed(1) + t('perMin')),
    metric(tr('All sales lead time · 60 s', '全部良品前置時間 · 近 60 秒'), r => r.throughputPerMin > 0 ? r.leadSec : undefined, seconds),
    metric(currentWip(own), r => r.wip),
    ...(own.costs?.stock === undefined ? [] : [
      metric(tr('Finished stock','成品庫存'), r=>r.costs?.stock),
      metric(tr('Orders settled (met or missed)','已結算訂單（完成或逾期）'), r=>r.costs?.eligibleOrders),
      metric(tr('Orders met','完成訂單'), r=>r.costs?.ordersCompleted),
      metric(tr('Orders missed','逾期訂單'), r=>r.costs?.ordersMissed),
      metric(tr('Energy (kWh)','用電量（度）'), r=>r.costs?.kWh,n=>n.toFixed(3)),
      metric(tr('Emissions (kg CO₂e)','碳排放（公斤二氧化碳當量）'), r=>r.costs?.kgCO2,n=>n.toFixed(3)),
    ]),
    metric(t('returnedByCustomers'), r => r.defectsReturned),
    metric(t('removedByInspection'), r => r.defectsCaught),
    metric(tr('Equipment excluding belts', '設備數（不含輸送帶）'), r => r.machines),
  ];
  return `<section class="factory-comparison"><h2>${tr('Compare factories', '工廠比較')}</h2>
    <div class="factory-table"><table class="board"><thead><tr><th>${tr('Metric', '指標')}</th>
      <th>${tr('Yours', '你的工廠')}</th><th>${benchmark} · ${safe(name)}</th><th>${tr('Yours − theirs', '你方 − 對方')}</th>
    </tr></thead><tbody>${metrics.join('')}</tbody></table></div><p class="muted small">${rates()}</p></section>`;
}
