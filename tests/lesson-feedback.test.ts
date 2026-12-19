import { expect, it, vi } from 'vitest';
import { DEFAULT_DATA as data, LEVELS, createLevelGame, newProgress, stepMany, updateLevel } from '../src/engine';
import { lessonFeedback } from '../src/client/lesson-feedback';

const locale = vi.hoisted(() => ({ current: 'en' }));
vi.mock('../src/client/i18n', () => ({ getLang: () => locale.current }));

it.each(LEVELS)('gives an early ending a bilingual experiment in $id', (level) => {
  const s = createLevelGame(level, data);
  for (const lang of ['en', 'zh']) {
    locale.current = lang;
    const html = lessonFeedback(s, level, newProgress());
    expect(html).toContain(lang === 'en' ? 'Next experiment' : '下次實驗');
    expect(html).not.toMatch(/NaN|undefined|Infinity/);
    if (level.goal.type === 'leanFlow') expect(html).toContain(lang === 'en' ? 'No sheet' : '尚未售出');
  }
});

it('distinguishes sheet lead time and sales from fast scrap sales', () => {
  locale.current = 'en';
  const level = LEVELS[3];
  const s = createLevelGame(level, data);
  s.tick = 500;
  s.stats.goalLead!.ticks = [125, 129];
  s.stats.recentLead = [1, 1];
  s.stats.recentSales = [{ tick: 450, item: 'steel_scrap' }, { tick: 440, item: 'steel_sheet' }];
  const html = lessonFeedback(s, level, newProgress());
  expect(html).toContain('2.0/min');
  expect(html).toContain('12.70 s');
  expect(html).toContain('20 and 30');
});

it('reports an actual failed rate challenge and its unmet target', () => {
  locale.current = 'en';
  const level = LEVELS[1];
  const s = createLevelGame(level, data);
  stepMany(s, data, level.timeLimitSec * data.tickRate);
  const p = updateLevel(s, data, level, newProgress());
  expect(p.failed).toBe(true);
  expect(lessonFeedback(s, level, p)).toContain('20.0/min against a target of 28/min');
});

it('separates returns, catches and costs and avoids claiming a failed shipment was inspected', () => {
  locale.current = 'en';
  const level = LEVELS[6];
  const s = createLevelGame(level, data);
  s.stats.sold.steel_sheet = 17;
  s.stats.defectsShipped = 1;
  s.stats.returnsCost = 10.5;
  const p = updateLevel(s, data, level, newProgress());
  expect(p.failed).toBe(true);
  const html = lessonFeedback(s, level, p);
  expect(html).toContain('17 of 100');
  expect(html).toContain('removed 0');
  expect(html).toContain('returned 1 (limit 0), costing $10.50');
  expect(html).toContain('bypass inspection');
});

it('suggests a follow-up experiment for a win and escapes values', () => {
  locale.current = 'en';
  const level = LEVELS[0];
  const s = createLevelGame(level, data);
  s.stats.sold.steel_sheet = 20;
  const p = updateLevel(s, data, level, newProgress());
  expect(p.done).toBe(true);
  expect(lessonFeedback(s, level, p)).toContain('shorter route');
  s.stats.sold.steel_sheet = '<b>20</b>' as unknown as number;
  expect(lessonFeedback(s, level, p)).not.toContain('<b>');
});
