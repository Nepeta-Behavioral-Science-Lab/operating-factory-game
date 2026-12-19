import { expect, it } from 'vitest';
import { DEFAULT_DATA as d, LEVELS, STARTER_MAP, applyAction, checksum, createGame, createLevelGame, deserialize, serialize, stepMany, type Action } from '../src/engine';
import { MAX_DECISIONS, replayLayout } from '../src/engine/replay';

it('reconstructs edits in the same tick, including a bulk sale and undo, without mutating the simulation', () => {
  const s = createGame(STARTER_MAP);
  s.cash = 10000;
  const edit = (a: Action) => expect(applyAction(s,d,a).ok).toBe(true);
  const at = {x:3,y:2};
  edit({type:'place',machine:'melter',...at,dir:0});
  expect(applyAction(s,d,{type:'place',machine:'melter',...at,dir:0}).ok).toBe(false);
  edit({type:'upgrade',...at});
  edit({type:'place',machine:'conveyor',x:5,y:2,dir:0});
  edit({type:'rotate',x:5,y:2});
  stepMany(s,d,120);
  edit({type:'sell',...at,w:3,h:1});
  edit({type:'undoSell'});
  expect(s.replay?.events).toHaveLength(6);
  const before = serialize(s);
  const frame = replayLayout(s);
  expect(frame(0)).toEqual([]);
  expect(frame(1)).toMatchObject([{type:'melter',level:1}]);
  expect(frame(3)).toMatchObject([{type:'melter',level:2},{type:'conveyor',dir:0}]);
  expect(frame(4)[1].dir).toBe(1);
  expect(frame(5)).toEqual([]);
  expect(frame(6)).toHaveLength(2);
  expect(serialize(s)).toBe(before);
  expect(replayLayout(deserialize(before))(3)).toEqual(frame(3));
  const hash = checksum(s);
  delete s.replay;
  expect(checksum(s)).toBe(hash);
  expect(deserialize(serialize(s)).replay?.partial).toBe(true);
});

it('keeps older machines in the first retained frame after trimming the decision log', () => {
  const s = createGame(STARTER_MAP);
  applyAction(s,d,{type:'place',machine:'conveyor',x:5,y:2,dir:0});
  for (let i=0;i<MAX_DECISIONS+3;i++) applyAction(s,d,{type:'rotate',x:5,y:2});
  expect(s.replay?.partial).toBe(true);
  expect(s.replay?.events).toHaveLength(MAX_DECISIONS);
  expect(replayLayout(s)(0)).toMatchObject([{type:'conveyor',dir:3}]);
});

it('does not log lesson setup or accept oversized or invalid replay metadata from saves', () => {
  const s = createLevelGame(LEVELS[3],d);
  expect(s.replay!.events).toHaveLength(0);
  expect(replayLayout(s)(0).length).toBeGreaterThan(0);
  for (const events of [[null],[[1,'place','',[]]], [[0,'place','', [['melter','<svg>',2,0,1]]]], Array(MAX_DECISIONS+1).fill([0,'place','',[]])]) {
    expect(deserialize(JSON.stringify({...s,replay:{events}})).replay).toEqual({events:[],partial:true});
  }
});
