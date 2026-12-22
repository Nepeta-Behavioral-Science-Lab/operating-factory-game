import { expect, it } from 'vitest';
import { RoomCore } from '../server/room-core';
import { exercises, referenceLine } from '../src/client/competition-presets';
import { challengeError, deliveryItems, scenarioError } from '../src/shared/protocol';

const setup = {
  item: 'steel_sheet', quantity: 160, minQuality: 100, minutes: 10, tier: 1, credit: 0, defects: 0,
};

it('prices the reference line and checks processing capacity for each manufactured target', () => {
  expect(referenceLine(setup)).toEqual({ equipment: 400, capacity: 20, needed: 16, warnings: [] });
  expect(referenceLine({ ...setup, tier: 2 }).capacity).toBe(25);
  expect(referenceLine({ ...setup, quantity: 180 }).warnings.join()).toMatch(/90%/);
  expect(referenceLine({ ...setup, quantity: 200 }).warnings.join()).toMatch(/startup/);
  expect(referenceLine({ ...setup, item: 'copper_wire' }).warnings.join()).toMatch(/research/);
  for (const item of deliveryItems(Infinity, true)) {
    const result = referenceLine({ ...setup, item });
    expect(result.capacity, item).toBeGreaterThan(0);
    expect(Number.isFinite(result.capacity), item).toBe(true);
    expect(result.equipment, item).toBeGreaterThan(0);
  }
});

it('separates capital, purchase cash, credit and initial working capital', () => {
  const scenario = { startCash: 400, capitalBudget: 400 };
  expect(referenceLine({ ...setup, scenario }).warnings).toEqual([expect.stringMatching(/Only \$0.*\$2\.00/)]);
  expect(referenceLine({ ...setup, scenario, credit: 500 }).warnings).toEqual([]);
  const edited = { ...scenario, machineCosts: { roller: 160 } };
  expect(referenceLine({ ...setup, scenario: edited, credit: 500 }).warnings).toEqual([
    expect.stringMatching(/falls short by \$10/), expect.stringMatching(/Starting cash/),
  ]);
});

it('distinguishes the lab requirement from the inspector cost and explains a perfect threshold', () => {
  const first = referenceLine({ ...setup, defects: .05, scenario: { capitalBudget: 520 } });
  expect(first.equipment).toBe(670);
  expect(first.warnings.join()).toMatch(/One eligible return.*quality research.*falls short/);
  expect(referenceLine({ ...setup, defects: .05, minQuality: 95 }).warnings.join()).toMatch(/expected yield/);
  const second = referenceLine({ ...setup, defects: .05, tier: 2, scenario: exercises.quality.scenario });
  expect(second.equipment).toBe(520);
  expect(second.warnings).toHaveLength(1);
});

it.each(Object.entries(exercises))('%s can be played on a simple physical line', (key, exercise) => {
  expect(challengeError(exercise.challenge, exercise.scoring, exercise.maxTier)).toBeNull();
  expect(scenarioError(exercise.scenario)).toBeNull();
  const now = 1000000;
  const room = new RoomCore({
    code: 'TEST12', title: 'Test', hostKey: 'test', mapId: 'starter-workshop',
    status: 'lobby', createdAt: now, startedAt: 0, endedAt: 0, seed: 7, ...exercise,
  });
  const joined = room.join('One', now);
  if (!joined.ok) throw new Error(joined.error);
  const id = joined.player.id;
  expect(room.start(now)).toBeNull();
  const inspect = key === 'quality';
  const machines = ['extractor','melter','roller', ...(inspect ? ['inspector'] : []), 'sales_dock'];
  for (const [i, machine] of machines.entries()) {
    const x = inspect && machine === 'sales_dock' ? 8 : 1 + 2*i;
    expect(room.act(id, { type: 'place', machine, x, y: 2, dir: 0 }, 0, now).ok).toBe(true);
  }
  room.end(now + 720_000);
  const row = room.leaderboard()[0];
  expect(row.rank).toBe(1);
  expect(row.goodSold).toBeGreaterThan(0);
  if (inspect) expect(row.defectsCaught).toBeGreaterThan(0);
});
