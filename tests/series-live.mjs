// Run only against a disposable local Worker, e.g. node tests/series-live.mjs 19238
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
const port = Number(process.argv[2] ?? 19238);
assert(Number.isInteger(port) && port > 0 && port <= 65535);
const base = 'http://127.0.0.1:' + port;
async function request(path, body, expected = 200) {
  const res = await fetch(base + path, { method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(12000) });
  assert.equal(res.status, expected, path.split('?')[0] + ' HTTP ' + res.status);
  return path.includes('results.csv') ? res.text() : res.json();
}
const sockets = [];
function open(code, query) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/rooms/' + code + '/ws?' + new URLSearchParams(query));
  sockets.push(ws);
  const log = [];
  ws.onmessage = e => log.push(JSON.parse(e.data));
  return {
    send: msg => ws.send(JSON.stringify(msg)),
    async wait(t, matches = () => true) {
      for (let i = 0; i < 300; i++) {
        const msg = log.find(m => m.t === t && matches(m));
        if (msg) return msg;
        await delay(40);
      }
      throw Error('No ' + t + ' after ' + log.map(m => m.t).slice(-12).join(' '));
    },
  };
}
async function run(campaign) {
  const root = '/api/' + (campaign ? 'campaigns' : 'rooms');
  const settings = { durationMin: 10, rounds: 3, teamSize: 1, capacity: 3, scoring: 'efficiency',
    challenge: { item: 'steel_sheet', quantity: 1, minQuality: 100 }, expansion: false, creditLimit: 0,
    scenario: { seed: 7, capitalBudget: 500 }, defectRate: 0 };
  await request(root, { ...settings, rounds: 2 }, 400);
  const { code, hostKey } = await request(root, settings);
  const api = root + '/' + code;
  const { playerId, token, roomCode } = await request(api + '/join', { name: 'Test', requestId: crypto.randomUUID() });
  const player = open(roomCode ?? code, { id: playerId, token });
  const host = campaign ? null : open(code, { key: hostKey });
  await host?.wait('room');
  await player.wait('room', m => m.room.status === 'lobby');
  const command = (t, round) => campaign ? request(api + '/' + t + '?key=' + hostKey + '&round=' + round, {})
    : host.send({ t, round });
  let seq = 0;
  const place = async (round, index) => {
    const machine = ['extractor', 'melter', 'roller', 'sales_dock'][index];
    player.send({ t: 'act', seq: ++seq, round, tick: 0, action: { type: 'place', machine, x: 1 + index * 2, y: 2, dir: 0 } });
    return (await player.wait('ack', m => m.seq === seq)).ok;
  };
  for (let n = 1; n <= 3; n++) {
    await command(n === 1 ? 'start' : 'next', Math.max(n - 1, 1));
    const { room } = await player.wait('room', m => m.room.status === 'running' && m.room.round === n);
    assert.equal(room.scenario.seed, n + 6);
    assert.equal(await place(n - 1, 0), false);
    for (let i = 0; i < (n === 2 ? 3 : 4); i++) assert.equal(await place(n, i), true);
    await delay(n === 2 ? 300 : 8500); // Even the incomplete line needs a production tick.
    await command('end', n);
    const final = await player.wait('board', m => m.final && m.round === n);
    assert.equal(final.you.machines, n === 2 ? 3 : 4);
    assert.equal(final.you.series.points, n === 3 ? 200 : 100);
    assert.deepEqual(final.you.series.rounds.map(r => r.seed), [7,8,9].slice(0, n));
  }
  const csv = await request(api + '/results.csv?key=' + hostKey);
  const [, head, record] = csv.split('\n');
  const value = key => record.split(',')[head.split(',').indexOf(key)];
  assert.equal(value('series_points'), '200');
  assert.equal(value('round_2_points'), '0');
  console.log(root, 'three rounds, stale actions rejected, 100 + 0 + 100 points, CSV matched');
}
async function sharedMachine() {
  const { code, hostKey } = await request('/api/rooms', {
    durationMin: 10, teamSize: 2, teamCount: 2, preparationSec: 120, expansion: false, defectRate: 0,
  });
  const host = open(code, { key: hostKey });
  const { room } = await host.wait('room');
  const team = room.teams[0].code;
  const join = async name => {
    const { playerId, token } = await request('/api/rooms/' + code + '/join', { name, team });
    const p = open(code, { id: playerId, token });
    await p.wait('room');
    return p;
  };
  const a = await join('One'), b = await join('Two');
  host.send({ t: 'start', force: true });
  await b.wait('room', m => m.room.status === 'running');
  const send = async (p, seq, action, success = true) => {
    p.send({ t: 'act', seq, tick: 0, preparing: true, action: { x: 1, y: 2, ...action } });
    const ack = await p.wait('ack', m => m.seq === seq);
    assert.equal(ack.ok, success, ack.error);
    return ack;
  };
  const machine = m => Object.values(JSON.parse(m.state).entities).find(e => e.type === 'extractor');
  const build = { type:'place', machine:'extractor', dir:0 };
  const then = performance.now();
  await send(a,1,build);
  const first = machine(await b.wait('snapshot', machine)).id;
  const elapsed = Math.round(performance.now() - then);
  await send(b,2,{ type:'remove', id:first });
  await send(b,3,build);
  const next = machine(await a.wait('snapshot', m => machine(m)?.id > first)).id;
  await send(b,4,{ type:'setBatch', id:next, size:2, intervalSec:3 });
  const error = await send(a,5,{ type:'setRate', id:first, perMin:30 }, false);
  assert.match(error.error,/station has changed/i);
  await a.wait('snapshot', m => machine(m)?.id === next && machine(m)?.batch?.size === 2);
  await send(a,6,{ type:'setRate', id:next, perMin:40 });
  await b.wait('snapshot', m => machine(m)?.id === next && machine(m)?.rateLimit === 40);
  host.send({t:'end'});
  await a.wait('board',m=>m.final);
  console.log('Shared factory: first edit visible in',elapsed,'ms, replacement protected and teammate edits accepted');
}
try { await Promise.all([run(true), run(false), sharedMachine()]); }
finally { for (const socket of sockets) socket.close(); }
