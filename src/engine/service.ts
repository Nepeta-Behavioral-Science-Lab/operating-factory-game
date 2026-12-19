import type { MachineDef } from './data';
import type { Entity, GameState } from './engine';

export const SERVICE_SECONDS = 4;
export const SETUP_SECONDS = 6;
export const PROTECTED_WORK_SECONDS = 180;
export const SERVICED_RISK = 0.25;
const PROCESSOR_RELIABILITY = { mtbfSec: 120, repairSec: 15 };

export function breakdownFor(s: GameState, def: MachineDef) {
  return s.rules.breakdowns?.[def.id] ??
    (s.rules.advanced === true && def.kind === 'converter' ? PROCESSOR_RELIABILITY : undefined);
}

export function serviceCost(machinePrice: number): number {
  return Math.max(1, Math.ceil(machinePrice * 0.02));
}

export function serviceAvailable(e: Entity): boolean {
  return !e.brokenTicks && !e.serviceTicks && !e.setupTicks && !e.protectedTicks;
}

/** Remember the last selection even if the purchasing dock temporarily stops ordering. */
export function changeover(e: Entity, next: string | null, tickRate: number): void {
  const previous = e.recipe ?? e.lastPurchase;
  if (!next) {
    if (e.recipe) e.lastPurchase = e.recipe;
    return;
  }
  if (previous && next !== previous) {
    e.setupTicks = SETUP_SECONDS * tickRate;
    if (!e.brokenTicks) e.status = 'idle';
  }
}

/** Existing repair, preventive service and setup run serially. The crew can work with power off. */
export function plannedStop(e: Entity, tickRate: number): boolean {
  if (e.brokenTicks) return false;
  if (e.serviceTicks) {
    if (--e.serviceTicks === 0) e.protectedTicks = PROTECTED_WORK_SECONDS * tickRate;
    return true;
  }
  if (e.setupTicks) {
    e.setupTicks--;
    return true;
  }
  return false;
}
