import { DEFAULT_DATA as data, type GameState } from '../engine';
import { productionPlan } from '../engine/planner';
import { itemName, machineName, t } from './i18n';
import { safe, tr } from './ops-common';

const amount = (n: number) => '$' + n.toFixed(3);
const number = (n: number) => Number(n.toFixed(3)).toLocaleString('en-US');

export function plannerHtml(s: GameState, item = 'steel_sheet', rate = 30, level = 1): string {
  const choices = Object.values(data.items).filter(i => i.kind !== 'raw');
  if (!choices.some(i => i.id === item)) item = 'steel_sheet';
  const form = `${s.rules.advanced ? `<p class="ops-callout">${tr('Use this as a baseline. The plan excludes order premiums, express freight, workforce limits, wages, energy, supplier delays and maintenance. Compare it with your actual operating profit.', '此為基準估算，未計入訂單加價、急件運費、人力限制、工資、能源、到貨延遲及維護。請與實際營業利益比較。')}</p>` : ''}<form data-plan>
    <label>${tr('Output', '產出品項')}<select name="item">${choices.map(i =>
      `<option value="${safe(i.id)}" ${item === i.id ? 'selected' : ''}>${safe(itemName(i.id))}</option>`).join('')}</select></label>
    <label>${tr('Good units/min', '每分鐘良品數')}<input required type="number" name="rate" min="0.01" max="600" step="0.01" value="${Number(rate)}"></label>
    <label>${tr('All machines', '全部機台')}<select name="level">${Array.from({ length: data.maxLevel }, (_, i) =>
      `<option value="${i+1}" ${level === i+1 ? 'selected' : ''}>${t('level')} ${i+1}</option>`).join('')}</select></label>
    <button type="submit" class="primary">${tr('Calculate', '計算')}</button></form>`;
  const plan = productionPlan(s, data, item, rate, level);
  if (!plan) return form + `<p role="alert">${tr('Check the target and level. A stage with zero yield cannot meet a positive target.', '請檢查目標與機台等級。良率為零的工作站無法達到正的產出目標。')}</p>`;
  const { rows, make, buy, materialCost, activeCost, sale, demand } = plan;
  const headings = [
    tr('Stage', '工作站'), tr('Required/min', '需求量／分'), tr('Yield', '良率'), tr('Good/min each', '每台良品數／分'),
    tr('Load in machines', '機台負荷（台）'), tr('Machines', '所需台數'), tr('Running cost/min', '運轉成本／分'),
  ];
  return form + `<h3>${safe(itemName(item))} · ${tr('Per good unit', '每件良品')}</h3>
    <p>${tr('Materials', '材料')} ${amount(materialCost)} + ${tr('active machine time', '機台運轉')} ${amount(activeCost)}
    = <strong>${amount(make)}</strong></p>
    <p>${tr('Full-price demand', '原價需求量')} ${number(demand)}${t('perMin')} · ${tr('Estimated average selling price', '預估平均售價')} ${amount(sale)}</p>
    <div class="ops-callout">
      <strong>${tr('Make', '自製')}</strong> ${amount(make)} · ${tr('Estimated contribution', '預估邊際貢獻')} ${amount(sale-make)}
      <br><strong>${tr('Buy', '外購')}</strong> ${buy === null ? tr('No eligible dock on an open floor', '已開放的樓層無可採購此品項的採購站')
        : `${amount(buy)} · ${tr('Estimated contribution', '預估邊際貢獻')} ${amount(sale-buy)}`}
    </div>
    <div class="ops-scroll"><table><thead><tr>${headings.map(h => `<th>${h}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(r => `<tr><th>${safe(itemName(r.item))}<small>${safe(machineName(r.machine))}</small></th>
      <td>${number(r.needed)}</td><td>${number(100 * r.good / r.gross)}%</td><td>${number(r.good)}</td>
      <td>${number(r.load)}</td><td><b>${r.machines}</b></td><td>${amount(r.activeCost)}</td></tr>`).join('')}</tbody></table></div>
    <p>${tr('Divide required output by good capacity per machine and round up. This catalog estimate assumes full deposits, current speed research, uninterrupted flow and replacement of rejects. Equipment may still be locked.', '將需求量除以每台良品產能，再無條件進位。估算假設礦區完全覆蓋、使用目前的速度研發成果、連續供料並補足不良品。部分設備可能尚未解鎖。')}</p>
    <p>${tr('Assumes steady sales with no competing line. Excess units sell at a discount. Buying includes dock operation. Estimates exclude equipment purchases, handling, inspection, returns, holding and downtime.', '假設銷售穩定且沒有其他產線共用需求。超量品折價出售。外購含採購站運轉成本。估算不含購置設備、搬運、檢驗、退貨、持有與停機成本。')}</p>`;
}
