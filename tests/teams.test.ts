import { describe, expect, it } from 'vitest';
import { RoomCore, resultsCsv, type RoomMeta } from '../server/room-core';
import { lifetimeHead } from '../server/measures-csv';
import { teamSettingsError } from '../src/shared/protocol';
import { getEntity, type Action } from '../src/engine';

const T0 = 2_000_000;
const meta = (over: Partial<RoomMeta> = {}): RoomMeta => ({
  code: 'TEAM23', title: 'Team test', hostKey: 'k', mapId: 'starter-workshop', durationSec: 600,
  status: 'lobby', createdAt: T0, startedAt: 0, endedAt: 0, seed: 11,
  teamSize: 3, teamCount: 4, lobbyPick: true, ...over,
});

function joinAll(r: RoomCore, names: string[], code = '') {
  return names.map((n) => {
    const j = r.join(n, T0, code);
    if (!j.ok) throw new Error(j.error);
    return j.player.id;
  });
}

describe('team settings', () => {
  it('accepts solo and team rooms within the limits', () => {
    expect(teamSettingsError(1, 0)).toBeNull();
    expect(teamSettingsError(3, 10)).toBeNull();
    expect(teamSettingsError(6, 66)).toBeNull();
    expect(teamSettingsError(0, 5)).not.toBeNull();
    expect(teamSettingsError(7, 5)).not.toBeNull();
    expect(teamSettingsError(3, 1)).not.toBeNull();
    expect(teamSettingsError(6, 100)).not.toBeNull(); // 600 players is over the room limit
  });

  it('creates numbered teams with distinct join codes', () => {
    const r = new RoomCore(meta({ teamCount: 30 }));
    expect(r.teams.size).toBe(30);
    expect(new Set([...r.teams.values()].map((t) => t.code)).size).toBe(30);
    expect(r.capacity).toBe(90);
  });

  it('keeps a room without team settings as a solo competition', () => {
    const r = new RoomCore(meta({ teamSize: undefined, teamCount: undefined }));
    expect(r.teamMode).toBe(false);
    const [a] = joinAll(r, ['Amy']);
    expect(r.factoryOf(a)).toBe(a);
  });
});

describe('joining teams', () => {
  it('joins by team code, refuses a full team and an unknown code', () => {
    const r = new RoomCore(meta({ teamSize: 2 }));
    const t2 = r.teams.get('T2')!;
    joinAll(r, ['A', 'B'], t2.code.toLowerCase());
    expect(r.members('T2')).toHaveLength(2);
    const full = r.join('C', T0, t2.code);
    expect(full.ok).toBe(false);
    expect(r.join('D', T0, 'ZZZZ').ok).toBe(false);
  });

  it('lets players pick a team in the lobby only when the host allows it', () => {
    const open = new RoomCore(meta());
    const [a] = joinAll(open, ['Amy']);
    expect(open.factoryOf(a)).toBeNull();
    expect(open.pickTeam(a, 'T3')).toBeNull();
    expect(open.factoryOf(a)).toBe('T3');
    expect(open.pickTeam(a, null)).toBeNull();
    expect(open.pickTeam(a, 'T9')).not.toBeNull();

    const closed = new RoomCore(meta({ lobbyPick: false }));
    const [b] = joinAll(closed, ['Ben']);
    expect(closed.pickTeam(b, 'T1')).not.toBeNull();
    // The host can still place the player.
    expect(closed.move(b, 'T1')).toBeNull();
    expect(closed.factoryOf(b)).toBe('T1');
  });

  it('auto-balances unassigned players so team sizes differ by at most one', () => {
    const r = new RoomCore(meta({ teamCount: 4, teamSize: 3 }));
    const ids = joinAll(r, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']);
    r.move(ids[0], 'T1');
    r.move(ids[1], 'T1');
    expect(r.balance()).toBe(8);
    const sizes = [...r.teams.keys()].map((t) => r.members(t).length);
    expect(sizes.reduce((x, y) => x + y, 0)).toBe(10);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
  });

  it('places unassigned players at the start, locks teams, and gives each team one factory', () => {
    const r = new RoomCore(meta({ teamCount: 3, teamSize: 2 }));
    const ids = joinAll(r, ['a', 'b', 'c', 'd']);
    r.move(ids[0], 'T1');
    expect(r.start(T0, true)).toBeNull();
    for (const id of ids) expect(r.factoryOf(id)).not.toBeNull();
    // Four players in teams of two: two or three teams are used, and only they have factories.
    const used = new Set(ids.map((id) => r.factoryOf(id)));
    expect(r.states.size).toBe(used.size);
    expect(r.move(ids[0], 'T2')).not.toBeNull();
    expect(r.pickTeam(ids[1], 'T2')).not.toBeNull();
  });

  it('puts a late joiner into the smallest team with room', () => {
    const r = new RoomCore(meta({ teamCount: 2, teamSize: 2 }));
    const [a, b, c] = joinAll(r, ['a', 'b', 'c']);
    r.move(a, 'T1');
    r.move(b, 'T1');
    r.move(c, 'T2');
    r.start(T0, true); // T2 is short: a force start
    const late = r.join('late', T0 + 30_000);
    expect(late.ok && r.factoryOf(late.player.id)).toBe('T2');
    expect(r.join('too many', T0 + 31_000).ok).toBe(false);
  });
});

describe('shared team factory', () => {
  it('applies every member’s actions to the same factory and ranks teams', () => {
    const r = new RoomCore(meta({ teamCount: 2, teamSize: 3 }));
    const [a, b, c] = joinAll(r, ['Amy', 'Ben', 'Cho']);
    r.move(a, 'T1');
    r.move(b, 'T1');
    r.move(c, 'T2');
    r.start(T0, true);
    const acts: [string, Action][] = [
      [a, { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 }],
      [b, { type: 'place', machine: 'melter', x: 3, y: 2, dir: 0 }],
      [a, { type: 'place', machine: 'roller', x: 5, y: 2, dir: 0 }],
      [b, { type: 'place', machine: 'sales_dock', x: 7, y: 2, dir: 0 }],
    ];
    acts.forEach(([p, act], i) => {
      const res = r.act(p, act, i * 5, T0 + i * 500);
      expect(res.ok).toBe(true);
      expect(res.factory).toBe('T1');
    });
    const shared = r.states.get('T1')!;
    expect(getEntity(shared, 3, 2)?.type).toBe('melter');
    expect(getEntity(shared, 7, 2)?.type).toBe('sales_dock');
    // A member of the other team cannot touch team 1's floor: the cell is free in team 2's factory.
    expect(r.act(c, { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 }, 30, T0 + 3000).ok).toBe(true);
    expect(getEntity(r.states.get('T2')!, 3, 2)).toBeUndefined();

    r.end(T0 + 300_000);
    const rows = r.leaderboard();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: 'T1', name: 'Team 1', teamNo: 1, members: ['Amy', 'Ben'] });
    const csv = resultsCsv(r, rows);
    // Members stay after the earlier columns; lifetime measures and revenue_cents are appended.
    expect(csv.split('\n')[1].endsWith(',members,' + lifetimeHead.join(','))).toBe(true);
    expect(csv).toContain('Amy; Ben');
  });

  it('shows each player their own team code only', () => {
    const r = new RoomCore(meta({ teamCount: 2 }));
    const [a] = joinAll(r, ['Amy']);
    r.move(a, 'T2');
    const info = r.infoFor(a);
    expect(info.yourTeam).toBe('T2');
    expect(info.teams!.find((t) => t.id === 'T2')!.code).toBe(r.teams.get('T2')!.code);
    expect(info.teams!.find((t) => t.id === 'T1')!.code).toBeUndefined();
    const host = r.infoFor(undefined);
    expect(host.teams!.every((t) => !!t.code)).toBe(true);
    expect(host.players![0].team).toBe('T2');
  });
});

describe('complete teams and force start', () => {
  it.each([false, true])('keeps everyone in the lobby when there are too few open seats (force=%s)', (force) => {
    const r = new RoomCore(meta({ teamSize: 2, teamCount: 2 }));
    const [a, b, c] = joinAll(r, ['Ann', 'Ben', 'Cat']);
    r.pickTeam(a, 'T1');
    r.pickTeam(b, 'T2');
    r.setComplete('T1', true);
    r.setComplete('T2', true);
    expect(r.start(T0, force)).toMatch(/reopen/i);
    expect(r.meta.status).toBe('lobby');
    expect(r.states.size).toBe(0);
    expect(r.infoFor(undefined).capacity).toBe(2);
    expect(r.factoryOf(c)).toBeNull();

    r.setComplete('T2', false);
    expect(r.infoFor(undefined).capacity).toBe(3);
    expect(r.start(T0, force)).toBeNull();
    expect(r.factoryOf(c)).toBe('T2');
    for (const id of [a, b, c]) expect(r.states.has(r.factoryOf(id)!)).toBe(true);
  });

  it('a complete team takes no auto-placement, team-code joins or picks', () => {
    const r = new RoomCore(meta({ teamCount: 2 }));
    const [a, b] = joinAll(r, ['Ann', 'Ben']);
    expect(r.pickTeam(a, 'T1')).toBeNull();
    expect(r.pickTeam(b, 'T1')).toBeNull();
    expect(r.setComplete('T1', true)).toBeNull();
    expect(r.infoFor(a).teams![0].complete).toBe(true);
    expect(r.capacity).toBe(2 + 3);
    const code = r.teams.get('T1')!.code;
    const j = r.join('Cat', T0, code);
    expect(j.ok).toBe(false);
    const [c] = joinAll(r, ['Cat']);
    expect(r.pickTeam(c, 'T1')).not.toBeNull();
    r.balance();
    expect(r.players.get(c)!.team).toBe('T2');
  });

  it('only a team with members can be marked complete, and it opens again when emptied', () => {
    const r = new RoomCore(meta({ teamCount: 2 }));
    expect(r.setComplete('T1', true)).not.toBeNull();
    const [a] = joinAll(r, ['Ann']);
    r.pickTeam(a, 'T1');
    r.setComplete('T1', true);
    r.pickTeam(a, null);
    expect(r.teams.get('T1')!.complete).toBe(false);
  });

  it('start waits for teams that are neither full nor complete, unless forced', () => {
    const r = new RoomCore(meta({ teamCount: 2 }));
    const [a, b, c] = joinAll(r, ['Ann', 'Ben', 'Cat']);
    r.pickTeam(a, 'T1');
    r.pickTeam(b, 'T1');
    r.pickTeam(c, 'T2');
    expect(r.notReady().map((x) => x.id)).toEqual(['T1', 'T2']);
    expect(r.start(T0)).not.toBeNull();
    r.setComplete('T1', true);
    r.setComplete('T2', true);
    expect(r.notReady()).toEqual([]);
    expect(r.start(T0)).toBeNull();
  });

  it('the host can force a start with teams still waiting', () => {
    const r = new RoomCore(meta({ teamCount: 2 }));
    joinAll(r, ['Ann', 'Ben']);
    expect(r.start(T0, true)).toBeNull();
    expect(r.meta.status).toBe('running');
    expect(r.states.size).toBe(2);
  });

  it('late joiners skip complete teams', () => {
    const r = new RoomCore(meta({ teamCount: 2 }));
    const [a] = joinAll(r, ['Ann']);
    r.pickTeam(a, 'T1');
    r.setComplete('T1', true);
    r.start(T0, true);
    const [z] = joinAll(r, ['Zoe']);
    expect(r.players.get(z)!.team).toBe('T2');
  });
});

describe('host lobby information', () => {
  it('lists the teams that would start short', () => {
    const r = new RoomCore(meta({ teamCount: 2 }));
    const [a] = joinAll(r, ['Ann']);
    r.pickTeam(a, 'T1');
    expect(r.infoFor(undefined).notReady).toEqual([{ id: 'T1', no: 1, members: 1 }]);
    expect(r.infoFor(a).notReady).toBeUndefined();
  });
});
