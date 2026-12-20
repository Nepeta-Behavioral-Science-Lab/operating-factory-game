import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DATA as data, STARTER_MAP, applyAction, applyPreparationAction, createGame,
  deserialize, getEntity, refundOf, serialize, step, stepMany, type Action, type GameState,
} from '../src/engine';

const place = (machine: string, x: number, y = 2): Action => ({ type: 'place', machine, x, y, dir: 0 });
const plan = (s: GameState, action: Action) => expect(applyPreparationAction(s, data, action)).toEqual({ ok: true });
const remove: Action = { type: 'remove', x: 3, y: 2 };

describe('competition preparation edits', () => {
  it('returns the exact scenario price including upgrades, once per station in a selection', () => {
    const s = createGame(STARTER_MAP, 7, { openMap: true, machineCosts: { melter: 121 }, capitalBudget: 247 });
    const cash = s.cash;
    plan(s, place('melter', 3));
    plan(s, { type: 'upgrade', x: 3, y: 2 });
    plan(s, place('conveyor', 5));
    expect(s.cash).toBe(cash - 247);
    expect(applyPreparationAction(s, data, place('conveyor', 6))).toEqual({ ok: false, error: 'Capital budget exceeded.' });
    plan(s, { type: 'sell', x: 3, y: 2, w: 3, h: 2 });
    expect(s.stats).toMatchObject({ capitalSpent: 0, buildCost: 0, scrapped: 0 });
    expect(s.cash).toBe(cash);
    expect(s.lastSold).toBeNull();
    expect(s.replay?.events.at(-1)?.[3]).toHaveLength(2);
    expect(applyAction(s, data, { type: 'undoSell' }).ok).toBe(false);
    expect(applyPreparationAction(s, data, remove).ok).toBe(false);
    expect(s.cash).toBe(cash);
    plan(s, place('melter', 4));
    expect(s.stats.capitalSpent).toBe(121);
  });

  it('permits a corrected $500 line, with settings preserved before the first production tick', () => {
    const s = createGame(STARTER_MAP, 7, { openMap: true, capitalBudget: 500, defectRate: 0 });
    plan(s, place('roller', 3));
    plan(s, remove);
    ['extractor', 'melter', 'roller', 'sales_dock'].forEach((m, i) => plan(s, place(m, 1 + 2 * i)));
    plan(s, { type: 'upgrade', x: 3, y: 2 });
    plan(s, { type: 'setRate', x: 1, y: 2, perMin: 40 });
    plan(s, { type: 'setPower', x: 1, y: 2, on: false });
    plan(s, { type: 'setPorts', x: 1, y: 2, ports: 1 });
    plan(s, { type: 'setBufferCap', x: 5, y: 2, cap: 1 });
    const loaded = deserialize(serialize(s));
    expect(loaded.tick).toBe(0);
    expect(loaded.stats).toMatchObject({ capitalSpent: 500, buildCost: 500, materialCost: 0, runningCost: 0, wipIntegral: 0 });
    expect(getEntity(loaded, 1, 2)).toMatchObject({ rateLimit: 40, off: true, outPorts: 1 });
    expect(getEntity(loaded, 5, 2)?.bufferCap).toBe(1);
    plan(loaded, { type: 'setPower', x: 1, y: 2, on: true });
    stepMany(loaded, data, 6000);
    expect(loaded.stats.manufacturedSold?.steel_sheet).toBeGreaterThanOrEqual(160);
    const snapshot = serialize(loaded);
    expect(applyPreparationAction(loaded, data, remove)).toEqual({ ok: false, error: 'Preparation has ended.' });
    expect(serialize(loaded)).toBe(snapshot);
  });

  it('retains gross spending and normal resale even on production tick zero', () => {
    const s = createGame(STARTER_MAP, 7, { openMap: true });
    const cash = s.cash;
    plan(s, place('melter', 3));
    const refund = refundOf(data, getEntity(s, 3, 2)!);
    expect(applyAction(s, data, remove).ok).toBe(true);
    expect(s.cash).toBe(cash - 100 + refund);
    expect(s.stats.capitalSpent).toBe(100);
    expect(applyAction(s, data, { type: 'undoSell' }).ok).toBe(true);
    step(s, data);
    expect(applyPreparationAction(s, data, remove).ok).toBe(false);
  });

  it('charges no advanced changeover time for initial configuration and blocks unrelated operations', () => {
    const s = createGame(STARTER_MAP, 7, { openMap: true, advanced: true, allowed: ['assembly_bench'] });
    plan(s, place('assembly_bench', 3));
    const e = getEntity(s, 3, 2)!;
    plan(s, { type: 'setRecipe', x: 3, y: 2, recipe: 'assemble_chair' });
    expect(e.setupTicks).toBeUndefined();
    const blocked: Action[] = [
      { type: 'undoSell' }, { type: 'service', x: 3, y: 2, id: e.id },
      { type: 'buyZone', zone: 'zone' }, { type: 'research', node: 'welding' },
      { type: 'sixSigma', x: 3, y: 2 },
    ];
    e.outBuf.push({ item: 'chair', birth: 0 });
    const initial = serialize(s);
    for (const action of [...blocked, remove]) {
      expect(applyPreparationAction(s, data, action)).toEqual({ ok: false, error: 'Unavailable during preparation.' });
    }
    expect(serialize(s)).toBe(initial);
  });
});
