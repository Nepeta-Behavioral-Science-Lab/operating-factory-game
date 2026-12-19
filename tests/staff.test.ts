import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DATA as d, STARTER_MAP, applyAction, createGame, deserialize, getEntity, kpis,
  serialize, step, stepMany, type Entity, type GameState,
} from '../src/engine';
import { OPERATOR_LIMIT, operatorCount } from '../src/engine/staff';
import { getLang, setLang } from '../src/client/i18n';
import { powerHelp, staffAction, staffHtml } from '../src/client/staff-controls';

const factory = (advanced = true) => createGame({
  id: 'staff', name: 'Staff', width: 24, height: 6, startCash: 2000, deposits: [], blocked: [],
}, 1, { advanced });

function place(s: GameState, x = 0, machine = 'melter', y = 1) {
  expect(applyAction(s, d, { type: 'place', machine, x, y, dir: 0 }).ok).toBe(true);
  return getEntity(s, x, y)!;
}

function assign(s: GameState, e: Entity, staffed: boolean) {
  const f = new FormData();
  f.set('id', String(e.id));
  f.set('x', String(e.x));
  f.set('y', String(e.y));
  f.set('staffed', staffed ? '1' : '0');
  return applyAction(s, d, staffAction(f)!).ok;
}

describe('operator allocation and resources', () => {
  it('leaves basic games unchanged and rejects invalid controls', () => {
    const s = factory(false);
    const e = place(s);
    expect(assign(s, e, true)).toBe(false);
    expect(e.staffed).toBeUndefined();
    expect(staffAction(new FormData())).toBeUndefined();
    expect(staffHtml(s)).toBe('');
    step(s, d);
    expect(e.status).toBe('starved');
    expect(s.stats.wageCost).toBeUndefined();
    expect(s.stats.energyKWh).toBeUndefined();
    const a = factory();
    expect(assign(a, place(a, 0, 'conveyor'), true)).toBe(false);
  });

  it('limits assignments, prevents stale actions and never creates an operator on undo', () => {
    const s = factory();
    const stations = Array.from({ length: OPERATOR_LIMIT + 1 }, (_, i) => place(s, i * 2));
    const last = stations.at(-1)!;
    expect(operatorCount(s)).toBe(OPERATOR_LIMIT);
    expect(last.staffed).toBe(false);
    expect(assign(s, last, true)).toBe(false);
    expect(staffHtml(s)).toContain('data-staff');
    expect(applyAction(s, d, { type: 'remove', x: 0, y: 1 }).ok).toBe(true);
    expect(assign(s, last, true)).toBe(true);
    expect(applyAction(s, d, { type: 'undoSell' }).ok).toBe(true);
    const restored = getEntity(s, 0, 1)!;
    expect(restored.staffed).toBe(false);
    expect(operatorCount(s)).toBe(OPERATOR_LIMIT);
    expect(assign(s, last, false)).toBe(true);
    expect(assign(s, restored, true)).toBe(true);
    expect(applyAction(s, d, { type: 'remove', x: 0, y: 1 }).ok).toBe(true);
    const replacement = place(s);
    expect(assign(s, restored, false)).toBe(false);
    expect(replacement.staffed).toBe(true);
  });

  it('pauses a batch, preserves it across saves and resumes exactly once', () => {
    const s = factory();
    const e = place(s);
    e.inBuf.steel_scrap = [{ item: 'steel_scrap', birth: 0 }, { item: 'steel_scrap', birth: 0 }];
    stepMany(s, d, 5);
    expect(e.progress).toBe(5);
    expect(assign(s, e, false)).toBe(true);
    const back = deserialize(serialize(s));
    stepMany(back, d, 30);
    const restored = getEntity(back, 0, 1)!;
    expect(restored.status).toBe('idle');
    expect(restored.progress).toBe(5);
    expect(assign(back, restored, true)).toBe(true);
    stepMany(back, d, d.recipes.melt.ticks - 5);
    expect(restored.outBuf).toHaveLength(1);
    expect(back.stats.energyKWh).toBeCloseTo((30 * d.recipes.melt.ticks + 3 * 30) / (3600 * d.tickRate));
  });

  it('charges wages and electricity once and records CO2e on the correct time basis', () => {
    const s = factory();
    const e = place(s);
    const initial = s.cash;
    stepMany(s, d, 60 * d.tickRate);
    expect(s.stats.wageCost).toBeCloseTo(1);
    expect(s.stats.energyKWh).toBeCloseTo(3 / 60);
    expect(s.stats.energyCost).toBeCloseTo(0.01);
    expect(s.stats.emissionsKg).toBeCloseTo(0.02);
    expect(initial - s.cash).toBeCloseTo(1.01);
    expect(kpis(s, d).operatingProfit).toBeCloseTo(-1.01);
    applyAction(s, d, { type: 'setPower', x: 0, y: 1, on: false });
    stepMany(s, d, 60 * d.tickRate);
    expect(s.stats.runningCost).toBeCloseTo(2.01);
    assign(s, e, false);
    stepMany(s, d, 60 * d.tickRate);
    expect(initial - s.cash).toBeCloseTo(2.01);
  });

  it('leaves a working starter line profitable after all operating charges', () => {
    const s = createGame(STARTER_MAP, 1, { advanced: true, openMap: true });
    for (const [i, machine] of ['extractor', 'melter', 'roller', 'sales_dock'].entries()) place(s, 1 + i * 2, machine, 2);
    stepMany(s, d, 2 * 60 * d.tickRate);
    expect(s.stats.wageCost).toBeCloseTo(4);
    expect(kpis(s, d).operatingProfit).toBeGreaterThan(0);
    expect(s.cash - STARTER_MAP.startCash).toBeCloseTo(kpis(s, d).profit);
  });
});

it('explains metered standby and paid downtime in both languages', () => {
  const previous = getLang();
  vi.stubGlobal('document', { documentElement: {} });
  try {
    for (const lang of ['en', 'zh'] as const) {
      setLang(lang);
      const help = powerHelp(factory(), 'converter');
      expect(help).toContain('10%');
      expect(help).toContain(lang === 'en' ? 'wages' : '工資');
      expect(powerHelp(factory(), 'extractor')).not.toContain(lang === 'en' ? 'wages' : '工資');
      expect(powerHelp(factory(false), 'converter')).not.toContain('10%');
      expect(powerHelp(factory(), 'elevator')).not.toContain('10%');
    }
  } finally {
    setLang(previous);
    vi.unstubAllGlobals();
  }
});
