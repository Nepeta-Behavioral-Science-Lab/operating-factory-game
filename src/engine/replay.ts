import type { Action, Dir, Entity, GameState, SoldBatch } from './engine';

export const MAX_DECISIONS = 180;
const MAX_PIECES = 400;
type Piece = [type: string, x: number, y: number, dir: Dir, level: number];
export type Decision = [tick: number, kind: Action['type'], detail: string, pieces: Piece[]];
export interface Replay { events: Decision[]; partial?: boolean }

const piece = (e: Entity): Piece => [e.type, e.x, e.y, e.dir, e.level];

function detail(a: Action): string {
  switch (a.type) {
    case 'setPower': return a.on ? '1' : '0';
    case 'setStaff': return a.staffed ? '1' : '0';
    case 'research': return a.node;
    case 'buyZone': return a.zone;
    case 'setRecipe': return a.recipe;
    case 'setPurchase': return a.item ?? '';
    case 'setBatch': return a.size ? a.size + '/' + a.intervalSec : '';
    case 'setRate': return String(a.perMin ?? '∞');
    case 'setBufferCap': case 'setConwip': return String(a.cap ?? '');
    case 'setSupply': return String(a.cards ?? '∞') + (a.express ? '+' : '');
    case 'setFulfillment': return a.policy;
    case 'setRoute': return a.mode;
    case 'setPorts': return String(a.ports ?? '');
    case 'setOutputs': return String(a.sides);
    default: return '';
  }
}

/** Keep display data only. Never execute saved actions. Multi-machine sales
 * count against a separate size budget so repeated sale/undo stays bounded. */
export function recordDecision(s: GameState, a: Action, target: Entity | undefined, previousSale: SoldBatch | null) {
  const replay = s.replay ??= { events: [], partial: true };
  const batch = a.type === 'undoSell' ? previousSale : a.type === 'sell' || a.type === 'remove' ? s.lastSold : null;
  const pieces = batch ? batch.entities.map(piece) : target ? [piece(target)] : [];
  replay.events.push([s.tick, a.type, String(detail(a)).slice(0, 48), pieces]);
  let count = replay.events.reduce((n, event) => n + event[3].length, 0);
  while (replay.events.length > MAX_DECISIONS || count > MAX_PIECES) {
    count -= replay.events.shift()![3].length;
    replay.partial = true;
  }
}

/** Old or invalid metadata must not prevent opening the factory. */
export function validateReplay(s: GameState) {
  const log = s.replay;
  let last = 0, count = 0;
  if (log && Array.isArray(log.events) && log.events.length <= MAX_DECISIONS
    && log.events.every(event => {
      if (!Array.isArray(event) || event.length !== 4) return false;
      const [tick, kind, text, pieces] = event;
      if (!Number.isSafeInteger(tick) || tick < last || tick > s.tick ||
        typeof kind !== 'string' || kind.length > 32 || typeof text !== 'string' || text.length > 48 ||
        !Array.isArray(pieces) || (count += pieces.length) > MAX_PIECES) return false;
      last = tick;
      return pieces.every(p => Array.isArray(p) && p.length === 5 && typeof p[0] === 'string' && p[0].length <= 48
        && p.slice(1).every(Number.isSafeInteger) && p[1] >= 0 && p[1] < s.width && p[2] >= 0 && p[2] < s.height
        && p[3] >= 0 && p[3] < 4 && p[4] >= 1 && p[4] <= 100);
    })) {
    s.replay = { events: log.events, ...(log.partial && { partial: true }) };
  } else {
    s.replay = { events: [], partial: true };
  }
}

/** Rewind from the known layout, so dropping older decisions never drops
 * machines that were installed before the retained window. */
export function replayLayout(s: GameState) {
  const events = s.replay?.events.slice() ?? [];
  const latest = Object.values(s.entities).map(piece);
  const key = (p: Piece) => p[2] * s.width + p[1];
  return (decisions: number) => {
    const map = new Map(latest.map(p => [key(p), p]));
    for (let i = events.length - 1; i >= Math.max(0, decisions); i--) {
      const [, kind, , pieces] = events[i];
      for (const p of pieces) {
        const [type, x, y, dir, level] = p;
        if (kind === 'place' || kind === 'undoSell') map.delete(key(p));
        if (kind === 'remove' || kind === 'sell') map.set(key(p), p);
        if (kind === 'rotate') map.set(key(p), [type, x, y, (dir + 3) % 4 as Dir, level]);
        if (kind === 'upgrade') map.set(key(p), [type, x, y, dir, level - 1]);
      }
    }
    return [...map.values()].map(([type,x,y,dir,level]) => ({type,x,y,dir,level,recipe:null}));
  };
}
