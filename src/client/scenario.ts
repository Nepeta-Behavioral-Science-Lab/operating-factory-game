import { DEFAULT_DATA as data } from '../engine';
import { SCENARIO_LIMITS as limits, scenarioError, type RoomInfo, type Scenario } from '../shared/protocol';
import { itemName, machineName, t } from './i18n';
import { tr, safe } from './ops-common';

// Initial host form only. Existing competitions keep their own rules, including
// an intentionally absent target, seed or capital limit.
export const DEFAULT_COMPETITION = {
  durationSec: 10 * 60, preparationSec: 120,
  assistance: 'standard',
  scoring: 'efficiency',
  challenge: { item: 'steel_sheet', quantity: 160, minQuality: 100 },
  startTier: 1, maxTier: 1, expansion: false, defectRate: 0, creditLimit: 0,
  scenario: { capitalBudget: 500, seed: 7 },
} satisfies Partial<RoomInfo>;

export const advancedTitle = () => tr('Advanced operations','進階作業管理');
export function advancedChoice(enabled = false) {
  return `<div class="advanced-choice"><label><input name="advanced" type="checkbox" ${enabled ? 'checked' : ''}>
    <strong>${advancedTitle()}</strong></label>
    <p class="muted small">${tr('Manage orders, stock, suppliers, work releases, staffing, energy and machine downtime. Demand changes every game minute. Open Operations on the factory panel to adjust policies.',
      '管理訂單、庫存、供應商、投料、人力、能源及機台停機。需求每遊戲分鐘變動一次。從工廠面板開啟「作業控制」即可調整政策。')}</p></div>`;
}

export function scenarioFields(s?: Scenario): string {
  const field = (label: string, name: string, value: number | undefined, max: number, min = 1, hint = '') =>
    `<label class="inline-label">${safe(label)} <input type="number" name="${safe(name)}" step="1" min="${min}" max="${max}"
      value="${safe(value ?? '')}" placeholder="${safe(hint)}"></label>`;
  return `<details class="mission-fields scenario-fields" ${s ? 'open' : ''}>
    <summary>${tr('Custom scenario', '自訂情境')}</summary>
    ${advancedChoice(s?.advanced)}
    <p class="muted small">${tr('Blank fields use the tier budget, catalog and a shared random seed. Failures are off unless advanced operations or explicit failure times are selected.', '欄位留白時，沿用層級預算與預設值，並為所有工廠隨機產生同一個種子。進階模式或設定故障時間才會啟用故障。')}</p>
    ${field(t('startCash') + ' ($)', 'startCash', s?.startCash, limits.startCash)}
    ${field(t('capitalBudget') + ' ($)', 'capitalBudget', s?.capitalBudget, limits.capitalBudget)}
    <p class="muted small">${t('capitalRule')}</p>
    ${field(tr('Shared random seed', '共用亂數種子'), 'seed', s?.seed, limits.seed, 0)}
    <p class="muted small">${tr('For random failures on all processing machines, enter both times. MTBF measures working time only.', '要讓所有加工機台隨機故障，請填寫兩個時間。平均故障間隔只計入加工時間。')}</p>
    ${field(tr('Mean time between failures (s)', '平均故障間隔（秒）'), 'mtbfSec', s?.mtbfSec, limits.seconds)}
    ${field(tr('Repair time (s)', '修復時間（秒）'), 'repairSec', s?.repairSec, limits.seconds)}
    <details ${s?.demand ? 'open' : ''}><summary>${tr('Full-price demand per minute', '每分鐘原價需求量')}</summary>
      ${Object.values(data.items).map(i => field(itemName(i.id), 'demand.' + i.id, s?.demand?.[i.id], limits.demand, 0, String(i.demandPerMin))).join('')}
    </details>
    <details ${s?.machineCosts ? 'open' : ''}><summary>${tr('Machine purchase prices ($)', '設備購買價格（元）')}</summary>
      <p class="muted small">${tr('Upgrades also use these prices. Running costs stay the same.', '升級費用也依此價格計算。運轉成本維持不變。')}</p>
      ${Object.values(data.machines).map(m => field(machineName(m.id), 'machineCosts.' + m.id, s?.machineCosts?.[m.id], limits.machineCosts, 1, String(m.cost))).join('')}
    </details>
  </details>`;
}

export function readScenario(fd: FormData): Scenario | undefined {
  const scenario: Scenario = {};
  if (fd.get('advanced') === 'on') scenario.advanced = true;
  for (const key of ['seed', 'startCash', 'capitalBudget', 'mtbfSec', 'repairSec'] as const) {
    const value = fd.get(key);
    if (value) scenario[key] = Number(value);
  }
  for (const key of ['demand', 'machineCosts'] as const) {
    for (const id of Object.keys(key === 'demand' ? data.items : data.machines)) {
      const value = fd.get(key + '.' + id);
      if (value) (scenario[key] ??= {})[id] = Number(value);
    }
  }
  if ((scenario.mtbfSec === undefined) !== (scenario.repairSec === undefined)) {
    throw new Error(tr('Enter both MTBF and repair time in whole seconds.', '請同時輸入平均故障間隔與修復時間，單位為整秒。'));
  }
  if (scenarioError(scenario)) throw new Error(tr('Check the custom scenario values.', '請檢查自訂情境的數值。'));
  return Object.keys(scenario).length ? scenario : undefined;
}

export function scenarioBrief(s?: Scenario): string {
  if (!s) return '';
  const parts = [];
  if (s.advanced) parts.push(advancedTitle());
  if (s.startCash !== undefined) parts.push(t('startCash') + ' $' + s.startCash);
  if (s.capitalBudget !== undefined) parts.push(t('capitalBudget') + ' $' + s.capitalBudget + '. ' + t('capitalRule'));
  if (s.seed !== undefined) parts.push(tr('Seed ', '種子 ') + s.seed);
  if (s.mtbfSec) parts.push(tr('Processor MTBF ', '加工機台平均故障間隔 ') + s.mtbfSec + tr(' s, repair ', ' 秒，修復 ') + s.repairSec + tr(' s', ' 秒'));
  for (const [id, n] of Object.entries(s.demand ?? {})) parts.push(itemName(id) + tr(' demand ', ' 需求量 ') + n + t('perMin'));
  for (const [id, n] of Object.entries(s.machineCosts ?? {})) parts.push(machineName(id) + ' $' + n);
  return parts.length ? ' ' + parts.join(' · ') : '';
}
