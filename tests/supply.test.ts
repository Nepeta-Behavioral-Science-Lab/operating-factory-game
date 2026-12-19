import { expect, it } from 'vitest';
import { DEFAULT_DATA as data, STARTER_MAP, applyAction, createGame, deserialize, getEntity, serialize, startAtTier, step, stepMany, supplyLoad } from '../src/engine';

function setup(advanced = true) {
  const s = createGame(STARTER_MAP, 1, { openFloors: true, openMap: true, advanced });
  s.cash = 1e5;
  const at = { x: 6, y: s.floors[1].y0 + 6 };
  expect(applyAction(s, data, { type: 'place', machine: 'purchasing_dock', ...at, dir: 0 }).ok).toBe(true);
  expect(applyAction(s, data, { type: 'setPurchase', ...at, item: 'steel_rod' }).ok).toBe(true);
  return { s, at, dock: getEntity(s, at.x, at.y)! };
}

it('requires advanced mode, validates integer limits, and keeps default purchases immediate', () => {
  const { s, at, dock } = setup(false);
  expect(applyAction(s, data, { type: 'setConwip', cap: 2 }).ok).toBe(false);
  expect(applyAction(s, data, { type: 'setSupply', id: dock.id, ...at, cards: 1, express: true }).ok).toBe(false);
  stepMany(s, data, 10);
  expect(dock.outBuf).toHaveLength(1);
  expect(dock.inbound).toBeUndefined();
  const advanced = setup();
  for (const n of [0, -1, 1.5, NaN, 5000]) {
    expect(applyAction(advanced.s, data, { type: 'setConwip', cap: n }).ok).toBe(false);
    expect(applyAction(advanced.s, data, { type: 'setSupply', id: advanced.dock.id, ...advanced.at, cards: n, express: false }).ok).toBe(false);
  }
});

it('reserves the only card in transit, pays once and receives on time across save and reload', () => {
  const { s, at, dock } = setup();
  applyAction(s, data, { type: 'setSupply', id: dock.id, ...at, cards: 1, express: false });
  stepMany(s, data, 109);
  expect(s.stats.purchaseCost).toBe(9);
  expect(dock.inbound).toEqual([{ item: 'steel_rod', due: 109 }]);
  expect(dock.outBuf).toHaveLength(0);
  const loaded = deserialize(serialize(s));
  for (const run of [s, loaded]) stepMany(run, data, 100);
  expect(serialize(loaded)).toEqual(serialize(s));
  expect(dock.outBuf).toEqual([{ item: 'steel_rod', birth: 109, kanbanSource: dock.id }]);
  expect(s.stats.purchaseCost).toBe(9);
});

it('honours old orders when switching supplier and lets express overtake regular deliveries', () => {
  const { s, at, dock } = setup();
  stepMany(s, data, 10);
  applyAction(s, data, { type: 'setSupply', id: dock.id, ...at, cards: 2, express: true });
  stepMany(s, data, 10);
  expect(dock.inbound?.map(o => o.due)).toEqual([49, 109]);
  expect(s.stats.purchaseCost).toBeCloseTo(9 + 9 * 1.2);
});

it('includes changeover before ordering a different part and settles equal arrival times in order', () => {
  const { s, at, dock } = setup();
  stepMany(s, data, 10);
  applyAction(s, data, { type: 'setSupply', id: dock.id, ...at, cards: 2, express: true });
  applyAction(s, data, { type: 'setPurchase', ...at, item: 'frame' });
  stepMany(s, data, 60);
  expect(dock.inbound?.map(o => o.due)).toEqual([109]);
  stepMany(s, data, 10);
  expect(dock.inbound?.map(o => o.due)).toEqual([109, 109]);
  expect(s.stats.purchaseCost).toBeCloseTo(9 + data.items.frame.price * data.purchaseMarkup * 1.2);
  applyAction(s, data, { type: 'setPurchase', ...at, item: null });
  stepMany(s, data, 30);
  expect(dock.outBuf.map(u => u.item)).toEqual(['steel_rod', 'frame']);
});

it('reserves the last CONWIP place only once across simultaneous sources and scraps pending orders on removal', () => {
  const { s, at } = setup();
  const next = { ...at, x: 9 };
  applyAction(s, data, { type: 'place', machine: 'purchasing_dock', ...next, dir: 0 });
  applyAction(s, data, { type: 'setPurchase', ...next, item: 'steel_rod' });
  applyAction(s, data, { type: 'setConwip', cap: 1 });
  stepMany(s, data, 50);
  expect(supplyLoad(Object.values(s.entities)).reserved).toBe(1);
  expect(s.stats.purchaseCost).toBe(9);
  applyAction(s, data, { type: 'remove', ...at });
  applyAction(s, data, { type: 'undoSell' });
  expect(s.stats.scrapped).toBe(1);
  expect(supplyLoad(Object.values(s.entities)).reserved).toBe(0);
  stepMany(s, data, 100);
  expect(s.stats.purchaseCost).toBe(18);
});

it('returns an extractor card on input consumption, even though the work remains in process', () => {
  const { s } = setup();
  applyAction(s, data, { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 });
  const extractor = getEntity(s, 1, 2)!;
  applyAction(s, data, { type: 'setSupply', id: extractor.id, x: 1, y: 2, cards: 1, express: false });
  stepMany(s, data, 100);
  expect(extractor.outBuf).toHaveLength(1);
  applyAction(s, data, { type: 'place', machine: 'melter', x: 3, y: 2, dir: 0 });
  stepMany(s, data, 50);
  // One card cannot supply the two pieces of scrap needed for one batch.
  const melter = getEntity(s, 3, 2)!;
  expect(melter.inBuf.steel_scrap).toHaveLength(1);
  expect(melter.status).toBe('starved');
  applyAction(s, data, { type: 'setSupply', id: extractor.id, x: 1, y: 2, cards: 2, express: false });
  for (let i = 0; i < 50 && !melter.working; i++) stepMany(s, data, 1);
  expect(melter.working).toBe(true);
  expect(supplyLoad(Object.values(s.entities)).used.has(extractor.id)).toBe(false);
});

it('holds a single card for all pieces of a split lot through inspection, reload and storage', () => {
  const s = startAtTier(createGame(STARTER_MAP, 1, { openMap: true, advanced: true }), data, 2);
  const load = () => supplyLoad(Object.values(s.entities));
  for (const [machine, x] of [['extractor',26], ['sawmill',23], ['inspector',22], ['sales_dock',20]] as const) {
    expect(applyAction(s, data, {type:'place', machine, x, y:8, dir:2})).toEqual({ok:true});
  }
  applyAction(s,data,{type:'setConwip',cap:1});
  applyAction(s,data,{type:'setFulfillment',policy:'stock'});
  stepMany(s, data, 33);
  expect(load()).toMatchObject({ inPlant:3, reserved:1 });
  expect(getEntity(s,22,8)?.working).toBe(true);
  const reload = deserialize(serialize(s));
  for (let i = 0; i < 250; i++) {
    step(s,data);
    step(reload,data);
    expect(load().reserved).toBeLessThanOrEqual(1);
    if (s.market?.stock.length === 3) break;
  }
  expect(s.market?.stock).toHaveLength(3);
  expect(load()).toMatchObject({inPlant:0,reserved:0});
  expect(serialize(reload)).toBe(serialize(s));
});

it('retains the two input cards through melting and rolling until exit or scrap', () => {
  const s = createGame(STARTER_MAP, 1, { openMap:true, advanced:true });
  const load = () => supplyLoad(Object.values(s.entities));
  for (const [machine,x] of [['extractor',1],['melter',3],['roller',5]] as const) {
    expect(applyAction(s,data,{type:'place',machine,x,y:2,dir:0})).toEqual({ok:true});
  }
  applyAction(s,data,{type:'setConwip',cap:2});
  stepMany(s,data,15);
  expect(load()).toMatchObject({inPlant:1, reserved:2});
  stepMany(s,data,100);
  expect(getEntity(s,5,2)?.outBuf[0].item).toBe('steel_sheet');
  expect(load()).toMatchObject({inPlant:1, reserved:2});
  expect(s.stats.materialCost).toBe(2);
  applyAction(s,data,{type:'remove',x:5,y:2});
  expect(load().reserved).toBe(0);
  stepMany(s,data,15);
  expect(load().reserved).toBe(2);
});
