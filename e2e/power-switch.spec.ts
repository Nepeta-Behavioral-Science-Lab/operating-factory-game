// A machine can be switched off from its panel: it stops, costs nothing, and the board and
// panel show that it is off. Switching it on again resumes work.

import { expect, test, type Page } from '@playwright/test';
import { DEFAULT_DATA, STARTER_MAP, applyAction, createGame, serialize } from '../src/engine';

const SHOTS = process.env.SHOT_DIR;

async function open(page: Page, lang: 'en' | 'zh') {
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
  await page.clock.install();
  await page.goto('/');
  await page.locator('#overlay [data-menu="continue"]').click();
  await page.clock.runFor(2000);
  const box = (await page.locator('#board').boundingBox())!;
  const f = s.floors[0];
  const cell = Math.max(6, Math.floor(Math.min(box.width / f.width, box.height / f.height)));
  const ox = Math.round(box.width / 2 - (f.width / 2) * cell);
  const oy = Math.round(box.height / 2 - (f.height / 2) * cell);
  return { at: (x: number, y: number) => page.mouse.click(box.x + ox + x * cell, box.y + oy + y * cell) };
}

for (const lang of ['en', 'zh'] as const) {
  test(`switching a machine off and on (${lang})`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const board = await open(page, lang);
    await board.at(2, 11); // the extractor
    const power = page.locator('#inspector [data-act="power"]');
    await expect(power).toContainText(lang === 'en' ? 'Switch off' : '關機');
    await power.click();
    await page.clock.runFor(1500);
    await expect(page.locator('#inspector-live')).toContainText(lang === 'en' ? 'Off' : '關機');
    await expect(page.locator('#kpis')).toContainText(lang === 'en' ? 'switched off' : '已關機');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/power-off-${lang}.png` });
    await page.locator('#inspector [data-act="power"]').click();
    await page.clock.runFor(1500);
    await expect(page.locator('#inspector [data-act="power"]')).toContainText(lang === 'en' ? 'Switch off' : '關機');
    expect(errors).toEqual([]);
  });
}
