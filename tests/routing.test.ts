import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DATA, applyAction, createGame, deserialize, getEntity, serialize, stepMany,
  type Action, type GameState, type MapDef,
} from '../src/engine';
import { RoomCore } from '../server/room-core';

const data = DEFAULT_DATA;

/** An open 20 x 14 floor with a scrap deposit at (1,1)-(2,2) and a timber deposit at (1,9)-(2,10). */
const OPEN: MapDef = {
  id: 'routing-test', name: 'Routing test', width: 20, height: 14, startCash: 100000,
  deposits: [
    ...[0, 1].flatMap((dx) => [0, 1].map((dy) => ({ x: 1 + dx, y: 1 + dy, item: 'steel_scrap' }))),
    ...[0, 1].flatMap((dx) => [0, 1].map((dy) => ({ x: 1 + dx, y: 9 + dy, item: 'timber' }))),
  ],
  blocked: [],
};

function game(actions: Action[]): GameState {
  const s = createGame(OPEN, 3, {});
  for (const a of actions) {
    const r = applyAction(s, data, a);
    if (!r.ok) throw new Error(`${a.type} failed: ${r.error}`);
  }
  return s;
}

const belt = (x: number, y: number, dir: 0 | 1 | 2 | 3): Action => ({ type: 'place', machine: 'conveyor', x, y, dir });
/** Step n ticks and list the units that enter belt (x,y), in order (a new slot object means a new unit). */
const entriesSeen = new Map<string, number>();
function entries(s: GameState, x: number, y: number, n: number, also: [number, number][] = [[1, 3]]): string[] {
  const out: string[] = [];
  const last = new Map<string, unknown>();
  entriesSeen.clear();
  for (let i = 0; i < n; i++) {
    stepMany(s, data, 1);
    const b = getEntity(s, x, y)!.belt;
    if (b && b !== last.get('main')) out.push(b.item);
    last.set('main', b);
    for (const [ax, ay] of also) {
      const k = `${ax},${ay}`;
      const ob = getEntity(s, ax, ay)?.belt;
      if (ob && ob !== last.get(k)) entriesSeen.set(k, (entriesSeen.get(k) ?? 0) + 1);
      last.set(k, ob);
    }
  }
  return out;
}
const beltItem = (s: GameState, x: number, y: number) => getEntity(s, x, y)?.belt?.item ?? null;
/** Items sitting on a chain of conveyor cells. */
const itemsOn = (s: GameState, cells: [number, number][]) => cells.map(([x, y]) => beltItem(s, x, y)).filter((i) => i !== null);

describe('machine output sides', () => {
  it('delivers from the front only by default, and from every chosen side in turn', () => {
    // Extractor at (1,1) facing right: front cell (3,1); left side (up) cell (1,0); right side (down) cell (1,3).
    const layout = [
      { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 } as Action,
      belt(3, 1, 0), belt(4, 1, 0),
      belt(1, 3, 1), belt(1, 4, 1),
    ];
    const one = game(layout);
    stepMany(one, data, 400);
    expect(itemsOn(one, [[3, 1], [4, 1]])).toHaveLength(2);
    expect(itemsOn(one, [[1, 3], [1, 4]])).toHaveLength(0);

    const two = game([...layout, { type: 'setOutputs', x: 1, y: 1, sides: 1 | 2 }]);
    stepMany(two, data, 400);
    expect(itemsOn(two, [[3, 1], [4, 1]])).toHaveLength(2);
    expect(itemsOn(two, [[1, 3], [1, 4]])).toHaveLength(2);
  });

  it('alternates between two open outputs', () => {
    // Both outputs run into sales docks, so neither fills up; sales should split about evenly.
    const s = game([
      { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 },
      belt(3, 1, 0), { type: 'place', machine: 'sales_dock', x: 4, y: 1, dir: 0 },
      belt(1, 3, 1), { type: 'place', machine: 'sales_dock', x: 1, y: 4, dir: 0 },
      { type: 'setOutputs', x: 1, y: 1, sides: 1 | 2 },
    ]);
    const a = entries(s, 3, 1, 600);
    const front = a.length;
    const side = entriesSeen.get('1,3') ?? 0;
    expect(front).toBeGreaterThan(5);
    expect(Math.abs(front - side)).toBeLessThanOrEqual(1);
  });

  it('never pushes output back onto the belt that feeds the machine', () => {
    // Regression: with the back side on, a billet went onto the input belt and blocked it for good.
    const s = game([
      { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 },
      { type: 'setRate', x: 1, y: 1, perMin: 10 },
      belt(3, 1, 0), belt(4, 1, 0),
      { type: 'place', machine: 'melter', x: 5, y: 1, dir: 0 },
      belt(7, 1, 0),
      { type: 'place', machine: 'sales_dock', x: 8, y: 1, dir: 0 },
      { type: 'setOutputs', x: 5, y: 1, sides: 1 | 4 },
    ]);
    stepMany(s, data, 1500);
    expect(beltItem(s, 4, 1)).not.toBe('steel_billet');
    expect(s.stats.sold.steel_billet).toBeGreaterThan(5);
  });

  it('a 2x2 machine feeds two parallel belts that lead away from the same side', () => {
    const s = game([
      { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 },
      belt(3, 1, 0), { type: 'place', machine: 'sales_dock', x: 4, y: 1, dir: 0 },
      belt(3, 3, 0), belt(4, 3, 0), // a belt beside the side, not leading away from it: unused
    ]);
    stepMany(s, data, 300);
    expect(itemsOn(s, [[3, 3], [4, 3]])).toHaveLength(0);
    // A second belt next to the lower cell of the right side, leading away: now both get items.
    const t = game([
      { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 },
      belt(3, 1, 0), belt(4, 1, 0), belt(3, 2, 0), belt(4, 2, 0),
    ]);
    stepMany(t, data, 400);
    expect(itemsOn(t, [[3, 1], [4, 1]])).toHaveLength(2);
    expect(itemsOn(t, [[3, 2], [4, 2]])).toHaveLength(2);
  });

  it('rejects an empty side set and machines with a fixed output', () => {
    const s = game([{ type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 }, belt(6, 6, 0)]);
    expect(applyAction(s, data, { type: 'setOutputs', x: 1, y: 1, sides: 0 }).ok).toBe(false);
    expect(applyAction(s, data, { type: 'setOutputs', x: 1, y: 1, sides: 16 }).ok).toBe(false);
    expect(applyAction(s, data, { type: 'setOutputs', x: 6, y: 6, sides: 3 }).ok).toBe(false);
  });
});

/** Scrap extractor -> belt -> splitter at (5,1) facing right, with a 3-cell dead-end chain on each output. */
function splitterLayout(extra: Action[] = []): GameState {
  return game([
    { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 },
    belt(3, 1, 0), belt(4, 1, 0),
    { type: 'place', machine: 'splitter', x: 5, y: 1, dir: 0 },
    belt(6, 1, 0), belt(7, 1, 0), belt(8, 1, 0),
    belt(5, 2, 1), belt(5, 3, 1), belt(5, 4, 1),
    belt(5, 0, 3),
    ...extra,
  ]);
}
const FRONT: [number, number][] = [[6, 1], [7, 1], [8, 1]];
const RIGHT: [number, number][] = [[5, 2], [5, 3], [5, 4]];

describe('splitter', () => {
  it.each([0, 2] as const)('takes one routing hop per tick in direction %i', dir => {
    const dx = dir === 0 ? 1 : -1;
    const s = game([
      { type: 'place', machine: 'splitter', x: 8, y: 5, dir },
      { type: 'place', machine: 'merger', x: 8 + dx, y: 5, dir },
      belt(8 + 2 * dx, 5, dir),
    ]);
    getEntity(s, 8, 5)!.outBuf.push({ item: 'steel_scrap', birth: 0 });
    stepMany(s, data, 1);
    expect(beltItem(s, 8 + 2 * dx, 5)).toBeNull();
    stepMany(s, data, 1);
    expect(getEntity(s, 8 + 2 * dx, 5)!.belt).toEqual({ item: 'steel_scrap', birth: 0, progress: 0 });
  });

  it('even: shares items between the outputs in turn', () => {
    const s = splitterLayout();
    stepMany(s, data, 150);
    expect(itemsOn(s, FRONT).length).toBeGreaterThan(0);
    expect(itemsOn(s, RIGHT).length).toBeGreaterThan(0);
  });

  it('priority: uses the sides only once the front is full', () => {
    const s = splitterLayout([
      { type: 'place', machine: 'sales_dock', x: 9, y: 1, dir: 0 },
      { type: 'setRoute', x: 5, y: 1, mode: 'priority' },
    ]);
    stepMany(s, data, 600);
    expect(s.stats.sold.steel_scrap).toBeGreaterThan(10);
    expect(itemsOn(s, RIGHT)).toHaveLength(0);

    // Remove the dock: the front backs up and the overflow goes to the sides.
    expect(applyAction(s, data, { type: 'remove', x: 9, y: 1 }).ok).toBe(true);
    stepMany(s, data, 400);
    expect(itemsOn(s, FRONT)).toHaveLength(3);
    expect(itemsOn(s, RIGHT).length).toBeGreaterThan(0);
  });

  it('filter: sends the chosen item ahead and everything else to the sides', () => {
    // Scrap from above and timber from below are merged, then sorted by a filter splitter.
    const s = game([
      { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 },
      belt(3, 1, 0), belt(4, 1, 0), belt(5, 1, 1), belt(5, 2, 1), belt(5, 3, 1), belt(5, 4, 1),
      { type: 'place', machine: 'extractor', x: 1, y: 9, dir: 0 },
      belt(3, 9, 0), belt(4, 9, 0), belt(5, 9, 3), belt(5, 8, 3), belt(5, 7, 3), belt(5, 6, 3),
      { type: 'place', machine: 'merger', x: 5, y: 5, dir: 0 },
      belt(6, 5, 0),
      { type: 'place', machine: 'splitter', x: 7, y: 5, dir: 0 },
      belt(8, 5, 0), belt(9, 5, 0), belt(10, 5, 0),
      belt(7, 6, 1), belt(7, 7, 1), belt(7, 8, 1),
      belt(7, 4, 3), belt(7, 3, 3), belt(7, 2, 3),
      { type: 'setRoute', x: 7, y: 5, mode: 'filter', filter: 'timber' },
    ]);
    stepMany(s, data, 900);
    const front = itemsOn(s, [[8, 5], [9, 5], [10, 5]]);
    const sides = itemsOn(s, [[7, 6], [7, 7], [7, 8], [7, 4], [7, 3], [7, 2]]);
    expect(front.length).toBeGreaterThan(0);
    expect(sides.length).toBeGreaterThan(0);
    expect(new Set(front)).toEqual(new Set(['timber']));
    expect(new Set(sides)).toEqual(new Set(['steel_scrap']));
  });

  it('validates routing rules', () => {
    const s = splitterLayout();
    expect(applyAction(s, data, { type: 'setRoute', x: 5, y: 1, mode: 'filter', filter: 'unobtainium' }).ok).toBe(false);
    expect(applyAction(s, data, { type: 'setRoute', x: 5, y: 1, mode: 'sideways' as never }).ok).toBe(false);
    expect(applyAction(s, data, { type: 'setRoute', x: 3, y: 1, mode: 'even' }).ok).toBe(false);
  });
});

/** Two scrap extractors feed a merger at (8,5) from above and below; it outputs right into a sales dock. */
function mergerLayout(extra: Action[] = []): GameState {
  return game([
    { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 },
    belt(3, 1, 0), belt(4, 1, 0), belt(5, 1, 0), belt(6, 1, 0), belt(7, 1, 0), belt(8, 1, 1), belt(8, 2, 1), belt(8, 3, 1), belt(8, 4, 1),
    { type: 'place', machine: 'extractor', x: 1, y: 9, dir: 0 },
    belt(3, 9, 0), belt(4, 9, 0), belt(5, 9, 0), belt(6, 9, 0), belt(7, 9, 0), belt(8, 9, 3), belt(8, 8, 3), belt(8, 7, 3), belt(8, 6, 3),
    { type: 'place', machine: 'merger', x: 8, y: 5, dir: 0 },
    belt(9, 5, 0),
    { type: 'place', machine: 'sales_dock', x: 10, y: 5, dir: 0 },
    ...extra,
  ]);
}

describe('merger', () => {
  it('joins two lines into one belt and keeps both moving', () => {
    const s = mergerLayout();
    stepMany(s, data, 1200);
    // One extractor already fills a belt, so the merged belt runs full and both lines get an equal share.
    const single = game([
      { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 },
      belt(3, 1, 0), { type: 'place', machine: 'sales_dock', x: 4, y: 1, dir: 0 },
    ]);
    stepMany(single, data, 1200);
    const scrap = s.stats.sold.steel_scrap;
    const timber = s.stats.sold.timber;
    expect(scrap + timber).toBeGreaterThan(single.stats.sold.steel_scrap * 0.9);
    expect(Math.abs(scrap - timber)).toBeLessThanOrEqual(2);
  });

  it('takes from each input in turn when both are waiting', () => {
    // Block the output, let both inputs back up, then reopen it and count which side moves.
    const s = mergerLayout([{ type: 'remove', x: 10, y: 5 }]);
    stepMany(s, data, 600);
    const m = getEntity(s, 8, 5)!;
    expect(m.inBuf.left?.length).toBe(1);
    expect(m.inBuf.right?.length).toBe(1);
    expect(applyAction(s, data, { type: 'place', machine: 'sales_dock', x: 10, y: 5, dir: 0 }).ok).toBe(true);
    // Scrap arrives on the left input and timber on the right, so the item order shows the turns.
    const order = entries(s, 9, 5, 80, []).slice(0, 6).map((i) => (i === 'timber' ? 'R' : 'L'));
    expect(order.join('')).toMatch(/^(LR|RL){3}$/);
  });

  it('priority: the back input goes first', () => {
    // Back input from the left at (7,5); side input from above. Output blocked, then reopened.
    const s = game([
      { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 },
      belt(3, 1, 0), belt(4, 1, 0), belt(5, 1, 0), belt(6, 1, 0), belt(7, 1, 0), belt(8, 1, 1), belt(8, 2, 1), belt(8, 3, 1), belt(8, 4, 1),
      { type: 'place', machine: 'extractor', x: 1, y: 9, dir: 0 },
      belt(3, 9, 0), belt(4, 9, 3), belt(4, 8, 3), belt(4, 7, 3), belt(4, 6, 3), belt(4, 5, 0), belt(5, 5, 0), belt(6, 5, 0), belt(7, 5, 0),
      { type: 'place', machine: 'merger', x: 8, y: 5, dir: 0 },
      { type: 'setRoute', x: 8, y: 5, mode: 'priority' },
    ]);
    stepMany(s, data, 600);
    const m = getEntity(s, 8, 5)!;
    expect(m.inBuf.back?.length).toBe(1);
    expect(m.inBuf.left?.length).toBe(1);
    run(s, [belt(9, 5, 0), { type: 'place', machine: 'sales_dock', x: 10, y: 5, dir: 0 }]);
    // Timber comes in at the back and scrap from the side; while timber keeps coming, it goes first.
    const order = entries(s, 9, 5, 200, []);
    expect(order[0]).toBe('timber');
    expect(order.filter((i) => i === 'timber').length).toBeGreaterThan(order.filter((i) => i === 'steel_scrap').length);
  });

  it('does not take items in through its output side', () => {
    const s = game([
      { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 },
      belt(3, 1, 0),
      { type: 'place', machine: 'merger', x: 4, y: 1, dir: 2 }, // faces left, towards the belt
    ]);
    stepMany(s, data, 200);
    const m = getEntity(s, 4, 1)!;
    expect(Object.values(m.inBuf).flat()).toHaveLength(0);
    expect(beltItem(s, 3, 1)).toBe('steel_scrap');
  });
});

function run(s: GameState, actions: Action[]) {
  for (const a of actions) {
    const r = applyAction(s, data, a);
    if (!r.ok) throw new Error(`${a.type} failed: ${r.error}`);
  }
}

describe('saves and competition', () => {
  it('fills in routing fields for saves made before they existed', () => {
    const s = splitterLayout();
    const raw = JSON.parse(serialize(s));
    for (const k in raw.entities) {
      delete raw.entities[k].outSides;
      delete raw.entities[k].mode;
      delete raw.entities[k].filter;
    }
    const back = deserialize(JSON.stringify(raw));
    const sp = getEntity(back, 5, 1)!;
    expect(sp.mode).toBe('even');
    expect(sp.filter).toBeNull();
    expect(getEntity(back, 1, 1)!.outSides).toBe(1);
  });

  it('accepts routing actions in a competition room', () => {
    const T0 = 5_000_000;
    const room = new RoomCore({
      code: 'ROUTE2', title: 'Routing', hostKey: 'k', mapId: 'starter-workshop', durationSec: 600,
      status: 'lobby', createdAt: T0, startedAt: 0, endedAt: 0, seed: 7,
    });
    const j = room.join('Amy', T0);
    if (!j.ok) throw new Error();
    room.start(T0);
    const actions: Action[] = [
      { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 },
      { type: 'setOutputs', x: 1, y: 2, sides: 1 | 2 },
      { type: 'place', machine: 'splitter', x: 3, y: 2, dir: 0 },
      { type: 'setRoute', x: 3, y: 2, mode: 'priority' },
      { type: 'place', machine: 'merger', x: 5, y: 6, dir: 0 },
      { type: 'setRoute', x: 5, y: 6, mode: 'even' },
    ];
    actions.forEach((a, i) => {
      expect(room.act(j.player.id, a, i * 10, T0 + i * 1000).ok).toBe(true);
    });
    const st = room.states.get(j.player.id)!;
    expect(getEntity(st, 1, 2)!.outSides).toBe(3);
    expect(getEntity(st, 3, 2)!.mode).toBe('priority');
  });
});
