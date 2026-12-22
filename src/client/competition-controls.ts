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
  const below = row.qualityPct !== undefined && row.qualityPct < target.minQuality;
  const needed = row.additionalGoodRequired;
  const impossible = needed === null || (target.minQuality === 100 && below);
  const messages: string[] = [];
  if (below && needed !== null) messages.push(tr('Below required acceptance', '交貨良率未達標'));
  if (impossible) {
    messages.push(final
      ? tr('A return ruled out 100% acceptance this round', '本回合已有退貨，無法達到 100% 交貨良率')
      : tr('After a return, 100% acceptance is unreachable this round', '已有退貨，本回合無法再達到 100% 交貨良率'));
  }
  if (needed != null && needed > 0) {
    const units = needed === 1 ? 'good unit' : 'good units';
    messages.push(final
      ? tr(`Short by ${needed} ${units} assuming no further returns`, `若不再退貨，仍差 ${needed} 件良品才達標`)
      : tr(`${needed} more ${units} needed if there are no further returns`, `若不再退貨，還需 ${needed} 件良品才達標`));
  } else if (needed === undefined) {
    // Legacy standings only include a percentage. Never infer counts from a rounded rate.
    if (gap) messages.push(final ? tr(`Short by ${gap} on quantity`, `數量差 ${gap} 件`)
      : tr(`${gap} more good ${gap === 1 ? 'unit' : 'units'} for quantity alone`, `僅就數量而言還需 ${gap} 件良品`));
  }
  if (!messages.length) {
    messages.push(row.score != null ? tr('Qualified','已達標') : tr('Check scoring requirements','請確認計分條件'));
  }
  return `<div class="target-gap"><progress max="${target.quantity}" value="${Math.min(sold, target.quantity)}" aria-label="${tr('Good deliveries','良品交貨量')}"></progress>
    <span class="${impossible ? 'warn' : row.score != null ? 'pos' : 'muted'}">${messages.join(' · ')}</span></div>`;
}

// Preserve the order visible on the server even if two ratios round to the same value.
export function scoreDigits(rows: BoardRow[], mode: Scoring | undefined): number {
  const scores = new Set(rows.flatMap(row => row.score == null ? [] : [row.score]));
  for (let digits = mode === 'balanced' ? 6 : 3; digits <= 12; digits++) {
    if (new Set(Array.from(scores, n => n.toFixed(digits))).size === scores.size) return digits;
  }
  return 0; // Display the full number when fixed precision cannot distinguish the scores.
}
