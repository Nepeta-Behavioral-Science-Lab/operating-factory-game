import { DEFAULT_DATA as data, floorAt, type Action, type GameState } from '../engine';
import {
  ELECTRICITY_PER_KWH, EMISSIONS_PER_KWH, OPERATOR_LIMIT, POWER_KW, STANDBY_SHARE,
  WAGE_PER_MIN, operatorCount, powerKW,
} from '../engine/staff';
import { machineName, statusName, t } from './i18n';
import { safe, stationInputs, stationTarget, tr } from './ops-common';

export function powerHelp(s: GameState, kind: string): string {
  if (!s.rules.advanced || !(kind in POWER_KW)) return t('powerInfo');
  const standby = STANDBY_SHARE * 100;
  const power = tr(`Power off stops electricity use. Idle stations draw ${standby}% of working power.`,
    `關機後停止耗電。待機用電量為運轉時的 ${standby}%。`);
  return kind !== 'converter' ? power : power + tr(
    ` Assigned operators still earn $${WAGE_PER_MIN}/min, even with power off. Release the operator to stop wages.`,
    ` 操作員在待機及關機時仍支領每分鐘 $${WAGE_PER_MIN} 的工資。解除指派後才停止計薪。`);
}

export function staffAction(form: FormData): Action | undefined {
  const target = stationTarget(form);
  const staffed = form.get('staffed');
  if (!target || (staffed !== '0' && staffed !== '1')) return;
  return { type: 'setStaff', ...target, staffed: staffed === '1' };
}

export function staffHtml(s: GameState): string {
  if (s.rules.advanced !== true) return '';
  const fmt = (value = 0) => value.toFixed(3);
  const assigned = operatorCount(s);
  const rows = Object.values(s.entities).map(e => {
    const kind = data.machines[e.type].kind;
    if (!(kind in POWER_KW)) return '';
    const processor = kind === 'converter';
    const floor = floorAt(s, e.y)!;
    const name = `${safe(machineName(e.type))} · ${floor.id}F (${e.x + 1}, ${e.y - floor.y0 + 1})`;
    const button = e.staffed ? tr('Release', '解除指派') : tr('Assign', '指派');
    const operator = !processor ? tr('Automatic', '自動') : e.staffed ? tr('Assigned', '已指派') : tr('Unstaffed', '無人操作');
    const form = processor ? `<form data-staff>
      ${stationInputs(e)}
      <input type="hidden" name="staffed" value="${e.staffed ? 0 : 1}">
      <button type="submit" aria-label="${button} · ${name}" ${!e.staffed && assigned >= OPERATOR_LIMIT ? 'disabled' : ''}>${button}</button>
    </form>` : '';
    return `<tr><th scope="row">${name}<small>${safe(statusName(e.status))}</small></th>
      <td>${powerKW(kind, e.status === 'working', e.off).toFixed(1)}</td><td>${operator}</td><td>${form}</td></tr>`;
  }).join('');
  return `<h3>${tr('Operators assigned', '已指派操作員')} · ${assigned} / ${OPERATOR_LIMIT}</h3>
    <p>${tr('New processing machines take one available operator. Release an operator before assigning them elsewhere. Unstaffed machines pause mid-batch.', '新增加工機台時會自動指派一名可用操作員。調度前須先解除原指派。無人操作時，加工中的批次會暫停。')}</p>
    <p>${tr('Each assigned operator earns', '每名已指派操作員的工資為')} $${WAGE_PER_MIN}${tr('/min, including idle time, repairs and power-off periods.', '／分，包含閒置、維修與關機時間。')}</p>
    <div class="ops-callout">
      ${tr('Cumulative wages', '累計工資')} $${fmt(s.stats.wageCost)} · ${tr('Electricity', '用電')} ${fmt(s.stats.energyKWh)} kWh ($${fmt(s.stats.energyCost)}) ·
      ${tr('Emissions', '排放量')} ${fmt(s.stats.emissionsKg)} kg CO₂e
      <small>${tr('Wages and electricity are included in running costs.', '運轉成本已含工資與電費。')}</small>
    </div>
    ${rows ? `<div class="ops-scroll"><table><thead><tr><th>${tr('Station', '工作站')}</th><th>kW</th><th>${tr('Operator', '操作員')}</th><th>${tr('Action', '操作')}</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : `<p>${tr('Place a processing machine to assign an operator.', '請先放置加工機台以指派操作員。')}</p>`}
    <p>${tr('Simulation assumptions', '模擬假設')} · $${ELECTRICITY_PER_KWH}/kWh · ${EMISSIONS_PER_KWH} kg CO₂e/kWh.
      ${tr('The meter covers only the stations listed above. Standby draws', '電表僅計入上表所列機台。待機耗電為運轉時的')} ${STANDBY_SHARE * 100}${tr('% of working power. Switched-off machines draw zero.', '%。關機時不耗電。')}</p>`;
}
