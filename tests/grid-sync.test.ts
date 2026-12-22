import { expect, it } from 'vitest';
import { DEFAULT_DATA, STARTER_MAP, applyAction, createGame, deserialize, serialize, stepMany } from '../src/engine';
import { compactSnapshot, readSnapshot } from '../src/shared/grid-sync';
import { SnapshotSync } from '../server/sync';
import { SyncBaseline } from '../src/client/sync-client';

it('restores all grid cells on initial load, changes and fallback for mixed clients', () => {
  const game = createGame(STARTER_MAP, 7, { openMap:true, openFloors:true, advanced:true });
  const server = new SnapshotSync();
  const clients = [new SyncBaseline(),new SyncBaseline(),new SyncBaseline()];
  for (const tick of [0,1,600]) {
    if (tick===1) expect(applyAction(game, DEFAULT_DATA, {type:'place',machine:'extractor',x:1,y:2,dir:0}).ok).toBe(true);
    stepMany(game,DEFAULT_DATA,tick-game.tick);
    const plain = serialize(game);
    const batch = new Map<string,string>();
    clients.forEach((socket,version) => {
      const packed = version === 2;
      const wire = server.message(socket,packed?'compact/T1':'T1',packed?compactSnapshot(game):plain,1000+tick,version>0,batch);
      const msg = JSON.parse(wire);
      if (!version) expect(msg.state).toBe(plain);
      if (packed && !tick) expect(wire.length).toBeLessThan(plain.length / 3);
      const next = socket.receive(msg);
      expect(next).toBeTruthy();
      expect(readSnapshot(next!)).toEqual(deserialize(plain));
    });
    if (tick===1) server.reset();
  }
});

it('rejects truncated or invalid compact grids', () => {
  const data = JSON.parse(compactSnapshot(createGame(STARTER_MAP, 7)));
  for (const occ of [[-1,1],[1,1],[1],[data.width * data.height+1,1]]) {
    expect(() => readSnapshot(JSON.stringify({...data,occ}))).toThrow();
  }
});
