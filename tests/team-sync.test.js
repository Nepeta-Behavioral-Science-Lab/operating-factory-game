import { afterEach, describe, expect, it, vi } from 'vitest';
import { Room } from '../server/worker';
import { SyncBaseline } from '../src/client/sync-client';
import { readSnapshot } from '../src/shared/grid-sync';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(ctx) { this.ctx = ctx; }
  },
}));

function context() {
  const values = new Map();
  return {
    values,
    getWebSockets: () => [],
    storage: {
      kv: {
        get: key => structuredClone(values.get(key)),
        put: (key, value) => values.set(key, structuredClone(value)),
      },
      transactionSync(write) { write(); },
      get: async key => Array.isArray(key)
        ? new Map(key.filter(k => values.has(k)).map(k => [k, structuredClone(values.get(k))]))
        : structuredClone(values.get(key)),
      put: async (key, value) => {
        const entries = typeof key === 'string' ? [[key, value]] : Object.entries(key);
        for (const [k, v] of entries) values.set(k, structuredClone(v));
      },
      setAlarm: async () => {},
    },
  };
}

const TEAM_SYNC_MS = 35;
const rateOf = state => Object.values(state.entities).find(e => e.type === 'extractor')?.rateLimit;

/** Three teams of four compact-delta clients that rebuild their factory exactly as the browser does. */
async function teamRoom() {
  const ctx = context();
  const room = new Room(ctx);
  await room.init('TEAM24', 'Burst', 600, { teamSize: 4, teamCount: 3, expansion: false });
  const teams = await ctx.storage.get('teams');
  const players = [];
  for (const [t, team] of teams.entries()) {
    for (let i = 0; i < 4; i++) {
      const res = await room.fetch(new Request('https://room.test/join', {
        method: 'POST', body: JSON.stringify({ name: `S${t}-${i}`, team: team.code }),
      }));
      const { playerId } = await res.json();
      const baseline = new SyncBaseline();
      const player = {
        team: team.id, playerId, messages: [], views: [], savedRates: [],
        deserializeAttachment: vi.fn(() => ({ role: 'player', id: playerId, delta: 2 })),
        send(raw) {
          const msg = JSON.parse(raw);
          player.messages.push(msg);
          if (msg.t !== 'snapshot' && msg.t !== 'delta') return;
          const json = baseline.receive(msg);
          expect(json, 'a delta must apply to the client baseline').not.toBeNull();
          const view = readSnapshot(json);
          // Commit before visibility: what a teammate sees is already in the factory checkpoint.
          const saved = readSnapshot(ctx.values.get('s:' + team.id));
          player.savedRates.push(rateOf(saved));
          player.views.push(view);
        },
      };
      players.push(player);
    }
  }
  ctx.getWebSockets = role => role === 'player' ? players : [];
  await room.webSocketMessage({ deserializeAttachment: () => ({ role: 'host' }) }, '{"t":"start","force":true}');
  return { ctx, room, players, teams };
}

const act = (room, player, seq, action) => room.webSocketMessage(player, JSON.stringify({ t: 'act', seq, tick: 0, action }));
const lastAck = player => player.messages.filter(m => m.t === 'ack').at(-1);

afterEach(() => vi.useRealTimers());

describe('teammate updates', () => {
  it('shares saved changes once per burst and never crosses teams', async () => {
    vi.useFakeTimers();
    const { ctx, room, players, teams } = await teamRoom();
    const byTeam = id => players.filter(p => p.team === id);
    // Everyone starts from one full snapshot of their own factory.
    for (const p of players) expect(p.views).toHaveLength(1);
    const done = new Set();
    for (const team of teams) {
      const [lead] = byTeam(team.id);
      const sent = players.map(p => p.messages.length);
      await act(room, lead, 1, { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 });
      expect(lastAck(lead)).toMatchObject({ seq: 1, ok: true });
      done.add(team.id);
      vi.advanceTimersByTime(TEAM_SYNC_MS);
      players.forEach((p, i) => {
        expect(p.views.length).toBe(done.has(p.team) ? 2 : 1);
        if (p.team !== team.id) expect(p.messages.length).toBe(sent[i]);
      });
      expect(rateOf(byTeam(team.id)[3].views.at(-1))).toBeNull();
    }
    vi.advanceTimersByTime(TEAM_SYNC_MS);
    // A burst: every student edits the shared machine, interleaved across teams as they arrive.
    const counts = players.map(p => p.views.length);
    for (let i = 0; i < 4; i++) {
      for (const team of teams) {
        const p = byTeam(team.id)[i];
        await act(room, p, 2, { type: 'setRate', x: 1, y: 2, id: 1, perMin: 40 + i });
        expect(lastAck(p)).toMatchObject({ seq: 2, ok: true });
      }
    }
    // Even simultaneous changes by all four members need only one update per team.
    vi.advanceTimersByTime(TEAM_SYNC_MS - 1);
    players.forEach((p, i) => expect(p.views.length).toBe(counts[i]));
    vi.advanceTimersByTime(1);
    for (const [i, p] of players.entries()) {
      expect(p.views.length).toBe(counts[i] + 1);
      expect(p.views.map(rateOf)).toEqual(p.savedRates);
      const official = room.core.states.get(p.team);
      expect(rateOf(p.views.at(-1))).toBe(43);
      expect(rateOf(official)).toBe(43);
      expect(p.views.at(-1).tick).toBe(official.tick);
    }
    // Every update after the first snapshot was a delta that applied cleanly.
    for (const p of players) expect(p.messages.filter(m => m.t === 'snapshot')).toHaveLength(1);
    // Each socket's attachment is decoded once, however many messages it sends or receives.
    for (const p of players) expect(p.deserializeAttachment).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // A failed checkpoint is refused and never shown to teammates.
    vi.advanceTimersByTime(TEAM_SYNC_MS);
    const [lead, mate] = byTeam(teams[1].id);
    const before = mate.views.length;
    const put = vi.spyOn(ctx.storage.kv, 'put').mockImplementationOnce(() => { throw new Error('interrupted'); });
    await act(room, lead, 3, { type: 'setRate', x: 1, y: 2, id: 1, perMin: 99 });
    put.mockRestore();
    expect(lastAck(lead)).toMatchObject({ seq: 3, ok: false });
    vi.advanceTimersByTime(TEAM_SYNC_MS * 2);
    expect(mate.views.length).toBe(before);
    expect(rateOf(room.core.states.get(teams[1].id))).toBe(43);
  });

  it('loads a legacy checkpoint, saves an edit compactly and restores the entire factory', async () => {
    vi.useFakeTimers();
    const { ctx, players: [a, b] } = await teamRoom();
    const key = 's:' + a.team;
    const raw = ctx.storage.kv.get(key);
    const plain = JSON.stringify(readSnapshot(raw));
    expect(JSON.parse(raw).gridEncoding).toBe(1);
    expect(raw.length).toBeLessThan(plain.length / 2);
    ctx.storage.kv.put(key, plain);
    const resumed = new Room(ctx);
    await act(resumed, a, 1, { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 });
    expect(lastAck(a)).toMatchObject({ ok: true });
    await act(resumed, b, 2, { type: 'setRate', x: 1, y: 2, id: 1, perMin: 30 });
    expect(lastAck(b)).toMatchObject({ ok: true });
    vi.advanceTimersByTime(TEAM_SYNC_MS);
    const saved = ctx.storage.kv.get(key);
    expect(JSON.parse(saved)).toMatchObject({ gridEncoding: 1, roundTrace: expect.any(Object) });
    const restored = new Room(ctx);
    await restored.webSocketMessage(b, '{"t":"sync"}');
    expect(JSON.stringify(restored.core.states.get(a.team))).toEqual(JSON.stringify(resumed.core.states.get(a.team)));
    expect(rateOf(b.views.at(-1))).toBe(30);
    expect(b.views.at(-1).roundTrace).toBeUndefined();
    expect(b.deserializeAttachment).toHaveBeenCalledTimes(3);
  });

  it('recovers a saved edit on the first alarm if a restart drops the team timer', async () => {
    vi.useFakeTimers();
    const { ctx, room, players: [a, b, , , other] } = await teamRoom();
    await act(room, a, 1, { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 });
    expect(lastAck(a)).toMatchObject({ ok: true });
    expect(b.views).toHaveLength(1);
    vi.clearAllTimers(); // Only storage and the sockets survive the worker restart.
    const resumed = new Room(ctx);
    vi.advanceTimersByTime(5000);
    await resumed.alarm();
    expect(b.views).toHaveLength(2);
    expect(Object.values(b.views.at(-1).entities)[0]).toMatchObject({ type: 'extractor', id: 1 });
    expect(b.views.at(-1).tick).toBe(50);
    expect(Object.values(other.views.at(-1).entities)).toHaveLength(0);
    vi.advanceTimersByTime(5000);
    await resumed.alarm();
    expect(b.views).toHaveLength(2);
  });

  it('refreshes paused teams once on restore without advancing production', async () => {
    vi.useFakeTimers();
    const { ctx, room, players: [a, b] } = await teamRoom();
    await act(room, a, 1, { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 });
    await room.webSocketMessage({ deserializeAttachment: () => ({ role: 'host' }) }, '{"t":"pause"}');
    vi.clearAllTimers();
    const count = b.views.length;
    const resumed = new Room(ctx);
    vi.advanceTimersByTime(5000);
    await resumed.alarm();
    expect(b.views).toHaveLength(count + 1);
    expect(b.views.at(-1).tick).toBe(0);
    expect(rateOf(b.views.at(-1))).toBeNull();
    await resumed.alarm();
    expect(b.views).toHaveLength(count + 1);
  });

  it('sends a trailing update with the latest change when edits continue past the interval', async () => {
    vi.useFakeTimers();
    const { room, players } = await teamRoom();
    const [a, b] = players;
    await act(room, a, 1, { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 });
    // A drag: one edit every 20 ms for 200 ms is sent at most once per interval, ending on the final value.
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(20);
      await act(room, i % 2 ? a : b, 2 + i, { type: 'setRate', x: 1, y: 2, id: 1, perMin: 10 + i });
    }
    vi.advanceTimersByTime(TEAM_SYNC_MS);
    // Initial snapshot and one update per pair of edits, including the last edit.
    expect(b.views).toHaveLength(7);
    expect(rateOf(b.views.at(-1))).toBe(19);
    expect(rateOf(a.views.at(-1))).toBe(19);
    expect(vi.getTimerCount()).toBe(0);
  });
});
