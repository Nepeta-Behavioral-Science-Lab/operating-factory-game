import { MAX_BATCH_SIZE, MAX_BATCH_INTERVAL_SEC, type Entity } from '../engine';
import type { BoardRow, Challenge, Scoring } from '../shared/protocol';
import { stationInputs, tr } from './ops-common';

export function batchControls(e: Entity) {
  const b = e.batch;
  return `<form class="batch-form" data-batch>
    ${stationInputs(e)}
    <strong>${tr('Batch schedule', '批次投料排程')}</strong>
    <div class="batch-inputs">
      <label>${tr('Units per batch', '每批件數')}<input type="number" name="size" min="1" step="1" max="${MAX_BATCH_SIZE}" required value="${b?.size ?? ''}"></label>
      <label>${tr('Interval (s)', '間隔（秒）')}<input type="number" name="intervalSec" min="1" step="1" max="${MAX_BATCH_INTERVAL_SEC}" required value="${b?.intervalSec ?? ''}"></label>
    </div>
    <p class="small muted">${tr('Release at full speed at the start of each interval. Unused capacity expires. A schedule replaces the steady rate.', '每個間隔開始時以全速投料，未用完的額度不累計。啟用排程會取代固定投料率。')}</p>
    <div class="actions"><button type="submit" class="primary">${tr('Apply schedule','套用排程')}</button>
    ${b ? `<button type="submit" value="clear" formnovalidate>${tr('Return to full speed','恢復全速')}</button>` : ''}</div>
    ${b ? `<p class="batch-active">${tr(`Active · ${b.size} every ${b.intervalSec} s`, `已啟用 · 每 ${b.intervalSec} 秒 ${b.size} 件`)}</p>` : ''}
    <div class="form-error" role="alert"></div>
  </form>`;
}

/** Give teams their own target gap without estimating the best setup. */
export function targetGap(row: BoardRow, target: Challenge, final: boolean) {
  const sold = row.manufacturedSold ?? 0;
  const gap = Math.max(0, target.quantity - sold);
  const quality = row.qualityPct !== undefined && row.qualityPct < target.minQuality;
  const messages: string[] = [];
  if (gap) messages.push(final ? tr(`Short by ${gap}`, `差 ${gap} 件`) : tr(`${gap} more good units needed`, `還需 ${gap} 件良品`));
  if (quality) messages.push(tr('Below required acceptance', '交貨良率未達標'));
  if (!messages.length) {
    messages.push(row.score != null ? tr('Qualified','已達標') : tr('Check scoring requirements','請確認計分條件'));
  }
  return `<div class="target-gap"><progress max="${target.quantity}" value="${Math.min(sold, target.quantity)}" aria-label="${tr('Good deliveries','良品交貨量')}"></progress>
    <span class="${row.score != null ? 'pos' : 'muted'}">${messages.join(' · ')}</span></div>`;
}

// Preserve the order visible on the server even if two ratios round to the same value.
export function scoreDigits(rows: BoardRow[], mode: Scoring | undefined): number {
  const scores = new Set(rows.flatMap(row => row.score == null ? [] : [row.score]));
  for (let digits = mode === 'balanced' ? 6 : 3; digits <= 12; digits++) {
    if (new Set(Array.from(scores, n => n.toFixed(digits))).size === scores.size) return digits;
  }
  return 0; // Display the full number when fixed precision cannot distinguish the scores.
}
