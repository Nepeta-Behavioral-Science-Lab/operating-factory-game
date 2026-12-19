import { expect, test } from '@playwright/test';
import { STARTER_MAP, DEFAULT_DATA, createGame, serialize, applyAction, stepMany, startAtTier } from '../src/engine';

test('advanced free play is optional and exposes controls for shipping and release limits', async({page})=>{
  await page.goto('/');
  await page.locator('[data-menu="new"]').click();
  const option=page.locator('[name=advanced]');
  await expect(option).not.toBeChecked();
  await option.check();
  await page.locator('[data-defect-rate]').first().click();
  await expect(option).toBeChecked();
  await page.locator(`[data-map="${STARTER_MAP.id}"]`).click();
  await page.locator('#advanced-open').click();
  await page.locator('#ops form:has([value=stock]) button').click();
  await expect(page.locator('#ops form:has([value=stock]) button')).toBeDisabled();
  await page.locator('#ops [data-tab=supply]').click();
  const limit=page.locator('#ops form:has([name=cap])');
  await limit.locator('[name=cap]').fill('7');
  await limit.locator('button').click();
  await page.locator('#ops [data-refresh]').click();
  await expect(limit.locator('[name=cap]')).toHaveValue('7');
});

test('assigning operators and maintaining a machine work on a saved factory', async({page})=>{
  const s=createGame(STARTER_MAP,7,{advanced:true,openMap:true});
  expect(applyAction(s,DEFAULT_DATA,{type:'place',machine:'melter',x:3,y:2,dir:0}).ok).toBe(true);
  await page.addInitScript(raw=>localStorage.setItem('factory-ops-save-v2',raw),serialize(s));
  await page.goto('/');
  await page.locator('[data-menu=continue]').click();
  await page.locator('#advanced-open').click();
  await page.locator('#ops [data-tab=staff]').click();
  const operator=page.locator('#ops [data-staff] button');
  await operator.click();
  await expect(operator).toHaveText('Assign');
  await operator.click();
  await expect(operator).toHaveText('Release');
  await page.locator('#ops [data-tab=service]').click();
  await page.locator('#ops [data-service] button').click();
  await expect(page.locator('#ops [data-service] button')).toBeDisabled();
});

test('a blocked sawmill holds three planks on one production card', async ({page}) => {
  const s = startAtTier(createGame(STARTER_MAP, 1, { openMap:true, advanced:true }), DEFAULT_DATA, 2);
  for (const [machine,x] of [['extractor',26], ['sawmill',23]] as const) {
    expect(applyAction(s,DEFAULT_DATA,{type:'place',machine,x,y:8,dir:2}).ok).toBe(true);
  }
  applyAction(s,DEFAULT_DATA,{type:'setConwip',cap:1});
  stepMany(s,DEFAULT_DATA,80);
  await page.addInitScript(raw=>localStorage.setItem('factory-ops-save-v2',raw), serialize(s));
  await page.goto('/');
  await page.locator('[data-menu=continue]').click();
  await page.locator('#advanced-open').click();
  await page.locator('#ops [data-tab=supply]').click();
  await expect(page.locator('#ops')).toContainText('Cards in production 1 + In transit 0 = 1');
  await expect(page.locator('#ops')).toContainText('Physical WIP (pieces or active batches) · 3');
});
