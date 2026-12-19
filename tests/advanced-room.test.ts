import { expect, it } from 'vitest';
import { RoomCore, resultsCsv, studentRows } from '../server/room-core';
import { DEFAULT_DATA as data, applyAction, deserialize, kpis, serialize, stepMany, type Action } from '../src/engine';
import { scenarioError } from '../src/shared/protocol';

it('uses common advanced conditions, books physical sales once, and resumes deterministic costs after a pause',()=>{
  expect(scenarioError({advanced:'true'})).toBeTruthy();
  expect(scenarioError({advanced:true})).toBeNull();
  const t0 = 10000;
  const room=new RoomCore({code:'ABC234', title:'Lab',hostKey:'k',mapId:'starter-workshop',durationSec:600,
    status:'lobby',createdAt:t0,startedAt:0,endedAt:0,seed:42,mission:{item:'steel_sheet',quantity:2,manufacturedOnly:true},
    scenario:{advanced:true,mtbfSec:86400,repairSec:10,seed:17,startCash:5000}});
  const players=['Amy','Ben'].map(name=>{
    const result=room.join(name,t0);
    if (!result.ok) throw new Error();
    return result.player.id;
  });
  room.start(t0);
  const states=players.map(id=>room.states.get(id)!);
  const actions: Action[]=[
    ...['extractor','melter','roller','sales_dock'].map((machine,i)=>({type:'place' as const,machine,x:1+2*i,y:2,dir:0 as const})),
    {type:'setFulfillment',policy:'stock'},{type:'setConwip',cap:8},{type:'service',x:3,y:2},
  ];
  for (const id of players) for (const a of actions) expect(room.act(id,a,0,t0).ok).toBe(true);
  room.advanceAll(t0+30000,0);
  expect(states[0]).toEqual(states[1]);
  const s=states[0];
  expect(s.market!.stock.length).toBeGreaterThanOrEqual(2);
  expect(s.stats.revenue).toBe(0);
  expect(room.leaderboard()[0].mission?.finishTick).toBeNull();
  room.setPaused(true,t0+30000);
  room.advanceAll(t0+50000,0);
  expect(s.tick).toBe(300);
  room.setPaused(false,t0+50000);
  const copy=deserialize(serialize(s));
  const ship: Action={type:'setFulfillment',policy:'orders'};
  expect(applyAction(copy,data,ship).ok).toBe(true);
  stepMany(copy,data,300);
  for (const id of players) expect(room.act(id,ship,300,t0+50000).ok).toBe(true);
  room.advanceAll(t0+80000,0);
  expect(s.stats).toEqual(copy.stats);
  expect(s.market!.completed).toBe(1);
  expect(s.missionFinishTick).toBe(302);
  expect(s.stats.wageCost).toBeCloseTo(2);
  expect(s.stats.energyCost).toBeGreaterThan(0);
  expect(s.cash).toBeCloseTo(5000+kpis(s,data).profit,6);
  expect(studentRows(room.leaderboard(),false)[0].costs).toBeUndefined();
  room.end(t0+80000);
  const csv=resultsCsv(room,room.leaderboard()).trimEnd().split('\n');
  const index=csv[1].split(',').indexOf('orders_met');
  expect(csv[2].split(',')[index]).toBe('1');
  expect(csv[2].split(',')).toHaveLength(csv[1].split(',').length);
});
