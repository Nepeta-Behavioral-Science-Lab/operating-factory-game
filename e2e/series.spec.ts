import { test, expect } from '@playwright/test';
import { STARTER_MAP, createGame, serialize } from '../src/engine';

const seat = { code: 'ABC234', playerId: 'p1', token: 'test', name: 'Paced' };
const room = { code: seat.code, title: 'Steel', teamSize: 1, playerCount: 1, durationSec: 600,
  rounds: 3, round: 1, status: 'ended', scoring: 'profit' };
const you = { id: 'p1', name: 'Paced', rank: 1, revenue: 50, profit: 10, netWorth: 20, wip: 1,
  machines: 4, throughputPerMin: 3, leadSec: 7, defectsReturned: 0, defectsCaught: 0,
  series: { rank: 1, points: 100, rounds: [{ seed: 7, rank: 1, points: 100 }] } };
const board = { t: 'board', round: 1, final: true, rows: [you], you, total: 1 };

test('the instructor selects three rounds, starts the next one and pauses it', async ({page}) => {
  await page.route('**/api/rooms', r => r.fulfill({ json: { code: seat.code, hostKey: 'test' } }));
  const sent: unknown[] = [];
  await page.routeWebSocket(/\/ws\?/, ws => {
    const serverTime = Date.now();
    ws.send(JSON.stringify({t:'room', room, serverTime}));
    ws.send(JSON.stringify({...board, serverTime}));
    ws.onMessage(raw => {
      const m = JSON.parse(String(raw));
      sent.push(m);
      if (m.t === 'next') ws.send(JSON.stringify({ t:'room', serverTime,
        room: {...room, round:2, status:'running', startedAt:serverTime} }));
    });
  });
  await page.goto('/');
  await page.locator('[data-menu=host-game]').click();
  const form = page.locator('[data-form=host]');
  const rounds = form.locator('[name=rounds]');
  await expect(rounds).toHaveValue('1');
  await rounds.selectOption('3');
  await expect(page.locator('#series-help')).toBeVisible();
  const response = page.waitForResponse('**/api/rooms');
  await form.locator('[type=submit]').click();
  expect((await response).request().postDataJSON().rounds).toBe(3);
  await expect(page.locator('.series-results')).toContainText('Paced');
  await page.locator('[data-menu=host-next]').click();
  await page.locator('[data-menu=host-pause]').click();
  await expect.poll(() => sent).toContainEqual({t:'pause',round:2});
  expect(sent).toContainEqual({t:'next',round:1});
  await expect(page.locator('.series-results')).toHaveCount(0);
});

for (const campaignCode of [undefined, 'CABC234']) {
  test('final results close for the new round and stale standings stay closed in ' + (campaignCode ?? 'classroom'), async ({page}) => {
    await page.addInitScript(s => {
      localStorage.setItem('factory-ops-seat', JSON.stringify(s));
      localStorage.setItem('factory-ops-lang', 'zh');
    }, {...seat, campaignCode});
    const actions: number[] = [];
    let advance: () => void;
    await page.routeWebSocket(/\/ws\?/, ws => {
      const serverTime = Date.now();
      ws.onMessage(raw => {
        const message = JSON.parse(String(raw));
        if (message.t === 'act') actions.push(message.round);
      });
      const info = {...room, campaignCode, campaignBoardPush: !!campaignCode};
      const final = {...board, campaignCode, serverTime};
      ws.send(JSON.stringify({t:'room', room:info, serverTime}));
      ws.send(JSON.stringify(final));
      advance = () => {
        const next = {...info, round:2, status:'running', startedAt:serverTime};
        ws.send(JSON.stringify({t:'room', room:next, serverTime}));
        ws.send(JSON.stringify({t:'snapshot', state:serialize(createGame(STARTER_MAP,8,{openMap:true})), serverTime}));
        ws.send(JSON.stringify(final));
      };
    });
    await page.goto('/');
    await page.locator('[data-menu=join-game]').click();
    await page.locator('[data-menu=rejoin]').click();
    await expect(page.locator('.series-results')).toContainText('系列賽總排名');
    await page.locator('[data-menu=analysis]').click();
    await expect(page.locator('#ops')).toBeVisible();
    advance!();
    await expect(page.locator('#level-panel')).toContainText('第 2 回合');
    await expect(page.locator('#ops')).toBeHidden();
    await expect(page.locator('.series-results')).toHaveCount(0);
    await expect(page.locator('#level-panel .board')).toHaveCount(0);
    await page.locator('button[data-tool=splitter]').click();
    await page.locator('#board').click();
    await expect.poll(() => actions).toEqual([2]);
  });
}

test('campaign dashboard advances and keeps host commands tied to the new round', async ({page}) => {
  const code = 'CABC234';
  await page.addInitScript(code => localStorage.setItem('factory-ops-host', JSON.stringify({
    code, hostKey:'test', title:'Steel',
  })),code);
  let round = 1;
  const sent: string[] = [];
  await page.route('**/api/campaigns/CABC234/**', request => {
    const url = new URL(request.request().url());
    if (url.pathname.endsWith('/info')) return request.fulfill({json:room});
    if (url.pathname.endsWith('/board')) {
      return request.fulfill({json:round === 1 ? { ...board, room } : {
        room: {...room, round, status:'running', startedAt:Date.now()}, final:false, rows:[], total:0,
      }});
    }
    sent.push(url.pathname.split('/').pop() + '/' + url.searchParams.get('round'));
    if (url.pathname.endsWith('/next')) round++;
    return request.fulfill({json:{}});
  });
  await page.goto('/');
  await page.locator('[data-menu=dashboard]').click();
  await page.locator('[data-command=next]').click();
  await page.locator('[data-command=pause]').click();
  await expect.poll(() => sent).toEqual(['next/1','pause/2']);
  await expect(page.locator('.series-results')).toHaveCount(0);
});

test('the campaign dashboard shows readiness and room confirmations through a slow release', async ({ page }) => {
  const code = 'CABC234';
  await page.addInitScript(code => localStorage.setItem('factory-ops-host', JSON.stringify({
    code, hostKey: 'test', title: 'Steel',
  })), code);
  await page.clock.install();
  let stage = 0;
  await page.route('**/api/campaigns/CABC234/**', request => {
    const details = { ...room, code, status: stage ? 'ended' : 'lobby', playerCount: 500, capacity: 500,
      teamCount: 125, teamSize: 4, round: 3, attempt: stage >= 2 ? 1 : 0, competitionFormat: 'tournament', resultsHeld: stage === 1 };
    if (request.request().url().includes('/info')) return request.fulfill({ json: details });
    const health = { heats: 5, activeHeats: 5, readyHeats: 5, sampleAgeMs: null, consecutiveFailures: 0,
      pendingFinal: stage === 1 ? 5 : stage === 2 ? 1 : 0, coalescedReads: 0,
      presence: { online: 497, offline: 3, unknown: 0, unknownHeats: 0, heats: 5, ageMs: 500 },
      delivery: stage ? { confirmed: [0, 0, 4, 5][stage], total: 5, held: stage === 1 } : undefined };
    return request.fulfill({ json: { ...board, room: details, final: !!stage, health,
      rows: stage ? [{ ...you, unplayed: stage === 1 }] : [],
      enrollments: Array.from({ length: 500 }, (_, i) => ({ name: 'Student ' + i, team: 'T' + (1 + Math.floor(i / 4)) })) } });
  });
  await page.goto('/');
  await page.locator('[data-menu=dashboard]').click();
  await expect(page.locator('[data-readiness]')).toContainText('3 of 500');
  for (stage = 1; stage <= 3; stage++) {
    await page.clock.fastForward(5100);
    if (stage === 1) {
      await expect(page.locator('[data-command=release]')).toBeDisabled();
      await expect(page.locator('[data-unplayed-approval]')).toBeVisible();
    } else {
      await expect(page.locator('[data-delivery]')).toContainText((stage + 2) + ' of 5 rooms confirmed');
    }
  }
});
