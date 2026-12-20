import type { BoardRow, RoomInfo } from '../shared/protocol';
import { mountDebrief } from './competition-debrief';
import { errorText, t } from './i18n';
import { api, forgetHost, qrSvg, type HostSeat } from './net';

interface HostBoard {
  room: RoomInfo;
  rows: BoardRow[];
  total: number;
  enrollments?: { id: string; name: string; team: string | null }[];
  final?: boolean;
  serverTime?: number;
  asOf?: number;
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
      <p class="warn" role="status" data-feedback></p></div></div>
    <h2 class="board-heading"><span data-list-heading>${t('campaignBoard')}</span><span class="board-freshness" hidden></span></h2>
    <details class="lobby-team-details" hidden><summary>${t('teamsWithPlaces')}</summary><div class="lobby-team-groups"></div></details>
    <label>${t('filterStandings')} <input type="search" data-filter></label><div data-list></div>`;
  const grid = root.querySelector<HTMLElement>('.host-grid')!;
  const status = root.querySelector<HTMLElement>('[data-status]')!;
  const freshness = root.querySelector<HTMLElement>('.board-freshness')!;
  const actions = root.querySelector<HTMLElement>('[data-actions]')!;
  const feedback = root.querySelector<HTMLElement>('[data-feedback]')!;
  const list = root.querySelector<HTMLElement>('[data-list]')!;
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
      list.insertAdjacentHTML('afterbegin', '<div data-debrief></div>');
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

  function render() {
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
    status.innerHTML = `<p>${state}${r.status === 'lobby' ? '' : ` · ${t('players')} ${r.playerCount}`}</p>${attendance}
      <div class="host-timer" data-clock>${display.timeLeft(r, clockOffset)}</div><p class="brief">${esc(display.competitionBrief(r))}</p>
      ${r.mission ? `<p class="muted small">${t(r.mission.manufacturedOnly ? 'localCounting' : 'deliveryCounting')} ${t('deliveryRanking')}</p>` : ''}
      ${r.teamSize > 1 ? `<p>${t('teamsInfo').replace('{c}', String(r.teamCount)).replace('{n}', String(r.teamSize))}</p>` : ''}
      ${r.capacity === undefined ? '' : `<p>${t('campaignPlayerLimit').replace('{n}', String(r.capacity))}</p>`}
      ${r.status === 'lobby' ? `<p class="muted small">${t('checkBeforeStart')}</p>` : ''}
      ${r.status === 'cancelled' ? `<p>${t('compCancelledHost')}</p>` : ''}
      ${r.cancellationPending ? `<p class="warn">${t('cancelPending')}</p>` : ''}
      ${r.teamSize > 1 && r.status === 'lobby' ? `<p class="muted small">${t('campaignTeams').replace('{n}', String(r.teamCount))}</p>` : ''}
      ${r.status === 'ended' && board.final === false ? `<p class="muted small">${t('finalisingBoard')}</p>` : ''}`;
    const command = r.status === 'lobby' ? 'start' : r.status === 'running' ? 'end' : '';
    const playback = r.status === 'running' ? `<button data-command="${r.pausedAt === undefined ? 'pause' : 'resume'}"
      ${busy ? 'disabled' : ''}>${t(r.pausedAt === undefined ? 'pause' : 'resumeComp')}</button>` : '';
    const buttons = command ? `<button data-command="${command}" class="${command === 'start' ? 'primary big' : 'danger'}"
      ${busy || (command === 'start' && !r.playerCount) ? 'disabled' : ''}>${t(command === 'start' ? 'startComp' : 'endComp')}</button>` : '';
    const cancel = command ? `<button data-command="cancel" ${busy ? 'disabled' : ''}>${t('cancelComp')}</button>` : '';
    const replacement = r.status === 'cancelled'
      ? `<button data-command="replace" class="primary" ${r.cancellationPending ? 'disabled' : ''}>${t('createReplacement')}</button>` : '';
    const links = r.status === 'lobby' || r.status === 'cancelled' || (r.status === 'ended' && board.final === false) ? '' : `<a class="button" href="${base}/results.csv?${auth}" download="results-${esc(seat.code)}.csv">${t('downloadCsv')}</a>`;
    const markup = playback + buttons + cancel + links + replacement;
    if (actionMarkup !== markup) {
      actionMarkup = markup;
      actions.innerHTML = markup;
    }
    const heading = root.querySelector<HTMLElement>('[data-list-heading]')!;
    heading.parentElement!.hidden = r.status === 'cancelled';
    heading.textContent = t(r.status === 'lobby' ? 'players' : 'campaignBoard');
    renderFreshness();
    renderList();
  }

  async function refresh() {
    if (!root.isConnected) return;
    const version = ++request;
    clearTimeout(pollTimer);
    try {
      const next = await api<HostBoard>(`${base}/board?${auth}`);
      if (!root.isConnected || version !== request) return;
      board = next;
      if (next.serverTime !== undefined) clockOffset = next.serverTime - Date.now();
      if (feedback.textContent === t('boardRetry') || feedback.textContent === t('boardLoading')) feedback.textContent = '';
      render();
    } catch {
      if (root.isConnected && version === request) feedback.textContent = t('boardRetry');
    } finally {
      if (root.isConnected && version === request && !board?.final) pollTimer = window.setTimeout(() => void refresh(), 5000);
    }
  }

  filter.addEventListener('input', renderList);
  actions.addEventListener('click', async event => {
    const command = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-command]')?.dataset.command;
    if (busy || !command || !board) return;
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
      feedback.textContent = t('confirmEnd');
      return;
    }
    busy = true;
    endUntil = 0;
    feedback.textContent = '';
    render();
    try {
      await api(`${base}/${command}?${auth}`, {});
    } catch (e) {
      if (root.isConnected) feedback.textContent = e instanceof Error && e.message !== 'network' ? errorText(e.message) : t('serverUnavailable');
    } finally {
      busy = false;
      await refresh();
      if (root.isConnected) render();
    }
  });
  const clockTimer = window.setInterval(() => {
    if (!root.isConnected || board?.final) { clearInterval(clockTimer); return; }
    const clock = status.querySelector<HTMLElement>('[data-clock]');
    if (clock && board) clock.textContent = display.timeLeft(board.room, clockOffset);
    renderFreshness();
    if (endUntil && Date.now() > endUntil && feedback.textContent === t('confirmEnd')) {
      feedback.textContent = '';
      endUntil = 0;
    }
  }, 500);
  feedback.textContent = t('boardLoading');
  void refresh();
}
