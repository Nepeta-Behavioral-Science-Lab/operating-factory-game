import { expect, test } from '@playwright/test';
import { STARTER_MAP, DEFAULT_DATA, createGame, serialize, applyAction } from '../src/engine';

test('copy a line, reject an overlap and build a fresh copy in free play', async ({ page }) => {
  const s = createGame(STARTER_MAP, 7, { openMap: true });
  for (const x of [4, 5]) {
    expect(applyAction(s, DEFAULT_DATA, { type: 'place', machine: 'conveyor', x, y: 9, dir: 0 }).ok).toBe(true);
  }
  await page.addInitScript(raw => {
    localStorage.setItem('factory-ops-save-v2', raw);
    localStorage.setItem('factory-ops-lang', 'en');
  }, serialize(s));
  await page.goto('/');
  await page.locator('[data-menu=continue]').click();
  await page.keyboard.press('0');
  await page.locator('#btn-blueprint').click();
  const box = (await page.locator('#board').boundingBox())!;
  const cell = Math.max(6, Math.floor(Math.min(box.width / STARTER_MAP.width, box.height / STARTER_MAP.height)));
  const move = (x: number, y: number) => page.mouse.move(
    box.x + box.width / 2 + (x + 0.5 - STARTER_MAP.width / 2) * cell,
    box.y + box.height / 2 + (y + 0.5 - STARTER_MAP.height / 2) * cell);
  const click = async (x: number, y: number) => {
    await move(x, y);
    await page.mouse.down();
    await page.mouse.up();
  };
  await move(4, 9);
  await page.mouse.down();
  await move(5, 9);
  await page.mouse.up();
  await expect(page.locator('#sell-bar')).toContainText('$10');
  await click(3, 9);
  await page.locator('[data-sell=paste]').click();
  await expect(page.locator('#toast')).toContainText('occupied');
  await click(4, 12);
  await page.locator('[data-sell=paste]').click();
  await expect(page.locator('#toast')).toContainText('Layout built');
  await page.keyboard.press('Escape');
  await expect(page.locator('#btn-blueprint')).toHaveAttribute('aria-pressed', 'false');
  await click(5, 12);
  await expect(page.locator('#inspector')).toContainText('Conveyor');
});
