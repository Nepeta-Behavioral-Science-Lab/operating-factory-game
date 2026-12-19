// Full playthrough in a real browser: a fresh free game on the Starter workshop map, played with
// the game's own controls (Build list, board clicks and belt drags, R to turn, the inspector, the
// research window, the sell tool and area purchases) until every machine type has been built,
// every product sold and every research item done. The plan is e2e/plan.ts, which
// tests/playthrough.test.ts also checks on the engine alone.
//
// Game time runs on Playwright's fake clock at 4x speed, so waiting for production costs no real
// time. The game is read back from its own autosave after each step, and each step is checked
// against it. Console errors and page errors fail the run. The Chinese run also lists any English
// words left on screen.

import { expect, test, type Page } from '@playwright/test';
import { writeFileSync, mkdirSync } from 'node:fs';
import {
  DEFAULT_DATA, STARTER_MAP, dimsOf, getEntity, hasOutputSides, portMask,
  type Dir, type GameState,
} from '../src/engine';
import { PLAN, type Cell, type Step } from './plan';
import { abs, reserve, describeStep, dirTo, layouts, stepCost, stepRp, statusLine, untilMet } from './engine-runner';

const data = DEFAULT_DATA;
const SAVE_KEY = 'factory-ops-save-v2';
const SPEED = 4;
/** Fake milliseconds for one game tick at 4x. */
const MS_PER_TICK = 1000 / (data.tickRate * SPEED);
/** Ticks per clock jump: below the 200 a frame may process, so the catch-up notice never shows. */
const CHUNK_TICKS = 150;

interface Run {
  page: Page;
  floor: number;
  /** Facing of the machine in hand, as the game keeps it between picks. */
  toolDir: Dir;
  log: string[];
  errors: string[];
  english: Map<string, string>;
  lang: 'en' | 'zh';
}

async function readState(page: Page): Promise<GameState> {
  const raw = await page.evaluate((key) => {
    window.dispatchEvent(new Event('beforeunload'));
    return localStorage.getItem(key);
  }, SAVE_KEY);
  if (!raw) throw new Error('No autosave found.');
  return JSON.parse(raw) as GameState;
}

/** Let the game run for some ticks of game time. */
async function play(r: Run, ticks: number) {
  for (let left = ticks; left > 0; left -= CHUNK_TICKS) {
    await r.page.clock.fastForward(Math.min(left, CHUNK_TICKS) * MS_PER_TICK);
    await r.page.clock.runFor(34);
  }
}

/** Run the game until a condition holds, checking every 10 game seconds. */
async function playUntil(r: Run, ok: (s: GameState) => boolean, maxMin: number, what: string): Promise<GameState> {
  let s = await readState(r.page);
  const limit = s.tick + maxMin * 60 * data.tickRate;
  while (!ok(s)) {
    if (s.tick >= limit) {
      await shot(r, 'timeout');
      throw new Error(`Timed out after ${maxMin} game min waiting for ${what} (${statusLine(s)}).\n${layouts(s)}`);
    }
    await play(r, 10 * data.tickRate);
    s = await readState(r.page);
  }
  return s;
}

async function shot(r: Run, name: string) {
  await r.page.screenshot({ path: `test-results/playthrough-${r.lang}/${name}.png` });
}

const minutes = (s: GameState) => (s.tick / (60 * data.tickRate)).toFixed(1);

// ---------- board geometry ----------

/** Screen point at the centre of a floor-local cell, with the whole floor fitted to the board. */
async function cellPoint(r: Run, s: GameState, floor: number, [x, y]: Cell) {
  const f = s.floors.find((q) => q.id === floor)!;
  // Re-measure the board and zoom to fit, so the mapping below is the game's own.
  await r.page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await r.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await r.page.keyboard.press('0');
  const box = await r.page.evaluate(() => {
    const c = document.querySelector<HTMLCanvasElement>('#board')!;
    const b = c.getBoundingClientRect();
    return { left: b.left, top: b.top, w: c.clientWidth, h: c.clientHeight };
  });
  const cell = Math.max(6, Math.floor(Math.min(box.w / f.width, box.h / f.height)));
  const ox = Math.round(box.w / 2 - (f.width / 2) * cell);
  const oy = Math.round(box.h / 2 - (f.height / 2) * cell);
  return { x: box.left + ox + (x + 0.5) * cell, y: box.top + oy + (y + 0.5) * cell };
}

// ---------- controls ----------

async function showFloor(r: Run, floor: number) {
  if (r.floor === floor) return;
  await r.page.locator(`#palette [data-floor="${floor}"]`).click();
  r.floor = floor;
}

/** Put down whatever is in hand: a build tool or the sell tool. */
async function emptyHand(r: Run) {
  const cancel = r.page.locator('#place-bar [data-place="cancel"]');
  if (await cancel.isVisible()) await cancel.click();
  if (await r.page.locator('#btn-sell.active').count()) await r.page.locator('#btn-sell').click();
}

async function pickTool(r: Run, m: string) {
  const def = data.machines[m];
  const tab = r.page.locator(`#palette [data-tab="${def.category}"]`);
  if (await tab.count()) await tab.click();
  const tile = r.page.locator(`#palette [data-tool="${m}"]`);
  if (!(await tile.evaluate((el) => el.classList.contains('active')))) await tile.click();
  await expect(tile).toHaveClass(/active/);
  const square = hasOutputSides(data, m) && dimsOf(data, m, 0).w === dimsOf(data, m, 0).h;
  if (square) r.toolDir = 0;
}

function turns(m: string): boolean {
  const d = data.machines[m];
  if (d.kind === 'seller' || d.kind === 'lab') return false;
  return !(hasOutputSides(data, m) && dimsOf(data, m, 0).w === dimsOf(data, m, 0).h);
}

/** Select a placed machine (or a locked area) by clicking its cell with nothing in hand. */
async function select(r: Run, floor: number, at: Cell) {
  await emptyHand(r);
  await showFloor(r, floor);
  const s = await readState(r.page);
  const p = await cellPoint(r, s, floor, at);
  await r.page.mouse.click(p.x, p.y);
}

async function openSettings(r: Run) {
  const details = r.page.locator('#inspect-settings');
  if (!(await details.evaluate((el) => (el as HTMLDetailsElement).open))) await details.locator('summary').click();
}

async function openOutputEditor(r: Run) {
  const editor = r.page.locator('#output-editor');
  if (await editor.isHidden()) await r.page.locator('#inspector [data-act="edit-output"]').click();
  await expect(editor).toBeVisible();
}

async function toastText(page: Page): Promise<string> {
  return (await page.locator('#toast').textContent()) ?? '';
}

async function fail(r: Run, st: Step, why: string): Promise<never> {
  const s = await readState(r.page);
  await shot(r, 'failed-step');
  throw new Error(`${describeStep(st)}: ${why} at ${minutes(s)} min. Last message: "${await toastText(r.page)}" (${statusLine(s)}).\n${layouts(s)}`);
}

async function doStep(r: Run, st: Step) {
  const page = r.page;
  let s = await readState(page);
  switch (st.do) {
    case 'wait':
      return;
    case 'place': {
      await showFloor(r, st.floor);
      await pickTool(r, st.m);
      const dir = st.dir ?? 0;
      if (turns(st.m)) {
        for (; r.toolDir !== dir; r.toolDir = ((r.toolDir + 1) % 4) as Dir) await page.keyboard.press('r');
      }
      const { w, h } = dimsOf(data, st.m, turns(st.m) ? dir : r.toolDir);
      const p = await cellPoint(r, s, st.floor, [st.at[0] + Math.floor((w - 1) / 2), st.at[1] + Math.floor((h - 1) / 2)]);
      await page.mouse.click(p.x, p.y);
      s = await readState(page);
      const q = abs(s, st.floor, st.at);
      const e = getEntity(s, q.x, q.y);
      if (!e || e.type !== st.m || e.x !== q.x || e.y !== q.y) await fail(r, st, `found ${e ? `${e.type} at ${e.x},${e.y}` : 'nothing'}`);
      if (turns(st.m) && e!.dir !== dir) await fail(r, st, `faces ${e!.dir}`);
      return;
    }
    case 'belt': {
      await showFloor(r, st.floor);
      await pickTool(r, 'conveyor');
      const pts = [];
      for (const c of st.path) pts.push(await cellPoint(r, s, st.floor, c));
      await page.mouse.move(pts[0].x, pts[0].y);
      await page.mouse.down();
      for (const p of pts.slice(1)) await page.mouse.move(p.x, p.y);
      await page.mouse.up();
      r.toolDir = dirTo(st.path[st.path.length - 2], st.path[st.path.length - 1]);
      s = await readState(page);
      for (let i = 0; i < st.path.length; i++) {
        const c = st.path[i];
        const want = i < st.path.length - 1 ? dirTo(c, st.path[i + 1]) : dirTo(st.path[i - 1], c);
        const q = abs(s, st.floor, c);
        const e = getEntity(s, q.x, q.y);
        if (!e || e.type !== 'conveyor' || e.dir !== want) await fail(r, st, `cell ${c} has ${e ? `${e.type} facing ${e.dir}` : 'nothing'}`);
      }
      return;
    }
    case 'ports': {
      await select(r, st.floor, st.at);
      await openOutputEditor(r);
      const q = abs(s, st.floor, st.at);
      // Turn the wanted ports on first, then the others off, so that one side always stays open.
      for (const on of [true, false]) {
        s = await readState(page);
        const mask = portMask(data, getEntity(s, q.x, q.y)!);
        for (let bit = 1; bit < 1 << 16; bit <<= 1) {
          const want = (st.ports & bit) !== 0;
          if (want === on && ((mask & bit) !== 0) !== want) await page.locator(`#output-editor [data-port="${bit}"]`).click();
        }
      }
      s = await readState(page);
      const e = getEntity(s, q.x, q.y)!;
      if (portMask(data, e) !== st.ports) await fail(r, st, `ports are ${portMask(data, e)}`);
      return;
    }
    case 'recipe':
    case 'purchase':
    case 'route': {
      await select(r, st.floor, st.at);
      await openSettings(r);
      if (st.do === 'recipe') await page.locator('#recipe-select').selectOption(st.recipe);
      if (st.do === 'purchase') await page.locator('#purchase-select').selectOption(st.item);
      if (st.do === 'route') await page.locator('#route-select').selectOption(st.mode);
      s = await readState(page);
      const q = abs(s, st.floor, st.at);
      const e = getEntity(s, q.x, q.y)!;
      const ok = st.do === 'recipe' ? e.recipe === st.recipe : st.do === 'purchase' ? e.recipe === st.item : e.mode === st.mode;
      if (!ok) await fail(r, st, 'setting not applied');
      return;
    }
    case 'rate': {
      await select(r, st.floor, st.at);
      await openSettings(r);
      await page.locator('#rate-range').evaluate((el, v) => {
        const input = el as HTMLInputElement;
        input.value = String(v ?? input.max);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }, st.perMin);
      s = await readState(page);
      const q = abs(s, st.floor, st.at);
      if ((getEntity(s, q.x, q.y)!.rateLimit ?? null) !== st.perMin) await fail(r, st, 'release limit not applied');
      return;
    }
    case 'upgrade': {
      await select(r, st.floor, st.at);
      const q = abs(s, st.floor, st.at);
      const level = getEntity(s, q.x, q.y)!.level;
      for (let i = 0; i < st.times; i++) await page.locator('#inspect-actions [data-act="upgrade"]').click();
      s = await readState(page);
      if (getEntity(s, q.x, q.y)!.level !== level + st.times) await fail(r, st, 'not upgraded');
      return;
    }
    case 'sell': {
      // The sell tool: press on the machine, then confirm in the bar beside it.
      await emptyHand(r);
      await showFloor(r, st.floor);
      await page.locator('#btn-sell').click();
      const p = await cellPoint(r, s, st.floor, st.at);
      await page.mouse.click(p.x, p.y);
      await page.locator('#sell-bar [data-sell="confirm"]').click();
      await page.locator('#btn-sell').click();
      s = await readState(page);
      const q = abs(s, st.floor, st.at);
      if (getEntity(s, q.x, q.y)) await fail(r, st, 'still there');
      return;
    }
    case 'turn': {
      await select(r, st.floor, st.at);
      await openOutputEditor(r);
      await page.locator(`#output-editor [data-dir="${st.dir}"]`).click();
      s = await readState(page);
      const q = abs(s, st.floor, st.at);
      if (getEntity(s, q.x, q.y)!.dir !== st.dir) await fail(r, st, 'not turned');
      return;
    }
    case 'research': {
      await emptyHand(r);
      await page.locator('#btn-research').click();
      await expect(page.locator('#research-dialog')).toBeVisible();
      if (r.lang === 'zh') await scanEnglish(r, `research window (${st.node})`);
      await page.locator(`#research-dialog button[data-research="${st.node}"]`).click();
      await page.keyboard.press('Escape');
      await expect(page.locator('#research-dialog')).toBeHidden();
      s = await readState(page);
      if (!s.researched.includes(st.node)) await fail(r, st, 'not researched');
      return;
    }
    case 'zone': {
      const z = s.zones.find((q) => q.id === st.id)!;
      const i = z.cells[0];
      const gx = i % s.width, gy = Math.floor(i / s.width);
      const f = s.floors.find((q) => gy >= q.y0 && gy < q.y0 + q.height)!;
      await select(r, f.id, [gx, gy - f.y0]);
      await page.locator('#inspector [data-act="buy-zone"]').click();
      s = await readState(page);
      if (!s.zones.find((q) => q.id === st.id)!.bought) await fail(r, st, 'area not bought');
      return;
    }
  }
}

// ---------- untranslated text ----------

/** Words of three or more Latin letters that may appear in the Chinese interface. */
const LATIN_OK = new Set(['RP', 'Esc', 'PgUp', 'PgDn', 'Enter', 'Delete', 'Backspace', 'Ctrl', 'Shift', 'Space', 'Tab',
  'English', 'Nepeta', 'Behavioral', 'Science', 'Lab', 'MIT', 'CC', 'BY', 'NC', 'SA', 'GitHub', 'Six', 'Sigma', 'QR',
  // Operations management terms kept in English in the Chinese text.
  'TOC', 'OEE', 'WIP', 'KPI', 'FIFO', 'JIT']);

async function scanEnglish(r: Run, where: string) {
  const text = await r.page.evaluate(() => {
    const out: string[] = [];
    const walk = (el: Element) => {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || (el as HTMLElement).hidden) return;
      if (el.tagName === 'KBD' || el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return;
      for (const n of Array.from(el.childNodes)) {
        if (n.nodeType === Node.TEXT_NODE) out.push(n.textContent ?? '');
        else if (n.nodeType === Node.ELEMENT_NODE) walk(n as Element);
      }
      const title = el.getAttribute('title');
      // The icon pack's attribution is a proper name in both languages.
      const credit = title === 'Gemini · Nano Banana 3' && el.matches('select[data-icon-pack] > option');
      if (title && !credit) out.push(title);
    };
    walk(document.body);
    return out;
  });
  for (const chunk of text) {
    for (const m of chunk.matchAll(/[A-Za-z][A-Za-z'-]{2,}/g)) {
      if (LATIN_OK.has(m[0])) continue;
      if (!r.english.has(m[0])) r.english.set(m[0], `${where}: ${chunk.trim().slice(0, 120)}`);
    }
  }
}

// ---------- the run ----------

async function playPlan(r: Run) {
  const { page, lang } = r;
  const checkpoints = new Set(['First customers ($300)', 'first chair sold', 'first desk fan sold', 'first e-scooter sold', 'first e-car sold']);
  for (const [n, st] of PLAN.entries()) {
    const cost = stepCost(await readState(page), data, st);
    const rp = stepRp(data, st);
    if (cost > 0) await playUntil(r, (s) => s.cash >= cost + reserve(s), 30, `$${cost} for ${describeStep(st)}`);
    if (rp > 0) await playUntil(r, (s) => s.rp >= rp, 60, `${rp} RP for ${describeStep(st)}`);
    if (st.do === 'wait') {
      const s = await playUntil(r, (q) => untilMet(q, st.until), st.maxMin, describeStep(st));
      r.log.push(`${minutes(s)} min  ${describeStep(st)}: reached (${statusLine(s)})`);
      if (st.note && checkpoints.has(st.note)) await shot(r, `${String(n).padStart(3, '0')}-${st.note.replace(/[^a-z0-9]+/gi, '-')}`);
      continue;
    }
    await doStep(r, st);
    if (lang === 'zh' && (st.do === 'recipe' || st.do === 'purchase' || st.do === 'ports')) await scanEnglish(r, `inspector after ${describeStep(st)}`);
    const now = await readState(page);
    r.log.push(`${minutes(now)} min  ${describeStep(st)}  (cash $${Math.round(now.cash)})`);
  }
}

async function playthrough(page: Page, lang: 'en' | 'zh') {
  mkdirSync(`test-results/playthrough-${lang}`, { recursive: true });
  const r: Run = { page, floor: 1, toolDir: 0, log: [], errors: [], english: new Map(), lang };
  page.on('console', (m) => { if (m.type() === 'error') r.errors.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => r.errors.push(`page error: ${e.message}`));

  await page.clock.install();
  await page.goto('/');
  await page.clock.runFor(100);
  if (lang === 'zh') {
    await page.locator('#overlay [data-menu="lang"]').click();
    await expect(page.locator('html')).toHaveAttribute('lang', /zh/);
    await scanEnglish(r, 'main menu');
  }
  await page.locator('#overlay [data-menu="new"]').click();
  if (lang === 'zh') await scanEnglish(r, 'map chooser');
  await page.locator(`#overlay [data-map="${STARTER_MAP.id}"]`).click();
  await expect(page.locator('#overlay')).toBeHidden();
  await page.locator(`[data-speed="${SPEED}"]`).click();

  const writeLog = (s: GameState) => writeFileSync(`test-results/playthrough-${lang}/log.txt`, `${r.log.join('\n')}\n\n${layouts(s)}\n`);
  try {
    await playPlan(r);
  } finally {
    writeLog(await readState(page));
  }
  await emptyHand(r);
  for (const f of [1, 2, 3]) {
    await showFloor(r, f);
    await page.keyboard.press('0');
    await page.clock.runFor(100);
    await shot(r, `final-floor-${f}`);
  }
  const s = await readState(page);
  writeLog(s);
  if (lang === 'zh') {
    writeFileSync(`test-results/playthrough-zh/english-words.json`, JSON.stringify(Object.fromEntries(r.english), null, 2));
  }

  const built = new Set(Object.values(s.entities).map((e) => e.type));
  expect(Object.keys(data.machines).filter((m) => !built.has(m)), 'machine types never built').toEqual([]);
  const products = Object.values(data.items).filter((i) => i.kind === 'product').map((i) => i.id);
  expect(products.filter((p) => !(s.stats.sold[p] > 0)), 'products never sold').toEqual([]);
  expect(Object.keys(data.research).filter((id) => !s.researched.includes(id)), 'research not done').toEqual([]);
  expect(Object.keys(data.milestones).filter((m) => !s.milestones.includes(m)), 'milestones not reached').toEqual([]);
  expect(r.errors, 'console and page errors').toEqual([]);
  return r;
}

test('full playthrough in English', async ({ page }) => {
  await playthrough(page, 'en');
});

test('full playthrough in Chinese', async ({ page }) => {
  const r = await playthrough(page, 'zh');
  expect([...r.english.entries()].map(([w, where]) => `${w} (${where})`), 'English words left in the Chinese interface').toEqual([]);
});
