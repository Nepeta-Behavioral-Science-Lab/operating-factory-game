import { expect, test } from '@playwright/test';

for (const lang of ['en', 'zh']) {
  test('instructor estimates and editable exercise presets in ' + lang, async ({ page }) => {
    await page.addInitScript(code => localStorage.setItem('factory-ops-lang', code), lang);
    const api = '**/api/campaigns';
    await page.route(api, route => route.fulfill({ status: 400, json: { error: 'Testing setup' } }));
    await page.goto('/');
    await page.locator('[data-menu="host-game"]').click();
    const form = page.locator('[data-form=host]');
    const field = (name: string) => form.locator('[name="' + name + '"]');
    const review = form.locator('[data-exercise-review]');
    await expect(field('exercise')).toHaveValue('inventory');
    await expect(review).toContainText('400');
    await field('title').fill('Group work');
    await field('eventSize').selectOption('campaign');
    await field('teamCount').fill('11');
    await field('lockEnrollment').check();
    await field('assistance').selectOption('exam');
    await field('startCash').fill('400');
    await expect(review).toContainText(lang === 'en' ? 'Raw materials' : '原料成本');
    await field('defectRate').selectOption('0.05');
    await expect(review).toContainText(lang === 'en' ? 'quality research' : '品質管制研究');
    await expect(field('exercise')).toHaveValue('');
    await field('exercise').selectOption('maintenance');
    await expect(field('advanced')).toBeChecked();
    await field('exercise').selectOption('profit');
    await expect(review).toBeHidden();
    await field('exercise').selectOption('quality');
    await expect(review).toContainText('520');
    await expect(review.locator('.warn')).toHaveCount(1);
    await field('challengeQuantity').fill('155');
    const response = page.waitForResponse(api);
    await form.locator('[type=submit]').click();
    const posted = (await response).request().postDataJSON();
    expect(posted).toMatchObject({
      title: 'Group work', teamCount: 11, assistance: 'exam', lockEnrollment: true, scoring: 'efficiency',
      challenge: { item: 'steel_sheet', quantity: 155, minQuality: 100 },
      startTier: 2, maxTier: 2, defectRate: 0.05, durationMin: 10, preparationSec: 120,
    });
    expect(posted.scenario).toEqual({ startCash: 800, capitalBudget: 520, seed: 7 });
  });
}
