import { expect, test } from '@playwright/test';
import { LEVELS } from '../src/engine';

for (const lang of ['en', 'zh'] as const) {
  test(`the flow lesson shows measured lead time and explains the steady-state calculation (${lang})`, async ({ page }) => {
    await page.addInitScript(l => localStorage.setItem('factory-ops-lang', l), lang);
    await page.clock.install();
    await page.goto('/?all');
    await page.locator('[data-menu="practice"]').click();
    await page.locator('[data-level="3"]').click();
    await page.locator('[data-speed="0"]').click();
    await page.locator('#level-panel [data-act="hint"]').click();
    await expect(page.locator('#level-panel .hints')).toContainText(lang === 'en' ? '30/min' : '每分鐘能處理 30 塊');
    const flow = page.locator('.kpi-flow');
    await expect(flow.locator('dd').nth(2)).toHaveText('—');
    await expect(flow).toContainText(lang === 'en' ? 'Highest utilisation' : '最高利用率');
    const box = (await page.locator('#board').boundingBox())!;
    const { width, height } = LEVELS[3].map;
    const cell = Math.floor(Math.min(box.width / width, box.height / height));
    await page.mouse.click(box.x + box.width / 2 + (2 - width / 2) * cell,
      box.y + box.height / 2 + (3 - height / 2) * cell);
    await page.locator('#inspect-settings summary').click();
    const slider = page.locator('#rate-range');
    await expect(slider).toHaveAttribute('max', '120');
    await slider.evaluate(el => {
      (el as HTMLInputElement).value = '30';
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(page.locator('#rate-out')).toContainText('30');
    await page.locator('[data-speed="4"]').click();
    await page.clock.runFor(11000);
    await expect(flow.locator('dd').nth(2)).toHaveText('7.50 s');
    await expect(page.locator('#level-panel .goal')).toContainText('30.0 / ≥18 /min');
    await page.clock.runFor(6000);
    await expect(page.locator('#overlay .lesson-feedback')).toContainText('7.50');
    await expect(page.locator('#overlay .debrief')).toContainText('30 × 7.5 ÷ 60 = 3.75');
  });
}
