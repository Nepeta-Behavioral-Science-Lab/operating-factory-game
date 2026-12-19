import { DEFAULT_DATA as data, dimsOf, type Entity, type GameState } from '../engine';
import { observed } from '../engine/analysis';
import { floorName, machineName, statusName, t } from './i18n';
import { safe, tr } from './ops-common';

export type HeatMode = 'off' | 'utilisation' | 'congestion';
const modes = ['utilisation', 'congestion'] as const;
const palette = {
  utilisation: ['#d6eeef', '#7bc4c7', '#247688', '#143c69'],
  congestion: ['#fff2d9', '#f8b455', '#b74c22', '#762339'],
};

export function isStation(e: Entity) {
  return ['extractor', 'purchaser', 'converter', 'inspector', 'lab'].includes(data.machines[e.type].kind);
}

/** Recompute the set on each click. Removed stations and status changes do not leave stale ids. */
export function nextStation(s: GameState, status: string, current?: Entity): Entity | undefined {
  const matches = Object.values(s.entities).filter(e => isStation(e) && e.status === status);
  const i = matches.findIndex(e => e.id === current?.id);
  return matches[i + 1] ?? matches[0];
}

export function heatValue(e: Entity, mode: HeatMode) {
  if (mode === 'off' || !isStation(e)) return null;
  const { total, busy } = observed(e);
  if (busy === null) return null;
  const ratio = mode === 'utilisation' ? busy : (e.times?.blocked ?? 0) / total;
  const percent = Math.round(100 * ratio);
  const band = Math.min(3, Math.floor(percent / 25));
  return { label: percent + '%', bg: palette[mode][band], fg: band < 2 ? '#112536' : '#ffffff' };
}

const title = (mode: HeatMode) => mode === 'utilisation' ? tr('Utilisation','利用率')
  : mode === 'congestion' ? tr('Congestion','阻塞率') : tr('Off','關閉');

function legend(mode: HeatMode) {
  if (mode === 'off') return '';
  const description = mode === 'utilisation'
    ? tr('Working time as a share of all recorded time, including stops. A high share alone cannot establish a bottleneck.', '工作時間占全部紀錄時間的比例，分母含停機時間。利用率高仍須搭配排隊情形判斷瓶頸。')
    : tr('Share of recorded time blocked by lack of output space or a full order queue. Check downstream capacity.', '因出料空間不足或待收訂單已滿而受阻的時間占比。可檢查下游產能。');
  return `<div class="heat-legend">${palette[mode].map((bg,i) =>
    `<span><i style="background:${bg}"></i>${i*25}–${i===3 ? 100 : i*25+24}%</span>`).join('')}</div>
    <p class="muted small">${description} ${tr('Since first observation. Unshaded stations have no readings.', '自首次觀測起計算。未上色的機台尚無紀錄。')}</p>`;
}

export function heatControls(mode: HeatMode) {
  return `<section class="kpi-group heat-controls"><h3>${tr('Floor heatmap', '廠區熱圖')}</h3>
    <div class="heat-options">${(['off', ...modes] as const).map(m =>
      `<button data-heat="${m}" aria-pressed="${mode === m}">${title(m)}</button>`).join('')}</div>${legend(mode)}</section>`;
}

export function drawHeat(ctx: CanvasRenderingContext2D, e: Entity, mode: HeatMode, x: number, y: number, w: number, h: number) {
  const heat = heatValue(e, mode);
  if (!heat) return;
  ctx.save();
  ctx.fillStyle = heat.bg;
  ctx.globalAlpha = 0.68;
  ctx.fillRect(x+2, y+2, w-4, h-4);
  if (w >= 22 && h >= 15) {
    const size = Math.min(15, Math.floor(w/3), Math.floor(h/2));
    ctx.globalAlpha = 1;
    ctx.font = `700 ${size}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const span = Math.min(w-4, ctx.measureText(heat.label).width+6);
    ctx.fillRect(x+(w-span)/2, y+(h-size)/2-2, span, size+4);
    ctx.fillStyle = heat.fg;
    ctx.fillText(heat.label, x+w/2, y+h/2, span-2);
  }
  ctx.restore();
}

export function heatmaps(s: GameState) {
  const entities = Object.values(s.entities);
  if (!entities.some(isStation)) return `<p>${tr('No stations to display.', '目前沒有可顯示的機台。')}</p>`;
  return s.floors.map(f => {
    const onFloor = entities.filter(e => e.y >= f.y0 && e.y < f.y0 + f.height);
    if (!onFloor.some(isStation)) return '';
    const views = modes.map(mode => {
      const shapes = onFloor.map(e => {
        const { w, h } = dimsOf(data, e.type, e.dir);
        const heat = heatValue(e, mode);
        const info = safe(machineName(e.type)) + ' · (' + (e.x+1) + ', ' + (e.y-f.y0+1) + ')';
        return `<g transform="translate(${e.x} ${e.y-f.y0})">
          <title>${info} ${heat?.label ?? ''}</title>
          <rect width="${w}" height="${h}" rx=".12" fill="${heat?.bg ?? '#a1adb7'}" stroke="#fafafa" stroke-width=".05"/>
          ${heat ? `<text x="${w/2}" y="${h/2}" font-size="${Math.min(.68,w/3)}" text-anchor="middle" dominant-baseline="central" fill="${heat.fg}">${heat.label}</text>` : ''}
        </g>`;
      }).join('');
      return `<article class="ops-chart"><b>${title(mode)}</b>
        <svg viewBox="0 0 ${f.width} ${f.height}" role="img" aria-label="${safe(floorName(f.id))} · ${title(mode)}">${shapes}</svg>
        ${legend(mode)}</article>`;
    }).join('');
    return `<h3>${safe(floorName(f.id))}</h3><div class="ops-grid">${views}</div>`;
  }).join('');
}

export function glossary(s: GameState) {
  const entries = [
    [statusName('starved'), tr('A station lacks a required input. Check the recipe and the last delivery.', '機台缺少必要物料。可核對配方及最近一次進料。')],
    [statusName('blocked'), tr('A station cannot pass work on or has no room for another batch. Check output space and the next station.', '機台無法送出物料或沒有空間容納下一批。可檢查出料空間及下一站。')],
    [title('utilisation'), tr('The heatmap divides working time by total recorded time. The highest utilisation indicator weights recent activity more heavily.', '熱圖將工作時間除以總紀錄時間。最高利用率指標則給予近期活動較高權重。')],
    [title('congestion'), tr('The share of recorded time a station spent blocked. A short blockage may be temporary. Compare upstream and downstream stations.', '機台受阻的時間占總紀錄時間的比例。短暫阻塞可能只是暫時現象，可比較上下游機台的紀錄。')],
    [tr('Bottleneck', '瓶頸'), tr('The resource limiting total output. Test whether increasing its capacity raises good sales under the same demand.', '限制整體產出的資源。可在相同需求下測試提高該站產能後良品銷量是否增加。')],
    [t('throughput'), tr('Good units sold per minute across all products. During the first minute the rate uses elapsed time.', '所有品項每分鐘售出的良品數。未滿一分鐘時依實際經過時間換算。')],
    [tr('Work in progress','在製品'), tr('Units in production, queues and transport inside the factory. More inventory increases holding costs.', '廠內生產中、等待及運送中的物料數。存貨增加會提高持有成本。')],
    [t('lead'), tr('Time from the oldest input entering the factory to sale, including waiting. The dashboard averages good sales over the last minute.', '從最早的投入物進廠到售出的時間，含等待。儀表板採計近一分鐘售出良品的平均值。')],
    [t('firstPassYield'), tr('Share of processing output made without defects. Inspection can catch defects but cannot improve this ratio.', '加工產出中無瑕疵的比例。檢驗可以攔截瑕疵品，無法提高此比例。')],
    [t('operatingProfit'), tr('Sales less operating costs, including materials, running, storage and returns. Equipment and land purchases are excluded.', '銷售收入扣除原料、運轉、持有及退貨等營運成本。設備與土地支出另計。')],
  ];
  if (s.rules.advanced) entries.push([tr('On-site inventory','廠內存貨'),tr('Production units plus finished stock. Supplier transit is excluded.', '在製品加上成品庫存，排除供應商運送中的物料。')]);
  return `<dl class="ops-glossary">${entries.map(([term,definition]) => `<dt>${safe(term)}</dt><dd>${safe(definition)}</dd>`).join('')}</dl>`;
}
