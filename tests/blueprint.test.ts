import { describe, expect, it } from 'vitest';
import { copyBlueprint, pasteBlueprint } from '../src/client/blueprint';
import { DEFAULT_DATA as d, STARTER_MAP, applyAction, createGame, getEntity, serialize, type Action } from '../src/engine';

function fixture() {
  const s = createGame(STARTER_MAP, 7, { openMap: true, machineCosts: { conveyor: 12 } });
  s.cash = 4000;
  s.researched.push('welding', 'woodworking', 'rods_bolts');
  const act = (a: Action) => expect(applyAction(s, d, a)).toEqual({ ok: true });
  act({ type: 'place', machine: 'conveyor', x: 1, y: 2, dir: 3 });
  act({ type: 'place', machine: 'assembly_bench', x: 2, y: 2, dir: 2 });
  act({ type: 'setRecipe', x: 2, y: 2, recipe: 'assemble_chair' });
  act({ type: 'setBufferCap', x: 2, y: 2, cap: 7 });
  act({ type: 'setOutputs', x: 2, y: 2, sides: 5 });
  act({ type: 'upgrade', x: 2, y: 2 });
  act({ type: 'place', machine: 'rod_drawer', x: 6, y: 2, dir: 1 });
  getEntity(s, 2, 2)!.outBuf.push({ item: 'chair', birth: 0 });
  const plan = copyBlueprint(s, d, Object.values(s.entities));
  return { s, plan, act };
}

describe('free play blueprints', () => {
  it('copies configured level-one equipment, preserving spacing, orientation and occupied cells', () => {
    const { s, plan } = fixture();
    const cash = s.cash, build = s.stats.buildCost;
    expect(plan.cost).toBe(12 + 250 + 150);
    expect(pasteBlueprint(s, d, plan, { x: 1, y: 9 })).toEqual({ ok: true });
    expect(s.cash).toBe(cash - plan.cost);
    expect(s.stats.buildCost).toBe(build + plan.cost);
    expect(getEntity(s, 1, 9)).toMatchObject({ type: 'conveyor', dir: 3, belt: null });
    expect(getEntity(s, 4, 11)).toMatchObject({ level: 1, spent: 250, recipe: 'assemble_chair', dir: 2, bufferCap: 7, outSides: 5, outBuf: [] });
    expect(getEntity(s, 2, 2)!.outBuf).toHaveLength(1);
    expect(getEntity(s, 5, 9)).toBeUndefined();
    expect(getEntity(s, 6, 11)).toMatchObject({ type: 'rod_drawer', dir: 1 });
  });

  it.each(['occupied','locked','funds','research','recipe','bounds','deposit'])('rolls back the entire batch on %s failure', failure => {
    const { s, plan, act } = fixture();
    if (failure === 'occupied') act({ type: 'place', machine: 'conveyor', x: 6, y: 11, dir: 0 });
    if (failure === 'locked') s.locked[11 * s.width + 6] = true;
    if (failure === 'funds') s.cash = plan.cost - 1;
    if (failure === 'research') s.researched = ['welding', 'woodworking'];
    if (failure === 'recipe') s.researched = ['welding', 'rods_bolts'];
    if (failure === 'deposit') plan.pieces[2].type = 'extractor';
    const before = serialize(s);
    expect(pasteBlueprint(s, d, plan, { x: failure === 'bounds' ? 25 : 1, y: 9 }).ok).toBe(false);
    expect(serialize(s)).toBe(before);
  });

  it('copies routing and supply settings without cloning goods or in-flight progress', () => {
    const s = createGame(STARTER_MAP, 1, { advanced: true, openMap: true });
    const act = (a: Action) => expect(applyAction(s, d, a).ok).toBe(true);
    act({ type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 });
    act({ type: 'setRate', x: 1, y: 2, perMin: 23 });
    act({ type: 'setSupply', id: getEntity(s, 1, 2)!.id, x: 1, y: 2, cards: 4, express: false });
    act({ type: 'place', machine: 'splitter', x: 3, y: 2, dir: 1 });
    act({ type: 'setRoute', x: 3, y: 2, mode: 'filter', filter: 'steel_sheet' });
    getEntity(s, 1, 2)!.progress = 8;
    const plan = copyBlueprint(s, d, Object.values(s.entities));
    expect(pasteBlueprint(s, d, plan, { x: 1, y: 10 }).ok).toBe(true);
    expect(getEntity(s, 1, 10)).toMatchObject({ rateLimit: 23, kanbanCards: 4, progress: 0 });
    expect(getEntity(s, 3, 10)).toMatchObject({ mode: 'filter', filter: 'steel_sheet', dir: 1 });
  });
});
