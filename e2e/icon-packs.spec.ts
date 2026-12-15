// Icon mods: the menu always offers an icon pack picker. Choosing another pack
// redraws the build panel and the board with it, and the choice is kept after a reload.

import { expect, test } from '@playwright/test';
import { DEFAULT_DATA, STARTER_MAP, applyAction, createGame, serialize } from '../src/engine';

const SHOTS = process.env.SHOT_DIR;

for (const lang of ['en', 'zh'] as const) {
  test(`choosing an icon pack from the menu (${lang})`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const s = createGame(STARTER_MAP, 1, {});
    expect(applyAction(s, DEFAULT_DATA, { type: 'place', machine: 'extractor', x: 1, y: 10, dir: 0 }).ok).toBe(true);
    expect(applyAction(s, DEFAULT_DATA, { type: 'place', machine: 'melter', x: 6, y: 10, dir: 0 }).ok).toBe(true);
    for (let x = 3; x < 6; x++) applyAction(s, DEFAULT_DATA, { type: 'place', machine: 'conveyor', x, y: 10, dir: 0 });
    await page.addInitScript(([raw, l]) => {
      if (!sessionStorage.getItem('seeded')) {
        localStorage.setItem('factory-ops-save-v2', raw);
        localStorage.setItem('factory-ops-lang', l);
        sessionStorage.setItem('seeded', '1');
      }
    }, [serialize(s), lang]);
    await page.goto('/');

    // The picker is always in the menu, with Classic chosen by default.
    const picker = page.locator('#overlay select[data-icon-pack]');
    await expect(picker).toBeVisible();
    await expect(picker).toHaveValue('classic');
    const packs = await picker.locator('option').count();
    test.skip(packs < 2, 'Only the classic icon pack is installed, so there is nothing to switch to.');

    // Built asset names carry a content hash, so a different pack means a different address.
    const menuArt = page.locator('#overlay .mode-art img').first();
    const classicArt = await menuArt.getAttribute('src');
    const other = await picker.locator('option').nth(1).getAttribute('value');
    await picker.selectOption(other!);
    await expect(picker).toHaveValue(other!);
    // Menu art comes from the chosen pack at once.
    await expect(menuArt).not.toHaveAttribute('src', classicArt!);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/menu-${lang}.png` });

    await page.locator('#overlay [data-menu="continue"]').click();
    const tool = page.locator('#palette img.icon').first();
    const packTool = await tool.getAttribute('src');
    await page.locator('#btn-menu').click();
    await page.locator('#overlay select[data-icon-pack]').selectOption('classic');
    await page.locator('#overlay [data-menu="resume"]').click();
    await expect(tool).not.toHaveAttribute('src', packTool!);
    await page.locator('#btn-menu').click();
    await page.locator('#overlay select[data-icon-pack]').selectOption(other!);
    await page.locator('#overlay [data-menu="resume"]').click();
    await expect(tool).toHaveAttribute('src', packTool!);
    await page.waitForTimeout(500);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/game-${lang}.png` });

    // The choice survives a reload.
    await page.reload();
    await expect(page.locator('#overlay select[data-icon-pack]')).toHaveValue(other!);
    expect(errors).toEqual([]);
  });
}
