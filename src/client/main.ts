import {
  DEFAULT_DATA, DX, DY, LEVELS, MAX_BUFFER, STARTER_MAP, FREE_MAPS, applyAction, applyPreparationAction, canBuild, createGame, createLevelGame, deserialize,
  ROUTE_MODES, zonePrice, portMask, portSlots, dimsOf, entityCells, entityFront, footprint, hasOutputSides, hasPowerSwitch, outputDirs, outputPorts, sideCell, getEntity, goalStatus, inputCap, isUnlocked, kpis, machineSpeed,
  MAX_SELL_AREA, CELL_PRICE, ESCALATION, EXPANSION_PRESETS, FIT_OUT_CELLS, MAX_AREAS, withExpansion, zoneFloor, releaseCapacity, extractorCapacity, UNDO_SELL_TICKS, newProgress, rebuildOccupancy, refundOf, serialize, step, updateLevel, upgradeCost, labRates, milestoneProgress, bomTotals, cycleSeconds, machineFor, recipeFor, floorOpen, purchasable, supplierPrice, startAtTier, maxStartTier,
  CREDIT_LIMIT_CHOICES, DEFAULT_CREDIT_LIMIT, creditLeft, creditLimitOf,
  tierAllowed, milestoneTier, researchTier, DEFECT_RATE_CHOICES, DEFAULT_DEFECT_RATE, SIX_SIGMA_RATE, SIX_SIGMA_RP, defectRateOf, productionRates, marketQuote, extractorSource,
  type Action, type Dir, type Entity, type ExpansionLayout, type MapDef, type FloorState, type GameState, type LevelDef, type LevelProgress, type MachineDef,
} from '../engine';
import { bindActionTargets, floorAt, machineCost, newPlacementNonce, sameActionTargets, STALE_TARGET, targetNonces } from '../engine';
import { copyBlueprint, pasteBlueprint, type Blueprint } from './blueprint';
import { stationTarget, tr } from './ops-common';
import { readSnapshot } from '../shared/grid-sync';
import { approveResults, automaticNotice, formatBrief, formatFields, hostControls, restartReason, setupFormat, showHistory, waitingApproval } from './competition-format';
import { anotherRound, nextRoundLabel, roundBrief, roundTag, seriesRules, seriesTable } from './competition-series';
import { mountDebrief } from './competition-debrief';
import { batchControls, scoreDigits, targetGap } from './competition-controls';
import { marketPolicyHtml } from './market-controls';
import { powerHelp } from './staff-controls';
import { drawHeat, heatControls, isStation, nextStation, type HeatMode } from './heatmap';
import { applyExercise, exercisePicker, updateExerciseReview } from './competition-presets';
import { DEFAULT_COMPETITION, advancedChoice, readScenario, scenarioBrief, scenarioFields } from './scenario';
import { lessonFeedback } from './lesson-feedback';
import { noMissionWinner, winningPlan } from './winning-plan';
import { controlsTitle, opsTitle, openOps } from './operations';
import { beltTile, beltItemPosition, cornerSide, DIAGONAL_IN, DIAGONAL_OUT, BELT_RAIL_HALF_WIDTH, BELT_PAPER_HALF_WIDTH, type BeltBends, type BeltTile, type MachineBeltCurve } from './belt-art';
import { openCampaignDashboard, standingsFreshness } from './campaign-dashboard';
import { roundFlow } from '../shared/round-flow';
import { conditionHeading, factorySnapshot, finalComparison, hostSummary } from './class-report';
import { FreePlayClock, decodeFreeSave } from './free-play-clock';
import { FREE_SLOTS, FreeSaveSlots, type FreeSlot } from './free-save-slots';
import { getIconPack, iconPacks, itemIcon, itemIconHtml, machineIcon, machineIconHtml, machineIconBox, setIconPack } from './icons';
import {
  allowsChallenge, requiresChallenge, assistanceFor, missionDelivered, MIN_GOOD_SALES, SCORING_MODES, CAMP_CODE_LENGTH, CODE_LENGTH, MAX_CAMPAIGN_PLAYERS, MAX_CAMPAIGN_TEAMS, MAX_PREPARATION_MIN, MAX_DURATION_MIN, MAX_PLAYERS, MAX_TEAMS, MAX_TEAM_SIZE, MIN_DURATION_MIN, TICK_MS, deliveryItems, isCampaignCode, normaliseCompetitionCode, normaliseTeamCode,
  type BoardRow, type CreateRoomResponse, type DeliveryMission, type JoinResponse, type RoomInfo, type ServerMsg, type TeamInfo,
} from '../shared/protocol';
import {
  Net, api, ApiError, HOST_KEY, forgetHost, loadHost, loadSeat, qrSvg, saveHost, saveSeat, wsUrl,
  type HostSeat, type NetStatus, type PlayerSeat,
} from './net';
import {
  SyncBaseline, newLedger, recordAck, recordDisconnect, syncNotices, syncPhase, syncStatusText, type EditLedger, type SentEdit,
} from './sync-client';
import { readinessChecks, readinessHtml } from './readiness';
import { presenceText } from './campaign-health';
import {
  categoryName, errorText, floorName, tierName, tierAbout, getLang, itemName, milestoneDesc, milestoneName, loc, machineName, recipeName, researchDesc, researchName, setLang, statusName, t,
} from './i18n';

const data = DEFAULT_DATA;
const highestTier = maxStartTier(STARTER_MAP, data);
const slots = new FreeSaveSlots();
const slotName = (slot: FreeSlot) => t('slotName').replace('{n}', String(slot));
const STARS_KEY = 'factory-ops-stars-v1';

// ---------- state ----------

type Mode =
  | { kind: 'free' }
  | { kind: 'level'; level: LevelDef; progress: LevelProgress; hints: number; reported: boolean }
  | {
    kind: 'compete';
    seat: PlayerSeat;
    net: Net;
    room: RoomInfo | null;
    board: BoardMsg | null;
    seq: number;
    /** Local tick at which each unacknowledged action was applied, and whether it was a preparation edit. */
    sent: Map<number, SentEdit>;
    /** Server-reported outcomes of this round's edits, for the deadline and reconnect notices. */
    ledger: EditLedger;
    /** Unacknowledged placements by sequence number, with their nonces. */
    placing?: Map<number, string>;
    /** Commands applied locally but held until the placements they depend on are confirmed. In order. */
    held?: { action: Action; tick: number; preparing: boolean }[];
    /** A snapshot has been applied on the current connection. */
    factoryReady: boolean;
    lastSync: number;
    syncTimer?: number;
    shownEnd: boolean;
    boardPoll: number;
    boardFetching: boolean;
    /** Timestamp of the last ranking, or zero after an unversioned HTTP recovery. */
    boardAsOf?: number;
    /** Local receipt time for a legacy HTTP board without a score timestamp. */
    boardReceivedAt?: number;
    boardError: boolean;
    /** Deliveries observed in an authoritative snapshot of this factory. */
    snapshotDelivered?: number;
    /** Last authoritative factory for incremental updates on this connection. */
    baseline: SyncBaseline;
    /** A sync request has been sent and its snapshot has not arrived. */
    awaitingSync: boolean;
    /** When a full snapshot was last requested after a baseline mismatch. */
    fullSyncAt?: number;
  };

type BoardMsg = Pick<Extract<ServerMsg, { t: 'board' }>, 'rows' | 'you' | 'total' | 'final' | 'round' | 'attempt' | 'provisional'> & { asOf?: number; stale?: boolean };
type Competition = Extract<Mode, { kind: 'compete' }>;

/** Server clock minus local clock, in milliseconds. */
let serverOffset = 0;

let mode: Mode = { kind: 'free' };
function assistance() {
  return mode.kind === 'compete' ? assistanceFor(mode.room) : 'guided';
}

const freeClock = new FreePlayClock();
let pageAway = false;
// The menu has no active factory. Only Continue should open a stored game.
let game: GameState = createGame(STARTER_MAP, 1);
let speed = 1;
let resumeSpeed = 1;
let heatMode: HeatMode = 'off';
let tool: string | null = null;
let toolDir: Dir = 0;
/** On a touch screen, the cell where the machine in hand would be placed (tap again to build). */
let touchAim: { x: number; y: number } | null = null;
/** Top-left cell of the selected entity. */
let selected: { x: number; y: number } | null = null;
let hover: { x: number; y: number } | null = null;
let dragging = false;
let lastDrag: { x: number; y: number } | null = null;
/** Cell where the current conveyor drag began. */
let dragStart: { x: number; y: number } | null = null;
/** Conveyors placed during the current drag; only these (and dead-end belts) are turned to follow the drag. */
const dragPlaced = new Set<string>();
let overlayOpen = true;
/** True once a game has been shown, so the menu can return to it. */
let gameShown = false;
/** Which overlay is open: the main menu, the new-game question, or something else. */
let overlayKind: 'menu' | 'confirmNew' | 'other' = 'other';
const DIFFICULTY_STARS = (n: number) => '★'.repeat(n) + '☆'.repeat(3 - n);
/** The sell tool: click or drag across tiles to sell what is there. */
let sellMode = false;
/** Free play only. The two area tools share drag handling, never their actions. */
let blueprint: 'select' | Blueprint | null = null;
let pasteAt: { x: number; y: number } | null = null;
/** Cells of the sell drag in progress (start and current corner). */
let sellDrag: { x0: number; y0: number; x1: number; y1: number } | null = null;
/** An area chosen with the sell tool, waiting for Sell or Cancel. */
let sellPending: Rect | null = null;
/** The inspector's Sell button asks again for expensive machines; this is the machine and when the question lapses. */
let sellConfirm: { x: number; y: number; until: number } | null = null;
/** Machines worth at least this much ask for a second click before they are sold from the inspector. */
const CONFIRM_SELL_AT = 100;
type Rect = { x: number; y: number; w: number; h: number };

function save(): boolean {
  if (mode.kind !== 'free' || !gameShown) return true;
  let ok = false;
  try {
    ok = slots.write(serialize(game));
  } catch {
    // Leave export visible if serialisation also fails.
  }
  $('#save-warning').hidden = ok;
  return ok;
}

function loadStars(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(STARS_KEY) ?? '{}') as Record<string, number>;
  } catch {
    return {};
  }
}

function recordStars(id: string, stars: number) {
  const all = loadStars();
  if ((all[id] ?? 0) >= stars) return;
  all[id] = stars;
  try {
    localStorage.setItem(STARS_KEY, JSON.stringify(all));
  } catch {
    /* storage unavailable */
  }
}

/** A level is open once the previous one has at least one star. `?all` opens every level for the instructor. */
function levelOpen(i: number, stars: Record<string, number>): boolean {
  return i === 0 || LEVELS[i].id === 'zero-returns' || new URLSearchParams(location.search).has('all') || (stars[LEVELS[i - 1].id] ?? 0) > 0;
}

// ---------- DOM ----------

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const canvas = $<HTMLCanvasElement>('#board');
const ctx = canvas.getContext('2d')!;
const paletteEl = $('#palette');
const kpiEl = $('#kpis');
const inspectorEl = $('#inspector');
const researchDlg = $('#research-dialog');
const researchEl = researchDlg.querySelector<HTMLElement>('.research-win')!;
const researchBtn = $<HTMLButtonElement>('#btn-research');
/** Whether the research window is open. The game keeps running while it is. */
let researchOpen = false;
const prodDlg = $('#prod-dialog');
const prodEl = prodDlg.querySelector<HTMLElement>('.prod-win')!;
const prodBtn = $<HTMLButtonElement>('#btn-prod');
/** Whether the production tree window is open. The game keeps running while it is. */
let prodOpen = false;
const levelEl = $('#level-panel');
const toastEl = $('#toast');
const overlayEl = $('#overlay');
const blueprintButton = $<HTMLButtonElement>('#btn-blueprint');
const sellToolEl = $<HTMLButtonElement>('#btn-sell');
const sellBarEl = $('#sell-bar');
const selectionPanel = $('#selection-panel');
const quickEl = $('#machine-quick');
const narrowBoard = window.matchMedia('(max-width: 900px), (pointer: coarse) and (max-height: 500px)');
let quickMachineId: number | null = null;
let quickSelling = false;
const placeBarEl = $('#place-bar');
const viewCtlEl = $('#view-ctl');
let editingOutput = false;
// Each inspector section refreshes independently so live production keeps the controls in place.
const inspectorMarkup = new WeakMap<HTMLElement, string>();

function updateInspectorSection(id: string, html: string) {
  const el = document.getElementById(id)!;
  if (inspectorMarkup.get(el) === html) return;
  el.innerHTML = html;
  inspectorMarkup.set(el, html);
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

let toastTimer = 0;
function toast(msg: string, ms = 2000) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.remove('show'), ms);
}

/** A defect rate as the player sees it: "Off" or a percentage. */
const pct = (r: number) => (r > 0 ? `${Math.round(r * 10000) / 100}%` : t('defectOff'));

function act(a: Action): boolean {
  if (mode.kind === 'compete' && mode.room?.status !== 'running') {
    toast(t(mode.room?.status === 'ended' ? 'compEnded' : 'compWaiting'));
    return false;
  }
  if (mode.kind === 'compete' && mode.room?.pausedAt !== undefined) {
    toast(t('statusPaused'));
    return false;
  }
  if (mode.kind === 'compete' && (!mode.factoryReady || !mode.net.isOpen)) {
    toast(t('waitingForFactory'));
    return false;
  }
  const tick = game.tick;
  const preparing = isPreparing();
  if (mode.kind === 'compete' && mode.room?.automatedProduction && !preparing) {
    toast(automaticNotice());
    return false;
  }
  if (!preparing && wasPreparing && (a.type === 'sell' || a.type === 'remove')) {
    toast(t('prepEnded'));
    return false;
  }
  // Capture the original machine(s) before a predicted removal changes the board.
  // A new placement carries a nonce so later commands can name this exact station.
  if (mode.kind === 'compete') a = bindActionTargets(game, a.type === 'place' ? { ...a, nonce: newPlacementNonce() } : a);
  const r = preparing ? applyPreparationAction(game, data, a) : applyAction(game, data, a);
  if (!r.ok) {
    const remaining = r.error === 'Capital budget exceeded.' ? ' ' + t('capitalRemaining') + ' ' + money(capitalLeft()) : '';
    toast(errorText(r.error) + remaining);
  } else if (mode.kind === 'compete') {
    // The server checks every action; the browser shows the result straight away.
    // A command on a station whose placement is unconfirmed waits for that placement.
    const placing = new Set(mode.placing?.values());
    if (mode.held?.length || targetNonces(a).some(n => placing.has(n))) (mode.held ??= []).push({ action: a, tick, preparing });
    else transmitAction(mode, a, tick, preparing);
  }
  renderPanels(true);
  return r.ok;
}

function transmitAction(c: Competition, action: Action, tick: number, preparing: boolean) {
  const seq = ++c.seq;
  c.sent.set(seq, { tick, preparing });
  c.net.latency.begin(seq, performance.now());
  if (action.type === 'place' && typeof action.nonce === 'string') (c.placing ??= new Map()).set(seq, action.nonce);
  if (!c.net.send({ t: 'act', seq, tick, action, ...roundTag(c.room), ...(preparing && { preparing }) })) {
    c.sent.delete(seq);
    // Never sent, so certainly not applied. The queued commands behind it are discarded too.
    recordDisconnect(c.ledger, 0, 1);
    dropHeld(c);
    requestSync();
  }
}

/** Send held commands in order once nothing they depend on is still unconfirmed. */
function releaseHeld(c: Competition) {
  while (c.held?.length) {
    const placing = new Set(c.placing?.values());
    const next = c.held[0];
    if (targetNonces(next.action).some(n => placing.has(n))) return;
    c.held.shift();
    transmitAction(c, next.action, next.tick, next.preparing);
  }
}

/** Commands on a rejected placement must never reach another client's station.
 * Without a nonce (a dropped connection) every held command is discarded. */
function dropHeld(c: Competition, nonce?: string) {
  if (nonce === undefined) c.placing?.clear();
  if (!c.held) return;
  const before = c.held.length;
  c.held = nonce === undefined ? [] : c.held.filter(h => !targetNonces(h.action).includes(nonce));
  recordDisconnect(c.ledger, 0, before - c.held.length);
}

const money = (n: number) => `${Math.round(n) < 0 ? '-' : ''}$${Math.abs(Math.round(n)).toLocaleString('en-US')}`;
const clock = (sec: number) => {
  const s = Math.max(0, Math.ceil(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const starsHtml = (n: number, of = 3) => `<span class="stars" aria-label="${n} / ${of}">${'★'.repeat(n)}<span class="off">${'★'.repeat(of - n)}</span></span>`;

// Build panel: machines are grouped into category tabs and filtered by factory floor.
// In practice levels only the level's allowed machines are listed; elsewhere locked
// machines stay in their tab, greyed, with the research that unlocks them.
let buildTab: string | null = null;
/** The floor on screen. The Build panel lists the machines that can be built on it. */
let viewFloor = 1;

/** The floor on screen as laid out in the grid. */
function viewBand(): FloorState {
  return game.floors.find((f) => f.id === viewFloor) ?? game.floors[0];
}

function listedMachines() {
  return Object.values(data.machines).filter((d) => (d.floor === undefined || d.floor === viewFloor)
    && (d.kind !== 'elevator' || buildFloors().some((f) => f.id === viewFloor + (d.lift ?? 1)))
    && (d.kind !== 'purchaser' || purchasable(data, viewFloor).length > 0)
    && (!game.rules.allowed || game.rules.allowed.includes(d.id)));
}

/** Show another floor. */
function setViewFloor(id: number) {
  if (!buildFloors().some((f) => f.id === id) || id === viewFloor) return;
  viewFloor = id;
  pasteAt = null;
  sellDrag = null;
  selected = null;
  selectedZone = null;
  editingOutput = false;
  hover = null;
  if (tool && !listedMachines().some((d) => d.id === tool)) tool = null;
  resize();
  renderPalette();
}

function buildTabs() {
  const listed = listedMachines();
  return data.categories.filter((c) => listed.some((d) => d.category === c.id));
}

function currentTab(): string | null {
  const tabs = buildTabs();
  if (!tabs.some((c) => c.id === buildTab)) buildTab = tabs[0]?.id ?? null;
  return buildTab;
}

/** Machines in the current tab, in data order. Number keys 1–9 pick from this list. */
function tabMachines() {
  const tab = currentTab();
  return listedMachines().filter((d) => d.category === tab);
}

function buildFloors() {
  return game.floors.filter((f) => tierAllowed(game, f.id));
}

function switchTab(step: number) {
  const tabs = buildTabs();
  if (tabs.length < 2) return;
  const i = tabs.findIndex((c) => c.id === currentTab());
  buildTab = tabs[(i + step + tabs.length) % tabs.length].id;
  renderPalette();
}

/** "$120 / $300" or "12 / 30" toward a milestone. */
function milestoneValue(id: string): string {
  const p = milestoneProgress(game, data, id);
  return data.milestones[id].metric === 'revenue' ? `${money(p.value)} / ${money(p.target)}` : `${Math.floor(p.value)} / ${p.target}`;
}

/** Why a machine cannot be built yet: the research it needs, or else the milestone. */
function lockInfo(def: MachineDef): { short: string; long: string } {
  if (def.research && !isUnlocked(game, def.research)) {
    return { short: researchName(def.research), long: t('lockedNeeds').replace('{r}', researchName(def.research)) };
  }
  if (def.milestone && !game.milestones.includes(def.milestone)) {
    return {
      short: milestoneValue(def.milestone),
      long: t('lockedMilestone').replace('{m}', milestoneName(def.milestone)).replace('{d}', milestoneDesc(def.milestone)).replace('{p}', milestoneValue(def.milestone)),
    };
  }
  return { short: '', long: '' };
}

/** Select a machine to place, or explain what unlocks it. */
function pickTool(type: string, toggle: boolean) {
  const def = data.machines[type];
  if (!canBuild(game, def)) {
    toast(lockInfo(def).long);
    return;
  }
  tool = toggle && tool === type ? null : type;
  touchAim = null;
  // On a phone the Build list sits under the board: bring the board back into view to place.
  if (tool && narrowBoard.matches) canvas.scrollIntoView({ block: 'start', behavior: 'smooth' });
  if (tool && isSquareMachine(tool)) toolDir = 0;
  selected = null;
  setSellMode(false);
  renderPanels(true);
}

function sizeLabel(type: string): string {
  const { w, h } = dimsOf(data, type, 0);
  return `${w}×${h}`;
}

function swatchHtml(type: string, px = 30): string {
  const def = data.machines[type];
  const inner = def.kind === 'conveyor'
    ? `<svg viewBox="0 0 24 24" width="${px - 8}" height="${px - 8}"><rect x="2" y="5" width="20" height="14" rx="2" fill="#3a3f47"/><path d="M6 12 H16 M12 8 L17 12 L12 16" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`
    : machineIconHtml(type, px - 2);
  return `<span class="swatch" style="--c:${def.color};width:${px}px;height:${px}px">${inner}</span>`;
}

// ---------- static text ----------

function applyStaticText() {
  document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => (el.textContent = t(el.dataset.i18n!)));
  $('#btn-lang').textContent = getLang() === 'en' ? '中文' : 'English';
  document.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach((el) => {
    el.title = t(el.dataset.i18nTitle!);
    el.setAttribute('aria-label', el.title);
  });
  document.title = t('title');
  $('#ops-open').textContent = opsTitle();
  $('#advanced-open').textContent = controlsTitle();
  const free = mode.kind === 'free';
  $('#file-group').hidden = !free;
  if (!free) $('#save-warning').hidden = true;
  researchBtn.hidden = mode.kind === 'level';
  prodBtn.hidden = mode.kind === 'level';
  document.querySelectorAll<HTMLElement>('[data-guide-full-game]').forEach((row) => { row.hidden = researchBtn.hidden; });
  if (mode.kind === 'level') {
    setResearchOpen(false);
    setProdOpen(false);
  }
  $('#speed-group').hidden = mode.kind === 'compete';
  $('#speed-group').setAttribute('aria-label', tr('Game speed','遊戲速度'));
  customSpeed.title = tr('Custom speed from 0.25× to 16× in steps of 0.25×','自訂速度，每次可調整 0.25 倍，範圍為 0.25 至 16 倍');
  customSpeed.setAttribute('aria-label', customSpeed.title);
  levelEl.hidden = free;
  $('#mode-label').textContent = mode.kind === 'level'
    ? `${t('practicePath')} · ${mode.level.number}. ${loc(mode.level.title)}`
    : mode.kind === 'compete' ? `${t('competition')} · ${mode.seat.campaignCode ?? mode.seat.code} · ${mode.seat.name}` : `${t('freePlay')} · ${slotName(slots.active)}`;
}

// ---------- palette ----------

const LOCK_SVG = '<svg class="lock-icon" viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><rect x="3" y="7" width="10" height="8" rx="1.5" fill="currentColor"/><path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';

function renderPalette() {
  const floors = buildFloors();
  const floorBar = floors.length > 1
    ? `<div class="floor-bar" role="tablist">${floors.map((f) => {
      const open = floorOpen(game, data, f.id);
      const m = data.floors.find((q) => q.id === f.id)?.milestone;
      const title = open ? floorName(f.id) : `${floorName(f.id)}: ${t('floorLocked')} ${m ? milestoneName(m) : ''}`;
      return `<button role="tab" data-floor="${f.id}" class="${f.id === viewFloor ? 'active' : ''}${open ? '' : ' locked'}" aria-selected="${f.id === viewFloor}" title="${esc(title)}">${open ? '' : LOCK_SVG}${esc(floorName(f.id))}</button>`;
    }).join('')}</div>`
    : '';
  const tab = currentTab();
  const tabs = buildTabs();
  const tabBar = tabs.length > 1
    ? `<div class="build-tabs" role="tablist">${tabs.map((c) => `<button role="tab" data-tab="${c.id}" class="${c.id === tab ? 'active' : ''}" aria-selected="${c.id === tab}">${esc(categoryName(c.id))}</button>`).join('')}</div>`
    : '';
  const tiles = tabMachines().map((d, i) => {
    const locked = !canBuild(game, d);
    const name = esc(machineName(d.id));
    const meta = locked
      ? `<span class="tile-meta">${sizeLabel(d.id)}</span><span class="tile-lock">${LOCK_SVG}${esc(lockInfo(d).short)}</span>`
      : `<span class="tile-meta">${sizeLabel(d.id)} · ${money(machineCost(game, d))}</span>`;
    const title = locked ? lockInfo(d).long : `${machineName(d.id)} ${sizeLabel(d.id)} ${money(machineCost(game, d))}`;
    return `<button class="tile${tool === d.id ? ' active' : ''}${locked ? ' locked' : ''}" data-tool="${d.id}" title="${esc(title)}"${locked ? ' aria-disabled="true"' : ''}>
      ${i < 9 ? `<kbd>${i + 1}</kbd>` : ''}${swatchHtml(d.id, 34)}<span class="tile-name">${name}</span>${meta}</button>`;
  }).join('');
  paletteEl.innerHTML = `${floorBar}${tabBar}<div class="build-grid">${tiles}</div>`;
  fitTileNames();
  blueprintButton.hidden = mode.kind !== 'free';
  blueprintButton.classList.toggle('active', !!blueprint);
  blueprintButton.setAttribute('aria-pressed', String(!!blueprint));
  sellToolEl.classList.toggle('active', sellMode);
  sellToolEl.setAttribute('aria-pressed', String(sellMode));
}

/**
 * Shrink a Build tile's name until its longest word fits on one line ("Purchasing", "Electronics"),
 * so that names never break inside a word. Only a name still too wide at the smallest size may break.
 */
function fitTileNames() {
  for (const el of Array.from(paletteEl.querySelectorAll<HTMLElement>('.tile-name'))) {
    el.style.fontSize = '';
    el.classList.remove('squeezed');
    let size = parseFloat(getComputedStyle(el).fontSize) || 12;
    while (el.scrollWidth > el.clientWidth && size > 9) {
      size -= 0.5;
      el.style.fontSize = `${size}px`;
    }
    if (el.scrollWidth > el.clientWidth) el.classList.add('squeezed');
  }
}

function setSellMode(on: boolean) {
  blueprint = null;
  pasteAt = null;
  sellMode = on;
  editingOutput = false;
  sellDrag = null;
  sellPending = null;
  if (on) {
    tool = null;
    selected = null;
  }
  canvas.classList.toggle('selling', on);
  renderPalette();
  renderPanels(true);
}

/** Ask before selling: mark the machine or area in red and show Sell / Cancel. */
function askSell(r: Rect) {
  if (quickMachineId !== null) inspectMachine(undefined);
  sellPending = r;
  renderPanels(true);
}

sellToolEl.addEventListener('click', () => setSellMode(!sellMode));

function toggleBlueprint() {
  if (mode.kind !== 'free') return;
  const start = !blueprint;
  setSellMode(false);
  if (!start) return;
  tool = null;
  touchAim = null;
  inspectMachine(undefined);
  blueprint = 'select';
  canvas.classList.add('selling');
  if (narrowBoard.matches) canvas.scrollIntoView({ block: 'start', behavior: 'smooth' });
  renderPalette();
  renderPanels(true);
}
blueprintButton.addEventListener('click', toggleBlueprint);

function confirmPaste() {
  if (mode.kind !== 'free' || !blueprint || blueprint === 'select' || !pasteAt) return;
  const result = pasteBlueprint(game, data, blueprint, pasteAt);
  if (!result.ok) return toast(errorText(result.error));
  pasteAt = null;
  toast(tr('Layout built. Choose another location or cancel.', '已建造配置，可選擇其他位置或取消。'));
  renderPanels(true);
}

// Hold the right mouse button on a Build item to read what it does; release to close.
const peekEl = document.createElement('div');
peekEl.className = 'machine-card peek';
peekEl.hidden = true;
peekEl.setAttribute('role', 'tooltip');
document.body.appendChild(peekEl);

function showPeek(type: string, anchor: HTMLElement) {
  const def = data.machines[type];
  peekEl.innerHTML = `<div class="insp-head">${swatchHtml(type, 30)}<div><strong>${esc(machineName(type))}</strong>
      <div class="muted small">${t('size')} ${sizeLabel(type)} · ${money(machineCost(game, def))}${runCostLabel(def)}</div></div></div>
    ${frameHtml(t('whatItDoes'), specBody(type), 'about')}`;
  peekEl.hidden = false;
  const a = anchor.getBoundingClientRect();
  const h = peekEl.offsetHeight;
  const w = peekEl.offsetWidth;
  const x = a.right + 8 + w <= window.innerWidth ? a.right + 8 : Math.max(4, a.left - 8 - w);
  peekEl.style.left = `${Math.round(x)}px`;
  peekEl.style.top = `${Math.round(Math.max(4, Math.min(window.innerHeight - h - 4, a.top)))}px`;
}

function hidePeek() {
  peekEl.hidden = true;
}

paletteEl.addEventListener('contextmenu', (ev) => ev.preventDefault());
paletteEl.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 2) return;
  const b = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-tool]');
  if (!b) return;
  ev.preventDefault();
  showPeek(b.dataset.tool!, b);
});
window.addEventListener('pointerup', (ev) => {
  if (ev.button === 2) hidePeek();
});
window.addEventListener('blur', hidePeek);

paletteEl.addEventListener('mouseover', (ev) => {
  const b = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-tool]');
  const next = b?.dataset.tool ?? null;
  if (next === hoverTool) return;
  hoverTool = next;
  renderPanels(true);
});
paletteEl.addEventListener('mouseleave', () => {
  hoverTool = null;
  renderPanels(true);
});

paletteEl.addEventListener('click', (ev) => {
  const el = ev.target as HTMLElement;
  const tabBtn = el.closest<HTMLButtonElement>('button[data-tab]');
  if (tabBtn) {
    buildTab = tabBtn.dataset.tab!;
    renderPalette();
    return;
  }
  const floorBtn = el.closest<HTMLButtonElement>('button[data-floor]');
  if (floorBtn) {
    setViewFloor(Number(floorBtn.dataset.floor));
    return;
  }
  const b = el.closest<HTMLButtonElement>('button[data-tool]');
  if (b) pickTool(b.dataset.tool!, true);
});

// ---------- side panels ----------

let lastPanelUpdate = 0;
let displayedBottleneckId: number | null = null;
let pointerDownInPanel = false;
$('#side-panel').addEventListener('pointerdown', () => (pointerDownInPanel = true));
window.addEventListener('pointerup', () => setTimeout(() => (pointerDownInPanel = false), 0));

function setHtml(el: HTMLElement, html: string) {
  if (el.innerHTML !== html) el.innerHTML = html;
}

// Announce a milestone the moment it is reached (not when a game is loaded with it).
let milestoneGame: GameState | null = null;
let milestoneSeen = 0;
function noticeMilestones() {
  if (milestoneGame !== game) {
    milestoneGame = game;
    milestoneSeen = game.milestones.length;
    return;
  }
  if (game.milestones.length === milestoneSeen) return;
  for (const id of game.milestones.slice(milestoneSeen)) {
    const unlocks = Object.values(data.machines).filter((d) => d.milestone === id).map((d) => machineName(d.id));
    // The Research window keeps the milestone and what it unlocked; the button is marked until opened.
    researchBtn.classList.add('news');
    toast(`${t('milestoneReached')}: ${milestoneName(id)}${unlocks.length ? ` · ${t('unlocked')}: ${unlocks.join(', ')}` : ''}`);
  }
  milestoneSeen = game.milestones.length;
  renderPalette();
}

// Tell the player when customers return defective units: on the first return of a game,
// then at most once every 45 seconds, with what the returns cost and how to prevent them.
let returnsSeen = -1;
let returnsCostSeen = 0;
let returnToastAt = 0;
function noticeReturns() {
  const s = game.stats;
  if (returnsSeen < 0 || s.defectsShipped < returnsSeen) {
    returnsSeen = s.defectsShipped;
    returnsCostSeen = s.returnsCost;
    return;
  }
  if (s.defectsShipped === returnsSeen) return;
  const now = performance.now();
  if (returnToastAt && now - returnToastAt < 45000) return;
  const cost = s.returnsCost - returnsCostSeen;
  returnsSeen = s.defectsShipped;
  returnsCostSeen = s.returnsCost;
  returnToastAt = now;
  const insp = data.machines.inspector;
  const canInspect = game.rules.allowed ? game.rules.allowed.includes('inspector') : isUnlocked(game, insp?.research);
  toast(`${t('returnToast').replace('{cost}', money(-cost))} ${assistance() === 'guided' ? t(canInspect ? 'returnHintPlace' : 'returnHintResearch') : ''}`, 6000);
}

const cashAlertEl = $('#cash-alert');
/**
 * When cash runs out, extractors and purchasing docks buy materials on credit up to the game's
 * credit limit; past it they stop, while running costs keep drawing cash down, so production never
 * restarts by itself. The board says how much credit is left, that the game can be paused to
 * think, and that selling spare machines brings cash back.
 */
function renderCashAlert(waiting: number) {
  const show = gameShown && game.cash <= 0 && (game.cash < 0 || waiting > 0);
  cashAlertEl.hidden = !show;
  if (!show) return;
  const limit = creditLimitOf(game);
  const left = creditLeft(game);
  const onCredit = limit > 0 && waiting === 0 && left > 0;
  const pause = mode.kind === 'compete' ? t(mode.room?.pausedAt === undefined ? 'cashPauseCompete' : 'cashPaused')
    : speed === 0 ? t('cashPaused') : t('cashPause');
  const title = onCredit ? t('cashCreditTitle') : t(limit > 0 ? 'cashCreditGoneTitle' : 'cashOutTitle');
  const body = onCredit
    ? t('cashCreditBody').replace('{left}', money(left)).replace('{limit}', money(limit))
    : t(game.rules.advanced ? 'advancedCashOut' : 'cashOutBody').replace('{n}', String(waiting));
  setHtml(cashAlertEl, `<strong>${title}</strong> ${esc(body)} ${esc(pause)} ${assistance() === 'guided' ? esc(t('cashSellHint')) : ''}`);
}

function renderPanels(force = false) {
  $('#advanced-open').hidden = !game.rules.advanced;
  const now = performance.now();
  if (!force && now - lastPanelUpdate < 250) return;
  lastPanelUpdate = now;
  const preparing = isPreparing();
  const timer = $('#prep-timer');
  timer.hidden = !preparing;
  if (preparing && mode.kind === 'compete' && mode.room) timer.textContent = competitionClock(mode.room);
  if (wasPreparing && !preparing && mode.kind === 'compete' && mode.room?.status === 'running') {
    sellPending = sellConfirm = null;
    quickSelling = false;
    toast(t('prepEnded'), 4000);
    requestSync();
  }
  wasPreparing = preparing;
  renderSellBar();
  renderPlaceBar();
  if (mode.kind === 'level') renderLevelPanel();
  if (mode.kind === 'compete') renderCompetePanel();
  noticeMilestones();
  noticeReturns();
  const k = kpis(game, data);
  const guided = assistance() === 'guided';
  displayedBottleneckId = guided ? k.bottleneckId : null;
  const counts = new Map<Entity['status'], number>();
  for (const e of Object.values(game.entities)) {
    if (!isStation(e)) continue;
    counts.set(e.status, (counts.get(e.status) ?? 0) + 1);
  }
  renderCashAlert(counts.get('noCash') ?? 0);
  const statusOrder: Entity['status'][] = ['broken', 'blocked', 'noCash', 'starved', 'working', 'idle', 'off'];
  const statuses = statusOrder.filter(status => counts.has(status)).map(status => {
    const content = `${esc(statusName(status))} <b>${counts.get(status)}</b>`;
    return guided
      ? `<button class="kpi-state status-${status}" data-station-status="${status}" title="${tr('Find next matching station','尋找下一台符合狀態的機台')}">${content}</button>`
      : `<span class="kpi-state status-${status}">${content}</span>`;
  }).join('');
  const signed = (v: number) => `<span class="${v < 0 ? 'neg' : v > 0 ? 'pos' : ''}">${moneyExact(v)}</span>`;
  const money_: [string, string][] = [
    [t('revenue'), moneyExact(k.revenue)],
    [t('materialCost'), moneyExact(game.stats.materialCost)],
    ...(game.stats.purchaseCost > 0 ? [[t('purchaseCost'), moneyExact(game.stats.purchaseCost)] as [string, string]] : []),
    [t('operatingProfit'), signed(k.operatingProfit)],
    [t('profit'), signed(k.profit)],
    ...(creditLimitOf(game) > 0
      ? [[t('creditKpi'), `<span class="${game.cash < 0 ? 'neg' : ''}">${esc(t('creditLeftOf').replace('{left}', money(creditLeft(game))).replace('{limit}', money(creditLimitOf(game))))}</span>`] as [string, string]]
      : []),
  ];
  const discountedItems = new Set(game.stats.recentSales.filter(sale => sale.full === false).map(sale => sale.item));
  if (discountedItems.size) {
    const discounts = [...discountedItems].map(item => {
      const q = marketQuote(game, data, item);
      return esc(t('marketDiscountLine').replace('{n}', String(q.excessSales)).replace('{item}', itemName(item)).replace('{price}', moneyExact(q.excessPrice)));
    });
    money_.push([t('marketExcessSales'), `<span class="market-receipts">${discounts.join('<br>')}</span>`]);
  }
  const flow: [string, string][] = [
    [mode.kind === 'compete' ? tr('All good sales · 60 s', '全部良品銷售 · 近 60 秒') : t('throughput'), `${k.throughputPerMin.toFixed(1)} ${t('perMin')}`],
    [game.rules.advanced ? tr('On site now / mean of last 60 s','廠內存貨 目前／近 60 秒平均') : t('wip'), `${k.wip} / ${k.wipAvg.toFixed(2)}`],
    ...(game.rules.advanced ? [[tr('In process / finished','在製品／成品'), `${k.wip-(game.market?.stock.length ?? 0)} / ${game.market?.stock.length ?? 0}`] as [string,string]] : []),
    [mode.kind === 'compete' ? tr('All sales lead time · 60 s', '全部良品前置時間 · 近 60 秒') : t('lead'), k.throughputPerMin ? `${k.avgLeadSec.toFixed(2)} s` : '—'],
  ];
  if (mode.kind === 'compete' && mode.room && assistance() !== 'exam') {
    const round = roundFlow(game, mode.room);
    flow.push(
      [tr('Round · eligible sales','全場計分良品銷售'), round.throughputPerMin == null ? '—' : round.throughputPerMin.toFixed(2) + t('perMin')],
      [tr('Round · eligible lead time','全場計分良品前置時間'), round.leadSec == null ? '—' : round.leadSec.toFixed(2) + ' s'],
    );
  }
  if (guided) {
    const station = Object.values(game.entities).find(e => e.id === displayedBottleneckId);
    flow.push([t('bottleneck'), station ? `<span class="kpi-warn">${esc(machineName(station.type))} · ${Math.round(station.util * 100)}%</span>` : t('noBottleneck')]);
  }
  // Quality: shown whenever the game has defects, so players can follow the cost of quality.
  const qs = game.stats;
  const showQuality = !!game.rules.defects || (game.rules.defectRate ?? 0) > 0 || qs.defectsMade + qs.defectsShipped + qs.defectsCaught > 0;
  const quality: [string, string][] = [];
  if (showQuality) {
    if (game.rules.defectRate !== undefined) quality.push([t('defectRatePerMachine'), pct(game.rules.defectRate)]);
    quality.push([t('firstPassYield'), qs.made > 0 ? `${(100 * (1 - qs.defectsMade / qs.made)).toFixed(1)}%` : '–']);
    quality.push([t('returnedByCustomers'), `<span class="${qs.defectsShipped ? 'neg' : ''}">${qs.defectsShipped}</span>${qs.returnsCost > 0 ? ` · <span class="neg">${money(-qs.returnsCost)}</span>` : ''}`]);
    quality.push([t('removedByInspection'), String(qs.defectsCaught)]);
    quality.push([t('scrappedAtMachines'), `<span class="${qs.defectsScrapped ? 'neg' : ''}">${qs.defectsScrapped}</span>`]);
  }
  const dl = (rows: [string, string][]) => `<dl>${rows.map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join('')}</dl>`;
  const tile = (label: string, value: string, cls = '') => `<div class="kpi-tile ${cls}"><span>${label}</span><b>${value}</b></div>`;
  const focused = document.activeElement instanceof HTMLButtonElement && kpiEl.contains(document.activeElement)
    ? document.activeElement.dataset : undefined;
  if (!pointerDownInPanel || force) setHtml(kpiEl, `<header class="kpi-overview">
    <div class="kpi-heading"><h2 id="factory-heading">${t('kpis')}</h2>
      <div class="kpi-clock"><span>${t('elapsed')}</span> <b>${clock(k.minutes * 60)}</b></div></div>
    <div class="kpi-tiles">${tile(t('cash'), moneyExact(k.cash), k.cash < 0 ? 'neg' : '')}${
    mode.kind !== 'level' ? tile(t('rp'), Math.floor(k.rp).toString()) : tile(t('throughput'), `${k.throughputPerMin.toFixed(1)}<small>${t('perMin')}</small>`)}</div></header>`
    + (statuses ? `<section class="kpi-group kpi-states"><h3>${t('factoryStatus')}</h3><div>${statuses}</div></section>` : '')
    + (guided && statuses ? heatControls(heatMode) : '')
    + `<section class="kpi-group kpi-finance"><h3>${t('kpiMoney')}</h3>${dl(money_)}</section>`
    + `<section class="kpi-group kpi-flow"><h3>${t('kpiFlow')}</h3>${dl(flow)}<p class="muted small kpi-note">${t(guided ? 'flowNote' : 'flowData')}</p></section>`
    + (showQuality ? `<section class="kpi-group kpi-quality" title="${esc(t('defectRateInfo'))}"><h3>${t('kpiQuality')}</h3>${dl(quality)}<p class="muted small kpi-note"><span class="defect-dot"></span>${t('defectDotNote')}</p></section>` : ''));
  if (focused?.heat) kpiEl.querySelector<HTMLButtonElement>(`[data-heat="${focused.heat}"]`)?.focus({preventScroll:true});
  if (focused?.stationStatus) kpiEl.querySelector<HTMLButtonElement>(`[data-station-status="${focused.stationStatus}"]`)?.focus({preventScroll:true});
  renderInspector();
  if (mode.kind !== 'level') {
    renderResearchButton();
    renderResearch();
    renderProd();
  }
}

function levelGoalRows(level: LevelDef, progress: LevelProgress): string {
  const rows = goalStatus(game, data, level);
  if ('holdSec' in level.goal) {
    rows.push({
      label: { en: 'Time held', zh: '持續達標時間' },
      value: `${Math.floor(progress.holdTicks / data.tickRate)} / ${level.goal.holdSec} s`,
    });
  }
  return rows.map(({ label, value }) => `<div class="row"><span>${esc(loc(label))}</span><strong>${esc(value)}</strong></div>`).join('');
}

function renderLevelPanel() {
  if (mode.kind !== 'level') return;
  if (pointerDownInPanel) return;
  const { level, progress } = mode;
  const left = level.timeLimitSec - game.tick / data.tickRate;
  const hints = level.hints.slice(0, mode.hints).map((h, i) => `<li><strong>${t('hint')} ${i + 1}.</strong> ${esc(loc(h))}</li>`).join('');
  const more = mode.hints < level.hints.length
    ? `<button data-act="hint">${t('showHint')} (${mode.hints + 1}/${level.hints.length})</button>` : '';
  setHtml(levelEl, `
    <div class="level-head"><span class="badge">${level.number}</span><div><strong>${esc(loc(level.title))}</strong>
      <div class="muted">${t('concept')}: ${esc(loc(level.concept))}</div></div></div>
    <p class="brief">${esc(loc(level.brief))}</p>
    <h3>${t('goal')}</h3>
    <div class="goal">${levelGoalRows(level, progress)}
      <div class="bar"><span style="width:${Math.round(progress.ratio * 100)}%"></span></div>
      <div class="row"><span>${t('timeLeft')}</span><strong class="${left < 30 ? 'urgent' : ''}">${clock(left)}</strong></div>
    </div>
    <h3>${t('stars')}</h3>
    <ul class="star-rules">
      <li>★ ${t('starGoal')}</li>
      <li>★ ${esc(loc(level.starText[0]))}</li>
      <li>★ ${esc(loc(level.starText[1]))}</li>
    </ul>
    ${hints ? `<ul class="hints">${hints}</ul>` : ''}
    <div class="actions">${more}<button data-act="restart">${t('restart')}</button></div>`);
}

/** " · running cost $X/min (idle $Y)" for a machine type; a lab's cost is per level and has no idle rate. */
function runCostLabel(def: MachineDef): string {
  if (!def.runCostPerMin) return '';
  if (game.rules.advanced && def.kind !== 'elevator') {
    const fee = moneyExact(def.runCostPerMin) + t('perMin') + (def.kind === 'lab' ? t('perLevel') : '');
    return ` · ${tr('Base running cost', '基本運轉成本')} ${fee} · ${def.kind === 'converter'
      ? tr('wages and electricity extra', '工資與電費另計') : tr('electricity extra', '電費另計')}`;
  }
  if (def.kind === 'lab') return ` · ${t('runCost')} ${money(def.runCostPerMin)}${t('perMin')}${t('perLevel')}`;
  return ` · ${t('runCost')} ${moneyExact(def.runCostPerMin)}${t('perMin')} (${t('idleCost')} ${moneyExact(def.runCostPerMin * data.idleCostShare)})`;
}

/** Specifications of a machine type, for planning before it is built. */
function specHtml(type: string): string {
  const def = data.machines[type];
  return `<div class="spec"><div class="insp-head">${swatchHtml(type, 34)}<div><strong>${esc(machineName(type))}</strong>
      <div class="muted">${t('size')} ${sizeLabel(type)} · ${money(machineCost(game, def))}${runCostLabel(def)}</div></div></div>
    ${specBody(type)}</div>`;
}

/** The planner and live inspector use the same prices as the sales dock. */
function marketTerms(q: ReturnType<typeof marketQuote>): string {
  return (game.rules.advanced ? tr('Spot · ', '現貨 · ') : '') + esc(t('marketTerms').replace('{full}', moneyExact(q.fullPrice)).replace('{demand}', String(q.demand)).replace('{excess}', moneyExact(q.excessPrice)));
}

function marketHtml(item: string): string {
  const q = marketQuote(game, data, item);
  const history = t(game.rules.advanced ? 'spotHistory' : 'marketHistory').replace('{full}', String(q.fullSales)).replace('{excess}', String(q.excessSales));
  return `${marketPolicyHtml(game, item)}<div class="market-price"><span>${t(game.rules.advanced ? 'spotQuote' : 'marketNext')} · ${esc(itemName(item))}</span><strong class="${q.nextPrice < q.fullPrice ? 'neg' : ''}">${moneyExact(q.nextPrice)}</strong></div>
    <div class="small">${marketTerms(q)}</div><div class="small muted">${esc(history)}</div>`;
}

/** Refresh only the numbers, preserving open recipe branches and focus in the surrounding dialog. */
function refreshMarket(container: HTMLElement, item: string) {
  const quote = container.querySelector<HTMLElement>('[data-live-market]');
  if (quote) setHtml(quote, marketHtml(item));
}

let dockMarketItem: string | null = null;

/** What a machine type does: its recipes or rates, without the heading. */
function specBody(type: string, level = 1, sixSigma = false): string {
  const def = data.machines[type];
  const capacity = (cells: number) => qtyText(releaseCapacity(game, data, def, level, cells));
  const rows: string[] = [];
  if (def.kind === 'extractor') {
    const { w, h } = dimsOf(data, type, 0);
    rows.push(`<p>${t('specExtractor').replace('{n}', capacity(1)).replace('{max}', capacity(w * h))}</p>`);
  } else if (def.kind === 'purchaser') {
    rows.push(`<p>${t(assistance() === 'guided' ? 'spec_purchaser' : 'purchaseData').replace('{max}', capacity(1))}</p>`);
  } else if (def.kind === 'converter' && def.recipes) {
    for (const id of def.recipes) {
      const r = data.recipes[id];
      const ins = Object.entries(r.inputs).map(([it, n]) => `${itemIconHtml(it, 16)} ${n} ${esc(itemName(it))}`).join(' + ');
      const outs = Object.entries(r.outputs).map(([it, n]) => `${itemIconHtml(it, 16)} ${n} ${esc(itemName(it))}`).join(' + ');
      const prices = Object.keys(r.outputs).map(it => marketTerms(marketQuote(game, data, it))).join('<br>');
      const rates = productionRates(game, data, type, level, r, sixSigma);
      const locked = !game.rules.allowed && !isUnlocked(game, r.research) ? ` <span class="muted">(${t('requires')}: ${esc(researchName(r.research!))})</span>` : '';
      rows.push(`<div class="recipe"><div>${ins} → ${outs}${locked}</div>
        <div class="muted">${rates.seconds.toFixed(1)} s${assistance() === 'exam' ? '' : ` · ${t('grossCapacity')} ${rates.gross.toFixed(1)}${t('perMin')} · ${t('goodCapacity')} ${rates.good.toFixed(1)}${t('perMin')}`}</div><div class="small">${prices}</div></div>`);
    }
  } else {
    rows.push(`<p>${t(`spec_${def.kind}`)}</p>`);
  }
  if (def.kind === 'converter' || def.kind === 'extractor') rows.push(`<p class="muted small">${t('specUpgrade')}</p>`);
  if (def.kind === 'converter' && defectRateOf(game, type) > 0) rows.push(`<p class="muted small">${t('sixSigmaUnlock')}</p>`);
  return rows.join('');
}

function workingTime(e: Entity) {
  return `${((e.times?.working ?? 0) / data.tickRate).toFixed(1)} ${t('sec')}`;
}

function machineTimeHtml(e: Entity) {
  if (assistance() === 'exam') return `<div class="row"><span>${t('workingTime')}</span><span>${workingTime(e)}</span></div>`;
  if (!e.times) return `<div class="row"><span>${t('util')}</span><span>—</span></div>`;
  const percent = Math.round(e.util * 100);
  return `<div class="row"><span>${t('util')}</span><span>${percent}%</span></div><div class="bar"><span style="width:${percent}%"></span></div>`;
}

/** How a placed machine is doing right now: status, load, what it holds. */
function statusHtml(e: Entity): string {
  const def = data.machines[e.type];
  const parts: string[] = [];
  if (hasPowerSwitch(data, e.type)) {
    parts.push(`<div class="row"><span>${t('power')}</span><span class="${e.off ? 'status-off' : 'status-working'}">${t(e.off ? 'powerOff' : 'powerOn')}</span></div>`);
  }
  if (def.kind === 'converter' || def.kind === 'extractor' || def.kind === 'inspector' || def.kind === 'purchaser') {
    parts.push(`<div class="row"><span>${t('status')}</span><span class="status-${e.status}">${statusName(e.status)}${e.status === 'broken' ? ` (${Math.ceil(e.brokenTicks / data.tickRate)} s)` : ''}</span></div>`);
    if (game.rules.advanced) {
      if (def.kind === 'converter' && !e.staffed) parts.push(`<p class="warn">${tr('No operator assigned','尚未分派操作員')}</p>`);
      const stopped = e.setupTicks || e.serviceTicks;
      if (stopped) parts.push(`<div class="row">${e.setupTicks ? tr('Setup','換線整備') : tr('Maintenance','設備維護')}<b>${Math.ceil(stopped/data.tickRate)} s</b></div>`);
      if (e.inbound?.length) parts.push(`<div class="row">${tr('In transit','在途訂單')}<b>${e.inbound.length}</b></div>`);
    }
    parts.push(machineTimeHtml(e));
    parts.push(`<div class="row"><span>${t('speed')}</span><span>×${machineSpeed(game, data, e).toFixed(2)}</span></div>`);
  }
  if (def.kind === 'extractor') {
    const dep = extractorSource(game, data, e).item;
    parts.push(`<div class="row"><span>${t('produces')}</span><span>${dep ? `${itemIconHtml(dep, 16)} ${esc(itemName(dep))}` : t('nothing')}</span></div>`);
    const buy = dep ? data.items[dep].buyPrice ?? 0 : 0;
    if (buy > 0) parts.push(`<div class="row"><span>${t('materialPrice')}</span><span>${money(buy)} ${t('perUnit')}</span></div>`);
    if (dep) parts.push(marketHtml(dep));
  }
  if (def.kind === 'purchaser') {
    parts.push(`<div class="row"><span>${t('buying')}</span><span>${e.recipe ? `${itemIconHtml(e.recipe, 16)} ${esc(itemName(e.recipe))}` : t('nothing')}</span></div>`);
    if (e.recipe) parts.push(`<div class="row"><span>${t('purchasePrice')}</span><span>${moneyExact(supplierPrice(data, e.recipe, e.express))} ${t('perUnit')}</span></div>`, marketHtml(e.recipe));
  }
  if (def.kind === 'converter' && e.recipe) {
    const rec = data.recipes[e.recipe];
    const rates = productionRates(game, data, e.type, e.level, rec, e.sixSigma);
    const ins = Object.entries(rec.inputs)
      .map(([it, n]) => `<span class="chip">${itemIconHtml(it, 16)} ${n} ${esc(itemName(it))} <span class="muted">${e.inBuf[it]?.length ?? 0}/${inputCap(rec, it, e)}</span></span>`).join('');
    const outs = Object.entries(rec.outputs).map(([it, n]) => `<span class="chip">${itemIconHtml(it, 16)} ${n} ${esc(itemName(it))}</span>`).join('');
    parts.push(`<div class="recipe"><div><span class="muted">${t('input')}</span> ${ins}</div><div><span class="muted">${t('output')}</span> ${outs}
      <span class="muted">· ${t('prodCycle').replace('{s}', rates.seconds.toFixed(1))} · ${t('outBuffer')} ${e.outBuf.length}</span></div></div>`);
    if (assistance() !== 'exam') parts.push(`<div class="row"><span>${t('grossCapacity')}</span><span>${rates.gross.toFixed(1)}${t('perMin')}</span></div>
      <div class="row"><span>${t('goodCapacity')}</span><span>${rates.good.toFixed(1)}${t('perMin')}</span></div>`);
    for (const item of Object.keys(rec.outputs)) parts.push(marketHtml(item));
  }
  if (def.kind === 'seller') {
    dockMarketItem ??= game.stats.recentSales.at(-1)?.item ?? Object.keys(data.items)[0];
    const item = dockMarketItem;
    const options = Object.keys(data.items).map(id => `<option value="${id}" ${id === item ? 'selected' : ''}>${esc(itemName(id))}</option>`).join('');
    parts.push(`<label class="field">${t('marketItem')}<select id="dock-market-item">${options}</select></label>`,
      marketHtml(item), `<p class="muted small">${t(assistance() === 'guided' ? 'marketPacing' : 'marketData')}</p>`);
  }
  if (def.kind === 'converter') {
    const rate = defectRateOf(game, e.type, e.level, e.sixSigma);
    if (rate > 0) {
      const value = e.sixSigma ? t('perMillion').replace('{n}', String(rate * 1_000_000)) : pct(rate);
      parts.push(`<div class="row"><span>${t('defectRate')}</span><span>${value}</span></div>`);
    }
  }
  if (def.kind === 'inspector') {
    parts.push(`<div class="row"><span>${t('inspecting')}</span><span>${e.inBuf.any?.length ?? 0}</span></div>`);
    parts.push(`<div class="row"><span>${t('removedAllStations')}</span><span>${game.stats.defectsCaught}</span></div>`);
  }
  if (def.kind === 'lab') {
    parts.push(`<div class="row"><span>${t('status')}</span><span class="status-${e.status}">${statusName(e.status)}</span></div>`);
    parts.push(machineTimeHtml(e));
    parts.push(`<div class="row"><span>${t('labWaiting')}</span><span>${e.inBuf.any?.length ?? 0}</span></div>`);
    const now = labRates(data, def, e.level);
    parts.push(`<div class="row"><span>${t('labBase')}</span><span>${now.rpPerMin} RP${t('perMin')} · ${money(now.costPerMin)}${t('perMin')}</span></div>`);
    if (e.level < data.maxLevel) {
      const next = labRates(data, def, e.level + 1);
      parts.push(`<div class="row muted"><span>${t('labNext')}</span><span>${next.rpPerMin} RP${t('perMin')} · ${money(next.costPerMin)}${t('perMin')}</span></div>`);
    }
    parts.push(`<div class="row"><span>${t('labFromBase')}</span><span>${Math.floor(game.stats.labBasePoints)}</span></div>`);
    parts.push(`<div class="row"><span>${t('labFromProducts')}</span><span>${Math.floor(game.stats.labPoints - game.stats.labBasePoints)}</span></div>`);
  }
  if (def.kind === 'conveyor') parts.push(`<div class="row"><span>${t('carrying')}</span><span>${e.belt ? `${itemIconHtml(e.belt.item, 16)} ${esc(itemName(e.belt.item))}` : t('nothing')}</span></div>`);
  if (def.kind === 'splitter' || def.kind === 'merger') parts.push(`<div class="row"><span>${t('routeRule')}</span><span>${t(`route_${def.kind}_${e.mode}`)}</span></div>`);
  return parts.join('');
}

/** A titled frame, so what a machine does, how it is doing and its settings read apart. */
function frameHtml(title: string, body: string, cls = ''): string {
  return body ? `<section class="frame ${cls}"><h3>${title}</h3>${body}</section>` : '';
}

/** Palette item under the pointer, shown in the panel as a preview. */
let hoverTool: string | null = null;

function zoneHtml(id: string): string | null {
  const z = game.zones.find((q) => q.id === id);
  if (!z || z.bought) return null;
  const lang = getLang();
  const price = zonePrice(game, z);
  const floor = z.cells.filter((i) => !game.blocked[i]).length;
  const items = [...new Set(z.cells.map((i) => game.deposits[i]).filter((d): d is string => !!d))];
  const needs = z.research && !game.researched.includes(z.research) ? z.research : null;
  return `<div class="insp-head"><span class="zone-swatch"></span><div><strong>${esc(z.name[lang])}</strong>
      <div class="muted">${t('lockedArea')}</div></div></div>
    <div class="row"><span>${t('floorCells')}</span><span>${floor}</span></div>
    <div class="row"><span>${t('rawMaterials')}</span><span>${items.length ? items.map((it) => `${itemIconHtml(it, 16)} ${esc(itemName(it))}`).join(' ') : t('nothing')}</span></div>
    <div class="row"><span>${t('basePrice')}</span><span>${money(z.price)}</span></div>
    <div class="row"><span>${t('priceNow')}</span><span><strong>${money(price)}</strong></span></div>
    <p class="muted small">${t('zonePricing').replace('{c}', String(floor)).replace('{f}', String(FIT_OUT_CELLS)).replace('{r}', money(CELL_PRICE[zoneFloor(game, z)] ?? 0)).replace('{fl}', String(zoneFloor(game, z))).replace('{e}', String(Math.round(ESCALATION * 100)))}</p>
    ${needs ? `<p class="muted small">${t('zoneNeeds').replace('{r}', esc(researchName(needs)))}</p>` : ''}
    <div class="actions"><button data-act="buy-zone" class="primary" ${needs || game.cash < price ? 'disabled' : ''}>${t('buyArea')} ${money(price)}</button></div>
    <p class="muted small">${t('zoneInfo')}</p>`;
}

function quickStatus(e: Entity): string {
  const kind = data.machines[e.type].kind;
  if (e.off) return `<span class="status-off">${statusName('off')}</span>`;
  if (kind === 'conveyor' || kind === 'elevator') {
    return e.belt ? `${t('carrying')} · ${esc(itemName(e.belt.item))}` : t('awaitingItem');
  }
  if (kind === 'seller') return t('readyToSell');
  if (kind === 'splitter' || kind === 'merger') {
    const queued = e.outBuf.length + Object.values(e.inBuf).reduce((n, units) => n + units.length, 0);
    return `${t(`route_${kind}_${e.mode}`)} · ${t('queuedUnits').replace('{n}', String(queued))}`;
  }
  let detail = '';
  if (assistance() === 'guided' && e.status === 'starved' && kind === 'converter' && e.recipe) {
    const missing = Object.entries(data.recipes[e.recipe].inputs).filter(([id, n]) => (e.inBuf[id]?.length ?? 0) < n);
    detail = missing.map(([id]) => esc(itemName(id))).join(', ');
  } else if (e.status === 'broken') detail = `${Math.ceil(e.brokenTicks / data.tickRate)} s`;
  else if (assistance() === 'exam') detail = `${t('workingTime')} ${workingTime(e)}`;
  else if (e.status === 'working') detail = `${t('util')} ${Math.round(e.util * 100)}%`;
  return `<span class="status-${e.status}">${statusName(e.status)}</span>${detail ? ` · ${detail}` : ''}`;
}

function renderQuickMachine(e: Entity) {
  quickEl.hidden = false;
  updateInspectorSection('quick-name', `${esc(machineName(e.type))} · ${t('levelShort')} ${e.level}`);
  updateInspectorSection('quick-status', quickStatus(e));
  const editable = hasOutputSides(data, e.type) || hasFacing(e.type);
  const refund = money(isPreparing() ? e.spent : refundOf(data, e));
  const output = $('#quick-output');
  const resetPorts = hasOutputSides(data, e.type) && e.outPorts !== null
    ? `<button data-act="ports-auto" class="small-btn">${t('portsAuto')}</button>` : '';
  output.hidden = !editable;
  if (editable) updateInspectorSection('quick-output',
    `<strong>${t(hasFacing(e.type) ? 'facing' : 'outputDirection')}</strong>${outputEditorHtml(e, true)}${resetPorts}`);
  updateInspectorSection('quick-actions', quickSelling
    ? `<button class="danger" data-act="confirm-quick-sale">${t(isPreparing() ? 'prepConfirm' : 'confirmSale')} (+${refund})</button><button data-act="cancel-quick-sale">${t('cancel')}</button>`
    : `${powerButtonHtml(e)}<button class="sell" data-act="quick-sale">${t(isPreparing() ? 'removePlan' : 'sell')} (+${refund})</button>`);
  if (!narrowBoard.matches) placeNear(quickEl, { x: e.x, y: e.y, ...dimsOf(data, e.type, e.dir) });
}

function capitalLeft(): number {
  return (game.rules.capitalBudget ?? Infinity) - (game.stats.capitalSpent ?? 0);
}

function capitalPreview(cost: number) {
  const after = capitalLeft() - cost;
  if (!Number.isFinite(after)) return '';
  return after < 0
    ? `<span class="neg small">${tr('Over budget by ', '超出預算 ')}${money(-after)}</span>`
    : `<span class="small">${tr('After purchase ', '購買後剩餘 ')}${money(after)}</span>`;
}

function upgradeControls(e: Entity, def: MachineDef): string {
  if (e.level >= data.maxLevel) {
    if (e.sixSigma) return `<strong>${t('sixSigmaActive')}</strong>`;
    const current = defectRateOf(game, e.type, e.level);
    if (def.kind !== 'converter' || current <= SIX_SIGMA_RATE) return '';
    const cost = upgradeCost(def, e.level, game);
    const affordable = !isPreparing() && capitalLeft() >= cost && game.cash >= cost && game.rp >= SIX_SIGMA_RP;
    const perMillion = (rate: number) => (rate * 1_000_000).toLocaleString(getLang() === 'zh' ? 'zh-TW' : 'en-US', { maximumFractionDigits: 1 });
    return `<div class="upgrade-offer"><button data-act="six-sigma" ${affordable ? '' : 'disabled'}>${t('sixSigma')} · ${money(cost)} + ${SIX_SIGMA_RP} RP</button>${capitalPreview(cost)}
      <span>${t('projectYield').replace('{from}', perMillion(current)).replace('{to}', perMillion(SIX_SIGMA_RATE))}</span></div>`;
  }
  const price = upgradeCost(def, e.level, game);
  const button = `<button data-act="upgrade" ${price > capitalLeft() ? 'disabled' : ''}>${t('upgrade')} ${money(price)}</button>${capitalPreview(price)}`;
  if (assistance() !== 'guided') return button;
  if (def.kind === 'extractor' || def.kind === 'purchaser') {
    const cells = def.kind === 'extractor' ? extractorSource(game,data,e).cells : 1;
    const capacity = (level:number) => qtyText(releaseCapacity(game,data,def,level,cells));
    return `<div class="upgrade-offer">${button}<span>${t('grossCapacity')} · ${capacity(e.level)} → ${capacity(e.level+1)}${t('perMin')}</span></div>`;
  }
  if (def.kind !== 'converter' || !e.recipe) return button;
  const recipe = data.recipes[e.recipe];
  const levels = [e.level, e.level + 1];
  const headings = levels.map(level => `<th scope="col">${t('levelShort')} ${level}</th>`).join('');
  const defects = levels.map(level => `<td>${pct(defectRateOf(game, e.type, level))}</td>`).join('');
  const good = levels.map(level => `<td>${productionRates(game, data, e.type, level, recipe).good.toFixed(1)}</td>`).join('');
  return `<div class="upgrade-offer">${button}<table aria-label="${t('upgradePreview')}">
    <thead><tr><td></td>${headings}</tr></thead>
    <tbody><tr><th scope="row">${t('defectRate')}</th>${defects}</tr>
    <tr><th scope="row">${t('expectedGoodPerMin')}</th>${good}</tr></tbody></table></div>`;
}

function renderInspector() {
  const e = selected ? getEntity(game, selected.x, selected.y) : undefined;
  if (e && e.id === quickMachineId) renderQuickMachine(e);
  else {
    quickMachineId = null;
    quickEl.hidden = true;
  }
  selectionPanel.classList.toggle('inspecting', !!e);
  if (!e) delete inspectorEl.dataset.machine;
  if (!e && selectedZone) {
    const html = zoneHtml(selectedZone);
    if (html) {
      setHtml(inspectorEl, html);
      return;
    }
    selectedZone = null;
  }
  if (!e) {
    const preview = hoverTool ?? tool;
    setHtml(inspectorEl, preview ? specHtml(preview) : `<p class="muted">${t('clickMachine')}</p>`);
    return;
  }
  const def = data.machines[e.type];
  const key = `${getLang()}-${e.id}-${e.type}`;
  if (inspectorEl.dataset.machine !== key) {
    inspectorEl.dataset.machine = key;
    inspectorEl.innerHTML = `<div class="insp-head">${swatchHtml(e.type, 34)}<div><strong>${esc(machineName(e.type))}</strong><div id="inspect-size" class="muted"></div></div>
      <button data-act="deselect" class="inspect-close" aria-label="${t('close')}">×</button></div>
      <button data-act="edit-output" aria-controls="output-editor" hidden>${t('editOutput')}</button><div id="output-editor" hidden></div>
      <div id="inspector-live"></div>
      <details id="inspect-settings" class="frame"><summary>${t('settings')}</summary><div id="settings-body"></div></details>
      <details class="frame"><summary>${t('machineDetails')}</summary><div id="machine-spec"></div></details>
      <div id="inspect-actions" class="actions"></div>`;
    selectionPanel.scrollTop = 0;
  }
  updateInspectorSection('inspect-size', `${t('size')} ${sizeLabel(e.type)} · ${t('level')} ${e.level}`);
  const active = document.activeElement;
  const usingInput = active instanceof HTMLSelectElement || active instanceof HTMLInputElement;
  if (!pointerDownInPanel && !(usingInput && $('#inspector-live').contains(active))) {
    updateInspectorSection('inspector-live', frameHtml(t('rightNow'), statusHtml(e), 'status'));
  }
  if (pointerDownInPanel || (usingInput && inspectorEl.contains(active))) return;
  // Settings the player can change; status and description go in frames of their own.
  const parts: string[] = [];
  if (def.kind === 'purchaser') {
    const floor = game.floors.find((f) => e.y >= f.y0 && e.y < f.y0 + f.height)?.id ?? 1;
    const opts = purchasable(data, floor).map((it) => `<option value="${it}" ${it === e.recipe ? 'selected' : ''}>${esc(itemName(it))} · ${moneyExact(supplierPrice(data, it, e.express))}</option>`);
    parts.push(`<label class="field">${t('purchaseItem')}<select id="purchase-select"><option value="" ${e.recipe ? '' : 'selected'}>${t('purchaseNone')}</option>${opts.join('')}</select>
      <span class="muted small">${t('purchaseInfo')}</span></label>`);
  }
  if (def.kind === 'extractor' || def.kind === 'purchaser') {
    // Reserve the last slider position for full speed, even for fractional capacity.
    const capacity = extractorCapacity(game, data, e);
    const cap = Math.max(1, Math.ceil(capacity));
    const value = Math.min(cap, e.rateLimit ?? cap);
    if (!e.batch) parts.push(`<label class="field">${t('releaseLimit')}
      <span class="inline rate"><input id="rate-range" type="range" min="1" max="${cap}" data-capacity="${capacity}" step="1" value="${value}">
      <output id="rate-out">${rateLabel(value, capacity)}</output></span></label>
      <p class="muted small">${t(assistance() !== 'guided' ? 'releaseData' : def.kind === 'purchaser' ? 'releaseRangeDock' : 'releaseRange').replace('{max}', qtyText(capacity))}</p>`);
    parts.push(batchControls(e));
  }
  if (def.kind === 'converter' && def.recipes) {
    const recipes = def.recipes.filter((r) => game.rules.allowed || isUnlocked(game, data.recipes[r].research));
    if (recipes.length > 1) {
      parts.push(`<label class="field">${t('recipe')}<select id="recipe-select">${recipes.map((r) => `<option value="${r}" ${r === e.recipe ? 'selected' : ''}>${esc(recipeName(r))}</option>`).join('')}</select></label>`);
    }
  }
  if (def.kind === 'converter' || def.kind === 'inspector') {
    // A buffer smaller than one batch of the recipe would have no effect, so the list starts there.
    const needs = def.kind === 'converter' && e.recipe ? Object.values(data.recipes[e.recipe].inputs) : [1];
    const min = Math.max(1, ...needs);
    const dflt = def.kind === 'inspector' ? 2 : Math.max(2, min * 2);
    const opts = [`<option value="" ${e.bufferCap === null ? 'selected' : ''}>${t('bufferDefault')} (${dflt})</option>`];
    for (let n = min; n <= MAX_BUFFER; n++) opts.push(`<option value="${n}" ${e.bufferCap === n ? 'selected' : ''}>${n}</option>`);
    parts.push(`<label class="field">${t('bufferSize')}<select id="buffer-select">${opts.join('')}</select>
      <span class="muted small">${t(assistance() === 'guided' ? 'bufferInfo' : 'bufferData')}</span></label>`);
  }
  if (def.kind === 'splitter' || def.kind === 'merger') {
    const modes = ROUTE_MODES[def.kind];
    parts.push(`<label class="field">${t('routeRule')}<select id="route-select">${modes
      .map((m) => `<option value="${m}" ${m === e.mode ? 'selected' : ''}>${t(`route_${def.kind}_${m}`)}</option>`).join('')}</select></label>`);
    if (def.kind === 'splitter' && e.mode === 'filter') {
      const items = Object.keys(data.items);
      parts.push(`<label class="field">${t('filterItem')}<select id="filter-select"><option value="" ${e.filter ? '' : 'selected'}>${t('filterNone')}</option>${items
        .map((it) => `<option value="${it}" ${it === e.filter ? 'selected' : ''}>${esc(itemName(it))}</option>`).join('')}</select></label>`);
    }
    parts.push(`<p class="muted">${t(`route_${def.kind}_${e.mode}_info`)}</p>`);
  }
  const canUpgrade = def.kind === 'converter' || def.kind === 'extractor' || def.kind === 'lab' || def.kind === 'purchaser';
  const editable = hasOutputSides(data, e.type) || hasFacing(e.type);
  const toggle = inspectorEl.querySelector<HTMLButtonElement>('[data-act="edit-output"]')!;
  toggle.hidden = !editable;
  toggle.setAttribute('aria-expanded', String(editable && editingOutput));
  const editor = $('#output-editor');
  editor.hidden = !editable || !editingOutput;
  if (!editor.hidden) updateInspectorSection('output-editor', outputEditorHtml(e));
  $('#inspect-settings').hidden = !parts.length;
  updateInspectorSection('settings-body', parts.join(''));
  updateInspectorSection('machine-spec', specBody(e.type, e.level, e.sixSigma));
  updateInspectorSection('inspect-actions', `${canUpgrade ? upgradeControls(e, def) : ''}
    ${powerButtonHtml(e)}${canBuild(game, def) ? `<button data-act="copy">${t('buildAnother')}</button>` : ''}${sellButtonHtml(e)}`);
}

function outputEditorHtml(e: Entity, compact = false): string {
  if (hasOutputSides(data, e.type)) {
    const grid = portGridHtml(e, 240).html;
    if (compact) return grid;
    return `${grid}
      ${e.outPorts !== null ? `<button data-act="ports-auto" class="small-btn">${t('portsAuto')}</button>` : `<span class="muted small">${t('portsAutoOn')}</span>`}
      <p class="muted small">${t('outputPortsInfo')}</p>`;
  }
  const positions = [[3, 2], [2, 3], [1, 2], [2, 1]];
  return `<div class="ports"><span class="ports-mid" style="grid-area:2/2">${swatchHtml(e.type, 24)}</span>${positions.map(([col, row], d) =>
    `<button data-act="direction" data-dir="${d}" class="${e.dir === d ? 'on' : ''}" aria-label="${t(`dir${d}`)}" aria-pressed="${e.dir === d}" style="grid-column:${col};grid-row:${row}">${'→↓←↑'[d]}</button>`
  ).join('')}</div>`;
}

/**
 * Output ports as seen on the screen: the machine's footprint with a button on every cell
 * around it. The engine stores the choice relative to the machine, so it turns with it.
 */
function portGridHtml(e: Entity, room: number, max = 34): { html: string } {
  const { w, h } = dimsOf(data, e.type, e.dir);
  const mask = portMask(data, e);
  const slots = portSlots(data, e);
  const cells: string[] = [];
  for (let gy = 0; gy < h + 2; gy++) {
    for (let gx = 0; gx < w + 2; gx++) {
      const slot = slots.find((p) => p.x === e.x - 1 + gx && p.y === e.y - 1 + gy);
      if (!slot) continue;
      const on = !!(mask & slot.bit);
      cells.push(`<button data-port="${slot.bit}" class="${on ? 'on' : ''}" aria-pressed="${on}" title="${t(`dir${slot.dir}`)}"
        style="grid-column:${gx + 1};grid-row:${gy + 1}">${'→↓←↑'[slot.dir]}</button>`);
    }
  }
  const size = Math.max(20, Math.min(max, Math.floor(room / (Math.max(w, h) + 2))));
  return {
    html: `<div class="ports" style="--port-size:${size}px">
      <span class="ports-mid" style="grid-column:2 / span ${w};grid-row:2 / span ${h}">${machineIconHtml(e.type, Math.min(40, size * Math.min(w, h)))}</span>${cells.join('')}</div>`,
  };
}

function rateLabel(v: number, cap: number): string {
  return v >= cap ? `${qtyText(cap)}${t('perMin')} (${t('fullCapacity')})` : `${v}${t('perMin')}`;
}

/** The on/off switch of a machine that has one; empty for belts, splitters, mergers and sales docks. */
function powerButtonHtml(e: Entity): string {
  if (!hasPowerSwitch(data, e.type)) return '';
  return `<button data-act="power" class="power ${e.off ? 'is-off' : 'is-on'}" aria-pressed="${!e.off}" title="${esc(powerHelp(game, data.machines[e.type].kind))}">⏻ ${t(e.off ? 'switchOn' : 'switchOff')}</button>`;
}

function sellButtonHtml(e: Entity): string {
  const asking = sellConfirm && sellConfirm.x === e.x && sellConfirm.y === e.y && performance.now() < sellConfirm.until;
  const label = isPreparing() ? t(asking ? 'prepConfirm' : 'removePlan') : asking ? t('sellConfirm') : t('sell');
  return `<button data-act="remove" class="sell${asking ? ' asking' : ''}">${label} (+${money(isPreparing() ? e.spent : refundOf(data, e))})</button>`;
}

// ---------- selling ----------

/** Machines with at least one cell inside the rectangle. */
function entitiesIn(r: Rect): Entity[] {
  const found = new Map<number, Entity>();
  for (let y = r.y; y < r.y + r.h; y++) {
    for (let x = r.x; x < r.x + r.w; x++) {
      const e = getEntity(game, x, y);
      if (e) found.set(e.id, e);
    }
  }
  return [...found.values()];
}

function dragRect(d: { x0: number; y0: number; x1: number; y1: number }): Rect {
  const x = Math.min(d.x0, d.x1);
  const y = Math.min(d.y0, d.y1);
  return { x, y, w: Math.abs(d.x1 - d.x0) + 1, h: Math.abs(d.y1 - d.y0) + 1 };
}

/** Sell one machine (inspector button, right-click, Delete key, or a click with the sell tool). */
function sellOne(e: Entity): boolean {
  if (selected && selected.x === e.x && selected.y === e.y) selected = null;
  sellConfirm = null;
  return act({ type: 'remove', x: e.x, y: e.y });
}

function sellArea(r: Rect): boolean {
  sellPending = null;
  if (selected && entitiesIn(r).some((e) => e.x === selected!.x && e.y === selected!.y)) selected = null;
  const ok = act({ type: 'sell', ...r });
  // The sell tool is used once and then put away, so the next click cannot sell by mistake.
  if (ok && sellMode) setSellMode(false);
  return ok;
}

/** Conveyor belts are cheap and often removed in bulk, so they sell without a question. */
function isBelt(e: Entity): boolean {
  return data.machines[e.type].kind === 'conveyor';
}

/** Sell only belts at once. The sell tool stays on for the next belt, and Undo stays available. */
function sellBelts(r: Rect): boolean {
  sellPending = null;
  if (selected && entitiesIn(r).some((e) => e.x === selected!.x && e.y === selected!.y)) selected = null;
  sellConfirm = null;
  const ok = act({ type: 'sell', ...r });
  renderPanels(true);
  return ok;
}

let sellBarKey = '';
/** The bar over the board: confirm an area sale, or undo the last sale. */
function renderSellBar() {
  let html = '';
  if (blueprint) {
    const hint = blueprint === 'select' ? tr('Drag across the machines to copy.', '拖曳選取要複製的機台。')
      : blueprint.pieces.length + tr(' pieces · Level 1 · ', ' 件 · 等級 1 · ') + money(blueprint.cost)
        + tr(' · Select the top-left destination.', ' · 選擇新位置的左上角。');
    html = `<span>${esc(hint)}</span>
      ${pasteAt ? `<button data-sell="paste" class="primary">${tr('Paste', '貼上')}</button>` : ''}
      <button data-sell="exit">${t('cancel')}</button>`;
  } else if (sellPending) {
    const list = entitiesIn(sellPending);
    const total = list.reduce((n, e) => n + (isPreparing() ? e.spent : refundOf(data, e)), 0);
    const ask = list.length === 1 ? t('sellOneAsk').replace('{name}', machineName(list[0].type)) : t('sellAreaAsk').replace('{n}', String(list.length));
    html = `<span>${esc(ask.replace('{cash}', money(total)))}</span>
      <button data-sell="confirm" class="danger">${t(isPreparing() ? 'removePlan' : 'sell')}</button><button data-sell="cancel">${t('cancel')}</button>`;
  } else {
    const b = game.lastSold;
    const left = b ? UNDO_SELL_TICKS - (game.tick - b.tick) : 0;
    const undo = b && left > 0
      ? `<span>${esc((b.entities.length === 1 ? t('soldOne').replace('{name}', machineName(b.entities[0].type)) : t('soldInfo').replace('{n}', String(b.entities.length))).replace('{cash}', money(b.refund)))}</span>
        <button data-sell="undo">${t('undo')} (${Math.ceil(left / 10)} s)</button>`
      : '';
    // While the sell tool is on, belts sell at once, so the last sale (with Undo) replaces the
    // instructions until its undo time runs out.
    if (sellMode) html = `${undo || `<span>${t('sellModeOn')}</span>`}<button data-sell="exit">${t('sellModeExit')}</button>`;
    else html = undo;
  }
  const near = sellPending ? `${sellPending.x},${sellPending.y},${sellPending.w},${sellPending.h},${cell},${originX},${originY}` : '';
  if (html + near === sellBarKey) return;
  sellBarKey = html + near;
  sellBarEl.innerHTML = html;
  sellBarEl.hidden = !html;
  sellBarEl.classList.toggle('copying', !!blueprint);
  sellBarEl.classList.toggle('warn', !!sellPending || sellMode);
  // A sale question sits beside what it would sell; other notices stay at the top of the board.
  sellBarEl.classList.toggle('near', !!sellPending);
  if (sellPending && html) placeNear(sellBarEl, footprintOf(sellPending));
  else {
    sellBarEl.style.left = '';
    sellBarEl.style.top = '';
  }
}

/** A rectangle grown to cover every machine that has a cell inside it. */
function footprintOf(r: Rect): Rect {
  let x0 = r.x, y0 = r.y, x1 = r.x + r.w, y1 = r.y + r.h;
  for (const e of entitiesIn(r)) {
    const { w, h } = dimsOf(data, e.type, e.dir);
    x0 = Math.min(x0, e.x);
    y0 = Math.min(y0, e.y);
    x1 = Math.max(x1, e.x + w);
    y1 = Math.max(y1, e.y + h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Put a floating box beside a rectangle of cells: to its right if it fits, else to its left,
 * else below; always kept inside the board area.
 */
function placeNear(el: HTMLElement, r: Rect) {
  const stage = el.parentElement!;
  const sw = stage.clientWidth;
  const sh = stage.clientHeight;
  const left = canvas.offsetLeft + originX + r.x * cell;
  const top = canvas.offsetTop + originY + r.y * cell;
  const right = left + r.w * cell;
  const bottom = top + r.h * cell;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const gap = 8;
  let x: number;
  let y: number;
  if (right + gap + w <= sw - 4) {
    x = right + gap;
    y = top;
  } else if (left - gap - w >= 4) {
    x = left - gap - w;
    y = top;
  } else {
    x = left;
    y = bottom + gap + h <= sh - 4 ? bottom + gap : top - gap - h;
  }
  x = Math.max(4, Math.min(sw - w - 4, x));
  y = Math.max(4, Math.min(sh - h - 4, y));
  el.style.left = `${Math.round(x)}px`;
  el.style.top = `${Math.round(y)}px`;
}

/** A production machine with a square footprint: it never turns, its ports set the outputs. */
function isSquareMachine(type: string): boolean {
  const { w, h } = dimsOf(data, type, 0);
  return hasOutputSides(data, type) && w === h;
}

/** Whether the arrows of the direction pad apply: belts, splitters, mergers and elevators. */
function hasFacing(type: string): boolean {
  const k = data.machines[type].kind;
  return k === 'conveyor' || k === 'splitter' || k === 'merger' || k === 'elevator';
}

sellBarEl.addEventListener('click', (ev) => {
  const what = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-sell]')?.dataset.sell;
  if (what === 'paste') confirmPaste();
  else if (what === 'confirm' && sellPending) sellArea(sellPending);
  else if (what === 'cancel') sellPending = null;
  else if (what === 'exit') setSellMode(false);
  else if (what === 'undo') act({ type: 'undoSell' });
  renderPanels(true);
});

let researchKey = '';

type ResearchState = 'done' | 'ready' | 'short' | 'locked';
function researchState(id: string): ResearchState {
  const r = data.research[id];
  if (game.researched.includes(id)) return 'done';
  const reached = !r.milestone || game.milestones.includes(r.milestone);
  if (!tierAllowed(game, researchTier(data, id)) || !reached || !r.requires.every((q) => game.researched.includes(q))) return 'locked';
  return game.rp >= r.cost ? 'ready' : 'short';
}

/** Research points a minute from the labs now running (base rate only). */
function labRpPerMin(): number {
  let n = 0;
  for (const e of Object.values(game.entities)) {
    const def = data.machines[e.type];
    if (def.kind === 'lab') n += labRates(data, def, e.level).rpPerMin;
  }
  return n;
}

/** The top-bar button: points in hand and how many research items can be bought now. */
function renderResearchButton() {
  if (mode.kind === 'level') return;
  $('#research-rp').textContent = `${Math.floor(game.rp).toLocaleString('en-US')} RP`;
  const n = Object.keys(data.research).filter((id) => researchState(id) === 'ready').length;
  const badge = $('#research-badge');
  badge.hidden = n === 0;
  badge.textContent = String(n);
  badge.title = t('researchReadyCount').replace('{n}', String(n));
}

function setResearchOpen(open: boolean) {
  researchOpen = open && mode.kind !== 'level';
  researchDlg.hidden = !researchOpen;
  researchBtn.classList.toggle('active', researchOpen);
  researchBtn.setAttribute('aria-expanded', String(researchOpen));
  if (researchOpen) {
    if (prodOpen) setProdOpen(false);
    researchBtn.classList.remove('news');
    editingOutput = false;
    researchKey = '';
    renderResearch();
    researchEl.querySelector<HTMLButtonElement>('.research-close')?.focus();
  }
}

/** What a research unlocks, as icons: machines first, then the products of new recipes. */
function unlocksHtml(id: string): string {
  const machines = Object.values(data.machines).filter((m) => m.research === id)
    .map((m) => `<button class="unlock" data-info="m:${m.id}" title="${esc(machineName(m.id))}" aria-label="${esc(machineName(m.id))}">${machineIconHtml(m.id, 26)}</button>`);
  const items = new Set<string>();
  for (const rec of Object.values(data.recipes)) if (rec.research === id) Object.keys(rec.outputs).forEach((it) => items.add(it));
  const products = [...items].map((it) => `<button class="unlock" data-info="i:${it}" title="${esc(itemName(it))}" aria-label="${esc(itemName(it))}">${itemIconHtml(it, 22)}</button>`);
  const r = data.research[id];
  const boosts = [
    ...(r.beltSpeed ? [`<span class="boost">${esc(machineName('conveyor'))} ×${r.beltSpeed}</span>`] : []),
    ...(r.machineSpeed ? [`<span class="boost">${t('allMachines')} ×${r.machineSpeed}</span>`] : []),
  ];
  const all = [...machines, ...products, ...boosts];
  return all.length ? `<div class="unlocks">${all.join('')}</div>` : '';
}

/** What a milestone opens: machines, floors and research, as small labelled chips. */
function milestoneUnlocksHtml(id: string, got: boolean): string {
  const chips = [
    ...Object.values(data.machines).filter((m) => m.milestone === id)
      .map((m) => `<button class="ms-chip" data-info="m:${m.id}">${machineIconHtml(m.id, 18)} ${esc(machineName(m.id))}</button>`),
    ...data.floors.filter((f) => f.milestone === id).map((f) => `<span class="ms-chip">▤ ${esc(floorName(f.id))}</span>`),
    ...Object.values(data.research).filter((r) => r.milestone === id)
      .map((r) => `<span class="ms-chip">⚗ ${esc(researchName(r.id))}</span>`),
  ];
  return chips.length ? `<div class="ms-unlocks"><span class="muted">${t(got ? 'unlockedLabel' : 'unlocksLabel')}</span>${chips.join('')}</div>` : '';
}

function renderResearch() {
  if (!researchOpen) return;
  const msIds = Object.keys(data.milestones).filter((id) => tierAllowed(game, milestoneTier(data, id)));
  const open = msIds.filter((id) => !game.milestones.includes(id));
  const key = `${getLang()}|${assistance()}|${game.rules.maxTier}|${Math.floor(game.rp)}|${game.researched.join(',')}|${game.milestones.join(',')}|${open.map(milestoneValue).join(',')}|${labRpPerMin()}`;
  if (key === researchKey) {
    if (researchInfo?.startsWith('i:')) refreshMarket(researchEl, researchInfo.slice(2));
    return;
  }
  researchKey = key;
  // Keep reached milestones visible so players can see what they unlocked.
  const goals = msIds.map((id) => {
    const got = game.milestones.includes(id);
    const p = milestoneProgress(game, data, id);
    const pct = got ? 100 : Math.min(100, Math.round((100 * p.value) / p.target));
    const value = got ? `<span class="ms-tag">✓ ${t('achieved')}</span>` : `<span>${milestoneValue(id)}</span>`;
    return `<div class="milestone ${got ? 'ms-done' : ''}"><div class="row"><strong>${got ? '' : `${LOCK_SVG} `}${esc(milestoneName(id))}</strong>${value}</div>
      <div class="bar"><span style="width:${pct}%"></span></div><p>${esc(milestoneDesc(id))}</p>${milestoneUnlocksHtml(id, got)}</div>`;
  }).join('');
  const msDone = msIds.filter((id) => game.milestones.includes(id)).length;
  const tiers = new Map<number, string[]>();
  for (const id of Object.keys(data.research)) {
    const tier = researchTier(data, id);
    if (!tierAllowed(game, tier)) continue;
    tiers.set(tier, [...(tiers.get(tier) ?? []), id]);
  }
  const label: Record<ResearchState, string> = { done: `✓ ${t('done')}`, ready: t('researchReady'), short: t('researchShort'), locked: t('researchLocked') };
  const cols = [...tiers.entries()].sort((a, b) => a[0] - b[0]).map(([tier, ids]) => {
    const floorMs = data.floors.find((f) => f.id === tier)?.milestone;
    const gate = floorMs && !game.milestones.includes(floorMs) ? `<span class="muted">${LOCK_SVG} ${esc(milestoneName(floorMs))}</span>` : '';
    const doneN = ids.filter((id) => game.researched.includes(id)).length;
    const cards = ids.map((id) => {
      const r = data.research[id];
      const st = researchState(id);
      const missing = [...r.requires.filter((q) => !game.researched.includes(q)).map((q) => researchName(q)),
        ...(r.milestone && !game.milestones.includes(r.milestone) ? [milestoneName(r.milestone)] : [])];
      const action = st === 'done' ? ''
        : `<button data-research="${id}" class="${st === 'ready' ? 'primary' : ''}" ${st === 'ready' ? '' : 'disabled'}>${t('researchDo')} · ${r.cost.toLocaleString('en-US')} RP</button>`;
      return `<article class="rs-card rs-${st}">
        <header><strong>${esc(researchName(id))}</strong><span class="rs-tag">${label[st]}</span></header>
        <p>${esc(researchDesc(id))}</p>
        ${unlocksHtml(id)}
        ${missing.length && st !== 'done' ? `<p class="rs-req">${t('requires')}: ${missing.map(esc).join(', ')}</p>` : ''}
        ${action ? `<footer>${action}</footer>` : ''}</article>`;
    }).join('');
    return `<section class="rs-col"><h3>${esc(tierName(tier))} · ${esc(floorName(tier))} <span class="muted">${doneN} / ${ids.length}</span> ${gate}</h3>${cards}</section>`;
  }).join('');
  const rate = labRpPerMin();
  // Keep the reader's place: the window is redrawn whenever points or progress change.
  const scroll = researchEl.querySelector('.rs-body')?.scrollTop ?? 0;
  researchEl.innerHTML = `<header class="rs-head">
      <h2 id="research-title">${t('research')}</h2>
      <div class="rs-points"><b>${Math.floor(game.rp).toLocaleString('en-US')}</b> RP${rate ? ` <span class="muted">+${rate} RP${t('perMin')} ${t('fromLabs')}</span>` : ''}</div>
      <button class="research-close" data-research-close aria-label="${t('close')}" title="${t('close')} (Esc)">×</button>
    </header>
    <div class="rs-body">
      ${goals ? `<section class="rs-goals"><h3>${t('milestones')} <span class="muted">${msDone} / ${msIds.length}</span></h3><div class="rs-goal-row">${goals}</div></section>` : ''}
      <div class="rs-cols">${cols}</div>
      <details class="rs-info"><summary>${t('researchHow')}</summary><p>${t('researchInfo')}</p></details>
    </div>
    <p class="rs-hint">${t('researchHint')}</p>
    <div class="rs-pop machine-card" role="dialog" hidden></div>`;
  const body = researchEl.querySelector<HTMLElement>('.rs-body')!;
  body.scrollTop = scroll;
  body.addEventListener('scroll', () => renderResearchInfo(), { passive: true });
  renderResearchInfo();
}

/** The icon whose details are open in the Research window ("m:<machine>" or "i:<item>"). */
let researchInfo: string | null = null;

/** Details of a machine: size, cost and what it does (the same text as the Build list). */
function machineInfoHtml(type: string): string {
  const def = data.machines[type];
  return `<div class="insp-head">${swatchHtml(type, 30)}<div><strong>${esc(machineName(type))}</strong>
      <div class="muted small">${t('size')} ${sizeLabel(type)} · ${money(machineCost(game, def))}${runCostLabel(def)}</div></div></div>
    ${frameHtml(t('whatItDoes'), specBody(type), 'about')}`;
}

/** Details of an item: price, how it is made and what uses it. */
function itemInfoHtml(item: string): string {
  const it = data.items[item];
  const rec = recipeFor(data, item);
  const m = rec ? machineFor(data, rec.id) : undefined;
  const ing = (r: Record<string, number>) => Object.entries(r).map(([i, n]) => `${itemIconHtml(i, 16)} ${n} ${esc(itemName(i))}`).join(' + ');
  const made = rec && m
    ? `<div class="recipe"><div>${ing(rec.inputs)} → ${ing(rec.outputs)}</div>
        <div class="muted">${machineIconHtml(m.id, 16)} ${esc(machineName(m.id))} · ${t('baseCycle').replace('{s}', qtyText(cycleSeconds(data, rec)))}</div></div>`
    : `<p>${esc(t('prodRaw').replace('{p}', money(it.buyPrice ?? it.price)))}</p>`;
  const users = Object.values(data.recipes).filter((r) => r.inputs[item]);
  const used = users.length
    ? users.map((r) => {
      const um = machineFor(data, r.id);
      return `<div>${Object.keys(r.outputs).map((o) => `${itemIconHtml(o, 16)} ${esc(itemName(o))}`).join(', ')}${um ? ` <span class="muted">(${esc(machineName(um.id))})</span>` : ''}</div>`;
    }).join('')
    : `<p class="muted">${t('infoSoldOnly')}</p>`;
  const product = it.kind === 'product';
  return `<div class="insp-head">${itemIconHtml(item, 30)}<strong>${esc(itemName(item))}</strong></div>
    <div data-live-market>${marketHtml(item)}</div>
    ${frameHtml(t('infoMadeBy'), made, 'about')}
    ${frameHtml(t('infoUsedIn'), used)}
    ${product ? `<button data-info-tree="${item}" class="small-btn">${t('infoOpenTree')}</button>` : ''}`;
}

function renderResearchInfo() {
  const pop = researchEl.querySelector<HTMLElement>('.rs-pop');
  if (!pop) return;
  const btn = researchInfo ? researchEl.querySelector<HTMLElement>(`[data-info="${researchInfo}"]`) : null;
  if (!researchInfo || !btn) {
    pop.hidden = true;
    return;
  }
  const [kind, id] = [researchInfo.slice(0, 1), researchInfo.slice(2)];
  pop.innerHTML = `<button class="rs-pop-close" data-info-close aria-label="${t('close')}" title="${t('close')} (Esc)">×</button>${kind === 'm' ? machineInfoHtml(id) : itemInfoHtml(id)}`;
  pop.hidden = false;
  researchEl.querySelectorAll('[data-info].on').forEach((el) => el.classList.remove('on'));
  btn.classList.add('on');
  // Beside the icon inside the window; on a narrow screen it sits at the bottom instead.
  if (window.matchMedia('(max-width: 700px)').matches) {
    pop.style.left = '';
    pop.style.top = '';
    return;
  }
  const win = researchEl.getBoundingClientRect();
  const a = btn.getBoundingClientRect();
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  let x = a.right + 8 - win.left;
  if (x + w > win.width - 8) x = a.left - 8 - w - win.left;
  x = Math.max(8, x);
  const y = Math.max(8, Math.min(win.height - h - 8, a.top - win.top));
  pop.style.left = `${Math.round(x)}px`;
  pop.style.top = `${Math.round(y)}px`;
}

researchBtn.addEventListener('click', () => setResearchOpen(!researchOpen));
researchDlg.addEventListener('click', (ev) => {
  const el = ev.target as HTMLElement;
  // A click on the dimmed area around the window, or on ×, closes it.
  if (el === researchDlg || el.closest('[data-research-close]')) {
    setResearchOpen(false);
    return;
  }
  const tree = el.closest<HTMLButtonElement>('button[data-info-tree]');
  if (tree) {
    prodItem = tree.dataset.infoTree!;
    researchInfo = null;
    setProdOpen(true);
    return;
  }
  const info = el.closest<HTMLElement>('[data-info]');
  if (info || el.closest('[data-info-close]') || !el.closest('.rs-pop')) {
    // An icon opens its details (again to close); a click anywhere else closes them.
    const next = info ? info.dataset.info! : null;
    const changed = next !== researchInfo || !info;
    researchInfo = info && next !== researchInfo ? next : null;
    if (changed || info) renderResearchInfo();
    if (info) return;
  }
  const rb = el.closest<HTMLButtonElement>('button[data-research]');
  if (rb && act({ type: 'research', node: rb.dataset.research! })) {
    toast(`${t('researched')}: ${researchName(rb.dataset.research!)}`);
    renderPalette();
    renderResearchButton();
    renderResearch();
  }
});

// ---------- production tree ----------
// A reference of every product's bill of materials across the tiers. Locked items stay listed,
// greyed, with the research that unlocks them, so students can plan ahead.

let prodItem: string | null = null;
let prodKey = '';

const qtyText = (n: number) => (Math.round(n * 100) / 100).toLocaleString('en-US');
/** Dollars with cents when the amount is not whole, such as $2.67 for 1.33 units at $2. */
const moneyExact = (n: number) => (Math.abs(n - Math.round(n)) < 0.005 ? money(n)
  : (n < 0 ? '-' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const secText = (n: number) => `${qtyText(n)} ${t('sec')}`;

/** The research an item still needs before it can be made, if any. */
function itemLock(item: string): string | undefined {
  if (game.rules.allowed) return undefined;
  const r = recipeFor(data, item)?.research;
  return r && !isUnlocked(game, r) ? r : undefined;
}

function prodProducts(): string[] {
  return Object.values(data.items).filter((i) => i.kind === 'product' && tierAllowed(game, i.tier ?? 1)).map((i) => i.id);
}

function setProdOpen(open: boolean) {
  prodOpen = open && mode.kind !== 'level';
  prodDlg.hidden = !prodOpen;
  prodBtn.classList.toggle('active', prodOpen);
  prodBtn.setAttribute('aria-expanded', String(prodOpen));
  if (prodOpen) {
    if (researchOpen) setResearchOpen(false);
    editingOutput = false;
    const products = prodProducts();
    if (!prodItem || !products.includes(prodItem)) prodItem = products.find((id) => !itemLock(id)) ?? products[0];
    prodKey = '';
    renderProd();
    prodEl.querySelector<HTMLButtonElement>('.research-close')?.focus();
  }
}

/** One node of the tree: the item, how many go into its parent, and how it is made. */
function prodNodeHtml(item: string, qty: number | null, depth: number): string {
  const it = data.items[item];
  const rec = recipeFor(data, item);
  const lock = itemLock(item);
  const qtyHtml = qty === null ? '' : `<span class="pt-qty">×${qtyText(qty)}</span>`;
  let how: string;
  if (rec) {
    const m = machineFor(data, rec.id);
    const out = rec.outputs[item];
    how = `${m ? `${machineIconHtml(m.id, 16)} ${esc(machineName(m.id))} · ` : ''}${t('baseCycle').replace('{s}', qtyText(cycleSeconds(data, rec)))}${out > 1 ? ` · ${t('prodGives').replace('{n}', String(out))}` : ''}`;
  } else how = esc(t('prodRaw').replace('{p}', money(it.buyPrice ?? it.price)));
  const row = `<span class="pt-row${lock ? ' pt-locked' : ''}">${qtyHtml}${itemIconHtml(item, 20)}<b>${esc(itemName(item))}</b>
    <span class="pt-how">${how}</span>${lock ? `<span class="pt-lock">${LOCK_SVG} ${esc(researchName(lock))}</span>` : ''}</span>`;
  if (!rec) return `<li class="pt-leaf">${row}</li>`;
  const kids = Object.entries(rec.inputs).map(([inp, n]) => prodNodeHtml(inp, n / rec.outputs[item], depth + 1)).join('');
  return `<li><details ${depth < 3 ? 'open' : ''}><summary>${row}</summary><ul>${kids}</ul></details></li>`;
}

function renderProd() {
  if (!prodOpen || !prodItem) return;
  const key = `${getLang()}|${assistance()}|${game.rules.maxTier}|${game.researched.join(',')}|${prodItem}`;
  if (key === prodKey) {
    refreshMarket(prodEl, prodItem);
    return;
  }
  prodKey = key;
  const byTier = new Map<number, string[]>();
  for (const id of prodProducts()) {
    const tier = data.items[id].tier ?? 1;
    byTier.set(tier, [...(byTier.get(tier) ?? []), id]);
  }
  const list = [...byTier.entries()].sort((a, b) => a[0] - b[0]).map(([tier, ids]) => `<section class="pt-group"><h3>${esc(tierName(tier))}</h3>
    ${ids.map((id) => `<button class="pt-pick${id === prodItem ? ' active' : ''}${itemLock(id) ? ' pt-locked' : ''}" data-prod="${id}" aria-pressed="${id === prodItem}">
      ${itemIconHtml(id, 22)}<span>${esc(itemName(id))}</span><span class="pt-price">${itemLock(id) ? LOCK_SVG + ' ' : ''}${money(data.items[id].price)}</span></button>`).join('')}</section>`).join('');

  const id = prodItem;
  const it = data.items[id];
  const rec = recipeFor(data, id);
  const m = rec ? machineFor(data, rec.id) : undefined;
  const lock = itemLock(id);
  const b = bomTotals(data, id);
  const rows = [...b.parts, ...b.raws].map((l) => {
    const made = l.machine
      ? `${machineIconHtml(l.machine, 16)} ${esc(machineName(l.machine))}`
      : `<span class="muted">${esc(t('prodRawShort'))} · ${moneyExact((data.items[l.item].buyPrice ?? 0) * l.qty)}</span>`;
    return `<tr class="${itemLock(l.item) ? 'pt-locked' : ''}"><td>${itemIconHtml(l.item, 16)} ${esc(itemName(l.item))}</td><td class="num">${qtyText(l.qty)}</td><td>${made}</td><td class="num">${l.machineSec !== undefined ? secText(l.machineSec) : ''}</td></tr>`;
  }).join('');
  const byMachine = Object.entries(b.machineSec).sort((x, y) => y[1] - x[1])
    .map(([mid, sec]) => `<span class="ms-chip">${machineIconHtml(mid, 18)} ${esc(machineName(mid))} <b>${secText(sec)}</b></span>`).join('');
  const detail = `<div class="pt-head">
      ${itemIconHtml(id, 44)}
      <div><h3 class="pt-title">${esc(itemName(id))}</h3>
        <div data-live-market>${marketHtml(id)}</div>
        <div class="pt-facts">${rec && m ? `<span>${t('prodFinal')}: ${machineIconHtml(m.id, 16)} <b>${esc(machineName(m.id))}</b> · ${t('baseCycle').replace('{s}', qtyText(cycleSeconds(data, rec)))}</span>` : ''}</div>
        ${lock ? `<p class="pt-lock">${LOCK_SVG} ${esc(t('prodNeeds').replace('{r}', researchName(lock)))}</p>` : ''}
      </div>
    </div>
    <p class="pt-note">${t(assistance() === 'guided' ? 'marketPacing' : 'marketData')}</p>
    <section><h3 class="pt-sub">${t('prodTreeHead')}<span class="pt-tools"><button data-prod-expand="1">${t('expandAll')}</button><button data-prod-expand="0">${t('collapseAll')}</button></span></h3>
      <ul class="pt-tree">${prodNodeHtml(id, null, 0)}</ul></section>
    ${assistance() === 'guided' ? `<section><h3 class="pt-sub">${t('prodTotalsHead')}</h3>
      <div class="pt-table-wrap"><table class="pt-table"><thead><tr><th>${t('prodItem')}</th><th class="num">${t('prodQty')}</th><th>${t('prodMadeOn')}</th><th class="num">${t('prodMachineTime')}</th></tr></thead><tbody>${rows}</tbody></table></div>
      <dl class="pt-money"><dt>${t('prodRawCost')}</dt><dd>${moneyExact(b.rawCost)}</dd><dt>${t('prodSalePrice')}</dt><dd>${money(it.price)}</dd><dt>${t('prodMargin')}</dt><dd><b>${moneyExact(it.price - b.rawCost)}</b></dd></dl>
    </section>
    <section><h3 class="pt-sub">${t('prodByMachine')}</h3><div class="pt-chips">${byMachine}</div>
      <p class="pt-note">${t('prodNote')}</p></section>` : ''}`;
  prodEl.innerHTML = `<header class="rs-head">
      <h2 id="prod-title">${t('prodTree')}</h2>
      <p class="pt-intro muted">${t('prodIntro')}</p>
      <button class="research-close" data-prod-close aria-label="${t('close')}" title="${t('close')} (Esc)">×</button>
    </header>
    <div class="pt-body"><nav class="pt-list" aria-label="${t('prodTree')}">${list}</nav><div class="pt-detail">${detail}</div></div>
    <p class="rs-hint">${t('prodHint')}</p>`;
}

prodBtn.addEventListener('click', () => setProdOpen(!prodOpen));
prodDlg.addEventListener('click', (ev) => {
  const el = ev.target as HTMLElement;
  // A click on the dimmed area around the window, or on ×, closes it.
  if (el === prodDlg || el.closest('[data-prod-close]')) {
    setProdOpen(false);
    return;
  }
  const pick = el.closest<HTMLButtonElement>('button[data-prod]');
  if (pick) {
    prodItem = pick.dataset.prod!;
    renderProd();
    // On a phone the list sits above the detail: bring the detail into view.
    if (window.matchMedia('(max-width: 700px)').matches) prodEl.querySelector('.pt-detail')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return;
  }
  const ex = el.closest<HTMLButtonElement>('button[data-prod-expand]');
  if (ex) prodEl.querySelectorAll<HTMLDetailsElement>('.pt-tree details').forEach((d) => (d.open = ex.dataset.prodExpand === '1'));
});

// One delegated handler for every panel button.
quickEl.addEventListener('click', handlePanelClick);
$('#side-panel').addEventListener('click', handlePanelClick);
function handlePanelClick(ev: MouseEvent) {
  const el = ev.target as HTMLElement;
  const guide = el.closest<HTMLButtonElement>('button[data-station-status], button[data-heat]');
  if (guide && assistance() === 'guided') {
    pointerDownInPanel = false;
    const { stationStatus, heat } = guide.dataset;
    if (stationStatus) {
      const e = nextStation(game, stationStatus, selected ? getEntity(game, selected.x, selected.y) : undefined);
      if (e) locate(e);
    } else if (heat === 'off' || heat === 'utilisation' || heat === 'congestion') {
      heatMode = heat;
      renderPanels(true);
    }
    return;
  }
  const cb = el.closest<HTMLButtonElement>('button[data-complete]');
  if (cb && mode.kind === 'compete') {
    pointerDownInPanel = false;
    mode.net.send({ t: 'teamComplete', complete: cb.dataset.complete === '1' });
    return;
  }
  const tb = el.closest<HTMLButtonElement>('button[data-team]');
  if (tb && mode.kind === 'compete') {
    const team = tb.dataset.team!;
    pointerDownInPanel = false;
    mode.net.send({ t: 'pickTeam', team: mode.room?.yourTeam === team ? null : team });
    return;
  }
  const pb = el.closest<HTMLButtonElement>('button[data-port]');
  if (pb && selected) {
    const se = getEntity(game, selected.x, selected.y);
    if (!se) return;
    const ports = portMask(data, se) ^ Number(pb.dataset.port);
    pointerDownInPanel = false;
    if (ports === 0) toast(t('oneSideNeeded'));
    else act({ type: 'setPorts', x: se.x, y: se.y, ports });
    renderPanels(true);
    return;
  }
  const b = el.closest<HTMLButtonElement>('button[data-act]');
  if (!b) return;
  const what = b.dataset.act;
  if (what === 'hint' && mode.kind === 'level') {
    mode.hints = Math.min(mode.level.hints.length, mode.hints + 1);
    pointerDownInPanel = false;
    renderPanels(true);
    return;
  }
  if (what === 'leave') {
    showMenu();
    return;
  }
  if (what === 'buy-zone' && selectedZone) {
    pointerDownInPanel = false;
    if (act({ type: 'buyZone', zone: selectedZone })) selectedZone = null;
    renderPanels(true);
    return;
  }
  if (what === 'restart' && mode.kind === 'level') {
    startLevel(mode.level);
    return;
  }
  const e = selected ? getEntity(game, selected.x, selected.y) : undefined;
  if (!e) return;
  const { x, y } = e;
  pointerDownInPanel = false;
  if (ev.currentTarget === quickEl && e.id !== quickMachineId) return;
  if (what === 'quick-sale' && isBelt(e)) {
    sellBelts({ x, y, w: 1, h: 1 });
  } else if (what === 'quick-sale' || what === 'cancel-quick-sale') {
    quickSelling = what === 'quick-sale';
    editingOutput = false;
    renderPanels(true);
  } else if (what === 'confirm-quick-sale' && quickSelling) {
    sellOne(e);
  } else if (what === 'edit-output') {
    editingOutput = !editingOutput;
    renderPanels(true);
  } else if (what === 'deselect') {
    selected = null;
    editingOutput = false;
    renderPanels(true);
  } else if (what === 'direction') {
    for (let i = 0; i < 3 && e.dir !== Number(b.dataset.dir); i++) {
      if (!act({ type: 'rotate', x, y })) break;
    }
  } else if (what === 'copy') {
    const category = data.machines[e.type].category;
    if (category) buildTab = category;
    pickTool(e.type, false);
    if (!isSquareMachine(e.type)) toolDir = e.dir;
    renderPalette();
  } else if (what === 'ports-auto') act({ type: 'setPorts', x, y, ports: null });
  else if (what === 'six-sigma') act({ type: 'sixSigma', x, y });
  else if (what === 'upgrade') act({ type: 'upgrade', x, y });
  else if (what === 'power') act({ type: 'setPower', x, y, on: e.off });
  else if (what === 'remove') {
    const asking = sellConfirm && sellConfirm.x === x && sellConfirm.y === y && performance.now() < sellConfirm.until;
    if (e.spent >= CONFIRM_SELL_AT && !asking) {
      sellConfirm = { x, y, until: performance.now() + 3000 };
      renderPanels(true);
      window.setTimeout(() => renderPanels(true), 3050);
    } else sellOne(e);
  }
}

inspectorEl.addEventListener('submit', (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !form.hasAttribute('data-batch')) return;
  event.preventDefault();
  const fields = new FormData(form);
  const station = stationTarget(fields);
  if (!station) return;
  const clear = (event.submitter as HTMLButtonElement | null)?.value === 'clear';
  const size = clear ? 0 : Number(fields.get('size'));
  const intervalSec = clear ? 0 : Number(fields.get('intervalSec'));
  (document.activeElement as HTMLElement | null)?.blur();
  pointerDownInPanel = false;
  if (!act({ type: 'setBatch', ...station, size, intervalSec })) {
    form.querySelector('.form-error')!.textContent = toastEl.textContent;
  }
});

$('#side-panel').addEventListener('input', (ev) => {
  const el = ev.target as HTMLInputElement;
  if (el.id !== 'rate-range') return;
  const out = document.getElementById('rate-out');
  if (out) out.textContent = rateLabel(Number(el.value), Number(el.dataset.capacity));
});

$('#side-panel').addEventListener('change', (ev) => {
  const el = ev.target as HTMLSelectElement;
  const e = selected ? getEntity(game, selected.x, selected.y) : undefined;
  if (!e) return;
  if (el.closest('[data-batch]')) return;
  if (el.id === 'dock-market-item') dockMarketItem = el.value;
  if (el.id === 'recipe-select') act({ type: 'setRecipe', x: e.x, y: e.y, recipe: el.value });
  if (el.id === 'purchase-select') act({ type: 'setPurchase', x: e.x, y: e.y, item: el.value || null });
  if (el.id === 'buffer-select') act({ type: 'setBufferCap', x: e.x, y: e.y, cap: el.value ? Number(el.value) : null });
  if (el.id === 'route-select') act({ type: 'setRoute', x: e.x, y: e.y, mode: el.value as Entity['mode'] });
  if (el.id === 'filter-select') act({ type: 'setRoute', x: e.x, y: e.y, mode: e.mode, filter: el.value || null });
  if (el.id === 'rate-range') {
    // At the top of the range the extractor runs at full capacity, which also follows later upgrades.
    const v = Number(el.value);
    const cap = Number((el as unknown as HTMLInputElement).max);
    act({ type: 'setRate', x: e.x, y: e.y, perMin: v >= cap ? null : v });
  }
  el.blur();
  renderPanels(true);
});

// ---------- canvas ----------

let cell = 32;
let originX = 0;
let originY = 0;

function resize() {
  const r = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(r.width * dpr);
  canvas.height = Math.round(r.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  // Only the floor on screen is drawn. The camera keeps cells large enough to tap and lets the
  // player slide (pan) and zoom around a floor larger than the screen.
  const band = viewBand();
  fitCell = Math.max(6, Math.floor(Math.min(r.width / band.width, r.height / band.height)));
  const key = `${band.y0}|${band.width}|${band.height}`;
  if (key !== camBandKey) {
    camBandKey = key;
    viewCell = null;
    centreOnOpenFloor();
  }
  applyCamera();
}

// ---------- camera: pan and zoom ----------

/** Smallest comfortable cell when the whole floor does not fit; below it the view pans instead. */
const DEFAULT_CELL = 26;
const MAX_CELL = 72;
/** Cell size that shows the whole floor. */
let fitCell = 12;
/** Cell size the player zoomed to; null follows the default. */
let viewCell: number | null = null;
/** Grid point (in cells, from the floor's top-left) shown at the centre of the board. */
let camCx = 0;
let camCy = 0;
let camBandKey = '';

/** Start the view on the part of the floor the player can build on (areas not bought are left aside). */
function centreOnOpenFloor() {
  const band = viewBand();
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let y = band.y0; y < band.y0 + band.height; y++) {
    for (let x = 0; x < band.width; x++) {
      const i = y * game.width + x;
      if (game.terrain[i] === 'void' || game.locked[i]) continue;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
  }
  camCx = Number.isFinite(x0) ? (x0 + x1 + 1) / 2 : band.width / 2;
  camCy = Number.isFinite(y0) ? (y0 + y1 + 1) / 2 - band.y0 : band.height / 2;
}

function applyCamera() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const band = viewBand();
  const min = Math.min(fitCell, DEFAULT_CELL);
  cell = Math.round(Math.min(MAX_CELL, Math.max(min, viewCell ?? Math.max(fitCell, DEFAULT_CELL))));
  // A floor smaller than the board stays centred; a larger one may move until its edge plus a margin.
  const clampC = (c: number, n: number, span: number) => {
    if (n * cell <= span) return n / 2;
    const half = span / 2 / cell;
    const m = 24 / cell;
    return Math.min(n - half + m, Math.max(half - m, c));
  };
  camCx = clampC(camCx, band.width, w);
  camCy = clampC(camCy, band.height, h);
  originX = Math.round(w / 2 - camCx * cell);
  originY = Math.round(h / 2 - camCy * cell) - band.y0 * cell;
  viewCtlEl.querySelector<HTMLButtonElement>('[data-view="in"]')!.disabled = cell >= MAX_CELL;
  viewCtlEl.querySelector<HTMLButtonElement>('[data-view="out"]')!.disabled = cell <= min;
  // Keep a pending sale confirmation beside its selection.
  sellBarKey = '';
}

function panBy(dx: number, dy: number) {
  camCx -= dx / cell;
  camCy -= dy / cell;
  applyCamera();
}

/** Zoom by a factor, keeping the grid point under (px, py) (board pixels) in place. */
function zoomAt(px: number, py: number, factor: number) {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const gx = camCx + (px - w / 2) / cell;
  const gy = camCy + (py - h / 2) / cell;
  viewCell = Math.min(MAX_CELL, Math.max(Math.min(fitCell, DEFAULT_CELL), cell * factor));
  const next = Math.round(viewCell);
  camCx = gx - (px - w / 2) / next;
  camCy = gy - (py - h / 2) / next;
  applyCamera();
}

function zoomFit() {
  const band = viewBand();
  viewCell = fitCell;
  camCx = band.width / 2;
  camCy = band.height / 2;
  applyCamera();
}

viewCtlEl.addEventListener('click', (ev) => {
  const v = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-view]')?.dataset.view;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (v === 'in') zoomAt(w / 2, h / 2, 1.25);
  else if (v === 'out') zoomAt(w / 2, h / 2, 0.8);
  else if (v === 'fit') zoomFit();
});
canvas.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  const r = canvas.getBoundingClientRect();
  // Ctrl/pinch on a touchpad and the mouse wheel zoom; a sideways touchpad swipe pans.
  if (!ev.ctrlKey && Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) panBy(-ev.deltaX, -ev.deltaY);
  else zoomAt(ev.clientX - r.left, ev.clientY - r.top, Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015)));
}, { passive: false });

function cellAt(ev: { clientX: number; clientY: number }): { x: number; y: number } | null {
  const r = canvas.getBoundingClientRect();
  const x = Math.floor((ev.clientX - r.left - originX) / cell);
  const y = Math.floor((ev.clientY - r.top - originY) / cell);
  const band = viewBand();
  return x >= 0 && x < band.width && y >= band.y0 && y < band.y0 + band.height ? { x, y } : null;
}

const cssCache = new Map<string, string>();
const css = (name: string) => {
  let v = cssCache.get(name);
  if (v === undefined) {
    v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    cssCache.set(name, v);
  }
  return v;
};
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => cssCache.clear());

function drawArrow(cx: number, cy: number, dir: Dir, size: number, color: string) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((dir * Math.PI) / 2);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(size, 0);
  ctx.lineTo(-size * 0.6, -size * 0.75);
  ctx.lineTo(-size * 0.6, size * 0.75);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawImage(img: HTMLImageElement | null, cx: number, cy: number, width: number, height = width) {
  if (img && img.complete && img.naturalWidth) ctx.drawImage(img, cx - width / 2, cy - height / 2, width, height);
}

// ---------- animation ----------
// Animation is drawing only: it reads the simulation state and never changes it, so the
// browser and the competition server stay in agreement.

/** Fraction of the way to the next simulation tick (0 to 1), for smooth movement. */
let renderFrac = 0;
/** Shared belt-surface phase, advanced only while the visible factory is running. */
let beltPhase = 0;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
/** Tick at which each belt's item started waiting, by entity id. */
const waitingSince = new Map<number, number>();
/** A belt counts as jammed after its item has waited this many ticks. */
const JAM_TICKS = 10;

function beltSpeedNow(): number {
  let m = 1;
  for (const r of game.researched) m *= data.research[r]?.beltSpeed ?? 1;
  return m;
}

function advanceBeltAnimation(dt: number) {
  if (overlayOpen || document.hidden || reducedMotion.matches) return;
  const rate = mode.kind === 'compete' ? Number(mode.room?.status === 'running' && mode.room.pausedAt === undefined) : speed;
  beltPhase = (beltPhase + dt * rate * data.tickRate * beltSpeedNow() / (data.beltTicks * 2)) % 1;
}

/** Track belt items that cannot move on, once per simulation tick. */
let jamCheckedTick = -1;
function updateJams() {
  if (jamCheckedTick === game.tick) return;
  jamCheckedTick = game.tick;
  const seen = new Set<number>();
  for (const k in game.entities) {
    const e = game.entities[k];
    if (e.type !== 'conveyor' || !e.belt || e.belt.progress < data.beltTicks) continue;
    seen.add(e.id);
    if (!waitingSince.has(e.id)) waitingSince.set(e.id, game.tick);
  }
  for (const id of waitingSince.keys()) if (!seen.has(id)) waitingSince.delete(id);
}

const isJammed = (e: Entity) => {
  const since = waitingSince.get(e.id);
  return since !== undefined && game.tick - since >= JAM_TICKS;
};

/** True when entity n delivers into cell (x, y). */
function feedsInto(n: Entity, x: number, y: number): boolean {
  const kind = data.machines[n.type].kind;
  const hit = (c: { x: number; y: number }) => c.x === x && c.y === y;
  const next = (d: Dir) => ({ x: n.x + DX[d], y: n.y + DY[d] });
  if (kind === 'conveyor' || kind === 'merger') return hit(next(n.dir));
  if (kind === 'elevator') return hit(entityFront(data, n));
  if (kind === 'splitter') return [n.dir, (n.dir + 1) % 4, (n.dir + 3) % 4].some((d) => hit(next(d as Dir)));
  if (hasOutputSides(data, n.type)) return outputPorts(game, data, n).some(hit);
  return false;
}

/** Physical input edges that can actually deliver to this belt. */
function beltInputs(e: Entity): number {
  let inputs = 0;
  for (let travel = 0; travel < 4; travel++) {
    if (travel === (e.dir + 2) % 4) continue;
    const n = getEntity(game, e.x - DX[travel], e.y - DY[travel]);
    if (n && n !== e && feedsInto(n, e.x, e.y)) inputs |= 1 << ((travel + 2) % 4);
  }
  return inputs;
}

function beltOutputConnected(e: Entity, n: Entity | undefined): boolean {
  if (!n || n === e) return false;
  const kind = data.machines[n.type].kind;
  if (kind === 'conveyor' || kind === 'elevator' || kind === 'merger') return e.dir !== (n.dir + 2) % 4;
  return kind !== 'extractor' && kind !== 'purchaser';
}

/** Each turn rounds towards a cardinal port unless the adjoining turn shares its slope. */
function diagonalJoins(e: Entity, input: Dir): number {
  const previous = getEntity(game, e.x + DX[input], e.y + DY[input]);
  const next = getEntity(game, e.x + DX[e.dir], e.y + DY[e.dir]);
  const previousContinues = previous?.type === 'conveyor' &&
    cornerSide(beltInputs(previous), previous.dir) === (e.dir + 2) % 4;
  const nextContinues = next?.type === 'conveyor' && next.dir === (input + 2) % 4 &&
    cornerSide(beltInputs(next), next.dir) === (e.dir + 2) % 4;
  return (previousContinues ? DIAGONAL_IN : 0) | (nextContinues ? DIAGONAL_OUT : 0);
}

/** The terminal conveyor of a diagonal can deliver directly into the machine. */
function beltEntersMachine(e: Entity): boolean {
  const receiver = getEntity(game, e.x + DX[e.dir], e.y + DY[e.dir]);
  return receiver?.type !== 'conveyor' && beltOutputConnected(e, receiver);
}

function beltApproachesMachine(e: Entity): boolean {
  const end = getEntity(game, e.x + DX[e.dir], e.y + DY[e.dir]);
  return end?.type === 'conveyor' && beltEntersMachine(end);
}

function beltBend(input: Dir, output: Dir): -1 | 1 {
  return output === (input + 3) % 4 ? 1 : -1;
}

/** Share the curve across the seam between a slope and an ordinary straight belt. */
function beltBends(e: Entity, inputs: number, input: Dir | null, joins: number): BeltBends | undefined {
  const rear = ((e.dir + 2) % 4) as Dir;
  if (input === null && inputs !== 0 && inputs !== (1 << rear)) return;
  if (input !== null && (joins === 0 || joins === (DIAGONAL_IN | DIAGONAL_OUT))) return;

  const entrySide = input ?? rear;
  const previous = inputs ? getEntity(game, e.x + DX[entrySide], e.y + DY[entrySide]) : undefined;
  const next = getEntity(game, e.x + DX[e.dir], e.y + DY[e.dir]);

  function isStraight(belt: Entity | undefined, direction: Dir): boolean {
    if (belt?.type !== 'conveyor' || belt.dir !== direction) return false;
    const mask = beltInputs(belt);
    return mask === 0 || mask === (1 << ((direction + 2) % 4));
  }

  if (input !== null) {
    const bend = beltBend(input, e.dir);
    const entry = !(joins & DIAGONAL_IN) && isStraight(previous, ((input + 2) % 4) as Dir) ? bend : 0;
    const exit = !(joins & DIAGONAL_OUT) && isStraight(next, e.dir) ? bend : 0;
    if (entry || exit) return [entry, exit];
    return;
  }

  const previousInput = previous?.type === 'conveyor' && previous.dir === e.dir
    ? cornerSide(beltInputs(previous), previous.dir) : null;
  const entry = previous && previousInput !== null && (diagonalJoins(previous, previousInput) & DIAGONAL_IN)
    ? beltBend(previousInput, previous.dir) : 0;
  let exit: -1 | 0 | 1 = 0;
  if (next?.type === 'conveyor' && next.dir !== e.dir && cornerSide(beltInputs(next), next.dir) === rear) {
    const nextJoins = diagonalJoins(next, rear);
    if ((nextJoins & DIAGONAL_OUT) && !(nextJoins === DIAGONAL_OUT && beltApproachesMachine(next))) {
      exit = beltBend(rear, next.dir);
    }
  }
  if (entry || exit) return [entry, exit];
}

/** Low-contrast chevrons show the belt direction beneath moving cargo. */
function drawBeltChevron() {
  ctx.strokeStyle = css('--belt-ink');
  ctx.lineWidth = Math.max(1, cell * 0.045);
  ctx.beginPath();
  ctx.moveTo(-cell * 0.12, -cell * 0.22);
  ctx.lineTo(cell * 0.08, 0);
  ctx.lineTo(-cell * 0.12, cell * 0.22);
  ctx.stroke();
}

function drawConveyor(e: Entity): BeltTile {
  const px = originX + e.x * cell;
  const py = originY + e.y * cell;
  const inputs = beltInputs(e);
  const input = cornerSide(inputs, e.dir);
  const joins = input === null ? 0 : diagonalJoins(e, input);
  const next = getEntity(game, e.x + DX[e.dir], e.y + DY[e.dir]);
  const connected = beltOutputConnected(e, next);
  const machineExit = input !== null && joins === DIAGONAL_IN && next?.type !== 'conveyor' && connected;
  let machineCurve: MachineBeltCurve | undefined;
  if (machineExit) {
    const approach = getEntity(game, e.x + DX[input], e.y + DY[input]);
    const rear = ((e.dir + 2) % 4) as Dir;
    machineCurve = approach && (diagonalJoins(approach, rear) & DIAGONAL_IN) ? 'shared-exit' : 'quarter';
  } else if (next?.type === 'conveyor' && (joins & DIAGONAL_OUT) && beltEntersMachine(next)) {
    machineCurve = joins & DIAGONAL_IN ? 'shared-entry' : 'quarter';
  }
  const bends = machineCurve ? undefined : beltBends(e, inputs, input, joins);
  const paper = css('--belt-paper'), rail = css('--belt-rail');
  const jammed = isJammed(e);
  const tile = beltTile(cell, inputs, e.dir, connected, paper, rail, jammed, joins, bends, machineCurve);
  ctx.drawImage(tile.canvas, px, py, cell, cell);
  if (connected && next?.type !== 'conveyor') drawBeltMouth(px, py, e.dir, paper, rail, jammed);
  for (let d = 0; d < 4; d++) {
    if (!(inputs & (1 << d))) continue;
    const source = getEntity(game, e.x + DX[d], e.y + DY[d]);
    if (source && source.type !== 'conveyor') drawBeltMouth(px, py, d as Dir, paper, rail, jammed);
  }
  ctx.save();
  ctx.translate(px, py);
  if (tile.straight) {
    ctx.beginPath();
    const side = cell * (0.5 - BELT_PAPER_HALF_WIDTH);
    const width = cell * BELT_PAPER_HALF_WIDTH * 2;
    if (e.dir % 2 === 0) ctx.rect(0, side, cell, width);
    else ctx.rect(side, 0, width, cell);
    ctx.clip();
  } else {
    if (tile.turn) {
      ctx.beginPath();
      ctx.rect(0, 0, cell, cell);
      ctx.clip();
    }
    ctx.clip(tile.clip);
  }
  ctx.globalAlpha *= 0.55;
  const phase = reducedMotion.matches ? 0.5 : beltPhase;
  for (const offset of [-1, 0, 1]) {
    const t = phase + offset;
    ctx.save();
    if (tile.turn) {
      const p = tile.turn.at(t);
      ctx.translate(p.x, p.y);
      ctx.rotate(p.a);
    } else {
      ctx.translate(cell / 2 + DX[e.dir] * (t - 0.5) * cell, cell / 2 + DY[e.dir] * (t - 0.5) * cell);
      ctx.rotate(e.dir * Math.PI / 2);
    }
    drawBeltChevron();
    ctx.restore();
  }
  ctx.restore();
  return tile;
}

/** Bridge from the square belt opening to the inset machine face. */
function drawBeltMouth(x: number, y: number, dir: Dir, paper: string, rail: string, jammed: boolean) {
  ctx.save();
  ctx.translate(x + (1 + DX[dir]) * cell / 2, y + (1 + DY[dir]) * cell / 2);
  ctx.rotate(dir * Math.PI / 2);
  const railHalf = cell * BELT_RAIL_HALF_WIDTH;
  const paperHalf = cell * BELT_PAPER_HALF_WIDTH;
  ctx.fillStyle = rail;
  ctx.fillRect(-0.5, -railHalf, 3, railHalf * 2);
  ctx.fillStyle = paper;
  ctx.fillRect(-0.5, -paperHalf, 3, paperHalf * 2);
  if (jammed) {
    ctx.fillStyle = 'rgba(200,70,61,0.35)';
    ctx.fillRect(-0.5, -paperHalf, 3, paperHalf * 2);
  }
  ctx.restore();
}

/** Cargo is drawn after every belt surface, so neighbouring surfaces cannot cover it. */
function drawConveyorItem(e: Entity, bs: number, tile: BeltTile) {
  if (!e.belt) return;
  const fraction = beltFraction(e, bs);
  const p = beltItemPosition(fraction, e.dir, cell, tile.turn, e.belt.progress >= data.beltTicks, tile.centerStart);
  drawBeltItem(e, originX + e.x * cell + p.x, originY + e.y * cell + p.y);
}

/** How far the item on a belt has travelled across its cell (0 to 1), between simulation ticks too. */
function beltFraction(e: Entity, bs: number): number {
  // With reduced motion, show the item in its current cell until it transfers.
  if (reducedMotion.matches) return 0.5;
  const b = e.belt!;
  const moving = b.progress < data.beltTicks;
  const prog = moving ? Math.min(data.beltTicks, b.progress + renderFrac * bs) : data.beltTicks;
  return prog / data.beltTicks;
}

function drawBeltItem(e: Entity, ix: number, iy: number) {
  const u = e.belt!;
  ctx.fillStyle = 'rgba(55,65,75,0.13)';
  ctx.beginPath();
  ctx.ellipse(ix + 1, iy + cell * 0.22, cell * 0.24, cell * 0.08, 0, 0, Math.PI * 2);
  ctx.fill();
  drawImage(itemIcon(u.item, cell * 0.72), ix, iy, cell * 0.72);
  if (u.defect) {
    ctx.fillStyle = css('--bad');
    ctx.beginPath();
    ctx.arc(ix + cell * 0.22, iy - cell * 0.22, Math.max(2, cell * 0.08), 0, Math.PI * 2);
    ctx.fill();
  }
}

/** Small stock indicators: input items waiting inside a machine, and finished items waiting to leave. */
function drawStock(e: Entity, px: number, py: number, pw: number, ph: number) {
  const icon = Math.max(9, cell * 0.3);
  const font = `700 ${Math.max(8, cell * 0.2)}px system-ui, sans-serif`;
  ctx.font = font;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  let x = px + 5;
  const y = py + ph - icon / 2 - 5;
  const counts: [string, number][] = [];
  for (const item in e.inBuf) {
    const n = e.inBuf[item].length;
    if (n > 0) counts.push([item === 'any' ? e.inBuf[item][0].item : item, n]);
  }
  for (const [item, n] of counts) {
    if (x + icon > px + pw - 4) break;
    drawImage(itemIcon(item, icon), x + icon / 2, y, icon);
    if (n > 1) {
      ctx.fillStyle = '#1d2228';
      ctx.fillText(String(n), x + icon * 0.75, y + icon * 0.3);
    }
    x += icon + (n > 1 ? icon * 0.55 : 2);
  }
  // Finished items queue up at the output side.
  const out = e.outBuf.length;
  if (out > 0) {
    const f = entityFront(data, e);
    const ox = originX + (f.x + 0.5) * cell - DX[e.dir] * cell * 0.95;
    const oy = originY + (f.y + 0.5) * cell - DY[e.dir] * cell * 0.95;
    for (let i = Math.min(out, 3) - 1; i >= 0; i--) {
      drawImage(itemIcon(e.outBuf[i].item, icon), ox - DX[e.dir] * i * icon * 0.35, oy - DY[e.dir] * i * icon * 0.35, icon);
    }
  }
}

/** Draw a machine. `of` is the freight elevator when `e` is its landing on the other floor. */
function drawMachine(e: Entity, bottleneckId: number | null, of?: Entity) {
  const def = data.machines[e.type];
  const { w, h } = dimsOf(data, e.type, e.dir);
  const px = originX + e.x * cell;
  const py = originY + e.y * cell;
  const pw = w * cell;
  const ph = h * cell;
  const cx = px + pw / 2;
  const cy = py + ph / 2;
  const pad = 2;
  // Warm paper faces leave the illustration and operating signals easy to read.
  const radius = Math.min(5, cell * 0.14);
  ctx.fillStyle = 'rgba(60,69,72,0.12)';
  ctx.beginPath();
  ctx.roundRect(px + pad + 1, py + pad + 2, pw - 2 * pad, ph - 2 * pad, radius);
  ctx.fill();
  ctx.fillStyle = '#f4f2e9';
  ctx.beginPath();
  ctx.roundRect(px + pad, py + pad, pw - 2 * pad, ph - 2 * pad, radius);
  ctx.fill();
  ctx.save();
  ctx.clip();
  ctx.globalAlpha = 0.5;
  ctx.fillStyle = def.color;
  ctx.fillRect(px, py + pad, pw, Math.max(2, Math.min(4, cell * 0.09)));
  ctx.restore();
  ctx.lineWidth = 1;
  ctx.strokeStyle = '#949c98';
  ctx.stroke();
  // Status ring.
  if (def.kind !== 'seller' && def.kind !== 'splitter' && def.kind !== 'merger') {
    const color = { working: css('--good'), blocked: css('--bad'), starved: css('--warn'), broken: css('--muted'), idle: css('--muted'), noCash: css('--warn'), off: css('--muted') }[e.status];
    ctx.lineWidth = e.status === 'blocked' || e.status === 'broken' ? 2 : 1.5;
    ctx.strokeStyle = color;
    if (e.status === 'broken') ctx.setLineDash([5, 4]);
    if (e.status === 'off') ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.roundRect(px + pad + 1.5, py + pad + 1.5, pw - 2 * pad - 3, ph - 2 * pad - 3, Math.min(7, cell * 0.18));
    ctx.stroke();
    ctx.setLineDash([]);
  }
  // Icon. Splitters and mergers turn with their direction.
  const icon = machineIconBox(w, h, cell);
  const picture = machineIcon(e.type, Math.max(icon.width, icon.height), icon.orientation);
  if (def.kind === 'splitter' || def.kind === 'merger') {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((e.dir * Math.PI) / 2);
    drawImage(picture, 0, 0, icon.width, icon.height);
    ctx.restore();
  } else {
    ctx.globalAlpha = e.status === 'off' ? 0.45 : e.status === 'starved' || e.status === 'idle' ? 0.82 : 1;
    drawImage(picture, cx, cy - (e.level > 1 ? cell * 0.08 : 0), icon.width, icon.height);
    ctx.globalAlpha = 1;
  }
  if (def.kind === 'converter' || def.kind === 'inspector' || def.kind === 'lab') drawStock(e, px, py, pw, ph);
  if (e.level > 1) {
    ctx.fillStyle = '#d18f00';
    ctx.font = `700 ${Math.max(8, cell * 0.24)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('★'.repeat(e.level - 1), cx, py + ph - cell * 0.22);
  }
  // Progress bar along the bottom while working.
  if (def.kind === 'converter' && e.working && e.recipe) {
    const ratio = e.progress / data.recipes[e.recipe].ticks;
    ctx.fillStyle = 'rgba(0,0,0,0.2)';
    ctx.fillRect(px + 6, py + ph - 7, pw - 12, 3);
    ctx.fillStyle = css('--good');
    ctx.fillRect(px + 6, py + ph - 7, (pw - 12) * ratio, 3);
  }
  if (e.status === 'broken') {
    ctx.fillStyle = css('--bad');
    ctx.beginPath();
    ctx.arc(px + pw - cell * 0.28, py + cell * 0.28, cell * 0.17, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = `700 ${Math.max(8, cell * 0.24)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('!', px + pw - cell * 0.28, py + cell * 0.29);
  }
  // A switched-off machine shows a power badge in its corner.
  if (e.off) {
    const bx = px + pw - cell * 0.28, by = py + cell * 0.28, r = cell * 0.17;
    ctx.fillStyle = '#4b5560';
    ctx.beginPath();
    ctx.arc(bx, by, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = Math.max(1.2, cell * 0.035);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(bx, by, r * 0.55, -Math.PI / 2 + 0.7, -Math.PI / 2 - 0.7 + Math.PI * 2);
    ctx.moveTo(bx, by - r * 0.75);
    ctx.lineTo(bx, by - r * 0.1);
    ctx.stroke();
    ctx.lineCap = 'butt';
  }
  // A freight elevator's landing shows where items come out.
  if (def.kind === 'elevator' && (of || !e.lift)) {
    drawArrow(originX + (e.x + 0.5 + DX[e.dir] * 0.42) * cell, originY + (e.y + 0.5 + DY[e.dir] * 0.42) * cell, e.dir, cell * 0.15, '#2b3138');
  }
  // Output arrows on each delivery side.
  if (hasOutputSides(data, e.type)) {
    for (const p of outputPorts(game, data, e)) {
      const ax = originX + (p.x + 0.5) * cell - DX[p.dir] * cell * 0.72;
      const ay = originY + (p.y + 0.5) * cell - DY[p.dir] * cell * 0.72;
      drawArrow(ax, ay, p.dir, cell * 0.15, '#2b3138');
    }
  }
  if (heatMode !== 'off' && assistance() === 'guided') drawHeat(ctx, e, heatMode, px, py, pw, ph);
  if (e.id === bottleneckId) {
    ctx.lineWidth = 3;
    ctx.strokeStyle = css('--bad');
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(px - 1, py - 1, pw + 2, ph + 2);
    ctx.setLineDash([]);
  }
}

function drawSelection() {
  const e = selected && getEntity(game, selected.x, selected.y);
  if (!e) return;
  const { w, h } = dimsOf(data, e.type, e.dir);
  const accent = css('--accent');
  const px = originX + e.x * cell;
  const py = originY + e.y * cell;
  ctx.lineWidth = 2;
  ctx.strokeStyle = accent;
  ctx.strokeRect(px + 1, py + 1, w * cell - 2, h * cell - 2);
  if (e.lift) ctx.strokeRect(px + 1, py + e.lift * cell + 1, w * cell - 2, h * cell - 2);
  if (!editingOutput && !(quickMachineId === e.id && (hasOutputSides(data, e.type) || hasFacing(e.type)))) return;
  const ports = hasOutputSides(data, e.type) ? outputPorts(game, data, e)
    : [{ ...entityFront(data, e), dir: e.dir }];
  if (data.machines[e.type].kind === 'splitter') {
    // A splitter also delivers to either side of its facing direction.
    for (const offset of [1, 3]) {
      const dir = (e.dir + offset) % 4 as Dir;
      ports.push({ x: e.x + DX[dir], y: e.y + DY[dir], dir, main: false });
    }
  }
  for (const p of ports) {
    const ax = originX + (p.x + 0.5 - DX[p.dir] * 0.28) * cell;
    const ay = originY + (p.y + 0.5 - DY[p.dir] * 0.28) * cell;
    ctx.beginPath();
    ctx.arc(ax, ay, cell * 0.23, 0, Math.PI * 2);
    ctx.fillStyle = accent;
    ctx.fill();
    drawArrow(ax, ay, p.dir, cell * 0.15, '#fff');
  }
}

/** Where the tool would place its top-left cell, keeping the cursor near the machine's centre. */
function toolOrigin(c: { x: number; y: number }) {
  const { w, h } = dimsOf(data, tool!, toolDir);
  return { x: c.x - Math.floor((w - 1) / 2), y: c.y - Math.floor((h - 1) / 2), w, h };
}

function placementOk(o: { x: number; y: number; w: number; h: number }): boolean {
  const def = data.machines[tool!];
  const cells = footprint(o.x, o.y, o.w, o.h);
  const band = viewBand();
  const inside = (c: { x: number; y: number }) => c.x >= 0 && c.y >= band.y0 && c.x < band.width && c.y < band.y0 + band.height;
  if (!cells.every(inside)) return false;
  if (!floorOpen(game, data, band.id)) return false;
  if (def.kind === 'elevator') {
    const to = game.floors.find((f) => f.id === band.id + (def.lift ?? 1));
    if (!to || !floorOpen(game, data, to.id)) return false;
    cells.push({ x: o.x, y: o.y - band.y0 + to.y0 });
  }
  const free = (c: { x: number; y: number }) => !game.blocked[c.y * game.width + c.x] && !game.locked[c.y * game.width + c.x] && game.occ[c.y * game.width + c.x] < 0;
  if (!cells.every(free)) return false;
  if (def.kind === 'extractor' && !cells.some((c) => game.deposits[c.y * game.width + c.x])) return false;
  if (def.kind === 'purchaser' && purchasable(data, band.id).length === 0) return false;
  return Math.min(game.cash, capitalLeft()) >= machineCost(game, def);
}

function drawWall(ctx: CanvasRenderingContext2D, px: number, py: number) {
  ctx.fillStyle = css('--wall');
  ctx.fillRect(px, py, cell, cell);
  // Two quiet brick courses keep the wall distinct even when zoomed out.
  ctx.strokeStyle = 'rgba(49, 55, 66, 0.35)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(px, py + cell / 2);
  ctx.lineTo(px + cell, py + cell / 2);
  ctx.moveTo(px + cell / 3, py);
  ctx.lineTo(px + cell / 3, py + cell / 2);
  ctx.moveTo(px + cell * 0.78, py + cell / 2);
  ctx.lineTo(px + cell * 0.78, py + cell);
  ctx.moveTo(px, py + cell - 0.5);
  ctx.lineTo(px + cell, py + cell - 0.5);
  ctx.stroke();
}

function drawPillar(ctx: CanvasRenderingContext2D, px: number, py: number) {
  const inset = Math.max(2, cell * 0.15);
  const x = px + inset, y = py + inset, size = cell - inset * 2;
  ctx.fillStyle = 'rgba(65, 70, 78, 0.18)';
  ctx.fillRect(x + 1, y + 2, size, size);
  ctx.fillStyle = '#d2d0c9';
  ctx.fillRect(x, y, size, size);
  ctx.fillStyle = '#cda66d';
  ctx.fillRect(x, y + size * 0.72, size, size * 0.28);
  ctx.strokeStyle = '#646776';
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, size - 1, size - 1);
  ctx.beginPath();
  for (const mark of [0.24, 0.62]) {
    ctx.moveTo(x + size * mark, y + size * 0.94);
    ctx.lineTo(x + size * (mark + 0.15), y + size * 0.73);
  }
  ctx.stroke();
}

// One viewport-sized terrain layer, independent of factory size. Units and interaction overlays stay live.
const floorLayer = document.createElement('canvas');
const floorCtx = floorLayer.getContext('2d', { alpha: false })!;
let cachedTerrain: GameState['terrain'] | null = null;
let cachedFloorKey = '';

function paintFloor(ctx: CanvasRenderingContext2D, band: FloorState, w: number, h: number): boolean {
  ctx.save();
  ctx.resetTransform();
  ctx.fillStyle = css('--void');
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.restore();
  ctx.save();
  ctx.beginPath();
  ctx.rect(originX, originY + band.y0 * cell, band.width * cell, band.height * cell);
  ctx.clip();
  const grid = css('--grid');
  const x0 = Math.max(0, Math.floor(-originX / cell));
  const x1 = Math.min(band.width, Math.ceil((w - originX) / cell));
  const y0 = Math.max(band.y0, Math.floor(-originY / cell));
  const y1 = Math.min(band.y0 + band.height, Math.ceil((h - originY) / cell));
  let iconsReady = true;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * game.width + x;
      const px = originX + x * cell;
      const py = originY + y * cell;
      const dep = game.deposits[i];
      const terrain = game.terrain[i];
      if (terrain === 'void') continue;
      ctx.fillStyle = css('--floor');
      ctx.fillRect(px, py, cell, cell);
      if (terrain === 'wall') {
        drawWall(ctx, px, py);
        continue;
      }
      if (terrain === 'pillar') {
        drawPillar(ctx, px, py);
        continue;
      }
      if (dep) {
        ctx.fillStyle = data.items[dep].color;
        ctx.globalAlpha = 0.16;
        ctx.fillRect(px, py, cell, cell);
        ctx.globalAlpha = 0.66;
        const img = itemIcon(dep, cell * 0.6);
        if (img && !img.complete) iconsReady = false;
        if (img?.complete && img.naturalWidth) ctx.drawImage(img, px + cell * 0.2, py + cell * 0.2, cell * 0.6, cell * 0.6);
        ctx.globalAlpha = 1;
      }
      ctx.strokeStyle = grid;
      ctx.lineWidth = 1;
      // Draw two shared edges per tile, giving the floor a fine single-line grid.
      ctx.beginPath();
      ctx.moveTo(px + cell, py + 0.5);
      ctx.lineTo(px + 0.5, py + 0.5);
      ctx.lineTo(px + 0.5, py + cell);
      ctx.stroke();
    }
  }
  drawLockedAreas(ctx, band.id);
  ctx.restore();
  return iconsReady;
}

function drawFloor(band: FloorState, w: number, h: number) {
  // Terrain/deposits are fixed for a game snapshot. Zone ownership and research only grow within it.
  const owned = game.zones.reduce((count, z) => count + Number(z.bought), 0);
  const key = [canvas.width, canvas.height, w, h, window.devicePixelRatio, band.id, cell, originX, originY, owned,
    game.researched.length, selectedZone, getLang(), css('--floor')].join('|');
  if (game.terrain !== cachedTerrain || key !== cachedFloorKey) {
    // Cap the auxiliary bitmap at four megapixels even on high-DPI monitors.
    const scale = Math.min(1, Math.sqrt(4_000_000 / (canvas.width * canvas.height)));
    const width = Math.max(1, Math.floor(canvas.width * scale));
    const height = Math.max(1, Math.floor(canvas.height * scale));
    if (floorLayer.width !== width) floorLayer.width = width;
    if (floorLayer.height !== height) floorLayer.height = height;
    const dpr = ctx.getTransform().a;
    floorCtx.setTransform(dpr * width / canvas.width, 0, 0, dpr * height / canvas.height, 0, 0);
    cachedTerrain = game.terrain;
    cachedFloorKey = paintFloor(floorCtx, band, w, h) ? key : '';
  }
  ctx.save();
  ctx.resetTransform();
  ctx.drawImage(floorLayer, 0, 0, canvas.width, canvas.height);
  ctx.restore();
}

function draw() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h || !canvas.width || !canvas.height) return;
  const band = viewBand();
  drawFloor(band, w, h);
  ctx.save();
  ctx.beginPath();
  ctx.rect(originX, originY + band.y0 * cell, band.width * cell, band.height * cell);
  ctx.clip();
  updateJams();
  // Include a cell around the viewport for status outlines and stock markers.
  const x0 = Math.max(0, Math.floor(-originX / cell) - 1);
  const y0 = Math.max(band.y0, Math.floor(-originY / cell) - 1);
  const x1 = Math.min(band.width, Math.ceil((w - originX) / cell) + 1);
  const y1 = Math.min(band.y0 + band.height, Math.ceil((h - originY) / cell) + 1);
  const visible = entitiesIn({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  const beltSpeed = beltSpeedNow();
  const belts = visible.filter((e) => e.type === 'conveyor');
  const beltTiles = belts.map(drawConveyor);
  for (let i = 0; i < belts.length; i++) drawConveyorItem(belts[i], beltSpeed, beltTiles[i]);
  for (const e of visible) {
    if (e.type === 'conveyor') continue;
    if (e.lift && (e.y < band.y0 || e.y >= band.y0 + band.height)) {
      drawMachine({ ...e, y: e.y + e.lift, lift: undefined }, displayedBottleneckId, e);
    } else {
      drawMachine(e, displayedBottleneckId);
    }
  }
  drawSelection();
  const aim = hover ?? touchAim;
  if (tool && aim) {
    const def = data.machines[tool];
    const o = toolOrigin(aim);
    const ok = placementOk(o);
    const px = originX + o.x * cell;
    const py = originY + o.y * cell;
    ctx.globalAlpha = 0.55;
    ctx.fillStyle = def.color;
    ctx.fillRect(px + 2, py + 2, o.w * cell - 4, o.h * cell - 4);
    ctx.globalAlpha = 1;
    ctx.lineWidth = 2;
    ctx.strokeStyle = ok ? css('--tool-edge') : css('--bad');
    ctx.strokeRect(px + 1, py + 1, o.w * cell - 2, o.h * cell - 2);
    if (def.kind !== 'conveyor') {
      const icon = machineIconBox(o.w, o.h, cell, 0.65);
      drawImage(machineIcon(tool, Math.max(icon.width, icon.height), icon.orientation), px + o.w * cell / 2, py + o.h * cell / 2, icon.width, icon.height);
    }
    if (def.kind !== 'seller' && def.kind !== 'lab') {
      const f = entityFront(data, { type: tool, x: o.x, y: o.y, dir: toolDir });
      drawArrow(originX + (f.x + 0.5) * cell - DX[toolDir] * cell * 0.72, originY + (f.y + 0.5) * cell - DY[toolDir] * cell * 0.72, toolDir, cell * 0.16, '#fff');
    }
    // Machines are turned only while placing, so a long machine says so above its outline.
    if (hasOutputSides(data, tool) && o.w !== o.h) {
      const label = `${o.w}×${o.h} · ${t('rTurnsBefore')}`;
      ctx.font = `600 ${Math.max(11, Math.round(cell * 0.36))}px system-ui, sans-serif`;
      const tw = ctx.measureText(label).width + 12;
      const th = Math.max(18, Math.round(cell * 0.6));
      const lx = px + (o.w * cell) / 2 - tw / 2;
      const ly = py - th - 4 >= originY ? py - th - 4 : py + o.h * cell + 4;
      ctx.fillStyle = 'rgba(20, 24, 28, 0.85)';
      ctx.beginPath();
      ctx.roundRect(lx, ly, tw, th, 5);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, lx + tw / 2, ly + th / 2);
    }
  }
  drawSellPreview();
  ctx.restore();
}

/** Areas not bought yet: shaded with diagonal lines, with their name and price. */
function drawLockedAreas(ctx: CanvasRenderingContext2D, floorId: number) {
  if (!game.zones.length) return;
  const lang = getLang();
  for (const z of game.zones) {
    if (z.bought || zoneFloor(game, z) !== floorId) continue;
    const chosen = z.id === selectedZone;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    ctx.save();
    ctx.beginPath();
    for (const i of z.cells) {
      if (game.terrain[i] === 'void') continue;
      const x = i % game.width;
      const y = Math.floor(i / game.width);
      ctx.rect(originX + x * cell, originY + y * cell, cell, cell);
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    ctx.fillStyle = chosen ? css('--accent') : css('--muted');
    ctx.globalAlpha = chosen ? 0.17 : 0.12;
    ctx.fill();
    ctx.clip();
    ctx.strokeStyle = css('--muted');
    ctx.globalAlpha = 0.19;
    ctx.lineWidth = 1;
    const left = originX + x0 * cell, top = originY + y0 * cell;
    const wpx = (x1 - x0 + 1) * cell, hpx = (y1 - y0 + 1) * cell;
    ctx.beginPath();
    for (let d = -hpx; d < wpx; d += cell) {
      ctx.moveTo(left + d, top + hpx);
      ctx.lineTo(left + d + hpx, top);
    }
    ctx.stroke();
    ctx.restore();
    // Outline, so that neighbouring areas for sale can be told apart.
    const inZone = new Set(z.cells.filter((i) => game.terrain[i] !== 'void'));
    ctx.beginPath();
    for (const i of inZone) {
      const x = i % game.width, y = Math.floor(i / game.width);
      const px = originX + x * cell, py = originY + y * cell;
      if (!inZone.has(i - game.width)) { ctx.moveTo(px, py); ctx.lineTo(px + cell, py); }
      if (!inZone.has(i + game.width)) { ctx.moveTo(px, py + cell); ctx.lineTo(px + cell, py + cell); }
      if (x === 0 || !inZone.has(i - 1)) { ctx.moveTo(px, py); ctx.lineTo(px, py + cell); }
      if (x === game.width - 1 || !inZone.has(i + 1)) { ctx.moveTo(px + cell, py); ctx.lineTo(px + cell, py + cell); }
    }
    ctx.strokeStyle = chosen ? css('--accent') : css('--muted');
    ctx.globalAlpha = chosen ? 1 : 0.68;
    ctx.lineWidth = chosen ? 2.5 : 1.5;
    ctx.stroke();
    ctx.globalAlpha = 1;
    // Label with name and price.
    const cx = left + wpx / 2, cy = top + hpx / 2;
    const label1 = z.name[lang];
    const label2 = `${money(zonePrice(game, z))}${z.research && !game.researched.includes(z.research) ? ` · ${researchName(z.research)}` : ''}`;
    ctx.font = `700 ${Math.max(11, cell * 0.42)}px system-ui, sans-serif`;
    const tw = Math.max(ctx.measureText(label1).width, ctx.measureText(label2).width) + 16;
    const th = Math.max(11, cell * 0.42) * 2.6;
    ctx.fillStyle = css('--panel');
    ctx.beginPath();
    ctx.roundRect(cx - tw / 2, cy - th / 2, tw, th, 3);
    ctx.fill();
    ctx.strokeStyle = chosen ? css('--accent') : css('--muted');
    ctx.lineWidth = chosen ? 2 : 1;
    ctx.stroke();
    ctx.fillStyle = css('--text');
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label1, cx, cy - th * 0.2);
    ctx.font = `600 ${Math.max(10, cell * 0.36)}px system-ui, sans-serif`;
    ctx.fillStyle = css('--tool-edge');
    ctx.fillText(label2, cx, cy + th * 0.22);
  }
}

/** Red marks on the machines the sell tool would sell. */
function drawSellPreview() {
  if (!sellMode && !sellPending && !blueprint) return;
  if (blueprint && blueprint !== 'select') {
    const at = pasteAt ?? hover;
    if (!at) return;
    ctx.save();
    ctx.fillStyle = ctx.strokeStyle = css('--accent');
    ctx.lineWidth = 2;
    ctx.font = 'bold ' + Math.max(10, cell * 0.62) + 'px system-ui';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const e of blueprint.pieces) {
      const { w, h } = dimsOf(data, e.type, e.dir);
      const x = originX + (at.x + e.x) * cell, y = originY + (at.y + e.y) * cell;
      ctx.globalAlpha = 0.3;
      ctx.fillRect(x, y, w * cell, h * cell);
      ctx.globalAlpha = 1;
      ctx.strokeRect(x + 1, y + 1, w * cell - 2, h * cell - 2);
      ctx.fillText('→↓←↑'[e.dir], x + w * cell / 2, y + h * cell / 2);
    }
    ctx.restore();
    return;
  }
  const r = sellPending ?? (sellDrag ? dragRect(sellDrag) : hover ? { x: hover.x, y: hover.y, w: 1, h: 1 } : null);
  if (!r) return;
  const bad = css(blueprint ? '--accent' : '--bad');
  ctx.fillStyle = bad;
  for (const e of entitiesIn(r)) {
    const { w, h } = dimsOf(data, e.type, e.dir);
    ctx.globalAlpha = 0.35;
    ctx.fillRect(originX + e.x * cell, originY + e.y * cell, w * cell, h * cell);
  }
  ctx.globalAlpha = 1;
  ctx.lineWidth = 2;
  ctx.strokeStyle = bad;
  ctx.setLineDash(r.w * r.h > 1 ? [6, 4] : []);
  ctx.strokeRect(originX + r.x * cell + 1, originY + r.y * cell + 1, r.w * cell - 2, r.h * cell - 2);
  ctx.setLineDash([]);
}

// ---------- input ----------

function placeAt(c: { x: number; y: number }, dir: Dir): boolean {
  if (!tool) return false;
  const o = toolOrigin(c);
  if (data.machines[tool].kind === 'conveyor' && getEntity(game, c.x, c.y)) return false;
  return act({ type: 'place', machine: tool, x: o.x, y: o.y, dir });
}

/** Whether the machine in hand can be turned with R or the Rotate button. */
function toolTurns(type: string): boolean {
  const def = data.machines[type];
  if (def.kind === 'seller' || def.kind === 'lab') return false;
  return !isSquareMachine(type);
}

function turnTool() {
  if (!tool) return;
  if (!toolTurns(tool)) {
    toast(t('squareNoTurn'));
    return;
  }
  toolDir = ((toolDir + 1) % 4) as Dir;
  renderPlaceBar();
}

function placeAimed() {
  if (!tool || !touchAim) return;
  if (placeAt(touchAim, toolDir)) touchAim = null;
}

function cancelTool() {
  tool = null;
  touchAim = null;
  renderPalette();
  renderPanels(true);
}

let placeBarKey = '';
/** The bar under the board while a machine is in hand: turn, place (touch) and cancel, without a keyboard. */
function renderPlaceBar() {
  if (!tool) touchAim = null;
  const key = tool ? [getLang(), tool, toolDir, touchAim?.x, touchAim?.y, capitalLeft()].join('|') : '';
  if (key === placeBarKey) return;
  placeBarKey = key;
  placeBarEl.hidden = !tool;
  if (!tool) return;
  const { w, h } = dimsOf(data, tool, toolDir);
  const turn = toolTurns(tool)
    ? `<button data-place="turn" title="R"><span aria-hidden="true">⟳</span> ${t('rotate')} <kbd>R</kbd></button>` : '';
  const place = touchAim ? `<button data-place="place" class="primary">✓ ${t('placeHere')}</button>` : '';
  placeBarEl.innerHTML = `<span class="pb-name">${swatchHtml(tool, 26)}<b>${esc(machineName(tool))}</b><span class="muted">${w}×${h}</span></span>
    ${capitalPreview(machineCost(game, data.machines[tool]))}
    ${turn}${place}<button data-place="cancel" title="Esc">✕ ${t('cancel')} <kbd>Esc</kbd></button>
    <span class="pb-hint muted">${t(touchAim ? 'tapAgainToPlace' : 'tapToAim')}</span>`;
}

placeBarEl.addEventListener('click', (ev) => {
  const what = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-place]')?.dataset.place;
  if (what === 'turn') turnTool();
  else if (what === 'place') placeAimed();
  else if (what === 'cancel') cancelTool();
  renderPlaceBar();
});

canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
// Pointer events cover the mouse, touch screens and pens alike.
/** Pointers down on the board, for two-finger pinch and pan. */
const pointers = new Map<number, { x: number; y: number }>();
/**
 * A press that becomes a tap or a slide: on release without moving it acts as a click; once it
 * moves a few pixels it pans the view instead.
 */
let gesture: { id: number; x: number; y: number; panning: boolean; button: number; type: string; c: { x: number; y: number } | null } | null = null;
let pinch: { dist: number; mx: number; my: number } | null = null;

function pinchState(): { dist: number; mx: number; my: number } {
  const [a, b] = [...pointers.values()];
  const r = canvas.getBoundingClientRect();
  return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2 - r.left, my: (a.y + b.y) / 2 - r.top };
}

canvas.addEventListener('pointerdown', (ev) => {
  pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
  try {
    canvas.setPointerCapture(ev.pointerId);
  } catch {
    // Capture is optional.
  }
  if (pointers.size >= 2) {
    // Two fingers: pinch to zoom and slide; whatever the first finger started is dropped.
    gesture = null;
    dragging = false;
    lastDrag = null;
    sellDrag = null;
    pinch = pointers.size === 2 ? pinchState() : null;
    return;
  }
  const c = cellAt(ev);
  if (ev.pointerType !== 'mouse' && c) hover = c;
  // Presses that do not build or sell wait to see whether they are a tap or a slide.
  // With a machine in hand (other than a belt, where dragging lays the line) a press that slides
  // pans the view too, for the mouse as well as for touch; one that does not slide places it.
  const slides = ev.button === 1 || ev.button === 2
    || (ev.button === 0 && !sellMode && blueprint !== 'select' && (!tool || data.machines[tool].kind !== 'conveyor'));
  if (slides) {
    gesture = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, panning: ev.button === 1, button: ev.button, type: ev.pointerType, c };
    return;
  }
  if (c) pressAt(ev, c);
});

function inspectMachine(e: Entity | undefined, showCard = false) {
  selected = e ? { x: e.x, y: e.y } : null;
  selectedZone = null;
  quickMachineId = showCard && e ? e.id : null;
  quickSelling = false;
  editingOutput = false;
  if (e) {
    selectionPanel.scrollTop = 0;
    if (!narrowBoard.matches) $('#side-panel').scrollTop = 0;
  }
}

/** A click or tap on a board cell: select, open the menu, place, aim or start a drag. */
function pressAt(ev: { button: number; pointerType: string }, c: { x: number; y: number }) {
  if (ev.button === 2) {
    // Right-click exits the sell tool before handling other machine controls.
    if (sellMode || blueprint) {
      setSellMode(false);
      return;
    }
    const e = getEntity(game, c.x, c.y);
    sellPending = null;
    sellConfirm = null;
    touchAim = null;
    tool = null;
    inspectMachine(e, true);
    renderPalette();
    renderPanels(true);
    return;
  }
  if (ev.button !== 0) return;
  editingOutput = false;
  if (sellPending && !sellMode) {
    // A click elsewhere dismisses the question.
    sellPending = null;
    renderPanels(true);
  }
  if (blueprint && blueprint !== 'select') {
    pasteAt = c;
    renderPanels(true);
    return;
  }
  if (sellMode || blueprint === 'select') {
    sellPending = null;
    sellDrag = { x0: c.x, y0: c.y, x1: c.x, y1: c.y };
    return;
  }
  if (tool && ev.pointerType !== 'mouse' && data.machines[tool].kind !== 'conveyor') {
    // On a touch screen there is no hover: the first tap shows where the machine would go,
    // a second tap on the same cell (or the Place button) builds it there.
    if (touchAim && touchAim.x === c.x && touchAim.y === c.y) placeAimed();
    else touchAim = c;
    renderPlaceBar();
    return;
  }
  if (tool) {
    dragPlaced.clear();
    if (data.machines[tool].kind === 'conveyor' && !getEntity(game, c.x, c.y) && placeAt(c, toolDir)) dragPlaced.add(`${c.x},${c.y}`);
    else if (data.machines[tool].kind !== 'conveyor') placeAt(c, toolDir);
    dragging = data.machines[tool].kind === 'conveyor';
    lastDrag = c;
    dragStart = c;
  } else {
    const e = getEntity(game, c.x, c.y);
    inspectMachine(e, ev.pointerType === 'touch' || ev.pointerType === 'pen');
    const i = c.y * game.width + c.x;
    selectedZone = !e && game.locked[i] ? game.zones.find((z) => !z.bought && z.cells.includes(i))?.id ?? null : null;
    sellConfirm = null;
    renderPanels(true);
  }
}
canvas.addEventListener('pointermove', (ev) => {
  if (pointers.has(ev.pointerId)) pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
  if (pinch && pointers.size === 2) {
    const now = pinchState();
    panBy(now.mx - pinch.mx, now.my - pinch.my);
    zoomAt(now.mx, now.my, now.dist / pinch.dist);
    pinch = now;
    return;
  }
  if (gesture && gesture.id === ev.pointerId) {
    const dx = ev.clientX - gesture.x;
    const dy = ev.clientY - gesture.y;
    if (!gesture.panning && Math.hypot(dx, dy) > 6) gesture.panning = true;
    if (gesture.panning) {
      panBy(dx, dy);
      gesture.x = ev.clientX;
      gesture.y = ev.clientY;
      canvas.classList.add('panning');
      // Keep the machine preview under the mouse while the floor slides beneath it.
      if (ev.pointerType === 'mouse') hover = cellAt(ev);
      return;
    }
  }
  if (dragging || sellDrag) edgePointer = { id: ev.pointerId, x: ev.clientX, y: ev.clientY };
  hover = cellAt(ev);
  dragOver(hover);
});

/** Extends a belt line or a sell area to the cell under the pointer. */
function dragOver(c: { x: number; y: number } | null) {
  if (sellDrag) {
    if (c) {
      sellDrag.x1 = c.x;
      sellDrag.y1 = c.y;
    }
    return;
  }
  if (!dragging || !c || !lastDrag || tool !== 'conveyor') return;
  // Pointer events (including edge scrolling) may skip several cells. Follow
  // the segment in grid-crossing order, taking one axis at a time at corners.
  const dx = c.x - lastDrag.x, dy = c.y - lastDrag.y;
  const nx = Math.abs(dx), ny = Math.abs(dy);
  let x = 0, y = 0;
  while (x < nx || y < ny) {
    const horizontal = (2 * x + 1) * ny <= (2 * y + 1) * nx;
    const dir: Dir = horizontal ? (dx > 0 ? 0 : 2) : (dy > 0 ? 1 : 3);
    const next: { x: number; y: number } = { x: lastDrag.x + DX[dir], y: lastDrag.y + DY[dir] };
    if (!extendBelt(lastDrag, next, dir)) break;
    lastDrag = next;
    if (horizontal) x++;
    else y++;
  }
}

function extendBelt(from: { x: number; y: number }, to: { x: number; y: number }, dir: Dir): boolean {
  const target = getEntity(game, to.x, to.y);
  if (!target) {
    if (!placeAt(to, dir)) return false;
    dragPlaced.add(`${to.x},${to.y}`);
  }
  // Point the previous conveyor toward the new cell so the line connects. Dragging across
  // existing belts lays the new line over them. Only the belt the drag starts on keeps its
  // direction when it already leads somewhere (a branch), and the belt it ends on is never
  // turned (a merge).
  const prev = getEntity(game, from.x, from.y);
  const ahead = prev ? getEntity(game, prev.x + DX[prev.dir], prev.y + DY[prev.dir]) : undefined;
  const atStart = !!dragStart && from.x === dragStart.x && from.y === dragStart.y;
  const mayTurn = prev && prev.type === 'conveyor' && (dragPlaced.has(`${prev.x},${prev.y}`) || !atStart || !ahead);
  // Turn with actions (not a direct edit) so that a competition server sees the same change.
  for (let i = 0; i < 3 && mayTurn && prev.dir !== dir; i++) {
    if (!act({ type: 'rotate', x: prev.x, y: prev.y })) return false;
  }
  toolDir = dir;
  // A machine can receive the line, but the drag cannot build through it.
  return !target || target.type === 'conveyor';
}

/** Where the pointer laying belts or marking a sale area is, for scrolling at the board's edge. */
let edgePointer: { id: number; x: number; y: number } | null = null;
const EDGE_ZONE = 48;
const EDGE_SPEED = 720;

/**
 * While a belt line or a sale area is dragged, holding the pointer near the edge of the board
 * scrolls the view that way, so the drag can go on past the screen (a one-finger slide is busy
 * laying the belt, so it cannot pan).
 */
function edgeScroll(dt: number) {
  if (!edgePointer || (!dragging && !sellDrag) || !pointers.has(edgePointer.id) || pointers.size !== 1) {
    edgePointer = null;
    return;
  }
  const r = canvas.getBoundingClientRect();
  const zone = Math.min(EDGE_ZONE, r.width * 0.12, r.height * 0.12);
  const push = (inside: number) => (inside >= zone ? 0 : Math.min(1, (zone - inside) / zone));
  const vx = push(edgePointer.x - r.left) - push(r.right - edgePointer.x);
  const vy = push(edgePointer.y - r.top) - push(r.bottom - edgePointer.y);
  if (!vx && !vy) return;
  panBy(vx * EDGE_SPEED * dt, vy * EDGE_SPEED * dt);
  const c = cellAt({ clientX: edgePointer.x, clientY: edgePointer.y });
  hover = c;
  dragOver(c);
}

function endPointer(ev: PointerEvent, cancelled: boolean) {
  pointers.delete(ev.pointerId);
  if (edgePointer?.id === ev.pointerId) edgePointer = null;
  if (pointers.size < 2) pinch = null;
  canvas.classList.remove('panning');
  const g = gesture && gesture.id === ev.pointerId ? gesture : null;
  if (g) {
    gesture = null;
    // A press that did not slide is a click or tap.
    if (!g.panning && !cancelled && g.c) pressAt({ button: g.button, pointerType: g.type }, g.c);
  }
  dragging = false;
  lastDrag = null;
  if (ev.pointerType !== 'mouse') hover = null;
  const d = sellDrag;
  sellDrag = null;
  if (!d || cancelled) return;
  const r = dragRect(d);
  const list = entitiesIn(r);
  if (blueprint === 'select' && mode.kind === 'free') {
    if (!list.length) return toast(tr('Select at least one machine.', '請至少選取一台設備。'));
    if (list.some(e => floorAt(game, e.y)?.id !== viewFloor)) {
      return toast(tr('Copy elevators on their departure floor.', '請在貨梯的出發樓層複製。'));
    }
    blueprint = copyBlueprint(game, data, list);
    renderPanels(true);
    return;
  }
  if (!sellMode || !list.length) return;
  if (r.w * r.h > MAX_SELL_AREA) toast(errorText('Area too large.'));
  // Belts alone sell at once (Undo is in the bar). Any other machine is shown first, with its
  // refund, and sold only on confirmation.
  else if (list.every(isBelt)) sellBelts(r);
  else askSell(r);
}
window.addEventListener('pointerup', (ev) => endPointer(ev, false));
window.addEventListener('pointercancel', (ev) => endPointer(ev, true));
canvas.addEventListener('pointerleave', (ev) => {
  if (ev.pointerType === 'mouse' && !sellDrag) hover = null;
});

window.addEventListener('keydown', (ev) => {
  if ($<HTMLDialogElement>('#ops').open || catchUpDialog.open || document.querySelector('.cancel-competition-dialog[open]')) return;
  if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLSelectElement) return;
  // Let Space activate focused buttons and disclosures before applying the pause shortcut.
  if (ev.key === ' ' && ev.target instanceof Element && ev.target.matches('.controls-guide summary, #inspector summary, #inspector button, #machine-quick button')) return;
  if (overlayOpen) {
    // Esc closes the menu and returns to the game; on the new-game question it goes back to the menu.
    if (ev.key === 'Escape') {
      if (overlayKind === 'confirmNew') showMenu();
      else if (overlayKind === 'menu' && gameShown) closeOverlay();
    }
    return;
  }
  if (researchOpen) {
    // The research window takes Esc and T for itself; other keys still reach the game.
    if (ev.key === 'Escape' && researchInfo) {
      researchInfo = null;
      renderResearchInfo();
      return;
    }
    if (ev.key === 'Escape' || ev.key === 't' || ev.key === 'T') {
      setResearchOpen(false);
      return;
    }
  }
  if (prodOpen) {
    // The production tree takes Esc and P for itself; other keys still reach the game.
    if (ev.key === 'Escape' || ev.key === 'p' || ev.key === 'P') {
      setProdOpen(false);
      return;
    }
  }
  const pan: Record<string, [number, number]> = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1], a: [1, 0], d: [-1, 0], w: [0, 1], s: [0, -1] };
  const pk = pan[ev.key.length === 1 ? ev.key.toLowerCase() : ev.key];
  if (pk && !ev.ctrlKey && !ev.metaKey) {
    ev.preventDefault();
    panBy(pk[0] * cell * 3, pk[1] * cell * 3);
    return;
  }
  if (ev.key === '+' || ev.key === '=' || ev.key === '-' || ev.key === '0') {
    if (ev.key === '0') zoomFit();
    else zoomAt(canvas.clientWidth / 2, canvas.clientHeight / 2, ev.key === '-' ? 0.8 : 1.25);
    return;
  }
  if (ev.key === 't' || ev.key === 'T') {
    setResearchOpen(true);
  } else if ((ev.key === 'p' || ev.key === 'P') && !ev.ctrlKey && !ev.metaKey) {
    setProdOpen(true);
  } else if (ev.key === 'r' || ev.key === 'R') {
    // Only rectangular machines turn, and only before placing; square ones choose their outputs
    // with the port arrows after placing. Belts, splitters, mergers and elevators still turn.
    if (tool) turnTool();
    else if (selected) act({ type: 'rotate', x: selected.x, y: selected.y });
  } else if (ev.key === 'Escape') {
    // Esc first cancels what is in hand (a sale question, the sell tool, a build tool or a
    // selection); with nothing in hand it opens the menu, where Esc returns to the game.
    if (quickMachineId !== null && quickSelling) {
      quickSelling = false;
      renderPanels(true);
    } else if (editingOutput && selected && !sellPending) {
      editingOutput = false;
      renderPanels(true);
    } else if (sellPending || sellMode || blueprint || tool || selected || selectedZone) {
      tool = null;
      selected = null;
      selectedZone = null;
      setSellMode(false);
    } else showMenu();
  } else if (ev.key === 'Delete' || ev.key === 'Backspace') {
    const e = selected ? getEntity(game, selected.x, selected.y) : undefined;
    if (e) {
      ev.preventDefault();
      if (isBelt(e)) sellBelts({ x: e.x, y: e.y, w: 1, h: 1 });
      else askSell({ x: e.x, y: e.y, w: 1, h: 1 });
    }
  } else if ((ev.key === 'b' || ev.key === 'B') && !ev.metaKey && !ev.ctrlKey && !ev.repeat) {
    toggleBlueprint();
  } else if (ev.key === 'Enter' && pasteAt) {
    ev.preventDefault();
    confirmPaste();
  } else if (ev.key === 'Enter' && sellPending) {
    sellArea(sellPending);
  } else if (ev.key === 'x' || ev.key === 'X') {
    setSellMode(!sellMode);
  } else if ((ev.key === 'z' || ev.key === 'Z') && (ev.ctrlKey || ev.metaKey)) {
    ev.preventDefault();
    if (game.lastSold) act({ type: 'undoSell' });
  } else if (/^[1-9]$/.test(ev.key)) {
    const d = tabMachines()[Number(ev.key) - 1];
    if (d) pickTool(d.id, false);
  } else if (ev.key === 'q' || ev.key === 'Q' || ev.key === 'e' || ev.key === 'E') {
    switchTab(ev.key.toLowerCase() === 'q' ? -1 : 1);
  } else if (ev.key === 'PageUp' || ev.key === 'PageDown') {
    ev.preventDefault();
    setViewFloor(viewFloor + (ev.key === 'PageUp' ? 1 : -1));
  } else if (ev.key === ' ' && mode.kind !== 'compete' && !ev.repeat) {
    ev.preventDefault();
    setSpeed(speed === 0 ? resumeSpeed : 0);
  }
});

function updateFreeRate() {
  freeClock.setRate(mode.kind === 'free' && gameShown && !overlayOpen && !pageAway ? speed * data.tickRate : 0);
}

const customSpeed = $<HTMLInputElement>('#custom-speed');
customSpeed.onchange = () => {
  if (customSpeed.validity.valid) setSpeed(customSpeed.valueAsNumber);
  else {
    customSpeed.value = String(resumeSpeed);
    toast(customSpeed.title);
  }
};
customSpeed.onkeydown = ev => {
  if (ev.key === 'Escape') customSpeed.value = String(resumeSpeed);
  if (ev.key === 'Enter' || ev.key === 'Escape') customSpeed.blur();
};

function setSpeed(s: number) {
  if (mode.kind === 'compete') return;
  speed = s;
  if (s > 0) resumeSpeed = s;
  customSpeed.value = String(resumeSpeed);
  customSpeed.parentElement!.classList.toggle('running', s > 0 && ![1,2,4].includes(s));
  updateFreeRate();
  document.querySelectorAll<HTMLButtonElement>('[data-speed]').forEach((b) => b.classList.toggle('active', Number(b.dataset.speed) === s));
}
document.querySelectorAll<HTMLButtonElement>('[data-speed]').forEach((b) => (b.onclick = () => setSpeed(Number(b.dataset.speed))));

// ---------- modes ----------

function locate(e: Entity) {
  const floor = game.floors.find(f=>e.y>=f.y0 && e.y<f.y0+f.height);
  if (!floor || overlayOpen) return;
  setViewFloor(floor.id);
  tool = null;
  touchAim = null;
  setSellMode(false);
  inspectMachine(e);
  const { w, h } = dimsOf(data, e.type, e.dir);
  camCx = e.x + w/2;
  camCy = e.y - floor.y0 + h/2;
  applyCamera();
  renderPanels(true);
  $('#selection-panel').scrollIntoView({block:'nearest'});
}

function analyse(controls = false) {
  if (mode.kind==='compete' && !mode.room) return;
  openOps({ get state(){ return game; }, access:assistance(), locate, controls, act,
    ended:overlayOpen, free:mode.kind==='free' });
}
$('#ops-open').onclick = () => analyse();
$('#advanced-open').onclick = () => analyse(true);

function resetView() {
  heatMode = 'off';
  selected = null;
  tool = null;
  sellMode = false;
  blueprint = null;
  pasteAt = null;
  canvas.classList.remove('selling');
  sellPending = null;
  sellDrag = null;
  toolDir = 0;
  researchKey = '';
  viewFloor = game.rules.startTier ?? 1;
  camBandKey = '';
  returnsSeen = -1;
  returnToastAt = 0;
  resize();
  applyStaticText();
  renderPalette();
  renderPanels(true);
}

function startLevel(level: LevelDef) {
  leaveCompete();
  save();
  mode = { kind: 'level', level, progress: newProgress(), hints: 0, reported: false };
  game = createLevelGame(level, data);
  closeOverlay();
  setSpeed(1);
  resetView();
}

/** The locked floor area the player clicked, shown in the inspector. */
let selectedZone: string | null = null;

/** Setup choices for the next new free game. */
let pendingMap = STARTER_MAP;
let pendingTier = 1;
let pendingMaxTier = highestTier;
let pendingDefectRate: number = DEFAULT_DEFECT_RATE;
let pendingCreditLimit: number = DEFAULT_CREDIT_LIMIT;
let pendingAdvanced = false;

function showSaveError(raw: string | null | undefined) {
  openOverlay(`<h2>${t('continueFree')} · ${slotName(slots.selected)}</h2>
    <p role="alert">${t(typeof raw === 'string' ? 'unreadableSave' : 'missingSave')}</p>
    <div class="actions">${typeof raw === 'string' ? `<button data-recover-save>${t('downloadOriginal')}</button>` : ''}
      <button data-menu="menu" class="primary">${t('backToMenu')}</button></div>`);
  overlayKind = 'confirmNew';
  if (typeof raw === 'string') {
    const slot = slots.selected;
    $('[data-recover-save]').onclick = () => downloadSave(raw, slot);
  }
}

function startFree(fresh: boolean, slot = slots.selected) {
  if (!fresh && gameShown && mode.kind === 'free' && slot === slots.active) return closeOverlay();
  let next: GameState;
  if (fresh) {
    const maxTier = Math.min(pendingMaxTier, maxStartTier(pendingMap, data));
    next = startAtTier(createGame(pendingMap, 1, { ...(pendingAdvanced && {advanced:true}), defectRate: pendingDefectRate, creditLimit: pendingCreditLimit, maxTier }), data, Math.min(pendingTier, maxTier));
  } else {
    const raw = slots.read(slot);
    if (typeof raw !== 'string') return showSaveError(raw);
    try {
      next = decodeFreeSave(raw);
      rebuildOccupancy(next, data);
    } catch {
      return showSaveError(raw);
    }
  }
  openFactory(next, slot);
}

function openFactory(next: GameState, slot: FreeSlot, source: 'game' | 'importMenu' | 'importToolbar' = 'game') {
  const enter = () => {
    leaveCompete();
    slots.activate(slot);
    mode = { kind: 'free' };
    freeClock.reset();
    game = next;
    closeOverlay();
    if (source !== 'importToolbar') setSpeed(1);
    resetView();
    advanceFreePlay();
    save();
    if (source !== 'game') toast(t('saveLoaded'));
  };
  if (slot !== slots.active && !save()) {
    openOverlay(`<p role="alert">${t('slotUnsaved').replace('{slot}', slotName(slots.active))}</p>
      <div class="actions"><button data-export-unsaved>${t('exportSave')}</button>
      <button data-switch-unsaved class="danger">${t('slotDiscard')}</button>
      <button data-menu="menu" class="primary">${t('cancel')}</button></div>`);
    overlayKind = 'confirmNew';
    $('[data-export-unsaved]').onclick = () => downloadSave(serialize(game));
    $('[data-switch-unsaved]').onclick = enter;
  } else enter();
}

function closeOverlay() {
  overlayOpen = false;
  if (mode.kind === 'free') slots.selected = slots.active;
  overlayKind = 'other';
  gameShown = true;
  updateFreeRate();
  overlayEl.hidden = true;
  overlayEl.innerHTML = '';
}

function openOverlay(html: string, wide = false) {
  $<HTMLDialogElement>('#ops').close();
  overlayOpen = true;
  updateFreeRate();
  if (researchOpen) setResearchOpen(false);
  if (prodOpen) setProdOpen(false);
  overlayKind = 'other';
  overlayEl.innerHTML = `<div class="modal${wide ? ' wide' : ''}" role="dialog" aria-modal="true">${html}</div>`;
  overlayEl.hidden = false;
}

/** The game in progress, at the top of the menu: restart it or end it. */
function currentGameHtml(): string {
  if (mode.kind === 'compete') {
    return `<section class="game-now"><div><strong>${t('competition')} · ${esc(mode.seat.campaignCode ?? mode.seat.code)}</strong>
      <p class="muted small">${t('compEndHint')}</p></div>
      <div class="actions"><button data-menu="leave-comp">${t('leaveComp')}</button></div></section>`;
  }
  const what = mode.kind === 'level' ? `${t('practicePath')} · ${mode.level.number} ${esc(loc(mode.level.title))}` : `${t('freePlay')} · ${slotName(slots.active)} · ${esc(mapNameOf(game.mapId))}`;
  const range = mode.kind === 'free' ? ` · ${esc(tierRangeText(game.rules.startTier, game.rules.maxTier))}` : '';
  return `<section class="game-now"><div><strong>${what}</strong><p class="muted small">${t('elapsed')} ${clock(game.tick / data.tickRate)}${range}</p></div>
    <div class="actions"><button data-menu="ask-restart">${t('restartGame')}</button>
      <button data-menu="ask-end" class="danger">${t('endGame')}</button></div></section>`;
}

function mapNameOf(id: string): string {
  const f = FREE_MAPS.find((x) => x.map.id === id);
  return f ? f.name[getLang()] : id;
}

/** Ask before restarting or ending the game in progress. */
function confirmGameAction(kind: 'restart' | 'end') {
  const text = kind === 'restart'
    ? t(mode.kind === 'level' ? 'restartAskLevel' : 'restartAskFree')
    : t(mode.kind === 'level' ? 'endAskLevel' : 'endAskFree');
  openOverlay(`<h2>${t(kind === 'restart' ? 'restartGame' : 'endGame')}?${mode.kind === 'free' ? ' · ' + slotName(slots.active) : ''}</h2><p>${text}</p>
    <div class="actions"><button data-menu="${kind === 'restart' ? 'do-restart' : 'do-end'}" class="danger">${t(kind === 'restart' ? 'restartGame' : 'endGame')}</button>
      <button data-menu="menu" class="primary">${t('cancel')}</button></div>`);
  overlayKind = 'confirmNew';
}

/** Results of a free game that the player ended. */
function showFreeSummary() {
  const k = kpis(game, data);
  const rows: [string, string][] = [
    [t('elapsed'), clock(k.minutes * 60)],
    [t('cash'), moneyExact(k.cash)],
    [t('revenue'), moneyExact(k.revenue)],
    [t('profit'), moneyExact(k.profit)],
    [t('throughput'), `${k.throughputPerMin.toFixed(1)} ${t('perMin')}`],
    [t('lead'), k.throughputPerMin ? `${k.avgLeadSec.toFixed(2)} s` : '—'],
  ];
  if (game.stats.made > 0 && (game.rules.defectRate ?? 0) > 0) {
    rows.push([t('firstPassYield'), `${(100 * (1 - game.stats.defectsMade / game.stats.made)).toFixed(1)}%`]);
    rows.push([t('returnedByCustomers'), `${game.stats.defectsShipped} · ${moneyExact(-game.stats.returnsCost)}`]);
    rows.push([t('removedByInspection'), String(game.stats.defectsCaught)]);
  }
  openOverlay(`<header class="modal-head"><div><p class="muted">${t('freePlay')} · ${slotName(slots.active)} · ${esc(mapNameOf(game.mapId))}</p><h1>${t('gameEnded')}</h1></div></header>
    <dl class="kpis summary">${rows.map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join('')}</dl>
    <div class="actions"><button data-menu="analysis">${opsTitle()}</button><button data-menu="new" class="primary">${t('newGame')}</button><button data-menu="menu">${t('backToMenu')}</button></div>`);
  gameShown = false;
}

function slotSummary(slot: FreeSlot): string {
  const raw = slots.read(slot);
  if (raw === undefined) return t('slotUnknown');
  if (raw === null) return t('slotEmpty');
  try {
    // Read labels without migrating or allocating game grids from untrusted metadata.
    const saved = JSON.parse(raw);
    if (saved?.version !== 1 || typeof saved.mapId !== 'string' || !Number.isInteger(saved.tick)
      || saved.tick < 0 || !saved.entities || !saved.stats) return t('slotUnreadable');
    return `${mapNameOf(saved.mapId)} · ${clock(saved.tick / data.tickRate)}`;
  } catch {
    return t('slotUnreadable');
  }
}

function showMenu(message = '') {
  if (!save() && !message) message = t('saveFailed');
  const savedFactory = typeof slots.read() === 'string';
  const options = FREE_SLOTS.map(slot =>
    `<option value="${slot}" ${slots.selected === slot ? 'selected' : ''}>${slotName(slot)} · ${esc(slotSummary(slot))}</option>`).join('');
  openOverlay(`
    <header class="modal-head menu-masthead"><div><h1>${t('title')}</h1><p class="muted">${t('subtitle')}</p></div>
      <div class="actions">${gameShown ? `<button data-menu="resume" class="primary">${t('backToGame')} <kbd>Esc</kbd></button>` : ''}
      ${iconPackPicker()}
      <button data-menu="lang">${getLang() === 'en' ? '中文' : 'English'}</button></div></header>
    ${gameShown ? currentGameHtml() : ''}
    ${message ? `<p class="warn" role="alert">${esc(message)}</p>` : ''}
    <div class="mode-grid">
      ${menuCard('free', 'freePlay', 'freePlayIntro', 'assembly_bench',
        `<label class="save-slot">${t('saveSlot')} <select data-save-slot>${options}</select></label>
         ${savedFactory ? `<button data-menu="continue" class="mode-primary">${t('continueFree')}</button>` : ''}
         <button data-menu="new"${savedFactory ? '' : ' class="mode-primary"'}>${t('newGame')}</button>
         <button data-menu="import">${t('importSave')}</button>`)}
      ${menuCard('join', 'joinComp', 'joinGameIntro', 'sales_dock',
        `<button data-menu="join-game" class="mode-primary">${t('join')}</button>`)}
      ${menuCard('host', 'hostComp', 'hostGameIntro', 'final_line',
        `<button data-menu="host-game" class="mode-primary">${t('openHostSetup')}</button>
         <button data-menu="dashboard" disabled>${t('openDashboard')}</button>`)}
      ${menuCard('practice', 'practicePath', 'practiceIntro', 'research_lab',
        `<button data-menu="practice" class="mode-primary">${t('openPractice')}</button>`)}
    </div>
    <footer class="menu-credit"><span>Nepeta Behavioral Science Lab (2026)</span>
      <a href="https://github.com/Nepeta-Behavioral-Science-Lab/operating-factory-game" target="_blank" rel="noopener noreferrer">${t('viewSource')}</a></footer>`);
  overlayKind = 'menu';
  void checkDashboard();
}

/** Icon mod picker in the menu masthead. It lists every installed pack, Classic first. */
function iconPackPicker() {
  const packs = iconPacks();
  const lang = getLang();
  const options = packs.map((p) => `<option value="${esc(p.id)}"${p.id === getIconPack() ? ' selected' : ''}${p.credit ? ` title="${esc(p.credit)}"` : ''}>${esc(p.name[lang])}</option>`).join('');
  return `<label class="icon-pack-pick">${t('iconPack')} <select data-icon-pack aria-label="${esc(t('iconPack'))}">${options}</select></label>`;
}

function menuCard(mode: string, heading: string, description: string, machine: string, actions: string) {
  return `<section class="mode-card mode-${mode}">
    <div class="mode-copy"><h2>${t(heading)}</h2><p>${t(description)}</p></div>
    <div class="mode-art" aria-hidden="true">${machineIconHtml(machine, 80)}</div>
    <div class="actions">${actions}</div></section>`;
}

// Re-check saved sessions when returning to the menu, switching tabs, and before opening one.
let dashboardCheck = 0;
async function checkDashboard(open = false) {
  const button = overlayEl.querySelector<HTMLButtonElement>('button[data-menu="dashboard"]');
  if (!button) return;
  const check = ++dashboardCheck;
  const host = loadHost();
  button.disabled = true;
  if (!host) return;
  try {
    const room = await api<{ title: string; status?: RoomInfo['status'] }>(`${competitionPath(host.code)}/info`);
    if (!button.isConnected || check !== dashboardCheck || typeof room.title !== 'string') return;
    if (room.status === 'cancelled') return forgetHost(host);
    const saved = loadHost();
    if (saved?.code !== host.code || saved.hostKey !== host.hostKey) return;
    button.disabled = false;
    if (open) openHost(host);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) forgetHost(host);
  }
}
window.addEventListener('storage', event => {
  if (event.key === HOST_KEY || event.key === null) void checkDashboard();
});
window.addEventListener('focus', () => void checkDashboard());
window.addEventListener('online', () => void checkDashboard());

function showPracticeMenu() {
  const stars = loadStars();
  const total = LEVELS.reduce((n, l) => n + (stars[l.id] ?? 0), 0);
  const cards = LEVELS.map((l, i) => {
    const open = levelOpen(i, stars);
    return `<li class="level-card${open ? '' : ' locked'}">
      <span class="badge">${l.number}</span>
      <div class="level-text"><strong>${esc(loc(l.title))}</strong>
        <span class="muted">${t('concept')}: ${esc(loc(l.concept))}</span>
        <span class="muted">${t('skill')}: ${esc(loc(l.skill))}</span></div>
      <div class="level-side">${starsHtml(stars[l.id] ?? 0)}
        <button data-level="${i}" ${open ? '' : `disabled title="${t('locked')}"`}>${t('start')}</button></div></li>`;
  }).join('');
  openOverlay(`<header class="modal-head"><h1>${t('practicePath')}</h1><button data-menu="menu">${t('backToMenu')}</button></header>
    <p class="muted">${t('practiceIntro')} · ★ ${total} / ${LEVELS.length * 3}</p><ol class="level-list">${cards}</ol>`);
  overlayKind = 'confirmNew';
}

/** A small picture of a map: floor, walls, pillars and deposits. */
function mapPreviewSvg(m: MapDef): string {
  const k = Math.min(160 / m.width, 100 / m.height);
  const rects: string[] = [`<rect width="${m.width}" height="${m.height}" fill="var(--board)"/>`];
  for (const b of m.blocked) {
    const fill = b.kind === 'void' ? 'var(--panel)' : b.kind === 'pillar' ? '#8d949c' : '#7a5a44';
    rects.push(`<rect x="${b.x}" y="${b.y}" width="1" height="1" fill="${fill}"/>`);
  }
  for (const d of m.deposits) rects.push(`<rect x="${d.x}" y="${d.y}" width="1" height="1" fill="${data.items[d.item].color}"/>`);
  // Areas to buy later are shaded.
  for (const z of m.zones ?? []) {
    for (const [x, y, w, h] of z.rects) rects.push(`<rect x="${x + 0.1}" y="${y + 0.1}" width="${w - 0.2}" height="${h - 0.2}" fill="#000" fill-opacity="0.28" stroke="#fff" stroke-opacity="0.8" stroke-width="0.2"/>`);
    const [x, y, w, h] = z.rects[0];
    const fs = Math.min(4, w * 0.6, h * 0.6);
    rects.push(`<text x="${x + w / 2}" y="${y + h / 2}" font-size="${fs}" font-weight="700" fill="#fff" text-anchor="middle" dominant-baseline="central">${esc(z.id.split('-')[1]?.toUpperCase() ?? '')}</text>`);
  }
  return `<svg class="map-preview" viewBox="0 0 ${m.width} ${m.height}" width="${Math.round(m.width * k)}" height="${Math.round(m.height * k)}" shape-rendering="crispEdges" aria-hidden="true">${rects.join('')}</svg>`;
}

/** Choose the map for a new free game. */
function showMapChooser() {
  const lang = getLang();
  const tierCash = (cash: number) => data.startTiers.find((x) => x.tier === pendingTier)?.cash ?? cash;
  const cards = FREE_MAPS.map((f) => `<li class="map-card">${mapPreviewSvg(f.map)}
    <div class="level-text"><strong>${esc(f.name[lang])}</strong>
      <span class="muted">${esc(f.about[lang])}</span>
      <span class="muted small">${f.map.width} × ${f.map.height} · ${t('startCash')} ${money(tierCash(f.map.startCash))} · ${t('areasPerFloor').replace('{n}', String(f.map.expansion?.areas ?? 0))} · ${t('difficulty')} <span class="stars">${DIFFICULTY_STARS(f.difficulty)}</span></span></div>
    <button data-map="${f.map.id}" class="primary">${t('start')}</button></li>`).join('');
  const defects = DEFECT_RATE_CHOICES.map((r) => `<button data-defect-rate="${r}" class="${r === pendingDefectRate ? 'active' : ''}" aria-pressed="${r === pendingDefectRate}">${pct(r)}</button>`).join('');
  const credits = CREDIT_LIMIT_CHOICES.map((c) => `<button data-credit-limit="${c}" class="${c === pendingCreditLimit ? 'active' : ''}" aria-pressed="${c === pendingCreditLimit}">${c > 0 ? money(c) : t('creditOff')}</button>`).join('');
  const tiers = data.startTiers.map(({ tier }) => `<button data-tier="${tier}" class="${tier === pendingTier ? 'active' : ''}" aria-pressed="${tier === pendingTier}" ${tier > pendingMaxTier ? 'disabled' : ''}>${esc(tierName(tier))}</button>`).join('');
  const maxTiers = data.startTiers.map(({ tier }) => `<button data-max-tier="${tier}" class="${tier === pendingMaxTier ? 'active' : ''}" aria-pressed="${tier === pendingMaxTier}" ${tier < pendingTier ? 'disabled' : ''}>${esc(tierName(tier))}</button>`).join('');
  openOverlay(`<header class="modal-head"><h2>${t('chooseMap')} · ${slotName(slots.selected)}</h2><button data-menu="menu">${t('back')} <kbd>Esc</kbd></button></header>
    <div class="field tier-pick">${t('startTier')} <div class="seg" role="group" aria-label="${t('startTier')}">${tiers}</div><p class="muted small">${esc(tierAbout(pendingTier))}</p></div>
    <div class="field tier-pick">${t('maxTier')} <div class="seg" role="group" aria-label="${t('maxTier')}">${maxTiers}</div><p class="muted small">${t('maxTierInfo')}</p></div>
    <div class="field tier-pick">${t('defectRate')} <div class="seg">${defects}</div><p class="muted small">${esc(t('defectRateInfo'))}</p></div>
    <div class="field tier-pick">${t('creditLimit')} <div class="seg">${credits}</div><p class="muted small">${esc(t('creditLimitInfo'))}</p></div>
    ${advancedChoice(pendingAdvanced)}
    <ul class="level-list">${cards}</ul>`, true);
  overlayKind = 'confirmNew';
}

/** Ask before a new game replaces the saved factory or leaves a competition. */
function confirmNewGame() {
  const inComp = mode.kind === 'compete' && gameShown;
  const occupied = slots.read() !== null || (gameShown && mode.kind === 'free' && slots.selected === slots.active);
  if (!occupied && !inComp) return startFree(true);
  openOverlay(`<h2>${t('newGameAsk')} · ${slotName(slots.selected)}</h2>
    ${occupied ? `<p>${t('newGameReplaces')}</p>` : ''}
    ${inComp ? `<p>${t('newGameLeavesComp')}</p>` : ''}
    <div class="actions"><button data-menu="new-confirm" class="danger">${t('newGameConfirm')}</button>
      <button data-menu="menu" class="primary">${t('cancel')}</button></div>`);
  overlayKind = 'confirmNew';
}

function showDebrief(endedEarly = false) {
  if (mode.kind !== 'level') return;
  const { level, progress } = mode;
  const won = progress.done;
  const nextIdx = LEVELS.indexOf(level) + 1;
  gameShown = false;
  const reason = won ? '' : endedEarly ? `<p>${t('endedEarly')}</p>` : `<p>${game.stats.defectsShipped > (level.goal.type === 'quality' ? level.goal.maxDefects : Infinity) ? t('failedDefects') : t('failedTime')}</p>`;
  const rules = [t('starGoal'), loc(level.starText[0]), loc(level.starText[1])];
  openOverlay(`
    <header class="modal-head"><div><p class="muted">${t('practicePath')} · ${level.number}</p>
      <h1>${won ? t('levelComplete') : t('levelFailed')}</h1></div>${starsHtml(won ? progress.stars : 0)}</header>
    ${reason}
    ${frameHtml(t('resultTarget'), levelGoalRows(level, progress))}
    ${won ? `<p class="muted">${t('timeUsed')} ${clock(progress.finishTick / data.tickRate)} · ${t('spent')} ${money(game.stats.buildCost)}</p>
      <ul class="star-rules">${rules.map((r, i) => `<li class="${starEarned(i) ? 'got' : ''}">★ ${esc(r)}</li>`).join('')}</ul>` : ''}
    ${lessonFeedback(game,level,progress)}
    <section class="debrief"><h2>${t('whatYouLearned')}: ${esc(loc(level.concept))}</h2><p>${esc(loc(level.debrief))}</p></section>
    <div class="actions">
      <button data-menu="analysis">${opsTitle()}</button><button data-menu="retry">${t('retry')}</button>
      ${won && nextIdx < LEVELS.length ? `<button data-menu="next" class="primary">${t('next')}</button>` : ''}
      <button data-menu="menu">${t('backToMenu')}</button></div>`);
}

/** Whether star rule i was earned (0 is the goal itself). Re-checked here to mark the earned lines. */
function starEarned(i: number): boolean {
  if (mode.kind !== 'level' || !mode.progress.done) return false;
  if (i === 0) return true;
  const rule = mode.level.stars[i - 1];
  const p = mode.progress;
  switch (rule.type) {
    case 'timeUnder': return p.finishTick <= rule.sec * data.tickRate;
    case 'spentUnder': return game.stats.buildCost <= rule.amount;
    case 'conveyorsAtMost': return Object.values(game.entities).filter((e) => e.type === 'conveyor').length <= rule.n;
    case 'defectsAtMost': return game.stats.defectsShipped <= rule.n;
  }
}

overlayEl.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const form = ev.target as HTMLFormElement;
  if (form.dataset.pending || !['join', 'host'].includes(form.dataset.form ?? '')) return;
  form.dataset.pending = '1';
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  submit.disabled = true;
  void (form.dataset.form === 'join' ? submitJoin(form) : submitHost(form)).finally(() => {
    delete form.dataset.pending;
    submit.disabled = false;
  });
});

/** Show the team settings only for team formats, with the room's player capacity. */
function updateTeamFields(form: HTMLFormElement) {
  const size = Number((form.elements.namedItem('teamSize') as HTMLSelectElement | null)?.value ?? 1);
  const box = form.querySelector<HTMLElement>('.team-only');
  if (!box) return;
  box.hidden = size <= 1;
  const campaign = (form.elements.namedItem('eventSize') as HTMLSelectElement).value === 'campaign';
  const countField = form.elements.namedItem('teamCount') as HTMLInputElement;
  countField.max = String(Math.min(campaign ? MAX_CAMPAIGN_TEAMS : MAX_TEAMS, Math.floor((campaign ? MAX_CAMPAIGN_PLAYERS : MAX_PLAYERS) / size)));
  countField.disabled = size === 1;
  const count = Number(countField.value) || 0;
  const lobbyPick = form.elements.namedItem('lobbyPick') as HTMLInputElement;
  lobbyPick.closest('label')!.hidden = campaign;
  lobbyPick.disabled = campaign || size === 1;
  const capacity = form.elements.namedItem('capacity') as HTMLInputElement;
  capacity.disabled = !campaign || size !== 1;
  capacity.closest('label')!.hidden = capacity.disabled;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  submit.textContent = t(campaign ? 'createCampaign' : 'createRoom');
  const teamHint = form.querySelector<HTMLElement>('[data-campaign-teams]')!;
  teamHint.hidden = !campaign;
  teamHint.textContent = t('campaignTeams').replace('{n}', String(count));
  const cap = form.querySelector<HTMLElement>('[data-capacity]');
  if (cap) cap.textContent = t('capacity').replace('{n}', String(size * count));
}

/** The expansion layout chosen in the host form: a preset, or the custom fields. */
function formLayout(form: HTMLFormElement): ExpansionLayout {
  const field = (n: string) => (form.elements.namedItem(n) as HTMLInputElement | HTMLSelectElement | null)?.value ?? '';
  const preset = field('layoutPreset');
  if (preset in EXPANSION_PRESETS) return EXPANSION_PRESETS[preset as keyof typeof EXPANSION_PRESETS];
  const areas = Math.min(MAX_AREAS, Math.max(1, Math.round(Number(field('areas')) || 1)));
  const pct = Math.min(80, Math.max(20, Number(field('startPct')) || 45));
  return { areas, startShare: pct / 100, sizes: field('sizes') === 'equal' ? 'equal' : 'graduated' };
}

/** Picture of floor 1 with the areas for sale, and each floor's area sizes and prices. */
function layoutPreviewHtml(layout: ExpansionLayout): string {
  const map = withExpansion(STARTER_MAP, layout);
  const rows = [map, ...(map.floors ?? [])].map((plan, i) => {
    const blocked = new Set(plan.blocked.map((b) => `${b.x},${b.y}`));
    const zs = (plan.zones ?? []).map((z) => {
      let n = 0;
      for (const [x0, y0, w, h] of z.rects) for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) if (!blocked.has(`${x},${y}`)) n++;
      return { n, price: z.price };
    });
    if (!zs.length) return '';
    const range = (a: number[], f: (v: number) => string) => (Math.min(...a) === Math.max(...a) ? f(a[0]) : `${f(Math.min(...a))}–${f(Math.max(...a))}`);
    return `<li>${t('layoutFloorRow').replace('{fl}', String(i + 1)).replace('{n}', String(zs.length))
      .replace('{c}', range(zs.map((z) => z.n), String)).replace('{p}', range(zs.map((z) => z.price), money))}</li>`;
  }).join('');
  return `${mapPreviewSvg(map)}<ul class="layout-sum">${rows}</ul><p class="muted small">${t('layoutNote')}</p>`;
}

/** Show the layout settings only while expansion is on, the custom fields only for Custom. */
function updateLayoutFields(form: HTMLFormElement) {
  const on = (form.elements.namedItem('expansion') as HTMLInputElement | null)?.checked ?? false;
  const box = form.querySelector<HTMLElement>('.expansion-only');
  if (!box) return;
  box.hidden = !on;
  const custom = form.querySelector<HTMLElement>('.layout-custom');
  if (custom) custom.hidden = (form.elements.namedItem('layoutPreset') as HTMLSelectElement).value !== 'custom';
  const preview = form.querySelector<HTMLElement>('[data-layout-preview]');
  if (preview && on) preview.innerHTML = layoutPreviewHtml(formLayout(form));
}

overlayEl.addEventListener('input', (ev) => {
  const target = ev.target as HTMLInputElement;
  const form = target.form;
  if (form?.dataset.form === 'join' && target.name === 'code') void previewRoom(form);
  if (form?.dataset.form !== 'host') return;
  if (target.name === 'assistance') updateAssistanceInfo(form);
  if (target.name === 'exercise') applyExercise(form, target.value);
  else if (!['title', 'teamSize', 'teamCount', 'eventSize', 'capacity', 'lobbyPick', 'lockEnrollment', 'competitionFormat', 'automatedProduction', 'assistance', 'rounds'].includes(target.name)) {
    (form.elements.namedItem('exercise') as HTMLSelectElement).value = '';
  }
  if (['exercise', 'scoring', 'manufacturedOnly', 'challengeEnabled'].includes(target.name)) {
    updateScoringFields(form);
    updateTierFields(form);
  }
  if (target.name === 'startTier' || target.name === 'maxTier') updateTierFields(form);
  updateTeamFields(form);
  updateLayoutFields(form);
  updateExerciseReview(form);
});

overlayEl.addEventListener('change', (ev) => {
  const field = ev.target as HTMLInputElement;
  if (field.name === 'advanced' && !field.form) pendingAdvanced = field.checked;
  const sel = ev.target as HTMLSelectElement;
  if (sel.dataset.saveSlot !== undefined) {
    slots.select(sel.value);
    showMenu();
    return;
  }
  if (sel.dataset.iconPack !== undefined) {
    setIconPack(sel.value);
    renderPalette();
    renderPanels(true);
    showMenu();
    return;
  }
  if (sel.dataset.move && hostView) {
    hostView.net.send({ t: 'move', player: sel.dataset.move, team: sel.value || null });
  }
});

overlayEl.addEventListener('click', (ev) => {
  const b = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
  if (!b || (b.type === 'submit' && b.form)) return;
  if (b.dataset.hostComplete && hostView) {
    hostView.net.send({ t: 'teamComplete', team: b.dataset.hostComplete, complete: b.dataset.on === '1' });
    return;
  }
  if (b.dataset.level) return startLevel(LEVELS[Number(b.dataset.level)]);
  if (b.dataset.tier) {
    pendingTier = Number(b.dataset.tier);
    return showMapChooser();
  }
  if (b.dataset.maxTier) {
    pendingMaxTier = Number(b.dataset.maxTier);
    return showMapChooser();
  }
  if (b.dataset.defectRate !== undefined) {
    pendingDefectRate = Number(b.dataset.defectRate);
    return showMapChooser();
  }
  if (b.dataset.creditLimit !== undefined) {
    pendingCreditLimit = Number(b.dataset.creditLimit);
    return showMapChooser();
  }
  if (b.dataset.map) {
    pendingMap = FREE_MAPS.find((f) => f.map.id === b.dataset.map)?.map ?? STARTER_MAP;
    return confirmNewGame();
  }
  switch (b.dataset.menu) {
    case 'lang':
      setLang(getLang() === 'en' ? 'zh' : 'en');
      applyStaticText();
      renderPalette();
      renderPanels(true);
      return showMenu();
    case 'join-game': return showJoinGame();
    case 'host-game': return showHostSetup();
    case 'analysis': return analyse();
    case 'practice': return showPracticeMenu();
    case 'continue': return startFree(false);
    case 'import': return $('#file-import').click();
    case 'new': return showMapChooser();
    case 'new-confirm': return startFree(true);
    case 'resume': return closeOverlay();
    case 'ask-restart': return confirmGameAction('restart');
    case 'ask-end': return confirmGameAction('end');
    case 'do-restart':
      if (mode.kind === 'level') return startLevel(mode.level);
      pendingMap = FREE_MAPS.find((f) => f.map.id === game.mapId)?.map ?? STARTER_MAP;
      pendingTier = game.rules.startTier ?? 1;
      pendingMaxTier = game.rules.maxTier ?? highestTier;
      pendingDefectRate = game.rules.defectRate ?? 0;
      pendingCreditLimit = game.rules.creditLimit ?? 0;
      pendingAdvanced = game.rules.advanced ?? false;
      return startFree(true, slots.active);
    case 'do-end':
      if (mode.kind === 'level') return showDebrief(true);
      if (!slots.clear()) return showMenu(t('slotClearFailed'));
      slots.selected = slots.active;
      return showFreeSummary();
    case 'leave-comp':
      leaveCompete();
      gameShown = false;
      return showMenu();
    case 'retry': if (mode.kind === 'level') startLevel(mode.level); return;
    case 'next': if (mode.kind === 'level') startLevel(LEVELS[LEVELS.indexOf(mode.level) + 1]); return;
    case 'menu': return showMenu();
    case 'rejoin': {
      const seat = loadSeat();
      if (seat) startCompete(seat);
      return;
    }
    case 'dashboard': return void checkDashboard(true);
    case 'host-close':
      closeHost();
      return showMenu();
    case 'host-start': {
      const waiting = hostView?.room ? notReadyTeams(hostView.room) : [];
      if (!waiting.length) hostView?.net.send({ t: 'start' });
      else if (Date.now() - startArmed < 3000) hostView?.net.send({ t: 'start', force: true });
      else {
        startArmed = Date.now();
        setHostNote(t('confirmForceStart').replace('{teams}', waiting.map((x) => `${teamName(x.no)} (${x.members}/${hostView!.room!.teamSize})`).join(', ')));
      }
      return;
    }
    case 'host-balance':
      hostView?.net.send({ t: 'balance' });
      return;
    case 'host-cancel': {
      const host = hostView;
      if (host?.room) showCancelConfirmation(host.seat, host.room, (room) => {
        if (hostView !== host) return;
        host.room = room;
        host.board = null;
        renderHost();
      });
      return;
    }
    case 'host-replace':
      if (hostView?.room?.status === 'cancelled') showHostSetup(hostView.room);
      return;
    case 'host-history':
      if (hostView) void showHistory(hostView.seat);
      return;
    case 'host-release':
      // An unplayed round cannot be approved. The server refuses too.
      if (hostView?.room?.resultsHeld && !hostView.board?.rows.some(row => row.unplayed) && approveResults()) hostView.net.send({ t: 'releaseResults', ...roundTag(hostView.room) });
      return;
    case 'host-restart': {
      const reason = restartReason();
      if (reason !== undefined) hostView?.net.send({ t: 'restartRound', reason, ...roundTag(hostView.room) });
      return;
    }
    case 'host-next':
      if (hostView?.room && anotherRound(hostView.room)) {
        hostView.net.send({ t: 'next', ...roundTag(hostView.room), round: hostView.room.round ?? 1 });
      }
      return;
    case 'host-pause':
    case 'host-resume':
      endArmed = 0;
      hostView?.net.send({ t: b.dataset.menu === 'host-pause' ? 'pause' : 'resume', ...roundTag(hostView.room) });
      return;
    case 'host-end':
      if (Date.now() - endArmed < 3000) hostView?.net.send({ t: 'end', ...roundTag(hostView.room) });
      else {
        endArmed = Date.now();
        const room = hostView?.room;
        setHostNote(t(room && Date.now() + serverOffset < room.startedAt ? 'confirmEndUnplayed' : 'confirmEnd'));
      }
      return;
  }
});

$('#btn-menu').onclick = () => showMenu();
$('#btn-lang').onclick = () => {
  setLang(getLang() === 'en' ? 'zh' : 'en');
  researchKey = '';
  applyStaticText();
  renderPalette();
  renderPanels(true);
};

// New game opens the map choice; the next step asks before the current factory is replaced.
$('#btn-new').onclick = () => {
  save();
  slots.selected = slots.active;
  showMapChooser();
};

function downloadSave(raw: string, slot = slots.active) {
  const blob = new Blob([raw], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `factory-ops-save-${slot === 1 ? '' : 'slot-' + slot + '-'}${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}
$('#btn-export').onclick = () => downloadSave(serialize(game));
$<HTMLInputElement>('#file-import').onchange = async (ev) => {
  const input = ev.target as HTMLInputElement;
  const f = input.files?.[0];
  if (!f) return;
  input.value = '';
  const fromMenu = overlayKind === 'menu';
  const slot = fromMenu ? slots.selected : slots.active;
  const current = game;
  try {
    const saved = decodeFreeSave(await f.text());
    rebuildOccupancy(saved, data);
    // A file read may finish after another factory has opened.
    if (current !== game || (fromMenu ? overlayKind !== 'menu' || slots.selected !== slot : overlayOpen)) return;
    const occupied = slots.read(slot) !== null || (gameShown && mode.kind === 'free' && slots.active === slot);
    const inComp = gameShown && mode.kind === 'compete';
    const load = () => openFactory(saved, slot, fromMenu ? 'importMenu' : 'importToolbar');
    if (!occupied && !inComp) return load();
    openOverlay(`<h2>${t('importSave')} · ${slotName(slot)}</h2>
      ${occupied ? `<p>${t('newGameReplaces')}</p>` : ''}
      ${inComp ? `<p>${t('newGameLeavesComp')}</p>` : ''}
      <div class="actions"><button data-import-confirm class="danger">${t('importSave')}</button>
      <button data-menu="${fromMenu ? 'menu' : 'resume'}" class="primary">${t('cancel')}</button></div>`);
    overlayKind = 'confirmNew';
    $('[data-import-confirm]').onclick = load;
  } catch {
    if (fromMenu && overlayKind === 'menu') showMenu(t('badSave'));
    else toast(t('badSave'));
  }
};

// ---------- competition: player ----------

let wasPreparing = false;
function preparationLeft(room: RoomInfo, offset = serverOffset) {
  return room.status === 'running' && room.preparationSec
    ? Math.max(0, (room.startedAt - (room.pausedAt ?? Date.now() + offset)) / 1000) : 0;
}
function isPreparing() {
  return mode.kind === 'compete' && !!mode.room && preparationLeft(mode.room) > 0;
}
function competitionClock(room: RoomInfo, offset = serverOffset) {
  const remaining = preparationLeft(room, offset);
  return remaining ? t('prepTitle') + ' ' + clock(remaining) : clock(roomTimeLeft(room, offset));
}

function competeTargetTick(): number {
  if (mode.kind !== 'compete' || !mode.room) return game.tick;
  const r = mode.room;
  if (r.status !== 'running') return game.tick;
  const end = Math.round((r.durationSec * 1000) / TICK_MS);
  return Math.max(0, Math.min(end, Math.floor(((r.pausedAt ?? Date.now() + serverOffset) - r.startedAt) / TICK_MS)));
}

function roomTimeLeft(r: RoomInfo, offset = serverOffset): number {
  if (r.status === 'lobby') return r.durationSec;
  if (r.status === 'ended' || r.status === 'cancelled') return 0;
  return Math.max(0, r.durationSec - ((r.pausedAt ?? Date.now() + offset) - r.startedAt) / 1000);
}

function requestSync(full = false) {
  if (mode.kind !== 'compete') return;
  const competition = mode;
  const now = Date.now();
  // A broken baseline cannot wait for the throttle: no further delta can apply to it.
  if (full) {
    competition.baseline.clear();
    if (competition.net.send({ t: 'sync', full: true })) {
      competition.lastSync = competition.fullSyncAt = now;
      competition.awaitingSync = true;
    }
    return;
  }
  // A second server correction during a drag needs a trailing snapshot too.
  const wait = competition.lastSync + 1500 - now;
  if (wait > 0) {
    competition.syncTimer ??= window.setTimeout(() => {
      competition.syncTimer = undefined;
      if (mode === competition && competition.room?.status === 'running') requestSync();
    }, wait);
    return;
  }
  clearTimeout(competition.syncTimer);
  competition.syncTimer = undefined;
  if (competition.net.send({ t: 'sync' })) {
    competition.lastSync = now;
    competition.awaitingSync = true;
  }
}

/** A new seed can reuse every factory and machine ID. Drop pending controls
 * and wait for the first authoritative snapshot before accepting input. */
function resetCompetitionRound(c: Competition) {
  clearTimeout(c.syncTimer);
  clearTimeout(c.boardPoll);
  c.syncTimer = undefined;
  c.lastSync = c.boardPoll = 0;
  c.board = null;
  c.boardAsOf = c.boardReceivedAt = c.snapshotDelivered = undefined;
  c.factoryReady = c.shownEnd = c.boardError = false;
  c.sent.clear(); // Keep sequence numbers increasing across rounds.
  dropHeld(c);
  c.ledger = newLedger();
  c.baseline.clear();
  c.awaitingSync = false;
  c.fullSyncAt = undefined;
  wasPreparing = dragging = false;
  gesture = edgePointer = dragStart = lastDrag = touchAim = null;
  dragPlaced.clear();
  sellConfirm = selectedZone = null;
  $<HTMLDialogElement>('#ops').close();
  if (researchOpen) setResearchOpen(false);
  if (prodOpen) setProdOpen(false);
  if (overlayEl.querySelector('[data-round-result]')) closeOverlay();
  game = createGame(STARTER_MAP, 1);
  resetView();
}

function onCompeteMessage(m: ServerMsg) {
  if (mode.kind !== 'compete') return;
  // A campaign board can be replayed on reconnect. Its timestamp describes the ranking.
  if (m.t === 'room' || m.t === 'snapshot' || m.t === 'delta') serverOffset = m.serverTime - Date.now();
  switch (m.t) {
    case 'room': {
      if (m.room.status === 'cancelled') return showCompetitionCancelled();
      if ((m.room.round ?? 1) < (mode.room?.round ?? 1)) break;
      const before = mode.room?.status;
      if (mode.room?.round === m.room.round && (m.room.attempt ?? 0) < (mode.room?.attempt ?? 0)) break;
      if (mode.room && (mode.room.round !== m.room.round || mode.room.attempt !== m.room.attempt)) {
        mode.room = m.room;
        resetCompetitionRound(mode);
      }
      mode.room = mode.seat.campaignCode && mode.board?.final ? { ...m.room, status: 'ended' } : m.room;
      scheduleCampaignBoardFallback(mode, before !== mode.room.status);
      if (before !== mode.room.status) applyStaticText();
      if (mode.seat.campaignCode && mode.board?.final) showCompeteResults();
      break;
    }
    case 'delta':
    case 'snapshot': {
      const state = mode.baseline.receive(m);
      if (state === null) {
        // Missing or diverging baseline: reconcile from a full snapshot. Deltas
        // already in flight are dropped until the requested snapshot arrives.
        if (!(Date.now() - (mode.fullSyncAt ?? 0) < 3000)) requestSync(true);
        break;
      }
      mode.fullSyncAt = undefined;
      mode.awaitingSync = false;
      let s: GameState;
      try { s = readSnapshot(state); }
      catch {
        mode.factoryReady = false;
        if (m.t === 'delta') requestSync(true);
        break;
      }
      rebuildOccupancy(s, data);
      const resized = s.width !== game.width || s.height !== game.height;
      const tierChanged = (s.rules.startTier ?? 1) !== (game.rules.startTier ?? 1);
      // A replacement can occupy exactly the same cells, even with the same model.
      // Retire the old controls before a pending click can affect its successor.
      const was = selected && getEntity(game, selected.x, selected.y), now = selected && getEntity(s, selected.x, selected.y);
      const changed = selected && (was?.id !== now?.id || (was?.nonce ?? null) !== (now?.nonce ?? null));
      const saleChanged = sellPending && !sameActionTargets(s, bindActionTargets(game, { type: 'sell', ...sellPending }));
      if (changed) {
        inspectMachine(undefined);
        sellConfirm = null;
      }
      if (saleChanged) sellPending = null;
      if (changed || saleChanged) toast(errorText(STALE_TARGET));
      game = s;
      if (mode.seat.campaignCode && mode.room?.mission) {
        mode.snapshotDelivered = missionDelivered(s.stats, mode.room.mission);
      }
      mode.factoryReady = true;
      // A snapshot can cross an optimistic placement still in flight. The
      // server sends acks in order, so reconcile once the queued actions land.
      if ((mode.sent.size || mode.held?.length) && mode.room?.status === 'running') requestSync();
      // Keep in-flight actions pending until their individual acknowledgements arrive.
      if (tierChanged) viewFloor = s.rules.startTier ?? 1;
      if (resized || tierChanged) resize();
      researchKey = '';
      renderPalette();
      break;
    }
    case 'ack': {
      mode.net.latency.end(m.seq, performance.now());
      const edit = mode.sent.get(m.seq);
      const tick = edit?.tick;
      mode.sent.delete(m.seq);
      // Before releasing or dropping queued commands, which may add to the discarded count.
      // Unmatched corrections still trigger a refresh but do not belong to this round’s counts.
      if (edit) recordAck(mode.ledger, edit, m);
      const nonce = mode.placing?.get(m.seq);
      if (nonce !== undefined) {
        mode.placing!.delete(m.seq);
        // Discard commands aimed at a rejected prediction; release the rest in order.
        if (!m.ok || (m.nonce !== undefined && m.nonce !== nonce)) dropHeld(mode, nonce);
        releaseHeld(mode);
      }
      if (!m.ok) {
        if (m.error) toast(errorText(m.error));
        if (m.error !== STALE_TARGET) requestSync();
      } else if (tick !== undefined && tick !== m.tick) requestSync();
      break;
    }
    case 'board':
      if ((m.attempt ?? 0) !== (mode.room?.attempt ?? 0) || m.campaignCode !== mode.seat.campaignCode || (m.round ?? 1) !== (mode.room?.round ?? 1)) break;
      if (m.campaignCode) {
        if (mode.board?.final || (!m.final && mode.boardAsOf !== undefined && m.serverTime <= mode.boardAsOf)) break;
        mode.boardAsOf = m.serverTime;
        receiveCampaignBoard(mode, { ...m, asOf: m.serverTime });
        break;
      }
      mode.board = m;
      // The terminal board is sent after the room status, including on a reconnect.
      if (mode.room?.status === 'ended' && m.final !== false) showCompeteResults();
      break;
    case 'error':
      toast(errorText(m.message));
      break;
  }
  renderPanels(true);
}

function startCompete(seat: PlayerSeat) {
  if (mode.kind === 'compete' && mode.seat.code === seat.code
      && mode.seat.playerId === seat.playerId && mode.net.status !== 'failed') {
    closeOverlay();
    return;
  }
  leaveCompete();
  save();
  // delta=2 requests incremental updates on compact factory grids; older servers ignore it and send full snapshots.
  const url = wsUrl(`/api/rooms/${seat.code}/ws?id=${encodeURIComponent(seat.playerId)}&token=${encodeURIComponent(seat.token)}&delta=2`);
  mode = { kind: 'compete', seat, net: null as unknown as Net, room: null, board: null, seq: 0, sent: new Map(), ledger: newLedger(), factoryReady: false, lastSync: 0, shownEnd: false, boardPoll: 0, boardFetching: false, boardError: false,
    baseline: new SyncBaseline(), awaitingSync: false };
  const competition = mode;
  competition.net = new Net(url, onCompeteMessage, (status) => {
    if (mode !== competition) return;
    if (status !== 'open') {
      // Each connection starts from the full snapshot the server sends on connect.
      // Edits without a reply are uncertain: only that snapshot shows whether they were saved.
      competition.factoryReady = false;
      recordDisconnect(competition.ledger, competition.sent.size, 0);
      dropHeld(competition);
      competition.sent.clear();
      competition.baseline.clear();
      competition.awaitingSync = false;
      competition.fullSyncAt = undefined;
    }
    scheduleCampaignBoardFallback(competition);
    renderPanels(true);
  });
  // Show the floor plan until the first snapshot arrives.
  game = createGame(STARTER_MAP, 1);
  closeOverlay();
  resetView();
}

function receiveCampaignBoard(competition: Competition, board: BoardMsg) {
  competition.board = board;
  competition.boardReceivedAt = Date.now();
  competition.boardError = false;
  if (board.final && competition.room) {
    competition.room = { ...competition.room, status: 'ended' };
    applyStaticText();
    showCompeteResults();
  }
  scheduleCampaignBoardFallback(competition);
}

function campaignBoardFallbackDelay(competition: Competition) {
  if (!competition.seat.campaignCode || competition.board?.final || (competition.room?.resultsHeld && competition.net.status === 'open')) return 0;
  if (competition.net.status === 'failed') return 30000;
  if (competition.net.status !== 'open' || !competition.room) return 0;
  if (!competition.room.campaignBoardPush) return 4500; // Older room servers use the HTTP board.
  // Reading the board also starts delivery for a running campaign created before the upgrade.
  if (competition.room.status === 'running' && competition.boardAsOf === undefined) return 30000;
  // A campaign completed before the upgrade may only have an archived HTTP result.
  return competition.room.status === 'ended' ? 15000 : 0;
}

function scheduleCampaignBoardFallback(competition: Competition, phaseChanged = false) {
  const delay = campaignBoardFallbackDelay(competition);
  if (!delay || phaseChanged) {
    clearTimeout(competition.boardPoll);
    competition.boardPoll = 0;
  }
  if (delay && !competition.boardPoll && !competition.boardFetching) {
    competition.boardPoll = window.setTimeout(() => {
      competition.boardPoll = 0;
      void fetchCampaignBoardFallback(competition);
    }, delay + Math.random() * 1000);
  }
}

async function fetchCampaignBoardFallback(competition: Competition) {
  const { seat } = competition;
  if (!seat.campaignCode || mode !== competition || !campaignBoardFallbackDelay(competition)) return;
  competition.boardFetching = true;
  const path = competitionPath(seat.campaignCode);
  const auth = new URLSearchParams({ room: seat.code, id: seat.playerId, token: seat.token });
  try {
    const board = await api<BoardMsg & { cancelled?: boolean }>(`${path}/board?${auth}`);
    if (mode === competition && board.cancelled) return showCompetitionCancelled();
    if (board.final && !competition.room && mode === competition) {
      const info = await api<RoomInfo>(`${path}/info`);
      competition.room ??= info;
    }
    // The socket may have recovered and supplied newer standings during either request.
    if (mode !== competition || !campaignBoardFallbackDelay(competition) ||
        (board.round ?? 1) !== (competition.room?.round ?? 1) || (board.attempt ?? 0) !== (competition.room?.attempt ?? 0)) return;
    if (competition.room?.campaignBoardPush && !board.final) {
      if (competition.room.status !== 'running' || competition.boardAsOf !== undefined) return;
      competition.boardAsOf = board.asOf ?? 0;
    }
    receiveCampaignBoard(competition, board);
  } catch {
    if (mode === competition && campaignBoardFallbackDelay(competition)) competition.boardError = true;
  } finally {
    competition.boardFetching = false;
    if (mode === competition) {
      scheduleCampaignBoardFallback(competition);
      renderPanels(true);
    }
  }
}

function leaveCompete() {
  if (mode.kind === 'compete') {
    clearTimeout(mode.boardPoll);
    clearTimeout(mode.syncTimer);
    mode.net.close();
    // Until the next game is ready, the room snapshot must never be autosaved as Free Play.
    gameShown = false;
    mode = { kind: 'free' };
  }
}

const teamName = (no: number) => t('teamN').replace('{n}', String(no));

/** A leaderboard name: the player, or the team with its members. */
function rowName(r: BoardRow, withMembers: boolean): string {
  if (r.teamNo === undefined) return esc(r.name);
  const members = r.members?.length ? `<span class="members">${esc(r.members.join(', '))}</span>` : '';
  return `<strong>${esc(teamName(r.teamNo))}</strong>${withMembers ? members : ''}`;
}

function worthDetails(row: BoardRow): string {
  if (!row.worth) return '';
  const { cash, equipment, land } = row.worth;
  return `<small class="members">${t('cash')} ${moneyExact(cash)} · ${t('equipmentValue').replace('{rate}', pct(data.refundRate))} ${moneyExact(equipment)} · ${t('landPaid')} ${moneyExact(land)}</small>`;
}

function tierRangeText(start = 1, max = highestTier): string {
  return t('tierRange').replace('{start}', String(start)).replace('{max}', String(max));
}

function scoringRule(mode = 'worth', target = false, budget?: number): string {
  if (mode === 'worth') return t('openFactoryRule');
  const parts = [t('scoreRule_' + mode)];
  const minimum = ['quality', 'efficiency', 'roi'].includes(mode);
  if (target) parts.push(t('challengeRule'));
  else if (minimum) parts.push(t('scoreMinimum').replace('{n}', String(MIN_GOOD_SALES)));
  if (target || minimum) parts.push(t('scoreTie'));
  if (budget === undefined && ['roi', 'investment', 'balanced'].includes(mode)) parts.push(t('capitalRule'));
  return parts.join(' ');
}

function competitionBrief(room: Pick<RoomInfo, 'mission' | 'scoring' | 'challenge' | 'scenario' | 'durationSec' | 'preparationSec' | 'lockEnrollment' | 'competitionFormat' | 'automatedProduction' | 'attempt' | 'roundAttempt' | 'rounds' | 'round' | 'startTier' | 'maxTier'>): string {
  const scoring = room.mission
    ? t('deliveryBrief').replace('{n}', String(room.mission.quantity))
      .replace('{item}', itemName(room.mission.item)).replace('{min}', String(room.durationSec / 60))
      + (room.mission.manufacturedOnly ? ' ' + t('manufacturedOnly') : '')
    : scoringRule(room.scoring, !!room.challenge, room.scenario?.capitalBudget);
  const challenge = room.challenge;
  const target = challenge ? t('challengeBrief').replace('{n}', String(challenge.quantity))
    .replace('{item}', itemName(challenge.item)).replace('{q}', String(challenge.minQuality)) + ' ' : '';
  const timing = room.preparationSec
    ? tr(`Preparation ${room.preparationSec / 60} min, then ${room.durationSec / 60} min of production. `,
        `準備 ${room.preparationSec / 60} 分鐘，接著生產 ${room.durationSec / 60} 分鐘。`) : '';
  const enrollment = room.lockEnrollment ? t('enrollmentNotice') + ' ' : '';
  return `${formatBrief(room)}${roundBrief(room)}${timing}${enrollment}${target}${scoring} ${tierRangeText(room.startTier, room.maxTier)}${scenarioBrief(room.scenario)}`;
}

function finishTime(row: BoardRow, ended: boolean): string {
  if (!row.mission) return '–';
  if (row.mission.finishTick === null) return t(ended ? 'unfinished' : 'inProgress');
  const tenths = Math.round(row.mission.finishTick * TICK_MS / 100);
  return `${clock(Math.floor(tenths / 10))}.${tenths % 10}`;
}

function delivered(row: BoardRow, mission: DeliveryMission): string {
  return row.mission ? `${row.mission.delivered} / ${mission.quantity}` : '–';
}

function scoreText(row: BoardRow, mode: RoomInfo['scoring'], digits: number): string {
  if (mode === 'profit') return moneyExact(row.profit);
  if (row.score == null) return row.score === null ? t('scorePending') : '—';
  if (mode === 'operating' || mode === 'investment') return moneyExact(row.score);
  return (digits ? row.score.toFixed(digits) : String(row.score))
    + (mode === 'quality' || mode === 'roi' ? '%' : mode === 'lead' ? ' s' : '');
}

function targetProgress(row: BoardRow, target: NonNullable<RoomInfo['challenge']>): string {
  // A value just below the threshold must not round up to an apparent pass.
  const quality = row.qualityPct === undefined ? '—'
    : row.qualityPct < target.minQuality && Number(row.qualityPct.toFixed(2)) === target.minQuality
      ? '&lt;' + target.minQuality + '%' : row.qualityPct.toFixed(2) + '%';
  return `${row.manufacturedSold ?? 0} / ${target.quantity} · ${quality} / ${target.minQuality}%`;
}

function boardTable(rows: BoardRow[], youId: string | undefined, full: boolean, room: RoomInfo | null): string {
  if (!rows.length) return `<p class="muted">${t('noPlayers')}</p>`;
  const digits = scoreDigits(rows, room?.scoring);
  const nameHead = rows[0].teamNo !== undefined ? t('team') : t('name');
  const mission = room?.mission;
  const custom = !mission && room?.scoring && room.scoring !== 'worth';
  const columns = mission ? [t('deliveryProgress'), t('finishTime')]
    : full ? [t('netWorth'), t('revenue'), tr('All/min · 60 s','全部良品／分 · 近 60 秒'), room?.scenario?.advanced ? tr('On site','廠內存貨') : 'WIP', tr('Lead · 60 s','前置時間 · 近 60 秒')] : [t('netWorth')];
  if (custom) {
    if (!full) columns.pop();
    if (full && room.challenge) columns.unshift(t('challengeProgress'));
    columns.unshift(t('score_' + room.scoring));
  }
  if (full) columns.push(conditionHeading());
  const head = [t('rank'), nameHead, ...columns].map(h => `<th>${h}</th>`).join('');
  const body = rows.map((r) => {
    const cells = mission
      ? `<td>${delivered(r, mission)}</td><td>${finishTime(r, room.status === 'ended')}</td>`
      : custom && !full ? `<td>${scoreText(r, room.scoring, digits)}</td>`
      : `${custom ? `<td>${scoreText(r, room.scoring, digits)}</td>` : ''}${room?.challenge ? `<td>${targetProgress(r, room.challenge)}${targetGap(r, room.challenge, room.status === 'ended')}</td>` : ''}<td>${moneyExact(r.netWorth)}${full ? worthDetails(r) : ''}</td>${full
        ? `<td>${moneyExact(r.revenue)}</td><td>${r.throughputPerMin.toFixed(1)}</td><td>${r.wip}</td><td>${r.throughputPerMin ? `${r.leadSec.toFixed(1)} s` : '—'}</td>` : ''}`;
    return `<tr class="${r.id === youId ? 'you' : ''}"><td>${r.rank || '—'}</td><td>${rowName(r, full)}</td>${cells}${full ? `<td>${factorySnapshot(r, !!mission, moneyExact)}</td>` : ''}</tr>`;
  }).join('');
  const precision = custom && (!digits || digits > (room.scoring === 'balanced' ? 6 : 3))
    ? `<p class="muted small">${t('preciseRank')}</p>` : '';
  const notice = rows.some(r => r.unplayed) ? `<p class="warn">${t('roundUnplayed')}</p>`
    : room?.status === 'ended' && noMissionWinner(rows) ? `<p class="muted small">${t('missionNoFinisher')}</p>` : '';
  const table = notice + precision + `<table class="board${full ? ' full' : ''}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
  return full ? `${hostSummary(rows)}<div class="factory-table">${table}</div>${room?.status === 'ended' ? winningPlan(rows) : ''}` : table;
}

function ownScore(row: BoardRow | undefined, room: RoomInfo | null, snapshotDelivered?: number): string {
  if (!row && snapshotDelivered === undefined) return '';
  if (room?.mission) {
    const count = Math.min(room.mission.quantity, Math.max(row?.mission?.delivered ?? 0, snapshotDelivered ?? 0));
    return `<div class="row"><span>${t('deliveryProgress')}</span><strong>${count} / ${room.mission.quantity}</strong></div>
      ${row ? `<div class="row"><span>${t('finishTime')}</span><strong>${finishTime(row, room.status === 'ended')}</strong></div>` : ''}`;
  }
  if (!row) return '';
  if (room?.scoring && room.scoring !== 'worth') {
    const count = row.manufacturedSold;
    return `<div class="row"><span>${t('score_' + room.scoring)}</span><strong>${scoreText(row, room.scoring, scoreDigits(mode.kind === 'compete' ? mode.board?.rows ?? [] : [], room.scoring))}</strong></div>
      ${room.challenge ? `<div class="row"><span>${esc(itemName(room.challenge.item))}</span><strong>${targetProgress(row, room.challenge)}</strong></div>${targetGap(row, room.challenge, room.status === 'ended')}`
        : count === undefined ? '' : `<div class="row"><span>${t('manufacturedSales')}</span><strong>${count}</strong></div>`}`;
  }
  return `<div class="row"><span title="${t('netWorthHint')}">${t('netWorth')}</span><strong>${moneyExact(row.netWorth)}</strong></div>${worthDetails(row)}`;
}

function campaignBoardFreshness(competition: Competition): string {
  if (!competition.seat.campaignCode || competition.room?.status !== 'running' || competition.board?.final) return '';
  if (competition.board?.stale) return `<span class="board-freshness is-waiting">${t('standingsStale')}</span>`;
  const asOf = competition.board?.asOf;
  const now = Date.now();
  const age = asOf !== undefined ? now + serverOffset - asOf : now - (competition.boardReceivedAt ?? now);
  const label = standingsFreshness(competition.board && competition.net.status === 'open' ? age : undefined, asOf === undefined);
  return `<span class="board-freshness${label.waiting ? ' is-waiting' : ''}">${label.text}</span>`;
}

function renderCompetePanel() {
  if (mode.kind !== 'compete' || pointerDownInPanel) return;
  const r = mode.room;
  const b = mode.board;
  const campaign = mode.seat.campaignCode;
  const net: NetStatus = mode.net.status;
  const conn = net === 'open' || net === 'connecting' && !r ? '' : `<p class="warn">${t(net === 'failed' ? 'connFailed' : 'reconnecting')}</p>`;
  const held = mode.held?.length ?? 0;
  const pending = mode.sent.size + held;
  const syncText = r?.status === 'running'
    ? syncStatusText(t, syncPhase(mode.net.isOpen, mode.factoryReady, pending, mode.awaitingSync), pending, mode.net.latency.ms, held) : '';
  const notes = r && (r.status === 'running' || r.status === 'ended') ? syncNotices(t, {
    open: mode.net.isOpen,
    prepPending: [...mode.sent.values()].filter(e => e.preparing).length + (mode.held?.filter(h => h.preparing).length ?? 0),
    ledger: mode.ledger,
    toProduction: r.status === 'running' && r.preparationSec ? r.startedAt - (r.pausedAt ?? Date.now() + serverOffset) : undefined,
    timeUp: r.status === 'ended' || roomTimeLeft(r) <= 0,
  }) : [];
  const state = !r ? '…' : r.status === 'lobby' ? t('compWaiting') : r.status === 'ended' ? t(campaign && !b?.final && !r.resultsHeld ? 'finalisingBoard' : 'compEnded')
    : r.pausedAt !== undefined ? t('compPaused') : !mode.factoryReady ? t('waitingForFactory') : '';
  const you = b?.you;
  const freshness = campaignBoardFreshness(mode);
  setHtml(levelEl, `
    <div class="level-head"><span class="badge">🏁</span><div><strong>${esc(r?.title ?? t('competition'))}</strong>
      <div class="muted">${t(campaign ? 'campaignCode' : 'roomCode')} ${esc(campaign ?? mode.seat.code)}${campaign ? '' : ` · ${t('players')} ${r?.playerCount ?? '…'}`}${r && r.teamSize > 1 ? ` · ${t('teamsOf').replace('{n}', String(r.teamSize))}` : ''}</div></div></div>
    ${conn}
    ${r?.resultsHeld ? `<p class="warn" role="status">${waitingApproval()}</p>` : ''}
    ${r?.hostOnline === false ? `<p class="warn">${tr('Instructor disconnected. The server clock continues unless paused.', '教師已離線。除非暫停，伺服器仍會計時。')}</p>` : ''}
    ${syncText ? `<p class="muted small" data-sync-status>${esc(syncText)}</p>` : ''}
    ${notes.length ? `<ul class="sync-notes" data-sync-notes role="status">${notes.map(n => `<li class="is-${n.level}" data-note="${n.key}">${esc(n.text)}</li>`).join('')}</ul>` : ''}
    ${r ? `<p class="muted small" data-assistance="${assistance()}">${t('assistance')} · ${t('assistance_' + assistance())}</p>` : ''}
    ${state ? `<p class="brief">${state}</p>` : ''}
    ${isPreparing() ? `<p class="prep-note">${t('prepPlan')}</p>` : ''}
    ${r ? `<p class="brief">${esc(competitionBrief(r))}</p>` : ''}
    ${r?.mission ? `<p class="muted small">${t(r.mission.manufacturedOnly ? 'localCounting' : 'deliveryCounting')}</p>` : ''}
    ${r && r.teamSize > 1 ? playerTeamHtml(r) : ''}
    <div class="goal">
      <div class="row"><span>${t('timeLeft')}</span><strong class="${r && r.status === 'running' && roomTimeLeft(r) < 60 ? 'urgent' : ''}">${r ? competitionClock(r) : '…'}</strong></div>
      ${you ? `<div class="row"><span>${t('yourRank')}</span><strong>${you.rank || '—'} / ${b!.total}</strong></div>` : ''}
      ${mode.factoryReady && r?.scenario?.capitalBudget !== undefined
        ? `<div class="row"><span>${t('capitalRemaining')}</span><strong>${money(Math.max(0, r.scenario.capitalBudget - (game.stats.capitalSpent ?? 0)))}</strong></div>` : ''}
      ${ownScore(you, r, r?.status === 'running' ? mode.snapshotDelivered : undefined)}
    </div>
    <h3 class="board-heading">${t(campaign ? 'campaignBoard' : 'leaderboard')}${freshness}</h3>
    ${mode.boardError ? `<p class="warn">${t('boardRetry')}</p>` : ''}
    ${b ? boardTable(b.rows, b.you?.id, false, r) : freshness ? '' : `<p class="muted">${t(campaign && r?.status !== 'lobby' ? 'boardLoading' : 'compWaiting')}</p>`}
    ${r && (r.mission || !r.scoring || r.scoring === 'worth') ? `<p class="muted small">${t(r.mission ? 'deliveryRanking' : 'netWorthHint')}</p>` : ''}
    <div class="actions"><button data-act="leave">${t('leave')}</button></div>`);
}

function showCompetitionCancelled() {
  if (mode.kind !== 'compete') return;
  const seat = loadSeat();
  if (seat?.code === mode.seat.code && seat.playerId === mode.seat.playerId) saveSeat(null);
  leaveCompete();
  gameShown = false;
  openOverlay(`<header class="modal-head"><h1>${t('compCancelled')}</h1></header>
    <p>${t('compCancelledPlayer')}</p><div class="actions"><button data-menu="menu" class="primary">${t('backToMenu')}</button></div>`);
}

function showCompeteResults() {
  if (mode.kind !== 'compete' || mode.shownEnd) return;
  mode.shownEnd = true;
  const b = mode.board;
  const you = b?.you;
  openOverlay(`
    <header class="modal-head" data-round-result><div><p class="muted">${t('competition')} · ${esc(mode.seat.campaignCode ?? mode.seat.code)}</p><h1>${t('finalResults')}</h1></div></header>
    ${mode.room ? `<p>${esc(competitionBrief(mode.room))}</p>` : ''}
    ${mode.room && anotherRound(mode.room) ? `<p role="status">${tr('Stay connected. The instructor starts the next round.', '請保持連線，教師將開始下一回合。')}</p>` : ''}
    ${b ? seriesTable(b.rows, you) : ''}
    ${you ? `<p class="big-rank">${you.series ? tr('Your round rank','本回合名次') : t('yourRank')}: <strong>${you.rank || '—'}</strong> / ${b!.total}</p><div class="goal">${ownScore(you, mode.room)}</div>` : ''}
    ${mode.room?.mission ? `<p class="muted small">${t('deliveryRanking')}</p>` : ''}
    <div data-debrief></div>
    ${you && b && b.final !== false && mode.room?.status === 'ended' ? finalComparison(b.rows, you, moneyExact) : ''}
    ${b ? boardTable(b.rows, b.you?.id, false, mode.room) + winningPlan(b.rows) : ''}
    <button data-menu="analysis">${opsTitle()}</button>
    <div class="actions"><button data-menu="menu" class="primary">${t('backToMenu')}</button></div>`, true);
  if (b?.final && mode.room?.status === 'ended') mountDebrief(overlayEl, mode.room, b.rows, you);
}

/** The player's team box: team, code and members, plus team choice while in the lobby. */
function playerTeamHtml(r: RoomInfo): string {
  if (mode.kind !== 'compete') return '';
  const campaign = !!mode.seat.campaignCode;
  const me = mode.seat.playerId;
  const teams = r.teams ?? [];
  const mine = teams.find((x) => x.id === r.yourTeam);
  const memberList = (team: TeamInfo) => team.members.map((m) => `<span class="chip${m.id === me ? ' me' : ''}">${esc(m.name)}</span>`).join('') || `<span class="muted">${t('emptyTeam')}</span>`;
  const teamCode = mine && (campaign ? `T${mine.no}` : mine.code);
  const head = mine
    ? `<div class="row"><span>${t('yourTeam')}</span><strong>${esc(teamName(mine.no))}</strong></div>
       ${teamCode ? `<div class="row"><span title="${t('teamCodeHint')}">${t('teamCode')}</span><strong class="code">${esc(teamCode)}</strong></div>` : ''}
       <div class="chips">${memberList(mine)}</div>
       ${campaign ? '' : completeHtml(r, mine)}`
    : `<p class="muted">${t(r.status === 'lobby' ? (r.lobbyPick ? 'pickTeamHint' : 'waitTeamHint') : 'noTeam')}</p>`;
  let pick = '';
  if (!campaign && r.status === 'lobby' && r.lobbyPick) {
    pick = `<div class="team-pick">${teams.map((x) => {
      const closed = x.members.length >= r.teamSize || x.complete;
      const here = x.id === r.yourTeam;
      const count = x.complete && x.members.length < r.teamSize ? t('completeShort') : `${x.members.length}/${r.teamSize}`;
      return `<button data-team="${x.id}" ${closed && !here ? 'disabled' : ''} class="${here ? 'on' : ''}">${esc(teamName(x.no))} <span class="muted">${count}</span></button>`;
    }).join('')}</div>`;
  }
  return `<div class="team-box">${head}${pick}</div>`;
}

/**
 * The "We're complete" switch for a team that is not full: a complete team takes no more
 * players (no auto-placement, team code or late joiners) and does not hold back the start.
 */
function completeHtml(r: RoomInfo, team: TeamInfo): string {
  if (r.status === 'ended' || team.members.length >= r.teamSize) return '';
  return team.complete
    ? `<p class="muted small">${t('teamIsComplete')}</p><button data-complete="0">${t('reopenTeam')}</button>`
    : `<button data-complete="1" title="${t('completeHint')}">${t('weAreComplete')}</button>`;
}

// ---------- competition: menu forms ----------

function showJoinGame() {
  const seat = loadSeat();
  const params = new URLSearchParams(location.search);
  const prefill = normaliseCompetitionCode(params.get('join') ?? '');
  const teamPrefill = normaliseTeamCode(params.get('team') ?? '');
  openOverlay(`<header class="modal-head"><h1>${t('joinComp')}</h1><button data-menu="menu">${t('backToMenu')}</button></header>
    <div class="comp-grid">
      <form data-form="join" autocomplete="off">
        <label class="join-field">${t('competitionCode')}<input name="code" minlength="${CODE_LENGTH}" maxlength="${CAMP_CODE_LENGTH}" value="${esc(prefill)}" autocapitalize="characters" spellcheck="false" required></label>
        <label class="join-field">${t('yourName')}<input name="name" maxlength="24" value="${esc(seat?.name ?? '')}" required></label>
        <label class="join-field">${t('teamCodeOptional')}<input name="team" maxlength="4" value="${esc(teamPrefill)}" autocapitalize="characters" spellcheck="false"></label>
        <div data-room-preview aria-live="polite" hidden></div>
        <div class="actions"><button type="submit" class="primary">${t('join')}</button>
          ${seat ? `<button type="button" data-menu="rejoin">${t('rejoin')} ${esc(seat.campaignCode ?? seat.code)}</button>` : ''}</div>
        <p class="form-error" data-error></p>
      </form>
    </div>`);
  overlayKind = 'confirmNew';
  void previewRoom(overlayEl.querySelector<HTMLFormElement>('form[data-form="join"]')!);
}

function showHostSetup(previous?: RoomInfo) {
  closeHost();
  const setup = previous ?? DEFAULT_COMPETITION;
  const sizeOpts = Array.from({ length: MAX_TEAM_SIZE }, (_, i) => i + 1)
    .map((n) => `<option value="${n}" ${n === 3 ? 'selected' : ''}>${n === 1 ? t('soloOption') : t('teamSizeOption').replace('{n}', String(n))}</option>`).join('');
  openOverlay(`<header class="modal-head"><h1>${t('hostComp')}</h1><button data-menu="menu">${t('backToMenu')}</button></header>
    ${previous ? `<p class="muted">${t('replacementSetup')}</p>` : ''}
    <div class="comp-grid">
        <form data-form="host" autocomplete="off">
        <label class="join-field">${t('compTitle')} <input name="title" maxlength="60"></label>
        <label class="inline-label">${t('eventSize')} <select name="eventSize"><option value="classroom">${t('classroom')}</option><option value="campaign">${t('campaign')}</option></select></label>
        <label class="inline-label">${t('assistance')} <select name="assistance" aria-describedby="assistance-info">
          <option value="guided">${t('assistance_guided')}</option>
          <option value="standard">${t('assistance_standard')}</option>
          <option value="exam">${t('assistance_exam')}</option>
        </select></label>
        <p class="muted small" id="assistance-info"></p>
        ${exercisePicker(!!previous)}
        <label class="inline-label">${t('scoringMode')} <select name="scoring">${SCORING_MODES.map(key => `<option value="${key}">${t(key === 'worth' ? 'netWorth' : 'score_' + key)}</option>`).join('')}<option value="delivery">${t('deliveryMission')}</option></select></label>
        <fieldset class="mission-fields" data-mission-fields disabled hidden>
          <label class="inline-label"><input name="manufacturedOnly" type="checkbox"> ${t('manufacturedOnly')}</label>
          <label class="inline-label">${t('deliveryItem')} <select name="deliveryItem" required>${deliveryItems().map(id => `<option value="${id}" ${id === 'steel_sheet' ? 'selected' : ''}>${esc(itemName(id))}</option>`).join('')}</select></label>
          <label class="inline-label">${t('deliveryQuantity')} <input name="deliveryQuantity" type="number" min="1" step="1" value="100" required></label>
          <p class="muted small">${t('deliveryRanking')}</p>
        </fieldset>
        <label class="check" hidden><input type="checkbox" name="challengeEnabled"> ${t('challengeEnabled')}</label>
        <fieldset class="mission-fields" data-challenge-fields disabled hidden>
          <legend>${t('challengeEnabled')}</legend>
          <label class="inline-label">${t('deliveryItem')} <select name="challengeItem" required>${deliveryItems(Infinity, true).map(id => `<option value="${id}" ${id === 'steel_sheet' ? 'selected' : ''}>${esc(itemName(id))}</option>`).join('')}</select></label>
          <label class="inline-label">${t('challengeQuantity')} <input name="challengeQuantity" type="number" min="1" step="1" value="${MIN_GOOD_SALES}" required></label>
          <label class="inline-label">${t('challengeQuality')} <input name="challengeQuality" type="number" min="0" max="100" step="1" value="90" required></label>
        </fieldset>
        <p class="muted small" data-scoring-rule>${t('openFactoryRule')}</p>
        ${formatFields()}
        <label class="inline-label">${t('prepMinutes')} <input name="preparation" type="number" min="0" max="${MAX_PREPARATION_MIN}" step="1" required aria-describedby="prep-help"></label>
        <p class="muted small" id="prep-help">${t('prepHint')}</p>
        <label class="check"><input name="lockEnrollment" type="checkbox"> ${t('lockEnrollment')}</label>
        <label class="inline-label">${t('durationMin')} <input name="duration" type="number" min="${MIN_DURATION_MIN}" max="${MAX_DURATION_MIN}" required></label>
        <label class="inline-label">${tr('Rounds', '回合數')} <select name="rounds" aria-describedby="series-help">
          <option>1</option><option>3</option><option>5</option>
        </select></label>
        <p class="muted small" id="series-help" hidden>${seriesRules()}</p>
        <label class="inline-label">${t('format')} <select name="teamSize" data-team-size>${sizeOpts}</select></label>
        <label class="check"><input name="expansion" type="checkbox"> ${t('expansionOption')}</label>
        <div class="expansion-only">
          <label class="inline-label">${t('areaLayout')} <select name="layoutPreset">
            <option value="few">${t('layoutFew')}</option><option value="standard" selected>${t('layoutStandard')}</option>
            <option value="many">${t('layoutMany')}</option><option value="custom">${t('layoutCustom')}</option></select></label>
          <div class="layout-custom" hidden>
            <label class="inline-label">${t('areasPerFloorField')} <input name="areas" type="number" min="1" max="${MAX_AREAS}" value="${EXPANSION_PRESETS.standard.areas}"></label>
            <label class="inline-label">${t('startShareField')} <input name="startPct" type="number" min="20" max="80" step="5" value="${Math.round(EXPANSION_PRESETS.standard.startShare * 100)}"></label>
            <label class="inline-label">${t('areaSizes')} <select name="sizes"><option value="equal">${t('sizesEqual')}</option><option value="graduated" selected>${t('sizesGraduated')}</option></select></label>
          </div>
          <div class="layout-preview" data-layout-preview>${layoutPreviewHtml(EXPANSION_PRESETS.standard)}</div>
        </div>
        <label class="inline-label">${t('startTier')} <select name="startTier">${data.startTiers.map((x) => `<option value="${x.tier}">${esc(tierName(x.tier))}</option>`).join('')}</select></label>
        <p class="muted small">${t('startTierInfo')}</p>
        <label class="inline-label">${t('maxTier')} <select name="maxTier">${data.startTiers.map(({ tier }) => `<option value="${tier}">${esc(tierName(tier))}</option>`).join('')}</select></label>
        <p class="muted small">${t('maxTierInfo')}</p>
        <label class="inline-label">${t('defectRate')} <select name="defectRate">${DEFECT_RATE_CHOICES.map((r) => `<option value="${r}">${pct(r)}</option>`).join('')}</select></label>
        <p class="muted small">${t('defectRateHostInfo')}</p>
        <label class="inline-label">${t('creditLimit')} <select name="creditLimit">${CREDIT_LIMIT_CHOICES.map((c) => `<option value="${c}">${c > 0 ? money(c) : t('creditOff')}</option>`).join('')}</select></label>
        <p class="muted small">${t('creditLimitInfo')}</p>
        ${scenarioFields(setup.scenario)}
        <label class="inline-label" hidden>${t('maxPlayers')} <input name="capacity" type="number" min="1" max="${MAX_CAMPAIGN_PLAYERS}" value="${MAX_CAMPAIGN_PLAYERS}" required disabled></label>
        <div class="team-only">
          <label class="inline-label">${t('teamCount')} <input name="teamCount" required type="number" min="2" max="${MAX_TEAMS}" value="10"></label>
          <label class="check"><input name="lobbyPick" type="checkbox" checked> ${t('allowPick')}</label>
          <p class="muted small" data-campaign-teams hidden></p>
          <p class="muted small" data-capacity>${t('capacity').replace('{n}', '30')}</p>
        </div>
        <aside class="mission-fields small" data-exercise-review aria-live="polite" hidden></aside>
        <div class="actions"><button type="submit" class="primary">${t('createRoom')}</button></div>
        <p class="form-error" data-error></p>
        </form>
    </div>`);
  overlayKind = 'confirmNew';
  const form = overlayEl.querySelector<HTMLFormElement>('form[data-form="host"]')!;
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  field('assistance').value = setup.assistance ?? 'standard';
  field('preparation').value = String((setup.preparationSec ?? 0) / 60);
  field('duration').value = String(setup.durationSec / 60);
  field('rounds').value = String(previous?.rounds ?? 1);
  const seriesHelp = form.querySelector<HTMLElement>('#series-help')!;
  field('rounds').onchange = () => { seriesHelp.hidden = field('rounds').value === '1'; };
  seriesHelp.hidden = field('rounds').value === '1';
  field('lockEnrollment').checked = previous?.lockEnrollment ?? false;
  setupFormat(form, previous);
  field('expansion').checked = setup.expansion;
  field('startTier').value = String(setup.startTier);
  field('maxTier').value = String(setup.maxTier ?? highestTier);
  field('defectRate').value = String(setup.defectRate);
  field('creditLimit').value = String(setup.creditLimit ?? 0);
  field('scoring').value = setup.scoring ?? 'worth';
  if (setup.challenge) {
    field('challengeEnabled').checked = true;
    field('challengeItem').value = setup.challenge.item;
    field('challengeQuantity').value = String(setup.challenge.quantity);
    field('challengeQuality').value = String(setup.challenge.minQuality);
  }
  if (previous) {
    field('title').value = previous.title;
    field('eventSize').value = isCampaignCode(previous.code) ? 'campaign' : 'classroom';
    field('teamSize').value = String(previous.teamSize);
    if (previous.teamCount > 0) field('teamCount').value = String(previous.teamCount);
    if (previous.capacity !== undefined) field('capacity').value = String(previous.capacity);
    field('lobbyPick').checked = previous.lobbyPick;
    if (previous.expansionLayout) {
      const { areas, startShare, sizes } = previous.expansionLayout;
      field('layoutPreset').value = 'custom';
      field('areas').value = String(areas);
      field('startPct').value = String(Math.round(startShare * 100));
      field('sizes').value = sizes;
    }
    if (previous.mission) {
      field('manufacturedOnly').checked = !!previous.mission.manufacturedOnly;
      field('scoring').value = 'delivery';
      field('deliveryItem').value = previous.mission.item;
      field('deliveryQuantity').value = String(previous.mission.quantity);
    }
  }
  updateAssistanceInfo(form);
  updateScoringFields(form);
  updateTeamFields(form);
  updateLayoutFields(form);
  updateTierFields(form);
  updateExerciseReview(form);
}

function updateAssistanceInfo(form: HTMLFormElement) {
  const value = (form.elements.namedItem('assistance') as HTMLSelectElement).value;
  form.querySelector<HTMLElement>('#assistance-info')!.textContent = t('assistanceInfo_' + value);
}

function updateScoringFields(form: HTMLFormElement) {
  const fields = form.querySelector<HTMLFieldSetElement>('[data-mission-fields]')!;
  const scoring = (form.elements.namedItem('scoring') as HTMLSelectElement).value;
  fields.hidden = scoring !== 'delivery';
  fields.disabled = fields.hidden;
  const local = (form.elements.namedItem('manufacturedOnly') as HTMLInputElement).checked;
  const toggle = form.elements.namedItem('challengeEnabled') as HTMLInputElement;
  const challenge = form.querySelector<HTMLFieldSetElement>('[data-challenge-fields]')!;
  const quantity = form.elements.namedItem('challengeQuantity') as HTMLInputElement;
  const required = requiresChallenge(scoring);
  toggle.closest('label')!.hidden = required || !allowsChallenge(scoring);
  challenge.hidden = !required && (!allowsChallenge(scoring) || !toggle.checked);
  challenge.disabled = challenge.hidden;
  quantity.min = scoring === 'roi' ? String(MIN_GOOD_SALES) : '1';
  form.querySelector<HTMLElement>('[data-scoring-rule]')!.textContent = fields.hidden
    ? scoringRule(scoring, !challenge.disabled)
    : t(local ? 'localCounting' : 'deliveryCounting');
}

function updateTierFields(form: HTMLFormElement) {
  const start = form.elements.namedItem('startTier') as HTMLSelectElement;
  const max = form.elements.namedItem('maxTier') as HTMLSelectElement;
  for (const option of Array.from(start.options)) option.disabled = Number(option.value) > Number(max.value);
  for (const option of Array.from(max.options)) option.disabled = Number(option.value) < Number(start.value);

  const local = (form.elements.namedItem('manufacturedOnly') as HTMLInputElement).checked;
  for (const name of ['deliveryItem', 'challengeItem']) {
    const allowed = new Set(deliveryItems(Number(max.value), name === 'challengeItem' || local));
    const delivery = form.elements.namedItem(name) as HTMLSelectElement;
    const selected = delivery.value;
    for (const option of Array.from(delivery.options)) option.disabled = !allowed.has(option.value);
    if (!allowed.has(selected)) delivery.value = '';
  }
}

function competitionPath(code: string): string {
  return `/api/${isCampaignCode(code) ? 'campaigns' : 'rooms'}/${encodeURIComponent(code)}`;
}

async function previewRoom(form: HTMLFormElement) {
  const input = form.elements.namedItem('code') as HTMLInputElement;
  const code = normaliseCompetitionCode(input.value);
  const teamInput = form.elements.namedItem('team') as HTMLInputElement;
  const teamField = teamInput.closest('label')!;
  teamField.hidden = false;
  teamInput.disabled = false;
  const preview = form.querySelector<HTMLElement>('[data-room-preview]')!;
  const join = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  preview.hidden = true;
  join.disabled = true;
  form.querySelector<HTMLElement>('[data-error]')!.textContent = '';
  const campaign = isCampaignCode(code);
  let cancelled = false;
  if (!campaign && code.length !== CODE_LENGTH) return;
  try {
    const room = await api<Pick<RoomInfo, 'title' | 'durationSec' | 'preparationSec' | 'lockEnrollment' | 'competitionFormat' | 'automatedProduction' | 'attempt' | 'roundAttempt' | 'rounds' | 'round' | 'mission' | 'scoring' | 'challenge' | 'scenario' | 'teamSize' | 'teamCount' | 'lobbyPick' | 'startTier' | 'maxTier' | 'status'>>(`${competitionPath(code)}/info`);
    if (!form.isConnected || normaliseCompetitionCode(input.value) !== code) return;
    if (room.status === 'cancelled') {
      cancelled = true;
      formError(form, new Error('This competition was cancelled.'));
      return;
    }
    preview.innerHTML = `<strong>${esc(room.title)}</strong><p>${esc(competitionBrief(room))}</p>
      ${room.mission ? `<p class="muted small">${t(room.mission.manufacturedOnly ? 'localCounting' : 'deliveryCounting')}</p>` : ''}`;
    teamField.hidden = campaign && (room.teamSize === 1 || !room.lobbyPick);
    teamInput.disabled = teamField.hidden;
    if (campaign && !teamField.hidden) preview.innerHTML += `<p class="muted small">${t('campaignTeams').replace('{n}', String(room.teamCount))}</p>`;
    preview.hidden = false;
  } catch (e) {
    if (form.isConnected && normaliseCompetitionCode(input.value) === code) formError(form, e);
  } finally {
    if (form.isConnected && normaliseCompetitionCode(input.value) === code) join.disabled = cancelled;
  }
}

function formError(form: HTMLFormElement, e: unknown) {
  const msg = e instanceof Error ? (e.message === 'network' ? t('serverUnavailable') : errorText(e.message)) : String(e);
  const el = form.querySelector<HTMLElement>('[data-error]');
  if (el) el.textContent = msg;
}

// Keep the admission key across a retry or refresh, including a lost first response.
let pendingJoin: { enrollment: string; requestId: string } | null = null;
function joinRequestId(code: string, name: string, team: string): string {
  const enrollment = JSON.stringify([code, name.trim(), team]);
  try {
    const stored = sessionStorage.getItem('factory-ops-pending-join');
    if (stored) pendingJoin = JSON.parse(stored);
  } catch { /* the in-memory copy still works if storage is unavailable */ }
  if (pendingJoin?.enrollment !== enrollment || !pendingJoin.requestId) {
    pendingJoin = { enrollment, requestId: crypto.randomUUID() };
    try { sessionStorage.setItem('factory-ops-pending-join', JSON.stringify(pendingJoin)); } catch { /* optional */ }
  }
  return pendingJoin.requestId;
}

async function submitJoin(form: HTMLFormElement) {
  const fd = new FormData(form);
  const code = normaliseCompetitionCode(String(fd.get('code') ?? ''));
  const name = String(fd.get('name') ?? '');
  const team = normaliseTeamCode(String(fd.get('team') ?? ''));
  try {
    const campaign = isCampaignCode(code);
    const r = await api<JoinResponse>(`${competitionPath(code)}/join`, {
      name, team, ...(campaign ? { requestId: joinRequestId(code, name, team) } : {}),
    });
    if (campaign && !r.roomCode) throw new Error('Room not found.');
    const seat: PlayerSeat = { code: r.roomCode ?? code, campaignCode: campaign ? code : undefined, playerId: r.playerId, token: r.token, name: name.trim() };
    saveSeat(seat);
    startCompete(seat);
  } catch (e) {
    formError(form, e);
  }
}

async function submitHost(form: HTMLFormElement) {
  const fd = new FormData(form);
  const title = String(fd.get('title') ?? '').trim() || t('competition');
  try {
    const teamSize = Number(fd.get('teamSize') ?? 1);
    const campaign = fd.get('eventSize') === 'campaign';
    const teamCount = teamSize > 1 ? Number(fd.get('teamCount')) : 0;
    const r = await api<CreateRoomResponse>(campaign ? '/api/campaigns' : '/api/rooms', {
      ...(campaign ? { capacity: teamSize === 1 ? Number(fd.get('capacity')) : teamSize * teamCount } : {}),
      title,
      durationMin: Number(fd.get('duration')),
      ...(Number(fd.get('rounds')) > 1 && { rounds: Number(fd.get('rounds')) }),
      preparationSec: Number(fd.get('preparation')) * 60,
      lockEnrollment: fd.has('lockEnrollment') || fd.has('automatedProduction') || fd.get('competitionFormat') !== 'classroom',
      ...(fd.get('competitionFormat') !== 'classroom' && { competitionFormat: fd.get('competitionFormat') }),
      ...(fd.has('automatedProduction') && { automatedProduction: true }),
      assistance: fd.get('assistance') ?? 'standard',
      scoring: fd.get('scoring') === 'delivery' ? undefined : fd.get('scoring'),
      challenge: fd.has('challengeItem') ? {
        item: String(fd.get('challengeItem')), quantity: Number(fd.get('challengeQuantity')),
        minQuality: Number(fd.get('challengeQuality')),
      } : undefined,
      mission: fd.get('scoring') === 'delivery'
        ? { item: String(fd.get('deliveryItem')), quantity: Number(fd.get('deliveryQuantity')),
          ...(fd.get('manufacturedOnly') === 'on' && { manufacturedOnly: true }) } : undefined,
      teamSize,
      teamCount,
      lobbyPick: campaign || fd.get('lobbyPick') === 'on',
      expansion: fd.get('expansion') === 'on',
      startTier: Number(fd.get('startTier') ?? 1),
      maxTier: Number(fd.get('maxTier') ?? highestTier),
      expansionLayout: formLayout(form),
      defectRate: Number(fd.get('defectRate') ?? DEFAULT_DEFECT_RATE),
      creditLimit: Number(fd.get('creditLimit') ?? DEFAULT_CREDIT_LIMIT),
      scenario: readScenario(fd),
    });
    const seat: HostSeat = { code: r.code, hostKey: r.hostKey, title };
    saveHost(seat);
    openHost(seat);
  } catch (e) {
    formError(form, e);
  }
}

// ---------- competition: host dashboard ----------

function showCancelConfirmation(seat: HostSeat, room: RoomInfo, onCancelled: (room: RoomInfo) => void) {
  if (document.querySelector('.cancel-competition-dialog[open]')) return;
  let askForCode = room.status === 'running';
  let pending = false;
  const dialog = document.createElement('dialog');
  dialog.className = 'modal cancel-competition-dialog';
  dialog.setAttribute('aria-labelledby', 'cancel-competition-title');
  dialog.setAttribute('aria-describedby', 'cancel-competition-warning');
  dialog.innerHTML = `
    <h1 id="cancel-competition-title">${t('cancelComp')}</h1>
    <p id="cancel-competition-warning" data-warning></p>
    <form>
      <label data-code-field>${esc(t('cancelCodePrompt').replace('{code}', seat.code))}
        <input name="confirmation" autocomplete="off" autocapitalize="characters" spellcheck="false">
      </label>
      <p class="form-error" data-error role="alert"></p>
      <div class="actions"><button type="button" autofocus>${t('keepComp')}</button>
        <button type="submit" class="danger">${t('confirmCancelComp')}</button></div>
    </form>`;
  const form = dialog.querySelector('form')!;
  const field = form.querySelector('input')!;
  const keep = form.querySelector<HTMLButtonElement>('button[type="button"]')!;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const sync = () => {
    dialog.querySelector<HTMLElement>('[data-warning]')!.textContent = t(askForCode ? 'cancelRunningWarning' : 'cancelLobbyWarning');
    field.closest('label')!.hidden = !askForCode;
    field.disabled = !askForCode || pending;
    keep.disabled = pending;
    submit.disabled = pending || (askForCode && field.value.trim().toUpperCase() !== seat.code);
  };
  field.addEventListener('input', sync);
  keep.onclick = () => dialog.close();
  dialog.oncancel = (event) => { if (pending) event.preventDefault(); };
  dialog.onclose = () => dialog.remove();
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const confirmation = askForCode ? field.value.trim().toUpperCase() : true;
    pending = true;
    sync();
    try {
      const auth = new URLSearchParams({ key: seat.hostKey });
      const result = await api<{ room: RoomInfo }>(`${competitionPath(seat.code)}/cancel?${auth}`, { confirmation, round: room.round ?? 1, attempt: room.attempt ?? 0 });
      forgetHost(seat);
      dialog.close();
      onCancelled(result.room);
    } catch (error) {
      if (error instanceof Error && error.message === 'Enter the competition code to confirm cancellation.') askForCode = true;
      formError(form, error);
    } finally {
      pending = false;
      sync();
      if (dialog.open && askForCode) field.focus();
    }
  };
  sync();
  document.body.append(dialog);
  dialog.showModal();
}

let hostView: { seat: HostSeat; net: Net; room: RoomInfo | null; board: BoardMsg | null; note: string } | null = null;
let endArmed = 0;
let startArmed = 0;

/** Teams that would start short and are not marked complete: a start now is a force start. */
function notReadyTeams(r: RoomInfo): { no: number; members: number }[] {
  return r.status === 'lobby' && r.teamSize > 1 ? r.notReady ?? [] : [];
}

function openHost(seat: HostSeat) {
  closeHost();
  if (isCampaignCode(seat.code)) {
    openOverlay('<section data-campaign-dashboard></section>', true);
    openCampaignDashboard(overlayEl.querySelector<HTMLElement>('[data-campaign-dashboard]')!, seat, {
      esc, boardTable, competitionBrief, teamName, timeLeft: competitionClock,
      cancel: (room, refresh) => showCancelConfirmation(seat, room, refresh),
      replace: showHostSetup,
    });
    return;
  }
  hostView = { seat, net: null as unknown as Net, room: null, board: null, note: '' };
  hostView.net = new Net(wsUrl(`/api/rooms/${seat.code}/ws?key=${encodeURIComponent(seat.hostKey)}`), (m) => {
    if (!hostView) return;
    if ('serverTime' in m) serverOffset = m.serverTime - Date.now();
    if (m.t === 'room') {
      if (hostView.room?.round !== m.room.round || hostView.room?.attempt !== m.room.attempt) {
        hostView.board = null;
        endArmed = startArmed = 0;
      }
      if (hostView.room && hostView.room.status !== m.room.status) hostView.note = '';
      // A force-start question goes stale once the teams change.
      else if (startArmed && Date.now() - startArmed > 3000) { hostView.note = ''; startArmed = 0; }
      if (m.room.status === 'cancelled') forgetHost(seat);
      hostView.room = m.room;
    }
    if (m.t === 'board' && (m.attempt ?? 0) === (hostView.room?.attempt ?? 0) && (m.round ?? 1) === (hostView.room?.round ?? 1)) hostView.board = m;
    if (m.t === 'error') hostView.note = errorText(m.message);
    renderHost();
  }, () => renderHost());
  renderHost();
}

function closeHost() {
  hostView?.net.close();
  hostView = null;
}

function setHostNote(note: string) {
  if (!hostView) return;
  hostView.note = note;
  renderHost();
}

function renderHost() {
  if (!hostView) return;
  const { seat, room: r, board: b } = hostView;
  const joinUrl = `${location.origin}${location.pathname}?join=${seat.code}`;
  const status = !r ? '…' : r.status === 'lobby' ? t('statusLobby') : r.status === 'running' ? t(r.pausedAt === undefined ? 'statusRunning' : 'statusPaused')
    : r.status === 'cancelled' ? t('compCancelled') : t('statusEnded');
  const conn = hostView.net.status === 'open' ? '' : `<p class="warn">${t(hostView.net.status === 'failed' ? 'connFailed' : 'reconnecting')}</p>`;
  const players = r?.players ?? [];
  const chips = players.length
    ? players.map((p) => `<span class="chip"><span class="dot ${p.online ? 'on' : ''}" title="${t(p.online ? 'online' : 'offline')}"></span>${esc(p.name)}</span>`).join('')
    : `<p class="muted">${t('noPlayers')}</p>`;
  const teamMode = !!r && r.teamSize > 1;
  const unassigned = players.filter((p) => !p.team).length;
  const missingSeats = r?.status === 'lobby' && teamMode ? Math.max(0, r.playerCount - (r.capacity ?? r.playerCount)) : 0;
  const buttons = !r ? '' : r.status === 'lobby'
    ? `<button data-menu="host-start" class="primary big" ${players.length && !missingSeats ? '' : 'disabled'}>${t(notReadyTeams(r).length ? 'forceStart' : 'startComp')}</button>
       ${teamMode ? `<button data-menu="host-balance" ${unassigned ? '' : 'disabled'}>${t('autoBalance')} (${unassigned})</button>` : ''}`
    : r.status === 'running' ? `<button data-menu="host-${r.pausedAt === undefined ? 'pause' : 'resume'}">${t(r.pausedAt === undefined ? 'pause' : 'resumeComp')}</button>
       <button data-menu="host-end" class="danger">${t('endComp')}</button>`
    : b?.final && !r.resultsHeld && anotherRound(r) ? `<button data-menu="host-next" class="primary big">${nextRoundLabel(r)}</button>` : '';
  // An unscored round can still be cancelled.
  const cancel = r?.status === 'lobby' || r?.status === 'running' || (r?.status === 'ended' && (!r.competitionFormat || r.resultsHeld) && b?.rows.some(row => row.unplayed))
    ? `<button data-menu="host-cancel">${t('cancelComp')}</button>` : '';
  const replacement = r?.status === 'cancelled'
    ? `<button data-menu="host-replace" class="primary">${t('createReplacement')}</button>` : '';
  const csv = r?.status === 'running' || r?.status === 'ended'
    ? `<a class="button" href="/api/rooms/${seat.code}/results.csv?key=${encodeURIComponent(seat.hostKey)}" download="results-${seat.code}.csv">${t('downloadCsv')}</a>` : '';
  // Host info lists every seat with its live connection. Counts only; names stay in the roster below.
  const online = r?.players ? players.filter(p => p.online).length : undefined;
  const readiness = r?.status === 'lobby' ? readinessHtml(readinessChecks({
    enrolled: r.playerCount, online, teamSize: r.teamSize, capacity: teamMode ? r.capacity : undefined,
    shortTeams: notReadyTeams(r).length, unassigned: teamMode ? unassigned : 0, missingSeats,
    hostConnected: hostView.net.status === 'open', preparationSec: r.preparationSec, lockEnrollment: r.lockEnrollment,
  }), esc) : '';
  const presence = (r?.status === 'running' || r?.status === 'ended') && online !== undefined && players.length
    ? `<div class="muted" data-presence>${t('healthPresence')}: ${esc(presenceText({ online, offline: players.length - online, unknown: 0, unknownHeats: 0, heats: 1, ageMs: 0 })!)}</div>` : '';
  openOverlay(`
    <header class="modal-head"><div><p class="muted">${t('hostDashboard')}</p><h1>${esc(r?.title ?? seat.title)}</h1></div>
      <button data-menu="host-close">${t('backToMenu')}</button></header>
    ${conn}
    <div class="host-grid">
      ${r && r.status !== 'cancelled' ? `<div class="join-box">
        <div class="muted">${t('roomCode')}</div><div class="room-code">${esc(seat.code)}</div>
        <div class="join-url">${esc(joinUrl.replace(/^https?:\/\//, ''))}</div><div class="qr">${qrSvg(joinUrl)}</div>
      </div>` : ''}
      <div class="host-status">
        <div class="muted">${status}</div>
        ${r ? `<p class="brief">${esc(competitionBrief(r))}</p>` : ''}
        ${r?.mission ? `<p class="muted small">${t(r.mission.manufacturedOnly ? 'localCounting' : 'deliveryCounting')} ${t('deliveryRanking')}</p>` : ''}
        ${r ? `<div class="muted">${t('assistance')} · ${t('assistance_' + (r.assistance ?? 'standard'))}</div>` : ''}
        <div class="host-timer" id="host-timer">${r ? competitionClock(r) : '…'}</div>
        <div class="muted">${t('players')}: ${r?.playerCount ?? 0}${teamMode ? ` · ${t('teamsInfo').replace('{c}', String(r!.teamCount)).replace('{n}', String(r!.teamSize))} · ${t(r!.lobbyPick ? 'pickOn' : 'pickOff')}` : ''} · ${t(r?.expansion ? 'expansionOn' : 'expansionOff')}${r?.expansion && r.expansionLayout ? ` (${t('areasPerFloor').replace('{n}', String(r.expansionLayout.areas))})` : ''} · ${r?.defectRate ? t('defectRateIs').replace('{p}', pct(r.defectRate)) : t('defectsOff')} · ${r?.creditLimit ? t('creditLimitIs').replace('{c}', money(r.creditLimit)) : t('noCredit')}</div>
        ${presence}
        <div class="actions">${buttons}${r ? hostControls(r, false, false, !!b?.rows.some(row => row.unplayed)) : ''}${cancel}${csv}${replacement}</div>
        ${readiness}
        ${missingSeats ? `<p class="warn" role="alert">${t('missingSeats').replace('{n}', String(missingSeats))}</p>` : ''}
        ${r?.status === 'cancelled' ? `<p class="muted">${t('compCancelledHost')}</p>` : ''}
        ${r?.status === 'lobby' ? `<p class="muted small">${t('checkBeforeStart')}</p>` : ''}
        ${hostView.note ? `<p class="warn">${esc(hostView.note)}</p>` : ''}
        ${r?.status === 'lobby' && teamMode ? `<p class="muted small">${t('startBalances')}</p>` : ''}
        ${r?.status === 'running' && !r.lockEnrollment ? `<p class="muted small">${t(teamMode ? 'lateJoinTeam' : 'lateJoin')}</p>` : ''}
      </div>
    </div>
    ${r?.status === 'cancelled' ? '' : r?.status === 'lobby' && teamMode ? hostTeamsHtml(r, joinUrl)
      : r?.status === 'lobby' || !b ? `<h2>${t('players')}</h2><div class="chips">${chips}</div>`
      : `${b.final ? seriesTable(b.rows) : ''}<div data-debrief></div><h2>${t('leaderboard')}</h2>${boardTable(b.rows, undefined, true, r)}`}`, true);
  if (b?.final && r?.status === 'ended') mountDebrief(overlayEl, r, b.rows);
}

/** Host lobby view of a team competition: each team with its code, link and members; players can be moved. */
function hostTeamsHtml(r: RoomInfo, joinUrl: string): string {
  const teams = r.teams ?? [];
  const players = r.players ?? [];
  const online = new Map(players.map((p) => [p.id, p.online]));
  const options = (current: string | null) => `<option value="" ${current ? '' : 'selected'}>${t('unassigned')}</option>${teams
    .map((x) => `<option value="${x.id}" ${x.id === current ? 'selected' : ''}>${esc(teamName(x.no))}</option>`).join('')}`;
  const person = (id: string, name: string, team: string | null) => `<li><span class="dot ${online.get(id) ? 'on' : ''}"></span>${esc(name)}
    <select data-move="${id}" aria-label="${t('moveTo')}">${options(team)}</select></li>`;
  const waiting = players.filter((p) => !p.team);
  const cards = teams.map((x) => {
    const full = x.members.length >= r.teamSize;
    const state = full ? '' : x.complete
      ? `<div class="small"><span class="tag-ok">${t('completeShort')}</span> <button class="link" data-host-complete="${x.id}" data-on="0">${t('reopen')}</button></div>`
      : x.members.length ? `<div class="small"><span class="muted">${t('notComplete')}</span> <button class="link" data-host-complete="${x.id}" data-on="1">${t('markComplete')}</button></div>` : '';
    return `<div class="team-card${full || x.complete ? ' full' : ''}">
      <div class="team-card-head"><strong>${esc(teamName(x.no))}</strong><span class="muted">${x.members.length}/${r.teamSize}</span></div>
      ${state}
      <div class="muted small">${t('teamCode')} <strong class="code">${x.code ?? ''}</strong></div>
      <ul>${x.members.map((m) => person(m.id, m.name, x.id)).join('')}</ul>
      <a class="small" href="${esc(`${joinUrl}&team=${x.code}`)}" target="_blank" rel="noopener">${t('teamLink')}</a>
    </div>`;
  }).join('');
  return `<h2>${t('teams')}</h2>
    ${waiting.length ? `<div class="team-card waiting"><div class="team-card-head"><strong>${t('unassigned')}</strong><span class="muted">${waiting.length}</span></div>
      <ul>${waiting.map((p) => person(p.id, p.name, null)).join('')}</ul></div>` : ''}
    <div class="team-grid">${cards}</div>`;
}

window.setInterval(() => {
  if (hostView?.room) {
    const el = document.getElementById('host-timer');
    if (el) el.textContent = competitionClock(hostView.room);
  }
}, 500);

// ---------- main loop ----------

const catchUpDialog = $<HTMLDialogElement>('#free-catch-up');
catchUpDialog.oncancel = (event) => event.preventDefault();

function advanceFreePlay() {
  const remaining = freeClock.advance(() => step(game, data));
  renderFrac = speed > 0 ? Math.min(1, remaining) : 0;
  if (document.hidden) return;
  if (remaining >= 1 && !catchUpDialog.open) catchUpDialog.showModal();
  if (remaining < 1 && catchUpDialog.open) catchUpDialog.close();
}

let acc = 0;
let last = performance.now();
let lastSave = performance.now();
let lastPaint = 0;
function frame(now: number) {
  const dt = Math.min(0.25, (now - last) / 1000);
  last = now;
  if (!overlayOpen && mode.kind === 'compete') {
    // Follow the room clock instead of the speed buttons.
    const target = competeTargetTick();
    if (target - game.tick > 600) requestSync();
    for (let n = 0; game.tick < target && n < 300; n++) step(game, data);
    const running = mode.room?.status === 'running' && mode.room.pausedAt === undefined;
    renderFrac = running && mode.room
      ? Math.max(0, Math.min(1, (Date.now() + serverOffset - mode.room.startedAt) / TICK_MS - game.tick)) : 0;
  } else if (!overlayOpen && mode.kind === 'free') {
    advanceFreePlay();
  } else if (!overlayOpen && mode.kind === 'level') {
    acc += dt * speed * data.tickRate;
    let n = 0;
    while (acc >= 1 && n < 200) {
      step(game, data);
      updateLevel(game, data, mode.level, mode.progress);
      if ((mode.progress.done || mode.progress.failed) && !mode.reported) {
        mode.reported = true;
        if (mode.progress.done) recordStars(mode.level.id, mode.progress.stars);
        acc = 0;
        renderPanels(true);
        showDebrief();
        break;
      }
      acc -= 1;
      n++;
    }
    if (n === 200) acc = 0;
    renderFrac = speed > 0 ? Math.min(1, acc) : 0;
  }
  advanceBeltAnimation(dt);
  edgeScroll(dt);
  renderPanels();
  const paintInterval = overlayOpen ? 500 : 1000 / 30;
  const elapsed = now - lastPaint;
  if (!document.hidden && (!lastPaint || elapsed >= paintInterval)) {
    lastPaint = now - (lastPaint ? elapsed % paintInterval : 0);
    draw();
  }
  if (now - lastSave > 10000) {
    save();
    lastSave = now;
  }
  requestAnimationFrame(frame);
}

window.addEventListener('resize', () => {
  resize();
  fitTileNames();
});
window.setInterval(() => {
  if (document.hidden && !pageAway && mode.kind === 'free' && !overlayOpen && speed > 0) {
    advanceFreePlay();
    save();
  }
}, 10000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) save();
  else if (!pageAway && mode.kind === 'free' && !overlayOpen) advanceFreePlay();
});
window.addEventListener('pagehide', () => {
  pageAway = true;
  freeClock.reset();
  save();
});
window.addEventListener('pageshow', () => {
  pageAway = false;
  updateFreeRate();
});
window.addEventListener('beforeunload', save);
if (window.matchMedia('(pointer: coarse)').matches) {
  $<HTMLDetailsElement>('#keyboard-guide').open = false;
  $<HTMLDetailsElement>('#gesture-guide').open = true;
}
setLang(getLang());
resize();
applyStaticText();
renderPalette();
renderPanels(true);
if (new URLSearchParams(location.search).has('join')) showJoinGame();
else showMenu();
requestAnimationFrame(frame);
