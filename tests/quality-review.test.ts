import { expect, it, vi } from 'vitest';
import { RoomCore, studentRows } from '../server/room-core';
import {
  DEFAULT_DATA as data, SIX_SIGMA_RP, STARTER_MAP, applyAction, applyPreparationAction,
  createGame, deserialize, getEntity, serialize, stepMany, type Action,
} from '../src/engine';
import { qualityReview } from '../src/client/quality-review';
import { getLang, setLang } from '../src/client/i18n';

it('tracks inspector capital at scenario prices with preparation corrections and production resale', () => {
  const s = createGame(STARTER_MAP, 7, { allowed: ['inspector'], machineCosts: { inspector: 135 }, openMap: true });
  const position = { x: 7, y: 2 };
  const prep = (action: Action) => expect(applyPreparationAction(s, data, action).ok).toBe(true);
  const place = { type: 'place', machine: 'inspector', dir: 0, ...position } as const;
  prep(place);
  const q = s.stats.qualityCosts!;
  expect(q.inspectorCapital).toBe(135);
  prep({ type: 'upgrade', ...position });
  expect(q.inspectorCapital).toBeGreaterThan(135);
  expect(q.inspectorCapital).toBe(s.stats.capitalSpent);
  prep({ type: 'sell', ...position, w: 1, h: 1 });
  expect(q.inspectorCapital).toBe(0);
  prep(place);
  s.rules.capitalBudget = 135;
  expect(applyAction(s, data, { type: 'upgrade', ...position }).ok).toBe(false);
  expect(applyAction(s, data, { type: 'remove', ...position }).ok).toBe(true);
  expect(q.inspectorCapital).toBe(135);
  expect(applyAction(s, data, { type: 'undoSell' }).ok).toBe(true);
  expect(q.inspectorCapital).toBe(135);
  expect(s.stats.capitalSpent).toBe(135);
  const incomplete = JSON.parse(serialize(s));
  delete incomplete.stats.qualityCosts.inspectorCapital;
  expect(deserialize(JSON.stringify(incomplete)).stats.qualityCosts).toBeUndefined();
});

it('counts only a successful dedicated Six Sigma project as prevention', () => {
  const s = createGame(STARTER_MAP, 7, { defectRate: 0.05, openMap: true });
  s.cash = 100000;
  const pos = { x: 5, y: 2 };
  const act = (a: Action) => applyAction(s, data, a).ok;
  expect(act({ type: 'place', machine: 'roller', dir: 0, ...pos })).toBe(true);
  for (let i = 1; i < data.maxLevel; i++) expect(act({ type: 'upgrade', ...pos })).toBe(true);
  const sigma = { type: 'sixSigma', ...pos } as const;
  expect(act(sigma)).toBe(false);
  expect(s.stats.qualityCosts!.sixSigma).toBe(0);
  const before = s.cash;
  s.rp = SIX_SIGMA_RP;
  expect(act(sigma)).toBe(true);
  expect(act(sigma)).toBe(false);
  expect(act({ type: 'remove', ...pos })).toBe(true);
  expect(act({ type: 'undoSell' })).toBe(true);
  expect(deserialize(serialize(s)).stats.qualityCosts).toMatchObject({
    sixSigma: before - s.cash, researchPoints: SIX_SIGMA_RP, inspectorCapital: 0,
  });
});

function play(inspect: boolean, legacy = false) {
  const now = 1_000_000;
  const room = new RoomCore({
    code: 'TEST12', title: 'Quality', hostKey: 'test', mapId: 'starter-workshop', durationSec: 600,
    status: 'lobby', createdAt: now, startedAt: 0, endedAt: 0, seed: 7, startTier: 2, defectRate: 0.05,
    scenario: { advanced: true, startCash: 2000 },
  });
  const user = room.join('A', now);
  if (!user.ok) throw new Error(user.error);
  const id = user.player.id;
  room.start(now);
  ['extractor', 'melter', 'roller', ...(inspect ? ['inspector'] : []), 'sales_dock'].forEach((machine, i) => {
    expect(room.act(id, { type: 'place', machine, x: i === 4 ? 8 : 1 + 2 * i, y: 2, dir: 0 }, 0, now).ok).toBe(true);
  });
  room.advanceAll(now + 300_000);
  const s = room.states.get(id)!;
  if (legacy) delete s.stats.qualityCosts;
  room.states.set(id, deserialize(serialize(s)));
  expect(qualityReview(room.leaderboard()[0])).toBe('');
  room.end(now + 600_000);
  const row = room.leaderboard()[0];
  expect(qualityReview(studentRows([row], false)[0])).toBe('');
  return { row, state: room.states.get(id)! };
}

it('measures inspection running costs from billable ticks only and keeps rejects separate from customer returns', () => {
  const { row, state } = play(true);
  const q = row.debrief!.quality!;
  const inspector = getEntity(state, 7, 2)!;
  const working = inspector.times!.working!;
  expect(working).toBeGreaterThan(0);
  expect(q.spending!.inspectorRunning).toBeCloseTo(working * data.machines.inspector.runCostPerMin / (60 * data.tickRate), 8);
  expect(q.spending!.inspectorRunning).toBeLessThan(row.costs!.runningCost);
  expect(row.defectsReturned).toBe(0);
  expect(q.defectsScrapped).toBeGreaterThan(0);
  expect(row.defectsCaught).toBeGreaterThan(0);
  expect(q.defectsScrapped + row.defectsCaught).toBe(row.costs!.scrapped);
  const uninspected = play(false).row;
  expect(uninspected.defectsReturned).toBeGreaterThan(0);
  expect(uninspected.costs!.returnsCost).toBe(uninspected.defectsReturned * 1.5 * data.items.steel_sheet.price);
  expect(qualityReview(uninspected)).toContain('$' + uninspected.costs!.returnsCost.toFixed(2));
  expect(applyAction(state, data, { type: 'setPower', x: 7, y: 2, on: false }).ok).toBe(true);
  stepMany(state, data, 600);
  expect(state.stats.qualityCosts!.inspectorRunning).toBe(q.spending!.inspectorRunning);
});

it('shows incomplete spending as unknown in both languages, preserving known failure counts', () => {
  const { row } = play(true, true);
  expect(row.debrief!.quality!.spending).toBeUndefined();
  expect(row.defectsCaught).toBeGreaterThan(0);
  const previous = getLang();
  vi.stubGlobal('document', { documentElement: {} });
  try {
    setLang('en');
    expect(qualityReview(row)).toContain('This save lacks a complete spending history.');
    setLang('zh');
    expect(qualityReview(row)).toContain('此存檔缺少完整的支出紀錄。');
  } finally {
    setLang(previous);
    vi.unstubAllGlobals();
  }
});
