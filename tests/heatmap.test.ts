import { expect, it, vi } from 'vitest';
import { DEFAULT_DATA, LEVELS, createLevelGame, stepMany } from '../src/engine';
import { glossary, heatControls, heatmaps, heatValue, isStation, nextStation } from '../src/client/heatmap';

const locale = vi.hoisted(() => ({ current: 'en' }));
vi.mock('../src/client/i18n', async importOriginal => ({
  ...await importOriginal<typeof import('../src/client/i18n')>(), getLang: () => locale.current,
}));

it('cycles current matches, wraps, and excludes transport and sold stations', () => {
  const s = createLevelGame(LEVELS[3], DEFAULT_DATA);
  const [a, b] = Object.values(s.entities).filter(isStation);
  a.status = b.status = 'blocked';
  for (const e of Object.values(s.entities)) if (!isStation(e)) e.status = 'blocked';
  expect(nextStation(s, 'blocked')).toBe(a);
  expect(nextStation(s, 'blocked', a)).toBe(b);
  expect(nextStation(s, 'blocked', b)).toBe(a);
  delete s.entities[a.y * s.width + a.x];
  expect(nextStation(s, 'blocked', a)).toBe(b);
  b.status = 'starved';
  expect(nextStation(s, 'blocked')).toBeUndefined();
});

it('uses the same observation horizon as station time and distinguishes no readings from zero', () => {
  const s = createLevelGame(LEVELS[3], DEFAULT_DATA);
  const station = Object.values(s.entities).find(isStation)!;
  expect(heatValue(station, 'utilisation')).toBeNull();
  station.times = { blocked: 5, working: 12, broken: 1, off: 2 };
  expect(heatValue(station, 'utilisation')?.label).toBe('60%');
  expect(heatValue(station, 'congestion')?.label).toBe('25%');
  expect(heatValue(station, 'off')).toBeNull();
  station.times = { starved: 5 };
  expect(heatValue(station, 'congestion')?.label).toBe('0%');
});

it('renders both recorded views and a bilingual glossary without changing the factory', () => {
  const s = createLevelGame(LEVELS[3], DEFAULT_DATA);
  stepMany(s, DEFAULT_DATA, 300);
  const before = JSON.stringify(s);
  for (const lang of ['en','zh']) {
    locale.current = lang;
    expect(glossary(s)).toContain(lang === 'zh' ? '瓶頸' : 'Bottleneck');
    expect(heatControls('congestion')).toContain(lang === 'zh' ? '阻塞率' : 'Congestion');
    const html = heatmaps(s);
    expect(html.match(/<svg /g)).toHaveLength(2);
    expect(html).not.toMatch(/NaN|undefined|<button|<form/);
  }
  expect(JSON.stringify(s)).toBe(before);
});
