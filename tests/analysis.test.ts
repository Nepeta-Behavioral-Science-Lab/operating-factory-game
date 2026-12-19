import { expect, it } from 'vitest';
import { DEFAULT_DATA as data, LEVELS, STARTER_MAP, createGame, applyAction, createLevelGame, getEntity, stepMany, serialize, deserialize } from '../src/engine';
import { observed, littleCheck } from '../src/engine/analysis';
import { assistanceFor } from '../src/shared/protocol';

it('defaults rooms to standard, switches off help in exams and restores analysis at the end', () => {
  expect(assistanceFor(null)).toBe('standard');
  expect(assistanceFor({status:'running',assistance:'exam'})).toBe('exam');
  expect(assistanceFor({status:'ended',assistance:'exam'})).toBe('guided');
});

it('measures each tick once and flags startup and non-conserved flows', () => {
  const s = createLevelGame(LEVELS[3],data);
  expect(littleCheck(s,data).reason).toBe('startup');
  applyAction(s,data,{type:'setRate',x:1,y:2,perMin:30});
  stepMany(s,data,1800);
  const e = getEntity(s,1,2)!;
  expect(observed(e)).toMatchObject({total:1800,busy:0.25});
  expect(littleCheck(s,data)).toMatchObject({reason:null,predicted:3.75,error:0});
  expect(deserialize(serialize(s)).stats.history).toHaveLength(18);
  const batch = createLevelGame(LEVELS[1],data);
  expect(littleCheck(batch,data).reason).toBe('startup');
  stepMany(batch,data,600);
  expect(littleCheck(batch,data).reason).toBe('mixed');
  stepMany(s,data,11000);
  expect(s.stats.history).toHaveLength(120);
});

import { comparisons, comparePeriods } from '../src/engine/analysis';

it('compares profit flows in separate minutes and avoids misleading payback', () => {
  const s = createLevelGame(LEVELS[1],data);
  const base = { rate:20, lead:15, wip:5, spent:250 };
  s.stats.history=[
    {...base,tick:600,profit:60}, {...base,tick:1200,profit:120},
    {...base,tick:1800,profit:198,spent:400},
  ];
  const [first,second,third]=comparisons(s,data);
  expect(comparePeriods(first,second,data)?.payback).toBeNull();
  expect(comparePeriods(first,second,data)?.returnPercent).toBeNull();
  expect(comparePeriods(second,third,data)).toEqual({invested:150,gain:18,returnPercent:12,payback:150/18});
  expect(comparePeriods(second,{...third,operatingPerMin:30},data)?.returnPercent).toBe(-20);
  expect(comparePeriods(second,{...third,tick:1799},data)).toBeNull();
  expect(comparePeriods(second,{...third,operatingPerMin:30},data)?.payback).toBeNull();
});

it('preserves idle samples and separate full minutes after the last machine is sold',()=>{
  const s=createGame(STARTER_MAP,1,{openMap:true});
  expect(applyAction(s,data,{type:'place',machine:'extractor',x:1,y:2,dir:0}).ok).toBe(true);
  stepMany(s,data,600);
  expect(applyAction(s,data,{type:'remove',x:1,y:2}).ok).toBe(true);
  stepMany(s,data,600);
  expect(s.stats.history).toHaveLength(12);
  const windows=comparisons(s,data);
  const a=windows[0], b=windows.at(-1)!;
  expect(b).toMatchObject({tick:1200,wip:0,rate:0,lead:null});
  expect(comparePeriods(a,b,data)?.returnPercent).toBeNull();
});
