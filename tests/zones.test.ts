import { describe, expect, it } from 'vitest';
import { DEFAULT_DATA as data, EXPANSION_PRESETS, STARTER_MAP, applyAction, createGame, deserialize, serialize, zonePrice } from '../src/engine';

// Starter workshop, floor 1: areas 1A to 1D east of the partition wall; timber is in area 1C.
const timberZone = STARTER_MAP.zones!.find((z) => z.rects.some(([x, y, w, h]) => 26 >= x && 26 < x + w && 7 >= y && 7 < y + h))!;
const otherZone = STARTER_MAP.zones!.find((z) => z.id !== timberZone.id)!;
import { RoomCore, type RoomMeta } from '../server/room-core';

describe('buying floor areas', () => {
  it('keeps areas locked until bought, then opens them', () => {
    const s = createGame(STARTER_MAP, 1, {});
    s.cash = 5000;
    const timber = { type: 'place', machine: 'extractor', x: 26, y: 7, dir: 0 } as const;
    const r = applyAction(s, data, timber);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toBe('Buy this area first.');
    const z = s.zones.find((q) => q.id === timberZone.id)!;
    expect(zonePrice(s, z)).toBe(timberZone.price);
    expect(applyAction(s, data, { type: 'buyZone', zone: z.id }).ok).toBe(true);
    expect(s.cash).toBe(5000 - timberZone.price);
    expect(applyAction(s, data, timber).ok).toBe(true);
    // Each area bought on the floor makes the others dearer by a tenth.
    const other = s.zones.find((q) => q.id === otherZone.id)!;
    expect(zonePrice(s, other)).toBe(Math.round(otherZone.price * 1.1 / 10) * 10);
    expect(applyAction(s, data, { type: 'buyZone', zone: z.id }).ok).toBe(false);
  });

  it('refuses without cash, without research, and unknown areas', () => {
    const s = createGame(STARTER_MAP, 1, {});
    s.cash = 100;
    expect(applyAction(s, data, { type: 'buyZone', zone: timberZone.id }).ok).toBe(false);
    // Areas can still require research (the map format allows it).
    s.zones[0].research = 'rods_bolts';
    s.cash = 1e5;
    expect(applyAction(s, data, { type: 'buyZone', zone: s.zones[0].id }).ok).toBe(false);
    s.researched.push('rods_bolts');
    expect(applyAction(s, data, { type: 'buyZone', zone: s.zones[0].id }).ok).toBe(true);
    expect(applyAction(s, data, { type: 'buyZone', zone: 'nowhere' }).ok).toBe(false);
  });

  it('opens everything when expansion is off, and survives a save', () => {
    const open = createGame(STARTER_MAP, 1, { openMap: true });
    expect(open.locked.some(Boolean)).toBe(false);
    expect(open.zones.every((z) => z.bought)).toBe(true);
    const s = createGame(STARTER_MAP, 1, {});
    s.cash = 1e5;
    applyAction(s, data, { type: 'buyZone', zone: timberZone.id });
    const back = deserialize(serialize(s));
    expect(back.zones.find((z) => z.id === timberZone.id)!.bought).toBe(true);
    const old = JSON.parse(serialize(s));
    delete old.locked;
    delete old.zones;
    expect(deserialize(JSON.stringify(old)).locked.some(Boolean)).toBe(false);
  });
});

describe('expansion in a competition', () => {
  const T0 = 5_000_000;
  const meta = (expansion?: boolean, layout?: RoomMeta['layout']): RoomMeta => ({
    code: 'ZONE22', title: 'Zones', hostKey: 'k', mapId: 'starter-workshop', durationSec: 600,
    status: 'lobby', createdAt: T0, startedAt: 0, endedAt: 0, seed: 3, expansion, layout,
  });

  it('sells areas when the host turns expansion on, and counts them in net worth', () => {
    const r = new RoomCore(meta(true));
    const j = r.join('Amy', T0);
    if (!j.ok) throw new Error(j.error);
    r.start(T0);
    const id = j.player.id;
    const s = r.states.get(id)!;
    s.cash = 5000;
    const cheapest = [...s.zones].sort((a, b) => a.price - b.price)[0];
    const c = cheapest.cells.find((i) => !s.blocked[i])!;
    const x = c % s.width, y = Math.floor(c / s.width);
    expect(r.act(id, { type: 'place', machine: 'conveyor', x, y, dir: 0 }, 0, T0 + 100).ok).toBe(false);
    expect(r.act(id, { type: 'buyZone', zone: cheapest.id }, 1, T0 + 200).ok).toBe(true);
    expect(r.leaderboard()[0]).toMatchObject({ netWorth: 5000, worth: { cash: 5000 - cheapest.price, equipment: 0, land: cheapest.price } });
    expect(r.act(id, { type: 'place', machine: 'conveyor', x, y, dir: 0 }, 2, T0 + 300).ok).toBe(true);
    const row = r.leaderboard()[0];
    expect(row.worth).toEqual({ cash: 5000 - cheapest.price - 5, equipment: 5 * data.refundRate, land: cheapest.price });
    // Cash fell by the price + 5; the area keeps its value, the belt counts at half.
    // Net worth ranks to the cent.
    expect(row.netWorth).toBe(Math.round((5000 - 5 + 5 * data.refundRate) * 100) / 100);
    expect(r.info(true).expansion).toBe(true);
    expect(r.info(true).expansionLayout).toEqual(STARTER_MAP.expansion);
  });

  it('divides the floors as the host chose', () => {
    const r = new RoomCore(meta(true, EXPANSION_PRESETS.many));
    const j = r.join('Cleo', T0);
    if (!j.ok) throw new Error(j.error);
    r.start(T0);
    const s = r.states.get(j.player.id)!;
    expect(s.zones.length).toBe(3 * EXPANSION_PRESETS.many.areas);
    expect(r.info(false).expansionLayout).toEqual(EXPANSION_PRESETS.many);
  });

  it('opens the whole map when expansion is off', () => {
    const r = new RoomCore(meta(false));
    const j = r.join('Ben', T0);
    if (!j.ok) throw new Error(j.error);
    r.start(T0);
    expect(r.act(j.player.id, { type: 'place', machine: 'conveyor', x: 20, y: 3, dir: 0 }, 0, T0 + 100).ok).toBe(true);
    expect(r.info(true).expansion).toBe(false);
    expect(r.info(true).expansionLayout).toBeUndefined();
  });
});
