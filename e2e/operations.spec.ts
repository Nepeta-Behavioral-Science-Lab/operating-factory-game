import { expect, test } from '@playwright/test';
import { DEFAULT_DATA, LEVELS, applyAction, createLevelGame, serialize, stepMany } from '../src/engine';

test('instructor can choose assistance and defaults to Standard', async ({page}) => {
  await page.goto('/');
  await page.locator('[data-menu="host-game"]').click();
  const select = page.locator('select[name="assistance"]');
  await expect(select).toHaveValue('standard');
  await select.selectOption('exam');
  await expect(select).toHaveValue('exam');
});

for (const assistance of ['guided','standard','exam']) {
  test('competition analysis access in '+assistance, async ({page}) => {
    const s = createLevelGame(LEVELS[3],DEFAULT_DATA);
    stepMany(s,DEFAULT_DATA,1300);
    expect(applyAction(s,DEFAULT_DATA,{type:'setRate',x:1,y:2,perMin:30}).ok).toBe(true);
    await page.addInitScript(() => localStorage.setItem('factory-ops-seat', JSON.stringify({code:'ABC234',playerId:'p1',token:'test',name:'Test'})));
    await page.routeWebSocket(/\/ws\?/,ws=>{
      const serverTime=Date.now();
      const room = { code:'ABC234', title:'Analysis', status:'running', teamSize:1, durationSec:600, startedAt:serverTime-130000, playerCount:1, assistance };
      ws.send(JSON.stringify({t:'room',room,serverTime}));
      ws.send(JSON.stringify({t:'snapshot',state:serialize(s),serverTime}));
    });
    await page.goto('/');
    await page.locator('[data-menu="join-game"]').click();
    await page.locator('[data-menu="rejoin"]').click();
    await expect(page.locator('#level-panel')).toContainText('Analysis');
    await page.locator('#ops-open').click();
    await expect(page.locator('#ops [data-tab="flow"]')).toHaveCount(assistance==='guided'?1:0);
    await expect(page.locator('#ops [data-tab="replay"]')).toHaveCount(assistance==='guided'?1:0);
    await expect(page.locator('#ops [data-tab="plan"],#ops [data-tab="compare"]')).toHaveCount(assistance==='guided'?2:0);
    await expect(page.locator('#ops svg')).toHaveCount(assistance==='exam'?0:4);
    if (assistance==='guided') {
      await page.locator('#ops [data-tab="flow"]').click();
      const flow = page.locator('#ops [data-flow]');
      const [source] = await flow.locator('select').selectOption({index: 1});
      await flow.locator('button').click();
      await expect(flow.locator('select')).toHaveValue(source);
      await page.locator('#ops [data-tab="replay"]').click();
      const replay = page.locator('#ops [data-replay]');
      await expect(replay.locator('svg').first()).toBeVisible();
      await replay.locator('[data-next]').click();
      await expect(replay.locator('input')).toHaveValue('1');
      await replay.locator('[data-play]').click();
      await expect(replay.locator('input')).not.toHaveValue('1');
      await replay.locator('[data-play]').click();
      await replay.locator('input').press('End');
      await expect(replay).toContainText('Latest layout');
      await replay.locator('select').selectOption({index:1});
      await expect(replay.locator('[data-frame]')).toContainText('Release rate');
      await page.locator('#ops [data-tab="compare"]').click();
      await expect(page.locator('#ops [data-compare]')).toBeVisible();
      await expect(page.locator('#ops [data-return]')).toContainText('No positive net investment');
      await page.locator('#ops [data-tab="plan"]').click();
      const plan = page.locator('#ops [data-plan]');
      await plan.locator('[name=rate]').fill('36');
      await plan.locator('button').first().click();
      await expect(plan.locator('[name=rate]')).toHaveValue('36');
    }
    await page.locator('#ops [data-tab="stations"]').click();
    await expect(page.locator('#ops table')).toContainText('Roller');
    if (assistance==='exam') await expect(page.locator('#ops table')).not.toContainText('%');
    await page.locator('#ops [data-locate]').first().click();
    await expect(page.locator('#inspector-live')).toBeVisible();
  });
}
