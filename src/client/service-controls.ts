import { DEFAULT_DATA as data, floorAt, machineCost, type Action, type Entity, type GameState } from '../engine';
import {
  PROTECTED_WORK_SECONDS, SERVICE_SECONDS, SERVICED_RISK, SETUP_SECONDS,
  breakdownFor, serviceAvailable, serviceCost,
} from '../engine/service';
import { itemName, machineName, recipeName, statusName } from './i18n';
import { safe, tr } from './ops-common';

const seconds = (ticks: number) => (ticks / data.tickRate).toFixed(1) + tr(' s', ' 秒');

function stopText(e: Entity): string {
  if (e.brokenTicks) return tr('Repair ', '修復 ') + seconds(e.brokenTicks);
  if (e.serviceTicks) return tr('Service ', '保養 ') + seconds(e.serviceTicks);
  if (e.setupTicks) return tr('Setup ', '換線 ') + seconds(e.setupTicks);
  return statusName(e.off ? 'off' : e.status);
}

function serviceRow(s: GameState, e: Entity): string {
  const def = data.machines[e.type];
  const processor = def.kind === 'converter';
  const floor = floorAt(s, e.y)!;
  const product = e.recipe ? (processor ? recipeName(e.recipe) : itemName(e.recipe)) : '—';
  const bd = breakdownFor(s, def);
  const cost = serviceCost(machineCost(s, def));
  const enabled = serviceAvailable(e) && s.cash >= cost;
  const button = `<form data-service>
    <input type="hidden" name="serviceX" value="${safe(e.x)}">
    <input type="hidden" name="serviceY" value="${safe(e.y)}">
    <button type="submit" ${enabled ? '' : 'disabled'}>${tr('Service', '保養')} $${cost}</button>
  </form>`;
  return `<tr>
    <th scope="row">${safe(machineName(e.type))} #${safe(e.id)}<small>${safe(floor.id)}F · (${safe(e.x + 1)}, ${e.y - floor.y0 + 1}) · ${safe(product)}</small></th>
    <td>${safe(stopText(e))}${e.setupTicks && (e.brokenTicks || e.serviceTicks) ? `<small>+ ${tr('Setup ', '換線 ')}${seconds(e.setupTicks)}</small>` : ''}</td>
    <td>${bd ? `${safe(bd.mtbfSec)} / ${safe(bd.repairSec)}` : '—'}</td>
    <td>${e.protectedTicks ? seconds(e.protectedTicks) : '—'}</td>
    <td>${processor ? button : '—'}</td>
  </tr>`;
}

export function serviceHtml(s: GameState): string {
  if (s.rules.advanced !== true) return '';
  const machines = Object.values(s.entities).filter(e => {
    const kind = data.machines[e.type].kind;
    return kind === 'converter' || kind === 'purchaser';
  });
  const riskDrop = (1 - SERVICED_RISK) * 100;
  const intro = tr(
    `Service pauses a processor for ${SERVICE_SECONDS} s and cuts its breakdown risk by ${riskDrop}% for the next ${PROTECTED_WORK_SECONDS} working seconds. The fee is charged immediately as a running cost.`,
    `預防保養會讓加工機台停機 ${SERVICE_SECONDS} 秒，接下來運轉的 ${PROTECTED_WORK_SECONDS} 秒內故障機率降低 ${riskDrop}%。費用立即列入運轉成本。`);
  const setup = tr(
    `Switching a recipe or purchase item takes ${SETUP_SECONDS} s. Recipe changes scrap the machine’s contents. Setup and service count as idle time and continue with power off.`,
    `切換配方或採購品項需 ${SETUP_SECONDS} 秒。變更配方會報廢機內物料。換線與保養均計入閒置時間，關機時仍持續進行。`);
  const cols = [tr('Machine', '機台'), tr('Status', '狀態'), tr('Base MTBF / repair (s)', '平均故障間隔／修復（秒）'),
    tr('Protection left', '剩餘保護時間'), tr('Preventive service', '預防保養')];
  return `<p>${intro}</p><p>${setup}</p>
    ${machines.length ? `<div class="ops-scroll"><table><thead><tr>${cols.map(label => `<th>${label}</th>`).join('')}</tr></thead>
      <tbody>${machines.map(e => serviceRow(s, e)).join('')}</tbody></table></div>
      <p class="muted">${tr('MTBF is the mean working time between failures before preventive service.', '平均故障間隔以未保養時的實際運轉秒數計算。')}</p>`
      : `<p class="muted">${tr('Place a processor or purchasing dock to see its status.', '放置加工機台或採購站後即可查看狀態。')}</p>`}`;
}

export function serviceAction(form: FormData): Action | undefined {
  const x = form.get('serviceX'), y = form.get('serviceY');
  if (typeof x !== 'string' || typeof y !== 'string' || !/^\d+$/.test(x) || !/^\d+$/.test(y)) return;
  if (!Number.isSafeInteger(Number(x)) || !Number.isSafeInteger(Number(y))) return;
  return { type: 'service', x: Number(x), y: Number(y) };
}
