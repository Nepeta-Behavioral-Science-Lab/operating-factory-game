import { STARTER_MAP, createGame } from '../engine';
import { TICK_MS, type BoardRow, type RoomInfo } from '../shared/protocol';
import { itemName, machineName, t } from './i18n';
import { safe, tr } from './ops-common';
import { scoreDigits } from './competition-controls';
import { decisionLabel } from './replay';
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

// A partial last interval and a round stopped early use their actual tick counts.
export function intervals(samples: Trace['samples']) {
  return samples.slice(1).flatMap(([end, sum, delivered], i) => {
    const [start, priorSum, priorDelivered] = samples[i];
    const span = end - start;
    if (span <= 0) return [];
    return [{start, end, inventory: (sum - priorSum) / span, throughput: (delivered - priorDelivered) * minute / span}];
  });
}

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
    [tr('Ending inventory','期末存貨'),row.wip], [t('operatingProfit'), costs?.operatingProfit != null ? '$'+costs.operatingProfit.toFixed(2) : null],
  ];
  return `<dl>${values.map(([label,v])=>`<div><dt>${label}</dt><dd>${v ?? '—'}</dd></div>`).join('')}</dl>${calculation}`;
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
    <div class="review-pair review-select">${selectors}</div><div data-comparison></div>
    <details class="review-prompts"><summary>${tr('Discuss the results','課堂討論')}</summary>
      <ol><li>${tr('When did inventory rise without a matching rise in deliveries? Which station limited output?', '何時存貨增加，交貨速度卻沒有跟著上升？哪一站限制了產出？')}</li>
      <li>${tr('Compare the release schedules and buffers. Which decision would you change in a second round? Predict its effect on lead time.', '比較投料排程與緩衝容量。再比一次會改變哪一項決策？預測它對前置時間的影響。')}</li>
      <li>${tr('Did the highest score also give the highest operating profit? How did ending inventory affect the result?', '最高分的工廠是否也有最高的營業利潤？期末存貨如何影響結果？')}</li></ol>
    </details>`;
  const selects = Array.from(el.querySelectorAll('select'));
  const view = el.querySelector<HTMLElement>('[data-comparison]')!;
  const draw = () => {
    const pair = selects.map(s=>options[Number(s.value)]);
    const lines = pair.map(row=>intervals(row.debrief!.samples));
    const end = Math.max(0,...lines.map(line=>line.at(-1)?.end ?? 0));
    const boundaries = [...new Set(lines.flatMap(line=>line.map(p=>p.end)))].sort((a,b)=>a-b);
    view.innerHTML = `<div class="review-pair">${pair.map(row=>`<div>${summary(row,room,digits)}</div>`).join('')}</div>
      ${end ? `<div class="review-charts">
        ${plot(lines,'inventory',tr('Mean on-site inventory · units','平均廠內存貨（件）'),end)}
        ${plot(lines,'throughput',tr('Good deliveries · units/min','良品交貨速率（件／分）'),end)}
        </div><label class="review-scrubber">${tr('Inspect interval','檢視區間')}
          <input type="range" min="0" max="${boundaries.length-1}" value="${boundaries.length-1}">
          <output></output></label>
        <p class="small muted">${tr('Each step shows one interval. Delivery rates use its actual length. Times start at production.', '每個階梯表示一個區間，交貨速率依該區間的實際長度計算。時間從生產開始起算。')}</p>`
        : `<p>${tr('No production time elapsed.','尚未開始生產。')}</p>`}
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
          const sample = line.find(p=>p.end >= to && p.start < to);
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
