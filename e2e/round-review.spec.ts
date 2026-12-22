import { expect, test } from '@playwright/test';
import { STARTER_MAP, createGame, serialize } from '../src/engine';
import { RoomCore } from '../server/room-core';

for (const lang of ['en','zh'] as const) {
  test('final comparison uses the server trace and respects live privacy in '+lang,async({page})=>{
    const start=Date.now()-600000;
    const room=new RoomCore({code:'ABC234',title:'Steel',hostKey:'test',mapId:STARTER_MAP.id,durationSec:600,
      status:'lobby',createdAt:start,startedAt:0,endedAt:0,seed:7,scoring:'efficiency',defectRate:0,expansion:false,
      challenge:{item:'steel_sheet',quantity:160,minQuality:100}});
    const ids=['Fast','Paced','Batch'].map(n=>{
      const joined=room.join(n,start);
      if(!joined.ok)throw Error(joined.error);
      return joined.player.id;
    });
    room.start(start);
    for(const id of ids){
      for(const [i,machine] of ['extractor','melter','roller','sales_dock'].entries()){
        expect(room.act(id,{type:'place',machine,x:1+2*i,y:2,dir:0},0,start).ok).toBe(true);
      }
    }
    room.act(ids[1],{type:'setRate',x:1,y:2,perMin:40},0,start);
    const id=Object.values(room.states.get(ids[2])!.entities).find(e=>e.type==='extractor')!.id;
    expect(room.act(ids[2],{type:'setBatch',x:1,y:2,id,size:2,intervalSec:3},0,start).ok).toBe(true);
    expect(room.act(ids[0],{type:"upgrade",x:3,y:2},0,start+300000).ok).toBe(true);
    const live=room.infoFor(ids[0]);
    room.end(start+600000);
    const rows=room.leaderboard();
    const you=rows.find(row=>row.id===ids[0])!;
    await page.addInitScript(([lang,id])=>{
      localStorage.setItem('factory-ops-lang',lang);
      localStorage.setItem('factory-ops-seat',JSON.stringify({code:'ABC234',playerId:id,token:'test',name:'Fast'}));
    },[lang,ids[0]]);
    let finish:()=>void;
    await page.routeWebSocket(/\/ws\?/,ws=>{
      const serverTime=Date.now();
      ws.send(JSON.stringify({t:'room',room:live,serverTime}));
      ws.send(JSON.stringify({t:'snapshot',state:serialize(createGame(STARTER_MAP,7)),serverTime}));
      finish=()=>{
        ws.send(JSON.stringify({t:'room',room:room.infoFor(ids[0]),serverTime}));
        ws.send(JSON.stringify({t:'board',final:true,rows,you,total:3,serverTime}));
      };
    });
    await page.goto('/');
    await page.locator('[data-menu=join-game]').click();
    await page.locator('[data-menu=rejoin]').click();
    await expect(page.locator('#level-panel')).toContainText('Steel');
    await expect(page.locator('.round-review')).toHaveCount(0);
    finish!();
    const review=page.locator('.round-review');
    await expect(review.locator('svg')).toHaveCount(2);
    await expect(review.locator('article').last()).toContainText(lang==='en'?'2 every 3':'每 3 秒 2 件');
    await expect(review.locator('output')).toHaveText('9:50 – 10:00');
    await review.locator('input[type=range]').press('Home');
    await expect(review.locator('output')).toHaveText('0:00 – 0:10');
    await review.locator('select').last().selectOption('2');
    await expect(review.locator('article').last()).toContainText('Paced');
    await expect(review.locator('article').last()).toContainText('40');
    await expect(review.locator('.review-formula').last()).toContainText('9.047');
    await expect(review.locator('.review-analysis')).toHaveCount(9);
    await expect(review.locator('[data-ranking]')).toContainText('160');
    await expect(review).toContainText(lang==='en'?'Lifetime utilization':'全期稼動率');
    await expect(review).toContainText(lang==='en'?'Spot sales at reduced price':'現貨降價銷售');
    await expect(review).toContainText(lang==='en'?'Holding cost by stage':'各階段持有成本');
    await expect(review.locator('.review-materials')).toHaveCount(2);
    await expect(review).toContainText(lang==='en'?'Little’s Law check':'利特爾法則檢核');
    await expect(review).toContainText(lang==='en'?'Participation mean inventory':'參與期間平均存貨');
    for (const detail of await review.locator('.review-analysis').all()) {
      await detail.locator(':scope > summary').click();
      await expect(detail.locator('.review-pair > section')).toHaveCount(2);
    }
    await expect(review.locator('.review-analysis').nth(1)).toContainText('$400');
    await expect(review.locator(".review-analysis table caption").first()).toContainText("5:00");
    await review.locator(".review-analysis").first().locator("section summary").first().click();
    await review.locator('.review-prompts summary').click();
    await expect(review.locator('.review-prompts li')).toHaveCount(4);
    await expect(review.locator('.review-prompts li').last()).toContainText(lang==='en'?'most holding cost':'持有成本最高');
    await review.scrollIntoViewIfNeeded();
    if (process.env.SHOT_DIR) {
      // Keep the entire review within the scrollable results dialog for capture.
      await page.setViewportSize({width:1600,height:4800});
      await review.screenshot({path:process.env.SHOT_DIR+'/review-'+lang+'.png'});
    }
    await page.setViewportSize({width:390,height:840});
    expect(await review.evaluate(e=>e.scrollWidth<=e.clientWidth+1)).toBe(true);
  });
}
