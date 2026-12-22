// Deterministic factory simulation. The same code runs in the browser (for display)
// and later on the server (for official scores), so it must not depend on wall-clock
// time, Math.random or platform-specific behaviour.

import { DEFAULT_DATA, type GameData, type MachineDef, type RecipeDef } from './data';
import type { BlockKind, MapDef } from './map';
import { ESCALATION } from './expansion';
import { recordDecision, validateReplay, type Replay } from './replay';
import { operatorCount, OPERATOR_LIMIT, powerKW, resourceCost } from './staff';
import {
  closeOrder, fillOrder, newMarket, ORDER_FACTOR, spotDemand, STOCK_LIMIT, validPolicy,
  type Fulfillment, type MarketState,
} from './market';
import { SERVICE_SECONDS, SERVICED_RISK, breakdownFor, changeover, plannedStop, serviceAvailable, serviceCost } from './service';
import { EXPRESS_FACTOR, MAX_CARDS, MAX_CONWIP, MAX_INBOUND, SUPPLIER_SECONDS, orderPart, receiveParts, supplyLoad, type SupplyLoad } from './supply';

export type Dir = 0 | 1 | 2 | 3; // 0 right, 1 down, 2 left, 3 up
export const DX = [1, 0, -1, 0] as const;
export const DY = [0, 1, 0, -1] as const;

export interface Unit {
  item: string;
  /** Tick at which the unit's oldest raw material entered the factory. */
  birth: number;
  /** True when the unit is defective (it will be returned if sold). */
  defect?: boolean;
  /** Set by a processing step. Purchasing and inspection alone cannot earn production credit. */
  manufactured?: true;
  /** Source whose pull card remains attached until consumption or exit. */
  kanbanSource?: number;
  /** Releases whose CONWIP cards stay attached until their last piece exits. */
  conwipCards?: number[];
  /** Release station for a one-to-one flow, retained independently of pull cards. */
  flowSource?: number;
}

export interface BeltSlot extends Unit {
  progress: number;
}

export type MachineStatus = 'working' | 'starved' | 'blocked' | 'idle' | 'broken' | 'noCash' | 'off';

/** Where held inventory sits: station input queues, running work, station output
 * queues, belts, elevators and routers, and finished stock (advanced rooms). */
export const WIP_STAGES = ['inputs', 'active', 'outputs', 'transport', 'stock'] as const;
export type WipStage = typeof WIP_STAGES[number];

export interface Entity {
  id: number;
  type: string;
  x: number;
  y: number;
  dir: Dir;
  level: number;
  sixSigma?: true;
  /** Competition only: the placing client's nonce, verified unique by the server. It tells
   * a predicted placement apart from another client's station with the same ID and cell. */
  nonce?: string;
  /** Total money spent on this entity (purchase and upgrades), used for refunds. */
  spent: number;
  recipe: string | null;
  /** Input buffer per item, oldest first. */
  inBuf: Record<string, Unit[]>;
  outBuf: Unit[];
  working: boolean;
  progress: number;
  pendingBirth: number;
  pendingFlow?: number;
  /** First tick with complete source traces (extractors and purchasing docks). */
  flowSince?: number;
  pendingDefect: boolean;
  pendingManufactured?: true;
  belt: BeltSlot | null;
  /** Utilisation, exponential moving average over about 30 seconds (0 to 1). */
  util: number;
  /** Sum of discounted sample weights. Missing in older snapshots. */
  utilWeight?: number;
  /** Observed ticks by state since installation or the first supported save. */
  times?: Partial<Record<MachineStatus, number>>;
  /** Physical releases, gross output units, or inspections since installation.
   * Absent on legacy stations without a complete count for the observed ticks. */
  completedUnits?: number;
  status: MachineStatus;
  /** Player-set input buffer size per item; null uses the default. */
  bufferCap: number | null;
  /** A null rate means full speed, subject to an optional batch schedule. */
  rateLimit: number | null;
  /** Fraction of a paced release, in units of 1 / (60 × tickRate). */
  releaseCredit?: number;
  /** Production ticks only. Unused releases expire at nextTick, including while off. */
  batch?: { size: number; intervalSec: number; nextTick: number; remaining: number };
  kanbanCards?: number;
  express?: boolean;
  /** Paid supplier orders. Their item and due date are fixed when ordered. */
  inbound?: { item: string; due: number }[];
  /** An inspector holds the same card through processing. */
  pendingSource?: number;
  pendingCards?: number[];
  /** Remaining repair ticks while broken down. */
  brokenTicks: number;
  /** Planned stops use elapsed ticks. Protection only wears off during actual work. */
  serviceTicks?: number;
  setupTicks?: number;
  protectedTicks?: number;
  lastPurchase?: string;
  /** Advanced mode. Each processor needs one assigned operator to work. */
  staffed?: boolean;
  /** Switched off by the player. An assigned operator still earns wages. */
  off: boolean;
  /** Round-robin pointer for splitters, mergers and machines with several outputs. */
  rr: number;
  /** Sides a machine delivers to, relative to its direction: 1 front, 2 right, 4 back, 8 left. */
  outSides: number;
  /**
   * Output ports the player chose, or null for automatic (the middle of each output side, plus
   * belts leading straight away). Bit s*4+i is slot i of side s, where s is relative to the machine
   * (0 front, 1 right, 2 back, 3 left) and slots run clockwise around the machine, so the choice
   * turns with the machine.
   */
  outPorts: number | null;
  /** Routing rule of a splitter or merger. */
  mode: RouteMode;
  /** Freight elevators: rows from the elevator to its landing on the other floor. */
  lift?: number;
  /** Item a splitter in 'filter' mode sends straight ahead; null when none is chosen. */
  filter: string | null;
}

/**
 * How a splitter or merger shares items.
 * - even: take turns between the sides (round robin), skipping a side that is full or empty.
 * - priority: a splitter fills its front first and uses the sides only for overflow;
 *   a merger takes from its back input first and from the sides only when the back is empty.
 * - filter (splitter only): the chosen item goes to the front, every other item goes to the sides.
 */
export type RouteMode = 'even' | 'priority' | 'filter';
export const ROUTE_MODES: Record<'splitter' | 'merger', RouteMode[]> = {
  splitter: ['even', 'priority', 'filter'],
  merger: ['even', 'priority'],
};

/** Output side bits, relative to the machine's direction. */
export const SIDE_FRONT = 1;
export const SIDE_RIGHT = 2;
export const SIDE_BACK = 4;
export const SIDE_LEFT = 8;

/** Scenario rules set by a practice level, a competition host or a map. */
export interface Rules {
  /** Enable the advanced operations exercise in free play or a host-created room. */
  advanced?: boolean;
  /** Machines that may be built; undefined allows everything researched. */
  allowed?: string[];
  /** Random breakdowns per machine type. */
  breakdowns?: Record<string, { mtbfSec: number; repairSec: number }>;
  /** Share of defective output per machine type (0 to 1); overrides defectRate for that type. */
  defects?: Record<string, number>;
  /** Share of defective output of every processing machine (0 to 1). Missing means no defects. */
  defectRate?: number;
  /** Purchase prices used for both building and upgrading equipment. */
  machineCosts?: Record<string, number>;
  /** Maximum gross investment in equipment, upgrades, Six Sigma and land. */
  capitalBudget?: number;
  /** Market demand overrides (units per minute at full price). */
  demand?: Record<string, number>;
  /** Open the whole map at the start instead of selling its areas (expansion off). */
  openMap?: boolean;
  /** Open every floor at the start instead of waiting for their milestones. */
  openFloors?: boolean;
  /** Tier the game started at (1 when missing); see startAtTier. */
  startTier?: number;
  /** Highest tier the game can unlock. Missing allows all tiers. */
  maxTier?: number;
  /**
   * How far below zero cash may go (dollars) for extractors and purchasing docks to keep buying
   * materials. Missing or 0: they stop at zero. Building, upgrades and research labs never borrow.
   */
  creditLimit?: number;
}

/** An area of the map that can be bought, as kept in the game state. */
export interface ZoneState {
  id: string;
  name: { en: string; zh: string };
  /** Cell indices of the area. */
  cells: number[];
  price: number;
  research?: string;
  bought: boolean;
  /** What was paid for it (counted as an asset). */
  paid: number;
}

export interface Stats {
  revenue: number;
  buildCost: number;
  /** Gross investment. Reselling equipment or undoing a sale only affects net buildCost. */
  capitalSpent?: number;
  /** Subsets of gross investment and running costs. Old saves have no full history. */
  qualityCosts?: { sixSigma: number; researchPoints: number; inspectorCapital: number; inspectorRunning: number };
  runningCost: number;
  /** Advanced mode. Wages and electricity are included in runningCost. */
  wageCost?: number;
  energyCost?: number;
  energyKWh?: number;
  emissionsKg?: number;
  holdingCost: number;
  /** Money paid for raw materials released by extractors. */
  materialCost: number;
  /** Money paid for parts bought at purchasing docks. */
  purchaseCost: number;
  /** Research points earned in research labs, and the units they studied. */
  labPoints: number;
  labUnits: number;
  /** Research points the labs made from their funded base rate (part of labPoints). */
  labBasePoints: number;
  returnsCost: number;
  scrapped: number;
  /** Defective units sold: the customer returned them. */
  defectsShipped: number;
  /** Defective units removed by inspection stations. */
  defectsCaught: number;
  /** Defective parts a machine found as it loaded them and scrapped. */
  defectsScrapped: number;
  /** Units made by processing machines, and how many of them came out defective. */
  made: number;
  defectsMade: number;
  sold: Record<string, number>;
  /** All good sales by product, including resale in unrestricted races. */
  soldLeadTicks?: Record<string, number>;
  manufacturedSold?: Record<string, number>;
  manufacturedReturns?: number;
  manufacturedReturnsByItem?: Record<string, number>;
  /** Cumulative ticks from the oldest input to each good manufactured sale, including storage. */
  manufacturedLeadTicks?: Record<string, number>;
  /** Good sales in the last minute. Legacy saves may lack price and lead time. */
  recentSales: { tick: number; item: string; full?: boolean; order?: true; leadTicks?: number; flowSource?: number }[];
  /** Lead times (ticks) of the last 100 sold units. */
  recentLead: number[];
  /** Only flow lessons collect a separate sample for their target product. */
  goalLead?: { item: string; ticks: number[] };
  /** One end-of-tick count per completed tick in the last minute. */
  wipWindow?: { values: number[]; next: number };
  /** Latest loss or unit-changing transformation per source. Key 0 is untraced inventory. */
  flowBreaks?: Record<number, number>;
  history?: FlowSample[];
  /** Unit counts for material reconciliation, kept since the factory was created.
   * Absent in older saves: their reconciliation is unavailable rather than estimated.
   * released: raw units from extractors; bought: parts ordered at purchasing docks;
   * joined: inputs absorbed when a batch starts (inputs − 1);
   * split: extra outputs when a batch ends (outputs − 1). */
  ledger?: { released: number; bought: number; joined: number; split: number };
  /** Good sales since the factory was created: spot sales at the full or the reduced
   * oversupply price, and contract orders. Absent in older saves (unavailable, not estimated). */
  salesMix?: { full: number; discounted: number; contract: number };
  /** End-of-tick unit-ticks by stage since the factory was created. Their sum equals
   * wipIntegral, so holding cost splits exactly by stage. Absent in older saves. */
  wipStages?: Record<WipStage, number>;
  /** State ticks of processing and supply stations removed or sold since the factory
   * was created. Undo restores them to the station. Absent in older saves. */
  retired?: { stations: number; times: Partial<Record<MachineStatus, number>> };
  wipIntegral: number;
  exits: number;
  leadSum: number;
}

/** A factory floor as laid out in the game state. Floors are stacked in one grid, top to bottom,
 *  with a row of void between them, so that every cell keeps a single (x, y) address. */
export interface FloorState {
  id: number;
  /** First row of the floor in the grid. */
  y0: number;
  width: number;
  height: number;
}

export interface GameState {
  version: 1;
  mapId: string;
  width: number;
  height: number;
  tick: number;
  seed: number;
  rng: number;
  cash: number;
  rp: number;
  deposits: (string | null)[];
  blocked: boolean[];
  /** Floors, ground floor first. */
  floors: FloorState[];
  /** Cells in areas not bought yet; nothing can be built there. */
  locked: boolean[];
  zones: ZoneState[];
  /** How each blocked cell looks (wall, pillar or void); null for open floor. */
  terrain: (BlockKind | null)[];
  /** Entities keyed by the cell index (y * width + x) of their top-left cell. */
  entities: Record<number, Entity>;
  /** For every cell, the key of the entity covering it, or -1. */
  occ: number[];
  researched: string[];
  /** Milestones reached, in the order they were reached. */
  milestones: string[];
  rules: Rules;
  market?: MarketState;
  nextId: number;
  /** Limit on new releases across all sources. */
  conwip?: number;
  nextCard?: number;
  stats: Stats;
  /** The last sale, kept for a short time so that it can be undone. */
  lastSold: SoldBatch | null;
  replay?: Replay;
}

/** Machines sold together in one action, with their configuration but without their contents. */
export interface SoldBatch {
  tick: number;
  refund: number;
  entities: Entity[];
}

/** How long a sale can be undone, in ticks (15 seconds). */
export const UNDO_SELL_TICKS = 150;
/** Largest area the sell tool can clear in one action. */
export const MAX_SELL_AREA = 400;

export type Action = (
  | { type: 'setFulfillment'; policy: Fulfillment }
  | { type: 'place'; machine: string; x: number; y: number; dir: Dir }
  | { type: 'remove'; x: number; y: number }
  | { type: 'sell'; x: number; y: number; w: number; h: number }
  | { type: 'undoSell' }
  | { type: 'rotate'; x: number; y: number }
  | { type: 'sixSigma'; x: number; y: number }
  | { type: 'upgrade'; x: number; y: number }
  | { type: 'service'; id: number; x: number; y: number }
  | { type: 'setRecipe'; x: number; y: number; recipe: string }
  | { type: 'setBufferCap'; x: number; y: number; cap: number | null }
  | { type: 'setRate'; x: number; y: number; perMin: number | null }
  | { type: 'setBatch'; id: number; x: number; y: number; size: number; intervalSec: number }
  | { type: 'setStaff'; id: number; x: number; y: number; staffed: boolean }
  | { type: 'setConwip'; cap: number | null }
  | { type: 'setSupply'; id: number; x: number; y: number; cards: number | null; express: boolean }
  | { type: 'setPower'; x: number; y: number; on: boolean }
  | { type: 'setOutputs'; x: number; y: number; sides: number }
  | { type: 'setPorts'; x: number; y: number; ports: number | null }
  | { type: 'setRoute'; x: number; y: number; mode: RouteMode; filter?: string | null }
  | { type: 'setPurchase'; x: number; y: number; item: string | null }
  | { type: 'research'; node: string }
  | { type: 'buyZone'; zone: string }
) & {
  id?: number; ids?: number[];
  /** Place: the new station's nonce. Other station commands: the target's nonce, or null for a station without one. */
  nonce?: string | null;
  /** Sell and undo: one nonce (or null) per id. */
  nonces?: (string | null)[];
};

export const STALE_TARGET = 'This station has changed. Refresh the controls.';

const NONCE = /^[A-Za-z0-9_-]{8,64}$/;
export const validNonce = (n: unknown): n is string => typeof n === 'string' && NONCE.test(n);

/** A placement nonce from a random source. The server still checks it. */
export function newPlacementNonce(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

/** Server check of a placement nonce: well formed and not already used by a station
 * that exists or can be restored by undo. Missing nonces keep older clients working. */
export function placementNonceError(s: GameState, a: Action): string | null {
  if (!a || a.type !== 'place' || a.nonce === undefined) return null;
  if (!validNonce(a.nonce)) return 'Invalid action.';
  const used = (e: Entity) => e.nonce === a.nonce;
  if (Object.values(s.entities).some(used) || s.lastSold?.entities.some(used)) return 'Invalid action.';
  return null;
}

/** Nonces a command depends on, for deferring it until its placement is confirmed. */
export function targetNonces(a: Action): string[] {
  const list = a.type === 'sell' || a.type === 'undoSell' ? a.nonces ?? [] : a.type === 'place' ? [] : [a.nonce];
  return list.filter((n): n is string => typeof n === 'string');
}

const nonceOf = (e: Entity | undefined) => e?.nonce ?? null;

/** Enumerate each machine once, in cell order, even for a partial footprint. */
function saleTargets(s: GameState, a: Extract<Action, { type: 'sell' }>): Entity[] {
  const w = Math.floor(a.w), h = Math.floor(a.h);
  if (!(w >= 1 && h >= 1) || w * h > MAX_SELL_AREA) return [];
  const found = new Set<Entity>();
  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      const e = getEntity(s, a.x + dx, a.y + dy);
      if (e) found.add(e);
    }
  }
  return [...found];
}

function saleIds(s: GameState, a: Extract<Action, { type: 'sell' | 'undoSell' }>): number[] {
  return (a.type === 'sell' ? saleTargets(s, a) : s.lastSold?.entities ?? []).map(e => e.id);
}

/** Bind before optimistic changes. Preserve any ID captured when the form opened. */
export function bindActionTargets(s: GameState, a: Action): Action {
  if (a.type === 'sell' || a.type === 'undoSell') {
    if (a.ids !== undefined) return a;
    const found = a.type === 'sell' ? saleTargets(s, a) : s.lastSold?.entities ?? [];
    return { ...a, ids: found.map(e => e.id), nonces: found.map(nonceOf) };
  }
  if ('x' in a && a.type !== 'place') {
    const e = getEntity(s, a.x, a.y);
    // The nonce identifies the exact station, even if another client's station has the same ID.
    if (e && (a.id === undefined || a.id === e.id)) return { ...a, id: e.id, ...(a.nonce === undefined && { nonce: nonceOf(e) }) };
  }
  return a;
}

/** Settings may change freely while a teammate edits the same physical machine. */
export function sameActionTargets(s: GameState, a: Action, required = false): boolean {
  if (!a || typeof a !== "object") return false;
  if (a.type === 'sell' || a.type === 'undoSell') {
    if (!required && a.ids === undefined) return true;
    const found = a.type === 'sell' ? saleTargets(s, a) : s.lastSold?.entities ?? [];
    const ids = found.map(e => e.id);
    if (a.nonces !== undefined && (!Array.isArray(a.nonces) || a.nonces.length !== found.length ||
        found.some((e, i) => nonceOf(e) !== a.nonces![i]))) return false;
    return Array.isArray(a.ids) && ids.length === a.ids.length && ids.every((id, i) => id === a.ids![i]);
  }
  if ('x' in a && a.type !== 'place') {
    const e = getEntity(s, a.x, a.y);
    if (a.nonce !== undefined && nonceOf(e) !== a.nonce) return false;
    if (!required && a.id === undefined) return true;
    return Number.isSafeInteger(a.id) && e?.id === a.id;
  }
  return true;
}

export type ActionResult = { ok: true } | { ok: false; error: string };

const OUT_CAP = 4;
const EXTRACTOR_OUT_CAP = 2;
export const MAX_BUFFER = 10;
export const MAX_BATCH_SIZE = 600;
export const MAX_BATCH_INTERVAL_SEC = 600;

/** Defect rates a host or player can choose for a competition or free game, and the default. */
export const DEFECT_RATE_CHOICES = [0, 0.02, 0.05, 0.1] as const;
export const DEFAULT_DEFECT_RATE = 0.05;
/** Credit limits a host or player can choose for a competition or free game, and the default. */
export const CREDIT_LIMIT_CHOICES = [0, 500, 1000, 2000, 5000] as const;
export const DEFAULT_CREDIT_LIMIT = 500;

/** How far below zero cash may go to buy materials (0 when the game has no credit). */
export function creditLimitOf(state: GameState): number {
  return Math.max(0, state.rules.creditLimit ?? 0);
}

/** Credit still available for materials: the limit while cash is positive, less once it is used. */
export function creditLeft(state: GameState): number {
  const limit = creditLimitOf(state);
  return Math.max(0, Math.min(limit, state.cash + limit));
}

/** Whether materials costing `price` may be bought now, using credit where the game allows it. */
function canPayForMaterial(state: GameState, price: number): boolean {
  return state.cash - price >= -creditLimitOf(state);
}
export const SIX_SIGMA_RATE = 3.4 / 1_000_000;
export const SIX_SIGMA_RP = 250;

// Remaining fraction of the base risk after successive reductions of 20%, 35%, 50%, and 70%.
const DEFECT_MULTIPLIER_BY_LEVEL = [1, 0.8, 0.52, 0.26, 0.078];

export function defectRateOf(state: GameState, type: string, level = 1, sixSigma = false): number {
  const baseRate = state.rules.defects?.[type] ?? state.rules.defectRate ?? 0;
  const rate = baseRate * DEFECT_MULTIPLIER_BY_LEVEL[Math.min(level, DEFECT_MULTIPLIER_BY_LEVEL.length) - 1];
  return sixSigma ? Math.min(rate, SIX_SIGMA_RATE) : rate;
}

export function createGame(map: MapDef, seed = 1, rules: Rules = {}): GameState {
  // Floor 1 is the map itself; the floors above follow it in the grid, one void row apart.
  const plans = [map, ...(map.floors ?? [])];
  const floors: FloorState[] = [];
  let top = 0;
  for (const [i, p] of plans.entries()) {
    floors.push({ id: i + 1, y0: top, width: p.width, height: p.height });
    top += p.height + 1;
  }
  const width = Math.max(...plans.map((p) => p.width));
  const height = top - 1;
  const n = width * height;
  const deposits: (string | null)[] = new Array(n).fill(null);
  const blocked: boolean[] = new Array(n).fill(true);
  const terrain: (BlockKind | null)[] = new Array(n).fill('void');
  const locked: boolean[] = new Array(n).fill(false);
  const zones: ZoneState[] = [];
  for (const [i, p] of plans.entries()) {
    const y0 = floors[i].y0;
    for (let y = 0; y < p.height; y++) for (let x = 0; x < p.width; x++) {
      blocked[(y0 + y) * width + x] = false;
      terrain[(y0 + y) * width + x] = null;
    }
    for (const d of p.deposits) deposits[(y0 + d.y) * width + d.x] = d.item;
    for (const b of p.blocked) {
      blocked[(y0 + b.y) * width + b.x] = true;
      terrain[(y0 + b.y) * width + b.x] = b.kind ?? 'wall';
    }
    for (const z of p.zones ?? []) {
      const zc: number[] = [];
      for (const [x, y, w, h] of z.rects) for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) zc.push((y0 + yy) * width + xx);
      if (!rules.openMap) for (const c of zc) locked[c] = true;
      zones.push({ id: z.id, name: z.name, cells: zc, price: z.price, research: z.research, bought: !!rules.openMap, paid: 0 });
    }
  }
  return {
    locked,
    zones,
    version: 1,
    mapId: map.id,
    width,
    height,
    floors,
    tick: 0,
    seed,
    rng: seed >>> 0,
    cash: map.startCash,
    rp: 0,
    deposits,
    blocked,
    terrain,
    entities: {},
    occ: new Array(n).fill(-1),
    researched: [],
    milestones: [],
    rules,
    ...(rules.advanced === true && { market: newMarket() }),
    nextId: 1,
    lastSold: null,
    replay: { events: [] },
    stats: {
      revenue: 0,
      buildCost: 0,
      capitalSpent: 0,
      qualityCosts: { sixSigma: 0, researchPoints: 0, inspectorCapital: 0, inspectorRunning: 0 },
      runningCost: 0,
      holdingCost: 0,
      materialCost: 0,
      purchaseCost: 0,
      labPoints: 0,
      labUnits: 0,
      labBasePoints: 0,
      returnsCost: 0,
      scrapped: 0,
      defectsShipped: 0,
      defectsCaught: 0,
      defectsScrapped: 0,
      made: 0,
      defectsMade: 0,
      sold: {},
      recentSales: [],
      recentLead: [],
      ledger: { released: 0, bought: 0, joined: 0, split: 0 },
      salesMix: { full: 0, discounted: 0, contract: 0 },
      wipStages: { inputs: 0, active: 0, outputs: 0, transport: 0, stock: 0 },
      retired: { stations: 0, times: {} },
      wipIntegral: 0,
      exits: 0,
      leadSum: 0,
    },
  };
}

/**
 * Start a new game at a higher tier: the research and milestones of the lower tiers are done,
 * the areas for sale on the lower floors are bought, and the starting cash is the tier's.
 * Tier 1 (or an unknown tier) leaves the game as it is.
 */
export function startAtTier(state: GameState, data: GameData, tier: number): GameState {
  const def = data.startTiers.find((t) => t.tier === tier);
  if (!def || tier <= 1 || !tierAllowed(state, tier)) return state;
  state.rules.startTier = tier;
  state.researched = [...new Set([...state.researched, ...def.research])];
  state.milestones = [...new Set([...state.milestones, ...def.milestones])];
  if (def.cash !== undefined) state.cash = def.cash;
  for (const z of state.zones) {
    if (zoneFloor(state, z) < tier && !z.bought) {
      z.bought = true;
      for (const i of z.cells) state.locked[i] = false;
    }
  }
  return state;
}

/** Highest tier a map can start at: one per floor, as far as the data defines tiers. */
export function maxStartTier(map: MapDef, data: GameData): number {
  const floors = 1 + (map.floors?.length ?? 0);
  return Math.max(1, ...data.startTiers.filter((t) => t.tier <= floors).map((t) => t.tier));
}

/** Seeded random number in [0, 1) (mulberry32). */
export function nextRandom(state: GameState): number {
  let t = (state.rng = (state.rng + 0x6d2b79f5) >>> 0);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

// ---------- helpers ----------

export const idx = (s: GameState, x: number, y: number) => y * s.width + x;
const inside = (s: GameState, x: number, y: number) => x >= 0 && y >= 0 && x < s.width && y < s.height;

/** The floor a grid row belongs to, or undefined for the void rows between floors. */
export function floorAt(state: GameState, y: number): FloorState | undefined {
  return state.floors.find((f) => y >= f.y0 && y < f.y0 + f.height);
}

export function tierAllowed(state: GameState, tier: number): boolean {
  return tier <= (state.rules.maxTier ?? Infinity);
}

/** Whether a floor is available in this game and open for building. */
export function floorOpen(state: GameState, data: GameData, id: number): boolean {
  const m = data.floors.find((f) => f.id === id)?.milestone;
  return tierAllowed(state, id) && (!m || !!state.rules.openFloors || state.milestones.includes(m));
}

export function milestoneTier(data: GameData, id: string): number {
  return data.floors.find((f) => f.milestone === id)?.id ?? 1;
}

/** Research follows the tier of its milestone and prerequisites. */
export function researchTier(data: GameData, id: string): number {
  const r = data.research[id];
  const own = r.milestone ? milestoneTier(data, r.milestone) : 1;
  return Math.max(own, ...r.requires.map((q) => researchTier(data, q)));
}

export function isUnlocked(state: GameState, research?: string): boolean {
  return !research || state.researched.includes(research);
}

export function canBuild(state: GameState, def: MachineDef): boolean {
  if (state.rules.allowed) return state.rules.allowed.includes(def.id);
  return isUnlocked(state, def.research) && (!def.milestone || state.milestones.includes(def.milestone));
}

/** Progress toward a milestone in its own unit (dollars or units). */
export function milestoneProgress(state: GameState, data: GameData, id: string): { value: number; target: number; done: boolean } {
  const m = data.milestones[id];
  const value = m.metric === 'revenue'
    ? state.stats.revenue
    : Object.values(state.stats.sold).reduce((a, n) => a + n, 0);
  return { value: Math.min(value, m.target), target: m.target, done: state.milestones.includes(id) };
}

function checkMilestones(state: GameState, data: GameData): void {
  for (const id in data.milestones) {
    if (state.milestones.includes(id) || !tierAllowed(state, milestoneTier(data, id))) continue;
    const p = milestoneProgress(state, data, id);
    if (p.value >= p.target) state.milestones.push(id);
  }
}

function researchMultiplier(state: GameState, data: GameData, key: 'beltSpeed' | 'machineSpeed'): number {
  let m = 1;
  for (const r of state.researched) m *= data.research[r]?.[key] ?? 1;
  return m;
}

export function machineSpeed(state: GameState, data: GameData, e: Pick<Entity, 'level'>): number {
  return (1 + 0.25 * (e.level - 1)) * researchMultiplier(state, data, 'machineSpeed');
}

/** Capacity with uninterrupted inputs and output space. Each batch finishes on a whole tick. */
export function productionRates(state: GameState, data: GameData, type: string, level: number, recipe: RecipeDef, sixSigma = false) {
  const cycleTicks = Math.ceil(recipe.ticks / machineSpeed(state, data, { level }));
  const gross = (60 * data.tickRate * outputCount(recipe)) / cycleTicks;
  return { seconds: cycleTicks / data.tickRate, gross, good: gross * (1 - defectRateOf(state, type, level, sixSigma)) };
}

/** Floor (from 1) of an area. */
export function zoneFloor(state: GameState, z: ZoneState): number {
  return floorAt(state, Math.floor(z.cells[0] / state.width))?.id ?? 1;
}

/** Price of an area now: its base price, raised by ESCALATION for every area already bought on the
 *  same floor (see expansion.ts for how base prices are set). */
export function zonePrice(state: GameState, z: ZoneState): number {
  const floor = zoneFloor(state, z);
  const owned = state.zones.filter((q) => q.bought && q.paid > 0 && zoneFloor(state, q) === floor).length;
  return Math.round((z.price * (1 + ESCALATION * owned)) / 10) * 10;
}

/** Parts a purchasing dock on this floor can buy: made items of the tiers below the floor. */
export function purchasable(data: GameData, floor: number): string[] {
  return Object.values(data.items).filter((it) => it.kind !== 'raw' && (it.tier ?? 1) < floor).map((it) => it.id);
}

/** Price a purchasing dock pays for one unit of an item. */
export function purchasePrice(data: GameData, item: string): number {
  return Math.round(data.items[item].price * data.purchaseMarkup * 100) / 100;
}

export function supplierPrice(data: GameData, item: string, express = false): number {
  const price = purchasePrice(data, item);
  return express ? Math.round(price * EXPRESS_FACTOR * 100) / 100 : price;
}

/** Whole working ticks for one release, shared by the planner and the simulation. */
function releaseTicks(def: MachineDef, work: number): number {
  return Math.ceil((def.extractTicks ?? 10) / work);
}

export function releaseCapacity(state: GameState, data: GameData, def: MachineDef, level: number, cells: number): number {
  return 60 * data.tickRate / releaseTicks(def, cells * machineSpeed(state, data, { level }));
}

/** Most units per minute an extractor or purchasing dock can release where it stands (its full capacity). */
export function extractorCapacity(state: GameState, data: GameData, e: Entity): number {
  const def = data.machines[e.type];
  const cells = def.kind === 'purchaser' ? 1 : extractorSource(state, data, e).cells;
  return releaseCapacity(state, data, def, e.level, cells);
}

/** Use complete machine cycles instead of a rounded units/minute estimate. */
export function batchCapacity(state: GameState, data: GameData, e: Entity, intervalSec: number): number {
  if (!Number.isInteger(intervalSec) || intervalSec < 1 || intervalSec > MAX_BATCH_INTERVAL_SEC) return 0;
  const def = data.machines[e.type];
  const cells = def.kind === 'purchaser' ? 1 : def.kind === 'extractor' ? extractorSource(state, data, e).cells : 0;
  const ticks = releaseTicks(def, cells * machineSpeed(state, data, e));
  return Math.min(MAX_BATCH_SIZE, Math.floor(intervalSec * data.tickRate / ticks));
}

/** The pair (0,0) returns the source to continuous operation. */
export function batchError(state: GameState, data: GameData, e: Entity, size: number, intervalSec: number): string | null {
  const kind = data.machines[e.type].kind;
  if (kind !== 'extractor' && kind !== 'purchaser') return 'Choose an extractor or purchasing dock.';
  if (size === 0 && intervalSec === 0) return null;
  if (!Number.isInteger(size) || size < 1 || size > MAX_BATCH_SIZE ||
      !Number.isInteger(intervalSec) || intervalSec < 1 || intervalSec > MAX_BATCH_INTERVAL_SEC) {
    return 'Use whole batch sizes and intervals from 1 to 600.';
  }
  return size > batchCapacity(state, data, e, intervalSec) ? 'Batch exceeds capacity for this interval.' : null;
}

export function machineCost(state: GameState, def: MachineDef): number {
  return state.rules.machineCosts?.[def.id] ?? def.cost;
}

export function upgradeCost(def: MachineDef, level: number, state?: GameState): number {
  return (state ? machineCost(state, def) : def.cost) * level;
}

export function inputCap(recipe: RecipeDef, item: string, e?: Entity): number {
  const need = recipe.inputs[item] ?? 0;
  if (e && e.bufferCap !== null) return Math.max(need, e.bufferCap);
  return Math.max(2, need * 2);
}

export function demandOf(state: GameState, data: GameData, item: string): number {
  const base = state.rules.demand?.[item] ?? data.items[item].demandPerMin;
  return state.rules.advanced === true ? spotDemand(base, state.tick, data) : base;
}

/** Market for one good unit at any sales dock in this factory, including lesson-specific demand. */
export function marketQuote(state: GameState, data: GameData, item: string) {
  const fullPrice = data.items[item].price;
  const demand = demandOf(state, data, item);
  const excessPrice = fullPrice * data.oversupplyPriceFactor;
  let fullSales = 0;
  let excessSales = 0;
  let occupied = 0;
  const cutoff = state.tick - 60 * data.tickRate;
  // The oldest completed tick still belongs to the history, but its demand
  // slots are free for the next sale. Sales earlier this tick count immediately.
  for (const sale of state.stats.recentSales) {
    if (sale.item !== item || sale.order) continue;
    if (sale.full === false) excessSales++;
    else {
      fullSales++;
      if (sale.tick > cutoff) occupied++;
    }
  }
  const nextPrice = occupied < demand ? fullPrice : excessPrice;
  return { fullPrice, demand, excessPrice, fullSales, excessSales, nextPrice };
}

function outputCount(recipe: RecipeDef): number {
  return Object.values(recipe.outputs).reduce((a, b) => a + b, 0);
}

function newEntity(state: GameState, type: string, x: number, y: number, dir: Dir, recipe: string | null, cost: number): Entity {
  return {
    id: state.nextId++,
    type,
    x,
    y,
    dir,
    level: 1,
    spent: cost,
    recipe,
    inBuf: {},
    outBuf: [],
    working: false,
    progress: 0,
    pendingBirth: 0,
    pendingDefect: false,
    belt: null,
    util: 0,
    status: 'idle',
    bufferCap: null,
    rateLimit: null,
    brokenTicks: 0,
    off: false,
    rr: 0,
    outSides: SIDE_FRONT,
    outPorts: null,
    mode: 'even',
    filter: null,
  };
}

/** New arrivals have either an original source card or a retained one-to-one source tag. */
export const flowSource = (u: Unit) => u.flowSource ?? u.kanbanSource;

/** Same population as unitsHeld. Paid supplier orders have not entered the factory yet. */
export function visitHeld(e: Entity, visit: (source: number | undefined, birth: number) => void) {
  if (e.working) visit(e.pendingFlow, e.pendingBirth);
  if (e.belt) visit(flowSource(e.belt), e.belt.birth);
  for (const u of e.outBuf) visit(flowSource(u), u.birth);
  for (const key in e.inBuf) for (const u of e.inBuf[key]) visit(flowSource(u), u.birth);
}

function breakFlow(s: GameState, source: number | undefined) {
  (s.stats.flowBreaks ??= {})[source ?? 0] = s.tick;
}

const TIMED_KINDS = new Set(['converter', 'extractor', 'purchaser', 'inspector']);

/** Keep a removed station's measured state time (sign 1), or take it back when an
 * undo restores the same station with the same counters (sign -1). */
function retireTimes(state: GameState, data: GameData, e: Entity, sign: 1 | -1) {
  const r = state.stats.retired;
  if (!r || !e.times || !TIMED_KINDS.has(data.machines[e.type].kind) || !measuredTicks(e)) return;
  r.stations += sign;
  for (const k in e.times) {
    const key = k as MachineStatus;
    r.times[key] = (r.times[key] ?? 0) + sign * (e.times[key] ?? 0);
  }
}

/** Sell machines for their refund and remember them (emptied) so the sale can be undone. */
function sellEntities(state: GameState, data: GameData, list: Entity[], preparing: boolean): ActionResult {
  // A plan can only release the exact investment in unused equipment.
  if (preparing && (list.some(e => unitsHeld(e) || e.inbound?.length)
      || list.reduce((sum, e) => sum + e.spent, 0) > (state.stats.capitalSpent ?? 0))) {
    return { ok: false, error: 'Unavailable during preparation.' };
  }
  let refund = 0;
  const kept: Entity[] = [];
  for (const e of list) {
    refund += preparing ? e.spent : refundOf(data, e);
    if (preparing && state.stats.qualityCosts && data.machines[e.type].kind === 'inspector') {
      state.stats.qualityCosts.inspectorCapital -= e.spent;
    }
    state.stats.scrapped += unitsHeld(e) + (e.inbound?.length ?? 0);
    retireTimes(state, data, e, 1);
    visitHeld(e, source => breakFlow(state, source));
    delete e.pendingFlow;
    delete e.inbound;
    delete e.pendingSource;
    delete e.pendingCards;
    for (const c of entityCells(data, e)) state.occ[idx(state, c.x, c.y)] = -1;
    delete state.entities[idx(state, e.x, e.y)];
    // Undo restores the same equipment, including any unfinished repairs.
    kept.push({ ...e, inBuf: {}, outBuf: [], working: false, progress: 0, releaseCredit: 0, pendingBirth: 0,
      pendingDefect: false, belt: null, status: e.off ? 'off' : e.brokenTicks ? 'broken' : 'idle' });
  }
  state.cash += refund;
  state.stats.buildCost -= refund;
  if (preparing) state.stats.capitalSpent = (state.stats.capitalSpent ?? 0) - refund;
  state.lastSold = { tick: state.tick, refund, entities: kept };
  return { ok: true };
}

/** Refund for selling a machine. */
export function refundOf(data: GameData, e: Entity): number {
  return Math.floor(e.spent * data.refundRate);
}

function unitsHeld(e: Entity): number {
  let n = e.outBuf.length + (e.belt ? 1 : 0) + (e.working ? 1 : 0);
  for (const k in e.inBuf) n += e.inBuf[k].length;
  return n;
}

export function countWip(state: GameState): number {
  return totalWip(Object.values(state.entities)) + stockCount(state);
}

function stockCount(state: GameState): number {
  return state.rules.advanced === true ? state.market?.stock.length ?? 0 : 0;
}

function totalWip(entities: Entity[]): number {
  let n = 0;
  for (const e of entities) n += unitsHeld(e);
  return n;
}

/** The same count as countWip in one pass. When stage counters exist, add this
 * tick's units to them, so their sum always equals the inventory integral. */
function heldByStage(state: GameState, data: GameData, entities: Entity[], acc?: Record<WipStage, number>): number {
  if (!acc) return totalWip(entities) + stockCount(state);
  let total = 0;
  for (const e of entities) {
    const n = unitsHeld(e);
    if (!n) continue;
    total += n;
    const kind = data.machines[e.type].kind;
    if (kind === 'conveyor' || kind === 'elevator' || kind === 'splitter' || kind === 'merger') {
      acc.transport += n;
      continue;
    }
    const active = e.working ? 1 : 0, outputs = e.outBuf.length, belt = e.belt ? 1 : 0;
    acc.active += active;
    acc.outputs += outputs;
    acc.transport += belt;
    acc.inputs += n - active - outputs - belt;
  }
  const stock = stockCount(state);
  acc.stock += stock;
  return total + stock;
}

export function getEntity(state: GameState, x: number, y: number): Entity | undefined {
  if (!inside(state, x, y)) return undefined;
  const k = state.occ[idx(state, x, y)];
  return k >= 0 ? state.entities[k] : undefined;
}

/** Width and height of a machine in cells when it faces right (dir 0). */
export function baseDims(data: GameData, type: string): { w: number; h: number } {
  const d = data.machines[type];
  const w = d.w ?? d.size ?? 1;
  return { w, h: d.h ?? d.size ?? w };
}

/** Width and height in cells for a facing direction; up and down swap the sides. */
export function dimsOf(data: GameData, type: string, dir: Dir): { w: number; h: number } {
  const { w, h } = baseDims(data, type);
  return dir % 2 === 0 ? { w, h } : { w: h, h: w };
}

/** Cells covered by a w x h rectangle with its top-left cell at (x, y). */
export function footprint(x: number, y: number, w: number, h = w): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = [];
  for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) out.push({ x: x + dx, y: y + dy });
  return out;
}

/** Cells covered by an entity. */
export function entityCells(data: GameData, e: { type: string; x: number; y: number; dir: Dir; lift?: number }): { x: number; y: number }[] {
  const { w, h } = dimsOf(data, e.type, e.dir);
  const cells = footprint(e.x, e.y, w, h);
  // A freight elevator also takes its landing cell on the other floor.
  if (e.lift) cells.push({ x: e.x, y: e.y + e.lift });
  return cells;
}

/** The cell a machine delivers to: in front of the middle of its output side. */
export function frontCell(e: { x: number; y: number; dir: Dir }, w: number, h: number): { x: number; y: number } {
  return sideCell(e.x, e.y, w, h, e.dir);
}

/** The cell next to the middle of one side of a w x h block (side given as an absolute direction). */
export function sideCell(x: number, y: number, w: number, h: number, side: Dir): { x: number; y: number } {
  const e = { x, y };
  const mx = Math.floor((w - 1) / 2);
  const my = Math.floor((h - 1) / 2);
  switch (side) {
    case 0: return { x: e.x + w, y: e.y + my };
    case 1: return { x: e.x + mx, y: e.y + h };
    case 2: return { x: e.x - 1, y: e.y + my };
    default: return { x: e.x + mx, y: e.y - 1 };
  }
}

/** Output cell of an entity. */
export function entityFront(data: GameData, e: { type: string; x: number; y: number; dir: Dir; lift?: number }): { x: number; y: number } {
  // A freight elevator delivers in front of its landing on the other floor.
  if (e.lift) return { x: e.x + DX[e.dir], y: e.y + e.lift + DY[e.dir] };
  const { w, h } = dimsOf(data, e.type, e.dir);
  return frontCell(e, w, h);
}

/** Absolute directions of the sides a machine delivers to, front first, then right, back, left. */
export function outputDirs(e: { dir: Dir; outSides?: number }): Dir[] {
  const mask = e.outSides || SIDE_FRONT;
  const out: Dir[] = [];
  for (let i = 0; i < 4; i++) if (mask & (1 << i)) out.push(((e.dir + i) % 4) as Dir);
  return out;
}

/** True for machines whose output sides the player can choose. */
export function hasOutputSides(data: GameData, type: string): boolean {
  const k = data.machines[type]?.kind;
  return k === 'converter' || k === 'extractor' || k === 'inspector' || k === 'purchaser';
}

/** Why a machine cannot occupy these cells, or null if it can. `self` is ignored as an occupant. */
function footprintError(state: GameState, cells: { x: number; y: number }[], self = -1): string | null {
  if (!cells.every((c) => inside(state, c.x, c.y))) return 'Outside the map.';
  if (cells.some((c) => state.blocked[idx(state, c.x, c.y)])) return 'This cell is blocked.';
  if (cells.some((c) => state.locked?.[idx(state, c.x, c.y)])) return 'Buy this area first.';
  if (cells.some((c) => { const o = state.occ[idx(state, c.x, c.y)]; return o >= 0 && o !== self; })) return 'This cell is occupied.';
  return null;
}

/** Rebuild the occupancy grid from the entity list (after loading a save). */
export function rebuildOccupancy(state: GameState, data: GameData): void {
  state.occ = new Array(state.width * state.height).fill(-1);
  for (const k in state.entities) {
    const e = state.entities[k];
    for (const c of entityCells(data, e)) state.occ[idx(state, c.x, c.y)] = Number(k);
  }
}

// ---------- actions ----------

export function applyAction(state: GameState, data: GameData, a: Action): ActionResult {
  return commitAction(state, data, a, false);
}

/** Only the room clock may choose preparation. The first production tick also
 * starts at tick zero and must follow the normal resale rules. */
export function applyPreparationAction(state: GameState, data: GameData, a: Action): ActionResult {
  if (state.tick !== 0) return { ok: false, error: 'Preparation has ended.' };
  switch (a.type) {
    case 'place': case 'remove': case 'sell': case 'rotate': case 'upgrade':
    case 'setRecipe': case 'setBufferCap': case 'setRate': case 'setBatch': case 'setPower':
    case 'setOutputs': case 'setPorts': case 'setRoute': case 'setPurchase':
    case 'setStaff': case 'setConwip': case 'setSupply': case 'setFulfillment':
      return commitAction(state, data, a, true);
    default:
      return { ok: false, error: 'Unavailable during preparation.' };
  }
}

function commitAction(state: GameState, data: GameData, a: Action, preparing: boolean): ActionResult {
  const previousSale = state.lastSold;
  // An older server may receive a decision from a newer client.
  const result = performAction(state, data, a, preparing) ?? { ok: false, error: 'Unknown action.' };
  if (result?.ok) {
    const target = 'x' in a ? getEntity(state, a.x, a.y) : undefined;
    recordDecision(state, a, target, previousSale);
    // An uncommitted removal must never be restored by a production undo.
    if (preparing) state.lastSold = null;
  }
  return result;
}

/** A teammate may replace a station while its controls are open. */
function stationForAction(state: GameState, a: Pick<Entity, 'id' | 'x' | 'y'>): Entity | undefined {
  if (!Number.isInteger(a.x) || !Number.isInteger(a.y)) return;
  const e = getEntity(state, a.x, a.y);
  return e && e.id === a.id && e.x === a.x && e.y === a.y ? e : undefined;
}

/** Check all costs before committing a new investment. Sale refunds never replenish this budget. */
function invest(state: GameState, cost: number, research = 0): string | null {
  const spent = (state.stats.capitalSpent ?? 0) + cost;
  if (state.rules.capitalBudget !== undefined && spent > state.rules.capitalBudget) return 'Capital budget exceeded.';
  if (state.cash < cost) return 'Not enough money.';
  if (state.rp < research) return 'Not enough research points.';
  state.cash -= cost;
  state.rp -= research;
  state.stats.buildCost += cost;
  state.stats.capitalSpent = spent;
  return null;
}

function performAction(state: GameState, data: GameData, a: Action, preparing: boolean): ActionResult {
  switch (a.type) {
    case 'setFulfillment': {
      if (state.rules.advanced !== true || !validPolicy(a.policy)) return { ok: false, error: 'Not available yet.' };
      (state.market ??= newMarket()).policy = a.policy;
      return { ok: true };
    }
    case 'place': {
      const def = data.machines[a.machine];
      if (!def) return { ok: false, error: 'Unknown machine.' };
      if (!canBuild(state, def)) return { ok: false, error: 'Not available yet.' };
      const dir = (((a.dir % 4) + 4) % 4) as Dir;
      const { w, h } = dimsOf(data, def.id, dir);
      const cells = footprint(a.x, a.y, w, h);
      const err = footprintError(state, cells);
      if (err) return { ok: false, error: err };
      const floor = floorAt(state, a.y)!;
      if (def.floor !== undefined && floor.id !== def.floor) return { ok: false, error: `This machine is built on floor ${def.floor}.` };
      if (!floorOpen(state, data, floor.id)) return { ok: false, error: 'This floor is not open yet.' };
      let lift: number | undefined;
      if (def.kind === 'elevator') {
        const to = state.floors.find((f) => f.id === floor.id + (def.lift ?? 1));
        if (!to) return { ok: false, error: 'There is no floor to reach.' };
        if (!floorOpen(state, data, to.id)) return { ok: false, error: 'This floor is not open yet.' };
        lift = to.y0 - floor.y0;
        const landing = { x: a.x, y: a.y + lift };
        const lerr = footprintError(state, [landing]);
        if (lerr) return { ok: false, error: `The landing on the other floor is not free: ${lerr}` };
        cells.push(landing);
      }
      if (def.kind === 'extractor' && !cells.some((c) => state.deposits[idx(state, c.x, c.y)])) return { ok: false, error: 'Extractors must be placed on a deposit.' };
      if (def.kind === 'purchaser' && purchasable(data, floor.id).length === 0) return { ok: false, error: 'Nothing can be bought on this floor.' };
      const i = idx(state, a.x, a.y);
      const cost = machineCost(state, def);
      const recipe = def.recipes?.find((r) => isUnlocked(state, data.recipes[r].research) || !!state.rules.allowed) ?? null;
      const error = invest(state, cost);
      if (error) return { ok: false, error };
      if (def.kind === 'inspector' && state.stats.qualityCosts) state.stats.qualityCosts.inspectorCapital += cost;
      state.entities[i] = newEntity(state, def.id, a.x, a.y, dir, recipe, cost);
      if (validNonce(a.nonce)) state.entities[i].nonce = a.nonce;
      if (['extractor', 'purchaser', 'converter', 'inspector'].includes(def.kind)) state.entities[i].completedUnits = 0;
      if (def.kind === 'extractor' || def.kind === 'purchaser') state.entities[i].flowSince = state.tick;
      if (state.rules.advanced === true && def.kind === 'converter') {
        state.entities[i].staffed = operatorCount(state) < OPERATOR_LIMIT;
      }
      if (lift) state.entities[i].lift = lift;
      for (const c of cells) state.occ[idx(state, c.x, c.y)] = i;
      return { ok: true };
    }
    case 'remove': {
      const e = getEntity(state, a.x, a.y);
      if (!e) return { ok: false, error: 'Nothing to remove.' };
      return sellEntities(state, data, [e], preparing);
    }
    case 'sell': {
      const w = Math.floor(a.w), h = Math.floor(a.h);
      if (!(w >= 1 && h >= 1) || w * h > MAX_SELL_AREA) return { ok: false, error: 'Area too large.' };
      const found = saleTargets(state, a);
      if (!found.length) return { ok: false, error: 'Nothing to remove.' };
      return sellEntities(state, data, found, preparing);
    }
    case 'undoSell': {
      const b = state.lastSold;
      if (!b || state.tick - b.tick > UNDO_SELL_TICKS) return { ok: false, error: 'Nothing to undo.' };
      for (const e of b.entities) {
        if (footprintError(state, entityCells(data, e))) return { ok: false, error: 'The space has been used.' };
      }
      if (state.cash < b.refund) return { ok: false, error: 'Not enough money.' };
      state.cash -= b.refund;
      state.stats.buildCost += b.refund;
      // A worker released by the sale may already have been reassigned.
      let available = state.rules.advanced === true ? OPERATOR_LIMIT - operatorCount(state) : 0;
      for (const e of b.entities) {
        if (state.rules.advanced === true && e.staffed) e.staffed = available-- > 0;
        if (e.flowSince !== undefined) e.flowSince = state.tick;
        retireTimes(state, data, e, -1);
        const key = idx(state, e.x, e.y);
        state.entities[key] = e;
        for (const c of entityCells(data, e)) state.occ[idx(state, c.x, c.y)] = key;
      }
      state.lastSold = null;
      return { ok: true };
    }
    case 'rotate': {
      const e = getEntity(state, a.x, a.y);
      if (!e) return { ok: false, error: 'Nothing to rotate.' };
      // Production machines are turned only before they are placed, so the player sees the
      // exact cells they will take; their outputs are chosen with the port arrows instead.
      if (hasOutputSides(data, e.type)) return { ok: false, error: 'Placed machines cannot be turned. Press R before placing.' };
      const dir = ((e.dir + 1) % 4) as Dir;
      const { w, h } = dimsOf(data, e.type, dir);
      const key = idx(state, e.x, e.y);
      const err = footprintError(state, footprint(e.x, e.y, w, h), key);
      if (err) return { ok: false, error: `No room to turn: ${err}` };
      for (const c of entityCells(data, e)) state.occ[idx(state, c.x, c.y)] = -1;
      e.dir = dir;
      for (const c of entityCells(data, e)) state.occ[idx(state, c.x, c.y)] = key;
      return { ok: true };
    }
    case 'sixSigma': {
      const e = getEntity(state, a.x, a.y);
      if (!e || data.machines[e.type].kind !== 'converter' || e.level !== data.maxLevel)
        return { ok: false, error: 'Select a level 5 processing machine.' };
      if (e.sixSigma || defectRateOf(state, e.type, e.level) <= SIX_SIGMA_RATE)
        return { ok: false, error: 'This machine already meets the quality target.' };
      const cost = upgradeCost(data.machines[e.type], e.level, state);
      const error = invest(state, cost, SIX_SIGMA_RP);
      if (error) return { ok: false, error };
      e.spent += cost;
      e.sixSigma = true;
      if (state.stats.qualityCosts) {
        state.stats.qualityCosts.sixSigma += cost;
        state.stats.qualityCosts.researchPoints += SIX_SIGMA_RP;
      }
      return { ok: true };
    }
    case 'upgrade': {
      const e = getEntity(state, a.x, a.y);
      if (!e) return { ok: false, error: 'Nothing to upgrade.' };
      const def = data.machines[e.type];
      if (def.kind !== 'converter' && def.kind !== 'extractor' && def.kind !== 'inspector' && def.kind !== 'lab' && def.kind !== 'purchaser') return { ok: false, error: 'This cannot be upgraded.' };
      if (e.level >= data.maxLevel) return { ok: false, error: 'Already at maximum level.' };
      const cost = upgradeCost(def, e.level, state);
      const error = invest(state, cost);
      if (error) return { ok: false, error };
      if (def.kind === 'inspector' && state.stats.qualityCosts) state.stats.qualityCosts.inspectorCapital += cost;
      e.spent += cost;
      e.level += 1;
      return { ok: true };
    }
    case 'service': {
      if (state.rules.advanced !== true) return { ok: false, error: 'Not available yet.' };
      const e = stationForAction(state, a);
      if (!e) return { ok: false, error: 'This station has changed. Refresh the controls.' };
      const def = data.machines[e.type];
      if (def.kind !== 'converter' || !serviceAvailable(e)) return { ok: false, error: 'Not available yet.' };
      const cost = serviceCost(machineCost(state, def));
      if (state.cash < cost) return { ok: false, error: 'Not enough money.' };
      state.cash -= cost;
      state.stats.runningCost += cost;
      e.serviceTicks = SERVICE_SECONDS * data.tickRate;
      e.status = 'idle';
      return { ok: true };
    }
    case 'setRecipe': {
      const e = getEntity(state, a.x, a.y);
      if (!e) return { ok: false, error: 'No machine here.' };
      const def = data.machines[e.type];
      if (!def.recipes?.includes(a.recipe)) return { ok: false, error: 'This machine cannot run that recipe.' };
      if (!state.rules.allowed && !isUnlocked(state, data.recipes[a.recipe].research)) return { ok: false, error: 'Recipe not researched yet.' };
      if (e.recipe === a.recipe) return { ok: true };
      if (preparing && unitsHeld(e)) return { ok: false, error: 'Unavailable during preparation.' };
      if (!preparing && state.rules.advanced === true) changeover(e, a.recipe, data.tickRate);
      state.stats.scrapped += unitsHeld(e) - (e.belt ? 1 : 0);
      visitHeld(e, source => breakFlow(state, source));
      e.recipe = a.recipe;
      delete e.pendingCards;
      e.inBuf = {};
      e.outBuf = [];
      e.working = false;
      e.progress = 0;
      return { ok: true };
    }
    case 'setBufferCap': {
      const e = getEntity(state, a.x, a.y);
      if (!e) return { ok: false, error: 'No machine here.' };
      const kind = data.machines[e.type].kind;
      if (kind !== 'converter' && kind !== 'inspector') return { ok: false, error: 'Only processing machines have input buffers.' };
      if (a.cap !== null && (!Number.isInteger(a.cap) || a.cap < 1 || a.cap > MAX_BUFFER)) return { ok: false, error: `Buffer size must be 1 to ${MAX_BUFFER}.` };
      e.bufferCap = a.cap;
      return { ok: true };
    }
    case 'setConwip': {
      if (state.rules.advanced !== true) return { ok: false, error: 'Not available yet.' };
      if (a.cap !== null && (!Number.isInteger(a.cap) || a.cap < 1 || a.cap > MAX_CONWIP)) return { ok: false, error: 'Invalid WIP limit.' };
      if (a.cap === null) delete state.conwip;
      else state.conwip = a.cap;
      return { ok: true };
    }
    case 'setSupply': {
      if (state.rules.advanced !== true) return { ok: false, error: 'Not available yet.' };
      const e = stationForAction(state, a);
      if (!e) return { ok: false, error: 'This station has changed. Refresh the controls.' };
      const kind = data.machines[e.type].kind;
      if (kind !== 'extractor' && kind !== 'purchaser') return { ok: false, error: 'Choose an extractor or purchasing dock.' };
      if (typeof a.express !== 'boolean' || (a.express && kind !== 'purchaser')) return { ok: false, error: 'Only purchasing docks buy parts.' };
      if (a.cards !== null && (!Number.isInteger(a.cards) || a.cards < 1 || a.cards > MAX_CARDS)) return { ok: false, error: 'Invalid card count.' };
      if (a.cards === null) delete e.kanbanCards;
      else e.kanbanCards = a.cards;
      if (kind === 'purchaser') e.express = a.express;
      return { ok: true };
    }
    case 'setBatch': {
      const e = stationForAction(state, a);
      if (!e) return { ok: false, error: 'Choose an extractor or purchasing dock.' };
      const { size, intervalSec } = a;
      const error = batchError(state, data, e, size, intervalSec);
      if (error) return { ok: false, error };
      // Repeated saves of the same settings cannot create extra releases.
      if (!size) delete e.batch;
      else if (e.batch?.size !== size || e.batch.intervalSec !== intervalSec) {
        e.batch = { size, intervalSec, remaining: size, nextTick: state.tick + intervalSec * data.tickRate };
      }
      e.rateLimit = null;
      e.releaseCredit = 0;
      return { ok: true };
    }
    case 'setRate': {
      const e = getEntity(state, a.x, a.y);
      if (!e) return { ok: false, error: 'No machine here.' };
      const rk = data.machines[e.type].kind;
      if (rk !== 'extractor' && rk !== 'purchaser') return { ok: false, error: 'Only extractors have a release limit.' };
      if (a.perMin !== null && (!Number.isInteger(a.perMin) || a.perMin < 1 || a.perMin > 600)) return { ok: false, error: 'Release limit must be 1 to 600 per minute.' };
      if (e.batch || e.rateLimit !== a.perMin) e.releaseCredit = 0;
      delete e.batch;
      e.rateLimit = a.perMin;
      return { ok: true };
    }
    case 'setStaff': {
      const e = stationForAction(state, a);
      if (state.rules.advanced !== true || !e
          || data.machines[e.type].kind !== 'converter' || typeof a.staffed !== 'boolean') {
        return { ok: false, error: 'Choose a processing machine in advanced mode.' };
      }
      if (a.staffed && !e.staffed && operatorCount(state) >= OPERATOR_LIMIT) {
        return { ok: false, error: 'Release an operator first.' };
      }
      e.staffed = a.staffed;
      if (!a.staffed && !e.off && !e.brokenTicks) e.status = 'idle';
      return { ok: true };
    }
    case 'setPower': {
      const e = getEntity(state, a.x, a.y);
      if (!e) return { ok: false, error: 'No machine here.' };
      if (!hasPowerSwitch(data, e.type)) return { ok: false, error: 'This machine has no on/off switch.' };
      if (typeof a.on !== 'boolean') return { ok: false, error: 'Choose on or off.' };
      e.off = !a.on;
      if (e.off) e.status = 'off';
      else if (e.status === 'off') e.status = 'idle';
      return { ok: true };
    }
    case 'setOutputs': {
      const e = getEntity(state, a.x, a.y);
      if (!e) return { ok: false, error: 'No machine here.' };
      if (!hasOutputSides(data, e.type)) return { ok: false, error: 'This machine has a fixed output.' };
      if (!Number.isInteger(a.sides) || a.sides < 1 || a.sides > 15) return { ok: false, error: 'Choose at least one output side.' };
      e.outSides = a.sides;
      e.outPorts = null;
      e.rr = 0;
      return { ok: true };
    }
    case 'setPurchase': {
      const e = getEntity(state, a.x, a.y);
      if (!e) return { ok: false, error: 'No machine here.' };
      if (data.machines[e.type].kind !== 'purchaser') return { ok: false, error: 'Only purchasing docks buy parts.' };
      if (a.item !== null && !purchasable(data, floorAt(state, e.y)!.id).includes(a.item)) return { ok: false, error: 'This part cannot be bought here.' };
      if (e.recipe === a.item) return { ok: true };
      if (!preparing && state.rules.advanced === true) changeover(e, a.item, data.tickRate);
      e.recipe = a.item;
      e.progress = 0;
      e.releaseCredit = 0;
      return { ok: true };
    }
    case 'buyZone': {
      const z = state.zones.find((q) => q.id === a.zone);
      if (!z) return { ok: false, error: 'Unknown area.' };
      if (!tierAllowed(state, zoneFloor(state, z))) return { ok: false, error: 'This floor is not open yet.' };
      if (z.bought) return { ok: false, error: 'This area is already yours.' };
      if (z.research && !state.researched.includes(z.research)) return { ok: false, error: 'Research the prerequisites first.' };
      const price = zonePrice(state, z);
      const error = invest(state, price);
      if (error) return { ok: false, error };
      z.bought = true;
      z.paid = price;
      for (const i of z.cells) state.locked[i] = false;
      return { ok: true };
    }
    case 'setPorts': {
      const e = getEntity(state, a.x, a.y);
      if (!e) return { ok: false, error: 'No machine here.' };
      if (!hasOutputSides(data, e.type)) return { ok: false, error: 'This machine has a fixed output.' };
      if (a.ports === null) {
        e.outPorts = null;
        e.rr = 0;
        return { ok: true };
      }
      const valid = portSlots(data, e).reduce((m, p) => m | p.bit, 0);
      if (!Number.isInteger(a.ports) || a.ports <= 0 || (a.ports & ~valid) !== 0) return { ok: false, error: 'Choose at least one output port.' };
      e.outPorts = a.ports;
      let sides = 0;
      for (let side = 0; side < 4; side++) if (a.ports & (0xf << (side * 4))) sides |= 1 << side;
      e.outSides = sides;
      e.rr = 0;
      return { ok: true };
    }
    case 'setRoute': {
      const e = getEntity(state, a.x, a.y);
      if (!e) return { ok: false, error: 'No machine here.' };
      const kind = data.machines[e.type].kind;
      if (kind !== 'splitter' && kind !== 'merger') return { ok: false, error: 'Only splitters and mergers have routing rules.' };
      if (!ROUTE_MODES[kind].includes(a.mode)) return { ok: false, error: 'Unknown routing rule.' };
      const filter = a.filter === undefined ? e.filter : a.filter;
      if (filter !== null && !(typeof filter === 'string' && filter in data.items)) return { ok: false, error: 'Unknown item.' };
      e.mode = a.mode;
      e.filter = filter;
      e.rr = 0;
      return { ok: true };
    }
    case 'research': {
      const r = data.research[a.node];
      if (!r) return { ok: false, error: 'Unknown research.' };
      if (!tierAllowed(state, researchTier(data, r.id))) return { ok: false, error: 'This research is above the maximum tier.' };
      if (state.researched.includes(r.id)) return { ok: false, error: 'Already researched.' };
      if (!r.requires.every((q) => state.researched.includes(q))) return { ok: false, error: 'Research the prerequisites first.' };
      if (r.milestone && !state.milestones.includes(r.milestone)) return { ok: false, error: 'Reach the milestone first.' };
      if (state.rp < r.cost) return { ok: false, error: 'Not enough research points.' };
      state.rp -= r.cost;
      state.researched.push(r.id);
      for (const k in state.entities) {
        const e = state.entities[k];
        const def = data.machines[e.type];
        if (def.recipes && !e.recipe) e.recipe = def.recipes.find((id) => isUnlocked(state, data.recipes[id].research)) ?? null;
      }
      return { ok: true };
    }
  }
}

// ---------- simulation ----------

function sell(state: GameState, data: GameData, u: Unit) {
  const item = data.items[u.item];
  const s = state.stats;
  if (u.defect) {
    // A defective unit is returned: the customer is refunded and a handling fee is charged.
    const cost = item.price * 1.5;
    state.cash -= cost;
    s.returnsCost += cost;
    s.defectsShipped += 1;
    breakFlow(state, flowSource(u));
    if (u.manufactured) {
      s.manufacturedReturns = (s.manufacturedReturns ?? 0) + 1;
      const returns = s.manufacturedReturnsByItem ??= {};
      returns[u.item] = (returns[u.item] ?? 0) + 1;
    }
    return;
  }
  const order = state.rules.advanced === true && state.market && fillOrder(state.market, u, state.tick, data);
  const price = order ? item.price * ORDER_FACTOR : marketQuote(state, data, u.item).nextPrice;
  state.cash += price;
  state.rp += price * data.researchPerRevenue;
  s.revenue += price;
  s.sold[u.item] = (s.sold[u.item] ?? 0) + 1;
  // Same classification as recentSales, which sets the next spot price.
  if (s.salesMix) s.salesMix[order ? 'contract' : price === item.price ? 'full' : 'discounted'] += 1;
  const lead = state.tick - u.birth;
  // A legacy save may lack the earlier lead times for this product. Keep
  // that mean unavailable rather than dividing a partial sum by all sales.
  const byItem = s.soldLeadTicks ??= {};
  if (s.sold[u.item] === 1 || byItem[u.item] != null) byItem[u.item] = (byItem[u.item] ?? 0) + lead;
  if (u.manufactured) {
    const sales = s.manufacturedSold ??= {};
    sales[u.item] = (sales[u.item] ?? 0) + 1;
    const leads = s.manufacturedLeadTicks ??= {};
    leads[u.item] = (leads[u.item] ?? 0) + lead;
  }
  s.recentSales.push({ tick: state.tick, item: u.item, ...(order ? { order: true as const } : { full: price === item.price }), leadTicks: lead, flowSource: flowSource(u) });
  s.recentLead.push(lead);
  if (s.recentLead.length > 100) s.recentLead.shift();
  if (s.goalLead?.item === u.item) {
    s.goalLead.ticks.push(lead);
    if (s.goalLead.ticks.length > 20) s.goalLead.ticks.shift();
  }
  s.exits += 1;
  s.leadSum += lead;
}

/**
 * Offer a unit to the entity at a cell. `travel` is the direction the unit moves in
 * (from the giver towards this cell). Returns true when accepted.
 */
function accept(state: GameState, data: GameData, x: number, y: number, u: Unit, travel: Dir): boolean {
  const t = getEntity(state, x, y);
  if (!t) return false;
  const def = data.machines[t.type];
  switch (def.kind) {
    case 'conveyor':
      if (t.belt) return false;
      // A belt never takes items head-on: a machine must not push its output back onto
      // the belt that feeds it, where the item would block the input for good.
      if (travel === (t.dir + 2) % 4) return false;
      t.belt = { ...u, progress: 0 };
      return true;
    case 'elevator':
      // The landing occupies a cell on the other floor for discharge only.
      if (x !== t.x || y !== t.y || t.belt) return false;
      if (travel === (t.dir + 2) % 4) return false;
      t.belt = { ...u, progress: 0 };
      return true;
    case 'seller':
      // New goods queue behind any older stock until the warehouse has drained.
      if (state.rules.advanced === true && state.market && data.items[u.item].kind !== 'raw') {
        const m = state.market;
        if (m.policy === 'stock' || m.stock.length) {
          if (m.stock.length >= STOCK_LIMIT) return false;
          m.stock.push(u);
          return true;
        }
      }
      sell(state, data, u);
      return true;
    case 'splitter':
      if (t.outBuf.length > 0) return false;
      t.outBuf.push({ ...u });
      return true;
    case 'merger': {
      // One waiting slot per input side; nothing enters through the output side.
      const rel = (travel - t.dir + 4) % 4; // 0 from the back, 1 from the left, 3 from the right
      if (rel === 2) return false;
      const buf = (t.inBuf[MERGER_SLOT[rel]] ??= []);
      if (buf.length > 0) return false;
      buf.push({ ...u });
      return true;
    }
    case 'lab': {
      // The lab studies made goods only: raw materials are worth nothing to it.
      if (data.items[u.item].kind === 'raw') return false;
      const buf = (t.inBuf.any ??= []);
      if (buf.length >= LAB_QUEUE) return false;
      buf.push({ ...u });
      return true;
    }
    case 'inspector': {
      const buf = (t.inBuf.any ??= []);
      if (buf.length >= (t.bufferCap ?? 2)) return false;
      buf.push({ ...u });
      return true;
    }
    case 'converter': {
      if (!t.recipe) return false;
      const recipe = data.recipes[t.recipe];
      if (!(u.item in recipe.inputs)) return false;
      if (u.defect) {
        // The machine finds the defective part as it loads it and scraps it (internal failure):
        // the material and the work already put into it are lost, but it does not spoil the batch.
        breakFlow(state, flowSource(u));
        state.stats.defectsScrapped += 1;
        state.stats.scrapped += 1;
        return true;
      }
      const buf = (t.inBuf[u.item] ??= []);
      if (buf.length >= inputCap(recipe, u.item, t)) return false;
      buf.push({ ...u });
      return true;
    }
    default:
      return false;
  }
}

/** Merger input slots by side, relative to the merger's direction (index 2, the front, is unused). */
const MERGER_SLOT = ['back', 'left', '', 'right'] as const;

/** Try the given sides in turn from the round-robin pointer; returns true once one accepts. */
function offerRoundRobin(state: GameState, data: GameData, e: Entity, dirs: Dir[], cellOf: (d: Dir) => { x: number; y: number }): boolean {
  const n = dirs.length;
  for (let i = 0; i < n; i++) {
    const k = (e.rr + i) % n;
    const d = dirs[k];
    const c = cellOf(d);
    if (getEntity(state, c.x, c.y) === e) continue;
    if (accept(state, data, c.x, c.y, e.outBuf[0], d)) {
      e.outBuf.shift();
      e.rr = (k + 1) % n;
      return true;
    }
  }
  return false;
}

export interface OutputPort {
  x: number;
  y: number;
  /** Direction the unit travels when it leaves through this port. */
  dir: Dir;
  /** The main port in the middle of the side; the others serve belts that lead straight away. */
  main: boolean;
}

/**
 * Where a machine can deliver. Each chosen side has a main port next to its middle cell,
 * which feeds whatever stands there. On a side longer than one cell, every other cell
 * along that side is an extra port, used only by a conveyor that leads straight away from
 * the machine, so a 2x2 machine can feed two parallel belts from one side.
 */
/** One possible output port: the cell next to the machine that it would deliver to. */
export interface PortSlot {
  /** Side relative to the machine (0 front, 1 right, 2 back, 3 left). */
  side: number;
  /** Position along that side, clockwise around the machine. */
  i: number;
  bit: number;
  x: number;
  y: number;
  /** Absolute direction items leave in. */
  dir: Dir;
}

/** Every cell around a machine that can be an output port, side by side, clockwise. */
export function portSlots(data: GameData, e: { type: string; x: number; y: number; dir: Dir }): PortSlot[] {
  const { w, h } = dimsOf(data, e.type, e.dir);
  const out: PortSlot[] = [];
  for (let side = 0; side < 4; side++) {
    const d = ((e.dir + side) % 4) as Dir;
    const len = d === 0 || d === 2 ? h : w;
    for (let i = 0; i < len && i < 4; i++) {
      const c = d === 0 ? { x: e.x + w, y: e.y + i } : d === 1 ? { x: e.x + w - 1 - i, y: e.y + h }
        : d === 2 ? { x: e.x - 1, y: e.y + h - 1 - i } : { x: e.x + i, y: e.y - 1 };
      out.push({ side, i, bit: 1 << (side * 4 + i), ...c, dir: d });
    }
  }
  return out;
}

/** The ports in use as a bit mask: the player's choice, or the middle of each output side when automatic. */
export function portMask(data: GameData, e: Entity): number {
  if (e.outPorts !== null && e.outPorts !== undefined) return e.outPorts;
  const { w, h } = dimsOf(data, e.type, e.dir);
  const dirs = outputDirs(e);
  let mask = 0;
  for (const p of portSlots(data, e)) {
    if (!dirs.includes(p.dir)) continue;
    const m = sideCell(e.x, e.y, w, h, p.dir);
    if (m.x === p.x && m.y === p.y) mask |= p.bit;
  }
  return mask;
}

export function outputPorts(state: GameState, data: GameData, e: Entity): OutputPort[] {
  if (e.outPorts !== null && e.outPorts !== undefined) {
    // The player chose the ports: use exactly those.
    return portSlots(data, e).filter((p) => e.outPorts! & p.bit).map((p) => ({ x: p.x, y: p.y, dir: p.dir, main: true }));
  }
  const { w, h } = dimsOf(data, e.type, e.dir);
  const ports: OutputPort[] = [];
  for (const d of outputDirs(e)) {
    const main = sideCell(e.x, e.y, w, h, d);
    ports.push({ ...main, dir: d, main: true });
    const len = d === 0 || d === 2 ? h : w;
    for (let i = 0; i < len; i++) {
      const c = d === 0 ? { x: e.x + w, y: e.y + i } : d === 2 ? { x: e.x - 1, y: e.y + i }
        : d === 1 ? { x: e.x + i, y: e.y + h } : { x: e.x + i, y: e.y - 1 };
      if (c.x === main.x && c.y === main.y) continue;
      const t = getEntity(state, c.x, c.y);
      if (t && t.type === 'conveyor' && t.dir === d) ports.push({ ...c, dir: d, main: false });
    }
  }
  return ports;
}

/** Machines deliver through each port in turn, skipping ports that cannot take the unit. */
function pushOutput(state: GameState, data: GameData, e: Entity) {
  if (e.outBuf.length === 0) return;
  const ports = outputPorts(state, data, e);
  const n = ports.length;
  for (let i = 0; i < n; i++) {
    const k = (e.rr + i) % n;
    const p = ports[k];
    if (getEntity(state, p.x, p.y) === e) continue;
    if (accept(state, data, p.x, p.y, e.outBuf[0], p.dir)) {
      e.outBuf.shift();
      e.rr = (k + 1) % n;
      return;
    }
  }
}

const cellToward = (e: Entity) => (d: Dir) => ({ x: e.x + DX[d], y: e.y + DY[d] });

/** Splitters send units to the front, right and left according to their routing rule. */
function pushSplitter(state: GameState, data: GameData, e: Entity) {
  if (e.outBuf.length === 0) return;
  const front = e.dir;
  const sides: Dir[] = [((e.dir + 1) % 4) as Dir, ((e.dir + 3) % 4) as Dir];
  const at = cellToward(e);
  if (e.mode === 'priority') {
    const f = at(front);
    if (accept(state, data, f.x, f.y, e.outBuf[0], front)) {
      e.outBuf.shift();
      return;
    }
    offerRoundRobin(state, data, e, sides, at);
  } else if (e.mode === 'filter' && e.filter) {
    if (e.outBuf[0].item === e.filter) {
      const f = at(front);
      if (accept(state, data, f.x, f.y, e.outBuf[0], front)) e.outBuf.shift();
    } else {
      offerRoundRobin(state, data, e, sides, at);
    }
  } else {
    offerRoundRobin(state, data, e, [front, sides[0], sides[1]], at);
  }
}

const MERGER_INPUTS = [0, 1, 3]; // back, left, right (relative sides)

function mergerInput(e: Entity): number | undefined {
  // Even: take turns from the pointer. Priority: back first, then the two sides in turn.
  const order = e.mode === 'priority'
    ? [0, e.rr % 2 === 0 ? 1 : 3, e.rr % 2 === 0 ? 3 : 1]
    : MERGER_INPUTS.map((_, i) => MERGER_INPUTS[(e.rr + i) % 3]);
  return order.find(rel => e.inBuf[MERGER_SLOT[rel]]?.length);
}

function pushMerger(state: GameState, data: GameData, e: Entity, rel: number) {
  const buf = e.inBuf[MERGER_SLOT[rel]];
  if (!accept(state, data, e.x + DX[e.dir], e.y + DY[e.dir], buf[0], e.dir)) return;
  buf.shift();
  if (e.mode === 'priority') {
    if (rel !== 0) e.rr = rel === 1 ? 1 : 0;
  } else {
    e.rr = (MERGER_INPUTS.indexOf(rel) + 1) % 3;
  }
}

function newCard(state: GameState) {
  state.nextCard = (state.nextCard ?? 0) + 1;
  return state.nextCard;
}

function stepConverter(state: GameState, data: GameData, e: Entity, speed: number): boolean {
  if (!e.recipe) {
    e.status = 'idle';
    return false;
  }
  const recipe = data.recipes[e.recipe];
  const outN = outputCount(recipe);
  const outCap = Math.max(OUT_CAP, outN);
  if (!e.working) {
    const ready = Object.entries(recipe.inputs).every(([item, n]) => (e.inBuf[item]?.length ?? 0) >= n);
    if (!ready) {
      e.status = 'starved';
      return false;
    }
    // Unloading can overlap the next cycle as soon as an output slot opens.
    if (e.outBuf.length >= outCap) {
      e.status = 'blocked';
      return false;
    }
    // Before a first transformation each release is a single, anonymous
    // card. Assign IDs when pieces first need to share or combine them.
    const cards = state.rules.advanced ? new Set<number>() : undefined;
    const single = outN === 1 && Object.values(recipe.inputs).reduce((sum, n) => sum + n, 0) === 1;
    e.pendingFlow = undefined;
    let birth = Infinity;
    let defect = false;
    for (const [item, n] of Object.entries(recipe.inputs)) {
      for (const u of e.inBuf[item].splice(0, n)) {
        if (cards) {
          if (u.conwipCards?.length) for (const id of u.conwipCards) cards.add(id);
          else cards.add(newCard(state));
        }
        if (single) e.pendingFlow = flowSource(u);
        else breakFlow(state, flowSource(u));
        birth = Math.min(birth, u.birth);
        defect ||= !!u.defect;
      }
    }
    e.working = true;
    e.progress = 0;
    // A running batch counts as one unit of inventory until it completes.
    if (state.stats.ledger) state.stats.ledger.joined += Object.values(recipe.inputs).reduce((sum, n) => sum + n, 0) - 1;
    if (cards) e.pendingCards = [...cards];
    e.pendingBirth = birth;
    e.pendingDefect = defect;
  }
  // Reserve room for the complete batch before its final paid tick. Waiting
  // leaves this work in process and incurs no extra processing time or cost.
  if (e.progress + speed >= recipe.ticks && e.outBuf.length + outN > outCap) {
    e.status = 'blocked';
    return false;
  }
  e.status = 'working';
  e.progress += speed;
  if (e.progress < recipe.ticks) return true;
  // An older save may already have one unlabelled batch in progress.
  if (state.rules.advanced && !e.pendingCards) e.pendingCards = [newCard(state)];
  if (e.completedUnits != null) e.completedUnits += outN;
  if (state.stats.ledger) state.stats.ledger.split += outN - 1;
  const rate = defectRateOf(state, e.type, e.level, e.sixSigma);
  for (const [item, n] of Object.entries(recipe.outputs)) {
    for (let i = 0; i < n; i++) {
      const defect = e.pendingDefect || (rate > 0 && nextRandom(state) < rate);
      state.stats.made += 1;
      if (defect) state.stats.defectsMade += 1;
      e.outBuf.push({ item, birth: e.pendingBirth, flowSource: e.pendingFlow, manufactured: true, ...(defect && { defect: true }),
        ...(e.pendingCards && { conwipCards: e.pendingCards }) });
    }
  }
  e.working = false;
  if (e.pendingCards) delete e.pendingCards;
  e.progress = 0;
  return true;
}

/** The deposit item an extractor mines and how many of its cells cover that deposit. */
export function extractorSource(state: GameState, data: GameData, e: Entity): { item: string | null; cells: number } {
  let item: string | null = null;
  let cells = 0;
  for (const c of entityCells(data, e)) {
    const d = state.deposits[idx(state, c.x, c.y)];
    if (!d) continue;
    if (item === null) item = d;
    if (d === item) cells++;
  }
  return { item, cells };
}

/** An extractor or purchasing dock waits between full-speed cycles. Waiting
 * for the release schedule, output space or funds is idle time. */
function stepRelease(state: GameState, data: GameData, e: Entity, def: MachineDef, speed: number, load?: SupplyLoad): boolean {
  e.flowSince ??= state.tick; // Older saves begin tracing when the source first runs.
  const buying = def.kind === 'purchaser';
  const advanced = state.rules.advanced === true;
  if (advanced && buying) receiveParts(e, state.tick, EXTRACTOR_OUT_CAP);
  // Receiving paid orders continues even when new releases are waiting.
  if (e.batch?.remaining === 0) {
    e.status = 'idle';
    return false;
  }
  const source = buying ? { item: e.recipe, cells: 1 } : extractorSource(state, data, e);
  const item = source.item;
  if (!item || !data.items[item]) {
    e.status = 'idle';
    return false;
  }
  if (e.outBuf.length >= EXTRACTOR_OUT_CAP) {
    e.status = 'blocked';
    return false;
  }
  if (advanced && (e.inbound?.length ?? 0) >= MAX_INBOUND) {
    e.status = 'blocked';
    return false;
  }
  // Policy waits do not consume material, accrue release credit or inflate utilisation.
  if (load && (load.reserved >= (state.conwip ?? Infinity) || (load.used.get(e.id) ?? 0) >= (e.kanbanCards ?? Infinity))) {
    e.status = 'idle';
    return false;
  }
  const price = buying ? supplierPrice(data, item, advanced && e.express) : data.items[item].buyPrice ?? 0;
  if (price > 0 && !canPayForMaterial(state, price)) {
    e.status = 'noCash';
    return false;
  }

  const need = def.extractTicks ?? 10;
  const work = speed * source.cells;
  const minute = 60 * data.tickRate;
  const limit = e.rateLimit;
  if (limit !== null && limit * releaseTicks(def, work) < minute) {
    // Accumulate integer credit only while the source can run. Start work
    // just in time for the next release. Keep fractional ticks across cycles.
    const remaining = Math.max(1, Math.ceil((need - e.progress) / work));
    e.releaseCredit = (e.releaseCredit ?? 0) + limit;
    if (e.releaseCredit + (remaining - 1) * limit < minute) {
      e.status = 'idle';
      return false;
    }
  }
  e.status = 'working';
  e.progress += work;
  if (e.progress < need) return true;
  if (e.completedUnits != null) e.completedUnits++;
  if (e.batch) e.batch.remaining--;
  if (limit !== null) e.releaseCredit = Math.max(0, (e.releaseCredit ?? 0) - minute);
  state.cash -= price;
  if (buying) state.stats.purchaseCost += price;
  else state.stats.materialCost += price;
  const ledger = state.stats.ledger;
  if (ledger) ledger[buying ? 'bought' : 'released'] += 1;
  // Count a new order immediately so another source in this tick cannot reuse its place.
  if (load) load.reserved++;
  if (advanced && buying) {
    const delay = e.express ? SUPPLIER_SECONDS.express : SUPPLIER_SECONDS.normal;
    orderPart(e, item, state.tick + delay * data.tickRate);
  } else {
    e.outBuf.push({ item, birth: state.tick, ...(advanced ? { kanbanSource: e.id } : { flowSource: e.id }) });
  }
  e.progress = 0;
  return true;
}

/** Units a research lab holds waiting to be studied. */
const LAB_QUEUE = 4;

/** Base research rate and running cost of a lab at its level, per minute. */
export function labRates(data: GameData, def: MachineDef, level: number): { rpPerMin: number; costPerMin: number } {
  return { rpPerMin: data.labRpPerMinPerLevel * level, costPerMin: def.runCostPerMin * level };
}

/**
 * A research lab makes research points in two ways:
 * - Base rate: while its running cost is paid it makes points every tick. Both scale with its
 *   level. With too little cash it pauses (status noCash) and charges nothing.
 * - Product bonus: it studies one made unit at a time, sent by conveyor, for half its sale
 *   price in points (a $4 billet gives 2). A defective unit teaches nothing.
 */
function stepLab(state: GameState, data: GameData, e: Entity, def: MachineDef, speed: number): boolean {
  const perTick = 60 * data.tickRate;
  const { rpPerMin, costPerMin } = labRates(data, def, e.level);
  const fee = costPerMin / perTick;
  const funded = state.cash >= fee;
  if (funded) {
    state.cash -= fee;
    state.stats.runningCost += fee;
    const base = rpPerMin / perTick;
    state.rp += base;
    state.stats.labPoints += base;
    state.stats.labBasePoints += base;
  }
  e.status = funded ? 'working' : 'noCash';
  const need = def.extractTicks ?? 10;
  if (!e.working) {
    const q = e.inBuf.any;
    if (!q || q.length === 0) return funded;
    const u = q.shift()!;
    if (state.rules.advanced) e.pendingCards = u.conwipCards;
    e.working = true;
    e.progress = 0;
    e.pendingDefect = !!u.defect;
    e.pendingFlow = flowSource(u);
    e.pendingBirth = u.birth;
    e.recipe = u.item; // remembers the item under study
  }
  e.progress = Math.min(need, e.progress + speed);
  e.status = 'working';
  if (e.progress < need) return true;
  const item = data.items[e.recipe ?? ''];
  if (item && !e.pendingDefect) {
    const pts = item.price * data.labPointsPerDollar;
    state.rp += pts;
    state.stats.labPoints += pts;
  }
  if (e.pendingCards) delete e.pendingCards;
  breakFlow(state, e.pendingFlow);
  state.stats.labUnits += 1;
  e.working = false;
  e.recipe = null;
  return true;
}

function stepInspector(state: GameState, data: GameData, e: Entity, def: MachineDef, speed: number): boolean {
  const need = def.extractTicks ?? 8;
  if (!e.working) {
    const q = e.inBuf.any;
    if (!q || q.length === 0) {
      e.status = 'starved';
      return false;
    }
    if (e.outBuf.length >= OUT_CAP) {
      e.status = 'blocked';
      return false;
    }
    const u = q.shift()!;
    if (state.rules.advanced) e.pendingCards = u.conwipCards;
    e.working = true;
    e.progress = 0;
    e.pendingBirth = u.birth;
    e.pendingFlow = flowSource(u);
    e.pendingManufactured = u.manufactured;
    if (state.rules.advanced === true) e.pendingSource = u.kanbanSource;
    e.pendingDefect = !!u.defect;
    e.recipe = u.item; // remembers the item under inspection
  }
  if (e.progress < need) {
    e.progress = Math.min(need, e.progress + speed);
    e.status = 'working';
    if (e.progress < need) return true;
  }
  if (e.outBuf.length >= OUT_CAP) {
    e.status = 'blocked';
    return false;
  }
  if (e.completedUnits != null) e.completedUnits++;
  if (e.pendingDefect) {
    breakFlow(state, e.pendingFlow);
    state.stats.defectsCaught += 1;
    state.stats.scrapped += 1;
  } else {
    e.outBuf.push({ item: e.recipe!, birth: e.pendingBirth, flowSource: e.pendingFlow, manufactured: e.pendingManufactured,
      ...(e.pendingCards && { conwipCards: e.pendingCards }),
      ...(e.pendingSource !== undefined && { kanbanSource: e.pendingSource }) });
  }
  e.working = false;
  if (e.pendingCards) delete e.pendingCards;
  e.progress = 0;
  e.status = 'working';
  return true;
}

/** Machines the player can switch off: everything that works or carries, but not belts, splitters, mergers or sales docks. */
export function hasPowerSwitch(data: GameData, type: string): boolean {
  const kind = data.machines[type]?.kind;
  return kind === 'converter' || kind === 'extractor' || kind === 'inspector' || kind === 'purchaser' || kind === 'lab' || kind === 'elevator';
}

/** Move only loads present at tick start. Unload downstream cells first so a
 * full line can advance together in any direction, even around corners. */
function stepTransport(state: GameState, data: GameData, entities: Entity[]): number {
  const ready = new Set<Entity>();
  const beltSpeed = researchMultiplier(state, data, 'beltSpeed');
  let cost = 0;
  for (const e of entities) {
    if (e.off || (!e.belt && !data.idleCostShare)) continue;
    const def = data.machines[e.type];
    const lift = def.kind === 'elevator';
    if (lift) {
      const moving = e.belt && e.belt.progress < data.liftTicks;
      cost += def.runCostPerMin * (moving ? 1 : data.idleCostShare) / (60 * data.tickRate);
    }
    if (!e.belt) continue;
    const duration = lift ? data.liftTicks : data.beltTicks;
    if (e.belt.progress < duration) {
      e.belt.progress = Math.min(duration, e.belt.progress + (lift ? 1 : beltSpeed));
    }
    if (e.belt.progress >= duration) ready.add(e);
  }

  const chain: Entity[] = [];
  for (const first of ready) {
    let next: Entity | undefined = first;
    // Removing cells as we visit them also terminates closed loops.
    while (next && ready.delete(next)) {
      chain.push(next);
      const f = entityFront(data, next);
      next = getEntity(state, f.x, f.y);
    }
    while (chain.length) {
      const e = chain.pop()!;
      const f = entityFront(data, e);
      const { progress: _p, ...unit } = e.belt!;
      if (accept(state, data, f.x, f.y, unit, e.dir)) e.belt = null;
    }
  }
  return cost;
}

const UTIL_SECONDS = 30;
function measuredTicks(e: Entity): number {
  return Object.values(e.times ?? {}).reduce((sum, ticks) => sum + ticks, 0);
}

/** Advance the simulation by one tick. */
export function step(state: GameState, data: GameData): void {
  const alpha = 1 / (data.tickRate * UTIL_SECONDS);
  const entities = Object.values(state.entities);
  let runCostPerTick = 0;
  const advanced = state.rules.advanced === true;
  let assigned = 0, kW = 0;
  const outputs: Entity[] = [];
  const routers: Entity[] = [];
  const load = state.rules.advanced === true && (state.conwip || entities.some(e => e.kanbanCards))
    ? supplyLoad(entities) : undefined;

  for (const e of entities) {
    const def = data.machines[e.type];
    switch (def.kind) {
      case 'conveyor':
      case 'elevator':
      case 'seller':
        continue;
      case 'splitter':
      case 'merger':
        routers.push(e);
        continue;
    }
    // Anchor windows to the original schedule even during power-off,
    // blocking or a temporary sale. No missed quota carries forward.
    if (e.batch && state.tick >= e.batch.nextTick) {
      const period = e.batch.intervalSec * data.tickRate;
      e.batch.nextTick += (1 + Math.floor((state.tick - e.batch.nextTick) / period)) * period;
      e.batch.remaining = e.batch.size;
    }
    let busy = false;
    if (state.rules.advanced === true && plannedStop(e, data.tickRate)) {
      e.status = 'idle';
    } else if (e.off) {
      if (e.brokenTicks > 0) e.brokenTicks -= 1; // repairs go on while it is off
      e.status = 'off';
    } else if (e.brokenTicks > 0) {
      e.brokenTicks -= 1;
      e.status = 'broken';
    } else if (advanced && def.kind === 'converter' && !e.staffed) {
      e.status = 'idle'; // retain the batch in progress until an operator returns
    } else {
      const speed = machineSpeed(state, data, e);
      if (def.kind === 'extractor' || def.kind === 'purchaser') busy = stepRelease(state, data, e, def, speed, load);
      else if (def.kind === 'inspector') busy = stepInspector(state, data, e, def, speed);
      else if (def.kind === 'lab') busy = stepLab(state, data, e, def, speed);
      else busy = stepConverter(state, data, e, speed);
      const bd = busy && breakdownFor(state, def);
      if (bd) {
        const protectedTicks = state.rules.advanced === true ? (e.protectedTicks ?? 0) : 0;
        if (protectedTicks > 0) e.protectedTicks = protectedTicks - 1;
        const risk = (protectedTicks > 0 ? SERVICED_RISK : 1) / (bd.mtbfSec * data.tickRate);
        if (nextRandom(state) < risk) e.brokenTicks = Math.round(bd.repairSec * data.tickRate);
      }
    }
    if (advanced) {
      if (e.staffed) assigned++;
      kW += powerKW(def.kind, busy, e.off);
    }
    const times = e.times ??= {};
    times[e.status] = (times[e.status] ?? 0) + 1;
    // Normalise only over real samples. A newly installed machine has no prior idle time.
    e.utilWeight = (e.utilWeight ?? 0) * (1 - alpha) + 1;
    e.util += ((busy ? 1 : 0) - e.util) / e.utilWeight;
    // A lab pays its own fee. Power-off stops equipment charges, but assigned staff still earn wages.
    const fullPerTick = def.kind === 'lab' || e.off ? 0 : def.runCostPerMin / (60 * data.tickRate);
    const direct = fullPerTick * (busy ? 1 : data.idleCostShare);
    runCostPerTick += direct;
    if (def.kind === 'inspector' && state.stats.qualityCosts) state.stats.qualityCosts.inspectorRunning += direct;
    if (e.outBuf.length) outputs.push(e);
  }

  const market = state.rules.advanced === true ? state.market ??= newMarket() : undefined;
  if (market && market.policy !== 'stock' && market.stock.length) sell(state, data, market.stock.shift()!);

  // Work first, then deliver. A unit arriving at the end of this tick can
  // start processing next tick, regardless of the order of cells in the grid.
  if (advanced) runCostPerTick += resourceCost(state, data, assigned, kW);
  runCostPerTick += stepTransport(state, data, entities);
  for (const e of outputs) pushOutput(state, data, e);
  // Choose inputs before routing so a chain cannot forward the same unit twice.
  const inputs = routers.map(e => data.machines[e.type].kind === 'merger'
    ? mergerInput(e) : e.outBuf.length ? 'split' : undefined);
  for (let i = 0; i < routers.length; i++) {
    const input = inputs[i];
    if (input === 'split') pushSplitter(state, data, routers[i]);
    else if (input !== undefined) pushMerger(state, data, routers[i], input);
  }

  const s = state.stats;
  if (market) closeOrder(market, state.tick, data);
  const wip = heldByStage(state, data, entities, s.wipStages);
  const holding = (wip * data.holdingCostPerItemSec) / data.tickRate;
  state.cash -= runCostPerTick + holding;
  s.runningCost += runCostPerTick;
  s.holdingCost += holding;
  s.wipIntegral += wip;
  const window = s.wipWindow ??= { values: [], next: 0 };
  window.values[window.next] = wip;
  window.next = (window.next + 1) % (60 * data.tickRate);
  const minuteAgo = state.tick - 60 * data.tickRate;
  if (s.flowBreaks && state.tick % (60 * data.tickRate) === 0) {
    for (const id in s.flowBreaks) if (s.flowBreaks[id] <= minuteAgo) delete s.flowBreaks[id];
  }
  while (s.recentSales.length && s.recentSales[0].tick <= minuteAgo) s.recentSales.shift();
  if (state.tick % data.tickRate === 0) checkMilestones(state, data);
  state.tick += 1;
  // After production has begun, retain idle intervals too. Omitting a shutdown
  // would collapse elapsed time on the chart and hide zero-output periods.
  if (state.tick % (10 * data.tickRate) === 0 && (entities.length || s.history?.length || s.buildCost)) {
    const history = s.history ??= [];
    history.push(sampleFlow(state, data));
    if (history.length > 120) history.shift();
  }
}

export function stepMany(state: GameState, data: GameData, ticks: number): void {
  for (let i = 0; i < ticks; i++) step(state, data);
}

// ---------- reporting ----------

export type FlowSample = { tick: number; rate: number; wip: number; lead: number | null; profit: number; spent: number };

export function sampleFlow(state: GameState, data: GameData): FlowSample {
  const k = kpis(state, data);
  return { tick: state.tick, rate: k.throughputPerMin, wip: k.wipAvg,
    lead: k.throughputPerMin ? k.avgLeadSec : null, profit: k.operatingProfit, spent: state.stats.buildCost };
}

export interface Kpis {
  cash: number;
  rp: number;
  revenue: number;
  profit: number;
  /** Profit before equipment purchases: revenue less running, holding, returns and material costs. */
  operatingProfit: number;
  throughputPerMin: number;
  wip: number;
  wipAvg: number;
  avgLeadSec: number;
  /** Most utilised station above 85% after 30 seconds of observations. Check its queues to diagnose a constraint. */
  bottleneckId: number | null;
  minutes: number;
}

/** Good units sold per minute over the last `windowSec` seconds, optionally for one item. */
export function salesRate(state: GameState, data: GameData, windowSec: number, item?: string): number {
  const from = state.tick - windowSec * data.tickRate;
  let n = 0;
  for (const r of state.stats.recentSales) if (r.tick >= from && (!item || r.item === item)) n++;
  const span = Math.min(windowSec, Math.max(state.tick, 1) / data.tickRate);
  return (n * 60) / span;
}

/** Average lead time in seconds of the last `n` sold units. */
export function recentLeadSec(state: GameState, data: GameData, n = 20): number {
  const l = state.stats.recentLead.slice(-n);
  return l.length ? l.reduce((a, b) => a + b, 0) / l.length / data.tickRate : 0;
}

export function kpis(state: GameState, data: GameData): Kpis {
  const s = state.stats;
  const wip = countWip(state);
  const samples = s.wipWindow?.values;
  // Older saves kept only the last 100 lead times. Match those from the end
  // of the sales log, without mixing in sales that have already expired.
  let totalLead = 0, measured = 0;
  for (let i = 0; i < s.recentSales.length; i++) {
    const lead = s.recentSales[i].leadTicks ?? s.recentLead[s.recentLead.length - s.recentSales.length + i];
    if (lead !== undefined) {
      totalLead += lead;
      measured++;
    }
  }
  const minutes = state.tick / (60 * data.tickRate);
  let bottleneckId: number | null = null;
  let best = 0.85;
  for (const k in state.entities) {
    const e = state.entities[k];
    const kind = data.machines[e.type].kind;
    if (!e.off && (kind === 'converter' || kind === 'extractor' || kind === 'purchaser' || kind === 'inspector')
        && e.util > best && measuredTicks(e) >= data.tickRate * UTIL_SECONDS) {
      best = e.util;
      bottleneckId = e.id;
    }
  }
  return {
    cash: state.cash,
    rp: state.rp,
    revenue: s.revenue,
    profit: s.revenue - s.buildCost - s.runningCost - s.holdingCost - s.returnsCost - s.materialCost - s.purchaseCost,
    operatingProfit: s.revenue - s.runningCost - s.holdingCost - s.returnsCost - s.materialCost - s.purchaseCost,
    throughputPerMin: salesRate(state, data, 60),
    wip,
    wipAvg: samples?.length ? samples.reduce((total, n) => total + n, 0) / samples.length : wip,
    avgLeadSec: measured ? totalLead / measured / data.tickRate : 0,
    bottleneckId,
    minutes,
  };
}

/** FNV-1a hash of the serialised state, used to detect client/server divergence. */
export function checksum(state: GameState): string {
  // Read-only replay metadata is independent of simulation state.
  const { replay, roundTrace, ...simulation } = state as GameState & { roundTrace?: unknown };
  const str = JSON.stringify(simulation);
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function serialize(state: GameState): string {
  return JSON.stringify(state);
}

export function deserialize(json: string): GameState {
  return restoreGame(JSON.parse(json));
}

/** Restore defaults on a freshly decoded save or factory snapshot. */
export function restoreGame(s: GameState): GameState {
  if (s.version !== 1) throw new Error('Unsupported save version.');
  s.rules ??= {};
  s.floors ??= [{ id: 1, y0: 0, width: s.width, height: s.height }];
  s.milestones ??= [];
  s.lastSold ??= null;
  validateReplay(s);
  s.locked ??= new Array(s.width * s.height).fill(false);
  s.zones ??= [];
  s.terrain ??= s.blocked.map((b) => (b ? 'wall' : null));
  const quality = s.stats.qualityCosts;
  // A partial ledger cannot support a whole-round spending comparison.
  if (quality != null && ![quality.sixSigma, quality.researchPoints, quality.inspectorCapital, quality.inspectorRunning]
      .every(n => Number.isFinite(n) && n >= 0)) delete s.stats.qualityCosts;
  s.stats.returnsCost ??= 0;
  s.stats.materialCost ??= 0;
  s.stats.purchaseCost ??= 0;
  s.stats.labPoints ??= 0;
  s.stats.labUnits ??= 0;
  s.stats.labBasePoints ??= 0;
  s.stats.defectsShipped ??= 0;
  s.stats.defectsCaught ??= 0;
  s.stats.defectsScrapped ??= 0;
  s.stats.made ??= 0;
  s.stats.defectsMade ??= 0;
  for (const k in s.entities) {
    const e = s.entities[k];
    // Previous saves started the exponential average at zero. Recover the
    // weight of the actual observations when the recorded times are available.
    if (e.utilWeight === undefined && e.times) {
      const alpha = 1 / (DEFAULT_DATA.tickRate * UTIL_SECONDS);
      const mass = 1 - (1 - alpha) ** measuredTicks(e);
      e.utilWeight = mass / alpha;
      e.util = mass > 0 ? Math.min(1, e.util / mass) : 0;
    }
    e.bufferCap ??= null;
    e.rateLimit ??= null;
    e.brokenTicks ??= 0;
    e.off ??= false;
    e.rr ??= 0;
    e.outSides ??= SIDE_FRONT;
    e.outPorts ??= null;
    e.mode ??= 'even';
    e.filter ??= null;
    e.pendingDefect ??= false;
    // Phase 1 saves stored input buffers as birth ticks only.
    for (const item in e.inBuf) e.inBuf[item] = (e.inBuf[item] as unknown[]).map((b) => (typeof b === 'number' ? { item, birth: b } : (b as Unit)));
  }
  return s;
}
