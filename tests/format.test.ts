import { it, expect } from 'vitest';
import { AUTOMATED_ERROR, RoomCore } from '../server/room-core';
import { competitionFormatError } from '../server/governance';
import { automatedProductionError } from '../src/shared/protocol';

it('validates preparation and tournament duration', () => {
  expect(automatedProductionError(false,0)).toBeNull();
  expect(automatedProductionError(true,0)).toBeTruthy();
  expect(automatedProductionError(true,60)).toBeNull();
  expect(competitionFormatError('tournament',1)).toBeTruthy();
  expect(competitionFormatError('tournament',5)).toBeNull();
  expect(competitionFormatError('formal',1)).toBeNull();
});

it('locks an automatic factory on the production boundary even before tick one after a pause', () => {
  const room = new RoomCore({code:'FORM23', title:'Formal', hostKey:'k', mapId:'starter-workshop',
    durationSec:600, status:'lobby', createdAt:1000, startedAt:0, endedAt:0, seed:7, preparationSec:60,
    automatedProduction:true, lockEnrollment:true, competitionFormat:'formal'});
  const j = room.join('Student',1000);
  if (!j.ok) throw Error(j.error);
  expect(room.start(2000)).toBeNull();
  expect(room.setPaused(true,54000)).toBeNull();
  expect(room.setPaused(false,55000)).toBeNull();
  const place = {type:'place',machine:'extractor',x:1,y:2,dir:0} as const;
  expect(room.act(j.player.id,place,0,62999,true).ok).toBe(true);
  for (const t of [63000,63001,63100]) {
    expect(room.act(j.player.id,{type:'remove',x:1,y:2},0,t)).toMatchObject({ok:false,error:AUTOMATED_ERROR});
  }
  expect(room.join('Late',63000).ok).toBe(false);
  room.end(73000);
  expect(room.resultsHeld).toBe(true);
  expect(room.leaderboard()[0].machines).toBe(1);
  expect(room.releaseResults()).toBeNull();
  expect(room.resultsHeld).toBe(false);
  expect(room.restartRound(80000)).toBeTruthy();
});
