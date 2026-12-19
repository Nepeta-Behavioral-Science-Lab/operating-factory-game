import type { GameData, MachineKind } from './data';
import type { GameState } from './engine';

/** Classroom model parameters in game time. The operator pool is shared by all floors. */
export const OPERATOR_LIMIT = 6;
export const WAGE_PER_MIN = 1;
export const ELECTRICITY_PER_KWH = 0.2;
export const EMISSIONS_PER_KWH = 0.4; // kg CO2e
export const STANDBY_SHARE = 0.1;
export const POWER_KW = { converter: 30, extractor: 15, purchaser: 5, inspector: 5, lab: 5 };

export function operatorCount(s: GameState): number {
  return Object.values(s.entities).filter(e => e.staffed).length;
}

export function powerKW(kind: MachineKind, busy: boolean, off: boolean): number {
  if (off || !(kind in POWER_KW)) return 0;
  return POWER_KW[kind as keyof typeof POWER_KW] * (busy ? 1 : STANDBY_SHARE);
}

/** Record components only. The caller adds the returned amount to running costs once. */
export function resourceCost(s: GameState, data: GameData, assigned: number, kW: number): number {
  const minute = 60 * data.tickRate;
  const wages = WAGE_PER_MIN * assigned / minute;
  const kWh = kW / (60 * minute);
  const energy = kWh * ELECTRICITY_PER_KWH;
  const stats = s.stats;
  stats.wageCost = (stats.wageCost ?? 0) + wages;
  stats.energyKWh = (stats.energyKWh ?? 0) + kWh;
  stats.energyCost = (stats.energyCost ?? 0) + energy;
  stats.emissionsKg = stats.energyKWh * EMISSIONS_PER_KWH;
  return wages + energy;
}
