import { expect, test } from '@playwright/test';
import { DEFAULT_DATA, LEVELS, createLevelGame, serialize, stepMany } from '../src/engine';

test('an exam releases the winning plan and full analysis only after the final board',async({page})=>{
  const s=createLevelGame(LEVELS[3],DEFAULT_DATA);
  stepMany(s,DEFAULT_DATA,1300);
  await page.addInitScript(()=>localStorage.setItem('factory-ops-seat',JSON.stringify({code:'ABC234',playerId:'p1',token:'test',name:'Test'})));
  let finish:()=>void;
  await page.routeWebSocket(/\/ws\?/,ws=>{
    const serverTime=Date.now();
    const room={code:'ABC234',title:'Exam',status:'running',teamSize:1,durationSec:600,startedAt:serverTime-130000,playerCount:1,assistance:'exam',scoring:'profit'};
    const you={id:'p1',name:'Test',rank:2,revenue:50,profit:10,netWorth:20,wip:1,machines:4,throughputPerMin:3,leadSec:7,defectsReturned:0,defectsCaught:0};
    const leader={...you,id:'p2',name:'Winner',rank:1,profit:25};
    ws.send(JSON.stringify({t:'room',room,serverTime}));
    ws.send(JSON.stringify({t:'snapshot',state:serialize(s),serverTime}));
    ws.send(JSON.stringify({t:'board',final:false,rows:[leader,you],you,total:2,serverTime}));
    finish=()=>{
      ws.send(JSON.stringify({t:'room',room:{...room,status:'ended',endedAt:serverTime},serverTime}));
      const winnerLayout={floors:s.floors,stations:Object.values(s.entities)};
      ws.send(JSON.stringify({t:'board',final:true,rows:[{...leader,winnerLayout},you],you,total:2,serverTime}));
    };
  });
  await page.goto('/');
  await page.locator('[data-menu="join-game"]').click();
  await page.locator('[data-menu="rejoin"]').click();
  await expect(page.locator('#level-panel')).toContainText('Exam');
  await expect(page.locator('.winning-plan')).toHaveCount(0);
  await page.locator('#ops-open').click();
  await expect(page.locator('#ops [data-export-history]')).toHaveCount(0);
  await page.locator('#ops [data-close]').click();
  finish!();
  await page.locator('.winning-plan summary').first().click();
  await expect(page.locator('.winning-plan svg').first()).toBeVisible();
  await page.locator('[data-menu="analysis"]').click();
  await expect(page.locator('#ops [data-tab="flow"]')).toBeVisible();
  const download=page.waitForEvent('download');
  await page.locator('#ops [data-export-history]').click();
  expect((await download).suggestedFilename()).toBe('factory-history.csv');
});

test('host can combine an exam, scoring, seeded conditions and a manufacturing target', async({page})=>{
  await page.route('**/api/rooms',r=>r.fulfill({status:400,json:{error:'Testing setup'}}));
  await page.goto('/');
  await page.locator('[data-menu="host-game"]').click();
  const form = page.locator('[data-form=host]');
  await form.locator('[name=assistance]').selectOption('exam');
  await form.locator('[name=scoring]').selectOption('efficiency');
  await form.locator('.scenario-fields > summary').click();
  await form.locator('[name=advanced]').check();
  await form.locator('[name=startCash]').fill('15000');
  await form.locator('[name=seed]').fill('0');
  const submit=async()=>{
    const response=page.waitForResponse('**/api/rooms');
    await form.locator('[type=submit]').click();
    return (await response).request().postDataJSON();
  };
  expect(await submit()).toMatchObject({assistance:'exam',scoring:'efficiency',scenario:{advanced:true,startCash:15000,seed:0}});
  await form.locator('[name=scoring]').selectOption('delivery');
  await form.locator('[name=manufacturedOnly]').check();
  await form.locator('[name=deliveryItem]').selectOption('steel_sheet');
  await form.locator('[name=deliveryQuantity]').fill('25');
  expect(await submit()).toMatchObject({mission:{item:'steel_sheet',quantity:25,manufacturedOnly:true}});
});

test('two rapid server corrections trigger a trailing sync in an ordinary room', async ({ page }) => {
  const state = serialize(createLevelGame(LEVELS[3], DEFAULT_DATA));
  await page.addInitScript(() => localStorage.setItem('factory-ops-seat', JSON.stringify({
    code: 'ABC234', playerId: 'p1', token: 'test', name: 'Test',
  })));
  let requests = 0;
  let reject: (seq: number) => void;
  await page.routeWebSocket(/\/ws\?/, ws => {
    const serverTime = Date.now();
    const room = {code:'ABC234', title:'Sync test', status:'running', teamSize:1, durationSec:600, startedAt:serverTime, playerCount:1};
    ws.send(JSON.stringify({ t:'room', room, serverTime }));
    ws.send(JSON.stringify({ t:'snapshot', state, serverTime }));
    ws.onMessage(data => {
      if (JSON.parse(String(data)).t === 'sync') requests++;
    });
    reject = seq => ws.send(JSON.stringify({ t:'ack', seq, tick:0, ok:false }));
  });
  await page.goto('/');
  await page.locator('[data-menu="join-game"]').click();
  await page.locator('[data-menu="rejoin"]').click();
  await expect(page.locator('#level-panel')).toContainText('Sync test');
  reject!(1);
  reject!(2);
  await expect.poll(() => requests).toBe(2);
});
