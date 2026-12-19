import type { GameData } from './data';
import type { Unit } from './engine';

export const STOCK_LIMIT = 24;
export const ORDER_FACTOR = 1.25;
export type Fulfillment = 'spot' | 'orders' | 'stock';

export interface MarketState {
  policy: Fulfillment;
  stock: Unit[];
  /** Good shipments toward the current order. */
  delivered: number;
  completed: number;
  missed: number;
}

export function newMarket(): MarketState {
  return { policy: 'spot', stock: [], delivered: 0, completed: 0, missed: 0 };
}

export function validPolicy(value: unknown): value is Fulfillment {
  return value === 'spot' || value === 'stock' || value === 'orders';
}

// Demand and orders use the common simulation clock. Production volume, defects,
// late enrollment and the factory random number stream cannot change the schedule.
export function marketPeriod(tick: number, data: GameData) {
  const length = 60 * data.tickRate;
  const period = Math.floor(tick / length);
  const phase = period % 3;
  return {
    item: period % 2 === 0 ? 'steel_sheet' : 'steel_billet',
    quantity: [4, 10, 6][phase],
    demandFactor: [1, 0.5, 1.5][phase],
    dueTick: (period + 1) * length,
  };
}

export function spotDemand(base: number, tick: number, data: GameData) {
  return Math.round(base * marketPeriod(tick, data).demandFactor);
}

/** A return never fills an order. Spot sales and special orders have separate quotas. */
export function fillOrder(m: MarketState, unit: Unit, tick: number, data: GameData): boolean {
  if (m.policy !== 'orders' || unit.defect) return false;
  const order = marketPeriod(tick, data);
  if (order.item !== unit.item || m.delivered >= order.quantity) return false;
  if (++m.delivered === order.quantity) m.completed++;
  return true;
}

/** Settle after all deliveries in the last tick, before opening the next order. */
export function closeOrder(m: MarketState, tick: number, data: GameData) {
  if ((tick + 1) % (60 * data.tickRate)) return;
  if (m.delivered < marketPeriod(tick, data).quantity) m.missed++;
  m.delivered = 0;
}
