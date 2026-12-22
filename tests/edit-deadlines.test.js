import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Room } from '../server/worker';
import { AUTOMATED_ERROR } from '../server/room-core';
import {
  CUTOFF_WARN_MS, PREP_SUMMARY_MS, lateKind, newLedger, recordAck, recordDisconnect, syncNotices, syncStatusText,
} from '../src/client/sync-client';
import { setLang, t } from '../src/client/i18n';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class { constructor(ctx) { this.ctx = ctx; } },
}));

function context(sockets = []) {
  let values = new Map();
  return {
    getWebSockets: role => sockets.filter(ws => !role || ws.deserializeAttachment().role === role),
    storage: {
      kv: {
        get: key => structuredClone(values.get(key)),
        put: (key, value) => values.set(key, structuredClone(value)),
        list: () => [],
      },
      transactionSync(write) {
        const before = new Map(values);
        try { return write(); } catch (err) { values = before; throw err; }
      },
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

const host = { deserializeAttachment: () => ({ role: 'host' }), send: vi.fn() };
const student = id => ({ deserializeAttachment: () => ({ role: 'player', id }), send: vi.fn() });
const acks = ws => ws.send.mock.calls.map(([raw]) => JSON.parse(raw)).filter(m => m.t === 'ack');
// (1, 2) is a deposit on the starter map; the other cells only take processing machines.
const place = (x, machine = x === 1 ? 'extractor' : 'melter') => ({ type: 'place', x, y: 2, dir: 0, machine });

async function joined(room, name) {
  const res = await room.fetch(new Request('https://room.test/join', { method: 'POST', body: JSON.stringify({ name }) }));
  return (await res.json()).playerId;
}

const START = 1_000_000;

describe('server marks commands received after a deadline', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START); });
  afterEach(() => vi.useRealTimers());

  it('accepts a preparation edit just before the cutoff and flags one received at the cutoff as late', async () => {
    const room = new Room(context());
    await room.init('ABC234', 'Class', 600, { preparationSec: 120, expansion: false });
    const ws = student(await joined(room, 'Sam'));
    const act = (seq, action, preparing) => room.webSocketMessage(ws, JSON.stringify({ t: 'act', seq, tick: 0, action, ...(preparing && { preparing }) }));
    await room.webSocketMessage(host, '{"t":"start"}');
    const production = START + 120_000;
    vi.setSystemTime(production - 1);
    await act(1, place(1), true);
    vi.setSystemTime(production);
    // The client still believed it was preparing when it sent this one.
    await act(2, place(3), true);
    await act(3, place(5), false);
    expect(acks(ws)).toEqual([
      expect.objectContaining({ seq: 1, ok: true }),
      expect.objectContaining({ seq: 2, ok: false, late: 'preparation', error: 'Preparation has ended. Check your layout before continuing.' }),
      expect.objectContaining({ seq: 3, ok: true }),
    ]);
    expect(acks(ws)[0]).not.toHaveProperty('late');
    expect(acks(ws)[2]).not.toHaveProperty('late');
    // A pause is not a deadline.
    await room.webSocketMessage(host, '{"t":"pause"}');
    await act(4, place(7), false);
    expect(acks(ws).at(-1)).toMatchObject({ seq: 4, ok: false, error: 'The competition is paused.' });
    expect(acks(ws).at(-1)).not.toHaveProperty('late');
    await room.webSocketMessage(host, '{"t":"resume"}');
    vi.setSystemTime(production + 600_000);
    await act(5, place(9), false);
    expect(acks(ws).at(-1)).toMatchObject({ seq: 5, ok: false, error: 'Time is up.', late: 'end' });
  });

  it('flags automated production edits and a campaign heat fenced at its common cutoff', async () => {
    const auto = new Room(context());
    await auto.init('ABC234', 'Class', 600, { preparationSec: 60, automatedProduction: true, lockEnrollment: true, expansion: false });
    const ws = student(await joined(auto, 'Ann'));
    await auto.webSocketMessage(host, '{"t":"start"}');
    vi.setSystemTime(START + 60_001);
    await auto.webSocketMessage(ws, JSON.stringify({ t: 'act', seq: 1, tick: 0, action: place(1) }));
    expect(acks(ws).at(-1)).toMatchObject({ ok: false, error: AUTOMATED_ERROR, late: 'preparation' });

    const heat = new Room(context());
    const code = 'CABCDEF';
    await heat.campaignInit('DEF234', code, 'Class', 600, { expansion: false }, 7);
    const { playerId } = await heat.campaignJoin(code, 'r1', 'Bo', null);
    await heat.campaignClock(code, START + 60_001, 0);
    const bo = student(playerId);
    await heat.webSocketMessage(bo, JSON.stringify({ t: 'act', seq: 1, tick: 0, action: place(1) }));
    await heat.campaignFreeze(code, Date.now());
    await heat.webSocketMessage(bo, JSON.stringify({ t: 'act', seq: 2, tick: 0, action: place(3) }));
    expect(acks(bo)).toEqual([
      expect.objectContaining({ seq: 1, ok: true }),
      expect.objectContaining({ seq: 2, ok: false, error: 'Time is up.', late: 'end' }),
    ]);
  });
});

describe('student edit ledger', () => {
  afterEach(() => { setLang('en'); vi.unstubAllGlobals(); });
  beforeEach(() => { vi.stubGlobal('document', { documentElement: {} }); setLang('en'); });

  it('classifies late refusals from current and older servers alike', () => {
    expect(lateKind({ ok: false, error: 'Time is up.', late: 'end' })).toBe('end');
    // Older servers send only the text.
    expect(lateKind({ ok: false, error: 'Time is up.' })).toBe('end');
    expect(lateKind({ ok: false, error: 'Preparation has ended. Check your layout before continuing.' })).toBe('preparation');
    expect(lateKind({ ok: false, error: AUTOMATED_ERROR })).toBe('preparation');
    expect(lateKind({ ok: false, error: 'Not enough money.' })).toBeUndefined();
    expect(lateKind({ ok: false, error: 'Not enough money.', late: 'bogus' })).toBeUndefined();
    expect(lateKind({ ok: true, late: 'end' })).toBeUndefined();
    const current = newLedger(), legacy = newLedger();
    for (const [ledger, ack] of [[current, { late: 'preparation' }], [legacy, {}]]) {
      recordAck(ledger, { tick: 0, preparing: true }, { ok: false, error: 'Preparation has ended. Check your layout before continuing.', ...ack });
      recordAck(ledger, { tick: 0, preparing: true }, { ok: false, error: 'This cell is occupied.' });
      recordAck(ledger, { tick: 0, preparing: true }, { ok: true });
    }
    expect(current).toEqual(legacy);
    expect(current).toMatchObject({ prepConfirmed: 1, prepRefused: 1, latePrep: 1, lateEnd: 0 });
  });

  it('separates confirmed, awaiting, late and uncertain edits around the preparation cutoff', () => {
    const ledger = newLedger();
    for (let i = 0; i < 3; i++) recordAck(ledger, { tick: 0, preparing: true }, { ok: true });
    const view = (over = {}) => syncNotices(t, { open: true, prepPending: 2, ledger, toProduction: 40_000, timeUp: false, ...over });
    expect(view()).toEqual([{ level: 'info', key: 'prepEditsStatus', text: 'Preparation edits · 3 confirmed · 2 pending' }]);
    const near = view({ toProduction: CUTOFF_WARN_MS });
    expect(near.map(n => n.key)).toEqual(['prepEditsStatus', 'prepCutoffPending']);
    expect(near[1]).toMatchObject({ level: 'warn', text: expect.stringContaining('Still pending · 2') });
    // The local clock passed the cutoff before the server answered: nothing is called accepted yet.
    const crossing = view({ toProduction: -400 });
    expect(crossing.map(n => n.key)).toEqual(['prepAwaitingDecision', 'prepClosedSummary']);
    expect(crossing[0].text).toContain('Preparation edits awaiting confirmation · 2');
    expect(crossing[1].text).toBe('Preparation ended. Confirmed changes · 3.');
    recordAck(ledger, { tick: 0, preparing: true }, { ok: true });
    recordAck(ledger, { tick: 0, preparing: true }, { ok: false, error: 'Preparation has ended. Check your layout before continuing.', late: 'preparation' });
    const settled = view({ prepPending: 0, toProduction: -2_000 });
    expect(settled.map(n => [n.key, n.text])).toEqual([
      ['prepClosedSummary', 'Preparation ended. Confirmed changes · 4.'],
      ['latePrepEdits', 'Preparation edits rejected because they arrived late · 1.'],
    ]);
    expect(view({ prepPending: 0, toProduction: -PREP_SUMMARY_MS })).toEqual([]);
    setLang('zh');
    expect(view({ prepPending: 0, toProduction: -2_000 }).map(n => n.text)).toEqual([
      '準備階段已結束：伺服器共確認 4 項變更。',
      '有 1 項變更在準備階段結束後才送達伺服器，未予套用。',
    ]);
  });

  it('reports in-flight edits at a disconnect as uncertain until a newer edit is confirmed', () => {
    const ledger = newLedger();
    recordDisconnect(ledger, 3, 1);
    const offline = syncNotices(t, { open: false, prepPending: 0, ledger, timeUp: false });
    expect(offline.map(n => n.key)).toEqual(['uncertainOffline', 'discardedEdits']);
    expect(offline[0].text).toContain('Unconfirmed edits at disconnect · 3');
    expect(syncNotices(t, { open: true, prepPending: 0, ledger, timeUp: false })[0].key).toBe('uncertainAfterReconnect');
    // A refusal does not prove the earlier edits arrived.
    recordAck(ledger, { tick: 5, preparing: false }, { ok: false, error: 'Not enough money.' });
    expect(ledger.uncertain).toBe(3);
    recordAck(ledger, { tick: 6, preparing: false }, { ok: true });
    expect(syncNotices(t, { open: true, prepPending: 0, ledger, timeUp: false })).toEqual([]);
  });

  it('names edits refused after time ran out only once time is up', () => {
    const ledger = newLedger();
    recordAck(ledger, { tick: 5999, preparing: false }, { ok: false, error: 'Time is up.' });
    expect(syncNotices(t, { open: true, prepPending: 0, ledger, timeUp: false })).toEqual([]);
    expect(syncNotices(t, { open: true, prepPending: 0, ledger, timeUp: true })).toEqual([
      { level: 'warn', key: 'lateEndEdits', text: 'Edits rejected after time ran out · 1.' },
    ]);
  });

  it('extends the status line with edits queued on this device', () => {
    expect(syncStatusText(t, 'pending', 3, 80, 1)).toBe('3 change(s) awaiting server confirmation (1 queued on this device) · Latency 80 ms');
    expect(syncStatusText(t, 'pending', 2)).toBe('2 change(s) awaiting server confirmation');
    expect(syncStatusText(t, 'synced', 0, undefined, 4)).toBe('Synced');
    setLang('zh');
    expect(syncStatusText(t, 'pending', 3, undefined, 1)).toBe('3 項變更等待伺服器確認 (1 項暫存於本機，尚未送出)');
  });
});
