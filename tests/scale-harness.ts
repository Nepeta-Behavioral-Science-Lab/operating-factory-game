// Reusable in-process scale harness for Factory Ops (Phase 6 validation).
// It drives the real RoomCore and engine with synthetic students on a virtual clock:
// no network, no Worker runtime, no external service. See tests/scale-validation.test.ts
// for invocation notes and tests/worker-scale.mjs for the loopback Worker counterpart.
//
// One campaign never exceeds MAX_CAMPAIGN_PLAYERS (500). Aggregates of 1000 or 2000
// synthetic players are independent 500-player campaigns run side by side; they are
// compared with each other but never ranked as a single competition.
import { RoomCore, boardCsv, rankBoardRows, studentRows, resultsCsv, type RoomMeta } from '../server/room-core';
import { roundResult } from '../server/series';
import { DEFAULT_DATA, applyAction, deserialize, getEntity, serialize, step, type Action, type GameState } from '../src/engine';
import { MAX_CAMPAIGN_PLAYERS, type BoardRow } from '../src/shared/protocol';

export const HEAT_SIZE = 25; // FACTORIES_PER_ROOM in server/campaign.ts
export const T0 = 1_700_000_000_000;

/** The default classroom challenge (src/client/scenario.ts DEFAULT_COMPETITION). */
export const DEFAULT_RULES = {
  durationSec: 600, preparationSec: 120, assistance: 'standard' as const, scoring: 'efficiency' as const,
  challenge: { item: 'steel_sheet', quantity: 160, minQuality: 100 },
  startTier: 1, maxTier: 1, expansion: false, defectRate: 0, creditLimit: 0,
  scenario: { capitalBudget: 500, seed: 7 },
};

/** Deterministic synthetic behaviours. They are fixtures for the test only, not guidance. */
export type Strategy = 'line' | 'upgrade' | 'batch' | 'throttle' | 'late' | 'partial' | 'idle';
export const STRATEGIES: Strategy[] = ['line', 'upgrade', 'batch', 'throttle', 'late', 'partial', 'idle'];

const LINE = ['extractor', 'melter', 'roller', 'sales_dock'];
const place = (i: number): Action => ({ type: 'place', machine: LINE[i], x: 1 + 2 * i, y: 2, dir: 0 });

/** Actions submitted during preparation. A function receives the current factory state. */
function prepPlan(strategy: Strategy): ((s: GameState) => Action)[] {
  const line = LINE.map((_, i) => () => place(i));
  switch (strategy) {
    case 'line': return line;
    case 'upgrade': return [...line, () => ({ type: 'upgrade', x: 3, y: 2 })];
    case 'batch': return [...line, s => ({ type: 'setBatch', id: getEntity(s, 1, 2)?.id ?? -1, x: 1, y: 2, size: 2, intervalSec: 3 } as Action)];
    case 'throttle': return [...line, () => ({ type: 'setRate', x: 1, y: 2, perMin: 20 })];
    case 'partial': return line.slice(0, 3);
    case 'late': case 'idle': return [];
  }
}

/** Production edits as [production second, action]. Every factory takes part in the burst. */
export const LATE_SEC = 30;
export const BURST_SEC = 60;
const BURST_RATE: Record<Strategy, number> = { line: 30, upgrade: 45, batch: 25, throttle: 20, late: 30, partial: 30, idle: 30 };
function productionPlan(strategy: Strategy): [number, (s: GameState) => Action][] {
  const out: [number, (s: GameState) => Action][] = [];
  if (strategy === 'late') LINE.forEach((_, i) => out.push([LATE_SEC, () => place(i)]));
  out.push([BURST_SEC, () => ({ type: 'setRate', x: 1, y: 2, perMin: BURST_RATE[strategy] })]);
  return out;
}

export interface ScaleOptions {
  players: number;
  /** Production seconds; default 600 (the standard challenge). */
  durationSec?: number;
  preparationSec?: number;
  pause?: { atSec: number; forSec: number } | null;
  /** Production second at which heat 0 of each campaign is serialized and rebuilt. */
  faultAtSec?: number | null;
  /** Production seconds of full reconnect waves (every student re-authenticates and resyncs). */
  reconnectAtSec?: number[];
  /** Seconds between simulated Worker alarms (board refresh); default 10. */
  alarmSec?: number;
}

export interface Percentiles { n: number; p50: number; p95: number; max: number }
export function percentiles(values: number[]): Percentiles {
  const v = [...values].sort((a, b) => a - b);
  const at = (q: number) => v.length ? v[Math.min(v.length - 1, Math.ceil(q * v.length) - 1)] : 0;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { n: v.length, p50: r(at(0.5)), p95: r(at(0.95)), max: r(at(1)) };
}

interface Seat { id: string; token: string; strategy: Strategy; heat: number }
export interface Campaign { code: string; heats: RoomCore[]; seats: Seat[] }

export interface ScaleReport {
  players: number;
  campaigns: Campaign[];
  /** Final merged and ranked rows per campaign. */
  boards: BoardRow[][];
  csv: string[];
  /** Milliseconds of wall time. */
  latency: { act: Percentiles; burstQueue: Percentiles; reconnect: Percentiles; alarm: Percentiles; board: Percentiles };
  rejected: Record<string, number>;
  references: Map<Strategy, { start: GameState; final: GameState }>;
  pausedTicks: number[];
  wallMs: number;
}

function heatMeta(code: string, campaignCode: string, opts: ScaleOptions, heat: number): RoomMeta {
  const r = DEFAULT_RULES;
  return {
    code, title: 'Scale validation', hostKey: 'host-' + code, mapId: 'starter-workshop', campaignCode, teamOffset: heat * HEAT_SIZE,
    durationSec: opts.durationSec ?? r.durationSec, preparationSec: opts.preparationSec ?? r.preparationSec,
    assistance: r.assistance, scoring: r.scoring, challenge: { ...r.challenge }, startTier: r.startTier, maxTier: r.maxTier,
    expansion: r.expansion, defectRate: r.defectRate, creditLimit: r.creditLimit, scenario: { ...r.scenario },
    status: 'lobby', createdAt: T0, startedAt: 0, endedAt: 0, seed: r.scenario.seed,
  };
}

/** Mimics Room.restore() in server/worker.ts from persisted values only. */
export function restoreHeat(core: RoomCore): RoomCore {
  const meta = structuredClone(core.meta);
  const players = structuredClone([...core.players.values()]);
  const saved = [...core.states].map(([id, s]) => [id, serialize(s)] as const);
  const next = new RoomCore(meta);
  for (const p of players) next.players.set(p.id, p);
  for (const [id, json] of saved) next.states.set(id, deserialize(json));
  return next;
}

export function strategyOf(index: number): Strategy {
  return STRATEGIES[index % STRATEGIES.length];
}

export function runScale(opts: ScaleOptions): ScaleReport {
  const began = performance.now();
  const prepMs = (opts.preparationSec ?? DEFAULT_RULES.preparationSec) * 1000;
  const durationSec = opts.durationSec ?? DEFAULT_RULES.durationSec;
  const alarmSec = opts.alarmSec ?? 10;
  const campaigns: Campaign[] = [];
  const act: number[] = [], burstQueue: number[] = [], reconnect: number[] = [], alarm: number[] = [], board: number[] = [];
  const rejected: Record<string, number> = {};
  const references = new Map<Strategy, { start: GameState; final: GameState }>();
  const pausedTicks: number[] = [];

  // Registration: campaigns of at most 500 seats, heats of 25 factories.
  for (let c = 0, left = opts.players; left > 0; c++) {
    const n = Math.min(MAX_CAMPAIGN_PLAYERS, left);
    left -= n;
    const code = 'C' + String(c + 1).padStart(3, '0');
    const heats = Array.from({ length: Math.ceil(n / HEAT_SIZE) }, (_, h) => new RoomCore(heatMeta(code + 'H' + h, code, opts, h)));
    const seats: Seat[] = [];
    for (let i = 0; i < n; i++) {
      const heat = Math.floor(i / HEAT_SIZE);
      const joined = heats[heat].join('Student ' + (c * MAX_CAMPAIGN_PLAYERS + i + 1), T0 + i);
      if (!joined.ok) throw new Error(joined.error);
      seats.push({ id: joined.player.id, token: joined.player.token, strategy: strategyOf(i), heat });
    }
    campaigns.push({ code, heats, seats });
  }
  const start = T0 + 60_000;
  const production = start + prepMs;
  for (const { heats } of campaigns) for (const h of heats) {
    const error = h.start(start);
    if (error) throw new Error(error);
  }

  const submit = (cmp: Campaign, seat: Seat, action: Action, now: number, preparing: boolean) => {
    const t = performance.now();
    const r = cmp.heats[seat.heat].act(seat.id, action, 0, now, preparing);
    const ms = performance.now() - t;
    act.push(ms);
    if (!r.ok) {
      const key = seat.strategy + ':' + action.type + ':' + r.error;
      rejected[key] = (rejected[key] ?? 0) + 1;
    }
    return ms;
  };

  // Preparation: each synthetic student edits at a different moment of the two minutes.
  for (const cmp of campaigns) cmp.seats.forEach((seat, i) => {
    const plan = prepPlan(seat.strategy);
    const state = () => cmp.heats[seat.heat].states.get(seat.id)!;
    plan.forEach((make, k) => submit(cmp, seat, make(state()), start + 1000 + ((i * 37 + k * 911) % (prepMs - 2000)), prepMs > 0));
  });
  // Reference starting states for the independent engine replay.
  for (const seat of campaigns[0].seats) {
    if (!references.has(seat.strategy)) {
      references.set(seat.strategy, { start: structuredClone(campaigns[0].heats[seat.heat].states.get(seat.id)!), final: undefined! });
    }
  }

  // Production timeline on a virtual clock, with paused time shifting the clock.
  const events = new Set<number>([LATE_SEC, BURST_SEC, durationSec]);
  for (let s = alarmSec; s < durationSec; s += alarmSec) events.add(s);
  if (opts.pause) events.add(opts.pause.atSec);
  if (opts.faultAtSec != null) events.add(opts.faultAtSec);
  for (const s of opts.reconnectAtSec ?? []) events.add(s);
  let pausedMs = 0;
  const wall = (sec: number) => production + sec * 1000 + pausedMs;
  for (const sec of [...events].filter(s => s <= durationSec).sort((a, b) => a - b)) {
    const now = wall(sec);
    if (sec === durationSec) break;
    for (const cmp of campaigns) {
      for (const seat of cmp.seats) {
        // Burst edits arrive at the same instant; a heat processes them one at a time.
        for (const [at, make] of productionPlan(seat.strategy)) if (at === sec) {
          const state = cmp.heats[seat.heat].states.get(seat.id)!;
          submit(cmp, seat, make(state), now, false);
        }
      }
      if (sec === BURST_SEC) {
        // Queue delay of each student in a heat = processing of earlier messages + own.
        const perHeat = new Map<number, number>();
        const burstStart = act.length - cmp.seats.length;
        cmp.seats.forEach((seat, i) => {
          const queued = (perHeat.get(seat.heat) ?? 0) + act[burstStart + i];
          perHeat.set(seat.heat, queued);
          burstQueue.push(queued);
        });
      }
      for (let h = 0; h < cmp.heats.length; h++) {
        const t = performance.now();
        cmp.heats[h].advanceAll(now);
        const live = studentRows(cmp.heats[h].leaderboard(), false);
        alarm.push(performance.now() - t);
        for (const row of live) if ('costs' in row || 'condition' in row || 'winnerLayout' in row) throw new Error('Private live row');
      }
      if (sec === opts.faultAtSec) cmp.heats[0] = restoreHeat(cmp.heats[0]);
      if ((opts.reconnectAtSec ?? []).includes(sec)) for (const seat of cmp.seats) {
        const t = performance.now();
        const heat = cmp.heats[seat.heat];
        if (!heat.auth(seat.id, seat.token)) throw new Error('Reconnect refused for ' + seat.id);
        const info = heat.infoFor(seat.id);
        if (info.assistance !== DEFAULT_RULES.assistance) throw new Error('Assistance changed on reconnect');
        serialize(heat.states.get(seat.id)!);
        reconnect.push(performance.now() - t);
      }
    }
    if (opts.pause && sec === opts.pause.atSec) {
      for (const cmp of campaigns) for (const h of cmp.heats) {
        const error = h.setPaused(true, now);
        if (error) throw new Error(error);
      }
      const later = now + opts.pause.forSec * 1000;
      for (const cmp of campaigns) {
        for (const seat of cmp.seats.slice(0, 3)) {
          if (cmp.heats[seat.heat].act(seat.id, { type: 'setRate', x: 1, y: 2, perMin: 1 }, 0, later).ok) throw new Error('Paused edit accepted');
        }
        for (const h of cmp.heats) {
          h.advanceAll(later);
          pausedTicks.push(...[...h.states.values()].map(s => s.tick));
          const error = h.setPaused(false, later);
          if (error) throw new Error(error);
        }
      }
      pausedMs += opts.pause.forSec * 1000;
    }
  }

  // End and grade every campaign.
  const boards: BoardRow[][] = [], csv: string[] = [];
  const end = wall(durationSec);
  for (const cmp of campaigns) {
    for (const h of cmp.heats) h.end(end);
    const t = performance.now();
    const rows = rankBoardRows(cmp.heats.flatMap(h => h.leaderboard()), undefined, 'efficiency');
    board.push(performance.now() - t);
    boards.push(rows);
    const seatNo = new Map(cmp.seats.map((s, i) => [s.id, i + 1]));
    csv.push(boardCsv({ ...cmp.heats[0].meta, code: cmp.code }, rows, seatNo));
    // Per-heat instructor CSV must also be producible after the round.
    for (const h of cmp.heats) resultsCsv(h, h.leaderboard());
  }
  for (const [strategy, ref] of references) {
    const seat = campaigns[0].seats.find(s => s.strategy === strategy)!;
    ref.final = campaigns[0].heats[seat.heat].states.get(seat.id)!;
  }
  return {
    players: opts.players, campaigns, boards, csv, rejected, references, pausedTicks,
    latency: { act: percentiles(act), burstQueue: percentiles(burstQueue), reconnect: percentiles(reconnect), alarm: percentiles(alarm), board: percentiles(board) },
    wallMs: Math.round(performance.now() - began),
  };
}

/** Independent replay of one strategy with engine step()/applyAction() only. */
export function replay(strategy: Strategy, start: GameState, durationSec = DEFAULT_RULES.durationSec): GameState {
  const s = structuredClone(start);
  const edits = productionPlan(strategy).map(([sec, make]) => [sec * DEFAULT_DATA.tickRate, make] as const);
  const end = durationSec * DEFAULT_DATA.tickRate;
  while (s.tick < end) {
    for (const [tick, make] of edits) if (tick === s.tick) applyAction(s, DEFAULT_DATA, make(s));
    step(s, DEFAULT_DATA);
  }
  return s;
}

/** Efficiency score recomputed from raw counts, as documented for the standard challenge. */
export function expectedEfficiency(s: GameState): number | null {
  const good = s.stats.manufacturedSold?.steel_sheet ?? 0;
  if (good < DEFAULT_RULES.challenge.quantity || !s.stats.wipIntegral) return null;
  return good * 60 * DEFAULT_DATA.tickRate / s.stats.wipIntegral;
}

/** Parse the instructor CSV (names contain no commas in these fixtures). */
export function parseCsv(text: string) {
  const [, head, ...records] = text.trimEnd().split('\n');
  const cols = head.split(',');
  return records.map(line => {
    const cells = line.split(',');
    return Object.fromEntries(cols.map((c, i) => [c, cells[i]])) as Record<string, string>;
  });
}

/**
 * Plans for tests/worker-scale.mjs. All decisions happen during preparation so every copy
 * produces the same factory regardless of network timing; the production burst re-sends a
 * value that is already set (an accepted no-op) or misses an empty tile (a rejected edit).
 * 'late' builds during production and is excluded from equality checks.
 */
export const WORKER_PLANS: Record<string, { prep: Action[]; burst: Action; late?: Action[] }> = {
  line: { prep: [...LINE.map((_, i) => place(i)), { type: 'setRate', x: 1, y: 2, perMin: 600 }], burst: { type: 'setRate', x: 1, y: 2, perMin: 600 } },
  upgrade: { prep: [...LINE.map((_, i) => place(i)), { type: 'upgrade', x: 3, y: 2 }, { type: 'setRate', x: 1, y: 2, perMin: 600 }],
    burst: { type: 'setRate', x: 1, y: 2, perMin: 600 } },
  batch: { prep: [...LINE.map((_, i) => place(i)), { type: 'setBatch', id: 1, x: 1, y: 2, size: 2, intervalSec: 3 } as Action],
    burst: { type: 'setRate', x: 0, y: 0, perMin: 30 } },
  throttle: { prep: [...LINE.map((_, i) => place(i)), { type: 'setRate', x: 1, y: 2, perMin: 20 }], burst: { type: 'setRate', x: 1, y: 2, perMin: 20 } },
  partial: { prep: LINE.slice(0, 3).map((_, i) => place(i)), burst: { type: 'setRate', x: 0, y: 0, perMin: 30 } },
  idle: { prep: [], burst: { type: 'setRate', x: 0, y: 0, perMin: 30 } },
  late: { prep: [], burst: { type: 'setRate', x: 0, y: 0, perMin: 30 }, late: LINE.map((_, i) => place(i)) },
};

/**
 * Order-independent description of one factory layout and its release settings, from a
 * GameState or the JSON of a full snapshot. Used to check that a reconnecting student
 * receives their own factory and not another seat's.
 */
export function layoutSignature(state: GameState | string): string {
  const s = typeof state === 'string' ? deserialize(state) : state;
  return Object.values(s.entities).map(e => [e.type, e.x, e.y, e.dir, e.level, e.rateLimit ?? '', e.batch ? e.batch.size + '/' + e.batch.intervalSec : ''].join(':'))
    .sort().join('|');
}

/** Campaign creation body for the Worker that reproduces DEFAULT_RULES (one solo campaign). */
export function workerCampaignBody(title: string, capacity: number, rounds = 1, preparationSec = DEFAULT_RULES.preparationSec) {
  const r = DEFAULT_RULES;
  return {
    title, capacity, teamSize: 1, durationMin: r.durationSec / 60, preparationSec,
    assistance: r.assistance, scoring: r.scoring, challenge: { ...r.challenge }, scenario: { ...r.scenario },
    expansion: r.expansion, defectRate: r.defectRate, creditLimit: r.creditLimit, startTier: r.startTier, maxTier: r.maxTier,
    ...(rounds > 1 && { rounds }),
  };
}

function referenceRoom(durationSec: number, preparationSec: number) {
  const meta = heatMeta('REFER1', '', { players: 1, durationSec, preparationSec }, 0);
  delete meta.campaignCode;
  delete meta.teamOffset;
  const room = new RoomCore(meta);
  const ids = new Map<string, string>();
  for (const name of Object.keys(WORKER_PLANS)) {
    if (WORKER_PLANS[name].late) continue;
    const j = room.join(name, T0);
    if (!j.ok) throw new Error(j.error);
    ids.set(j.player.id, name);
  }
  if (room.start(T0)) throw new Error('start');
  for (const [id, name] of ids) for (const action of WORKER_PLANS[name].prep) {
    const result = room.act(id, action, 0, T0 + 1, preparationSec > 0);
    if (!result.ok) throw Error(name + ' reference setup: ' + result.error);
  }
  return { room, ids };
}

/** Layout signature of each deterministic plan once preparation is complete. */
export function workerLayouts(): Record<string, string> {
  const { room, ids } = referenceRoom(DEFAULT_RULES.durationSec, DEFAULT_RULES.preparationSec);
  return Object.fromEntries([...ids].map(([id, name]) => [name, layoutSignature(room.states.get(id)!)]));
}

/**
 * First whole production second at which each deterministic plan has sold the challenge
 * quantity (null when it never does within the round). An early host end must come after
 * these points for the round to grade anyone; the values come from the engine, not timing.
 */
export function workerQualifyingSec(): Record<string, number | null> {
  const { room, ids } = referenceRoom(DEFAULT_RULES.durationSec, DEFAULT_RULES.preparationSec);
  const out: Record<string, number | null> = Object.fromEntries([...ids.values()].map(n => [n, null]));
  const goal = DEFAULT_RULES.challenge.quantity;
  for (let sec = 1; sec <= DEFAULT_RULES.durationSec; sec++) {
    room.advanceAll(room.meta.startedAt + sec * 1000);
    for (const [id, name] of ids) {
      if (out[name] === null && (room.states.get(id)!.stats.manufacturedSold?.[DEFAULT_RULES.challenge.item] ?? 0) >= goal) out[name] = sec;
    }
  }
  return out;
}

/** Expected final rows for the deterministic Worker plans after `elapsedTicks` of production. */
export function workerReference(elapsedTicks: number, durationSec = DEFAULT_RULES.durationSec, preparationSec = DEFAULT_RULES.preparationSec) {
  const { room, ids } = referenceRoom(durationSec, preparationSec);
  room.end(room.meta.startedAt + elapsedTicks * 1000 / DEFAULT_DATA.tickRate);
  const out: Record<string, { score: number | null | undefined; manufacturedSold?: number; inventoryTicks?: number; capitalSpent?: number }> = {};
  for (const row of room.leaderboard()) {
    out[ids.get(row.id)!] = { score: row.score, manufacturedSold: row.manufacturedSold, inventoryTicks: row.costs?.inventoryTicks, capitalSpent: row.costs?.capitalSpent };
  }
  return out;
}

/** Production second of round 2 at which the series room is paused and restored. */
export const SERIES_PAUSE_SEC = 200;

/** Three rounds in a standalone room, the classroom series path (room.nextRound). */
export function runSeries(players: number, rounds: 3 | 5 = 3, durationSec = DEFAULT_RULES.durationSec) {
  const meta = heatMeta('SERIES', '', { players, durationSec }, 0);
  delete meta.campaignCode;
  delete meta.teamOffset;
  meta.rounds = rounds;
  let room = new RoomCore(meta);
  const seats: Seat[] = [];
  for (let i = 0; i < players; i++) {
    const j = room.join('Student ' + (i + 1), T0 + i);
    if (!j.ok) throw new Error(j.error);
    seats.push({ id: j.player.id, token: j.player.token, strategy: strategyOf(i), heat: 0 });
  }
  const perRound: BoardRow[][] = [];
  const pausedTicks: number[] = [];
  let now = T0 + 60_000;
  if (room.start(now)) throw new Error('start');
  for (let round = 1; round <= rounds; round++) {
    const production = room.meta.startedAt;
    seats.forEach((seat, i) => {
      // Round r rotates strategies so standings change between rounds.
      const strategy = strategyOf(i + round - 1);
      for (const make of prepPlan(strategy)) room.act(seat.id, make(room.states.get(seat.id)!), 0, now + 1000, true);
    });
    let shift = 0;
    for (let sec = 10; sec <= durationSec; sec += 10) {
      const at = production + sec * 1000 + shift;
      room.advanceAll(at);
      if (round === 2 && sec === SERIES_PAUSE_SEC) {
        // Mid-round pause, Durable Object eviction and restore from persisted values, resume.
        const error = room.setPaused(true, at);
        if (error) throw new Error(error);
        room = restoreHeat(room);
        for (const seat of seats) if (!room.auth(seat.id, seat.token)) throw new Error('Seat lost on restore');
        room.advanceAll(at + 30_000);
        pausedTicks.push(...[...room.states.values()].map(s => s.tick));
        const resume = room.setPaused(false, at + 30_000);
        if (resume) throw new Error(resume);
        shift = 30_000;
      }
    }
    now = production + durationSec * 1000 + shift;
    room.end(now);
    perRound.push(room.leaderboard());
    if (round < rounds) {
      const error = room.nextRound(now, round);
      if (error) throw new Error(error);
      if (room.meta.round !== round + 1) throw new Error('Round did not advance');
    }
  }
  return { room, seats, perRound, pausedTicks, csv: resultsCsv(room, perRound.at(-1)!), expectedPast: perRound.slice(0, -1).map((rows, i) => roundResult(rows, 7 + i)) };
}
