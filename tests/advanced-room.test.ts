import { expect, it } from 'vitest';
import { RoomCore, resultsCsv, studentRows } from '../server/room-core';
import { DEFAULT_DATA as data, applyAction, deserialize, getEntity, kpis, serialize, stepMany, type Action } from '../src/engine';
import { serviceAction, serviceHtml } from '../src/client/service-controls';
import { supplyAction, supplyHtml } from '../src/client/supply-controls';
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
    {type:'setFulfillment',policy:'stock'},{type:'setConwip',cap:8},{type:'service',id:2,x:3,y:2},
  ];
  for (const id of players) for (const a of actions) expect(room.act(id,a,0,t0).ok).toBe(true);
  room.advanceAll(t0+30000);
  expect(states[0]).toEqual(states[1]);
  const s=states[0];
  expect(s.market!.stock.length).toBeGreaterThanOrEqual(2);
  expect(s.stats.revenue).toBe(0);
  expect(room.leaderboard()[0].mission?.finishTick).toBeNull();
  room.setPaused(true,t0+30000);
  room.advanceAll(t0+50000);
  expect(s.tick).toBe(300);
  room.setPaused(false,t0+50000);
  const copy=deserialize(serialize(s));
  const ship: Action={type:'setFulfillment',policy:'orders'};
  expect(applyAction(copy,data,ship).ok).toBe(true);
  stepMany(copy,data,300);
  for (const id of players) expect(room.act(id,ship,300,t0+50000).ok).toBe(true);
  room.advanceAll(t0+80000);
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

it.each([false, true])('preserves custom repair downtime across sale and undo (advanced %s)', advanced => {
  const t0 = 10000;
  const room = new RoomCore({ code:'ABC234', title:'Repair', hostKey:'k', mapId:'starter-workshop', durationSec:600,
    status:'lobby', createdAt:t0, startedAt:0, endedAt:0, seed:1216, scenario:{advanced, mtbfSec:120, repairSec:90} });
  const joined = room.join('Amy', t0);
  if (!joined.ok) throw new Error(joined.error);
  const id = joined.player.id;
  expect(room.start(t0)).toBeNull();
  const state = room.states.get(id)!;
  const act = (a: Action) => expect(room.act(id, a, state.tick, t0 + 100 * state.tick).ok).toBe(true);
  for (const [i, machine] of ['extractor','melter','sales_dock'].entries()) {
    act({ type:'place', machine, x:1+2*i, y:2, dir:0 });
  }
  room.advance(id, 11);
  const melter = () => getEntity(state, 3, 2)!;
  expect(melter().brokenTicks).toBe(900);
  const cash = state.cash;
  act({ type:'remove', x:3, y:2 });
  act({ type:'undoSell' });
  expect(state.cash).toBeCloseTo(cash);
  expect(melter()).toMatchObject({brokenTicks:900, status:'broken'});
  room.advance(id, 611);
  expect(melter().brokenTicks).toBe(300);
  expect(state.stats.exits).toBe(0);
});

it('rejects stale team maintenance and supply forms after a teammate replaces either station', () => {
  const t0 = 10000;
  const room = new RoomCore({ code:'ABC234', title:'Team', hostKey:'k', mapId:'starter-workshop', durationSec:600,
    status:'lobby', createdAt:t0, startedAt:0, endedAt:0, seed:11, teamSize:2, teamCount:2, scenario:{advanced:true} });
  const team = room.teams.get('T1')!;
  const [alice, bob] = ['Alice','Bob'].map(name => {
    const joined = room.join(name, t0, team.code);
    if (!joined.ok) throw new Error(joined.error);
    return joined.player.id;
  });
  expect(room.start(t0,true)).toBeNull();
  const state = room.states.get(team.id)!;
  const act = (who:string, a:Action) => room.act(who, a, 0, t0).ok;
  for (const supply of [false, true]) {
    const at = { x:supply ? 1 : 3, y:2 };
    const place = (who:string, machine:string) =>
      expect(act(who, { type:'place', machine, ...at, dir:0 })).toBe(true);
    place(alice, supply ? 'extractor' : 'melter');
    const original = getEntity(state, at.x, at.y)!;
    const form = new FormData();
    form.set('x', String(at.x));
    form.set('y', String(at.y));
    form.set('supplyMode', 'source');
    form.set('cards', '4');
    const parse = supply ? supplyAction : serviceAction;
    expect(parse(form)).toBeUndefined();
    expect((supply ? supplyHtml : serviceHtml)(state)).toContain(`name="id" value="${original.id}"`);
    form.set('id', String(original.id));
    const stale = parse(form)!;
    expect(act(bob, { type:'remove', ...at, id:original.id })).toBe(true);
    place(bob, supply ? 'extractor' : 'roller');
    const replacement = getEntity(state, at.x, at.y)!;
    const before = serialize(state);
    expect(act(alice, stale)).toBe(false);
    expect(serialize(state)).toBe(before);
    form.set('id', String(replacement.id));
    expect(act(alice, parse(form)!)).toBe(true);
    if (supply) expect(replacement.kanbanCards).toBe(4);
    else expect(replacement.serviceTicks).toBe(40);
  }
});
