// Shared Playwright helpers for the tester's e2e scripts.
// Serve dist under a sub-path first, e.g.:
//   mkdir -p /tmp/srv/a/b && cp -r dist/* /tmp/srv/a/b/ && (cd /tmp/srv && python3 -m http.server 8765)
// Then: node tests/e2e/<script>.mjs   (exit code 1 = at least one check failed)
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';

export const URL = process.env.APP_URL || 'http://localhost:8765/a/b/';
export const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/tester';
export const DESKTOP = { width: 1400, height: 900 };
export const PHONE = { width: 390, height: 844 };

let failures = 0;
export const errors = [];
export function check(cond, msg) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
  return cond;
}
export function finish(browser) {
  check(errors.length === 0, `no console errors/warnings${errors.length ? ':\n   ' + errors.join('\n   ') : ''}`);
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
  return browser.close().then(() => process.exit(failures ? 1 : 0));
}

export async function launch() {
  return chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' });
}

export async function newPage(browser, tag, opts = {}) {
  const ctx = await browser.newContext({ viewport: DESKTOP, ...opts });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') errors.push(`${tag} [${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`${tag} [pageerror] ${e.message}`));
  return { ctx, page };
}

export async function open(page, { tab } = {}) {
  await page.goto(URL);
  await page.waitForFunction(
    () => {
      const n = document.querySelector('.screen-play .notice');
      return n && (n.hidden || !/загружается/.test(n.textContent));
    },
    null,
    { timeout: 30000 },
  );
  // Round 2: the app always opens on «Меню»; the scripts start on «Игра» as before (default tab).
  await page.click(`.tab[data-tab=${tab || 'play'}]`);
}

export const shot = async (page, name, full = false) => {
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: full });
};

export const P = '.screen-play';
export const plies = (page, scr = P) => page.$$eval(`${scr} .moves .m[data-ply]`, (x) => x.length);
export const sans = (page, scr = P) => page.$$eval(`${scr} .moves .m[data-ply]`, (x) => x.map((e) => e.textContent.trim()));
export const isOver = (page) => page.$eval(`${P} .gameover`, (e) => !e.hidden);
export const isThinking = (page) => page.$(`${P} .players .thinking`).then((x) => !!x);

export async function waitPlies(page, n, timeout = 20000, scr = P) {
  await page.waitForFunction(
    ([n, scr]) => document.querySelectorAll(`${scr} .moves .m[data-ply]`).length >= n || !document.querySelector('.screen-play .gameover')?.hidden,
    [n, scr],
    { timeout },
  );
}
export async function waitIdle(page, timeout = 20000) {
  await page.waitForFunction(() => !document.querySelector('.screen-play .players .thinking'), null, { timeout });
}

export async function clickSq(page, sq, scr = P) {
  await page.click(`${scr} .sq[data-sq="${sq}"]`);
}
export async function dragSq(page, from, to, scr = P) {
  const a = await (await page.$(`${scr} .sq[data-sq="${from}"]`)).boundingBox();
  const b = await (await page.$(`${scr} .sq[data-sq="${to}"]`)).boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 8, a.y + a.height / 2 + 4, { steps: 3 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  await page.mouse.up();
}

/** Piece placement as seen on screen: { e1: 'wK', ... } (geometry-based, works when flipped). */
export async function screenPieces(page, scr = P) {
  return page.evaluate((scr) => {
    const board = document.querySelector(`${scr} .board`);
    const b = board.getBoundingClientRect();
    const flip = board.dataset.orient === 'b';
    const out = {};
    for (const p of board.querySelectorAll('.piece')) {
      const r = p.getBoundingClientRect();
      const col = Math.floor((r.left + r.width / 2 - b.left) / (b.width / 8));
      const row = Math.floor((r.top + r.height / 2 - b.top) / (b.height / 8));
      const f = flip ? 7 - col : col;
      const rank = flip ? row + 1 : 8 - row;
      out['abcdefgh'[f] + rank] = p.dataset.code;
    }
    return out;
  }, scr);
}

/** Import a FEN in Разбор and press «Играть отсюда». */
export async function playFromFen(page, fen) {
  await page.click('.tab[data-tab=review]');
  const ta = page.locator('.screen-review textarea');
  if (!(await ta.isVisible())) await page.click('.screen-review .rv-head .btn-ghost');
  await ta.fill(fen);
  await page.click('.screen-review .import .btn-primary');
  await page.click('.screen-review button:has-text("Играть отсюда")');
  await page.waitForSelector('.screen-play:not([hidden])');
  await page.waitForTimeout(300);
}

/** Start a new game through the setup panel. */
export async function newGame(page, { color = 'Белые', level = '3' } = {}) {
  await page.click('.tab[data-tab=play]');
  await page.click(`${P} .actions .btn-primary`);
  await page.click(`.setup .seg button:has-text("${color}")`);
  await page.click(`.setup .seg button:text-is("${level}")`);
  await page.click('.setup .btn-primary:has-text("Начать")');
  await page.waitForTimeout(200);
}

/** Make any legal move for the side to move (click-based). Returns 'e2e4' or null. */
export async function anyMove(page, color, scr = P) {
  const ps = Object.entries(await screenPieces(page, scr)).filter(([, c]) => c[0] === color);
  for (const [sq] of ps) {
    await clickSq(page, sq, scr);
    const t = await page.$$eval(`${scr} .sq.dot, ${scr} .sq.cap`, (x) => x.map((e) => e.dataset.sq));
    if (t.length) {
      await clickSq(page, t[0], scr);
      return sq + t[0];
    }
  }
  return null;
}

export const ls = (page, key) => page.evaluate((k) => localStorage.getItem(k), key);

/** Reload and go to «Игра» (round 2: the app opens on «Меню»; the unfinished game is restored there). */
export async function reloadPlay(page) {
  await page.reload();
  await page.click('.tab[data-tab=play]');
}
