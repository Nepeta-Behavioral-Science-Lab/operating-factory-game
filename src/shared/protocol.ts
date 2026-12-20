// Messages between the browser and the competition server (Cloudflare Durable Object).
// Shared by both sides so that a change shows up as a type error in each.

import { DEFAULT_DATA } from '../engine/data';
import type { Action, Stats } from '../engine/engine';
import type { ExpansionLayout } from '../engine/expansion';

export type RoomStatus = 'lobby' | 'running' | 'ended' | 'cancelled';

export function cancellationError(code: string, started: boolean, confirmation: unknown): string | null {
  if (started) return confirmation === code ? null : 'Enter the competition code to confirm cancellation.';
  return confirmation === true ? null : 'Confirm cancellation of this competition.';
}

export const SCORING_MODES = ['worth', 'profit', 'throughput', 'quality', 'efficiency', 'weighted', 'operating', 'roi', 'wip', 'lead', 'investment', 'balanced'] as const;
export type Scoring = typeof SCORING_MODES[number];
export const MIN_GOOD_SALES = 10;

/** The same locally manufactured product and qualifying thresholds for every factory. */
export interface Challenge {
  item: string;
  quantity: number;
  minQuality: number;
}

export const requiresChallenge = (mode: string) => ['wip', 'lead', 'investment', 'balanced', 'weighted'].includes(mode);
export const allowsChallenge = (mode: string) =>
  requiresChallenge(mode) || ['throughput', 'quality', 'efficiency', 'operating', 'roi'].includes(mode);

export function challengeError(value: unknown, mode = 'worth', maxTier = Infinity): string | null {
  if (value === undefined) return requiresChallenge(mode) ? 'Choose a common product for this score.' : null;
  if (!allowsChallenge(mode) || !value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !['item', 'quantity', 'minQuality'].includes(k))) return 'Invalid product challenge.';
  if (!('item' in value) || typeof value.item !== 'string' || !deliveryItems(maxTier, true).includes(value.item)) {
    return 'Choose a manufactured product within the allowed tiers.';
  }
  if (!('quantity' in value) || typeof value.quantity !== 'number' || !Number.isSafeInteger(value.quantity) ||
      value.quantity < 1) return 'Delivery quantity must be a positive whole number.';
  if (mode === 'roi' && value.quantity < MIN_GOOD_SALES) return 'ROI requires at least 10 good deliveries.';
  if (!('minQuality' in value) || typeof value.minQuality !== 'number' || !Number.isInteger(value.minQuality)
      || value.minQuality < 0 || value.minQuality > 100) return 'Minimum quality must be a whole percentage from 0 to 100.';
  return null;
}

/** Omitted in open-factory competitions, including rooms created by older hosts. */
export interface DeliveryMission {
  item: string;
  quantity: number;
  manufacturedOnly?: boolean;
}

export function missionDelivered(stats: Stats, mission: DeliveryMission): number {
  return (mission.manufacturedOnly ? stats.manufacturedSold : stats.sold)?.[mission.item] ?? 0;
}

export function deliveryItems(maxTier = Infinity, manufacturedOnly = false): string[] {
  return Object.values(DEFAULT_DATA.items).filter((item) => (item.tier ?? 1) <= maxTier && (!manufacturedOnly || item.kind !== 'raw')).map((item) => item.id);
}

export function deliveryMissionError(value: unknown): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || !('item' in value) || typeof value.item !== 'string' || !deliveryItems().includes(value.item)) {
    return 'Choose a valid mission item.';
  }
  if ('manufacturedOnly' in value) {
    if (typeof value.manufacturedOnly !== 'boolean') return 'Invalid manufacturing requirement.';
    if (value.manufacturedOnly && DEFAULT_DATA.items[value.item].kind === 'raw') return 'Choose a manufactured mission item.';
  }
  if (!('quantity' in value) || typeof value.quantity !== 'number' || !Number.isSafeInteger(value.quantity) || value.quantity < 1) {
    return 'Delivery quantity must be a positive whole number.';
  }
  return null;
}

export type Assistance = 'guided' | 'standard' | 'exam';

export function assistanceFor(room: Pick<RoomInfo, 'status' | 'assistance'> | null): Assistance {
  return room?.status === 'ended' ? 'guided' : room?.assistance ?? 'standard';
}

/** Sparse overrides. Omitted settings use the normal map, tier and catalog defaults. */
export interface Scenario {
  advanced?: boolean;
  startCash?: number;
  capitalBudget?: number;
  seed?: number;
  demand?: Record<string, number>;
  machineCosts?: Record<string, number>;
  /** All processing machines. Advanced mode supplies defaults if both are omitted. */
  mtbfSec?: number;
  repairSec?: number;
}

export const SCENARIO_LIMITS = { capitalBudget: 1_000_000_000, startCash: 1_000_000_000, seed: 0xffffffff, demand: 100_000, machineCosts: 1_000_000, seconds: 86_400 };

export function scenarioError(value: unknown): string | null {
  if (value === undefined) return null;
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const integer = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
  const limits = SCENARIO_LIMITS;
  if (!record(value) || Object.keys(value).some(k => !['advanced','startCash','capitalBudget','seed','demand','machineCosts','mtbfSec','repairSec'].includes(k))) {
    return 'Invalid scenario settings.';
  }
  if (value.advanced !== undefined && typeof value.advanced !== 'boolean') return 'Invalid advanced mode.';
  if (value.startCash !== undefined && !integer(value.startCash, 1, limits.startCash)) return 'Invalid starting budget.';
  if (value.capitalBudget !== undefined && !integer(value.capitalBudget, 1, limits.capitalBudget)) return 'Invalid capital budget.';
  if (value.seed !== undefined && !integer(value.seed, 0, limits.seed)) return 'Invalid scenario seed.';
  if (value.mtbfSec !== undefined || value.repairSec !== undefined) {
    if (!integer(value.mtbfSec, 1, limits.seconds) || !integer(value.repairSec, 1, limits.seconds)) {
      return 'Enter both MTBF and repair time in whole seconds.';
    }
  }
  for (const key of ['demand', 'machineCosts'] as const) {
    const overrides = value[key];
    const catalog = key === 'demand' ? DEFAULT_DATA.items : DEFAULT_DATA.machines;
    if (overrides !== undefined && (!record(overrides) || Object.entries(overrides).some(([id, v]) =>
      !Object.hasOwn(catalog, id) || !integer(v, key === 'demand' ? 0 : 1, limits[key])))) {
      return key === 'demand' ? 'Invalid market demand.' : 'Invalid machine price.';
    }
  }
  return null;
}

export interface RoomInfo {
  scoring?: Scoring;
  challenge?: Challenge;
  scenario?: Scenario;
  assistance?: Assistance;
  campaignCode?: string;
  campaignBoardPush?: boolean;
  capacity?: number;
  cancellationPending?: boolean;
  mission?: DeliveryMission;
  code: string;
  title: string;
  status: RoomStatus;
  mapId: string;
  durationSec: number;
  /** Optional planning time before production. Older rooms start immediately. */
  preparationSec?: number;
  /** Server production start in ms, shifted forward by completed pauses. Future during preparation. */
  startedAt: number;
  pausedAt?: number;
  endedAt: number;
  playerCount: number;
  /** Players per team; 1 means a solo competition (every player has a factory of their own). */
  teamSize: number;
  /** Number of teams in a team competition (0 in a solo competition). */
  teamCount: number;
  /** Whether players may choose their own team in the lobby. */
  lobbyPick: boolean;
  /** Whether players start small and buy extra floor areas (expansion). */
  expansion: boolean;
  /** Tier every factory starts at (1 to 3). */
  startTier: number;
  /** Highest unlockable tier. Older rooms allow all available tiers. */
  maxTier?: number;
  /** How the floors are divided for expansion (only while expansion is on). */
  expansionLayout?: ExpansionLayout;
  /** Share of defective output of every processing machine (0 means quality defects are off). */
  defectRate: number;
  /** How far below zero cash may go to buy materials (0 means no credit). */
  creditLimit: number;
  /** Player names; sent to the host only. */
  players?: { id: string; name: string; online: boolean; team: string | null }[];
  /** Teams of a team competition. A team's join code is sent to the host and to that team's members only. */
  teams?: TeamInfo[];
  /**
   * Host, in the lobby: teams that would be short at the start (after players without a
   * team are placed) and are not marked complete. While any are listed, Start is a force start.
   */
  notReady?: { id: string; no: number; members: number }[];
  /** The receiving player's team id, or null while unassigned. Sent to players only. */
  yourTeam?: string | null;
}

export interface TeamInfo {
  id: string;
  /** Team number, from 1; the client shows it as "Team n". */
  no: number;
  code?: string;
  /** The members said the team is complete: it takes no more players. */
  complete: boolean;
  members: { id: string; name: string }[];
}

export interface BoardRow {
  /** Instructor and student review only after production has ended.
   * Samples hold cumulative totals, including any final partial interval. */
  debrief?: {
    samples: [tick: number, inventoryTicks: number, deliveries: number][];
    settings: [type: string, x: number, y: number, level: number, rate: number | null,
      size: number | null, intervalSec: number | null, buffer: number | null, off: boolean][];
    events: import('../engine/replay').Decision[];
    partial?: boolean;
  };
  /** Most recent layout that shipped qualifying goods, for the final debrief. */
  productiveLayout?: BoardRow['winnerLayout'] & { fromStock?: true };
  /** Accepted share of the challenge product, as a percentage. */
  qualityPct?: number;
  /** Final, read-only floor plan for the leading factory in a room. */
  winnerLayout?: {
    floors: import('../engine/engine').FloorState[];
    stations: Pick<import('../engine/engine').Entity, 'type'|'x'|'y'|'dir'|'level'|'recipe'>[];
  };
  costs?: Pick<import('../engine/engine').Stats, 'materialCost'|'purchaseCost'|'runningCost'|'holdingCost'|'returnsCost'|'buildCost'|'made'|'defectsMade'|'scrapped'|'exits'> & {
    wages?: number; electricity?: number; kWh?: number; kgCO2?: number;
    stock?: number; ordersCompleted?: number; ordersMissed?: number;
    /** Exact round totals used to check rankings and export the instructor report. */
    capitalSpent?: number; operatingProfit?: number; manufacturedLeadTicks?: number;
    elapsedTicks?: number; inventoryTicks?: number; manufacturedReturns?: number;
  };
  /** Good locally made sales, restricted to the selected product in challenges. */
  manufacturedSold?: number;
  /** Selected non-default score. Round ratios for display only. Null means unqualified and rank zero. */
  score?: number | null;
  /** Authoritative deliveries and first completion time in ticks since room start. */
  mission?: { delivered: number; finishTick: number | null };
  /** Factory id: the team id in a team competition, the player id in a solo one. */
  id: string;
  /** Player name (solo) or "Team n" (teams). */
  name: string;
  /** Team number in a team competition. */
  teamNo?: number;
  /** Member names in a team competition. */
  members?: string[];
  rank: number;
  /** Rounded sum of cash, the scored share of equipment cost and purchased land. */
  netWorth: number;
  /** Older room servers send only the total. */
  worth?: { cash: number; equipment: number; land: number };
  revenue: number;
  profit: number;
  throughputPerMin: number;
  wip: number;
  leadSec: number;
  machines: number;
  /** Defective units returned by customers, and defective units removed by inspection stations. */
  defectsReturned: number;
  defectsCaught: number;
  /** Host dashboard and final debrief only. Aggregate counts exclude conveyors. */
  condition?: { working: number; blocked: number; starved: number; broken: number; noCash: number };
  goodSold?: number;
}

/** Coordinator update for one room. Only top and the authenticated factory's row reach a student. */
export interface CampaignStandings {
  code: string;
  asOf: number;
  final: boolean;
  top: BoardRow[];
  total: number;
  own: BoardRow[];
}

export type ServerMsg =
  | { t: 'room'; room: RoomInfo; serverTime: number }
  | { t: 'snapshot'; state: string; serverTime: number }
  | { t: 'ack'; seq: number; ok: boolean; error?: string; tick: number }
  | { t: 'board'; campaignCode?: string; rows: BoardRow[]; total: number; you?: BoardRow; final?: boolean; serverTime: number }
  | { t: 'error'; message: string };

export type ClientMsg =
  | { t: 'act'; seq: number; tick: number; action: Action; preparing?: boolean }
  | { t: 'sync' }
  /** Host: start. Without force the server refuses while a team is neither full nor complete. */
  | { t: 'start'; force?: boolean }
  /** Player: mark their own team complete or open again. Host: the same for any team. */
  | { t: 'teamComplete'; complete: boolean; team?: string }
  | { t: 'pause' | 'resume' }
  | { t: 'end' }
  /** Player, in the lobby: join a team (null leaves it). Only when the host allows it. */
  | { t: 'pickTeam'; team: string | null }
  /** Host, in the lobby: move a player to a team (null makes them unassigned). */
  | { t: 'move'; player: string; team: string | null }
  /** Host, in the lobby: put every unassigned player in the smallest team, in random order. */
  | { t: 'balance' }
  | { t: 'ping' };

export interface CreateRoomRequest {
  scoring?: Scoring;
  challenge?: Challenge;
  scenario?: Scenario;
  assistance?: Assistance;
  capacity?: number;
  mission?: DeliveryMission;
  title: string;
  durationMin: number;
  preparationSec?: number;
  /** Players per team, 1 to MAX_TEAM_SIZE; 1 is a solo competition. Default 1. */
  teamSize?: number;
  /** Number of teams when teamSize > 1, 2 to MAX_TEAMS. */
  teamCount?: number;
  /** Let players choose their team in the lobby. Default true. */
  lobbyPick?: boolean;
  /** Players start with part of the floor and buy the rest. Default true. */
  expansion?: boolean;
  /** Tier every factory starts at, 1 to 3. Default 1. */
  startTier?: number;
  /** Highest unlockable tier. Defaults to the map's highest tier. */
  maxTier?: number;
  /** Number and size of the areas for sale on each floor. Default: the 'standard' preset. */
  expansionLayout?: ExpansionLayout;
  /** Defect rate of every processing machine, one of DEFECT_RATE_CHOICES. Default DEFAULT_DEFECT_RATE. */
  defectRate?: number;
  /** Credit for materials below zero cash, one of CREDIT_LIMIT_CHOICES. Default DEFAULT_CREDIT_LIMIT. */
  creditLimit?: number;
}

export interface CreateRoomResponse {
  code: string;
  hostKey: string;
}

export interface JoinResponse {
  roomCode?: string;
  teamNo?: number;
  playerId: string;
  token: string;
}

/** Room codes avoid letters and digits that are easy to confuse (0/O, 1/I/L). */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 6;
export const CAMP_CODE_LENGTH = CODE_LENGTH + 1;
export const MAX_CAMPAIGN_PLAYERS = 500;
export const MAX_CAMPAIGN_TEAMS = 250;

export function normaliseCompetitionCode(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CAMP_CODE_LENGTH);
}

export function isCampaignCode(s: string): boolean {
  return s.length === CAMP_CODE_LENGTH && s[0] === 'C' && [...s.slice(1)].every(c => CODE_ALPHABET.includes(c));
}

export const MAX_PLAYERS = 400;
export const MAX_TEAM_SIZE = 6;
export const MAX_TEAMS = 100;
/** Team join codes are 4 characters from CODE_ALPHABET. */
export const TEAM_CODE_LENGTH = 4;
export const MIN_DURATION_MIN = 3;
export const MAX_DURATION_MIN = 180;
export const MAX_PREPARATION_MIN = 30;
/** Milliseconds per simulation tick (the engine runs at 10 ticks per second). */
export const TICK_MS = 100;

export function normaliseCode(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LENGTH);
}

export function normaliseTeamCode(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, TEAM_CODE_LENGTH);
}

/** Checks the team settings of a new room; returns an error message or null. */
export function teamSettingsError(teamSize: number, teamCount: number): string | null {
  if (!Number.isInteger(teamSize) || teamSize < 1 || teamSize > MAX_TEAM_SIZE) return `Team size must be 1 to ${MAX_TEAM_SIZE}.`;
  if (teamSize === 1) return null;
  if (!Number.isInteger(teamCount) || teamCount < 2 || teamCount > MAX_TEAMS) return `Number of teams must be 2 to ${MAX_TEAMS}.`;
  if (teamSize * teamCount > MAX_PLAYERS) return `A room holds at most ${MAX_PLAYERS} players.`;
  return null;
}

export function validName(s: string): string | null {
  const n = s.trim().replace(/\s+/g, ' ');
  return n.length >= 1 && n.length <= 24 ? n : null;
}
