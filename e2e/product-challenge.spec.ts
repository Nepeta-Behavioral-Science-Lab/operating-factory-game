import { expect, test } from '@playwright/test';
import { DEFAULT_DATA, LEVELS, createLevelGame, serialize } from '../src/engine';
import { deliveryItems } from '../src/shared/protocol';

test('host can set a common target, enforce ROI and tier limits, then switch scoring cleanly', async ({ page }) => {
  await page.route('**/api/campaigns', r => r.fulfill({ status: 400, json: { error: 'Testing setup' } }));
  await page.goto('/');
  await page.locator('[data-menu="host-game"]').click();
  const form = page.locator('[data-form=host]');
  const field = (name: string) => form.locator('[name=' + name + ']');
  const submit = async () => {
    const response = page.waitForResponse('**/api/campaigns');
    await form.locator('[type=submit]').click();
    return (await response).request().postDataJSON();
  };
  await field('eventSize').selectOption('campaign');
  await expect(field('challengeEnabled')).toBeHidden();
  for (const scoring of ['wip', 'lead', 'investment', 'balanced']) {
    await field('scoring').selectOption(scoring);
    await expect(field('challengeEnabled')).toBeHidden();
    await expect(field('challengeItem')).toBeEnabled();
    await expect(form.locator('[data-scoring-rule]')).toContainText('entire factory');
  }
  await field('maxTier').selectOption('1');
  const enabled = await field('challengeItem').locator('option:enabled').evaluateAll(opts => opts.map(o => (o as HTMLOptionElement).value));
  expect(enabled).toEqual(deliveryItems(1, true));
  await field('scoring').selectOption('roi');
  await expect(field('challengeItem')).toBeDisabled();
  await field('challengeEnabled').check();
  await field('challengeQuantity').fill('9');
  expect(await field('challengeQuantity').evaluate(el => (el as HTMLInputElement).validity.rangeUnderflow)).toBe(true);
  await field('challengeQuantity').fill('14');
  await field('challengeQuality').fill('0');
  await field('challengeItem').selectOption(enabled[0]);
  await form.locator('.scenario-fields > summary').click();
  await field('capitalBudget').fill('2400');
  expect(await submit()).toMatchObject({ scoring: 'roi', challenge: { item: enabled[0], quantity: 14, minQuality: 0 }, scenario: { capitalBudget: 2400 } });
  await field('scoring').selectOption('profit');
  await expect(field('challengeItem')).toBeDisabled();
  expect(await submit()).not.toHaveProperty('challenge');
});

test('replacement preserves a product target and capital budget in Traditional Chinese', async ({ page }) => {
  const challenge = { item: 'steel_sheet', quantity: 25, minQuality: 92 };
  await page.addInitScript(() => localStorage.setItem('factory-ops-lang', 'zh'));
  await page.route('**/api/rooms', r => r.fulfill({ json: { code: 'ABC234', hostKey: 'test' } }));
  await page.routeWebSocket(/\/ws\?/, ws => {
    const room = { code: 'ABC234', title: 'Class', status: 'cancelled', teamSize: 1, durationSec: 600, playerCount: 0,
      scoring: 'operating', challenge, startTier: 1, maxTier: 3, scenario: { capitalBudget: 3100 } };
    ws.send(JSON.stringify({ t: 'room', room, serverTime: Date.now() }));
  });
  await page.goto('/');
  await page.locator('[data-menu="host-game"]').click();
  await page.locator('[data-form=host] [type=submit]').click();
  await expect(page.locator('.host-status .brief')).toContainText('交貨良率須達 92%');
  await page.locator('[data-menu=host-replace]').click();
  await expect(page.locator('[name=challengeEnabled]')).toBeChecked();
  await expect(page.locator('[name=challengeItem]')).toHaveValue('steel_sheet');
  await expect(page.locator('[name=challengeQuantity]')).toHaveValue('25');
  await expect(page.locator('[name=challengeQuality]')).toHaveValue('92');
  await expect(page.locator('[name=capitalBudget]')).toHaveValue('3100');
});

test('a competitor sees their budget, progress and lead time units', async ({ page }) => {
  const s = createLevelGame(LEVELS[3], DEFAULT_DATA);
  s.stats.capitalSpent = 150;
  await page.addInitScript(() => localStorage.setItem('factory-ops-seat', JSON.stringify({ code: 'ABC234', playerId: 'p1', token: 'test', name: 'Test' })));
  await page.routeWebSocket(/\/ws\?/, ws => {
    const serverTime = Date.now();
    const room = { code: 'ABC234', title: 'Class', status: 'running', teamSize: 1, durationSec: 600, startedAt: serverTime,
      playerCount: 1, scoring: 'lead', scenario: { capitalBudget: 800 }, challenge: { item: 'steel_sheet', quantity: 10, minQuality: 95 } };
    const you = { id: 'p1', name: 'Test', rank: 1, manufacturedSold: 12, qualityPct: 100, score: 7.5 };
    ws.send(JSON.stringify({ t: 'room', room, serverTime }));
    ws.send(JSON.stringify({ t: 'snapshot', state: serialize(s), serverTime }));
    ws.send(JSON.stringify({ t: 'board', final: false, rows: [you], you, total: 1, serverTime }));
  });
  await page.goto('/');
  await page.locator('[data-menu="join-game"]').click();
  await page.locator('[data-menu="rejoin"]').click();
  const goal = page.locator('#level-panel .goal');
  await expect(goal).toContainText('$650');
  await expect(goal).toContainText('12 / 10 · 100.00% / 95%');
  await expect(goal).toContainText('7.500 s');
});
