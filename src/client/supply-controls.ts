import {
  DEFAULT_DATA as data, MAX_CARDS, MAX_CONWIP, MAX_INBOUND, SUPPLIER_SECONDS, extractorSource, floorAt,
  supplierPrice, supplyLoad, type Action, type GameState,
} from '../engine';
import { itemName, machineName } from './i18n';
import { safe, stationInputs, stationTarget, tr } from './ops-common';

export function supplyHtml(s: GameState): string {
  if (s.rules.advanced !== true) return '';
  const all = Object.values(s.entities);
  const load = supplyLoad(all);
  const apply = `<button type="submit">${tr('Apply', '套用')}</button>`;
  const limit = (name: string, max: number, value?: number) =>
    `<input type="number" name="${name}" min="1" max="${max}" step="1" value="${value ?? ''}" placeholder="${tr('Unlimited', '不限')}">`;
  const rows = all.filter(e => ['extractor', 'purchaser'].includes(data.machines[e.type].kind)).map(e => {
    const dock = data.machines[e.type].kind === 'purchaser';
    const item = dock ? e.recipe : extractorSource(s, data, e).item;
    const f = floorAt(s, e.y)!;
    const next = e.inbound?.[0];
    const wait = next && Math.max(0, Math.ceil((next.due - s.tick) / data.tickRate));
    const option = (express: boolean) => {
      const name = express ? tr('Express', '快送') : tr('Regular', '一般');
      const sec = express ? SUPPLIER_SECONDS.express : SUPPLIER_SECONDS.normal;
      const price = item ? ' · $' + supplierPrice(data, item, express).toFixed(2) : '';
      return `<option value="${express ? '1' : '0'}" ${!!e.express === express ? 'selected' : ''}>${name} ${sec}${tr('s', '秒')}${price}</option>`;
    };
    return `<tr><th scope="row">${safe(machineName(e.type))} · ${f.id}F (${e.x + 1}, ${e.y - f.y0 + 1})
      <small>${item ? safe(itemName(item)) : tr('Select a part at the dock', '請在採購站選擇零件')}</small></th>
      <td>${load.used.get(e.id) ?? 0}</td><td>${dock ? e.inbound?.length ?? 0 : '—'}
      ${next ? `<small>${safe(itemName(next.item))} · ${wait || 0}${tr('s', '秒')}</small>` : ''}</td>
      <td><form><input type="hidden" name="supplyMode" value="source">
      ${stationInputs(e)}
      <label>${tr('Cards', '看板數')}${limit('cards', MAX_CARDS, e.kanbanCards)}</label>
      ${dock ? `<label>${tr('Supplier', '供應商')}<select name="express">${option(false)}${option(true)}</select></label>` : ''}
      ${apply}</form></td></tr>`;
  });
  return `<h3>${tr('Release limits', '投料上限')}</h3>
    <p>${tr('CONWIP reserves a card for each raw unit released or part ordered. Split pieces share the card. Assembly keeps all input cards. Each card returns when its last piece is shipped, stored as finished goods or discarded. At the limit, new releases wait. Allow enough cards to complete a batch.',
      '每件投料或外購品占用一張全廠投料卡（CONWIP）。分批產出共用原卡，組裝保留所有投入卡。最後一件衍生品出貨、入成品庫或報廢後才歸還該卡。達上限時暫停新投料，請保留完成一批所需的卡數。')}</p>
    <form><input type="hidden" name="supplyMode" value="limit">
      <label>${tr('CONWIP limit (cards)', '全廠投料卡上限')}${limit('cap', MAX_CONWIP, s.conwip)}</label>${apply}
      <span>${tr('Cards in production', '生產中卡數')} ${load.inProcessCards} + ${tr('In transit', '在途')} ${load.inbound} = ${load.reserved}</span></form>
    <p>${tr('Physical WIP (pieces or active batches)', '實際在製品（件數或加工中批數）')} · ${load.inPlant}</p>
    <p>${tr('Each source uses one Kanban card per unit until consumption, disposal or exit. Transport and inspection hold the card. Leave a limit blank to remove it.',
      '每個來源每件物料占用一張看板，直到被消耗、報廢或離開生產線。運輸及檢驗期間仍占用看板。留空即解除上限。')}</p>
    ${rows.length ? `<div class="ops-scroll"><table><thead><tr><th>${tr('Source', '來源')}</th><th>${tr('Cards in use', '使用中')}</th>
      <th>${tr('Inbound · next arrival', '在途件數及下批到貨')}</th><th>${tr('Replenishment', '補貨設定')}</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`
      : `<p>${tr('Place an extractor or purchasing dock to set its cards.', '放置開採機或採購站後可設定看板數。')}</p>`}
    <p class="muted small">${tr(
      `Make parts on site using machines and materials, or buy lower-tier parts at an upper-floor dock. Express delivery costs 20% more. Orders are prepaid and keep their original item and arrival time. Each dock holds up to ${MAX_INBOUND} inbound orders. A full or stopped dock delays receipt. Selling a dock scraps its orders without refund. Factory lead time starts at receipt.`,
      `可使用機台與原料自製，或在高樓層採購站外購低階零件。快送加價 20%。下單時付款，已下訂的品項和到貨時間不變。每站最多 ${MAX_INBOUND} 件在途，滿載或停機時延後收貨。出售採購站會報廢在途訂單，無法退款。廠內前置時間從收貨起算。`)}</p>`;
}

export function supplyAction(form: FormData): Action | undefined {
  const limit = (name: string) => form.get(name) === '' ? null : Number(form.get(name));
  switch (form.get('supplyMode')) {
    case 'limit': return { type: 'setConwip', cap: limit('cap') };
    case 'source': {
      const target = stationTarget(form);
      if (target) return { type: 'setSupply', ...target, cards: limit('cards'), express: form.get('express') === '1' };
    }
  }
}
