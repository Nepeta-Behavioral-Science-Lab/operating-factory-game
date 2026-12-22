import { DEFAULT_DATA, STARTER_MAP, createGame } from '../engine';
import { MIN_GOOD_SALES, TICK_MS, type BoardRow, type RoomInfo } from '../shared/protocol';
import { itemName, machineName, t } from './i18n';
import { safe, tr } from './ops-common';
import { alignedIntervals, type intervals } from './round-intervals';
import { scoreDigits } from './competition-controls';
import { decisionLabel } from './replay';
import { investmentReview } from './investment-review';
import { capacityReview } from './capacity-review';
import { qualityReview } from './quality-review';
import { holdingReview, inventoryMeansList, lifetimeReview, littleReview, lossBreakdown, materialReview, salesReview } from './measures-review';
import './competition-debrief.css';

type Trace = NonNullable<BoardRow['debrief']>;
const minute = 60_000 / TICK_MS;
const time = (tick: number) => {
  const seconds = tick * TICK_MS / 1000;
  return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0')
    + (seconds % 1 ? '.' + tick % 10 : '');
};
const name = (row: BoardRow) => row.teamNo === undefined ? safe(row.name) : t('teamN').replace('{n}', String(row.teamNo));
const mark = (i: number) => `<i aria-hidden="true" class="sample-line series-${i}"></i>`;

type Series = ReturnType<typeof intervals>;
type Metric = 'inventory' | 'throughput';

function plot(lines: Series[], key: Metric, title: string, end: number) {
  const max = Math.max(1, Math.ceil(Math.max(...lines.flatMap(line => line.map(p => p[key])))));
  const x = (tick: number) => 42 + 488 * tick / end;
  const y = (value: number) => 117 - 102 * value / max;
  const guides = [0, .5, 1].map(f =>
    `<path d="M42 ${y(f * max)}H530" stroke="var(--line)"/>
     <text text-anchor="end" x="35" y="${y(f * max) + 4}">${f * max}</text>
     <text text-anchor="middle" x="${x(f * end)}" y="137">${time(Math.round(f * end))}</text>`).join('');
  const curves = lines.map((line,i) => {
    if (!line.length) return '';
    const d = line.map((p,n) => `${n ? 'L' : 'M'}${x(p.start)} ${y(p[key])}H${x(p.end)}`).join('');
    return `<path class="series-${i}" d="${d}" fill="none" stroke-width="2.5" vector-effect="non-scaling-stroke"/>`;
  }).join('');
  return `<figure><figcaption>${safe(title)}</figcaption>
    <svg viewBox="0 0 562 146" role="img" aria-label="${safe(title)}">
      ${guides}${curves}<path data-marker stroke="currentColor" stroke-width="1.2" d="M42 10V119"/>
    </svg><div class="review-values" data-values="${key}"></div></figure>`;
}

function summary(row: BoardRow, room: RoomInfo, digits: number) {
  const costs = row.costs;
  const ticks = costs?.elapsedTicks ?? 0;
  const mean = ticks && costs?.inventoryTicks != null ? costs.inventoryTicks / ticks : null;
  const delivered = row.debrief?.samples.at(-1)?.[2];
  const rate = ticks && delivered != null ? delivered * minute / ticks : null;
  const scoring = room.scoring;
  const weighted = scoring === 'weighted' && room.challenge;
  const factor = weighted ? ` × (${row.manufacturedSold} / ${weighted.quantity})` : '';
  const calculation = (scoring === 'efficiency' || weighted) && mean && rate != null && row.score != null
    ? `<p class="review-formula">${t('score_'+scoring)}<br>${rate.toFixed(2)} ÷ ${mean.toFixed(3)}${factor} ≈ <b>${digits ? row.score.toFixed(digits) : String(row.score)}</b></p>` : '';
  const values = [
    [tr('Good deliveries','良品交貨量'), delivered], [tr('Round mean inventory','整場平均存貨'), mean?.toFixed(2)],
    [tr('Round · eligible units/min','全場計分良品／分'), rate?.toFixed(2)],
    [tr('Round · eligible lead time','全場計分良品前置時間'), row.roundFlow?.leadSec == null ? null : row.roundFlow.leadSec.toFixed(2)+' s'],
    [tr('Last 60 s · all units/min','最近 60 秒全部良品／分'), row.throughputPerMin.toFixed(2)],
    [tr('Last 60 s · all lead time','最近 60 秒全部良品前置時間'), row.throughputPerMin ? row.leadSec.toFixed(1)+' s' : null],
    [tr('Ending inventory','期末存貨'),row.wip], [t('revenue'), Number.isFinite(row.revenue) ? '$'+row.revenue.toFixed(2) : null],
    [t('operatingProfit'), costs?.operatingProfit != null ? '$'+costs.operatingProfit.toFixed(2) : null],
  ];
  return `<dl>${values.map(([label,v])=>`<div><dt>${label}</dt><dd>${v ?? '—'}</dd></div>`).join('')}</dl>${calculation}${inventoryMeansList(row.debrief?.measures)}`;
}

function policy(trace: Trace, floors: ReturnType<typeof createGame>['floors']) {
  const settings = trace.settings.map(([type,x,y,level,rate,size,seconds,buffer,off])=>{
    const source = ['extractor','purchaser'].includes(type);
    const value = source
      ? size ? tr(`${size} every ${seconds} s`,`每 ${seconds} 秒 ${size} 件`)
        : rate == null ? tr('Full speed','全速') : rate + t('perMin')
      : buffer == null ? '—' : tr('Buffer ','緩衝容量 ') + buffer;
    const floor = floors.find(f => y>=f.y0 && y<f.y0+f.height);
    const pos = floor ? `${floor.id}F (${x+1}, ${y-floor.y0+1})` : '';
    return `<li><span>${safe(machineName(type))} · ${t('levelShort')}${level}<small>${pos}</small></span>
      <b>${value}${off ? ' · '+tr('Off','關機') : ''}</b></li>`;
  }).join('');
  const changes = trace.events.map(event => `<li><time>${time(event[0])}</time> ${decisionLabel(floors,event)}</li>`).join('');
  return `<ul class="review-settings">${settings || tr('No processing or supply stations remaining.','未保留加工或供料設備。')}</ul>
    <h4>${tr('Strategy timeline','策略時間軸')}</h4>
    ${trace.partial ? `<p class="small muted">${tr('Only part of this factory’s history or settings is available.', '僅顯示部分操作紀錄或設定。')}</p>` : ''}
    <ol>${changes || tr('No recorded changes.','沒有操作紀錄。')}</ol>`;
}

/** How the server ranked this round (rankBoardRows and competitionScore). */
export function rankingRules(room: Pick<RoomInfo, 'mission' | 'scoring' | 'challenge'>) {
  const m = room.mission;
  if (m) {
    const item = safe(itemName(m.item));
    return tr(`Ranked by the time to deliver ${m.quantity} ${item}${m.manufacturedOnly ? ' made on site' : ''}, earliest first. Factories that did not finish follow by units delivered. Equal times or counts share a rank and are listed by name.`,
      `依交付 ${m.quantity} 件${m.manufacturedOnly ? '自製' : ''}${item}所需時間排名，越早越前。未完成者依交貨量排在其後。時間或數量相同者名次相同，依名稱列出。`);
  }
  const listed = tr('Tied factories are listed by revenue in whole dollars, then by name.', '同名次工廠依營收（取整數元）及名稱排列。');
  const mode = room.scoring ?? 'worth';
  if (mode === 'worth') {
    const pct = Math.round(DEFAULT_DATA.refundRate * 100);
    return tr(`Rank depends on net worth to the cent. It includes cash, ${pct}% of equipment cost and the amount paid for land. Equal values share a rank.`,
      `依淨值（計至分）排名：現金、設備成本的 ${pct}% 及已付土地款。數值相同者名次相同。`) + ' ' + listed;
  }
  if (mode === 'profit') {
    return tr('Rank depends on the change in cash to the cent. Subtract costs including capital spending from revenue and add resale refunds. Equal values share a rank.',
      '依現金變動（計至分）排名：營收減去所有成本（含資本支出），再加上轉售退款。數值相同者名次相同。') + ' ' + listed;
  }
  const lower = mode === 'wip' || mode === 'lead' || mode === 'investment';
  const c = room.challenge;
  const gates: string[] = [];
  if (c) gates.push(tr(`at least ${c.quantity} good ${safe(itemName(c.item))} made on site and delivered with at least ${c.minQuality}% accepted`,
    `至少 ${c.quantity} 件自製良品${safe(itemName(c.item))}，且交貨良率至少 ${c.minQuality}%`));
  else if (mode === 'quality' || mode === 'efficiency' || mode === 'roi') gates.push(tr(`at least ${MIN_GOOD_SALES} good units made on site and delivered`, `至少 ${MIN_GOOD_SALES} 件自製良品`));
  if (c && mode === 'roi' && c.quantity < MIN_GOOD_SALES) gates.push(tr(`at least ${MIN_GOOD_SALES} good units`, `至少 ${MIN_GOOD_SALES} 件良品`));
  if (mode === 'roi' || mode === 'balanced') gates.push(tr('capital spent above $0', '資本支出大於零'));
  const qualify = gates.length ? tr(`Qualification requires ${gates.join(' and ')}. Other factories receive no rank.`, `達標條件：${gates.join('；')}。未達標者不列名次。`) : '';
  const ties = mode === 'operating' && !c
    ? tr('Equal values share a rank.', '數值相同者名次相同。')
    : tr('Among equal scores, more good units made on site rank higher. Equal on both share a rank.', '分數相同時，自製良品較多者名次較前；兩者皆同則名次相同。');
  return tr(`Ranked by ${t('score_' + mode)}, ${lower ? 'lowest' : 'highest'} first, using round totals before display rounding.`,
    `依${t('score_' + mode)}排名，${lower ? '越低' : '越高'}越前，以整場精確數值計算，而非顯示的四捨五入分數。`) + ` ${qualify} ${ties} ${listed}`.replace(/\s+/g, ' ');
}

/** Final boards only. The student may be outside the top ten. */
export function mountDebrief(root: HTMLElement, room: RoomInfo, rows: BoardRow[], own?: BoardRow) {
  const el = root.querySelector<HTMLElement>('[data-debrief]');
  if (!el || room.status !== 'ended') return;
  const options = (own ? [own,...rows.filter(r => r.id !== own.id)] : rows).filter(r=>r.debrief);
  if (!options.length) return;
  const floors = rows.find(r => r.winnerLayout)?.winnerLayout?.floors ?? createGame(STARTER_MAP, 1).floors;
  const item = room.challenge?.item ?? room.mission?.item;
  const selectors = options.slice(0,2).map((_,i)=>`<label>${mark(i)}
    <select aria-label="${i ? tr('Compare with','比較對象') : tr('Factory','工廠')}">
    ${options.map((r,j)=>`<option value="${j}" ${i===j?'selected':''}>${r.rank ? '#'+r.rank : '—'} · ${name(r)}${r.id===own?.id?tr(' (you)','（你）'):''}</option>`).join('')}
    </select></label>`).join('');
  const digits = scoreDigits(options, room.scoring);
  const qualified = options.filter(r => r.rank).length;
  el.className = 'round-review';
  el.innerHTML = `<h2>${tr('Round review','賽後回顧')}${item ? ' · '+safe(itemName(item)) : ''}</h2>
    ${!own && room.challenge ? `<p>${tr(`${qualified} of ${options.length} factories shown qualified.`,`顯示的 ${options.length} 座工廠中，有 ${qualified} 座達標。`)}</p>` : ''}
    <p class="small muted" data-ranking>${rankingRules(room)}</p>
    <div class="review-pair review-select">${selectors}</div><div data-comparison></div>
    <details class="review-prompts"><summary>${tr('Discuss the results','課堂討論')}</summary>
      <ol><li>${tr('When did inventory rise without a matching rise in deliveries? Which station limited output?', '何時存貨增加，交貨速度卻沒有跟著上升？哪一站限制了產出？')}</li>
      <li>${tr('Compare the release schedules and buffers. Which decision would you change in a second round? Predict its effect on lead time.', '比較投料排程與緩衝容量。再比一次會改變哪一項決策？預測它對前置時間的影響。')}</li>
      <li>${tr('Did the highest score also give the highest operating profit? How did ending inventory affect the result?', '最高分的工廠是否也有最高的營業利潤？期末存貨如何影響結果？')}</li>
      <li>${tr('Which stage incurred the most holding cost? How many units sold at a discount?', '哪個階段的存貨持有成本最高？有多少件產品降價售出？')}</li></ol>
    </details>`;
  const selects = Array.from(el.querySelectorAll('select'));
  const view = el.querySelector<HTMLElement>('[data-comparison]')!;
  const draw = () => {
    const pair = selects.map(s=>options[Number(s.value)]);
    const lines = alignedIntervals(pair.map(row=>row.debrief!.samples));
    const boundaries = lines[0].map(p => p.end);
    const end = boundaries.at(-1) ?? 0;
    view.innerHTML = `<div class="review-pair">${pair.map(row=>`<div>${summary(row,room,digits)}</div>`).join('')}</div>
      ${end ? `<div class="review-charts">
        ${plot(lines,'inventory',tr('Mean on-site inventory · units','平均廠內存貨（件）'),end)}
        ${plot(lines,'throughput',tr('Good deliveries · units/min','良品交貨速率（件／分）'),end)}
        </div><label class="review-scrubber">${tr('Inspect interval','檢視區間')}
          <input type="range" min="0" max="${boundaries.length-1}" value="${boundaries.length-1}">
          <output></output></label>
        <p class="small muted">${tr('Each step uses the same interval for both factories. Rates use its actual length. Times start at production.', '兩家工廠的每個階梯皆採相同區間，交貨速率依該區間的實際長度計算。時間從生產開始起算。')}</p>`
        : `<p>${tr('No shared production interval is available.','尚無可比較的共同生產區間。')}</p>`}
      ${([
        [tr('Capacity and waiting','產能與等待'), tr('Compare processing time with blocked and starved time. The busiest station may be working on a different product.', '請比較加工、阻塞與缺料時間。最忙碌的機台可能正在生產其他產品。'), capacityReview],
        [tr('Inventory and investment','存貨與投資'), tr('Selected decisions use equal windows before and after the change. Intervals spanning a change are excluded. Other decisions and material already in transit can affect these figures.',
          '選取決策前後等長的觀察區間，排除跨越變更時間的區間。其他決策與運送中的物料也可能影響數據。'), (row: BoardRow) => investmentReview(row, floors, time)],
        [tr('Station time by state','機台狀態時間'), tr('Measured seconds for stations installed at the close. Removed stations are not included. No units are estimated.',
          '結束時保留機台的實測秒數，不含已移除機台，也不推估產量。'), lossBreakdown],
        [tr('Lifetime station utilization','全期機台稼動率'), tr('Working time divided by all measured time, including stations removed or replaced during the round.',
          '運轉時間除以全部實測時間，包含回合中移除或更換的機台。'), lifetimeReview],
        [tr('Sales by price','依價格分類的銷售'), tr('Counts show units sold. Spot sales beyond market demand earn a reduced price. Contract orders are counted separately.',
          '以件數計，非營收。現貨銷售超過市場需求時以降價成交。合約訂單另計。'), salesReview],
        [tr('Holding cost by stage','各階段持有成本'), tr('Inventory at the end of each tick by where units waited, over the shared round clock. Already included in factory accounts.',
          '依每刻結束時存貨所在位置分類，採共同回合時鐘。已列入工廠帳目。'), holdingReview],
        [tr('Material reconciliation','物料對帳'), tr('Units since this factory was created. A running batch counts as one unit. Older saves lack these counts.',
          '自工廠建立起的物料件數。加工中的批次計為一件。舊存檔沒有這些數量。'), materialReview],
        [tr('Little’s Law check','利特爾法則檢核'), tr('Whole factory, last minute of production. A check is valid only for a steady one-to-one flow.',
          '全廠最後一分鐘的生產。僅在穩定的一對一流程下適用。'), littleReview],
        [tr('Cost of quality','品質成本'), tr('These amounts are already included in factory accounts. Internal rejects and customer returns occur at different stages.',
          '以下金額已列入工廠帳目。內部剔除與顧客退貨發生在不同階段。'), qualityReview],
      ] as const).map(([title, note, render]) => {
        const sections = pair.map(r => render(r));
        if (!sections.some(Boolean)) return '';
        return `<details class="review-analysis"><summary>${title}</summary><p class="muted">${note}</p>
          <div class="review-pair">${pair.map((r,i)=>`<section><h4>${mark(i)}${name(r)}</h4>${sections[i] || '—'}</section>`).join('')}</div></details>`;
      }).join('')}
      <h3>${tr('Closing settings and decisions','結束時的設定與決策紀錄')}</h3>
      <div class="review-pair">${pair.map((r,i)=>`<article><h4>${mark(i)}${name(r)}</h4>${policy(r.debrief!,floors)}</article>`).join('')}</div>`;
    const slider = view.querySelector('input');
    if (!slider) return;
    const inspect = () => {
      const index = Number(slider.value);
      const to = boundaries[index], from = boundaries[index-1] ?? 0;
      const range = time(from)+' – '+time(to);
      view.querySelector('output')!.textContent = range;
      slider.setAttribute('aria-valuetext', range);
      const x = 488 * ((from+to)/2) / end;
      view.querySelectorAll('[data-marker]').forEach(m => m.setAttribute('transform', `translate(${x},0)`));
      view.querySelectorAll<HTMLElement>('[data-values]').forEach(field=>{
        const key = field.dataset.values as Metric;
        field.innerHTML = lines.map((line,i)=>{
          const sample = line[index];
          return `<span>${mark(i)}${sample ? sample[key].toFixed(2) : '—'}</span>`;
        }).join('');
      });
    };
    slider.oninput = inspect;
    inspect();
  };
  let pair = selects.map(s => s.value);
  selects.forEach((s, i) => {
    s.onchange = () => {
      const other = selects[1-i];
      if (other?.value === s.value) other.value = pair[i];
      pair = selects.map(select => select.value);
      draw();
    };
  });
  draw();
}
