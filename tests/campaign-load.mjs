// Opt-in black-box test for a local Wrangler server with disposable --persist-to storage.
// node tests/campaign-load.mjs [port=8794] [factories=125] [team|solo] [advanced]. Requires Node 22.4+ with native WebSocket.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const port = Number(process.argv[2] ?? 8794);
const factoryCount = Number(process.argv[3] ?? 125);
const competition = process.argv[4] ?? 'team';
assert(['team', 'solo'].includes(competition), 'Expected team or solo');
const solo = competition === 'solo';
const advanced = process.argv[5] === 'advanced';
assert(Number.isInteger(port) && port > 0 && port < 65536, 'Expected a local port');
assert(Number.isInteger(factoryCount) && factoryCount >= 2 && factoryCount <= (solo ? 500 : 125), 'Invalid factory count');
const base = 'http://127.0.0.1:' + port;
const teamSize = solo ? 1 : 4;
const players = Array.from({ length: factoryCount * teamSize }, (_, i) => ({
  name: 'Student ' + (i + 1), team: solo ? undefined : 'T' + (i % factoryCount + 1), requestId: randomUUID(),
}));
const sockets = new Set();
let socketError;
const actions = ['extractor', 'melter', 'roller', 'sales_dock'];
const started = performance.now();
const progress = message => console.log(Math.round((performance.now() - started) / 1000) + 's ' + message);

async function request(path, body, expected = 'json') {
  const res = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(60_000),
  });
  assert(res.ok, path.split('?')[0] + ' returned ' + res.status + ': ' + (res.ok ? '' : (await res.text()).slice(0, 200)));
  return expected === 'text' ? res.text() : res.json();
}

async function batch(items, size, fn) {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(fn));
}

async function until(read, pass, label, interval = 80, timeout = 60_000) {
  const end = Date.now() + timeout;
  do {
    if (socketError) throw socketError;
    const result = await read();
    if (pass(result)) return result;
    await delay(interval);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for ' + label);
}

function playerQuery(player) {
  return new URLSearchParams({ room: player.roomCode, id: player.playerId, token: player.token });
}

async function connect(player) {
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/api/rooms/' + player.roomCode + '/ws?' + playerQuery(player));
  sockets.add(socket);
  player.socket = socket;
  player.room = undefined;
  player.board = undefined;
  player.acks = new Map();
  let failure;
  socket.onerror = () => { failure = new Error('Socket error for ' + player.name); };
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (player.socket !== socket) return;
    if (message.t === 'board') {
      try {
        assert.equal(message.campaignCode, player.campaignCode);
        assert.equal(message.total, factoryCount);
        assert.equal(message.you.id, player.factoryId);
        assert.equal(message.rows.length, Math.min(10, factoryCount));
        assert(!('own' in message), 'The heat-wide private rows must stay on the server');
        assert(!player.board?.final || message.final, 'A live board replaced the final result');
        assert(message.serverTime >= (player.board?.serverTime ?? 0));
        if (!message.final) {
          for (const row of [...message.rows, message.you]) {
            assert(!row.winnerLayout && !row.costs && !row.condition, 'Live instructor details reached a student');
          }
        }
        player.board = message;
      } catch (error) { socketError = error; }
    }
    if (message.t === 'room') player.room = message.room;
    if (message.t === 'ack') player.acks.set(message.seq, message);
    if (message.t === 'error') failure = new Error(player.name + ': ' + message.message);
  };
  await until(() => {
    if (failure) throw failure;
    return player.room;
  }, Boolean, 'authenticated seat for ' + player.name);
}

function verifyStandings(rows) {
  assert.equal(rows.length, factoryCount);
  assert.equal(new Set(rows.map(row => row.id)).size, factoryCount);
  const finishers = rows.slice(0, -1);
  const scores = finishers.map(row => row.mission.finishTick);
  for (const [i, row] of finishers.entries()) {
    assert.equal(row.mission.delivered, 1);
    assert(Number.isSafeInteger(scores[i]) && scores[i] > 0);
    if (i) assert(scores[i] >= scores[i - 1]);
    assert.equal(row.rank, scores.indexOf(scores[i]) + 1);
    assert.equal(row.machines, actions.length);
  }
  assert.equal(rows.at(-1).mission.finishTick, null);
  assert.equal(rows.at(-1).rank, factoryCount);
  assert.equal(rows.at(-1).machines, 3);
  for (const row of rows) {
    const expected = players.filter(p => p.factoryId === row.id).map(p => p.name).sort();
    assert.equal(expected.length, teamSize);
    assert.deepEqual(solo ? [row.name] : [...row.members].sort(), expected);
  }
  return scores.length - new Set(scores).size;
}

async function run() {
  const { code, hostKey } = await request('/api/campaigns', {
    title: 'Local campaign QA', capacity: players.length, teamCount: solo ? 0 : factoryCount, teamSize,
    durationMin: 10, expansion: false, defectRate: 0, startTier: 1,
    mission: { item: 'steel_sheet', quantity: 1, ...(advanced && { manufacturedOnly: true }) },
    ...(advanced && { assistance: 'exam', scenario: { advanced, seed: 17, startCash: 2000, mtbfSec: 86400, repairSec: 5 } }),
  });
  const api = '/api/campaigns/' + code;
  const hostQuery = new URLSearchParams({ key: hostKey });
  const hostBoard = () => request(api + '/board?' + hostQuery);
  const join = p => request(api + '/join', { name: p.name, team: p.team, requestId: p.requestId });
  // Race two requests from one student before either returns.
  const [first, duplicate] = await Promise.all([join(players[0]), join(players[0])]);
  assert(first.playerId === duplicate.playerId && first.roomCode === duplicate.roomCode && first.token === duplicate.token,
    'A concurrent retry must receive the same seat');
  Object.assign(players[0], first);
  await batch(players.slice(1), 24, async p => Object.assign(p, await join(p)));
  assert.equal(new Set(players.map(p => p.roomCode + '/' + p.playerId)).size, players.length);
  const rooms = new Set(players.map(p => p.roomCode));
  assert.equal(rooms.size, Math.ceil(factoryCount / 25));
  for (const player of players) {
    player.campaignCode = code;
    player.factoryId = solo ? player.roomCode + ':' + player.playerId : player.team;
  }
  const retry = await join(players[0]);
  assert(retry.token === first.token && retry.playerId === first.playerId && retry.roomCode === first.roomCode,
    'A retry after filling the event must return the original seat');
  progress(players.length + ' unique registrations across ' + rooms.size + ' rooms, including concurrent and full-capacity retries');
  await batch(players, 24, connect);
  assert(players.every(p => p.socket.readyState === WebSocket.OPEN && p.room.campaignBoardPush));
  progress(players.length + ' authenticated sockets open');
  await request(api + '/start?' + hostQuery, {});
  await until(() => players.every(p => p.room?.status === 'running'), Boolean, 'all room starts');
  assert.equal(new Set(players.map(p => p.room.startedAt)).size, 1, 'All rooms must use the same official start time');
  const leads = players.slice(0, factoryCount);
  for (const [index, machine] of actions.entries()) {
    // Leave one working factory without a dock to test the final unfinished rank.
    const active = index === 3 ? leads.slice(0, -1) : leads;
    for (const p of active) p.socket.send(JSON.stringify({
      t: 'act', seq: index + 1, tick: Math.floor((Date.now() - p.room.startedAt) / 100),
      action: { type: 'place', machine, x: 1 + 2 * index, y: 2, dir: 0 },
    }));
    await until(() => active.every(p => p.acks.has(index + 1)), Boolean, 'acknowledgements for ' + machine);
    assert(active.every(p => p.acks.get(index + 1).ok), 'Rejected placement for ' + machine);
  }
  progress((factoryCount * 4 - 1) + ' acknowledged machine placements');
  if (advanced) {
    const originalStart = leads[0].room.startedAt;
    await request(api + '/pause?' + hostQuery, {});
    await until(() => players.every(p => p.room?.pausedAt), Boolean, 'every room paused');
    assert.equal(new Set(players.map(p=>p.room.pausedAt)).size, 1);
    const sendPolicy = seq => {
      for (const p of leads) p.socket.send(JSON.stringify({
        t: 'act', seq, tick: 0, action: { type: 'setFulfillment', policy: 'orders' },
      }));
    };
    sendPolicy(5);
    await until(() => leads.every(p => p.acks.has(5)), Boolean, 'pause rejection');
    assert(leads.every(p => !p.acks.get(5).ok && /paused/.test(p.acks.get(5).error)));
    await delay(350);
    await request(api + '/resume?' + hostQuery, {});
    await until(() => players.every(p => p.room && !p.room.pausedAt), Boolean, 'every room resumed');
    assert(players.every(p => p.room.startedAt >= originalStart + 300 && p.room.assistance === 'exam'));
    sendPolicy(6);
    await until(() => leads.every(p => p.acks.has(6)), Boolean, 'resumed policies');
    assert(leads.every(p => p.acks.get(6).ok));
    progress('synchronized pause, action rejection, resume and advanced order policy verified');
  }
  const last = leads.at(-1);
  // The global board must refresh while the host dashboard is closed.
  await until(() => players.every(p => p.board && (p.factoryId === last.factoryId || p.board.you.mission?.finishTick != null)),
    Boolean, 'completed deliveries pushed with no dashboard open', 250, 90_000);
  const completed = await hostBoard();
  const top = completed.rows.slice(0, 10).map(row => row.id);
  const standings = new Map(completed.rows.map(row => [row.id, row.rank]));
  await until(() => players.every(p => p.board && p.board.you.rank === standings.get(p.factoryId) &&
    p.board.rows.map(row => row.id).join(',') === top.join(',')), Boolean, 'all live global ranks over sockets');
  progress(players.length + ' student sockets matched the host ranking without student leaderboard HTTP reads');
  const old = last.socket;
  old.close();
  await until(() => old.readyState === WebSocket.CLOSED, Boolean, 'socket closure');
  await connect(last);
  await until(() => last.board?.you.rank === factoryCount, Boolean, 'global personal rank on reconnect');
  await request(api + '/end?' + hostQuery, {});
  const final = await until(hostBoard, b => b.final, 'final campaign board', 500);
  await until(() => players.every(p => p.board?.final), Boolean, 'final standings pushed to every student');
  for (const p of players) {
    assert.deepEqual(p.board.you, final.rows.find(row => row.id === p.factoryId));
    assert.deepEqual(p.board.rows, final.rows.slice(0, 10));
  }
  const ties = verifyStandings(final.rows);
  if (factoryCount >= 125) assert(ties > 0, 'Expected a shared finish tick in this run');
  await request(api + '/end?' + hostQuery, {});
  assert.deepEqual((await hostBoard()).rows, final.rows);
  const disconnected = players.filter(p => p.socket.readyState !== WebSocket.OPEN);
  assert.equal(disconnected.length, 0, disconnected.length + ' participant sockets closed before collecting results');
  const csv = await request(api + '/results.csv?' + hostQuery, undefined, 'text');
  const [, header, ...records] = csv.trimEnd().split(/\r?\n/);
  // With a shared first place, renumbering teams across heats can change
  // their display order. The debrief uses the first co-winner with a layout.
  const plans = final.rows.filter(row => row.winnerLayout);
  assert(plans.length > 0, 'Missing winning layout');
  for (const row of plans) {
    assert.equal(row.rank, 1);
    assert.equal(row.winnerLayout.stations.length, 4);
  }
  progress('Winning layouts verified, first at display position ' + (final.rows.indexOf(plans[0]) + 1));
  const cols = header.split(',');
  if (advanced) {
    assert(cols.includes('wages_in_running') && cols.includes('orders_met'));
    assert(final.rows.every(row=>row.costs.wages > 0));
  }
  assert.equal(records.length, factoryCount);
  records.forEach((record, i) => {
    const fields = record.split(','); // test names and titles contain no commas
    const row = final.rows[i];
    assert.equal(Number(fields[cols.indexOf('rank')]), row.rank);
    assert.equal(fields[cols.indexOf('name')], row.name);
    if (!solo) assert.equal(fields[cols.indexOf('members')], row.members.join('; '));
    assert.equal(fields[cols.indexOf('mission_item')], 'steel_sheet');
    assert.equal(fields[cols.indexOf('finish_seconds')], row.mission.finishTick === null ? '' : String(row.mission.finishTick / 10));
  });
  progress(factoryCount + ' verified final ranks and CSV records, ' + ties + ' finishers sharing an earlier rank and one unfinished factory');
}

try { await run(); }
finally { for (const socket of sockets) socket.close(); }
