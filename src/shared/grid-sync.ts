import { restoreGame, type GameState } from '../engine/engine';

// Keep the map in the authoritative baseline, but represent long uniform
// stretches as [length, value, ...]. Room checkpoints use the same codec.
// Local saves and older clients still use plain arrays.
const grids = ['blocked', 'locked', 'terrain', 'deposits', 'occ'] as const;

function runs(cells: readonly unknown[]) {
  const output: unknown[] = [];
  for (let i = 0; i < cells.length;) {
    let end = i + 1;
    while (end < cells.length && cells[end] === cells[i]) end++;
    output.push(end - i, cells[i]);
    i = end;
  }
  return output;
}

export function compactSnapshot(state: GameState): string {
  const data: Record<string, unknown> = { ...state, gridEncoding: 1 };
  for (const k of grids) data[k] = runs(state[k]);
  return JSON.stringify(data);
}

export function readSnapshot(json: string): GameState {
  const data = JSON.parse(json);
  if (data.gridEncoding === 1) {
    const size = data.width * data.height;
    if (!Number.isSafeInteger(size) || size < 1 || size > 1_000_000) throw Error('Invalid grid size');
    for (const k of grids) {
      const cells = new Array(size), list = data[k];
      let end = 0;
      if (!Array.isArray(list) || list.length % 2) throw Error('Invalid cell list');
      for (let i = 0; i < list.length; i += 2) {
        const n = list[i];
        if (!Number.isSafeInteger(n) || n < 1 || end + n > size) throw Error('Invalid cell count');
        cells.fill(list[i+1], end, end+n);
        end += n;
      }
      if (end !== size) throw Error('Incomplete grid');
      data[k] = cells;
    }
    delete data.gridEncoding;
  }
  return restoreGame(data);
}
