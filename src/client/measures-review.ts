import type { BoardRow } from '../shared/protocol';
import { safe, tr } from './ops-common';

type Measures = NonNullable<NonNullable<BoardRow['debrief']>['measures']>;
const fmt = (v: number | null | undefined, digits = 2) => v == null ? '—' : v.toFixed(digits);

/** Three labelled inventory means. Only the round mean uses the shared grading clock. */
export function inventoryMeansList(m: Measures | undefined) {
  if (!m) return '';
  const rows: [string, number | null][] = [
    [tr('Last 60 s mean inventory', '近 60 秒平均存貨'), m.inventory.rolling60],
    [tr('Participation mean inventory (since entry)', '參與期間平均存貨（自加入起）'), m.inventory.participation],
    [tr('Round mean inventory (shared clock, graded)', '整場平均存貨（共同時鐘，計分用）'), m.inventory.round],
  ];
  return `<dl class="review-means">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${fmt(v, 3)}</dd></div>`).join('')}</dl>`;
}

const stateLabel: Record<string, [string, string]> = {
  working: ['Working', '運轉'], starved: ['Waiting for input', '等待投入'], blocked: ['Blocked by full output', '出料受阻'],
  broken: ['Down for repair', '故障停機'], noCash: ['No cash', '現金不足'], idle: ['Idle by release limit', '投料限制閒置'], off: ['Switched off', '關機'],
};

/** Measured station-seconds only; no claim about units that were never made. */
export function lossBreakdown(row: BoardRow) {
  const t = row.debrief?.measures?.stationTime;
  if (!t || !t.stations) return '';
  const total = Object.values(t.seconds).reduce((a, b) => a + b, 0);
  if (!total) return '';
  const items = Object.entries(t.seconds).filter(([, v]) => v > 0).map(([k, v]) =>
    `<tr><th>${tr(...(stateLabel[k] ?? [k, k]))}</th><td>${fmt(v, 1)} s</td><td>${fmt(100 * v / total, 1)}%</td></tr>`).join('');
  return `<p class="small">${tr(`${t.stations} stations installed at the close · ${fmt(total, 1)} station-seconds measured`,
    `結束時保留 ${t.stations} 台機台 · 實測 ${fmt(total, 1)} 機台秒`)}</p>
    <table class="review-loss"><tbody>${items}</tbody></table>`;
}

const unavailable = (row: BoardRow) => row.debrief?.measures
  ? `<p class="muted">${tr('Unavailable for this older save.', '此舊存檔沒有這項紀錄。')}</p>` : '';

/** Installed, removed and replaced stations together. Measured time only. */
export function lifetimeReview(row: BoardRow) {
  const t = row.debrief?.measures?.lifetime;
  if (!t) return unavailable(row);
  const total = Object.values(t.seconds).reduce((a, b) => a + b, 0);
  if (!total) return '';
  const busy = t.utilization == null ? '—' : fmt(100 * t.utilization, 1) + '%';
  return `<p><b>${tr(`Lifetime utilization ${busy}`, `全期稼動率 ${busy}`)}</b></p>
    <p class="small">${tr(`${t.stations} installed at the close · ${t.removed} removed or replaced · ${fmt(total, 1)} station-seconds measured`,
      `結束時保留 ${t.stations} 台 · 已移除或更換 ${t.removed} 台 · 實測 ${fmt(total, 1)} 機台秒`)}</p>`;
}

/** Counts only. A spot sale above market demand earns the reduced price. */
export function salesReview(row: BoardRow) {
  const s = row.debrief?.measures?.sales;
  if (!s) return unavailable(row);
  const total = s.full + s.discounted + s.contract;
  if (!total) return `<p class="muted">${tr('No good sales.', '沒有良品銷售。')}</p>`;
  const lines: [string, number][] = [
    [tr('Spot sales at full price', '現貨原價銷售'), s.full],
    [tr('Spot sales at reduced price (above demand)', '現貨降價銷售（超過需求）'), s.discounted],
    [tr('Contract orders', '合約訂單'), s.contract],
  ];
  return `<table class="review-loss"><tbody>${lines.map(([k, v]) =>
    `<tr><th>${k}</th><td>${v}</td><td>${fmt(100 * v / total, 1)}%</td></tr>`).join('')}
    <tr><th>${tr('Good sales', '良品銷售')}</th><td><b>${total}</b></td><td></td></tr></tbody></table>`;
}

const stageLabel: Record<string, [string, string]> = {
  inputs: ['Input queues', '投入佇列'], active: ['In process', '加工中'], outputs: ['Output queues', '產出佇列'],
  transport: ['Belts, elevators and routers', '輸送帶、升降機與分流'], stock: ['Finished stock', '成品庫存'],
};

/** Holding cost by where units waited, with mean units over the shared round clock. */
export function holdingReview(row: BoardRow) {
  const h = row.debrief?.measures?.holding;
  if (!h) return unavailable(row);
  const ticks = row.costs?.elapsedTicks;
  const stages = Object.keys(h.cost) as (keyof typeof h.cost)[];
  const items = stages.filter(k => h.unitTicks[k] > 0).map(k => `<tr><th>${tr(...stageLabel[k])}</th>
    <td>${ticks ? fmt(h.unitTicks[k] / ticks, 2) : '—'}</td><td>$${fmt(h.cost[k])}</td>
    <td>${h.total ? fmt(100 * h.cost[k] / h.total, 1) + '%' : '—'}</td></tr>`).join('');
  const check = h.unitDifference
    ? `<p class="small">${tr(`Unreconciled: ${h.unitDifference} unit-ticks`, `未能對帳：${h.unitDifference} 件·刻`)}</p>`
    : Math.abs(h.total - h.recorded) > 0.0001
      ? `<p class="small">${tr(`Stage total $${fmt(h.total, 4)} differs from recorded cost $${fmt(h.recorded, 4)}.`, `階段合計 $${fmt(h.total, 4)} 與帳列成本 $${fmt(h.recorded, 4)} 不符。`)}</p>`
      : `<p class="small muted">${tr(`Stages sum to the recorded holding cost of $${fmt(h.recorded)} before rounding.`, `四捨五入前，各階段合計等於帳列持有成本 $${fmt(h.recorded)}。`)}</p>`;
  return `<table class="review-loss"><thead><tr><th></th><th>${tr('Mean units', '平均件數')}</th><th>${tr('Cost', '成本')}</th><th>${tr('Share', '占比')}</th></tr></thead>
    <tbody>${items || `<tr><td colspan="4">${tr('No inventory was held.', '未持有存貨。')}</td></tr>`}</tbody></table>${check}`;
}

/** Units since the factory was created. Older saves show no balance. */
export function materialReview(row: BoardRow) {
  const m = row.debrief?.measures?.materials;
  if (!m) return row.debrief?.measures ? `<p class="muted">${tr('Unit counts are unavailable for this older save.', '此舊存檔沒有物料數量紀錄。')}</p>` : '';
  const lines: [string, string, number][] = [
    [tr('Opening inventory', '期初存貨'), '', m.opening],
    [tr('Raw materials released', '投入原料'), '+', m.released],
    [tr('Parts bought from suppliers', '向供應商採購'), '+', m.bought],
    [tr('Inputs combined by conversions', '加工合併的投入'), '−', m.joined],
    [tr('Extra outputs from conversions', '加工拆分的額外產出'), '+', m.split],
    [tr('Scrapped or discarded', '報廢或丟棄'), '−', m.scrapped],
    [tr('Used by research labs', '研究室使用'), '−', m.studied],
    [tr('Good units sold', '良品售出'), '−', m.sold],
    [tr('Defective units returned', '不良品退貨'), '−', m.returned],
  ];
  return `<table class="review-materials"><tbody>${lines.map(([k, sign, v]) => `<tr><th>${k}</th><td>${sign}${v}</td></tr>`).join('')}
    <tr><th>${tr('Closing inventory', '期末存貨')}</th><td><b>${m.closing}</b></td></tr>
    <tr><td colspan="2" class="small">${tr(`On site ${m.onSite} · in transit ${m.inTransit}`, `廠內 ${m.onSite} · 運送中 ${m.inTransit}`)}</td></tr>
    ${m.difference ? `<tr><th>${tr('Unreconciled', '未能對帳')}</th><td>${m.difference}</td></tr>` : ''}</tbody></table>`;
}

/** Final teaching view only: shown after production has ended. */
export function littleReview(row: BoardRow) {
  const l = row.debrief?.measures?.little;
  if (!l) return '';
  const reason = l.reason === 'mixed' ? tr('Not valid: conversions, losses or mixed products in the last minute.', '不適用：最後一分鐘有加工轉換、耗損或多種產品。')
    : l.reason === 'stranded' ? tr('Not valid: some inventory had no matching shipment.', '不適用：部分存貨沒有對應出貨。')
    : l.reason === 'startup' ? tr('Not valid: less than a full minute of sales records.', '不適用：銷售紀錄不足一分鐘。')
    : l.reason === 'unstable' ? tr('Not valid: flow was not steady in the last minute.', '不適用：最後一分鐘流量不穩定。')
    : l.reason ? safe(l.reason) : '';
  return l.reason === null
    ? `<p><b>${tr('Valid for the last minute', '最後一分鐘適用')}</b></p>
      <p class="ops-math">${fmt(l.rate)} × ${fmt(l.lead)} ÷ 60 = ${fmt(l.predicted)} · ${tr('measured', '實測')} ${fmt(l.wip)}</p>`
    : `<p>${reason}</p>`;
}
