import { describe, expect, it } from 'vitest';
import { RoomCore } from '../server/room-core';
import { DEFAULT_DATA as d, applyAction, demandOf, deserialize, getEntity, machineCost, serialize, step } from '../src/engine';
import { scenarioError, type Scenario } from '../src/shared/protocol';
import { readScenario, scenarioBrief, scenarioFields } from '../src/client/scenario';

const scenario: Scenario = {
  startCash: 777, seed: 0, demand: { steel_sheet: 0 }, machineCosts: { melter: 201 }, mtbfSec: 1, repairSec: 3,
};

function newRoom(settings?: Scenario) {
  return new RoomCore({
    code: 'ABC234', title: 'Class test', hostKey: 'k', mapId: 'starter-workshop', durationSec: 600,
    status: 'lobby', createdAt: 10, startedAt: 0, endedAt: 0, seed: 7, startTier: 2, scenario: settings,
  });
}

describe('custom competition scenarios', () => {
  it('round trips a sparse host form including zero demand and a zero seed', () => {
    const form = new FormData();
    expect(readScenario(form)).toBeUndefined();
    form.set('mtbfSec', '1');
    expect(() => readScenario(form)).toThrow();
    form.set('repairSec', '3');
    form.set('seed', '0');
    form.set('startCash', '777');
    form.set('machineCosts.melter', '201');
    form.set('demand.steel_sheet', '0');
    const settings = readScenario(form);
    expect(settings).toEqual(scenario);
    expect(scenarioFields(settings)).toContain('name="demand.steel_sheet"');
    expect(scenarioBrief(settings)).toContain('$201');
    expect(scenarioError(settings)).toBeNull();
  });

  it('keeps a capital budget distinct from cash and rejects fractional or out-of-range budgets', () => {
    const form = new FormData();
    form.set('capitalBudget', '1000');
    const settings = readScenario(form);
    expect(settings).toEqual({ capitalBudget: 1000 });
    expect(scenarioFields(settings)).toContain('name="capitalBudget"');
    expect(scenarioBrief(settings)).toContain('Capital budget $1000');
    expect(scenarioBrief(settings)).toContain('Resale');
    for (const bad of ['0', '-1', '1.2', '1000000001']) {
      form.set('capitalBudget', bad);
      expect(() => readScenario(form)).toThrow();
    }
  });

  it('overrides tier cash and only processor breakdowns for each factory, even after late admission', () => {
    const room = newRoom(scenario);
    room.join('First', 10);
    room.start(20);
    room.join('Late', 1020);
    expect(room.info(false).scenario).toEqual(scenario);
    expect(room.states.size).toBe(2);
    for (const state of room.states.values()) {
      const s = deserialize(serialize(state));
      expect(s).toMatchObject({ cash: 777, seed: 0, rules: { startTier: 2 } });
      expect(demandOf(s, d, 'steel_sheet')).toBe(0);
      expect(s.rules.breakdowns?.melter).toEqual({ mtbfSec: 1, repairSec: 3 });
      expect(s.rules.breakdowns?.extractor).toBeUndefined();
      expect(applyAction(s, d, { type: 'place', machine: 'melter', x: 3, y: 2, dir: 0 }).ok).toBe(true);
      expect(applyAction(s, d, { type: 'upgrade', x: 3, y: 2 }).ok).toBe(true);
      expect(s.cash).toBe(375);
      expect(s.stats.buildCost).toBe(402);
      expect(getEntity(s, 3, 2)?.spent).toBe(402);
      expect(applyAction(s, d, { type: 'upgrade', x: 3, y: 2 }).ok).toBe(false);
    }
    const other = newRoom();
    other.join('Normal', 10);
    other.start(20);
    const normal = [...other.states.values()][0];
    expect(normal.cash).toBe(6000);
    expect(machineCost(normal, d.machines.melter)).toBe(100);
    expect(demandOf(normal, d, 'steel_sheet')).toBe(30);
    expect(normal.rules.breakdowns).toBeUndefined();
  });

  it('reproduces random failures and exact repairs for identical layouts', () => {
    const room = newRoom(scenario);
    room.join('A', 10);
    room.join('B', 10);
    room.start(20);
    const histories = [...room.states.values()].map(s => {
      applyAction(s, d, { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 });
      applyAction(s, d, { type: 'place', machine: 'melter', x: 3, y: 2, dir: 0 });
      const statuses = [];
      for (let n = 0; n < 200; n++) {
        step(s, d);
        statuses.push(getEntity(s, 3, 2)!.status);
      }
      return statuses;
    });
    expect(histories[0]).toEqual(histories[1]);
    const first = histories[0].indexOf('broken');
    expect(first).toBeGreaterThan(0);
    expect(histories[0].slice(first, first + 30)).toEqual(Array(30).fill('broken'));
    expect(histories[0][first + 30]).not.toBe('broken');
  });
});
