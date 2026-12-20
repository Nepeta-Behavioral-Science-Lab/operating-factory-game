import { DEFAULT_DATA as data, sampleFlow, type GameState, type FlowSample } from '../engine';
import { replayLayout, type Decision } from '../engine/replay';
import { itemName, machineName, recipeName, researchName, t } from './i18n';
import { tr, safe } from './ops-common';
import { layoutDrawing } from './winning-plan';

const time = (tick: number) => (tick / data.tickRate).toFixed(1) + tr(' s', ' 秒');

export function decisionLabel(floors: GameState['floors'], [,kind,value,pieces]: Decision) {
  const labels: Record<string,string> = {
    place: tr('Install','安裝'), remove: tr('Remove','移除'), sell: tr('Sell','出售'), undoSell: tr('Undo sale','復原出售'),
    rotate: tr('Rotate','旋轉'), sixSigma: tr('Six Sigma','六標準差'), upgrade: tr('Upgrade','升級'), service: tr('Maintenance','預防保養'),
    setRecipe: tr('Recipe','配方'), setBufferCap: tr('Buffer','緩衝容量'), setRate: tr('Release rate','投料率'),
    setBatch: tr('Batch release','批次投料'),
    setStaff: tr('Assign staff','人員配置'), setConwip: tr('WIP limit','在製品上限'), setSupply: tr('Cards (+ express)','看板數（+ 快送）'),
    setPower: tr('Power','電源'), setOutputs: tr('Output sides','出料方向'), setPorts: tr('Output ports','出料口'),
    setRoute: tr('Routing','分流規則'), setPurchase: tr('Purchase','採購'), research: tr('Research','研發'),
    buyZone: tr('Buy area','購買廠區'), setFulfillment: tr('Shipping','出貨方式'),
  };
  const details = [Object.hasOwn(labels, kind) ? labels[kind] : tr('Change','變更')];
  if (pieces.length > 1) details.push(String(pieces.length) + tr(' stations',' 台設備'));
  else if (pieces.length) {
    const [type,x,y,,level] = pieces[0];
    const f = floors.find(f => y >= f.y0 && y < f.y0 + f.height);
    details.push(machineName(type) + (f ? ` ${f.id}F (${x+1}, ${y-f.y0+1})` : ''));
    if (kind === 'upgrade') details.push(tr('Level ','等級 ') + level);
  }
  if (kind === 'setPower' || kind === 'setStaff') details.push(value === '1' ? tr('On','啟用') : tr('Off','停用'));
  else if (kind === 'setBatch') {
    const [size, seconds] = value.split('/');
    details.push(size ? tr(size + ' every ' + seconds + ' s', '每 ' + seconds + ' 秒 ' + size + ' 件') : tr('Off', '停用'));
  }
  else if (kind === 'setRate') details.push(value === '∞' ? tr('Full speed', '全速') : value + t('perMin'));
  else if (kind === 'setBufferCap') details.push(value || tr('Default','預設'));
  else if (kind === 'setConwip') details.push(value || '∞');
  else if (kind === 'setRecipe') details.push(recipeName(value));
  else if (kind === 'research') details.push(researchName(value));
  else if (kind === 'setPurchase') details.push(value ? itemName(value) : tr('None','無'));
  else if (kind === 'setFulfillment') details.push(value === 'orders' ? tr('Orders','訂單') : value === 'stock' ? tr('Stock','庫存') : tr('Spot','現貨'));
  else if (kind === 'setRoute') details.push(value === 'even' ? tr('Even','平均') : value === 'filter' ? tr('Filter','篩選') : tr('Priority','優先'));
  else if (value) details.push(value);
  return safe(details.join(' · '));
}

type Frame = { tick: number; count: number; label: string; sample?: FlowSample };

/** Each decision and each measured sample is one frame. A sample at tick t
 * describes the completed work immediately before the decisions at tick t. */
export function mountReplay(root: HTMLElement, s: GameState) {
  const decisions = s.replay?.events ?? [];
  const partial = !s.replay || s.replay.partial;
  const start = partial ? decisions[0]?.[0] ?? s.tick : 0;
  const stations = replayLayout(s);
  const frames: Frame[] = [{tick:start,count:0,label:tr('Starting layout','起始配置')}];
  const jumps: string[] = [];
  let count = 0;
  let sample: FlowSample | undefined;
  function through(tick: number) {
    while (count < decisions.length && decisions[count][0] < tick) {
      const decision = decisions[count++];
      const label = decisionLabel(s.floors, decision);
      jumps.push(`<option value="${frames.length}">${time(decision[0])} · ${label}</option>`);
      frames.push({tick:decision[0],count,label,sample});
    }
  }
  for (const p of (s.stats.history ?? []).slice(-120)) {
    if (p.tick < start || p.tick > s.tick || ![p.tick,p.rate,p.wip,p.profit].every(Number.isFinite)) continue;
    through(p.tick);
    sample = p;
    frames.push({tick:p.tick,count,label:tr('KPI sample','指標取樣'),sample});
  }
  through(Infinity);
  frames.push({tick:s.tick,count,label:tr('Latest layout','最新配置'),sample:sampleFlow(s,data)});
  const end = frames.length - 1;
  const play = tr('Play','播放');
  root.innerHTML = `<p>${tr('Read-only replay. Each step shows a decision or a 10-second sample. Measures keep their original sample time. Refresh for newer data.',
    '唯讀重播。每一步顯示一項決策或每 10 秒一次的取樣，指標保留原始取樣時間。請按更新取得最新資料。')}</p>
    ${partial || s.tick > 1200 * data.tickRate ? `<p class="ops-callout">${tr('Partial history. Up to 180 decisions and 20 minutes of samples are retained.','僅保留部分歷程，最多 180 項決策與 20 分鐘的取樣。')}</p>` : ''}
    <div class="ops-row"><button data-prev>${tr('Previous','上一步')}</button><button data-play>${play}</button><button data-next>${tr('Next','下一步')}</button>
    <input type="range" style="flex:1" aria-label="${tr('Replay step','重播步驟')}" min="0" max="${end}" value="0"></div>
    ${jumps.length ? `<label>${tr('Jump to a decision','跳至決策')}<select><option value="">${tr('Select a decision','選擇決策')}</option>${jumps.join('')}</select></label>` : ''}
    <div data-frame></div>`;
  const slider = root.querySelector('input')!;
  const button = root.querySelector<HTMLButtonElement>('[data-play]')!;
  const prev = root.querySelector<HTMLButtonElement>('[data-prev]')!;
  const next = root.querySelector<HTMLButtonElement>('[data-next]')!;
  const select = root.querySelector('select');
  let cursor = 0, timer = 0;
  function stop() {
    if (timer) window.clearInterval(timer);
    timer = 0;
    button.textContent = play;
  }
  function draw(i: number) {
    cursor = i;
    slider.value = String(i);
    prev.disabled = i === 0;
    next.disabled = i === end;
    if (select) {
      select.value = String(i);
      if (select.selectedIndex < 0) select.value = '';
    }
    const {tick,label,count,sample:p} = frames[i];
    const metrics = p ? `<p>${time(p.tick)} · ${t('throughput')} ${p.rate.toFixed(1)}${t('perMin')} · ${s.rules.advanced ? tr('Mean on-site inventory','平均廠內存貨') : tr('Mean WIP','平均在製品')} ${p.wip.toFixed(1)} · ${t('operatingProfit')} $${p.profit.toFixed(2)}</p>` : '';
    root.querySelector('[data-frame]')!.innerHTML = `<h3>${time(tick)} · ${label}</h3>${metrics}${layoutDrawing({floors:s.floors,stations:stations(count)})}`;
    if (cursor === end) stop();
  }
  slider.oninput = () => { stop(); draw(Number(slider.value)); };
  prev.onclick = () => { stop(); draw(cursor - 1); };
  next.onclick = () => { stop(); draw(cursor + 1); };
  if (select) select.onchange = () => { stop(); draw(Number(select.value)); };
  button.onclick = () => {
    if (timer) return stop();
    if (cursor === end) draw(0);
    button.textContent = t('pause');
    timer = window.setInterval(() => {
      if (!root.isConnected || !root.closest('dialog[open]')) return stop();
      draw(cursor + 1);
    }, 800);
  };
  draw(0);
}
