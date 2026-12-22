// Run only against a disposable local Worker, e.g. node tests/formal-live.mjs 19238
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
const port = Number(process.argv[2] ?? 19238);
assert(Number.isInteger(port) && port > 0 && port <= 65535);
const base = 'http://127.0.0.1:' + port;
async function request(path, body, expected = 200) {
  const res = await fetch(base + path, { method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(12000) });
  assert.equal(res.status, expected, path.split('?')[0] + ' HTTP ' + res.status);
  return path.includes('.csv') ? res.text() : res.json();
}
const sockets = [];
function open(code, query) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/rooms/' + code + '/ws?' + new URLSearchParams(query));
  sockets.push(ws);
  const log = [];
  ws.onmessage = e => log.push(JSON.parse(e.data));
  return {
    log, send: msg => ws.send(JSON.stringify(msg)),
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
async function verify(campaign) {
  const root = campaign ? '/api/campaigns' : '/api/rooms';
  const settings = { durationMin: 10, competitionFormat: 'tournament', rounds: 3, capacity: 27, teamSize: 1,
    defectRate: 0, scoring: 'profit', expansion: false, scenario: { seed: 7, capitalBudget: 500 } };
  await request(root, { ...settings, rounds: 1 }, 400);
  await request(root, { ...settings, automatedProduction: true, preparationSec: 0 }, 400);
  const { code, hostKey } = await request(root, settings);
  const api = root + '/' + code;
  const auth = '?key=' + encodeURIComponent(hostKey);
  const seat = i => request(api + '/join', { name: 'Player ' + i, requestId: crypto.randomUUID() });
  const account = await seat(0);
  if (campaign) for (let i = 1; i < 26; i++) await seat(i);
  const host = campaign ? null : open(code, { key: hostKey });
  await host?.wait('room');
  const player = open(account.roomCode ?? code, { id: account.playerId, token: account.token, delta: 1 });
  await player.wait('room', m => m.room.status === 'lobby' && m.room.lockEnrollment && m.room.competitionFormat === 'tournament');
  const control = (t, attempt = 0) => campaign
    ? request(api + '/' + t + auth + '&round=1&attempt=' + attempt, { reason: 'Clock check' })
    : host.send({ t: ({ restart: 'restartRound', release: 'releaseResults' })[t] ?? t, round: 1, attempt, reason: 'Clock check' });
  await control('start');
  await player.wait('room', m => m.room.status === 'running');
  const act = async (attempt, seq) => {
    player.send({ t: 'act', tick: 0, round: 1, attempt, seq, action: { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 } });
    return (await player.wait('ack', m => m.seq === seq)).ok;
  };
  assert.equal(await act(0,1), true);
  await control('restart');
  const replay = await player.wait('room', m => m.room.status === 'running' && m.room.attempt === 1);
  assert.equal(replay.room.scenario.seed,7);
  assert.equal(await act(0,2),false);
  assert.equal(await act(1,3),true);
  await delay(350);
  await control('end',1);
  await player.wait('room', m => m.room.resultsHeld && m.room.status === 'ended');
  if (campaign) {
    const q = new URLSearchParams({ room: account.roomCode, id: account.playerId, token: account.token });
    const provisional = await request(api + '/board?' + q);
    assert.equal(provisional.provisional,true);
    assert.equal(provisional.rows.length,0);
    assert.equal(provisional.you.costs,undefined);
    await request(api + '/next' + auth + '&round=1&attempt=1', {}, 409);
  } else {
    const provisional = await player.wait('board', m => m.provisional);
    assert.equal(provisional.rows.length,0);
    assert.equal(provisional.you.costs,undefined);
  }
  assert(!player.log.some(m => m.final));
  await control('release',1);
  const result = await player.wait('board', m => m.final && m.attempt === 1);
  assert.equal(result.you.series.rounds.length,1);
  assert.equal(result.you.machines,1);
  const history = await request(api + '/history' + auth);
  assert.deepEqual(history.history.map(r => [r.outcome, r.attempt]), [['voided',0],['completed',1]]);
  assert.equal(history.history[1].released,true);
  assert(history.audit.some(a => a.action === 'void' && a.detail === 'Clock check'));
  assert((await request(api + '/history.csv' + auth + '&n=2')).includes('Player 0'));
  assert((await request(api + '/history.csv' + auth + '&n=audit')).includes('release'));
  await control('next',1);
  const next = await player.wait('room', m => m.room.round === 2 && m.room.status === 'running');
  assert.equal(next.room.scenario.seed,8);
  console.log(root,'replay, stale command, approval, CSV, journal and round transition passed');
}
try { await verify(false); await verify(true); } finally { for (const s of sockets) s.close(); }
