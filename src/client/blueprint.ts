// Session-local free-play tool. Only configuration is copied, never inventory, upgrades or staff.
import {
  applyAction, dimsOf, floorAt, getEntity, machineCost,
  type Action, type ActionResult, type Entity, type GameData, type GameState,
} from '../engine';

type Piece = Pick<Entity, 'type' | 'x' | 'y' | 'dir' | 'recipe' | 'bufferCap' | 'rateLimit' |
  'outSides' | 'outPorts' | 'mode' | 'filter' | 'off' | 'kanbanCards' | 'express'> & {
    batch?: Pick<NonNullable<Entity['batch']>, 'size' | 'intervalSec'>;
  };
export type Blueprint = { pieces: Piece[]; cost: number };

export function copyBlueprint(s: GameState, d: GameData, selected: Entity[]): Blueprint {
  const left = Math.min(...selected.map(e => e.x));
  const top = Math.min(...selected.map(e => e.y));
  const pieces = selected.map<Piece>(e => ({
    type: e.type, x: e.x - left, y: e.y - top, dir: e.dir, recipe: e.recipe,
    ...(e.batch && { batch: { size: e.batch.size, intervalSec: e.batch.intervalSec } }),
    bufferCap: e.bufferCap, rateLimit: e.rateLimit, outSides: e.outSides, outPorts: e.outPorts,
    mode: e.mode, filter: e.filter, off: e.off, kanbanCards: e.kanbanCards, express: e.express,
  }));
  return { pieces, cost: pieces.reduce((sum, e) => sum + machineCost(s, d.machines[e.type]), 0) };
}

function settings(d: GameData, p: Piece, { id, x, y }: Entity): Action[] {
  const pos = { x, y };
  const kind = d.machines[p.type].kind;
  const list: Action[] = [];
  if (kind === 'converter' && p.recipe) list.push({ type: 'setRecipe', ...pos, recipe: p.recipe });
  if (kind === 'purchaser' && p.recipe) list.push({ type: 'setPurchase', ...pos, item: p.recipe });
  if (kind === 'splitter' || kind === 'merger') list.push({ type: 'setRoute', ...pos, mode: p.mode, filter: p.filter });
  if (p.bufferCap !== null) list.push({ type: 'setBufferCap', ...pos, cap: p.bufferCap });
  if (p.batch) list.push({ type: 'setBatch', id, ...pos, size: p.batch.size, intervalSec: p.batch.intervalSec });
  else if (p.rateLimit !== null) list.push({ type: 'setRate', ...pos, perMin: p.rateLimit });
  if (p.kanbanCards || p.express) list.push({ type: 'setSupply', id, ...pos, cards: p.kanbanCards ?? null, express: !!p.express });
  if (p.outPorts !== null) list.push({ type: 'setPorts', ...pos, ports: p.outPorts });
  else if (p.outSides !== 1) list.push({ type: 'setOutputs', ...pos, sides: p.outSides });
  if (p.off) list.push({ type: 'setPower', ...pos, on: false });
  return list;
}

/** Stage ordinary actions on a private copy so a late rejection cannot charge for a partial layout. */
export function pasteBlueprint(s: GameState, d: GameData, plan: Blueprint, anchor: { x: number; y: number }): ActionResult {
  const floor = floorAt(s, anchor.y);
  if (!floor || !plan.pieces.length) return { ok: false, error: 'Outside the map.' };
  const next = structuredClone(s);
  for (const p of plan.pieces) {
    const x = anchor.x + p.x, y = anchor.y + p.y;
    if (!Object.hasOwn(d.machines, p.type) || ![0,1,2,3].includes(p.dir)) return { ok: false, error: 'Unknown machine.' };
    const { w, h } = dimsOf(d, p.type, p.dir);
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x + w > floor.width || y < floor.y0 || y + h > floor.y0 + floor.height) {
      return { ok: false, error: 'Outside the map.' };
    }
    const placed = applyAction(next, d, { type: 'place', x, y, machine: p.type, dir: p.dir });
    if (!placed.ok) return placed;
    for (const action of settings(d, p, getEntity(next, x, y)!)) {
      const result = applyAction(next, d, action);
      if (!result.ok) return result;
    }
  }
  Object.assign(s, next);
  return { ok: true };
}
