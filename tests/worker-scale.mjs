// Phase 6 black-box scale validation for a LOCAL Wrangler Worker on loopback only.
// Never point this at a deployed service; the host is fixed to 127.0.0.1.
//
// Start a disposable Worker first (separate terminal):
//   npm run build && npx wrangler dev --port 8794 --persist-to /tmp/factory-ops-scale
// Then, for example:
//   node tests/worker-scale.mjs port=8794 players=500 mode=quick            # 2 min prep, host ends once plans qualify
//   node tests/worker-scale.mjs port=8794 players=1000 mode=quick           # 2 campaigns of 500
//   node tests/worker-scale.mjs port=8794 players=2000 mode=soak            # 4 x 500, full 2 min prep + 10 min
//   node tests/worker-scale.mjs port=8794 players=150 mode=quick rounds=3   # 3-round series transitions
//   node tests/worker-scale.mjs selftest                                    # no server: bundle + reference only
// Options: bursts=3 waves=3 reconnect=0.25 batch=24 waitSec=300 prep=120 prodSec=<engine-derived>.
// Every campaign uses the default challenge (10 min, 2 min preparation, 160 sheets, $500, efficiency).
// Quick mode ends early by host command just after the slowest deterministic plan has sold 160 sheets
// in the engine reference, so its standings are graded; prep=60 shortens preparation for dev runs.
// Aggregates above 500 are independent 500-player campaigns run side by side; each is graded
// on its own and checked against the in-process engine reference. No single 2000-player event.
// Results never depend on host speed: outcomes are checked from server ticks, not wall time.
// waitSec only bounds how long a stalled step may hang before the run fails.
// Output is bounded: progress lines plus one JSON summary with p50/p95/max latencies (ms).
// Requires Node 22.4+ (native WebSocket). Uses the bundled esbuild to load tests/scale-harness.ts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';

const args = Object.fromEntries(process.argv.slice(2).map(a => a.includes('=') ? a.split('=') : [a, 'true']));
const num = (key, fallback) => args[key] === undefined ? fallback : Number(args[key]);

// Load the shared plans, default rules and the in-process engine reference.
const harnessPath = fileURLToPath(new URL('./scale-harness.ts', import.meta.url));
const bundled = await build({ entryPoints: [harnessPath], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'warning' });
const harness = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
const RULES = harness.DEFAULT_RULES;
const PLANS = harness.WORKER_PLANS;
const NAMES = Object.keys(PLANS);
const LAYOUTS = harness.workerLayouts();
const QUALIFY = harness.workerQualifyingSec();
const QUALIFIED = Object.values(QUALIFY).filter(s => s !== null);
const TICK_RATE = 10; // ticks per production second (engine DEFAULT_DATA.tickRate)
const planOf = (i, round = 1) => NAMES[(i + round - 1) % NAMES.length];

const port = num('port', 8794);
const total = num('players', 500);
const mode = args.mode ?? 'quick';
const rounds = num('rounds', 1);
const bursts = num('bursts', 3);
const waves = num('waves', 3);
const reconnectShare = num('reconnect', 0.25);
const batchSize = num('batch', 24);
const waitMs = num('waitSec', 300) * 1000;
const preparationSec = num('prep', RULES.preparationSec);
// Engine-derived: a few seconds after the slowest qualifying plan reached the challenge quantity.
const prodSec = num('prodSec', Math.max(...QUALIFIED) + 5);
const durationSec = RULES.durationSec;
assert(Number.isInteger(port) && port > 0 && port < 65536, 'Expected a local port');
assert(Number.isInteger(total) && total >= 7 && total <= 2000, 'players must be 7..2000');
assert(['quick', 'soak'].includes(mode), 'mode must be quick or soak');
assert([1, 3, 5].includes(rounds), 'rounds must be 1, 3 or 5');
assert(reconnectShare >= 0 && reconnectShare <= 1);
assert(Number.isInteger(batchSize) && batchSize > 0 && batchSize <= 500);
assert(Number.isInteger(bursts) && bursts > 0 && bursts <= 10);
assert(Number.isInteger(waves) && waves >= 0 && waves <= 10);
assert(Number.isInteger(preparationSec) && preparationSec >= 60 && preparationSec <= RULES.preparationSec && preparationSec % 60 === 0,
  'prep must be 60 or 120 seconds (plans are submitted during preparation)');
assert(Number.isInteger(prodSec) && prodSec >= 1 && prodSec < durationSec, 'prodSec must be within the round');
assert(waitMs >= 30_000, 'waitSec must be at least 30');
assert(QUALIFIED.length > 1, 'At least two plans must qualify for graded standings');
const CAMPAIGN_CAP = 500;
const soak = mode === 'soak';
const base = 'http://127.0.0.1:' + port;

const started = performance.now();
const progress = message => console.log(Math.round((performance.now() - started) / 1000) + 's ' + message);
const samples = { join: [], connect: [], prepAck: [], burstAck: [], reconnect: [], hostBoard: [] };
const pct = values => {
  const v = [...values].sort((a, b) => a - b);
  const at = q => v.length ? Math.round(v[Math.min(v.length - 1, Math.ceil(q * v.length) - 1)]) : null;
  return { n: v.length, p50: at(0.5), p95: at(0.95), max: at(1) };
};

if (args.selftest) {
  const ref = harness.workerReference(durationSec * TICK_RATE);
  assert.deepEqual(Object.keys(ref).sort(), NAMES.filter(n => !PLANS[n].late).sort());
  assert.deepEqual(Object.keys(LAYOUTS).sort(), Object.keys(ref).sort());
  const body = harness.workerCampaignBody('selftest', CAMPAIGN_CAP, rounds, preparationSec);
  assert.equal(body.durationMin * 60, durationSec);
  assert.deepEqual(body.challenge, RULES.challenge);
  const early = harness.workerReference(prodSec * TICK_RATE);
  for (const [name, sec] of Object.entries(QUALIFY)) assert.equal(early[name].score == null, sec === null || prodSec < sec, name + ' early grading');
  console.log('selftest ok: plans ' + NAMES.join(',') + '; qualifying seconds ' + JSON.stringify(QUALIFY) + '; quick end ' + prodSec + 's; reference scores ' +
    JSON.stringify(Object.fromEntries(Object.entries(ref).map(([k, v]) => [k, v.score == null ? null : Number(v.score.toFixed(4))]))));
  process.exit(0);
}

async function request(path, body, expected = 'json', status = 200) {
  const t = performance.now();
  const res = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(waitMs),
  });
  const text = await res.text();
  assert.equal(res.status, status, path.split('?')[0] + ' returned ' + res.status + ': ' + text.slice(0, 200));
  return { body: expected === 'text' ? text : JSON.parse(text || 'null'), ms: performance.now() - t };
}
async function batch(items, fn) {
  for (let i = 0; i < items.length; i += batchSize) await Promise.all(items.slice(i, i + batchSize).map(fn));
}
let socketError;
async function until(read, label, interval = 80, expectedAt = 0) {
  // A planned wait for preparation or production is not a stalled Worker.
  const end = Math.max(Date.now(), expectedAt) + waitMs;
  do {
    if (socketError) throw socketError;
    const result = await read();
    if (result) return result;
    await delay(interval);
  } while (Date.now() < end);
  throw new Error('Stalled waiting for ' + label);
}

const sockets = new Set();
function connect(p) {
  const t = performance.now();
  const q = new URLSearchParams({ room: p.roomCode, id: p.playerId, token: p.token });
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/rooms/' + p.roomCode + '/ws?' + q);
  sockets.add(ws);
  // Forget everything from the previous socket so recovery is proven by fresh messages only.
  Object.assign(p, { socket: ws, room: undefined, board: undefined, snapshot: undefined, acks: new Map(), stateTimes: [] });
  ws.onerror = () => { if (p.socket === ws && !p.closing) socketError = new Error('Socket error for ' + p.name); };
  ws.onmessage = event => {
    if (p.socket !== ws) return;
    const m = JSON.parse(event.data);
    if (m.t === 'room') p.room = m.room;
    else if (m.t === 'ack') p.acks.set(m.seq, { ...m, at: performance.now() });
    else if (m.t === 'board') {
      if (!m.final) for (const row of [...m.rows, m.you].filter(Boolean)) {
        if (row.costs || row.condition || row.winnerLayout) socketError = new Error('Private live row reached ' + p.name);
      }
      p.board = m;
    } else if (m.t === 'error') socketError = new Error(p.name + ': ' + m.message);
    else if (m.t === 'snapshot') {
      p.snapshot = m.state; // full state: this client does not negotiate deltas
      p.stateTimes.push(performance.now()); if (p.stateTimes.length > 16) p.stateTimes.shift();
    }
  };
  return until(() => p.room && (p.room.status === 'lobby' || p.stateTimes.length), 'seat for ' + p.name, 40).then(() => samples.connect.push(performance.now() - t));
}
function send(p, action, extra = {}) {
  const seq = ++p.seq;
  p.socket.send(JSON.stringify({ t: 'act', seq, tick: 0, ...(rounds > 1 && { round: p.round }), action, ...extra }));
  return seq;
}
const globalId = p => p.roomCode + ':' + p.playerId;

/** Reconnect and prove the student got their own factory back: own row, own layout. */
async function reconnect(p) {
  const before = p.snapshot && harness.layoutSignature(p.snapshot);
  p.closing = true; p.socket.close(); p.closing = false;
  await connect(p);
  await until(() => p.snapshot && p.board?.you, 'own factory after reconnect for ' + p.name, 40);
  assert.equal(p.board.you.id, globalId(p), 'Reconnect returned another seat to ' + p.name);
  assert.equal(p.board.you.name, p.name, 'Reconnect returned another student name to ' + p.name);
  const after = harness.layoutSignature(p.snapshot);
  if (before !== undefined) assert.equal(after, before, 'Factory changed across reconnect for ' + p.name);
  if (!PLANS[p.plan].late) assert.equal(after, LAYOUTS[p.plan], 'Reconnect restored the wrong factory layout for ' + p.name);
}

async function runCampaign(index, players) {
  const tag = 'C' + (index + 1);
  const { body: created } = await request('/api/campaigns', harness.workerCampaignBody('Scale validation ' + tag, players.length, rounds, preparationSec));
  const api = '/api/campaigns/' + created.code;
  const key = '?key=' + encodeURIComponent(created.hostKey);
  await request(api + '/start?key=wrong', {}, 'json', 403).catch(async () => request(api + '/start?key=wrong', {}, 'json', 401));
  await batch(players, async p => {
    const r = await request(api + '/join', { name: p.name, requestId: p.requestId });
    samples.join.push(r.ms);
    Object.assign(p, r.body, { seq: 0, round: 1 });
  });
  assert.equal(new Set(players.map(p => globalId(p))).size, players.length);
  await batch(players, connect);
  progress(`${tag}: ${players.length} seats in ${new Set(players.map(p => p.roomCode)).size} heats connected`);
  const final = [];
  for (let round = 1; round <= rounds; round++) {
    for (const p of players) { p.round = round; p.plan = planOf(p.index, round); }
    // Round tags follow the campaign: start in round 1, next from the finished round.
    await request(api + (round === 1 ? '/start' : '/next') + key + '&round=' + Math.max(1, round - 1), {});
    await until(() => players.every(p => p.room?.status === 'running' && (p.room.round ?? 1) === round), tag + ' start');
    const productionAt = players[0].room.startedAt;
    assert.equal(new Set(players.map(p => p.room.startedAt)).size, 1, 'Every heat shares the official start');
    // Preparation decisions, spread across the players. The server tick proves they landed in preparation.
    const prepSeqs = new Map();
    await batch(players, async p => {
      const t = performance.now();
      const seqs = PLANS[p.plan].prep.map(action => send(p, action, { preparing: true }));
      prepSeqs.set(p, seqs);
      if (seqs.length) {
        await until(() => p.acks.has(seqs.at(-1)), 'prep acks', 20);
        samples.prepAck.push(performance.now() - t);
      }
    });
    for (const p of players) for (const seq of prepSeqs.get(p)) {
      const ack = p.acks.get(seq);
      assert.equal(ack?.ok, true, p.plan + ' preparation: ' + ack?.error);
      assert.equal(ack.tick, 0, `${p.plan} decision reached the server after preparation (tick ${ack.tick}); use a longer prep`);
    }
    progress(`${tag} r${round}: preparation decisions acknowledged at tick 0`);
    await until(() => Date.now() >= productionAt + 600, 'production start', 200, productionAt + 600);
    for (const p of players) for (const action of PLANS[p.plan].late ?? []) send(p, action);
    // Burst: every student edits at the same instant.
    for (let b = 0; b < bursts; b++) {
      const t = performance.now();
      const seqs = new Map(players.map(p => [p, send(p, PLANS[p.plan].burst)]));
      await until(() => players.every(p => p.acks.has(seqs.get(p))), 'burst acks', 10);
      for (const p of players) {
        const ack = p.acks.get(seqs.get(p));
        samples.burstAck.push(ack.at - t);
        const expectOk = PLANS[p.plan].burst.x !== 0;
        assert.equal(ack.ok, expectOk, `burst ${p.plan}: ${ack.error}`);
        assert(ack.tick > 0, 'Burst edit acknowledged before production');
      }
    }
    progress(`${tag} r${round}: ${bursts} bursts of ${players.length} simultaneous edits, ack ${JSON.stringify(pct(samples.burstAck))}`);
    // Synchronized pause and resume.
    await request(api + '/pause' + key + '&round=' + round, {});
    await until(() => players.every(p => p.room?.pausedAt), 'every heat paused');
    assert.equal(new Set(players.map(p => p.room.pausedAt)).size, 1, 'Heats paused at different times');
    const probe = players.slice(0, 5).map(p => [p, send(p, PLANS.line.burst)]);
    await until(() => probe.every(([p, s]) => p.acks.has(s)), 'paused acks');
    assert(probe.every(([p, s]) => !p.acks.get(s).ok && /paus/i.test(p.acks.get(s).error)), 'Paused edit accepted');
    await request(api + '/resume' + key + '&round=' + round, {});
    await until(() => players.every(p => p.room && !p.room.pausedAt), 'every heat resumed');
    assert.equal(new Set(players.map(p => p.room.startedAt)).size, 1, 'Heats resumed with different clocks');
    // Faults: malformed frames, abrupt disconnect with an edit in flight, reconnect storms.
    for (const p of players.slice(0, 10)) { p.socket.send('{not json'); p.socket.send('x'.repeat(5000)); }
    const valid = players.slice(0, 10).map(p => [p, send(p, PLANS[p.plan].burst)]);
    await until(() => valid.every(([p, s]) => p.acks.has(s)), 'acks after malformed frames');
    const abrupt = players.filter((_, i) => i % 10 === 3);
    for (const p of abrupt) send(p, PLANS[p.plan].burst);
    await batch(abrupt, reconnect);
    const every = Math.max(1, Math.round(1 / Math.max(reconnectShare, 1e-9)));
    for (let w = 0; reconnectShare && w < waves; w++) {
      // A storm: the whole wave drops and reconnects at once, not in polite batches.
      const wave = players.filter((_, i) => (i + w) % every === 0);
      await Promise.all(wave.map(async p => {
        const t = performance.now();
        await reconnect(p);
        samples.reconnect.push(performance.now() - t);
      }));
    }
    progress(`${tag} r${round}: pause/resume, faults and ${waves} reconnect storms recovered own factories, reconnect ${JSON.stringify(pct(samples.reconnect))}`);
    // End: quick mode ends early by host command once plans qualify; soak waits for the full clock.
    const clock = () => players[0].room.startedAt;
    const endAt = () => clock() + (soak ? durationSec : prodSec) * 1000;
    await until(() => Date.now() >= endAt(), 'scheduled end', 500, endAt());
    if (!soak) await request(api + '/end' + key + '&round=' + round, {});
    const board = await until(async () => {
      const r = await request(api + '/board' + key);
      samples.hostBoard.push(r.ms);
      return r.body.final && r.body;
    }, 'final board', 500);
    await until(() => players.every(p => p.board?.final && (p.board.round ?? 1) === round), 'final boards pushed');
    progress(`${tag} r${round}: all final boards received ${Date.now()-endAt()} ms after scheduled verification point`);
    verify(tag, round, players, board);
    final.push(board);
  }
  const { body: csv } = await request(api + '/results.csv' + key, undefined, 'text');
  verifyCsv(tag, players, final.at(-1), csv);
  return final;
}

function verify(tag, round, players, board) {
  const rows = board.rows;
  assert.equal(rows.length, players.length);
  assert.equal(new Set(rows.map(r => r.id)).size, players.length);
  const byId = new Map(players.map(p => [globalId(p), p]));
  const ticks = new Set(rows.map(r => r.costs?.elapsedTicks));
  assert.equal(ticks.size, 1, 'Heats ended at different ticks: ' + [...ticks].join(','));
  const [elapsed] = ticks;
  if (soak) assert.equal(elapsed, durationSec * TICK_RATE, 'Full default round must run all ticks');
  else assert(elapsed >= prodSec * TICK_RATE, `Early end at tick ${elapsed} came before tick ${prodSec * TICK_RATE}`);
  const ref = harness.workerReference(elapsed, durationSec, preparationSec);
  const perPlan = new Map();
  for (const row of rows) {
    const p = byId.get(row.id);
    assert(p, 'Unknown factory ' + row.id);
    assert.deepEqual(p.board.you, row, 'Student final row differs from host row');
    assert.equal(row.debrief?.measures?.materials?.difference, 0, 'Unbalanced material ledger');
    if (row.score == null) assert.equal(row.rank, 0, 'Unqualified factory was ranked');
    else assert(row.rank > 0 && row.manufacturedSold >= RULES.challenge.quantity, 'Graded factory without the challenge quantity');
    if (PLANS[p.plan].late) continue;
    const sig = JSON.stringify([row.rank, row.score, row.manufacturedSold, row.costs.inventoryTicks]);
    if (!perPlan.has(p.plan)) perPlan.set(p.plan, sig);
    assert.equal(sig, perPlan.get(p.plan), `Cross-heat mismatch for ${p.plan}`);
    const r = ref[p.plan];
    assert.equal(row.manufacturedSold ?? 0, r.manufacturedSold ?? 0, `${p.plan} sales vs engine reference`);
    assert.equal(row.costs.inventoryTicks, r.inventoryTicks, `${p.plan} inventory vs engine reference`);
    assert.equal(row.costs.capitalSpent ?? 0, r.capitalSpent ?? 0, `${p.plan} capital vs engine reference`);
    if (r.score == null) assert.equal(row.score ?? null, null);
    else assert(Math.abs(row.score - r.score) < 1e-9, `${p.plan} score ${row.score} vs ${r.score}`);
  }
  // Meaningful scoring: the qualifying plans are graded with more than one distinct score.
  const graded = new Set(rows.filter(r => r.score != null).map(r => r.score));
  // An explicitly short prodSec also exercises early host stops before qualification.
  if (elapsed >= Math.max(...QUALIFIED) * TICK_RATE) {
    assert(graded.size > 1, 'Fewer than two distinct graded scores');
    assert(rows.some(r => r.rank === 1), 'No winner');
  } else {
    assert.equal(rows.some(r => r.rank === 1), graded.size > 0, 'Invalid early winner');
  }
  progress(`${tag} r${round}: ${rows.length} rows final at tick ${elapsed}; ${perPlan.size} plans equal across heats and the engine reference`);
}

function verifyCsv(tag, players, board, csv) {
  const [, header, ...records] = csv.trimEnd().split(/\r?\n/);
  const cols = header.split(',');
  for (const name of ['rank', 'name', 'manufactured_good_sales', 'eligible', 'score', 'elapsed_seconds', 'capital_spent', 'inventory_unit_ticks'])
    assert(cols.includes(name), 'CSV column missing: ' + name);
  const col = (fields, name) => fields[cols.indexOf(name)];
  const byName = new Map(players.map(p => [p.name, p]));
  const elapsedTicks = board.rows[0].costs.elapsedTicks;
  const ref = harness.workerReference(elapsedTicks, durationSec, preparationSec);
  assert.equal(records.length, players.length);
  records.forEach((record, i) => {
    const f = record.split(','); // fixture names contain no commas
    const row = board.rows[i];
    const p = byName.get(col(f, 'name'));
    assert(p, 'CSV row for an unknown student');
    assert.equal(col(f, 'rank'), row.rank ? String(row.rank) : '');
    assert.equal(col(f, 'name'), row.name);
    assert.equal(col(f, 'challenge_quantity'), String(RULES.challenge.quantity));
    assert.equal(col(f, 'capital_budget'), String(RULES.scenario.capitalBudget));
    assert.equal(col(f, 'scoring'), RULES.scoring);
    assert.equal(Number(col(f, 'elapsed_seconds')), elapsedTicks / TICK_RATE);
    // Good sales and grades: the CSV agrees with the board and, for deterministic plans, the engine.
    const good = Number(col(f, 'manufactured_good_sales') || 0);
    assert.equal(good, row.manufacturedSold ?? 0, 'CSV good sales differ from the board');
    assert.equal(col(f, 'eligible'), row.score == null ? 'no' : 'yes');
    assert.equal(col(f, 'eligible') === 'yes', good >= RULES.challenge.quantity, 'CSV eligibility differs from the challenge rule');
    if (!PLANS[p.plan].late) {
      const r = ref[p.plan];
      assert.equal(good, r.manufacturedSold ?? 0, `${p.plan} CSV good sales vs engine reference`);
      assert.equal(Number(col(f, 'capital_spent') || 0), r.capitalSpent ?? 0, `${p.plan} CSV capital vs engine reference`);
      assert.equal(Number(col(f, 'inventory_unit_ticks')), r.inventoryTicks, `${p.plan} CSV inventory vs engine reference`);
      assert.equal(col(f, 'score') === '', r.score == null, `${p.plan} CSV grade presence`);
    }
    if (row.score != null) {
      assert(Math.abs(Number(col(f, 'score')) - row.score) < 1e-6, 'CSV score differs from the board');
      const score = Number(col(f, 'score_numerator')) * Number(col(f, 'score_multiplier')) / Number(col(f, 'score_denominator'));
      assert(Math.abs(score - row.score) < 1e-9, 'CSV score basis differs');
    }
    if (rounds > 1) assert(Math.abs(Number(col(f, 'series_points')) - row.series.points) < 1e-9);
  });
  progress(`${tag}: ${records.length} CSV records match the final board and the engine reference`);
}

const campaigns = Math.ceil(total / CAMPAIGN_CAP);
const groups = Array.from({ length: campaigns }, (_, c) => {
  const size = Math.floor(total / campaigns) + (c < total % campaigns ? 1 : 0);
  return Array.from({ length: size }, (_, i) => ({ index: i, name: `C${c + 1} Student ${i + 1}`, requestId: randomUUID() }));
});
progress(`${total} synthetic students in ${campaigns} independent campaign(s) of at most ${CAMPAIGN_CAP}, ${mode} mode, ${rounds} round(s), ` +
  (soak ? 'full clock' : `host end after ${prodSec}s`));
try {
  const results = await Promise.all(groups.map((players, c) => runCampaign(c, players)));
  const summary = { ok: true, players: total, campaigns, mode, rounds, latencyMs: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, pct(v)])),
    winnersPerCampaign: results.map(r => r.at(-1).rows.filter(x => x.rank === 1).length), wallSec: Math.round((performance.now() - started) / 1000) };
  console.log(JSON.stringify(summary));
} finally {
  for (const ws of sockets) ws.close();
}
