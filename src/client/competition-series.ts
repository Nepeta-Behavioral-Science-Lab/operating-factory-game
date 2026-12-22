import type { BoardRow, RoomInfo } from '../shared/protocol';
import { t } from './i18n';
import { safe, tr } from './ops-common';

type Series = Pick<RoomInfo, 'round' | 'rounds' | 'attempt'>;

export const roundTag = (r?: Series | null) => ({ ...((r?.rounds ?? 1) > 1 && { round: r?.round ?? 1 }), ...(r?.attempt && { attempt: r.attempt }) });
export const roundBrief = (r: Series) => (r.rounds ?? 1) > 1
  ? tr(`Round ${r.round ?? 1} of ${r.rounds}. `, `第 ${r.round ?? 1} 回合，共 ${r.rounds} 回合。`) : '';
export const anotherRound = (r: RoomInfo) => r.status === 'ended' && (r.round ?? 1) < (r.rounds ?? 1);
export const nextRoundLabel = (r: Series) => tr(`Start round ${(r.round ?? 1) + 1}`, `開始第 ${(r.round ?? 1) + 1} 回合`);
export const seriesRules = () => tr(
  'Each round starts with fresh factories and a shared seed. First place earns 100 points. Each subsequent place deducts 100 divided by the number of factories. Points are rounded to two decimal places. Ties earn equal points. Unfinished missions and unqualified results earn zero.',
  '每回合重建工廠，全班共用新的隨機種子。第一名得 100 分，每降一名扣 100 除以工廠數的分數，得分四捨五入至小數點後兩位。同名次同分，任務未完成或未達標得零分。');

type Round = NonNullable<BoardRow['series']>['rounds'][number];
const num = (v: number | null | undefined, digits: number, prefix = '') =>
  v == null ? '—' : (v < 0 ? '−' : '') + prefix + Math.abs(v).toFixed(digits);
const hasOps = (r: Round) => r.output !== undefined;
/** Measured final results under the official placing. Older rounds have none. */
const ops = (r: Round) => hasOps(r)
  ? `<small class="members">${num(r.output, 0)} · ${num(r.inventory, 2)} · ${num(r.profit, 2, '$')}</small>` : '';

/** One factory's operating results across rounds, oldest first, measured rounds only. */
export function seriesTrend(row?: BoardRow) {
  const rounds = (row?.series?.rounds ?? []).map((r, i) => ({ ...r, n: i + 1 })).filter(hasOps);
  if (rounds.length < 2) return '';
  const line = (label: string, key: 'output' | 'inventory' | 'profit', digits: number, prefix = '') =>
    `<li>${label}: ${rounds.map(r => num(r[key], digits, prefix)).join(' → ')}</li>`;
  return `<div class="series-trend"><p class="small">${tr(`Rounds ${rounds.map(r => r.n).join(', ')}`, `第 ${rounds.map(r => r.n).join('、')} 回合`)}</p><ul class="small">
    ${line(tr('Good deliveries','良品交貨量'), 'output', 0)}${line(tr('Round mean inventory','整場平均存貨'), 'inventory', 2)}${line(tr('Profit','利潤'), 'profit', 2, '$')}</ul></div>`;
}

/** Campaign students may be outside the visible leaders. Keep their own total visible. */
export function seriesTable(rows: BoardRow[], own?: BoardRow) {
  const results = rows.filter(row => row.series);
  if (own?.series && !results.some(row => row.id === own.id)) results.push(own);
  if (!results.length) return '';
  results.sort((a,b) => b.series!.points - a.series!.points);
  const head = results[0].series!.rounds.map(({seed}, i) =>
    `<th scope="col">${tr('Round','回合')} ${i+1}<small class="members">${tr('Seed','種子')} ${seed}</small></th>`).join('');
  const body = results.map(row => {
    const {rank, points, rounds} = row.series!;
    const name = row.teamNo == null ? row.name : t('teamN').replace('{n}', String(row.teamNo));
    const cells = rounds.map(r => `<td>${r.rank ? '#' + r.rank : '—'} · ${r.points}${ops(r)}</td>`).join('');
    return `<tr class="${row.id === own?.id ? 'you' : ''}"><td>${rank || '—'}</td><td>${safe(name)}</td><td><strong>${points}</strong></td>${cells}</tr>`;
  }).join('');
  const measured = results.some(row => row.series!.rounds.some(hasOps));
  const own_ = own && results.find(row => row.id === own.id);
  return `<section class="series-results"><h2>${tr('Series standings','系列賽總排名')}</h2>
    <p class="muted small">${tr('Each round shows rank and points.','各回合列出名次及積分。')}${measured
      ? ' ' + tr('Below them: good deliveries · round mean inventory · profit. Points depend on rank only.', '其下依序為：良品交貨量 · 整場平均存貨 · 利潤。積分僅依名次計算。') : ''} ${seriesRules()}</p>
    ${seriesTrend(own_)}
    <div class="factory-table"><table class="board"><thead><tr><th>${t('rank')}</th><th>${t(results[0].teamNo == null ? 'name' : 'team')}</th>
      <th>${tr('Total points','總積分')}</th>${head}</tr></thead><tbody>${body}</tbody></table></div></section>`;
}
