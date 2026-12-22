import { expect, it } from 'vitest';
import { decisionWindows } from '../src/client/investment-review';

it('compares equal intervals, excludes straddling observations and accounts for late entry', () => {
  const samples: [number,number,number][] = Array.from({length: 21},(_,i) => [i*100,i*100*i,i*2]);
  const pair = decisionWindows(samples, 1040, 0)!;
  expect(pair.map(x=>[x.start,x.end,x.throughput])).toEqual([[400,1000,12],[1100,1700,12]]);
  expect(pair[1].inventory).toBe(28);
  expect(decisionWindows(samples,1000,800)?.map(x=>[x.start,x.end])).toEqual([[800,1000],[1000,1200]]);
  expect(decisionWindows(samples,1040,1000)).toBeUndefined();
  expect(decisionWindows(samples,1950,0)).toBeUndefined();
});
