import { DEFAULT_DATA as data, salesRate, type GameState, type LevelDef, type LevelProgress } from '../engine';
import { getLang } from './i18n';

const tr = (en: string, zh: string) => getLang() === 'zh' ? zh : en;
const escapeText = (s: string) => s.replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');

/** Use the lesson's scoring windows, even when the factory also sells other items. */
export function lessonFeedback(s: GameState, level: LevelDef, progress: LevelProgress): string {
  const goal = level.goal;
  const sold = s.stats.sold[goal.item] ?? 0;
  const elapsed = (s.tick / data.tickRate).toFixed(1);
  const stations = Object.values(s.entities);
  const count = (type: string) => stations.filter(e => e.type === type).length;
  const beltCount = count('conveyor');
  let result: string;
  let experiment: string;

  if (goal.type === 'sell') {
    result = tr(`You sold ${sold} of ${goal.count} sheets in ${elapsed} s.`, `你在 ${elapsed} 秒內售出 ${sold} 片鋼板，目標為 ${goal.count} 片。`);
    experiment = progress.done
      ? tr('Try a shorter route. Compare the time and equipment cost for the same order.', '試著縮短運送路線，比較完成同一筆訂單所需的時間與設備成本。')
      : tr('Follow one sheet back from the sales dock. Check each output arrow and the supply of billets to the roller.', '從銷售站往回追蹤鋼板的路徑。檢查各站出料箭頭，以及軋延機的鋼坯供應。');
  } else if (goal.type === 'quality') {
    const { defectsShipped, defectsCaught, returnsCost } = s.stats;
    const cost = returnsCost.toFixed(2);
    result = tr(
      `${sold} of ${goal.good} good sheets sold. Inspection removed ${defectsCaught} units. Customers returned ${defectsShipped} (limit ${goal.maxDefects}), costing $${cost}.`,
      `鋼板良品售出 ${sold} 片，目標 ${goal.good} 片。檢驗剔除 ${defectsCaught} 件，客戶退貨 ${defectsShipped} 件（上限 ${goal.maxDefects} 件），退貨成本 $${cost}。`);
    if (defectsShipped > 0) {
      experiment = tr('Trace every route into the sales dock. Check whether any sheet can bypass inspection.', '逐一追蹤通往銷售站的路線，檢查是否有鋼板能繞過檢驗站。');
    } else if (!progress.done && level.id === 'breakdowns-defects') {
      experiment = tr('Compare roller starvation time before and after increasing its input buffer during melter repairs.', '試著加大軋延機的輸入緩衝區，比較熔爐維修期間軋延機缺料的時間。');
    } else if (!progress.done) {
      experiment = tr('Check the connection before the sales dock, then time the next ten good shipments.', '檢查銷售站前方的連接，再測量接下來售出十片良品所需的時間。');
    } else {
      experiment = tr('Try upgrading the roller. Compare rejects and the cost of filling the same order.', '試著升級軋延機，比較完成相同訂單時的剔除件數與成本。');
    }
  } else {
    const target = goal.type === 'rate' ? goal.perMin : goal.minPerMin;
    const rate = salesRate(s, data, 30, goal.item);
    const held = (progress.holdTicks / data.tickRate).toFixed(1);
    result = tr(`The final sheet sales rate was ${rate.toFixed(1)}/min against a target of ${target}/min. The final qualifying streak lasted ${held} of ${goal.holdSec} s.`,
      `鋼板銷售速率為每分鐘 ${rate.toFixed(1)} 片，目標為 ${target} 片。結束時連續達標 ${held} 秒，需維持 ${goal.holdSec} 秒。`);
    const leads = s.stats.goalLead?.ticks ?? [];
    const lead = leads.length ? leads.reduce((a, b) => a + b, 0) / leads.length / data.tickRate : undefined;
    if (goal.type === 'leanFlow') {
      result += lead === undefined ? tr(' No sheet has reached the dock yet.', '尚未售出鋼板，無法計算前置時間。') :
        tr(` The last ${leads.length} sheets averaged ${lead.toFixed(2)} s against a ${goal.maxLeadSec} s limit.`,
          `最近 ${leads.length} 片鋼板的平均前置時間為 ${lead.toFixed(2)} 秒，上限為 ${goal.maxLeadSec} 秒。`);
    }
    if (s.tick < 30 * data.tickRate) {
      experiment = tr('Let the line run for 30 seconds before the hold timer can start.', '先讓產線運轉 30 秒，之後才會開始計算持續達標時間。');
    } else if (!progress.done && rate >= target && (goal.type === 'rate' || (lead !== undefined && lead <= goal.maxLeadSec))) {
      experiment = tr('The latest measurements qualify. Keep them within target for the full hold period.', '最新數值已達標。請在整段指定時間內持續維持目標。');
    } else if (level.id === 'slow-machine') {
      experiment = tr('Compare one roller upgrade with one melter upgrade. Which changes sheet sales more?', '分別試著升級一次軋延機或熔爐。哪一種做法對鋼板銷售速率影響較大？');
    } else if (level.id === 'meeting-demand') {
      experiment = tr(`You finished with ${count('roller')} rolling stations. Compare their combined capacity with the supply of billets.`,
        `結束時有 ${count('roller')} 台軋延機。比較合計產能與鋼坯供應速率。`);
    } else if (level.id === 'crowded-belts') {
      experiment = tr('Compare releasing 20 and 30 billets/min from a fresh start. Observe the queue and sheet lead time.', '從初始配置分別試用每分鐘 20 塊與 30 塊鋼坯的投料速率，觀察排隊情況與鋼板前置時間。');
    } else {
      experiment = tr(`Your layout uses ${beltCount} belt cells. Try a different route with the same release rate and compare travel times.`,
        `目前配置使用 ${beltCount} 格輸送帶。維持投料速率，改變路線並比較運送時間。`);
    }
  }

  return `<section class="lesson-feedback"><h3>${tr('Your run', '本次表現')}</h3><p>${escapeText(result)}</p>
    <p><strong>${tr('Next experiment', '下次實驗')}</strong> ${escapeText(experiment)}</p></section>`;
}
