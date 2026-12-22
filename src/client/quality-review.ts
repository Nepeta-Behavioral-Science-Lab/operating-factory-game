import type { BoardRow } from '../shared/protocol';
import { tr } from './ops-common';

const amount = (n?: number) => n == null ? '—' : '$' + n.toFixed(2);

/** Quality outcomes cover the whole factory, including products outside the challenge. */
export function qualityReview(row: BoardRow): string {
  const q = row.debrief?.quality;
  if (!q) return '';
  const costs = q.spending;
  const lines = [
    [tr('Prevention · Six Sigma', '預防 · 六標準差'), costs
      ? amount(costs.sixSigma) + ' · ' + costs.researchPoints + tr(' research points', ' 研究點數') : '—'],
    [tr('Inspection · equipment', '鑑定 · 檢驗設備'), amount(costs?.inspectorCapital)],
    [tr('Inspection · direct operation', '鑑定 · 檢驗站直接運轉費'), amount(costs?.inspectorRunning)],
    [tr('Internal failure · parts rejected at loading', '內部失敗 · 進料剔除件數'), q.defectsScrapped],
    [tr('Internal failure · rejected at inspection', '內部失敗 · 檢驗剔除件數'), row.defectsCaught],
    [tr('External failure · customer returns', '外部失敗 · 客戶退貨'),
      row.defectsReturned + tr(' units · ', ' 件 · ') + amount(row.costs?.returnsCost)],
  ];
  return `<h4>${tr('Cost of quality · all products', '品質成本 · 全部產品')}</h4>
    <dl>${lines.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join('')}</dl>
    <p class="small muted">${tr(
      'Equipment and Six Sigma use gross spending before resale. Inspection running charges exclude wages and electricity. Both internal rejection counts are part of scrap. Their materials and processing are already in factory costs.',
      '設備與六標準差採轉售前的累計支出。檢驗站運轉費未含工資和電費。兩類內部剔除件數已計入報廢量，原料與加工費已列入工廠成本。')}
    ${costs ? '' : tr('This save lacks a complete spending history.', '此存檔缺少完整的支出紀錄。')}</p>`;
}
