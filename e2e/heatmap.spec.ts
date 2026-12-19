import { expect, test } from '@playwright/test';
import { DEFAULT_DATA, STARTER_MAP, applyAction, createGame, serialize, stepMany } from '../src/engine';

for (const assistance of ['guided', 'standard', 'exam']) {
  test('station navigation and heatmaps respect ' + assistance + ' permissions', async ({page}) => {
    const s = createGame(STARTER_MAP, 1, { openMap: true });
    for (const [machine, x] of [['melter', 3], ['roller', 5]] as const) {
      expect(applyAction(s, DEFAULT_DATA, {type:'place', machine, x, y:2, dir:0}).ok).toBe(true);
    }
    stepMany(s, DEFAULT_DATA, 100);
    await page.addInitScript(() => {
      localStorage.setItem('factory-ops-seat', JSON.stringify({code:'ABC234',playerId:'p1',token:'test',name:'Test'}));
      localStorage.setItem('factory-ops-lang','zh');
    });
    let finish!: () => void;
    await page.routeWebSocket(/\/ws\?/, ws => {
      const serverTime = Date.now();
      const room = { code:'ABC234', title:'教室', status:'running', teamSize:1, durationSec:600,
        startedAt:serverTime-10000, pausedAt:serverTime, playerCount:1, assistance };
      ws.send(JSON.stringify({t:'room', room, serverTime}));
      ws.send(JSON.stringify({t:'snapshot', state:serialize(s), serverTime}));
      finish = () => {
        ws.send(JSON.stringify({t:'room', room:{...room,status:'ended',endedAt:serverTime}, serverTime}));
        ws.send(JSON.stringify({t:'board', final:true, rows:[], total:0, serverTime}));
      };
    });
    await page.goto('/');
    await page.locator('[data-menu="join-game"]').click();
    await page.locator('[data-menu="rejoin"]').click();
    const count = page.locator('[data-station-status="starved"]');
    await expect(page.locator('.kpi-state.status-starved')).toContainText('2');
    const guided = assistance === 'guided';
    await expect(count).toHaveCount(guided ? 1 : 0);
    await expect(page.locator('[data-heat]')).toHaveCount(guided ? 3 : 0);
    if (guided) {
      for (const title of ['熔爐', '軋延機', '熔爐']) {
        await count.click();
        await expect(page.locator('#inspector .insp-head')).toContainText(title);
      }
      await page.locator('[data-heat="congestion"]').click();
      await expect(page.locator('.heat-legend')).toContainText('75–100%');
      await expect(page.locator('.heat-controls')).not.toContainText(/[A-Za-z]{3}/);
    }
    await page.locator('#ops-open').click();
    await expect(page.locator('#ops [data-tab="heatmap"], #ops [data-tab="glossary"]')).toHaveCount(guided ? 2 : 0);
    await page.locator('#ops [data-close]').click();
    finish();
    await page.locator('[data-menu="analysis"]').click();
    await page.locator('#ops [data-tab="heatmap"]').click();
    await expect(page.locator('#ops svg')).toHaveCount(2);
    await expect(page.locator('#ops-page')).toContainText('利用率');
    await page.locator('#ops [data-tab="glossary"]').click();
    await expect(page.locator('#ops-page')).toContainText('瓶頸');
  });
}
