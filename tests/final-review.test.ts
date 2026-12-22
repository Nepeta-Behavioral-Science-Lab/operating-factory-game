import { expect, it } from 'vitest';
import { RoomCore, resultsCsv } from '../server/room-core';
import { winningPlan } from '../src/client/winning-plan';
import { historyCsv } from '../src/client/operations';

it('shares a read-only plan after finalisation, with escaped names and exact cost columns',()=>{
  const room=new RoomCore({code:'ABC234', title:'Test',hostKey:'k',mapId:'starter-workshop',durationSec:600,status:'lobby',createdAt:1,startedAt:0,endedAt:0,seed:5});
  const a=room.join('<b>A</b>',1);
  if (!a.ok) throw new Error();
  room.start(1);
  expect(room.act(a.player.id,{type:'place',machine:'extractor',dir:0,x:1,y:2},0,1).ok).toBe(true);
  expect(room.leaderboard()[0].winnerLayout).toBeUndefined();
  room.end(20001);
  const board=room.leaderboard();
  const plan=winningPlan(board);
  expect(plan).toContain('<rect');
  expect(plan).not.toContain('<b>');
  // A co-winner from another heat can appear first without the heat's winning layout.
  const tied = { ...board[0], name: 'Team 100', id: 'T100', winnerLayout: undefined };
  expect(winningPlan([tied, ...board])).toBe(plan);
  expect(winningPlan([tied, { ...board[0], rank: 2 }])).toBe('');
  const [,head,line]=resultsCsv(room,board).trimEnd().split('\n');
  expect(line.split(',')).toHaveLength(head.split(',').length);
  expect(Number(line.split(',')[head.split(',').indexOf('net_construction')])).toBeGreaterThan(0);
  const history=historyCsv(room.states.get(a.player.id)!).trimEnd().split('\r\n');
  expect(history).toHaveLength(3);
  expect(history[2].split(',')[0]).toBe('20');
  expect(history[2].split(',')[3]).toBe('');
});
