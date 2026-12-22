import { expect, test } from '@playwright/test';
import { DEFAULT_DATA, LEVELS, createLevelGame, serialize } from '../src/engine';
import { deliveryItems } from '../src/shared/protocol';

for (const [lang, size, api] of [['en', 'classroom', 'rooms'], ['zh', 'campaign', 'campaigns']] as const) {
  test('new ' + size + ' starts with the editable ten-minute steel sheet challenge', async ({ page }) => {
    await page.addInitScript(code => localStorage.setItem('factory-ops-lang', code), lang);
    const path = '**/api/' + api;
    await page.route(path, r => r.fulfill({ status: 400, json: { error: 'Testing setup' } }));
    await page.goto('/');
    await page.locator('[data-menu="host-game"]').click();
    const form = page.locator('[data-form=host]');
    const field = (name: string) => form.locator('[name=' + name + ']');
    const submit = async () => {
      const response = page.waitForResponse(path);
      await form.locator('[type=submit]').click();
      return (await response).request().postDataJSON();
    };
    if (size === 'campaign') await field('eventSize').selectOption(size);
    await expect(field('lockEnrollment')).not.toBeChecked();
    await expect(field('challengeEnabled')).toBeChecked();
    await expect(field('challengeQuantity')).toBeVisible();
    await expect(field('capitalBudget')).toBeVisible();
    const initial = await submit();
    expect(initial).toMatchObject({
      durationMin: 10, preparationSec: 120, scoring: 'efficiency', assistance: 'standard',
      challenge: { item: 'steel_sheet', quantity: 160, minQuality: 100 },
      startTier: 1, maxTier: 1, expansion: false, creditLimit: 0, defectRate: 0,
    });
    expect(initial.scenario).toEqual({ capitalBudget: 500, seed: 7 });
    expect(initial).not.toHaveProperty('mission');

    await field('lockEnrollment').check();
    await field('preparation').fill('0');
    await field('duration').fill('15');
    await field('maxTier').selectOption('2');
    await field('startTier').selectOption('2');
    await field('challengeItem').selectOption('copper_wire');
    await field('challengeQuantity').fill('90');
    await field('challengeQuality').fill('95');
    await field('expansion').check();
    await field('defectRate').selectOption('0.02');
    await field('creditLimit').selectOption('500');
    await field('capitalBudget').fill('');
    await field('seed').fill('');
    const edited = await submit();
    expect(edited).toMatchObject({
      durationMin: 15, preparationSec: 0, lockEnrollment: true, scoring: 'efficiency', challenge: { item: 'copper_wire', quantity: 90, minQuality: 95 },
      startTier: 2, maxTier: 2, expansion: true, creditLimit: 500, defectRate: 0.02,
    });
    expect(edited).not.toHaveProperty('scenario');
    await field('challengeEnabled').uncheck();
    expect(await submit()).not.toHaveProperty('challenge');
  });
}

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
  await field('challengeEnabled').uncheck();
  await field('scoring').selectOption('worth');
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
  await expect(field('capitalBudget')).toBeVisible();
  await field('capitalBudget').fill('2400');
  expect(await submit()).toMatchObject({ scoring: 'roi', challenge: { item: enabled[0], quantity: 14, minQuality: 0 }, scenario: { capitalBudget: 2400, seed: 7 } });
  await field('scoring').selectOption('profit');
  await expect(field('challengeItem')).toBeDisabled();
  expect(await submit()).not.toHaveProperty('challenge');
});

test('replacement preserves a product target and capital budget in Traditional Chinese', async ({ page }) => {
  const challenge = { item: 'steel_sheet', quantity: 25, minQuality: 92 };
  await page.addInitScript(() => localStorage.setItem('factory-ops-lang', 'zh'));
  await page.route('**/api/rooms', r => r.fulfill({ json: { code: 'ABC234', hostKey: 'test' } }));
  await page.routeWebSocket(/\/ws\?/, ws => {
    const room = { code: 'ABC234', title: 'Class', status: 'cancelled', preparationSec: 180, teamSize: 1, durationSec: 600, playerCount: 0,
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
  await expect(page.locator('[name=preparation]')).toHaveValue('3');
  await expect(page.locator('[name=seed]')).toHaveValue('');
});

test('copying an unrestricted room keeps the product target and capital limit off', async ({ page }) => {
  await page.route('**/api/rooms', r => r.fulfill({ json: { code: 'ABC234', hostKey: 'test' } }));
  await page.routeWebSocket(/\/ws\?/, ws => {
    const room = { code: 'ABC234', title: 'Custom', status: 'cancelled', teamSize: 1, durationSec: 1200, playerCount: 0,
      scoring: 'efficiency', expansion: true, startTier: 1, maxTier: 3, creditLimit: 500, defectRate: 0.05 };
    ws.send(JSON.stringify({ t: 'room', room, serverTime: Date.now() }));
  });
  await page.goto('/');
  await page.locator('[data-menu="host-game"]').click();
  await page.locator('[data-form=host] [type=submit]').click();
  await page.locator('[data-menu=host-replace]').click();
  await expect(page.locator('[name=challengeEnabled]')).not.toBeChecked();
  await expect(page.locator('[name=duration]')).toHaveValue('20');
  await expect(page.locator('[name=expansion]')).toBeChecked();
  await expect(page.locator('[name=maxTier]')).toHaveValue('3');
  await expect(page.locator('[name=capitalBudget]')).toHaveValue('');
  await expect(page.locator('[name=seed]')).toHaveValue('');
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
  await expect(goal.locator('.target-gap')).toContainText('Qualified');
});

test('preparation freezes the clock then begins production and disambiguates close scores', async ({page}) => {
  await page.addInitScript(() => localStorage.setItem('factory-ops-seat', JSON.stringify({code:'ABC234',playerId:'p1',token:'test',name:'Test'})));
  const s=createLevelGame(LEVELS[3], DEFAULT_DATA);
  await page.routeWebSocket(/\/ws\?/, ws => {
    const serverTime=Date.now();
    const room={code:'ABC234', title:'Ready',status:'running',teamSize:1,durationSec:600,preparationSec:120,
      startedAt:serverTime+3000,playerCount:2,scoring:'efficiency',scenario:{capitalBudget:500}};
    const rows=[1.62147,1.62115].map((score,i)=>({id:'p'+(i+1),name:'Player '+i,rank:i+1,manufacturedSold:178,score}));
    ws.send(JSON.stringify({t:'room',room,serverTime}));
    ws.send(JSON.stringify({t:'snapshot',state:serialize(s),serverTime}));
    ws.send(JSON.stringify({t:'board',final:false,rows,you:rows[0],total:2,serverTime}));
  });
  await page.goto('/');
  await page.locator('[data-menu="join-game"]').click();
  await page.locator('[data-menu="rejoin"]').click();
  await expect(page.locator('#prep-timer')).toContainText('Preparation');
  await expect(page.locator('#level-panel .prep-note')).toContainText('full refund');
  await expect(page.locator('#level-panel .board')).toContainText('1.6215');
  await expect(page.locator('#level-panel .board')).toContainText('1.6212');
  await expect(page.locator('#prep-timer')).toBeHidden({timeout:7000});
  await expect(page.locator('#level-panel .goal')).toContainText(/10:00|9:59/);
});

test('output weighting requires a target and explains the bonus', async ({page})=>{
  await page.route('**/api/rooms',r=>r.fulfill({status:400,json:{error:'Test'}}));
  await page.goto('/');
  await page.locator('[data-menu=host-game]').click();
  const form=page.locator('[data-form=host]');
  await form.locator('[name=challengeEnabled]').uncheck();
  await form.locator('[name=scoring]').selectOption('weighted');
  await expect(form.locator('[name=challengeQuantity]')).toBeVisible();
  await expect(form.locator('[data-scoring-rule]')).toContainText('10%');
  const sent=page.waitForRequest('**/api/rooms');
  await form.locator('[type=submit]').click();
  expect((await sent).postDataJSON()).toMatchObject({scoring:'weighted',challenge:{quantity:160}});
});
