import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_DATA, STARTER_MAP, applyAction, createGame, deserialize, serialize, stepMany, type GameState } from '../src/engine';
import { applyPatch, diffJson, hashText, patchSerialized } from '../src/shared/state-sync';
import type { ServerMsg } from '../src/shared/protocol';
import { PARSED_CACHE_LIMIT, SnapshotSync, type SyncBatch } from '../server/sync';
import { LatencyMeter, SyncBaseline, syncPhase, syncStatusText } from '../src/client/sync-client';

type StateMsg = Extract<ServerMsg, { t: 'snapshot' | 'delta' }>;

function factory(): GameState {
  const g = createGame(STARTER_MAP, 7);
  for (const a of [
    { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 },
    { type: 'place', machine: 'melter', x: 3, y: 2, dir: 0 },
    { type: 'place', machine: 'roller', x: 5, y: 2, dir: 0 },
  ] as const) expect(applyAction(g, DEFAULT_DATA, a).ok).toBe(true);
  stepMany(g, DEFAULT_DATA, 50);
  return g;
}

/** A teammate's edit after some simulated time, as the server would serialize it. */
function edited(g: GameState): GameState {
  const next = deserialize(serialize(g));
  stepMany(next, DEFAULT_DATA, 10);
  expect(applyAction(next, DEFAULT_DATA, { type: 'place', machine: 'sales_dock', x: 7, y: 2, dir: 0 }).ok).toBe(true);
  return next;
}

const parse = (s: string) => JSON.parse(s) as StateMsg;

describe('JSON delta', () => {
  it('round-trips real factory edits, removals and array changes byte for byte', () => {
    const a = factory();
    const b = edited(a);
    expect(applyAction(b, DEFAULT_DATA, { type: 'remove', x: 5, y: 2 }).ok).toBe(true);
    const [sa, sb] = [serialize(a), serialize(b)];
    const ops = diffJson(JSON.parse(sa), JSON.parse(sb));
    expect(ops.length).toBeGreaterThan(0);
    expect(patchSerialized(sa, ops, hashText(sb))).toBe(sb);
    expect(deserialize(patchSerialized(sa, ops, hashText(sb))!).tick).toBe(b.tick);
  });

  it('keeps key order and handles arrays, named keys and whole replacement', () => {
    const cases: [unknown, unknown][] = [
      [{ a: 1, b: [1, 2, 3] }, { a: 1, b: [1, 5] }],
      [{ a: 1, b: [1] }, { a: 1, b: [1, 2, { x: null }] }],
      [{ a: 1, b: 2 }, { b: 2, a: 1 }],
      [{ a: 1 }, { a: 1, z: 3 }],
      [{ e: { 5: 'x', 9: 'y' } }, { e: { 2: 'w', 9: 'y', 12: 'z' } }],
      [{ a: 1 }, [1, 2]],
      [null, { a: 1 }],
    ];
    for (const [a, b] of cases) {
      const patched = applyPatch(structuredClone(a), diffJson(a, b));
      expect(JSON.stringify(patched)).toBe(JSON.stringify(b));
    }
  });

  it('rejects unsafe or missing paths instead of corrupting the baseline', () => {
    expect(() => applyPatch({}, [[0, ['__proto__', 'x'], 1]])).toThrow();
    expect(() => applyPatch({}, [[0, ['missing', 'x'], 1]])).toThrow();
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(patchSerialized('{"a":1}', [[0, ['a'], 2]], hashText('{"a":3}'))).toBeNull();
  });
});

describe('server snapshot sync', () => {
  it('keeps legacy full snapshots for clients that did not negotiate', () => {
    const sync = new SnapshotSync();
    const ws = {};
    const json = serialize(factory());
    for (let i = 0; i < 2; i++) {
      const m = parse(sync.message(ws, 'T1', json, 5, false));
      expect(m).toEqual({ t: 'snapshot', state: json, serverTime: 5 });
    }
  });

  it('sends a much smaller delta for a matching baseline, shared across a team burst', () => {
    const sync = new SnapshotSync();
    const [a, b] = [{}, {}];
    const s1 = serialize(factory());
    const s2 = serialize(edited(deserialize(s1)));
    const clientA = new SyncBaseline();
    const clientB = new SyncBaseline();
    expect(clientA.receive(parse(sync.message(a, 'T1', s1, 1, true)))).toBe(s1);
    expect(clientB.receive(parse(sync.message(b, 'T1', s1, 1, true)))).toBe(s1);
    const batch: SyncBatch = new Map();
    const raw = sync.message(a, 'T1', s2, 2, true, batch);
    const m = parse(raw);
    expect(m.t).toBe('delta');
    // Payload benefit: a single placement is far smaller than the factory.
    expect(raw.length).toBeLessThan(s2.length * 0.2);
    expect(sync.message(b, 'T1', s2, 2, true, batch)).toBe(raw);
    expect(clientA.receive(m)).toBe(s2);
    expect(clientB.receive(parse(raw))).toBe(s2);
    // No change still answers a sync request, with no operations.
    const same = parse(sync.message(a, 'T1', s2, 3, true));
    expect(same).toMatchObject({ t: 'delta', ops: [] });
    expect(clientA.receive(same)).toBe(s2);
  });

  it('falls back to a full snapshot when the client baseline diverges', () => {
    const sync = new SnapshotSync();
    const ws = {};
    const s1 = serialize(factory());
    const s2 = serialize(edited(deserialize(s1)));
    const client = new SyncBaseline();
    client.receive(parse(sync.message(ws, 'T1', s1, 1, true)));
    const delta = parse(sync.message(ws, 'T1', s2, 2, true));
    // A diverged copy (wrong revision, or matching revision with different contents) is refused.
    const stale = new SyncBaseline();
    expect(stale.receive(delta)).toBeNull();
    const corrupt = new SyncBaseline();
    expect(s1).toContain('"seed":7,');
    corrupt.receive({ t: 'snapshot', state: s1.replace('"seed":7,', '"seed":8,'), serverTime: 1, rev: (delta as { base: number }).base });
    expect(corrupt.receive(delta)).toBeNull();
    expect(corrupt.rev).toBeUndefined();
    // The client asks for full sync; the server drops its baseline and sends everything.
    sync.forget(ws);
    const full = parse(sync.message(ws, 'T1', s2, 3, true));
    expect(full.t).toBe('snapshot');
    expect(corrupt.receive(full)).toBe(s2);
    expect(client.receive(delta)).toBe(s2);
  });

  it('sends full snapshots after reconnects, round changes, restarts and factory changes', () => {
    const s1 = serialize(factory());
    const s2 = serialize(edited(deserialize(s1)));
    const sync = new SnapshotSync();
    const old = {};
    sync.message(old, 'T1', s1, 1, true);
    // A reconnect is a new socket with no baseline.
    expect(parse(sync.message({}, 'T1', s2, 2, true)).t).toBe('snapshot');
    expect(parse(sync.message(old, 'T2', s2, 2, true)).t).toBe('snapshot');
    const ws = {};
    sync.message(ws, 'T1', s1, 1, true);
    sync.reset();
    expect(parse(sync.message(ws, 'T1', s2, 3, true)).t).toBe('snapshot');
    // A restarted Worker has a new instance with no baselines.
    expect(parse(new SnapshotSync().message(ws, 'T1', s2, 4, true)).t).toBe('snapshot');
  });

  it('reconnect recovery: the client drops its baseline and accepts the next full snapshot', () => {
    const sync = new SnapshotSync();
    const s1 = serialize(factory());
    const s2 = serialize(edited(deserialize(s1)));
    const client = new SyncBaseline();
    client.receive(parse(sync.message({}, 'T1', s1, 1, true)));
    client.clear(); // connection lost
    const fresh = {};
    const first = parse(sync.message(fresh, 'T1', s2, 2, true));
    expect(first.t).toBe('snapshot');
    expect(client.receive(first)).toBe(s2);
    // Legacy snapshot without a revision clears any baseline so no later delta applies.
    client.receive({ t: 'snapshot', state: s1, serverTime: 3 });
    expect(client.rev).toBeUndefined();
  });

  it('decodes each revision once across consecutive team updates, with exact results for older baselines', () => {
    const sync = new SnapshotSync();
    const [a, b, late] = [{}, {}, {}];
    const states = [factory()];
    for (const perMin of [40, 50, 60]) {
      const next = deserialize(serialize(states.at(-1)!));
      stepMany(next, DEFAULT_DATA, 10);
      expect(applyAction(next, DEFAULT_DATA, { type: 'setRate', x: 1, y: 2, perMin }).ok).toBe(true);
      states.push(next);
    }
    const [s1, s2, s3, s4] = states.map(serialize);
    const clients = new Map([a, b, late].map(ws => [ws, new SyncBaseline()]));
    /** Sends one team update and returns how often the server decoded JSON to build it. */
    const update = (json: string, sockets: object[]) => {
      const batch: SyncBatch = new Map();
      const spy = vi.spyOn(JSON, 'parse');
      let raw: string[];
      let decoded: number;
      try {
        raw = sockets.map(ws => sync.message(ws, 'T1', json, 1, true, batch));
        decoded = spy.mock.calls.length;
      } finally { spy.mockRestore(); }
      const messages = raw.map(parse);
      messages.forEach((m, i) => expect(clients.get(sockets[i])!.receive(m)).toBe(json));
      return { decoded, messages };
    };
    update(s1, [a, b, late]);
    // The first diff decodes both revisions; later updates reuse the previous target.
    expect(update(s2, [a, b]).decoded).toBe(2);
    expect(update(s3, [a, b]).decoded).toBe(1);
    // A socket that missed updates gets a correct delta from its own older baseline.
    const { messages: [toA, toLate, toB] } = update(s4, [a, late, b]);
    expect([toA.t, toLate.t]).toEqual(['delta', 'delta']);
    expect(toB).toEqual(toA);
    expect(toLate).not.toEqual(toA);
    // A reset drops the decoded copies along with every baseline.
    sync.reset();
    expect(parse(sync.message(a, 'T1', s1, 1, true)).t).toBe('snapshot');
    expect((sync as unknown as { parsed: Map<string, unknown> }).parsed.size).toBe(0);
  });

  it('bounds the decoded copies in a large solo room', () => {
    const sync = new SnapshotSync();
    const s1 = serialize(factory());
    const s2 = serialize(edited(deserialize(s1)));
    for (let i = 0; i < PARSED_CACHE_LIMIT + 20; i++) {
      const ws = {};
      sync.message(ws, 'P' + i, s1, 1, true);
      expect(parse(sync.message(ws, 'P' + i, s2, 2, true)).t).toBe('delta');
    }
    expect((sync as unknown as { parsed: Map<string, unknown> }).parsed.size).toBe(PARSED_CACHE_LIMIT);
  });

  it('prefers the full snapshot when a delta would not save space', () => {
    const sync = new SnapshotSync();
    const ws = {};
    sync.message(ws, 'F', JSON.stringify({ a: [1, 2, 3] }), 1, true);
    expect(parse(sync.message(ws, 'F', JSON.stringify({ b: [4, 5, 6] }), 2, true)).t).toBe('snapshot');
  });
});

describe('client sync status', () => {
  it('measures latency and describes pending changes in both languages', () => {
    const meter = new LatencyMeter();
    meter.begin(1, 100);
    meter.end(1, 180);
    meter.end(99, 500);
    expect(meter.ms).toBe(80);
    meter.begin(-1, 1000);
    meter.end(-1, 1180);
    expect(meter.ms).toBe(110);
    meter.reset();
    expect(meter.ms).toBeUndefined();
    expect(syncPhase(false, true, 0, false)).toBe('offline');
    expect(syncPhase(true, false, 0, false)).toBe('syncing');
    expect(syncPhase(true, true, 2, false)).toBe('pending');
    expect(syncPhase(true, true, 0, false)).toBe('synced');
    const en: Record<string, string> = { syncPending: '{n} change(s) awaiting server confirmation', syncLatency: 'Latency', syncUpToDate: 'Synced', syncing: 'Syncing' };
    expect(syncStatusText(k => en[k], 'pending', 2, 80)).toBe('2 change(s) awaiting server confirmation · Latency 80 ms');
    expect(syncStatusText(k => en[k], 'synced', 0)).toBe('Synced');
    expect(syncStatusText(k => en[k], 'offline', 0, 5)).toBe('');
  });
});
