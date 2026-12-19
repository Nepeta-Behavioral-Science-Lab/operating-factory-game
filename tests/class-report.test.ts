import { expect, it, vi } from 'vitest';
import { RoomCore, studentRows } from '../server/room-core';
import { factorySnapshot, finalComparison, hostSummary } from '../src/client/class-report';
import type { BoardRow } from '../src/shared/protocol';

const lang = vi.hoisted(() => ({ code: 'en' }));
vi.mock('../src/client/i18n', () => ({ getLang: () => lang.code, t: (s: string) => s, statusName: (s: string) => s }));

const row = (rank: number): BoardRow => ({
  id: 'id' + rank, rank, name: '<img src=x>', netWorth: 200, revenue: 30, profit: -70,
  throughputPerMin: 0, wip: 0, leadSec: 0, machines: 5, defectsReturned: 1, defectsCaught: 3,
  condition: { working: 1, blocked: 2, starved: 1, broken: 0, noCash: 0 }, goodSold: 5,
});

it('aggregates machine states and strips live teaching data without changing the host board', () => {
  const core = new RoomCore({
    code: 'ABC234', title: 'Test', hostKey: 'k', mapId: 'starter-workshop', durationSec: 600,
    status: 'lobby', createdAt: 1000, startedAt: 0, endedAt: 0, seed: 7,
  });
  const player = core.join('Student', 1000);
  if (!player.ok) throw new Error('join failed');
  core.start(1000);
  for (const x of [3, 5]) {
    expect(core.act(player.player.id, { type: 'place', machine: 'melter', x, y: 2, dir: 0 }, 0, 1000).ok).toBe(true);
  }
  core.advanceAll(5000, 0);
  const rows = core.leaderboard();
  expect(rows[0]).toMatchObject({ condition: { starved: 2, blocked: 0, working: 0 }, goodSold: 0 });
  const visible = studentRows(rows, false);
  expect(visible[0]).not.toHaveProperty('condition');
  expect(visible[0]).not.toHaveProperty('goodSold');
  expect(studentRows(rows, true)[0].condition?.starved).toBe(2);
});

it('counts distinct factories for the instructor and actual machines for each row', () => {
  lang.code = 'en';
  const summary = hostSummary([row(1), row(2)]);
  expect(summary).toContain('<strong>2</strong><span>blocked</span>');
  expect(summary).toContain('<strong>0</strong><span>broken</span>');
  expect(factorySnapshot(row(1), true, String)).toContain('blocked <b>2</b>');
  expect(hostSummary([{ ...row(1), condition: undefined }])).toBe('');
});

it('compares the student with the leader, handles ties and suppresses missing lead times and unsafe names', () => {
  const first = { ...row(1), mission: { delivered: 15, finishTick: 104 } };
  const own = { ...row(2), mission: { delivered: 3, finishTick: null } };
  for (lang.code of ['en', 'zh']) {
    const html = finalComparison([first, own], own, String);
    expect(html).toContain(lang.code === 'en' ? 'First place' : '第一名');
    expect(html).toContain('<td>-12</td>');
    expect(html).toContain('<th scope="row">lead</th><td>—</td><td>—</td><td>—</td>');
    expect(html).not.toMatch(/<img|NaN|Infinity|undefined/);
    expect(finalComparison([first, own], first, String)).toContain(lang.code === 'en' ? 'Next place' : '下一名');
    expect(finalComparison([first, { ...own, rank: 1 }], first, String)).toContain(lang.code === 'en' ? 'First place' : '第一名');
    expect(finalComparison([row(0)], own, String)).toBe('');
    expect(finalComparison([first], first, String)).toBe('');
  }
});
