import { expect, it, vi } from 'vitest';
import { capacitySummary } from '../server/capacity';
import { DEFAULT_DATA as data, STARTER_MAP, applyAction, createGame, deserialize, getEntity, serialize, stepMany } from '../src/engine';
import { capacityReview } from '../src/client/capacity-review';
import type { BoardRow } from '../src/shared/protocol';

const lang = vi.hoisted(() => ({ code: 'en' }));
vi.mock('../src/client/i18n', () => ({ getLang: () => lang.code, t: () => 'L', machineName: (s: string) => s }));

function line(stations = ['extractor','melter','roller','sales_dock']) {
  const s = createGame(STARTER_MAP,7,{ openMap:true, allowed:Object.keys(data.machines) });
  s.cash = 5000;
  stations.forEach((machine,i) => {
    expect(applyAction(s,data,{ type:'place', machine, x:1+i*2, y:2, dir:0 })).toEqual({ok:true});
  });
  return s;
}

it('links a near-continuously busy roller to upstream blocking, keeps unit counts over reload and translates the evidence', () => {
  const s = line();
  stepMany(s,data,599);
  expect(capacitySummary(s)?.signal).toBeUndefined();
  const restored = deserialize(serialize(s));
  stepMany(restored,data,5401);
  const report = capacitySummary(restored)!;
  expect(report.signal).toBe('blocked');
  expect(report.stations[0][0]).toBe('roller');
  expect(report.stations[1][0]).toBe('melter');
  expect(report.stations[0].slice(-2)).toEqual([199,20]);
  expect(report.stations[0][5]).toBe(6000);
  expect(report.stations[1][8]).toBeGreaterThan(600);
  const row = {debrief:{capacity:report}} as BoardRow;
  expect(capacityReview(row)).toContain('19.90 / 20.00');
  expect(capacityReview(row)).toContain('Possible bottleneck');
  lang.code = 'zh';
  expect(capacityReview(row)).toContain('可能是瓶頸');
  lang.code = 'en';
  expect(capacityReview({} as BoardRow)).toBe('');
});

it('keeps current capacity distinct from observed output after an upgrade and never invents counts for a legacy save', () => {
  const s = line();
  stepMany(s,data,6000);
  const roller = getEntity(s,5,2)!;
  expect(applyAction(s,data,{type:'upgrade', x:5,y:2})).toEqual({ok:true});
  const summary = capacitySummary(s)!;
  expect(summary.stations.find(x=>x[0]==='roller')!.slice(-2)).toEqual([199,25]);
  delete roller.completedUnits;
  stepMany(s,data,500);
  const legacy = capacitySummary(s)!;
  expect(legacy.stations.find(x=>x[0]==='roller')![9]).toBeNull();
  expect(legacy.signal).toBeUndefined();
});

it('counts installed, never-used equipment separately from removed and short-lived stations', () => {
  const s = line(['roller','melter']);
  stepMany(s,data,601);
  expect(applyAction(s,data,{type:'remove',x:3,y:2})).toEqual({ok:true});
  expect(applyAction(s,data,{type:'place',machine:'melter',x:3,y:2,dir:0})).toEqual({ok:true});
  stepMany(s,data,1);
  const report = capacitySummary(s)!;
  expect(report.signal).toBeUndefined();
  expect(report).toMatchObject({installed:2,idleCount:1,idleCost:150});
});

it('counts rejected inspections and all units of a multi-output batch', () => {
  const s = line(['inspector','sawmill']);
  const inspector = getEntity(s,1,2)!;
  const sawmill = getEntity(s,3,2)!;
  inspector.inBuf.any = [{ item:'steel_sheet',birth:0,defect:true }];
  const recipe = data.recipes[sawmill.recipe!];
  for (const [item,n] of Object.entries(recipe.inputs)) {
    sawmill.inBuf[item] = Array.from({length:n},()=>({item,birth:0}));
  }
  stepMany(s,data,200);
  expect(s.stats.defectsCaught).toBe(1);
  expect(inspector.completedUnits).toBe(1);
  expect(sawmill.completedUnits).toBe(3);
});

it('does not infer a constraint from utilization alone when the line is deliberately paced', () => {
  const s = line();
  expect(applyAction(s,data,{ type:'setRate', x:1,y:2,perMin:40 })).toEqual({ ok:true });
  stepMany(s,data,6000);
  const report = capacitySummary(s)!;
  expect(report.signal).toBeUndefined();
  const roller = report.stations.find(x=>x[0]==='roller')!;
  expect(roller[6] / roller[5]).toBeGreaterThan(.95);
  const extractor = report.stations.find(x=>x[0]==='extractor')!;
  expect(extractor[9]).toBe(400);
  expect(extractor[10]).toBeGreaterThan(40);
});

it('bounds the report on large layouts and omits empty factories', () => {
  const s = line([]);
  expect(capacitySummary(s)).toBeUndefined();
  for(let y=0;y<10;y+=2) for(let x=0;x<24;x+=2) applyAction(s,data,{type:'place',machine:'melter',x,y,dir:0});
  stepMany(s,data,600);
  const report = capacitySummary(s)!;
  expect(report.installed).toBeGreaterThan(12);
  expect(report.stations.length).toBe(12);
  expect(JSON.stringify(report).length).toBeLessThan(1500);
});
