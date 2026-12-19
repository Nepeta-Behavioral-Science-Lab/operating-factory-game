import { expect, test } from '@playwright/test';
import { STARTER_MAP } from '../src/engine';

test('custom simulation speed persists across pause and stays in range',async({page})=>{
  await page.goto('/');
  await page.locator('[data-menu="new"]').click();
  await page.locator(`[data-map="${STARTER_MAP.id}"]`).click();
  const custom=page.locator('#custom-speed');
  await custom.fill('0.5');
  await custom.press('Enter');
  await expect(page.locator('.custom-rate')).toHaveClass(/running/);
  await page.keyboard.press('Space');
  await expect(page.locator('[data-speed="0"]')).toHaveClass(/active/);
  await page.keyboard.press('Space');
  await expect(custom).toHaveValue('0.5');
  await expect(page.locator('.custom-rate')).toHaveClass(/running/);
  await custom.fill('99');
  await custom.press('Enter');
  await expect(custom).toHaveValue('0.5');
  await page.locator('[data-speed="4"]').click();
  await expect(custom).toHaveValue('4');
});
