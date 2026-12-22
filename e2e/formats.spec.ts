import { test, expect } from '@playwright/test';

test('tournament and automatic production remain opt-in and require a locked roster', async ({page}) => {
  await page.goto('/');
  await page.locator('[data-menu=host-game]').click();
  const form = page.locator('[data-form=host]');
  const format = form.locator('[name=competitionFormat]');
  const lock = form.locator('[name=lockEnrollment]');
  const auto = form.locator('[name=automatedProduction]');
  const prep = form.locator('[name=preparation]');
  await expect(format).toHaveValue('classroom');
  await expect(auto).not.toBeChecked();
  await expect(lock).toBeEnabled();
  await format.selectOption('tournament');
  await expect(form.locator('[name=rounds]')).toHaveValue('3');
  await expect(lock).toBeChecked();
  await expect(lock).toBeDisabled();
  await prep.fill('0');
  await auto.check();
  await expect(prep).toHaveValue('1');
  await format.selectOption('classroom');
  await expect(lock).toBeDisabled();
  await auto.uncheck();
  await expect(lock).toBeEnabled();
  await format.selectOption('formal');
  await auto.check();
  await page.route('**/api/rooms', r => r.fulfill({ status:400, json:{error:'test'} }));
  const response = page.waitForResponse('**/api/rooms');
  await form.locator('[type=submit]').click();
  expect((await response).request().postDataJSON()).toMatchObject({ competitionFormat:'formal',
    automatedProduction:true, preparationSec:60, lockEnrollment:true, rounds:3 });
});
