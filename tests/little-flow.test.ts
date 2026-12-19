import { expect, it, vi } from 'vitest';
import {
  applyAction, createGame, createLevelGame, DEFAULT_DATA as data, deserialize, getEntity,
  LEVELS, serialize, STARTER_MAP, stepMany, type Action, type GameState,
} from '../src/engine';
import { littleCheck } from '../src/engine/analysis';
import { formula } from '../src/client/operations';

const lang = vi.hoisted(() => ({ value: 'en' }));
vi.mock('../src/client/i18n', () => ({ getLang: () => lang.value, machineName: (s: string) => s }));

function act(s: GameState, action: Action) {
  expect(applyAction(s, data, action).ok).toBe(true);
}
function scrap(s: GameState, y: number) {
  for (const [machine, x] of [['extractor', 1], ['conveyor', 3], ['sales_dock', 4]] as const) {
    act(s, { type: 'place', machine, x, y, dir: 0 });
  }
  act(s, { type: 'setRate', x: 1, y, perMin: 60 });
  return getEntity(s, 1, y)!.id;
}

it('ignores an unused batch machine outside an otherwise conserved flow', () => {
  const s = createGame(STARTER_MAP, 1, { openMap: true, advanced: true });
  scrap(s, 2);
  stepMany(s, data, 1800);
  act(s, { type: 'place', machine: 'melter', x: 6, y: 4, dir: 0 });
  act(s, { type: 'setPower', x: 6, y: 4, on: false });
  stepMany(s, data, 900);
  expect(littleCheck(s, data)).toMatchObject({ reason: null, predicted: 0.5, error: 0 });
});

it.each([false, true])('isolates stranded stock, then clears warnings once losses expire (advanced %s)', advanced => {
  const s = createGame(STARTER_MAP, 1, { openMap: true, advanced });
  const source = scrap(s, 2);
  act(s, {type:'place', machine:'extractor', x:26, y:7, dir:2});
  stepMany(s, data, 1800);
  expect(littleCheck(s,data)).toMatchObject({reason:'stranded', predicted:null, p:{wip:2.5}});
  expect(littleCheck(s,data,source)).toMatchObject({reason:null, predicted:0.5, error:0, p:{wip:0.5, lead:0.5, rate:60}});
  for (lang.value of ['en','zh']) {
    expect(formula(s)).toContain(lang.value === 'en' ? 'no matching shipment' : '沒有對應的出貨');
    expect(formula(s)).not.toContain('ops-math');
    expect(formula(s,source)).toContain('60.00 × 0.50 ÷ 60 = 0.50');
  }
  act(s, {type:'remove', x:26, y:7});
  expect(s.stats.scrapped).toBe(2);
  expect(littleCheck(s,data).reason).toBe('mixed');
  expect(littleCheck(s,data,source).reason).toBeNull();
  stepMany(s,data,601);
  expect(littleCheck(s,data)).toMatchObject({reason:null, predicted:0.5, error:0});
  expect(Object.keys(s.stats.flowBreaks!)).toHaveLength(0);
});

it('tracks a conserved conversion across save and restore, gating legacy records and new stations', () => {
  const s = createLevelGame(LEVELS[3], data);
  act(s,{type:'setRate', x:1, y:2, perMin:30});
  stepMany(s,data,1800);
  const source = getEntity(s, 1, 2)!.id;
  const loaded = deserialize(serialize(s));
  expect(littleCheck(loaded,data,source)).toMatchObject({reason:null,predicted:3.75,error:0,p:{wip:3.75}});
  for (const sale of loaded.stats.recentSales) delete sale.flowSource;
  delete getEntity(loaded,1,2)!.flowSince;
  expect(littleCheck(loaded,data).predicted).toBeNull();
  expect(littleCheck(loaded,data,source).reason).toBe('startup');
  stepMany(loaded,data,1200);
  expect(littleCheck(loaded,data,source)).toMatchObject({reason:null, predicted:3.75, error:0});
});

it('does not treat a batch transformation as one-to-one or a new line as having a full sample', () => {
  const s = createGame(STARTER_MAP,1,{openMap:true});
  for (const [machine,x] of [['extractor',1],['melter',3],['sales_dock',5]] as const) {
    act(s,{type:'place',machine,x,y:2,dir:0});
  }
  stepMany(s,data,1200);
  const source = getEntity(s,1,2)!.id;
  expect(littleCheck(s,data,source).reason).toBe('mixed');
  const other = scrap(s,10);
  stepMany(s,data,480);
  expect(littleCheck(s,data,other).reason).toBe('startup');
  stepMany(s,data,300);
  expect(littleCheck(s,data,other)).toMatchObject({reason:null,predicted:0.5,error:0});
  expect(littleCheck(s,data).reason).toBe('mixed');
});
