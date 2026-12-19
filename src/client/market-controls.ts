import { DEFAULT_DATA as data, type Action, type GameState } from '../engine';
import { marketPeriod, newMarket, ORDER_FACTOR, spotDemand, STOCK_LIMIT, validPolicy } from '../engine/market';
import { itemName } from './i18n';
import { safe, tr } from './ops-common';

export function marketAction(form: FormData): Action | undefined {
  const policy = form.get('fulfillment');
  return validPolicy(policy) ? { type: 'setFulfillment', policy } : undefined;
}

/** Separate the active shipping rule from the spot quote. Warehouse queues may delay a shipment. */
export function marketPolicyHtml(s: GameState, item: string): string {
  if (!s.rules.advanced) return '';
  const m = s.market ?? newMarket();
  const order = marketPeriod(s.tick, data);
  const raw = data.items[item].kind === 'raw';
  let label = tr('Sell on spot market', '現貨銷售');
  if (raw) label = tr('Raw materials sell immediately at spot prices.', '原料一律立即以現貨價售出。');
  else if (m.policy === 'stock') {
    label = tr('Hold in warehouse · no sale', '存入倉庫，暫不出售') + ' · ' + m.stock.length + '/' + STOCK_LIMIT;
    if (m.stock.length >= STOCK_LIMIT) label += tr(' · Full, deliveries blocked', ' · 已滿，暫停入庫');
  } else if (m.policy === 'orders') {
    const left = order.quantity - m.delivered;
    label = tr('Orders first', '優先完成訂單') + ' · ';
    if (item === order.item && left > 0) {
      const price = '$' + (data.items[item].price * ORDER_FACTOR).toFixed(2);
      const seconds = Math.ceil((order.dueTick - s.tick) / data.tickRate);
      label += tr(`${left} left at ${price} for ${seconds} s, then spot`, `剩餘 ${left} 件，每件 ${price}，期限 ${seconds} 秒。其餘以現貨價售出。`);
    } else {
      label += tr('Spot price for this item now', '此品項目前適用現貨價');
    }
  }
  if (!raw && m.policy !== 'stock' && m.stock.length) {
    label += tr(' · Oldest stock ships first. Price applies at shipment.', ' · 庫存先進先出，依出貨時價格結算。');
  }
  return `<div class="small"><strong>${safe(label)}</strong></div>`;
}

export function marketHtml(s: GameState): string {
  if (s.rules.advanced !== true) return '';
  const m = s.market ?? newMarket();
  const current = marketPeriod(s.tick, data);
  const choices = [
    ['spot', tr('Sell on spot market', '現貨銷售')],
    ['orders', tr('Fill orders first', '優先完成訂單')],
    ['stock', tr('Hold in warehouse', '存入倉庫')],
  ];
  const controls = choices.map(([policy, label]) => `<form>
    <input type="hidden" name="fulfillment" value="${policy}">
    <button type="submit" ${m.policy === policy ? 'class="primary" disabled' : ''}>${label}</button>
  </form>`).join('');
  const rows = [0, 1, 2].map(i => {
    const tick = s.tick + i * 60 * data.tickRate;
    const p = marketPeriod(tick, data);
    const base = s.rules.demand?.[p.item] ?? data.items[p.item].demandPerMin;
    const remaining = Math.ceil((p.dueTick - s.tick) / data.tickRate);
    return `<tr><td>${i ? tr('Upcoming', '預告') : tr('Open', '本期')}</td>
      <td>${safe(itemName(p.item))}</td><td>${i ? '—' : m.delivered} / ${p.quantity}</td>
      <td>${remaining} ${tr('s', '秒')}</td><td>$${(data.items[p.item].price * ORDER_FACTOR).toFixed(2)}</td>
      <td>${spotDemand(base, tick, data)} (${p.demandFactor * 100}%)</td></tr>`;
  }).join('');
  const stock = new Map<string, number>();
  for (const u of m.stock) stock.set(u.item, (stock.get(u.item) ?? 0) + 1);
  const summary = [...stock].map(([id, n]) => `${safe(itemName(id))} × ${n}`).join(' · ');
  return `<h3>${tr('Sales dock policy', '銷售站出貨方式')}</h3>
    <div class="actions">${controls}</div>
    <p>${tr('Orders pay a premium for each good unit shipped by the deadline. Other shipments sell on the spot market. An incomplete order counts as missed.', '期限內依訂單出貨的每件良品都可獲得加價，其餘貨品以現貨價售出。未足額交貨的訂單計為逾期。')}</p>
    <p><strong>${tr('Completed', '已完成')} ${m.completed} · ${tr('Missed', '逾期')} ${m.missed}</strong></p>
    <div class="ops-scroll"><table><thead><tr><th>${tr('Order', '訂單')}</th><th>${tr('Item', '品項')}</th>
      <th>${tr('Shipped / due', '已出貨／需求')}</th><th>${tr('Due in', '距交期')}</th>
      <th>${tr('Order price', '訂單單價')}</th><th>${tr('Full-price spot units/min', '每分鐘原價現貨需求量')}</th>
    </tr></thead><tbody>${rows}</tbody></table></div>
    <p class="muted small">${tr('Orders change every minute. The percentage applies to spot demand for all items. Full-price spot sales in the last 60 seconds use this quota. Order shipments do not.', '每分鐘更換訂單。百分比適用於所有品項的現貨需求。過去 60 秒內以原價售出的現貨會占用額度，訂單出貨另計。')}</p>
    <h3>${tr('Finished goods', '成品庫存')} ${m.stock.length} / ${STOCK_LIMIT}</h3>
    ${summary ? `<p>${summary} · ${tr('First out', '最先出貨')} ${safe(itemName(m.stock[0].item))}</p>` : ''}
    <p>${tr('Holding blocks deliveries when full. Raw materials always sell immediately. Choose a selling policy to release the oldest goods first, one per tick.', '倉庫滿載時成品無法入庫，原料一律直接售出。選擇任一銷售方式即依先進先出順序出貨，每個時間步出貨一件。')}</p>
    <p class="muted small">${tr('Holding cost per unit per minute', '每件每分鐘持有成本')} $${(60 * data.holdingCostPerItemSec).toFixed(2)} · ${tr('Included in on-site inventory until shipped', '出貨前納入廠內存貨統計')}</p>`;
}
