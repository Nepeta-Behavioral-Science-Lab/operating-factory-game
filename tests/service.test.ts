import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DATA as data, STARTER_MAP, applyAction, createGame, deserialize, getEntity, kpis, serialize,
  step, stepMany, type Action, type GameState,
} from '../src/engine';
import { breakdownFor } from '../src/engine/service';
import { serviceAction, serviceHtml } from '../src/client/service-controls';

const service: Action = { type: 'service', id: 1, x: 3, y: 2 };
function machine(type = 'melter', advanced = true) {
  // Seed 1216 makes the first draw fall between the serviced and standard breakdown risks.
  const s = createGame(STARTER_MAP, 1216, { advanced, openMap: true, openFloors: true, allowed: [type] });
  const y = type === 'purchasing_dock' ? s.floors[1].y0 + 6 : 2;
  expect(applyAction(s, data, { type: 'place', machine: type, x: 3, y, dir: 0 }).ok).toBe(true);
  return { s, e: getEntity(s, 3, y)! };
}

function materials(s: GameState) {
  const e = getEntity(s, 3, 2)!;
  e.inBuf.steel_scrap = [{ item: 'steel_scrap', birth: 0 }, { item: 'steel_scrap', birth: 0 }];
}

describe('advanced preventive maintenance', () => {
  it('leaves other games unchanged, including the random stream', () => {
    const { s, e } = machine('melter', false);
    const before = serialize(s);
    expect(applyAction(s, data, service).ok).toBe(false);
    expect(serialize(s)).toBe(before);
    expect(serviceHtml(s)).toBe('');
    materials(s);
    step(s, data);
    expect(e.brokenTicks).toBe(0);
    expect(s.rng).toBe(s.seed);
    const bench = machine('assembly_bench', false);
    expect(applyAction(bench.s, data, { type: 'setRecipe', x: 3, y: 2, recipe: 'assemble_chair' }).ok).toBe(true);
    expect(bench.e.setupTicks).toBeUndefined();
  });

  it('respects configured failures, reduces the default risk, and expires only with actual work', () => {
    const { s, e } = machine();
    materials(s);
    const control = deserialize(serialize(s));
    step(control, data);
    expect(getEntity(control, 3, 2)!.brokenTicks).toBe(150);
    expect(applyAction(control, data, service).ok).toBe(false);
    const cash = s.cash;
    expect(applyAction(s, data, service).ok).toBe(true);
    expect(applyAction(s, data, service).ok).toBe(false);
    expect(s.cash).toBe(cash - 2);
    expect(kpis(s, data).operatingProfit).toBe(-2);
    stepMany(s, data, 40);
    expect(e.times?.idle).toBe(40);
    expect(e.protectedTicks).toBe(1800);
    expect(e.progress).toBe(0);
    expect(applyAction(s, data, service).ok).toBe(false);
    step(s, data);
    expect(e.brokenTicks).toBe(0);
    expect(e.protectedTicks).toBe(1799);
    e.protectedTicks = 1;
    step(s, data);
    expect(e.protectedTicks).toBe(0);
    s.rules.breakdowns = { melter: { mtbfSec: 1, repairSec: 2 } };
    expect(breakdownFor(s, data.machines.melter)).toEqual(s.rules.breakdowns.melter);
  });

  it('keeps the current batch and countdown across reload and pauses protection while idle', () => {
    const { s, e } = machine();
    s.rng = 42;
    materials(s);
    stepMany(s, data, 4);
    expect(e.progress).toBe(4);
    expect(applyAction(s, data, service).ok).toBe(true);
    stepMany(s, data, 12);
    const restored = deserialize(serialize(s));
    const resumed = getEntity(restored, 3, 2)!;
    stepMany(restored, data, 28);
    expect(resumed.progress).toBe(4);
    stepMany(restored, data, 50);
    expect(restored.stats.made).toBe(1);
    expect(resumed.protectedTicks).toBe(1800 - 16);
  });

  it('rejects unaffordable service and malformed forms, and displays costs and stop time', () => {
    const { s } = machine();
    const form = new FormData();
    expect(serviceAction(form)).toBeUndefined();
    form.set('x', '3');
    form.set('y', '2');
    expect(serviceAction(form)).toBeUndefined();
    form.set('id', '1');
    form.set('y', '-1');
    expect(serviceAction(form)).toBeUndefined();
    form.set('y', '2');
    expect(serviceAction(form)).toEqual(service);
    s.cash = 1;
    expect(applyAction(s, data, service).ok).toBe(false);
    expect(s.cash).toBe(1);
    expect(serviceHtml(s)).toContain('disabled');
    s.cash = 10;
    expect(serviceHtml(s)).toContain('$2');
    expect(applyAction(s, data, service).ok).toBe(true);
    expect(serviceHtml(s)).toContain('4.0');
  });
});

describe('advanced changeovers', () => {
  it('delays a recipe switch exactly six seconds and preserves the existing scrap rule', () => {
    const { s, e } = machine('assembly_bench');
    e.working = true;
    const change: Action = { type: 'setRecipe', x: 3, y: 2, recipe: 'assemble_chair' };
    expect(applyAction(s, data, change).ok).toBe(true);
    expect(s.stats.scrapped).toBe(1);
    expect(applyAction(s, data, service).ok).toBe(false);
    stepMany(s, data, 10);
    expect(applyAction(s, data, change).ok).toBe(true);
    expect(e.setupTicks).toBe(50);
    stepMany(s, data, 50);
    expect(e.times?.idle).toBe(60);
    step(s, data);
    expect(e.status).toBe('starved');
  });

  it('permits first purchase selection and prevents clearing the item to bypass setup', () => {
    const { s, e } = machine('purchasing_dock');
    const select = (item: string | null) => applyAction(s, data, { type: 'setPurchase', x: 3, y: e.y, item });
    expect(select('steel_sheet').ok).toBe(true);
    expect(e.setupTicks).toBeUndefined();
    expect(select(null).ok).toBe(true);
    expect(select('steel_rod').ok).toBe(true);
    expect(e.setupTicks).toBe(60);
    stepMany(s, data, 60);
    expect(s.stats.purchaseCost).toBe(0);
    expect(e.progress).toBe(0);
    expect(e.times?.idle).toBe(60);
  });
});
