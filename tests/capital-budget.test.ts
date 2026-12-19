import { expect, it } from 'vitest';
import { copyBlueprint, pasteBlueprint } from '../src/client/blueprint';
import {
  DEFAULT_DATA as data, LEVELS, SIX_SIGMA_RP, STARTER_MAP, applyAction, createGame, createLevelGame,
  deserialize, serialize, zonePrice, type Action, type GameState,
} from '../src/engine';

const position = { x: 6, y: 2 };
const roller = { type: 'place', machine: 'roller', ...position, dir: 0 } as const;
const exceeded = { ok: false, error: 'Capital budget exceeded.' };
const act = (s: GameState, a: Action) => expect(applyAction(s, data, a)).toEqual({ ok: true });

function reject(s: GameState, a: Action, error = exceeded) {
  const before = serialize(s);
  expect(applyAction(s, data, a)).toEqual(error);
  expect(serialize(s)).toBe(before);
}

it('keeps gross capital separate from net costs through resale, reload and undo', () => {
  const s = createGame(STARTER_MAP, 1, { openMap: true, machineCosts: { roller: 100 }, capitalBudget: 100 });
  act(s, roller);
  act(s, { type: 'remove', ...position });
  expect(s.stats.buildCost).toBeLessThan(100);
  expect(s.stats.capitalSpent).toBe(100);
  const restored = deserialize(serialize(s));
  reject(restored, roller);
  act(restored, { type: 'undoSell' });
  expect(restored.stats).toMatchObject({ buildCost: 100, capitalSpent: 100 });
  act(restored, { type: 'sell', ...position, w: 2, h: 2 });
  reject(restored, roller);
});

it('checks upgrades and Six Sigma before consuming money, research points or budget', () => {
  const s = createGame(STARTER_MAP, 1, { openMap: true, machineCosts: { roller: 10 }, capitalBudget: 109, defectRate: 0.05 });
  act(s, roller);
  const upgrade = { type: 'upgrade', ...position } as const;
  const project = { type: 'sixSigma', ...position } as const;
  for (let i = 0; i < 3; i++) act(s, upgrade);
  reject(s, upgrade);
  s.rules.capitalBudget = 159;
  act(s, upgrade);
  expect(s.stats.capitalSpent).toBe(110);
  s.rp = SIX_SIGMA_RP;
  reject(s, project);
  s.rules.capitalBudget = 160;
  s.rp--;
  reject(s, project, { ok: false, error: 'Not enough research points.' });
  s.rp++;
  act(s, project);
  expect(s.rp).toBe(0);
  expect(s.stats).toMatchObject({ buildCost: 160, capitalSpent: 160 });
});

it('charges actual escalated land prices and leaves rejected areas locked', () => {
  const s = createGame(STARTER_MAP, 1);
  s.cash = 1e6;
  const [first, second] = s.zones.filter(z => z.id.startsWith('f1-'));
  act(s, { type: 'buyZone', zone: first.id });
  const total = first.price + zonePrice(s, second);
  expect(total).toBeGreaterThan(first.price + second.price);
  s.rules.capitalBudget = total - 1;
  reject(s, { type: 'buyZone', zone: second.id });
  s.rules.capitalBudget = total;
  act(s, { type: 'buyZone', zone: second.id });
  expect(s.stats.capitalSpent).toBe(total);
});

it('rejects an entire blueprint when only the first piece fits the remaining budget', () => {
  const s = createGame(STARTER_MAP, 1, { openMap: true, capitalBudget: 15, machineCosts: { conveyor: 5 } });
  for (const x of [6, 7]) act(s, { type: 'place', machine: 'conveyor', x, y: 2, dir: 0 });
  const plan = copyBlueprint(s, data, Object.values(s.entities));
  const before = serialize(s);
  expect(pasteBlueprint(s, data, plan, { x: 1, y: 9 })).toEqual(exceeded);
  expect(serialize(s)).toBe(before);
});

it('treats starting equipment as free and respects a zero budget for new equipment', () => {
  const level = LEVELS.find(l => l.setup.length)!;
  const s = createLevelGame({ ...level, rules: { ...level.rules, capitalBudget: 0 } }, data);
  expect(s.stats.capitalSpent).toBe(0);
  expect(Object.keys(s.entities).length).toBeGreaterThan(0);
  reject(createGame(STARTER_MAP, 1, { openMap: true, capitalBudget: 0 }), roller);
});
