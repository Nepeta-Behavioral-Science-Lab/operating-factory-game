import { DEFAULT_DATA as data, floorAt, kpis, sampleFlow, type Action, type Entity, type GameState, type FlowSample } from '../engine';
import { littleCheck, observed, states } from '../engine/analysis';
import type { Assistance } from '../shared/protocol';
import { machineName, statusName, t } from './i18n';
import './operations.css';

import { tr, safe } from './ops-common';
import { glossary, heatmaps, isStation } from './heatmap';
import { marketHtml, marketAction } from './market-controls';
import { staffHtml, staffAction } from './staff-controls';
import { serviceHtml, serviceAction } from './service-controls';
import { supplyHtml, supplyAction } from './supply-controls';
import { plannerHtml } from './planner';
import { mountReplay } from './replay';
import { comparisons, comparePeriods } from '../engine/analysis';
const fmt = (value: number | null) => value === null ? '—' : value.toFixed(2);
const time = (ticks: number) => (ticks / data.tickRate).toFixed(1)+' s';
export const controlsTitle = () => tr('Operations','作業控制');
export const opsTitle = () => tr('Factory analysis','工廠分析');
export type OpsContext = {
  state: GameState; access: Assistance; locate: (e: Entity) => void;
  ended: boolean; free: boolean; controls: boolean;
  act: (action: Action) => boolean;
};

function chart(samples: FlowSample[], key: 'rate'|'wip'|'lead'|'profit', label: string, color: string) {
  const values = samples.map(p => p[key]);
  const series = values.filter((v): v is number => v !== null);
  const min = Math.min(...series, 0), max = Math.max(...series, 0);
  const x = (i: number) => 8 + (samples[i].tick - samples[0].tick) / Math.max(1, samples.at(-1)!.tick - samples[0].tick) * 334;
  const y = (v: number) => 9 + (max - v) / (max - min || 1) * 81;
  const line = values.map((v,i) => v === null ? '' : `${values[i-1] == null ? 'M' : 'L'}${x(i)} ${y(v)}`).join(' ');
  const dots = values.map((v,i) => v === null ? '' : `<circle cx="${x(i)}" cy="${y(v)}" r="2.2"><title>${time(samples[i].tick)} · ${fmt(v)}</title></circle>`).join('');
  return `<article class="ops-chart"><header>${label}<strong>${fmt(values.at(-1)!)}</strong></header>
    <svg role="img" aria-label="${label}" viewBox="0 0 350 100" style="color:${color}">
    <path stroke="var(--line)" d="M8 9H342 M8 50H342 M8 90H342" stroke-dasharray="3 4"/>
    <path stroke="currentColor" fill="none" stroke-width="2" d="${line}"/><g fill="currentColor">${dots}</g></svg>
    <footer><span>${time(samples[0].tick)}</span>${series.length ? fmt(min)+' – '+fmt(max) : '—'}<span>${time(samples.at(-1)!.tick)}</span></footer></article>`;
}

const meanInventory = (s: GameState) => s.rules.advanced ? tr('Mean on-site inventory · last 60 s','平均廠內存貨 · 近 60 秒') : tr('Mean WIP · last 60 s','平均在製品 · 近 60 秒');
export function historyCsv(s: GameState) {
  const h = [...(s.stats.history ?? [])];
  if (h.at(-1)?.tick !== s.tick) h.push(sampleFlow(s,data));
  return `elapsed_sec,good_sales_per_min,${s.rules.advanced?'mean_on_site':'mean_wip'},mean_lead_sec,operating_profit,net_investment\r\n`
    + h.map(p=>[p.tick/data.tickRate,p.rate,p.wip,p.lead,p.profit,p.spent].join(',')).join('\r\n') + '\r\n';
}

export function trends(s: GameState) {
  const h = [...(s.stats.history ?? [])];
  if (h.at(-1)?.tick !== s.tick) h.push(sampleFlow(s,data));
  return `<p>${tr('Samples every 10 game seconds. Flow measures cover the last minute. Profit is cumulative.','每 10 秒取樣一次。流量指標採計近一分鐘，營業利益為累計值。')}</p>
  <div class="ops-grid">${chart(h,'rate',t('throughput')+t('perMin'),'#168d80')}${chart(h,'wip',meanInventory(s),'#c67c25')}
  ${chart(h,'lead',t('lead')+' (s)','#668ce0')}${chart(h,'profit',t('operatingProfit')+' ($)','#9562be')}</div>
  <button data-export-history>${tr('Export samples (CSV)','匯出取樣明細 (CSV)')}</button>
  <details><summary>${tr('Sample table','取樣明細')}</summary><div class="ops-scroll"><table><thead><tr><th>s</th><th>${t('throughput')}</th><th>${meanInventory(s)}</th><th>${t('lead')}</th><th>${t('operatingProfit')}</th></tr></thead>
  <tbody>${h.slice().reverse().map(p=>`<tr><th>${time(p.tick)}</th><td>${fmt(p.rate)}</td><td>${fmt(p.wip)}</td><td>${fmt(p.lead)}</td><td>${fmt(p.profit)}</td></tr>`).join('')}</tbody></table></div></details>`;
}

export function formula(s: GameState, selected?: number) {
  const origins = Object.values(s.entities).filter(e => ['extractor', 'purchaser'].includes(data.machines[e.type].kind));
  const source = origins.find(e => e.id === selected)?.id;
  const {p, predicted, error, reason} = littleCheck(s,data,source);
  const picker = origins.length ? `<form data-flow><label>${tr('Flow to measure','觀測流程')}
    <select name="source"><option value="">${tr('Whole factory','全廠')}</option>${origins.map(e =>
      `<option value="${e.id}" ${e.id === source ? 'selected' : ''}>${stationLabel(s,e)} #${e.id}</option>`).join('')}</select></label>
    <button type="submit">${tr('Measure','計算')}</button></form>` : '';
  const note = reason === 'mixed' ? tr(
    'A batch conversion, loss, mixed output or incomplete trace prevents a one-to-one comparison. Select a single source with one output per input and a full minute of loss-free records.',
    '批量轉換、耗損、多種產出或紀錄不完整，無法進行一對一比較。請選擇單一來源，確認每件投入只產出一件，並累積一分鐘無耗損的紀錄。')
    : reason === 'stranded' ? tr(
      'Some inventory has no matching shipment or has waited longer than a minute. Check disconnected or blocked stations, or measure one source.',
      '部分存貨沒有對應的出貨紀錄，或已等待超過一分鐘。請檢查未連接或受阻的機台，或選擇單一來源。')
    : reason === 'startup' ? tr('Collect a minute of observations and at least one sale.','請先累積一分鐘紀錄和至少一筆銷售。')
    : reason === 'unstable' ? tr('Flow or inventory is changing, or the gap is too large for a stable comparison. Check queues and wait for a steady interval.','流量或存貨仍在變動，或差距過大，無法穩定比較。請檢查排隊情形並等待流程穩定。')
    : tr('Items crossing the window boundary can cause small differences.','跨越觀測區間的物料可能造成小幅差異。');
  return `<h3>${tr('Little’s Law','利特爾法則')}</h3>${picker}
    <p>${tr('Measure the past 60 seconds from release or receipt to sale. A selected source includes all of its one-to-one routes.',
      '觀測近 60 秒從投料或收貨到售出的流程。單一來源包含其所有一對一路徑。')}</p>
    <p>${meanInventory(s)} ≈ ${tr('good sales per minute × mean lead time in seconds ÷ 60','每分鐘良品銷量 × 平均前置時間（秒）÷ 60')}</p>
    ${reason ? '' : `<p class="ops-math">${fmt(p.rate)} × ${fmt(p.lead)} ÷ 60 = ${fmt(predicted)}</p>
    <p>${meanInventory(s)} <b>${fmt(p.wip)}</b> · ${tr('Absolute difference','絕對差值')} <b>${fmt(error)}</b></p>`}
    <p class="ops-callout">${note}</p>`;
}

export function stationLabel(s: GameState,e: Entity) {
  const f = floorAt(s,e.y)!;
  return `${safe(machineName(e.type))} · ${f.id}F (${e.x+1}, ${e.y-f.y0+1})`;
}

function stations(s: GameState, access: Assistance, ctxEnded: boolean) {
  const machines = Object.values(s.entities).filter(isStation);
  const top = access === 'guided' ? machines.find(e => e.id === kpis(s,data).bottleneckId) : undefined;
  const info = top ? `<p class="ops-callout"><b>${stationLabel(s,top)}</b> · ${tr('High recent utilisation. Check for a growing input queue and waiting downstream stations. Test one capacity change and compare sales.','近期利用率高。請檢查進料是否堆積、下游是否缺料。試著調整一站的產能並比較銷量。')}</p>` : '';
  const rows = machines.map(e => {
    const {ticks, total, busy} = observed(e);
    const name = stationLabel(s,e);
    return `<tr><th>${ctxEnded ? name : `<button data-locate="${e.id}">${name}</button>`}<small>${statusName(e.status)}</small></th>
    ${access !== 'exam' ? `<td>${busy===null?'—':(100*busy).toFixed(1)+'%'}</td>`:''}
    ${ticks.map(n=>`<td>${time(n)}${access !== 'exam' && total ? `<small>${(100*n/total).toFixed(1)}%</small>` : ''}</td>`).join('')}</tr>`;
  }).join('');
  return info + `<p>${tr('Recorded time since installation or first observation. Select a station to find it on the floor.','從安裝或首次觀測起累計。選取機台即可在廠房定位。')}</p>
  ${machines.length ? `<div class="ops-scroll"><table><thead><tr><th>${tr('Station','工作站')}</th>${access !== 'exam' ? `<th>${tr('Utilisation','利用率')}</th>` : ''}${states.map(st=>`<th>${statusName(st)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>` : tr('Place a machine to begin.','請先放置機台。')}`;
}

export function openOps(ctx: OpsContext) {
  const dialog = document.querySelector<HTMLDialogElement>('#ops')!;
  const {access} = ctx;
  let s = ctx.state;
  const tabs: Record<string,[string,()=>string]> = {};
  if (access !== 'exam') tabs.trends = [tr('Trends','趨勢'),()=>trends(s)];
  tabs.stations = [tr('Station time','機台時間'),()=>stations(s,access,ctx.ended)];
  let source: number | undefined;
  if (access === 'guided') tabs.flow = [tr('Little’s Law','利特爾法則'),()=>formula(s, source)];
  let before: number | undefined, after: number | undefined;
  let product: string | undefined, rate: number | undefined, level: number | undefined;
  if (access === 'guided') {
    tabs.compare = [tr('Compare','比較'),()=>comparison(s,before,after)];
    tabs.plan = [tr('Capacity & cost','產能與成本'),()=>plannerHtml(s,product,rate,level)];
    tabs.replay = [tr('Replay','重播'),()=>'<section data-replay></section>'];
    tabs.heatmap = [tr('Heatmaps','廠區熱圖'),()=>heatmaps(s)];
    tabs.glossary = [tr('Glossary','名詞解釋'),()=>glossary(s)];
  }
  const controls: Record<string, (form: FormData) => Action | undefined> = {};
  if (s.rules.advanced) {
    const panel = (id: string, name: string, render: (state:GameState)=>string, action: (form:FormData)=>Action | undefined) => {
      controls[id] = action;
      tabs[id] = [name, () => `<fieldset class="ops-controls" ${ctx.ended?'disabled':''}>${render(s)}</fieldset>`];
    };
    panel('market',tr('Orders & stock','訂單與庫存'),marketHtml,marketAction);
    panel('supply',tr('Supply & release','採購與投料'),supplyHtml,supplyAction);
    panel('staff',tr('Staff & energy','人力與能源'),staffHtml,staffAction);
    panel('service',tr('Maintenance','設備維護'),serviceHtml,serviceAction);
  }
  let tab = ctx.controls && s.rules.advanced ? 'market' : Object.keys(tabs)[0];
  let notice = '';
  function refresh() {
    s = ctx.state;
    dialog.innerHTML = `<header><h2 id="ops-title">${controls[tab] ? controlsTitle() : opsTitle()}</h2><span>${time(s.tick)}</span><button data-refresh>${tr('Refresh','更新')}</button><button data-close>${t('close')}</button></header>
    <nav>${Object.entries(tabs).map(([id,[name]])=>`<button data-tab="${id}" aria-pressed="${id===tab}">${name}</button>`).join('')}</nav>
    <section id="ops-page">${s.rules.advanced && !controls[tab] ? `<p class="muted small">${tr('On-site inventory includes production and finished stock. Lead time runs from release or receipt through shipment. Supplier transit is outside both measures.', '廠內存貨包含在製品及成品。前置時間從投料或收貨起算至出貨。兩項指標均不含供應商運輸。')}</p>` : ''}${notice ? `<p role="status" class="ops-callout">${safe(notice)}</p>` : ''}${tabs[tab][1]()}</section>`;
    if (tab === 'replay' && access === 'guided') mountReplay(dialog.querySelector('[data-replay]')!, s);
  }
  dialog.onsubmit = ev => {
    ev.preventDefault();
    const form = ev.target as HTMLFormElement;
    const fd = new FormData(form, ev.submitter);
    notice = '';
    if (controls[tab] && !ctx.ended) {
      const action = controls[tab](fd);
      notice = action && ctx.act(action) ? tr('Change applied locally.','已在本機套用變更。')
        : tr('Unable to apply. Check the values, available resources and competition status.', '無法套用，請檢查設定、可用資源及競賽狀態。');
    }
    if (form.hasAttribute('data-flow')) source = Number(fd.get('source')) || undefined;
    if (form.hasAttribute('data-compare')) {
      before=Number(fd.get('before'));
      after=Number(fd.get('after'));
    }
    if (form.hasAttribute('data-plan')) {
      product=String(fd.get('item'));
      rate=Number(fd.get('rate'));
      level=Number(fd.get('level'));
    }
    refresh();
  };
  dialog.onclick = ev => {
    const b = (ev.target as Element).closest('button');
    if (!b) return;
    if (b.hasAttribute('data-export-history') && access !== 'exam') {
      const a = document.createElement('a');
      const url = URL.createObjectURL(new Blob([historyCsv(s)], {type:'text/csv;charset=utf-8'}));
      a.href = url;
      a.download = 'factory-history.csv';
      a.click();
      setTimeout(()=>URL.revokeObjectURL(url), 1000);
      return;
    }
    if (b.hasAttribute('data-close')) return dialog.close();
    if (b.dataset.locate) {
      const e = Object.values(s.entities).find(q=>q.id===Number(b.dataset.locate));
      if (e) { dialog.close(); ctx.locate(e); }
      return;
    }
    notice = '';
    if (b.dataset.tab) tab = b.dataset.tab;
    if (b.dataset.tab || b.hasAttribute('data-refresh')) refresh();
  };
  refresh();
  dialog.showModal();
}

function comparison(s: GameState, before?: number, after?: number) {
  const periods = comparisons(s,data);
  const offset = 60*data.tickRate;
  const latest = periods.at(-1);
  if (!latest || periods[0].tick > latest.tick-offset) {
    return `<p>${tr('Collect two full game minutes to compare two separate 60-second periods. Make one change between periods and allow the line to settle.', '請先累積兩分鐘資料，以比較互不重疊的兩段 60 秒紀錄。每次只改變一個條件，並讓產線穩定。')}</p>`;
  }
  const a = periods.find(p=>p.tick===before) ?? periods.filter(p=>p.tick<=latest.tick-offset).at(-1)!;
  const b = periods.find(p=>p.tick===after) ?? latest;
  const change = comparePeriods(a,b,data);
  const options = (value:number) => periods.map(p=>`<option value="${p.tick}" ${p.tick===value?'selected':''}>${time(p.tick-offset)} – ${time(p.tick)}</option>`).join('');
  const left = tr('Before','調整前'), right = tr('After','調整後');
  const form = `<form data-compare><label>${left}<select name="before">${options(a.tick)}</select></label><label>${right}<select name="after">${options(b.tick)}</select></label><button type="submit">${tr('Compare','比較')}</button></form>`;
  if (!change) return form+`<p role="alert">${tr('Choose two periods in order with no overlap.','請依先後選擇兩個未重疊的時段。')}</p>`;
  const rows: [string,number|null,number|null][] = [
    [t('throughput')+t('perMin'),a.rate,b.rate],
    [meanInventory(s),a.wip,b.wip],
    [t('lead')+' (s)',a.lead,b.lead],
    [t('operatingProfit')+' ($'+t('perMin')+')',a.operatingPerMin,b.operatingPerMin],
    [tr('Cumulative net investment ($)','累計淨投資額（$）'),a.spent,b.spent],
  ];
  return form+`<div class="ops-scroll"><table><thead><tr><th>${tr('Measure','指標')}</th><th>${left}</th><th>${right}</th><th>Δ</th></tr></thead>
    <tbody>${rows.map(([name,x,y])=>`<tr><th>${name}</th><td>${fmt(x)}</td><td>${fmt(y)}</td><td>${fmt(x===null||y===null ? null:y-x)}</td></tr>`).join('')}</tbody></table></div>
    <p class="ops-callout" data-return>${tr('One-minute operating return on added investment','新增投資的一分鐘營業報酬率')} · <b>${change.returnPercent === null ? tr('No positive net investment','淨投資額未增加') : fmt(change.returnPercent)+'%'}</b><br>
    ${tr('Simple payback','簡單回收期')} · <b>${change.payback===null ? tr('Requires positive extra spending and a profit increase','須有新增投資且每分鐘營業利益上升') : fmt(change.payback)+tr(' game minutes',' 遊戲分鐘')}</b></p>
    <p>${tr('The return divides the change in one minute of operating profit by additional net spending on equipment and land. Payback divides that spending by the gain per minute and assumes the gain persists. Demand, queues and product mix can also change the result.','報酬率以一分鐘營業利益增額除以新增設備與土地淨支出。回收期以淨支出除以每分鐘營業利益增額，假設增額持續不變。需求、排隊及產品組合也會影響結果。')}</p>`;
}
