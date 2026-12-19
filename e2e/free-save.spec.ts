import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { STARTER_MAP, createGame, serialize } from '../src/engine';

const key = 'factory-ops-save-v2';
const legacyKey = 'factory-ops-save-v1';

for (const [name, raw] of [
  ['truncated', '{"version":1,'],
  ['unsupported', '{"version":2}'],
  ['empty', ''],
  ['incomplete', JSON.stringify({ ...createGame(STARTER_MAP), entities: null })],
]) {
  test('Continue preserves saved data until replacement is confirmed (' + name + ')', async ({ page }) => {
    await page.addInitScript(([key, raw]) => localStorage.setItem(key, raw), [key, raw]);
    await page.clock.install();
    await page.goto('/');
    await page.locator('[data-menu="continue"]').click();
    await page.clock.fastForward(11000);
    const stored = () => page.evaluate(key => localStorage.getItem(key), key);
    expect((await stored()) === raw).toBe(true);
    const download = page.waitForEvent('download');
    await page.locator('[data-recover-save]').click();
    expect(await readFile(await (await download).path(), 'utf8')).toBe(raw);
    await page.locator('[data-menu="menu"]').click();
    await page.locator('[data-menu="new"]').click();
    await page.locator(`[data-map="${STARTER_MAP.id}"]`).click();
    expect((await stored()) === raw).toBe(true);
    await page.locator('[data-menu="new-confirm"]').click();
    expect(JSON.parse((await stored())!).mapId).toBe(STARTER_MAP.id);
  });
}

test('Continue still loads a valid legacy save', async ({ page }) => {
  const raw = serialize(createGame(STARTER_MAP, 42));
  await page.addInitScript(([k, value]) => localStorage.setItem(k, value), [legacyKey, raw]);
  await page.goto('/');
  await page.locator('[data-menu="continue"]').click();
  await expect(page.locator('#overlay')).toBeHidden();
  expect(await page.evaluate(k => JSON.parse(localStorage.getItem(k)!).seed, key)).toBe(42);
});

test('a failed autosave leaves export available and warns the player', async ({ page }) => {
  await page.addInitScript(key => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, value) {
      if (k === key) throw new DOMException('Storage full', 'QuotaExceededError');
      write.call(this, k, value);
    };
  }, key);
  await page.goto('/');
  await page.locator('[data-menu="new"]').click();
  await page.locator(`[data-map="${STARTER_MAP.id}"]`).click();
  await expect(page.locator('#save-warning')).toBeVisible();
  await expect(page.locator('#btn-export')).toBeEnabled();
});
