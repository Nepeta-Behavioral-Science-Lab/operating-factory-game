import { visibleAttempt, type RoomInfo } from '../shared/protocol';
import { api, type HostSeat } from './net';
import { tr, safe } from './ops-common';
import { t } from './i18n';

export const waitingApproval = () => tr('Results are under instructor review.', '成績待教師確認。');
export const automaticNotice = () => tr('Build during preparation. Production runs automatically and the layout and controls are locked.',
  '請在準備期間完成配置。生產開始後將自動運轉，無法更改配置或設定。');

export function formatFields() {
  return `<label class="inline-label">${tr('Competition format','競賽形式')}
    <select name="competitionFormat">
      <option value="classroom">${tr('Classroom','課堂練習')}</option>
      <option value="formal">${tr('Formal competition','正式競賽')}</option>
      <option value="tournament">${tr('Tournament · 3 or 5 rounds','錦標賽 · 3 或 5 回合')}</option>
    </select></label>
    <p class="muted small">${tr('Formal competitions and tournaments lock the roster at production and require instructor approval of each result.',
      '正式競賽與錦標賽在生產時鎖定名單，每回合成績須經教師確認。')}</p>
    <label class="check"><input name="automatedProduction" type="checkbox"> ${tr('Automatic production','自動生產')}</label>
    <p class="muted small">${automaticNotice()} ${tr('Requires at least one minute of preparation.','準備時間至少一分鐘。')}</p>`;
}

export function setupFormat(form: HTMLFormElement, previous?: RoomInfo) {
  const field = (n: string) => form.elements.namedItem(n) as HTMLInputElement;
  const format = field('competitionFormat'), auto = field('automatedProduction');
  format.value = previous?.competitionFormat ?? 'classroom';
  auto.checked = previous?.automatedProduction ?? false;
  const lock = field('lockEnrollment'), rounds = field('rounds'), prep = field('preparation');
  let manual = lock.checked;
  function update() {
    const tournament = format.value === 'tournament';
    rounds.querySelector<HTMLOptionElement>('option:first-child')!.disabled = tournament;
    if (tournament && rounds.value === '1') {
      rounds.value = '3';
      rounds.dispatchEvent(new Event('change'));
    }
    prep.min = auto.checked ? '1' : '0';
    if (auto.checked && Number(prep.value) < 1) prep.value = '1';
    if (!lock.disabled) manual = lock.checked;
    lock.disabled = auto.checked || format.value !== 'classroom';
    lock.checked = lock.disabled || manual;
  }
  auto.onchange = format.onchange = update;
  update();
}

export const unplayedApproval = () => tr('No production ran in this round, so it cannot be approved. Void and replay it, or cancel the competition.',
  '本回合未進行生產，無法確認成績。請作廢並重賽，或取消競賽。');

export function formatBrief(r: Pick<RoomInfo, 'competitionFormat' | 'automatedProduction' | 'attempt' | 'roundAttempt'>) {
  const notes: string[] = [];
  if (r.competitionFormat) notes.push(r.competitionFormat === 'tournament' ? tr('Tournament.', '錦標賽。') : tr('Formal competition.', '正式競賽。'),
    tr('Results require instructor approval.', '成績須經教師確認。'));
  // The replay token keeps counting across rounds. Show the attempt within this round.
  const attempt = visibleAttempt(r);
  if (attempt) notes.push(tr(`Attempt ${attempt + 1}.`, `第 ${attempt + 1} 次比賽。`));
  if (r.automatedProduction) notes.push(automaticNotice());
  return notes.length ? notes.join(' ') + ' ' : '';
}

/** `unplayed`: the board marks the ended round unplayed. Such a round can be voided or cancelled, never approved. */
export function hostControls(r: RoomInfo, campaign = false, busy = false, unplayed = false) {
  if (r.status === 'lobby' || r.status === 'cancelled') return '';
  const button = (cmd: string, label: string, cls = '', off = false) =>
    `<button ${campaign ? 'data-command="' : 'data-menu="host-'}${cmd}" class="${cls}" ${busy || off ? 'disabled' : ''}>${label}</button>`;
  const blocked = !!r.resultsHeld && unplayed;
  return (r.resultsHeld ? button('release', tr('Approve and release results','確認並公布成績'), 'primary', blocked) : '')
    + (blocked ? `<p class="warn small" role="status" data-unplayed-approval>${unplayedApproval()}</p>` : '')
    + (r.status === 'running' || !r.competitionFormat || r.resultsHeld
      ? button('restart', tr('Void and replay round','本回合作廢並重賽'), 'danger') : '')
    + button('history', tr('History and audit log','歷史成績與操作紀錄'));
}

export function restartReason() {
  return window.prompt(tr('Void this attempt and replay with the same roster and seed? This attempt will earn no points. Optional reason',
    '確定要作廢本次比賽，保留名單與種子重賽嗎？本次不計分。可填寫原因'), '')?.trim().slice(0,120);
}

export function approveResults() {
  return window.confirm(tr('Release this result to students? It can no longer be voided.', '確定要公布成績嗎？公布後將無法作廢。'));
}

export async function showHistory(seat: HostSeat, campaign = false) {
  const base = `/api/${campaign ? 'campaigns' : 'rooms'}/${seat.code}/history`;
  const auth = '?key=' + encodeURIComponent(seat.hostKey);
  const dialog = document.createElement('dialog');
  dialog.className = 'competition-history';
  dialog.innerHTML = `<form method="dialog" class="modal-head"><h2>${tr('Round history','回合紀錄')}</h2><button>${tr('Close','關閉')}</button></form><div role="status">${t('boardLoading')}</div>`;
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
  const body = dialog.querySelector('div')!;
  try {
    type Record = { round:number; attempt:number; roundAttempt?:number; n:number; seed:number; outcome:string; released?:boolean; detail?:string; csvMissing?:boolean };
    const { history, issues } = await api<{history: Record[]; issues?: {round:number; attempt:number; roundAttempt?:number}[]}>(base + auth);
    const csv = (n: number | 'audit', label: string) => `<a class="button" href="${base}.csv${auth}&amp;n=${n}" download>${label}</a>`;
    const latest = issues?.at(-1);
    const warning = latest ? `<p class="ops-callout" role="alert">${tr(
      `${issues!.length} history write(s) failed (latest: round ${latest.round}, attempt ${visibleAttempt(latest) + 1}). Download the current results as a backup.`,
      `有 ${issues!.length} 筆歷史紀錄儲存失敗（最近一次：第 ${latest.round} 回合第 ${visibleAttempt(latest) + 1} 次）。請立即下載目前成績備份。`)}</p>` : '';
    body.innerHTML = warning + history.slice().reverse().map(r => `<p>${tr('Round','回合')} ${r.round} · ${tr('Attempt','第幾次')} ${visibleAttempt(r)+1} · ${tr('Seed','種子')} ${r.seed}
      <strong>${r.outcome === 'voided' ? tr('Voided','已作廢') : r.released ? tr('Released','已公布') : tr('Completed','已完成')}</strong>
      ${safe(r.detail ?? '')} ${r.csvMissing ? tr('CSV not saved','CSV 未儲存') : csv(r.n,'CSV')}</p>`).join('') + csv('audit',tr('Download audit log','下載操作紀錄'));
  } catch { body.textContent = t('boardRetry'); }
}
