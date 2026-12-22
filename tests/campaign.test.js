import { describe, expect, it, vi } from 'vitest';
import { Campaign } from '../server/campaign';
import { FINAL_PENDING_ERROR, UNPLAYED_APPROVAL_ERROR } from '../src/shared/protocol';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } },
}));

function storage() {
  let data = new Map();
  return {
    kv: {
      get(key) { return structuredClone(data.get(key)); },
      put(key, value) { data.set(key, structuredClone(value)); },
      delete(key) { return data.delete(key); },
      list({ prefix }) { return [...data].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)]); },
    },
    transactionSync(fn) {
      const before = new Map(data);
      try { return fn(); } catch (e) { data = before; throw e; }
    },
    setAlarm: vi.fn(async () => {}),
    deleteAll: async () => { data.clear(); },
  };
}

function room() {
  const roster = new Map();
  return {
    roster, rows: [], startedAt: 0, endedAt: 0, freezeSkew: 0,
    campaignInit: vi.fn(async () => true),
    campaignJoin: vi.fn(async (_campaign, id, name, team) => {
      if (!roster.has(id)) roster.set(id, { playerId: 'p' + roster.size, token: crypto.randomUUID(), name, team });
      return roster.get(id);
    }),
    async campaignClock(_code, start, end, pausedAt) {
      if (!roster.size) throw new Error('Cannot start an empty competition.');
      this.startedAt = start; this.endedAt = end; this.pausedAt = pausedAt;
    },
    async campaignFreeze(_code, requested) { return requested + this.freezeSkew; },
    campaignCancel: vi.fn(async function (_, at) { this.cancelledAt = at; }),
    campaignStandings: vi.fn(async () => {}),
    campaignBoard: vi.fn(async function () { return structuredClone(this.rows); }),
  };
}

async function fixture(teamSize = 2, teamCount = 26, capacity = 52, settings = {}) {
  const rooms = new Map();
  const ctx = { storage: storage() };
  const env = { ROOM: {
    idFromName: name => name,
    get(code) {
      if (!rooms.has(code)) rooms.set(code, room());
      return rooms.get(code);
    },
  } };
  const object = () => new Campaign(ctx, env);
  let coordinator = object();
  const code = 'CABCDEF';
  const { hostKey } = await coordinator.init(code, 'Race', 180, {
    teamSize, teamCount, lobbyPick: true, mission: { item: 'steel_sheet', quantity: 5 },
    expansion: false, startTier: 1, defectRate: 0, layout: {}, ...settings,
  }, capacity);
  function call(path, body) {
    return coordinator.fetch(new Request('https://test.example/api/campaigns/' + code + '/' + path,
      body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }));
  }
  return { rooms, ctx, call, hostKey, reload() { coordinator = object(); },
    alarm() { return coordinator.alarm(); },
    host(path, body) { return call(path + '?key=' + hostKey, body); },
    join(name, team, requestId = crypto.randomUUID()) { return call('join', { name, team, requestId }); },
  };
}
const row = (teamNo, finishTick, delivered = 5) => ({
  id: 'T' + teamNo, name: 'Team ' + teamNo, teamNo, rank: 1, members: [], netWorth: 100, revenue: 50,
  profit: 0, throughputPerMin: 0, wip: 0, leadSec: 0, machines: 0, defectsReturned: 0, defectsCaught: 0,
  mission: { delivered, finishTick },
});

describe('campaign enrollment and standings', () => {
  it('samples all heats at tick zero while preparing, without shortening a paused countdown', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1_000_000);
      const c = await fixture(2, 26, 52, { preparationSec: 120 });
      await c.join('A', 'T1');
      await c.join('B', 'T26');
      for (const heat of c.rooms.values()) heat.rows = [{ ...row(1, null, 0), costs: { elapsedTicks: 0 } }];
      expect(await (await c.host('start', {})).json()).toMatchObject({
        room: { status: 'running', startedAt: 1_120_000, preparationSec: 120 },
      });
      vi.setSystemTime(1_010_055);
      await c.alarm();
      expect(c.ctx.storage.setAlarm).toHaveBeenLastCalledWith(1_020_000);
      expect(await (await c.host('board')).json()).toMatchObject({ asOf: 1_010_055, final: false });
      expect(await (await c.host('pause', {})).json()).toMatchObject({ room: { pausedAt: 1_010_055 } });
      c.reload();
      vi.setSystemTime(2_010_055);
      await c.alarm();
      expect(await (await c.host('resume', {})).json()).toMatchObject({ room: { startedAt: 2_120_000 } });
      for (const heat of c.rooms.values()) expect(heat.startedAt).toBe(2_120_000);
      vi.setSystemTime(2_050_000);
      expect(await (await c.host('end', {})).json()).toMatchObject({ room: { status: 'ended', endedAt: 2_050_000 } });
    } finally { vi.useRealTimers(); }
  });

  it('pauses all heats including late arrivals and excludes pauses from the final elapsed time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1_000_000);
      const c = await fixture();
      await c.join('A', 'T1');
      expect((await c.host('pause', {})).status).toBe(409);
      await c.host('start', {});
      vi.setSystemTime(1_010_050);
      expect((await c.call('pause', {})).status).toBe(403);
      expect((await c.host('pause', {})).status).toBe(200);
      c.reload();
      vi.setSystemTime(2_010_050);
      await c.alarm();
      expect((await c.join('B', 'T26')).status).toBe(200);
      expect(c.rooms.size).toBe(2);
      for (const heat of c.rooms.values()) expect(heat.pausedAt).toBe(1_010_050);
      expect((await c.host('resume', {})).status).toBe(200);
      for (const heat of c.rooms.values()) {
        expect(heat.pausedAt).toBeUndefined();
        expect(heat.startedAt).toBe(2_000_000);
      }
      vi.setSystemTime(2_011_100);
      await c.host('pause', {});
      vi.setSystemTime(3_000_000);
      const { room } = await (await c.host('end', {})).json();
      expect(room.status).toBe('ended');
      expect(room.endedAt - room.startedAt).toBe(11_100);
      expect((await c.host('resume', {})).status).toBe(409);
    } finally { vi.useRealTimers(); }
  });

  it('cancels a lobby and rejects a replay of a previously admitted join', async () => {
    const c = await fixture();
    const request = crypto.randomUUID();
    const first = await (await c.join('A', 'T1', request)).json();
    expect((await c.call('cancel', { confirmation: true })).status).toBe(403);
    expect((await c.host('cancel', {})).status).toBe(409);
    expect((await (await c.host('cancel', { confirmation: true })).json()).room.status).toBe('cancelled');
    expect(c.rooms.get(first.roomCode).campaignCancel).toHaveBeenCalledOnce();
    expect((await c.join('A', 'T1', request)).status).toBe(409);
    expect((await c.host('start', {})).status).toBe(409);
  });

  it('requires the exact code after Start and retries only unacknowledged rooms after reload', async () => {
    const c = await fixture(2, 26, 52, { startTier: 2, maxTier: 2 });
    const first = await (await c.join('A', 'T1')).json();
    const second = await (await c.join('B', 'T26')).json();
    const stopped = c.rooms.get(first.roomCode);
    const pending = c.rooms.get(second.roomCode);
    expect((await c.host('start', {})).status).toBe(200);
    expect((await c.host('cancel', { confirmation: true })).status).toBe(409);
    expect((await c.host('cancel', { confirmation: 'CWRONG1' })).status).toBe(409);
    expect(stopped.campaignCancel).not.toHaveBeenCalled();
    pending.campaignCancel.mockRejectedValueOnce(new Error('temporary room error'));
    const cancel = await c.host('cancel', { confirmation: 'CABCDEF' });
    expect(await cancel.json()).toMatchObject({ room: { status: 'cancelled', capacity: 52, startTier: 2, maxTier: 2, cancellationPending: true } });
    expect(await (await c.host('board')).json()).toMatchObject({ rows: [], final: false });
    const auth = new URLSearchParams({ room: first.roomCode, id: first.playerId, token: first.token });
    expect(await (await c.call('board?' + auth)).json()).toMatchObject({ rows: [], final: true, cancelled: true });
    expect((await c.host('results.csv')).status).toBe(409);
    expect((await c.host('end', {})).status).toBe(409);
    c.reload();
    await c.alarm();
    expect(stopped.campaignCancel).toHaveBeenCalledOnce();
    expect(pending.campaignCancel).toHaveBeenCalledTimes(2);
    expect(stopped.cancelledAt).toBe(pending.cancelledAt);
    expect(await (await c.host('board')).json()).toMatchObject({ room: { status: 'cancelled', cancellationPending: false }, rows: [], final: true });
    expect(stopped.campaignStandings).not.toHaveBeenCalled();
    expect(pending.campaignStandings).not.toHaveBeenCalled();
  });

  async function endedCampaign(settings, played) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const c = await fixture(2, 26, 52, settings);
    await c.join('A', 'T1');
    for (const heat of c.rooms.values()) heat.rows = [{ ...row(1, null, 0), costs: { elapsedTicks: played ? 100 : 0 } }];
    await c.host('start', {});
    vi.setSystemTime(1_000_000 + (settings.preparationSec ?? 0) * 1000 + (played ? 10_000 : 0) - (played ? 0 : 1000));
    expect(await (await c.host('end', {})).json()).toMatchObject({ room: { status: 'ended' } });
    return c;
  }

  it.each([true, 'CABCDEF'])('cancels an unplayed ended round with the dashboard confirmation (%s) and ignores retries', async confirmation => {
    try {
      const c = await endedCampaign({ preparationSec: 120 }, false);
      expect((await c.host('cancel', {})).status).toBe(409);
      expect(await (await c.host('cancel', { confirmation, round: 2 })).json()).toMatchObject({ error: 'Round changed.' });
      expect((await c.host('cancel', { confirmation, attempt: 1 })).status).toBe(409);
      c.reload();
      expect(await (await c.host('cancel', { confirmation, round: 1, attempt: 0 })).json()).toMatchObject({ room: { status: 'cancelled' } });
      expect((await c.host('cancel', { confirmation: true })).status).toBe(200);
      for (const heat of c.rooms.values()) expect(heat.campaignCancel).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('never cancels a scored round or released official results', async () => {
    try {
      const played = await endedCampaign({}, true);
      for (const confirmation of [true, 'CABCDEF']) {
        expect(await (await played.host('cancel', { confirmation })).json()).toMatchObject({ error: 'This competition has ended.' });
      }
      const formal = await endedCampaign({ preparationSec: 60, competitionFormat: 'formal' }, true);
      expect((await formal.call('release?key=' + formal.hostKey + '&round=1&attempt=0', {})).status).toBe(200);
      expect(await (await formal.host('cancel', { confirmation: true })).json()).toMatchObject({ error: 'Released results cannot be cancelled.' });
      for (const c of [played, formal]) {
        expect(await (await c.host('board')).json()).toMatchObject({ room: { status: 'ended' } });
        for (const heat of c.rooms.values()) expect(heat.campaignCancel).not.toHaveBeenCalled();
      }
    } finally { vi.useRealTimers(); }
  });

  it('keeps a formal result on hold if an active heat archive is missing', async () => {
    try {
      const c = await endedCampaign({ competitionFormat: 'formal' }, true);
      const kv = c.ctx.storage.kv;
      const saved = kv.get('final:0');
      kv.delete('final:0');
      const approve = () => c.host('release', {});
      expect((await approve()).status).toBe(503);
      expect(kv.get('meta').resultsReleased).not.toBe(true);
      kv.put('final:0', saved);
      expect((await approve()).status).toBe(200);
    } finally { vi.useRealTimers(); }
  });

  it('refuses approval of an unplayed formal round but keeps void-and-replay and cancellation', async () => {
    try {
      const c = await endedCampaign({ preparationSec: 60, competitionFormat: 'formal' }, false);
      const release = () => c.call('release?key=' + c.hostKey + '&round=1&attempt=0', {});
      const refused = await release();
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: UNPLAYED_APPROVAL_ERROR });
      c.reload();
      expect((await release()).status).toBe(409);
      expect(c.ctx.storage.kv.get('meta').resultsReleased).toBeUndefined();
      const board = await (await c.host('board')).json();
      expect(board.room).toMatchObject({ status: 'ended', resultsHeld: true });
      expect(board.rows.every(r => r.unplayed)).toBe(true);
      for (const heat of c.rooms.values()) expect(heat.campaignStandings).not.toHaveBeenCalledWith(expect.objectContaining({ final: true }));
      // Void and replay stays available, and the replay can still be cancelled.
      expect((await c.call('restart?key=' + c.hostKey + '&attempt=0', {})).status).toBe(200);
      expect(c.ctx.storage.kv.get('meta')).toMatchObject({ attempt: 1, published: false });
      expect(await (await c.host('cancel', { confirmation: 'CABCDEF', round: 1, attempt: 1 })).json()).toMatchObject({ room: { status: 'cancelled' } });
    } finally { vi.useRealTimers(); }
  });

  it('preserves scenario rules and a shared zero seed across reloads and multiple heats', async () => {
    const scenario = { seed: 0, startCash: 920, mtbfSec: 60, repairSec: 12 };
    const c = await fixture(2, 26, 52, { scenario });
    c.reload();
    expect((await (await c.call('info')).json()).scenario).toEqual(scenario);
    await c.join('Amy', 'T1');
    await c.join('Ben', 'T26');
    expect(c.rooms.size).toBe(2);
    for (const r of c.rooms.values()) {
      const args = r.campaignInit.mock.calls[0];
      expect(args[4].scenario).toEqual(scenario);
      expect(args[5]).toBe(0);
    }
  });

  it('restores the host tier cap and forwards it to each heat', async () => {
    const c = await fixture(1, 0, 50, { startTier: 2, maxTier: 2 });
    c.reload();
    expect(await (await c.call('info')).json()).toMatchObject({ startTier: 2, maxTier: 2 });
    await Promise.all(Array.from({ length: 26 }, (_, i) => c.join('Student ' + i)));
    expect(c.rooms.size).toBe(2);
    for (const r of c.rooms.values()) expect(r.campaignInit.mock.calls[0][4]).toMatchObject({ startTier: 2, maxTier: 2 });
  });

  it('reserves each seat exactly once when concurrent requests fill 500 places', async () => {
    const c = await fixture(4, 125, 500);
    const request = crypto.randomUUID();
    const retries = await Promise.all(Array.from({ length: 4 }, () => c.join('Same student', 'T125', request).then(r => r.json())));
    expect(retries.every(t => t.token === retries[0].token && t.teamNo === 125)).toBe(true);
    const other = await Promise.all(Array.from({ length: 499 }, (_, i) => c.join('Student ' + i).then(r => r.json())));
    expect(new Set([retries[0], ...other].map(t => t.roomCode + '/' + t.playerId)).size).toBe(500);
    expect(c.rooms.size).toBe(5);
    expect(new Set([...c.rooms.values()].map(r => r.campaignInit.mock.calls[0][5])).size).toBe(1);
    expect((await c.join('Extra')).status).toBe(409);
    c.reload();
    expect(await (await c.join('Same student', 'T125', request)).json()).toEqual(retries[0]);
    expect((await c.join('Different', 'T125', request)).status).toBe(409);
    expect((await (await c.call('info')).json()).playerCount).toBe(500);
  });

  it('keeps duplicate solo names distinguishable across rooms, ranks and reloads in the instructor CSV', async () => {
    const c = await fixture(1, 0, 26, { mission: undefined, scoring: 'quality' });
    const students = [];
    for (let i = 1; i <= 26; i++) students.push(await (await c.join(i === 1 || i === 26 ? 'Alex' : 'Other ' + i)).json());
    const alex = students.filter((_, i) => i === 0 || i === 25);
    expect(alex[0].roomCode).not.toEqual(alex[1].roomCode);
    for (const [i, ticket] of alex.entries()) {
      const good = i === 0 ? 358 : 337;
      const returned = i === 0 ? 17 : 16;
      c.rooms.get(ticket.roomCode).rows = [{
        id: ticket.playerId, name: 'Alex', rank: 1, netWorth: 800, revenue: 0, profit: 0,
        throughputPerMin: 0, wip: 0, leadSec: 0, machines: 0, defectsReturned: returned, defectsCaught: 0,
        score: 100 * good / (good + returned), manufacturedSold: good, costs: { manufacturedReturns: returned },
      }];
    }
    await c.host('start', {});
    await c.host('end', {});
    const result = await (await c.host('results.csv')).text();
    const [, headers, first, second] = result.trimEnd().split('\n');
    const seat = headers.split(',').indexOf('seat');
    expect(first.split(',')[seat]).toBe('S26');
    expect(second.split(',')[seat]).toBe('S1');
    for (const ticket of alex) {
      expect(result).not.toContain(ticket.token);
      expect(result).not.toContain(ticket.roomCode);
    }
    c.reload();
    expect(await (await c.host('results.csv')).text()).toBe(result);
  });

  it('uses the selected score across heats and leaves ineligible factories unranked', async () => {
    const c = await fixture(2, 26, 52, { mission: undefined, scoring: 'quality' });
    expect((await (await c.call('info')).json()).scoring).toBe('quality');
    const left = await (await c.join('A', 'T1')).json();
    const right = await (await c.join('B', 'T26')).json();
    c.rooms.get(left.roomCode).rows = [
      { ...row(1, null), score: 95, manufacturedSold: 19 },
      { ...row(2, null), score: null, manufacturedSold: 3, netWorth: 999 },
    ];
    c.rooms.get(right.roomCode).rows = [{ ...row(1, null), score: 95, manufacturedSold: 38 }];
    expect((await c.host('start', {})).status).toBe(200);
    const board = await (await c.host('board')).json();
    expect(board.rows.map(r => [r.id, r.rank])).toEqual([['T26', 1], ['T1', 2], ['T2', 0]]);
  });

  it('ranks official ticks across rooms and retries a failed final checkpoint before publishing', async () => {
    const c = await fixture();
    const first = await (await c.join('A', 'T1')).json();
    const second = await (await c.join('B', 'T26')).json();
    const lobby = await (await c.host('board')).json();
    expect(lobby.enrollments.map(s => s.team).sort()).toEqual(['T1', 'T26']);
    expect(JSON.stringify(lobby)).not.toContain(first.token);
    const early = c.rooms.get(first.roomCode);
    const late = c.rooms.get(second.roomCode);
    early.campaignBoard.mockClear();
    late.campaignBoard.mockClear();
    early.rows = [row(1, 17), row(2, null, 3)];
    late.rows = [row(1, 17)];
    late.freezeSkew = 27;
    expect((await c.host('start', {})).status).toBe(200);
    expect(early.startedAt).toBe(late.startedAt);
    const polls = await Promise.all(Array.from({ length: 20 }, () => c.host('board').then(r => r.json())));
    expect(polls[0].rows.map(r => [r.id, r.rank])).toEqual([['T1', 1], ['T26', 1], ['T2', 3]]);
    expect(late.campaignBoard).toHaveBeenCalledTimes(1);
    expect(early.campaignBoard).toHaveBeenCalledTimes(1);
    const player = new URLSearchParams({ room: second.roomCode, id: second.playerId, token: second.token });
    const board = await (await c.call('board?' + player)).json();
    expect(board.you.id).toBe('T26');
    expect(board.room).toBeUndefined();
    player.set('room', first.roomCode);
    expect((await c.call('board?' + player)).status).toBe(403);
    expect((await c.call('results.csv')).status).toBe(403);
    expect((await c.call('end', {})).status).toBe(403);

    late.campaignBoard.mockRejectedValueOnce(new Error('Interrupted checkpoint'));
    expect((await c.host('end', {})).status).toBe(503);
    expect(c.ctx.storage.kv.get('meta').published).toBe(false);
    c.reload();
    const final = await (await c.host('board')).json();
    expect(final.final).toBe(true);
    expect(final.room.endedAt).toBe(early.endedAt);
    expect(early.endedAt).toBe(late.endedAt);
    expect(final.room.endedAt - c.ctx.storage.kv.get('meta').closingAt).toBe(27);
    c.reload();
    early.campaignBoard.mockRejectedValue(new Error('Room offline'));
    late.campaignBoard.mockRejectedValue(new Error('Room offline'));
    expect((await (await c.host('board')).json()).rows).toEqual(final.rows);
    expect(await (await c.host('results.csv')).text()).toContain('Team 26');
  });

  it('withholds both heat layouts until the global final and only publishes the winner', async () => {
    const c = await fixture();
    const first = await (await c.join('A', 'T1')).json();
    const second = await (await c.join('B', 'T26')).json();
    const closing = { floors: [], stations: [] };
    const productive = { floors: [], stations: [{ type: 'extractor' }] };
    for (const [ticket, finish] of [[first, 30], [second, 40]]) {
      c.rooms.get(ticket.roomCode).rows = [{ ...row(1, finish), winnerLayout: closing, productiveLayout: productive, debrief: {samples:[[0,0,0]], settings:[],events:[]} }];
    }
    await c.host('start', {});
    await c.alarm();
    const live = await (await c.host('board')).json();
    const pushed = c.rooms.get(first.roomCode).campaignStandings.mock.lastCall[0];
    for (const r of [...live.rows, ...pushed.top, ...pushed.own]) {
      expect(r).not.toHaveProperty('winnerLayout');
      expect(r).not.toHaveProperty('productiveLayout');
      expect(r).not.toHaveProperty('debrief');
    }
    await c.host('end', {});
    c.reload();
    const final = await (await c.host('board')).json();
    expect(final.rows[0]).toMatchObject({ id: 'T1', winnerLayout: closing, productiveLayout: productive });
    expect(final.rows.every(r=>r.debrief?.samples.length===1)).toBe(true);
    expect(final.rows[1]).not.toHaveProperty('productiveLayout');
    expect(final.rows[1]).not.toHaveProperty('winnerLayout');
  });

  it('keeps live machine counts and costs on the instructor board, including both student delivery paths', async () => {
    const c = await fixture();
    const ticket = await (await c.join('A', 'T1')).json();
    const heat = c.rooms.get(ticket.roomCode);
    heat.rows = [{ ...row(1, 30), condition: { starved: 2 }, costs: { material: 30 }, goodSold: 5 }];
    await c.host('start', {});
    await c.alarm();
    const auth = new URLSearchParams({ room: ticket.roomCode, id: ticket.playerId, token: ticket.token });
    const student = await (await c.call('board?' + auth)).json();
    const host = await (await c.host('board')).json();
    expect(host.rows[0].condition.starved).toBe(2);
    const pushed = heat.campaignStandings.mock.lastCall[0];
    for (const r of [student.you, student.rows[0], pushed.own[0], pushed.top[0]]) {
      expect(r.rank).toBe(1);
      expect(r).not.toHaveProperty('condition');
      expect(r).not.toHaveProperty('goodSold');
      expect(r).not.toHaveProperty('costs');
    }
  });

  it('aligns a delayed pause with a tick already acknowledged in another heat', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = 1_000_000;
      vi.setSystemTime(start);
      const c = await fixture();
      const a = c.rooms.get((await (await c.join('A', 'T1')).json()).roomCode);
      const b = c.rooms.get((await (await c.join('B', 'T26')).json()).roomCode);
      await c.host('start', {});
      const sample = tick => [{ ...row(1, null, tick >= 90 ? 2 : 1), costs: { elapsedTicks: tick } }];
      a.campaignBoard.mockImplementation(async () => sample(Math.floor((a.pausedAt - start) / 100)));
      b.campaignBoard.mockImplementation(async () => {
        vi.setSystemTime(start + 9001);
        return sample(90);
      });
      vi.setSystemTime(start + 8990);
      const paused = await c.host('pause', {});
      expect(paused.status).toBe(200);
      expect((await paused.json()).room.pausedAt).toBe(start + 9000);
      expect([a.pausedAt, b.pausedAt]).toEqual([start + 9000, start + 9000]);
      const board = await (await c.host('board')).json();
      expect(board.rows.map(r => [r.costs.elapsedTicks, r.rank])).toEqual([[90, 1], [90, 1]]);
    } finally { vi.useRealTimers(); }
  });

  it('resamples lagging heats at the newest official tick and declines a continuously racing sample', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = 1_000_000;
      vi.setSystemTime(start);
      const c = await fixture();
      const first = c.rooms.get((await (await c.join('A', 'T1')).json()).roomCode);
      const second = c.rooms.get((await (await c.join('B', 'T26')).json()).roomCode);
      await c.host('start', {});
      const sample = tick => [{ ...row(1, null, tick >= 90 ? 2 : 1), costs: { elapsedTicks: tick } }];
      first.campaignBoard.mockImplementation(async (_, asOf) => sample(Math.floor((asOf - start) / 100)));
      second.campaignBoard.mockImplementation(async () => {
        vi.setSystemTime(start + 9001);
        return sample(90);
      });
      vi.setSystemTime(start + 8990);
      const board = await (await c.host('board')).json();
      expect(board.asOf).toBe(start + 9000);
      expect(board.rows.map(r => [r.costs.elapsedTicks, r.rank])).toEqual([[90, 1], [90, 1]]);
      expect(first.campaignBoard).toHaveBeenCalledTimes(2);
      expect(second.campaignBoard).toHaveBeenCalledTimes(1);

      vi.setSystemTime(start + 11_000);
      const racing = async (_, asOf) => {
        vi.setSystemTime(asOf + 100);
        return sample((asOf - start) / 100 + 1);
      };
      first.campaignBoard.mockImplementationOnce(async () => sample(110)).mockImplementation(racing);
      second.campaignBoard.mockImplementation(racing);
      // The racing sample is declined. The host keeps the last complete, uncertified sample.
      const racingBoard = await c.host('board');
      expect(racingBoard.status).toBe(200);
      expect(await racingBoard.json()).toMatchObject({ stale: true, final: false, asOf: start + 9000 });
      expect(first.campaignBoard).toHaveBeenCalledTimes(4);
      expect(second.campaignBoard).toHaveBeenCalledTimes(3);
      expect(first.campaignStandings).not.toHaveBeenCalled();
      first.campaignBoard.mockResolvedValue(sample(113));
      second.campaignBoard.mockResolvedValue(sample(113));
      vi.setSystemTime(Date.now() + 2_000);
      const recovered = await c.host('board');
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).not.toHaveProperty('stale');
    } finally { vi.useRealTimers(); }
  });

  it('pushes one shared sample per interval to every occupied heat, with private rows scoped by heat', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1_000_000);
      const c = await fixture();
      const a = await (await c.join('A', 'T1')).json();
      const b = await (await c.join('B', 'T26')).json();
      const first = c.rooms.get(a.roomCode);
      const second = c.rooms.get(b.roomCode);
      first.rows = Array.from({ length: 11 }, (_, i) => row(i + 1, i + 1));
      second.rows = [row(1, 12)];
      await c.host('start', {});
      await Promise.all([c.alarm(), c.host('board')]);
      expect(c.ctx.storage.setAlarm).toHaveBeenLastCalledWith(1_010_000);
      const pushed = second.campaignStandings.mock.calls[0][0];
      expect(pushed).toMatchObject({ code: 'CABCDEF', final: false, total: 12, asOf: 1_000_000 });
      for (const heat of [first, second]) expect(heat.campaignBoard).toHaveBeenCalledWith('CABCDEF', pushed.asOf);
      expect(pushed.top.map(r => r.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(pushed.own.map(r => [r.id, r.rank])).toEqual([['T26', 12]]);
      expect(first.campaignStandings.mock.calls[0][0].own).toHaveLength(11);
      vi.setSystemTime(1_005_000);
      expect(await (await c.host('board')).json()).toMatchObject({ asOf: pushed.asOf, serverTime: 1_005_000 });
      expect(second.campaignBoard).toHaveBeenCalledTimes(1);
      vi.setSystemTime(1_010_000);
      await c.alarm();
      expect(second.campaignBoard).toHaveBeenCalledTimes(2);
      expect(second.campaignStandings).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('commits the global final before notifying rooms and redelivers just missed finals after restart', async () => {
    const c = await fixture();
    const a = await (await c.join('A', 'T1')).json();
    const b = await (await c.join('B', 'T26')).json();
    const first = c.rooms.get(a.roomCode);
    const second = c.rooms.get(b.roomCode);
    first.rows = [row(1, 235)];
    second.rows = [row(1, 235)];
    first.campaignStandings.mockImplementationOnce(async () => {
      expect(c.ctx.storage.kv.get('meta').published).toBe(true);
      expect(c.ctx.storage.kv.get('final:1')).toHaveLength(1);
    });
    second.campaignStandings.mockRejectedValueOnce(new Error('Room unavailable'));
    await c.host('start', {});
    expect((await c.host('end', {})).status).toBe(200);
    expect(c.ctx.storage.kv.get('meta').pendingFinal).toEqual([1]);
    c.reload();
    second.campaignBoard.mockRejectedValue(new Error('Read from the final archive'));
    await c.alarm();
    const retry = second.campaignStandings.mock.lastCall[0];
    const host = await (await c.host('board')).json();
    expect(retry).toMatchObject({ final: true, asOf: host.room.endedAt, top: host.rows, own: [host.rows[1]] });
    expect(retry.top.map(r => r.rank)).toEqual([1, 1]);
    expect(first.campaignStandings).toHaveBeenCalledTimes(1);
    expect(c.ctx.storage.kv.get('meta').pendingFinal).toEqual([]);
    await c.alarm();
    expect(second.campaignStandings).toHaveBeenCalledTimes(2);
    expect(second.campaignBoard).toHaveBeenCalledTimes(1);
  });

  async function seriesWithMissedFinal() {
    const c = await fixture(2, 26, 52, { rounds: 3 });
    const a = await (await c.join('A', 'T1')).json();
    const b = await (await c.join('B', 'T26')).json();
    const first = c.rooms.get(a.roomCode);
    const second = c.rooms.get(b.roomCode);
    first.rows = [row(1, 20)];
    second.rows = [row(1, 30)];
    const events = [];
    const clock = second.campaignClock;
    second.campaignClock = async function (...args) { events.push('clock:' + (args[5]?.round ?? 1)); return clock.apply(this, args); };
    const command = (path, attempt = 0) => c.call(path + '?key=' + c.hostKey + '&round=1&attempt=' + attempt, {});
    expect((await c.host('start', {})).status).toBe(200);
    second.campaignStandings.mockRejectedValue(new Error('Room unavailable'));
    expect((await command('end')).status).toBe(200);
    expect(c.ctx.storage.kv.get('meta').pendingFinal).toEqual([1]);
    return { c, first, second, events, command };
  }
  const finals = heat => heat.campaignStandings.mock.calls.filter(([u]) => u.final);

  it('redelivers a missed final before the next round and refuses until every heat acknowledges, across reloads', async () => {
    const { c, first, second, events, command } = await seriesWithMissedFinal();
    expect(finals(second)).toHaveLength(1);
    const alarms = c.ctx.storage.setAlarm.mock.calls.length;
    const refused = await command('next');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: FINAL_PENDING_ERROR });
    // The request retried the unconfirmed heat only, and left the alarm to keep retrying.
    expect(finals(second)).toHaveLength(2);
    expect(finals(first)).toHaveLength(1);
    expect(c.ctx.storage.setAlarm.mock.calls.length).toBeGreaterThan(alarms);
    expect(c.ctx.storage.kv.get('meta')).toMatchObject({ round: 1, published: true, pendingFinal: [1] });
    expect(c.ctx.storage.kv.get('series')).toBeUndefined();
    expect(events).not.toContain('clock:2');
    const host = await (await c.host('board')).json();
    expect(host).toMatchObject({ final: true, room: { round: 1, status: 'ended' }, health: { pendingFinal: 1 } });
    // After a coordinator reload the heat recovers. Next delivers the final first, then starts round 2.
    c.reload();
    second.campaignStandings.mockImplementation(async update => { events.push('final:' + update.round + ':' + update.final); });
    expect((await command('next')).status).toBe(200);
    expect(events.indexOf('final:1:true')).toBeGreaterThan(-1);
    expect(events.indexOf('final:1:true')).toBeLessThan(events.indexOf('clock:2'));
    expect(finals(second).at(-1)[0]).toMatchObject({ round: 1, final: true, own: [expect.objectContaining({ id: 'T26' })] });
    expect(finals(first)).toHaveLength(1);
    expect(c.ctx.storage.kv.get('meta')).toMatchObject({ round: 2, published: false });
    expect(c.ctx.storage.kv.get('series')).toHaveLength(1);
    expect((await command('next')).status).toBe(409);
  });

  it('lets the alarm finish a pending final delivery so the next round can start', async () => {
    const { c, second, command } = await seriesWithMissedFinal();
    second.campaignStandings.mockResolvedValue(undefined);
    await c.alarm();
    expect(c.ctx.storage.kv.get('meta').pendingFinal).toEqual([]);
    const delivered = finals(second).length;
    expect((await command('next')).status).toBe(200);
    // Nothing was pending, so next did not deliver the final again.
    expect(finals(second)).toHaveLength(delivered);
  });

  it('rechecks the round after redelivery so a concurrent void and replay is never advanced', async () => {
    const { c, second, command } = await seriesWithMissedFinal();
    second.campaignStandings.mockImplementationOnce(async () => {
      expect((await command('restart')).status).toBe(200);
      throw new Error('Room unavailable');
    });
    expect(await (await command('next')).json()).toEqual({ error: 'Round changed.' });
    expect(c.ctx.storage.kv.get('meta')).toMatchObject({ round: 1, attempt: 1, published: false });
    expect(c.ctx.storage.kv.get('series')).toBeUndefined();
  });

  it('numbers attempts per round for people while the replay token keeps fencing stale commands', async () => {
    const c = await fixture(2, 26, 52, { rounds: 3 });
    const a = await (await c.join('A', 'T1')).json();
    const heat = c.rooms.get(a.roomCode);
    heat.rows = [row(1, 20)];
    const series = [];
    const clock = heat.campaignClock;
    heat.campaignClock = async function (...args) { series.push(args[5]); return clock.apply(this, args); };
    const command = (path, round, attempt) => c.call(`${path}?key=${c.hostKey}&round=${round}&attempt=${attempt}`, {});
    expect((await c.host('start', {})).status).toBe(200);
    expect((await command('restart', 1, 0)).status).toBe(200);
    expect(await (await c.call('info')).json()).toMatchObject({ round: 1, attempt: 1, roundAttempt: 1 });
    expect((await command('end', 1, 1)).status).toBe(200);
    expect((await command('next', 1, 0)).status).toBe(409);
    expect((await command('next', 1, 1)).status).toBe(200);
    c.reload();
    const info = await (await c.call('info')).json();
    expect(info).toMatchObject({ round: 2, attempt: 1, roundAttempt: 0, status: 'running' });
    expect(series.at(-1)).toMatchObject({ round: 2, attempt: 1, attemptBase: 1 });
    // A tab from before the next round still carries the old token and is refused.
    expect((await command('pause', 2, 0)).status).toBe(409);
    expect((await command('restart', 2, 1)).status).toBe(200);
    expect(await (await c.call('info')).json()).toMatchObject({ round: 2, attempt: 2, roundAttempt: 1 });
    const { history, audit } = await (await c.host('history')).json();
    expect(history.map(r => [r.round, r.attempt, r.roundAttempt, r.outcome])).toEqual([
      [1, 0, 0, 'voided'], [1, 1, 1, 'completed'], [2, 1, 0, 'voided'],
    ]);
    expect(audit.filter(e => e.action === 'next')).toEqual([expect.objectContaining({ round: 2, attempt: 1, roundAttempt: 0 })]);
    const log = await (await c.call('history.csv?key=' + c.hostKey + '&n=audit')).text();
    expect(log).toMatch(/,next,2,1,/);
    expect(log).toMatch(/,void,2,1,/);
    expect(log).toMatch(/,end,1,2,/);
  });

  it('discards a delayed running sample when the host ends the race during score collection', async () => {
    const c = await fixture();
    await c.join('A', 'T1');
    await c.host('start', {});
    const [heat] = c.rooms.values();
    let collecting, release;
    const pending = new Promise(resolve => { collecting = resolve; });
    heat.campaignBoard.mockImplementationOnce(() => {
      collecting();
      return new Promise(resolve => { release = resolve; });
    });
    const live = c.alarm();
    await pending;
    heat.rows = [row(1, 48)];
    await c.host('end', {});
    release([row(1, null, 0)]);
    await live;
    expect(heat.campaignStandings.mock.calls).toHaveLength(1);
    expect(heat.campaignStandings.mock.lastCall[0].top[0].mission.finishTick).toBe(48);
  });

  it('recovers an archived final for a campaign created before socket standings', async () => {
    const c = await fixture();
    const seat = await (await c.join('A', 'T1')).json();
    const heat = c.rooms.get(seat.roomCode);
    heat.rows = [row(1, 42)];
    await c.host('start', {});
    await c.host('end', {});
    const m = c.ctx.storage.kv.get('meta');
    delete m.standingsScheduled;
    delete m.pendingFinal;
    c.ctx.storage.kv.put('meta', m);
    c.reload();
    heat.campaignBoard.mockClear();
    heat.campaignStandings.mockClear();
    const params = new URLSearchParams({ room: seat.roomCode, id: seat.playerId, token: seat.token });
    const board = await (await c.call('board?' + params)).json();
    expect(board.final).toBe(true);
    await c.alarm();
    expect(heat.campaignStandings.mock.lastCall[0]).toMatchObject({ final: true, top: board.rows });
    expect(heat.campaignBoard).not.toHaveBeenCalled();
  });

  it('recovers a lost admission acknowledgement and starts a newly occupied solo room on the common clock', async () => {
    const c = await fixture(1, 0, 26);
    await c.join('First');
    await c.host('start', {});
    const [first] = c.rooms.values();
    const saved = first.campaignJoin.getMockImplementation();
    first.campaignJoin.mockImplementationOnce(async (...args) => { await saved(...args); throw new Error('Lost response'); });
    const id = crypto.randomUUID();
    expect((await c.join('Second', '', id)).status).toBe(503);
    c.reload();
    const retried = await (await c.join('Second', '', id)).json();
    expect(retried.playerId).toBe('p1');
    const late = await Promise.all(Array.from({ length: 24 }, (_, i) => c.join('Late ' + i).then(r => r.json())));
    const last = c.rooms.get(late.at(-1).roomCode);
    expect([...c.rooms.values()]).toHaveLength(2);
    expect(last.startedAt).toBe(first.startedAt);
    expect((await (await c.call('info')).json()).playerCount).toBe(26);
  });

  it('recovers pending enrollment before freezing and retries the original clock after a lost start reply', async () => {
    const c = await fixture(1, 0, 26);
    await Promise.all(Array.from({ length: 25 }, (_, i) => c.join('Student ' + i)));
    await c.host('start', {});
    const m = c.ctx.storage.kv.get('meta');
    // Occupy the second heat on a running campaign and lose the first clock reply.
    const lateCode = m.heats[1].code;
    const late = room();
    c.rooms.set(lateCode, late);
    const setClock = late.campaignClock.bind(late);
    late.campaignClock = vi.fn().mockRejectedValueOnce(new Error('Interrupted clock RPC')).mockImplementation(setClock);
    const ticket = crypto.randomUUID();
    expect((await c.join('Late', '', ticket)).status).toBe(503);
    expect(late.startedAt).toBe(0);
    expect((await c.join('Late', '', ticket)).status).toBe(200);
    expect(late.startedAt).toBe(m.startedAt);
    expect(late.roster.size).toBe(1);

    const next = await fixture(2, 26, 52);
    await next.join('Early', 'T1');
    await next.host('start', {});
    const childCode = next.ctx.storage.kv.get('meta').heats[1].code;
    const child = room();
    next.rooms.set(childCode, child);
    const join = child.campaignJoin.getMockImplementation();
    child.campaignJoin.mockImplementationOnce(async (...args) => { await join(...args); throw new Error('Disconnected student'); });
    const receipt = crypto.randomUUID();
    expect((await next.join('Second heat', 'T26', receipt)).status).toBe(503);
    next.reload();
    expect((await next.host('end', {})).status).toBe(200);
    expect(child.endedAt).toBeGreaterThan(0);
    const frozen = await (await next.host('board')).json();
    expect(frozen.final).toBe(true);
    expect(frozen.room.playerCount).toBe(2);
    expect((await next.join('Second heat', 'T26', receipt)).status).toBe(200);
    expect((await next.join('Too late')).status).toBe(409);
  });

  it('caps delayed freezes at the scheduled deadline and keeps the same final on duplicate alarms', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1000000);
      const c = await fixture();
      await c.join('Student');
      await c.host('start', {});
      const [heat] = c.rooms.values();
      heat.freezeSkew = 500;
      vi.setSystemTime(1180500);
      await c.alarm();
      const final = await (await c.host('board')).json();
      expect(final.final).toBe(true);
      expect(final.room.endedAt).toBe(1180000);
      expect(heat.endedAt).toBe(final.room.endedAt);
      await c.alarm();
      expect(heat.campaignBoard).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});

it('closes new campaign seats at production but honors preexisting receipts after reload', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(1_000_000);
    const c = await fixture(2, 26, 52, { preparationSec: 120, lockEnrollment: true });
    const id = crypto.randomUUID();
    const first = await (await c.join('Amy', 'T1', id)).json();
    expect(await (await c.host('start', {})).json()).toMatchObject({ room: { lockEnrollment: true } });
    vi.setSystemTime(1_060_000);
    await c.host('pause', {});
    vi.setSystemTime(1_240_000);
    expect((await c.join('Ben', 'T26')).ok).toBe(true);
    await c.host('resume', {});
    vi.setSystemTime(1_300_000);
    c.reload();
    expect((await c.join('Amy', 'T1')).status).toBe(409);
    expect(await (await c.join('Amy', 'T1', id)).json()).toEqual(first);
  } finally { vi.useRealTimers(); }
});

it('scores three rounds across heats with one shared seed each, surviving coordinator reloads', async () => {
  const c = await fixture(2, 26, 52, { rounds: 3, scenario: { seed: 7 } });
  await c.join('A', 'T1');
  await c.join('B', 'T26');
  const [left, right] = c.rooms.values();
  const command = (path, round) => c.call(path + '?key=' + c.hostKey + '&round=' + round, {});
  expect((await c.host('start', {})).status).toBe(200);
  for (let n = 1; n <= 3; n++) {
    left.rows = [row(1, n === 1 ? null : 20)];
    right.rows = [row(1, n === 3 ? 20 : 30)];
    expect((await command('end', n - 1)).status).toBe(409);
    expect((await command('end', n)).status).toBe(200);
    c.reload();
    const { room, rows } = await (await c.host('board')).json();
    expect(room).toMatchObject({ round: n, rounds: 3, status: 'ended' });
    expect(rows[0].series.rounds.map(r => r.seed)).toEqual([7,8,9].slice(0,n));
    if (n === 3) {
      expect(rows.find(r => r.id === 'T26').series).toMatchObject({ points: 250, rank: 1 });
      expect(rows.find(r => r.id === 'T1').series).toMatchObject({ points: 200, rank: 2 });
      expect(await (await c.host('results.csv')).text()).toContain('series_rank,series_points,round_1_seed');
    } else {
      expect((await command('next', n)).status).toBe(200);
      c.reload();
      const live = await (await c.host('board')).json();
      expect(live.room.status).toBe('running');
      expect(live.rows[0].series).toBeUndefined();
    }
    expect((await command('next', n)).status).toBe(409);
  }
});
