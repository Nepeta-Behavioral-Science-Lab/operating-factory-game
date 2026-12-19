import { expect, test, type Page } from '@playwright/test';
import { STARTER_MAP, createGame, serialize } from '../src/engine';

const file = (seed: number) => ({
  name: 'factory.json', mimeType: 'application/json', buffer: Buffer.from(serialize(createGame(STARTER_MAP, seed))),
});
const read = (page: Page, slot: number) => page.evaluate(n =>
  localStorage.getItem('factory-ops-save-v2' + (n === 1 ? '' : '-slot-' + n)), slot);

test('menu preview, resume, switch and end affect only the open slot', async ({ page }) => {
  await page.goto('/');
  await page.locator('#file-import').setInputFiles(file(41));
  await expect(page.locator('#overlay')).toBeHidden();
  await page.locator('#btn-menu').click();
  await page.locator('[data-save-slot]').selectOption('2');
  await expect(page.locator('[data-menu=continue]')).toHaveCount(0);
  await page.locator('[data-menu=resume]').click();
  await page.locator('#btn-menu').click();
  await expect(page.locator('[data-save-slot]')).toHaveValue('1');
  expect(await read(page, 2)).toBeNull();
  await page.locator('[data-save-slot]').selectOption('2');
  await page.locator('[data-menu=new]').click();
  await page.locator('[data-map="riverside-plant"]').click();
  await expect(page.locator('#overlay')).toBeHidden();
  await page.reload();
  await expect(page.locator('[data-save-slot]')).toHaveValue('2');
  expect(JSON.parse((await read(page, 1))!).seed).toBe(41);
  expect(JSON.parse((await read(page, 2))!).mapId).toBe('riverside-plant');
  await page.locator('[data-save-slot]').selectOption('1');
  await page.locator('[data-menu=continue]').click();
  await page.locator('#btn-menu').click();
  await page.locator('[data-save-slot]').selectOption('2');
  await page.locator('[data-menu=ask-end]').click();
  await page.locator('[data-menu=do-end]').click();
  expect(await read(page, 1)).toBeNull();
  expect(JSON.parse((await read(page, 2))!).mapId).toBe('riverside-plant');
});

test('occupied slots require explicit replacement on import and new game', async ({ page }) => {
  await page.goto('/');
  await page.locator('[data-save-slot]').selectOption('3');
  const picker = page.waitForEvent('filechooser');
  await page.locator('[data-menu=import]').click();
  await (await picker).setFiles(file(7));
  await expect(page.locator('#overlay')).toBeHidden();
  await page.locator('#file-import').setInputFiles(file(9));
  await page.locator('[data-menu=resume]').click();
  expect(JSON.parse((await read(page, 3))!).seed).toBe(7);
  await page.locator('#file-import').setInputFiles(file(9));
  await page.locator('[data-import-confirm]').click();
  expect(JSON.parse((await read(page, 3))!).seed).toBe(9);
  await page.locator('#btn-new').click();
  await page.locator(`[data-map="${STARTER_MAP.id}"]`).click();
  await expect(page.locator('[data-menu=new-confirm]')).toBeVisible();
  await page.locator('[data-menu=menu]').click();
  expect(JSON.parse((await read(page, 3))!).seed).toBe(9);
  expect(await read(page, 1)).toBeNull();
});

test('failed autosave prompts before switching to another slot', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'factory-ops-save-v2') throw new DOMException('Full', 'QuotaExceededError');
      write.call(this, key, value);
    };
  });
  await page.locator('[data-menu=new]').click();
  await page.locator(`[data-map="${STARTER_MAP.id}"]`).click();
  await expect(page.locator('#save-warning')).toBeVisible();
  await page.locator('#btn-menu').click();
  await page.locator('[data-save-slot]').selectOption('2');
  await page.locator('[data-menu=new]').click();
  await page.locator(`[data-map="${STARTER_MAP.id}"]`).click();
  await expect(page.locator('[data-export-unsaved]')).toBeVisible();
  expect(await read(page, 2)).toBeNull();
  await page.locator('[data-switch-unsaved]').click();
  await expect(page.locator('#save-warning')).toBeHidden();
  expect(await read(page, 2)).toBeTruthy();
});
