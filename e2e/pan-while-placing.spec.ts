// With a machine in hand the floor can still be panned: a left-button drag (or a one-finger slide)
// moves the view and places nothing, and a click without sliding places the machine. While a belt
// is laid, holding the pointer near the edge of the board scrolls the view on.

import { expect, test, type Page } from '@playwright/test';
import { STARTER_MAP, createGame, deserialize, serialize } from '../src/engine';

const SHOTS = process.env.SHOT_DIR;

async function open(page: Page, lang: 'en' | 'zh') {
  const s = createGame(STARTER_MAP, 1, {});
  s.cash = 100000;
  // Open every area, so that the board is free to build on wherever the test points.
  for (const z of s.zones) {
    z.bought = true;
    for (const i of z.cells) s.locked[i] = false;
  }
  await page.addInitScript(([raw, l]) => {
    if (!sessionStorage.getItem('seeded')) {
      localStorage.setItem('factory-ops-save-v2', raw);
      localStorage.setItem('factory-ops-lang', l);
      sessionStorage.setItem('seeded', '1');
    }
  }, [serialize(s), lang]);
  await page.clock.install();
  await page.goto('/');
  await page.locator('#overlay [data-menu="continue"]').click();
  await page.clock.runFor(500);
  // Zoom in so that there is room to pan.
  for (let i = 0; i < 2; i++) await page.keyboard.press('+');
  await page.clock.runFor(200);
  return (await page.locator('#board').boundingBox())!;
}

/** The machines in the game as last saved (the game saves every 10 s). */
async function saved(page: Page) {
  await page.clock.runFor(10500);
  const s = deserialize((await page.evaluate(() => localStorage.getItem('factory-ops-save-v2')))!);
  return Object.values(s.entities).sort((a, b) => a.id - b.id);
}

for (const lang of ['en', 'zh'] as const) {
  test(`left-button drag pans while a machine is in hand (${lang})`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const box = await open(page, lang);
    await page.locator('button[data-tool="splitter"]').click();
    const px = box.x + box.width / 2, py = box.y + box.height / 2;
    await page.mouse.click(px, py);
    const first = await saved(page);
    expect(first.length).toBe(1);
    // Drag 300 px to the left: the view slides and nothing is built.
    await page.mouse.move(px, py);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(px - 30 * i, py);
    await page.mouse.up();
    expect((await saved(page)).length).toBe(1);
    // A click on the same screen spot now builds further to the right on the floor.
    await page.mouse.click(px, py);
    const after = await saved(page);
    expect(after.length).toBe(2);
    expect(after[1].x).toBeGreaterThan(first[0].x + 2);
    expect(after[1].y).toBe(first[0].y);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/pan-while-placing-${lang}.png` });
    expect(errors).toEqual([]);
  });
}

test('one-finger slide pans while a machine is in hand on a phone', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  await open(page, 'en');
  await page.locator('button[data-tool="splitter"]').tap();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.clock.runFor(200);
  const box = (await page.locator('#board').boundingBox())!;
  const cdp = await ctx.newCDPSession(page);
  const px = box.x + box.width * 0.2, py = box.y + box.height * 0.25;
  const touch = (type: string, x: number) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: py, id: 1 }],
  });
  await touch('touchStart', px);
  for (let i = 1; i <= 8; i++) await touch('touchMove', px + 12 * i);
  await touch('touchEnd', px);
  expect((await saved(page)).length).toBe(0);
  // Tap once to aim, again to place.
  await page.touchscreen.tap(px, py);
  await page.touchscreen.tap(px, py);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/phone-pan-while-placing.png` });
  expect((await saved(page)).length).toBe(1);
  await ctx.close();
});

test('a fast belt drag fills skipped cells, turns and stops at a pillar', async ({ page }) => {
  const box = await open(page, 'en');
  await page.keyboard.press('0');
  await page.locator('button[data-tool="conveyor"]').click();
  const { width, height } = STARTER_MAP;
  const cell = Math.floor(Math.min(box.width / width, box.height / height));
  const move = (x: number, y: number) => page.mouse.move(
    box.x + box.width / 2 + (x + 0.5 - width / 2) * cell,
    box.y + box.height / 2 + (y + 0.5 - height / 2) * cell);
  await move(2, 4);
  await page.mouse.down();
  await move(6, 4);
  await move(6, 7);
  await move(12, 7); // pillar at (9,7)
  await page.mouse.up();
  expect((await saved(page)).map(e => [e.x, e.y, e.dir])).toEqual([
    [2, 4, 0], [3, 4, 0], [4, 4, 0], [5, 4, 0], [6, 4, 1],
    [6, 5, 1], [6, 6, 1], [6, 7, 0], [7, 7, 0], [8, 7, 0],
  ]);
});

test('laying a belt to the edge of the board scrolls the view on', async ({ page }) => {
  const box = await open(page, 'en');
  await page.keyboard.press('+');
  await page.locator('button[data-tool="conveyor"]').click();
  const x0 = box.x + box.width * 0.3, edge = box.x + box.width - 6;
  const lay = async (y: number, holdMs: number) => {
    await page.mouse.move(x0, y);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(x0 + ((edge - x0) * i) / 10, y);
    if (holdMs) await page.clock.runFor(holdMs);
    await page.mouse.up();
  };
  // Released at once, the belt ends at the edge of the screen.
  await lay(box.y + box.height * 0.4, 0);
  const plain = (await saved(page)).length;
  // Held at the edge, the view scrolls and the belt grows beyond the screen.
  await lay(box.y + box.height * 0.6, 600);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/belt-edge-scroll.png` });
  const held = (await saved(page)).slice(plain);
  expect(held.length).toBeGreaterThan(plain + 3);
  for (const [i, e] of held.entries()) {
    expect([e.x, e.y, e.dir]).toEqual([held[0].x + i, held[0].y, 0]);
  }
});
