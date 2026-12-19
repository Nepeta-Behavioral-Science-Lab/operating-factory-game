import { describe, expect, it } from 'vitest';
import { DEFAULT_DATA, applyAction, createGame, deserialize, extractorCapacity, getEntity, kpis, serialize, stepMany, type MapDef } from '../src/engine';

const data = DEFAULT_DATA;
const MAP: MapDef = {
  id: 'release-test', name: 'Release test', width: 12, height: 8, startCash: 10000,
  deposits: [0, 1].flatMap((dx) => [0, 1].map((dy) => ({ x: 1 + dx, y: 1 + dy, item: 'steel_scrap' }))),
  blocked: [],
};

describe('extractor release limit', () => {
  it('paces every integer rate through full capacity without losing partial ticks', () => {
    const s = createGame(MAP);
    expect(applyAction(s, data, { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 }).ok).toBe(true);
    expect(applyAction(s, data, { type: 'place', machine: 'sales_dock', x: 3, y: 1, dir: 0 }).ok).toBe(true);
    const mismatches = [];
    for (let perMin = 1; perMin <= 121; perMin++) {
      const line = structuredClone(s);
      expect(applyAction(line, data, { type: 'setRate', x: 1, y: 1, perMin }).ok).toBe(true);
      stepMany(line, data, 60 * data.tickRate);
      if (line.stats.exits !== Math.min(120, perMin)) mismatches.push(perMin);
    }
    expect(mismatches).toEqual([]);
  });

  it('counts only working ticks for paced releases, including across a save', () => {
    let s = createGame(MAP);
    for (const action of [
      { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 },
      { type: 'place', machine: 'sales_dock', x: 3, y: 1, dir: 0 },
      { type: 'setRate', x: 1, y: 1, perMin: 40 },
    ] as const) expect(applyAction(s, data, action).ok).toBe(true);
    stepMany(s, data, 8);
    expect(s.stats.runningCost).toBe(0);
    s = deserialize(serialize(s));
    stepMany(s, data, 3000 - s.tick);
    expect(s.stats.exits).toBe(200);
    expect(s.stats.runningCost).toBeCloseTo(5 * data.machines.extractor.runCostPerMin / 3, 8);
    expect(getEntity(s, 1, 1)!.util).toBeCloseTo(1 / 3, 1);
    expect(kpis(s, data).bottleneckId).toBeNull();
  });

  it('never banks releases while blocked or switched off', () => {
    const s = createGame(MAP);
    const at = { x: 1, y: 1 };
    expect(applyAction(s, data, { type: 'place', machine: 'extractor', ...at, dir: 0 }).ok).toBe(true);
    expect(applyAction(s, data, { type: 'setRate', ...at, perMin: 40 }).ok).toBe(true);
    stepMany(s, data, 600);
    const source = getEntity(s, 1, 1)!;
    expect(source.status).toBe('blocked');
    expect(s.stats.materialCost).toBe(2);
    expect(applyAction(s, data, { type: 'setPower', ...at, on: false }).ok).toBe(true);
    expect(applyAction(s, data, { type: 'place', machine: 'sales_dock', x: 3, y: 1, dir: 0 }).ok).toBe(true);
    stepMany(s, data, 600);
    expect(applyAction(s, data, { type: 'setPower', ...at, on: true }).ok).toBe(true);
    stepMany(s, data, 14);
    expect(s.stats.materialCost).toBe(2);
    stepMany(s, data, 1);
    expect(s.stats.materialCost).toBe(3);
  });

  it.each([false, true])('matches unblocked output at every upgrade (tuning=%s)', (tuning) => {
    for (let level = 1; level <= data.maxLevel; level++) {
      const s = createGame(MAP);
      if (tuning) s.researched.push('tuning_1');
      const at = { x: 1, y: 1 };
      expect(applyAction(s, data, { type: 'place', machine: 'extractor', ...at, dir: 0 }).ok).toBe(true);
      expect(applyAction(s, data, { type: 'place', machine: 'sales_dock', x: 3, y: 1, dir: 0 }).ok).toBe(true);
      for (let i = 1; i < level; i++) expect(applyAction(s, data, { type: 'upgrade', ...at }).ok).toBe(true);
      const capacity = extractorCapacity(s, data, getEntity(s, 1, 1)!);
      stepMany(s, data, 60 * data.tickRate);
      expect(s.stats.sold.steel_scrap, 'level ' + level).toBe(capacity);
    }
  });

  it('has a capacity from its deposit cells and level', () => {
    const s = createGame(MAP, 1, {});
    applyAction(s, data, { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 });
    const e = getEntity(s, 1, 1)!;
    const perCell = (60 * data.tickRate) / data.machines.extractor.extractTicks!;
    expect(extractorCapacity(s, data, e)).toBeCloseTo(perCell * 4);
    applyAction(s, data, { type: 'upgrade', x: 1, y: 1 });
    expect(extractorCapacity(s, data, e)).toBeCloseTo(perCell * 4 * 1.25);
  });

  it('distinguishes a 37/min limit from full capacity of 37.5/min on one deposit cell', () => {
    for (const perMin of [37, null]) {
      const s = createGame({ ...MAP, deposits: MAP.deposits.slice(0, 1) });
      const at = { x: 1, y: 1 };
      for (const action of [
        { type: 'place', machine: 'extractor', ...at, dir: 0 },
        { type: 'upgrade', ...at },
        { type: 'setRate', ...at, perMin },
        { type: 'place', machine: 'sales_dock', x: 3, y: 1, dir: 0 },
      ] as const) expect(applyAction(s, data, action).ok).toBe(true);
      expect(extractorCapacity(s, data, getEntity(s, 1, 1)!)).toBe(37.5);
      stepMany(s, data, 1200);
      expect(s.stats.exits).toBe(perMin ? 74 : 75);
    }
  });

  it('accepts whole numbers from 1 to 600 per minute', () => {
    const s = createGame(MAP, 1, {});
    applyAction(s, data, { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 });
    const set = (perMin: number | null) => applyAction(s, data, { type: 'setRate', x: 1, y: 1, perMin }).ok;
    expect(set(1)).toBe(true);
    expect(set(20)).toBe(true);
    expect(set(null)).toBe(true);
    expect(set(0)).toBe(false);
    expect(set(2.5)).toBe(false);
    expect(set(601)).toBe(false);
  });
});

describe('recent utilisation', () => {
  function openLine() {
    const s = createGame(MAP);
    for (const [machine, x] of [['extractor', 1], ['sales_dock', 3]] as const) {
      expect(applyAction(s, data, { type: 'place', machine, x, y: 1, dir: 0 }).ok).toBe(true);
    }
    return s;
  }

  it('uses only measured ticks and waits for a 30-second sample before flagging a busy machine', () => {
    const s = openLine();
    const e = getEntity(s, 1, 1)!;
    for (const tick of [1, 100, 299]) {
      stepMany(s, data, tick - s.tick);
      expect(e.util).toBe(1);
      expect(kpis(s, data).bottleneckId).toBeNull();
    }
    stepMany(s, data, 1);
    expect(kpis(s, data).bottleneckId).toBe(e.id);
    const restored = deserialize(serialize(s));
    for (const state of [s, restored]) {
      applyAction(state, data, { type: 'setPower', x: 1, y: 1, on: false });
      stepMany(state, data, 300);
      const decay = (1 - 1 / 300) ** 300;
      expect(getEntity(state, 1, 1)!.util).toBeCloseTo(decay / (1 + decay), 10);
    }
    expect(serialize(restored)).toBe(serialize(s));
  });

  it('corrects startup bias once when loading a legacy average and handles unknown observation times', () => {
    const s = openLine();
    stepMany(s, data, 100);
    const e = getEntity(s, 1, 1)!;
    delete e.utilWeight;
    e.util = 1 - (1 - 1 / 300) ** 100;
    const restored = deserialize(serialize(s));
    expect(getEntity(restored, 1, 1)!.util).toBeCloseTo(1, 10);
    expect(deserialize(serialize(restored))).toEqual(restored);
    delete e.times;
    const old = deserialize(serialize(s));
    stepMany(old, data, 1);
    expect(getEntity(old, 1, 1)!.util).toBe(1);
    expect(kpis(old, data).bottleneckId).toBeNull();
  });
});
