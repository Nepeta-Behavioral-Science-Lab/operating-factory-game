import type { BoardRow, RoomInfo } from '../shared/protocol';
import { approveResults, hostControls, restartReason, showHistory } from './competition-format';
import { anotherRound, nextRoundLabel, roundTag, seriesTable } from './competition-series';
import { mountDebrief } from './competition-debrief';
import { errorText, t } from './i18n';
import { api, forgetHost, qrSvg, type HostSeat } from './net';
import { PRESENCE_STALE_MS, campaignHealthView, presenceText, type CampaignHealth } from './campaign-health';
import { readinessChecks, readinessHtml } from './readiness';

export interface HostBoard {
  room: RoomInfo;
  rows: BoardRow[];
  total: number;
  enrollments?: { id: string; name: string; team: string | null }[];
  final?: boolean;
  serverTime?: number;
  asOf?: number;
  /** The last complete live sample, served while some rooms are slow. Never final. */
  stale?: boolean;
  health?: CampaignHealth;
}

interface Display {
  esc(value: string): string;
  boardTable(rows: BoardRow[], youId: string | undefined, full: boolean, room: RoomInfo): string;
  competitionBrief(room: RoomInfo): string;
  teamName(no: number): string;
  timeLeft(room: RoomInfo, offset: number): string;
  cancel(room: RoomInfo, onCancelled: (room: RoomInfo) => void): void;
  replace(room: RoomInfo): void;
}

/** Ten seconds between published samples, plus a five-second delivery allowance. */
export function standingsFreshness(ageMs?: number, received = false) {
  if (ageMs === undefined || ageMs >= 15_000) return { waiting: true, text: t('standingsWaiting') };
  const seconds = String(Math.max(0, Math.floor(ageMs / 1000)));
  return { waiting: false, text: t(received ? 'standingsReceivedAgo' : 'standingsUpdatedAgo').replace('{s}', seconds) };
}

/** Rooms still waiting for a released final board. Held formal results are not delivered by design. */
export function pendingFinal(board: Pick<HostBoard, 'room' | 'final' | 'health'>) {
  return board.final && board.room.status === 'ended' && !board.room.resultsHeld ? board.health?.pendingFinal ?? 0 : 0;
}

/** Keep polling a released final until every room has acknowledged it. */
export function deliveryIncomplete(board: Pick<HostBoard, 'health'>): boolean {
  const d = board.health?.delivery;
  return !!d && !d.held && d.confirmed < d.total;
}

/** Connection counts, the pre-start checklist and final delivery progress. Aggregates only; host view. */
export function campaignStatusExtras(board: Pick<HostBoard, 'room' | 'health'>, esc: (s: string) => string): string {
  const { room: r, health: h } = board;
  if (r.status === 'cancelled') return '';
  const presence = presenceText(h?.presence);
  let html = presence ? `<p class="muted small" data-presence>${esc(t('healthPresence'))}: ${esc(presence)}</p>` : '';
  if (r.status === 'lobby') {
    const stale = !!h?.presence && h.presence.ageMs >= PRESENCE_STALE_MS;
    html += readinessHtml(readinessChecks({
      enrolled: r.playerCount, capacity: r.capacity, teamSize: r.teamSize,
      online: h?.presence?.online, unknown: stale ? r.playerCount : h?.presence?.unknown, counting: h?.presence === null,
      pendingJoins: h?.pendingJoins, roomsNotAnswering: h?.presence?.unknownHeats,
      degraded: !!h && (h.consecutiveFailures > 0 || h.servingStale),
      preparationSec: r.preparationSec, lockEnrollment: r.lockEnrollment,
    }), esc);
  }
  const d = h?.delivery;
  if (r.status === 'ended' && d) {
    const text = t(d.held ? 'deliveryHeld' : 'deliveryConfirmed').replaceAll('{n}', String(d.confirmed)).replaceAll('{total}', String(d.total));
    html += `<p class="${d.confirmed < d.total && !d.held ? 'warn ' : 'muted '}small" data-delivery>${esc(t('healthDelivery'))}: ${esc(text)}</p>`;
  }
  return html;
}

export function openCampaignDashboard(root: HTMLElement, seat: HostSeat, display: Display) {
  const { esc } = display;
  const base = `/api/campaigns/${encodeURIComponent(seat.code)}`;
  const auth = new URLSearchParams({ key: seat.hostKey });
  const joinUrl = new URL(location.pathname, location.origin);
  joinUrl.searchParams.set('join', seat.code);
  // The filter stays mounted through polling so typing and keyboard focus are preserved.
  root.innerHTML = `
    <header class="modal-head"><div><p class="muted">${t('hostDashboard')} · ${t('campaign')}</p><h1>${esc(seat.title)}</h1></div>
      <button data-menu="host-close">${t('backToMenu')}</button></header>
    <div class="host-grid"><div class="host-status"><div data-status></div><div class="actions" data-actions></div>
      <p class="warn" role="status" data-feedback></p>
      <details class="campaign-health" data-health hidden><summary></summary><dl></dl></details></div></div>
    <h2 class="board-heading"><span data-list-heading>${t('campaignBoard')}</span><span class="board-freshness" hidden></span></h2>
    <details class="lobby-team-details" hidden><summary>${t('teamsWithPlaces')}</summary><div class="lobby-team-groups"></div></details>
    <label>${t('filterStandings')} <input type="search" data-filter></label><div data-list></div>`;
  const grid = root.querySelector<HTMLElement>('.host-grid')!;
  const status = root.querySelector<HTMLElement>('[data-status]')!;
  const freshness = root.querySelector<HTMLElement>('.board-freshness')!;
  const actions = root.querySelector<HTMLElement>('[data-actions]')!;
  const feedback = root.querySelector<HTMLElement>('[data-feedback]')!;
  const list = root.querySelector<HTMLElement>('[data-list]')!;
  const healthPanel = root.querySelector<HTMLDetailsElement>('[data-health]')!;
  const filter = root.querySelector<HTMLInputElement>('[data-filter]')!;
  const teamDetails = root.querySelector<HTMLDetailsElement>('.lobby-team-details')!;
  const teamGroups = teamDetails.querySelector<HTMLElement>('.lobby-team-groups')!;
  let board: HostBoard | undefined;
  let pollTimer = 0;
  let request = 0;
  let clockOffset = 0;
  let endUntil = 0;
  let busy = false;
  let actionMarkup = '';

  function renderFreshness() {
    // Older deployments return the HTTP response time without the score sample time.
    if (!board || board.room.status !== 'running' || board.final || board.asOf === undefined) {
      if (!freshness.hidden) freshness.hidden = true;
      return;
    }
    if (freshness.hidden) freshness.hidden = false;
    const label = standingsFreshness(Date.now() + clockOffset - board.asOf);
    if (freshness.textContent !== label.text) freshness.textContent = label.text;
    freshness.classList.toggle('is-waiting', label.waiting);
  }

  // Kept outside the status markup so an opened panel stays open across polls.
  function renderHealth() {
    const h = board?.health;
    // Shown in the lobby too: connection counts help decide when to start.
    healthPanel.hidden = !h || board!.room.status === 'cancelled';
    if (!h || healthPanel.hidden) return;
    const view = campaignHealthView(h);
    healthPanel.classList.toggle('is-degraded', view.degraded);
    healthPanel.querySelector('summary')!.textContent = `${t('healthTitle')} · ${view.summary}`;
    healthPanel.querySelector('dl')!.innerHTML = view.rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
  }

  function renderList() {
    if (!board) return;
    const { rows, room } = board;
    filter.parentElement!.hidden = room.status === 'cancelled';
    if (room.status === 'cancelled') { list.innerHTML = ''; return; }
    const query = filter.value.trim().toLocaleLowerCase();
    const matches = (values: string[]) => values.some(label => label.toLocaleLowerCase().includes(query));
    if (room.status === 'lobby' && board.enrollments) {
      const entries = board.enrollments.filter(player => matches([player.name, player.team ?? '']));
      list.innerHTML = entries.length
        ? `<div class="chips">${entries.map(player => `<span class="chip">${esc(player.name)}${player.team ? ` · ${esc(player.team)}` : ''}</span>`).join('')}</div>`
        : `<p class="muted">${t(query ? 'noMatches' : 'noPlayers')}</p>`;
      return;
    }
    const filtered = rows.filter(row => matches([row.name, ...(row.members ?? []),
      ...(row.teamNo === undefined ? [] : [`T${row.teamNo}`, display.teamName(row.teamNo)])]));
    list.innerHTML = query && !filtered.length ? `<p class="muted">${t('noMatches')}</p>`
      : display.boardTable(filtered, undefined, true, room);
    if (board.final && room.status === 'ended' && filtered.length) {
      list.insertAdjacentHTML('afterbegin', seriesTable(filtered) + '<div data-debrief></div>');
      mountDebrief(list, room, filtered);
    }
  }

  function renderAttendance({ room, enrollments }: HostBoard) {
    if (room.status !== 'lobby') {
      teamDetails.hidden = true;
      return '';
    }
    let teamsMetric = '';
    if (room.teamSize > 1 && enrollments) {
      const counts = new Map<string, number>();
      for (const player of enrollments) {
        if (player.team) counts.set(player.team, (counts.get(player.team) ?? 0) + 1);
      }
      const empty: string[] = [];
      const partial: string[] = [];
      for (let no = 1; no <= room.teamCount; no++) {
        const count = counts.get(`T${no}`) ?? 0;
        if (count >= room.teamSize) continue;
        const entry = `<li class="chip">T${no} · ${count} / ${room.teamSize}</li>`;
        (count ? partial : empty).push(entry);
      }
      teamsMetric = `<div><strong>${room.teamCount - empty.length} / ${room.teamCount}</strong><span>${t('teamsWithPlayers')}</span></div>`;
      teamDetails.hidden = empty.length + partial.length === 0;
      const group = (label: string, entries: string[]) => entries.length
        ? `<section><h3>${label} (${entries.length})</h3><ul class="chips">${entries.join('')}</ul></section>` : '';
      teamGroups.innerHTML = group(t('teamsEmpty'), empty) + group(t('teamsPartFilled'), partial);
    } else {
      teamDetails.hidden = true;
    }
    return `<div class="lobby-attendance"><div><strong>${room.playerCount}</strong><span>${t('studentsJoined')}</span></div>${teamsMetric}</div>`;
  }

  /** `list` false keeps the mounted standings and review; only the status, health and actions refresh. */
  function render(list = true) {
    if (!board) return;
    const r = board.room;
    const state = r.status === 'lobby' ? t('statusLobby') : r.status === 'running' ? t(r.pausedAt === undefined ? 'statusRunning' : 'statusPaused')
      : r.status === 'cancelled' ? t('compCancelled') : t('statusEnded');
    const invite = grid.querySelector('.join-box');
    if (r.status === 'cancelled') {
      invite?.remove();
      forgetHost(seat);
    } else if (!invite) {
      grid.insertAdjacentHTML('afterbegin', `<div class="join-box">
        <div class="muted">${t('joinAt')}</div><div class="join-url">${esc(joinUrl.host + joinUrl.pathname + joinUrl.search)}</div>
        <div class="muted">${t('campaignCode')}</div><div class="room-code">${esc(seat.code)}</div><div class="qr">${qrSvg(joinUrl.href)}</div>
      </div>`);
    }
    const attendance = renderAttendance(board);
    status.innerHTML = `<p>${state}${r.status === 'lobby' ? '' : ` · ${t('players')} ${r.playerCount}`}</p>${attendance}${campaignStatusExtras(board, esc)}
      <div class="host-timer" data-clock>${display.timeLeft(r, clockOffset)}</div><p class="brief">${esc(display.competitionBrief(r))}</p>
      ${r.mission ? `<p class="muted small">${t(r.mission.manufacturedOnly ? 'localCounting' : 'deliveryCounting')} ${t('deliveryRanking')}</p>` : ''}
      ${r.teamSize > 1 ? `<p>${t('teamsInfo').replace('{c}', String(r.teamCount)).replace('{n}', String(r.teamSize))}</p>` : ''}
      ${r.capacity === undefined ? '' : `<p>${t('campaignPlayerLimit').replace('{n}', String(r.capacity))}</p>`}
      ${r.status === 'lobby' ? `<p class="muted small">${t('checkBeforeStart')}</p>` : ''}
      ${r.status === 'cancelled' ? `<p>${t('compCancelledHost')}</p>` : ''}
      ${r.cancellationPending ? `<p class="warn">${t('cancelPending')}</p>` : ''}
      ${r.teamSize > 1 && r.status === 'lobby' ? `<p class="muted small">${t('campaignTeams').replace('{n}', String(r.teamCount))}</p>` : ''}
      ${r.status === 'ended' && board.final === false ? `<p class="muted small">${t('finalisingBoard')}</p>` : ''}
      ${board.stale && !board.final ? `<p class="warn small" data-stale>${t('standingsStale')}</p>` : ''}
      ${!board.health?.delivery && pendingFinal(board) ? `<p class="warn small" role="status" data-final-pending>${t('finalDelivering').replace('{n}', String(pendingFinal(board)))}</p>` : ''}`;
    renderHealth();
    const command = r.status === 'lobby' ? 'start' : r.status === 'running' ? 'end' : '';
    const playback = r.status === 'running' ? `<button data-command="${r.pausedAt === undefined ? 'pause' : 'resume'}"
      ${busy ? 'disabled' : ''}>${t(r.pausedAt === undefined ? 'pause' : 'resumeComp')}</button>` : '';
    const buttons = command ? `<button data-command="${command}" class="${command === 'start' ? 'primary big' : 'danger'}"
      ${busy || (command === 'start' && !r.playerCount) ? 'disabled' : ''}>${t(command === 'start' ? 'startComp' : 'endComp')}</button>` : '';
    // An unscored round can still be cancelled.
    const cancel = command || (r.status === 'ended' && (!r.competitionFormat || r.resultsHeld) && board.rows?.some(row => row.unplayed)) ? `<button data-command="cancel" ${busy ? 'disabled' : ''}>${t('cancelComp')}</button>` : '';
    const replacement = r.status === 'cancelled'
      ? `<button data-command="replace" class="primary" ${r.cancellationPending ? 'disabled' : ''}>${t('createReplacement')}</button>` : '';
    const links = r.status === 'lobby' || r.status === 'cancelled' || (r.status === 'ended' && board.final === false) ? '' : `<a class="button" href="${base}/results.csv?${auth}" download="results-${esc(seat.code)}.csv">${t('downloadCsv')}</a>`;
    const next = board.final && !r.resultsHeld && anotherRound(r)
      ? `<button data-command="next" class="primary big" ${busy ? 'disabled' : ''}>${nextRoundLabel(r)}</button>` : '';
    const markup = playback + buttons + next + hostControls(r, true, busy, !!board.rows?.some(row => row.unplayed)) + cancel + links + replacement;
    if (actionMarkup !== markup) {
      actionMarkup = markup;
      actions.innerHTML = markup;
    }
    const heading = root.querySelector<HTMLElement>('[data-list-heading]')!;
    heading.parentElement!.hidden = r.status === 'cancelled';
    heading.textContent = t(r.status === 'lobby' ? 'players' : 'campaignBoard');
    renderFreshness();
    if (list) renderList();
  }

  async function refresh() {
    if (!root.isConnected) return;
    const version = ++request;
    clearTimeout(pollTimer);
    try {
      const next = await api<HostBoard>(`${base}/board?${auth}`);
      if (!root.isConnected || version !== request) return;
      // Leave a completed round's interactive review in place while checking
      // whether another instructor tab has started the next round.
      if (board?.final && next.final && board.room.round === next.room.round && board.room.attempt === next.room.attempt && board.room.resultsHeld === next.room.resultsHeld && board.room.status === next.room.status) {
        if (feedback.textContent === t('boardRetry')) feedback.textContent = '';
        // Final delivery progress and connection counts keep changing after publication.
        if (next.health && JSON.stringify(next.health) !== JSON.stringify(board.health)) {
          board.health = next.health;
          render(false);
        }
        return;
      }
      if (board && (board.room.round !== next.room.round || board.room.attempt !== next.room.attempt)) {
        endUntil = 0;
        feedback.textContent = '';
      }
      board = next;
      if (next.serverTime !== undefined) clockOffset = next.serverTime - Date.now();
      if (feedback.textContent === t('boardRetry') || feedback.textContent === t('boardLoading')) feedback.textContent = '';
      render();
    } catch {
      if (root.isConnected && version === request) feedback.textContent = t('boardRetry');
    } finally {
      if (root.isConnected && version === request && (!board?.final || board.room.resultsHeld || anotherRound(board.room) || deliveryIncomplete(board) || pendingFinal(board)))
        pollTimer = window.setTimeout(() => void refresh(), 5000);
    }
  }

  filter.addEventListener('input', renderList);
  actions.addEventListener('click', async event => {
    const command = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-command]')?.dataset.command;
    if (busy || !command || !board) return;
    if (command === 'history') return showHistory(seat, true);
    if (command === 'release' && !approveResults()) return;
    const reason = command === 'restart' ? restartReason() : undefined;
    if (command === 'restart' && reason === undefined) return;
    if (command === 'cancel') return display.cancel(board.room, room => {
      if (!root.isConnected) return;
      ++request;
      clearTimeout(pollTimer);
      board = { room, rows: [], total: 0, final: !room.cancellationPending };
      render();
      if (room.cancellationPending) void refresh();
    });
    if (command === 'replace') {
      if (!board.room.cancellationPending) display.replace(board.room);
      return;
    }
    if (command === 'end' && Date.now() > endUntil) {
      endUntil = Date.now() + 3000;
      feedback.textContent = t(Date.now() + clockOffset < board.room.startedAt ? 'confirmEndUnplayed' : 'confirmEnd');
      return;
    }
    busy = true;
    endUntil = 0;
    feedback.textContent = '';
    render();
    try {
      const params = new URLSearchParams(auth);
      const { round } = roundTag(board.room);
      if (round) params.set('round', String(round));
      if (board.room.attempt) params.set('attempt', String(board.room.attempt));
      await api(`${base}/${command}?${params}`, reason === undefined ? {} : { reason });
    } catch (e) {
      if (root.isConnected) feedback.textContent = e instanceof Error && e.message !== 'network' ? errorText(e.message) : t('serverUnavailable');
    } finally {
      busy = false;
      await refresh();
      if (root.isConnected) render();
    }
  });
  const clockTimer = window.setInterval(() => {
    if (!root.isConnected || (board?.room.status === 'cancelled')) { clearInterval(clockTimer); return; }
    const clock = status.querySelector<HTMLElement>('[data-clock]');
    if (clock && board) clock.textContent = display.timeLeft(board.room, clockOffset);
    renderFreshness();
    if (endUntil && Date.now() > endUntil && [t('confirmEnd'), t('confirmEndUnplayed')].includes(feedback.textContent ?? '')) {
      feedback.textContent = '';
      endUntil = 0;
    }
  }, 500);
  feedback.textContent = t('boardLoading');
  void refresh();
}
