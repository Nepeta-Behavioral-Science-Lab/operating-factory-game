import { describe, expect, it } from 'vitest';
import { DEFAULT_DATA, applyAction, createGame, deserialize, getEntity, serialize, stepMany, type MapDef } from '../src/engine';

const data = DEFAULT_DATA;
const map: MapDef = {
  id: 'running-cost-test', name: 'Running cost test', width: 12, height: 8, startCash: 5000,
  deposits: [0, 1].flatMap((dx) => [0, 1].map((dy) => ({ x: 1 + dx, y: 1 + dy, item: 'steel_scrap' }))),
  blocked: [],
};

describe('running cost', () => {
  it('costs nothing while a machine stands unused', () => {
    expect(data.idleCostShare).toBe(0);
    const s = createGame(map, 1, {});
    applyAction(s, data, { type: 'place', machine: 'final_line', x: 4, y: 4, dir: 0 });
    applyAction(s, data, { type: 'place', machine: 'melter', x: 1, y: 5, dir: 0 });
    const cash = s.cash;
    stepMany(s, data, 600);
    expect(s.stats.runningCost).toBe(0);
    expect(s.cash).toBe(cash);
  });

  it('charges only the idle share for a machine that stands unused', () => {
    const share = { ...data, idleCostShare: 0.2 };
    const s = createGame(map, 1, {});
    expect(applyAction(s, share, { type: 'place', machine: 'melter', x: 6, y: 4, dir: 0 }).ok).toBe(true);
    const cash = s.cash;
    stepMany(s, share, 60 * data.tickRate); // one minute
    const full = data.machines.melter.runCostPerMin;
    expect(s.stats.runningCost).toBeCloseTo(full * 0.2, 5);
    expect(cash - s.cash).toBeCloseTo(full * 0.2, 5);
  });

  it('charges the full rate on ticks a machine works', () => {
    const s = createGame(map, 1, {});
    applyAction(s, data, { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 });
    for (let x = 3; x < 11; x++) applyAction(s, data, { type: 'place', machine: 'conveyor', x, y: 1, dir: 0 });
    stepMany(s, data, 10); // the extractor is mining throughout
    expect(s.stats.runningCost).toBeCloseTo((data.machines.extractor.runCostPerMin * 10) / (60 * data.tickRate), 5);
  });

  it('a switched-off machine does not work and costs nothing, and the state survives a save', () => {
    const s = createGame(map, 1, {});
    applyAction(s, data, { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 });
    for (let x = 3; x < 11; x++) applyAction(s, data, { type: 'place', machine: 'conveyor', x, y: 1, dir: 0 });
    expect(applyAction(s, data, { type: 'setPower', x: 1, y: 1, on: false }).ok).toBe(true);
    stepMany(s, data, 300);
    const e = getEntity(s, 1, 1)!;
    expect(e.status).toBe('off');
    expect(s.stats.runningCost).toBe(0);
    expect(s.stats.materialCost).toBe(0);
    const back = deserialize(serialize(s));
    expect(getEntity(back, 1, 1)!.off).toBe(true);
    expect(applyAction(s, data, { type: 'setPower', x: 1, y: 1, on: true }).ok).toBe(true);
    stepMany(s, data, 10);
    expect(s.stats.runningCost).toBeGreaterThan(0);
    expect(getEntity(s, 1, 1)!.status).not.toBe('off');
  });

  it('a switched-off lab pays no fee and makes no research points', () => {
    const s = createGame(map, 1, {});
    s.milestones.push('first_customers');
    expect(applyAction(s, data, { type: 'place', machine: 'research_lab', x: 6, y: 4, dir: 0 }).ok).toBe(true);
    applyAction(s, data, { type: 'setPower', x: 6, y: 4, on: false });
    const cash = s.cash;
    stepMany(s, data, 600);
    expect(s.cash).toBe(cash);
    expect(s.rp).toBe(0);
  });

  it('a working machine costs 0.5% of its price per minute, in steps of $0.50 (at least $0.50)', () => {
    for (const m of Object.values(data.machines)) {
      if (m.kind === 'lab' || m.runCostPerMin === 0) continue;
      expect(m.runCostPerMin, m.id).toBe(Math.max(0.5, Math.floor(m.cost * 0.005 * 2 + 0.5) / 2));
    }
  });

  it('belts, splitters and sales docks have no switch', () => {
    const s = createGame(map, 1, {});
    applyAction(s, data, { type: 'place', machine: 'conveyor', x: 6, y: 6, dir: 0 });
    expect(applyAction(s, data, { type: 'setPower', x: 6, y: 6, on: false }).ok).toBe(false);
  });
});
