// Tester, round 7 (desktop app): forced theme background, in-window vs. toast window, real mouse clicks on the toast
// window (X11 / XTest), «Позже», stacking, IPC checks, single instance, background off → quit on close.
//
//   npm run build:e2e && xvfb-run -a node tests/e2e/tester-r7-electron.mjs
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { _electron, chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { serveStatic } from './static-server.mjs';
import { startBrokers } from './mqtt-broker.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../..');
const DIST = join(ROOT, 'dist-web-relay');
const PORT = 8796;
const URL = `http://127.0.0.1:${PORT}/a/b/`;
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/tester-round7';
mkdirSync(OUT, { recursive: true });
const T = 25000;
const ELECTRON = join(ROOT, 'desktop/node_modules/electron/dist/electron');
let failures = 0;
const errors = [];
const bugs = [];
function check(cond, msg) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
  return cond;
}
const bug = (id, cond, msg) => {
  if (!cond) bugs.push(id);
  return check(cond, `${id}: ${msg}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const xclick = (x, y, moveOnly = false) => execFileSync('python3', ['-I', join(HERE, 'xclick.py'), String(Math.round(x)), String(Math.round(y)), ...(moveOnly ? ['move'] : [])]);
const xshot = (name) => {
  try {
    execFileSync('import', ['-window', 'root', `${OUT}/${name}.png`]);
  } catch {
    /* no ImageMagick */
  }
};

const http = await serveStatic(DIST, { port: PORT });
const mq = await startBrokers([9883, 9884]);
const userData = mkdtempSync(join(tmpdir(), 'khod-r7-'));
writeFileSync(join(userData, 'prefs.json'), JSON.stringify({ trayHintShown: true }));
const env = {
  ...process.env,
  ELECTRON_DISABLE_SECURITY_WARNINGS: '',
  KHOD_WEB_DIR: DIST,
  KHOD_RELAY_ORIGINS: 'ws://127.0.0.1:9883 ws://127.0.0.1:9884',
  KHOD_SIGNAL_ORIGINS: 'ws://127.0.0.1:9000 http://127.0.0.1:9000',
  KHOD_USER_DATA: userData,
};
const app = await _electron.launch({ executablePath: ELECTRON, args: ['--no-sandbox', join(ROOT, 'desktop')], env });
const win = await app.firstWindow();
const noise = (t) => /WebSocket connection to 'ws:\/\/127\.0\.0\.1:9000|ERR_CONNECTION_REFUSED|Failed to load resource/.test(t);
win.on('console', (m) => {
  if ((m.type() === 'error' || m.type() === 'warning') && !noise(m.text())) errors.push(`electron [${m.type()}] ${m.text()}`);
});
win.on('pageerror', (e) => errors.push(`electron [pageerror] ${e.message}`));
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' });

const mainState = () =>
  app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.getTitle() === 'Ход');
    return w ? { visible: w.isVisible(), focused: w.isFocused(), minimized: w.isMinimized(), bg: w.getBackgroundColor(), bounds: w.getBounds() } : null;
  });
const toastState = () =>
  app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().endsWith('/toast.html'));
    return w ? { visible: w.isVisible(), focused: w.isFocused(), bounds: w.getBounds() } : null;
  });
const mainDo = (what) =>
  app.evaluate(({ BrowserWindow }, what) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.getTitle() === 'Ход');
    if (what === 'minimize') w.minimize();
    if (what === 'close') w.close();
    if (what === 'show') {
      w.show();
      w.restore();
      w.focus();
    }
  }, what);
async function waitToast(visible = true, n = 100) {
  let ts = null;
  for (let i = 0; i < n; i++) {
    ts = await toastState();
    if (!!ts?.visible === visible) return ts;
    await sleep(200);
  }
  return ts;
}
const toastPage = () => app.windows().find((w) => w.url().endsWith('/toast.html'));
async function friendPage(name) {
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 860 } });
  await ctx.addInitScript((n) => localStorage.setItem('khod:settings.v1', JSON.stringify({ onlineName: n })), name);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${name} [pageerror] ${e.message}`));
  return { ctx, page };
}
async function invite(page) {
  await page.click('.fr-row .btn-invite:not([disabled])', { timeout: T });
  await page.click('.composer [role=tab]:has-text("Партия")');
  await page.click('.composer .seg button:has-text("Белые")');
  await page.click('.composer .seg button:has-text("Без часов")');
  await page.click('.composer .fr-send-invite');
  await page.waitForSelector('.fr-strip[data-state=waiting]', { timeout: T });
}

try {
  await win.waitForSelector('.screen-menu:not([hidden])', { timeout: 20000 });
  // the page forces the dark theme → main keeps it for the next window (no white flash on a light OS)
  await win.evaluate(() => window.khodDesktop.setTheme('dark'));
  await sleep(300);
  const st0 = await mainState();
  const saved = JSON.parse(readFileSync(join(userData, 'prefs.json'), 'utf8'));
  check(st0?.bg?.toUpperCase() === '#141617' && saved.theme === 'dark', `forced dark theme on a light OS → window background #141617, saved for the next start (${st0?.bg}, ${saved.theme})`);
  await win.evaluate(() => window.khodDesktop.setTheme('auto'));
  await win.waitForSelector('#khod-splash', { state: 'detached', timeout: 4000 });
  // real-mouse control: a click on the ordinary main window reaches the page
  await win.evaluate(() => {
    window.__xclicks = 0;
    addEventListener('click', () => window.__xclicks++, true);
  });
  const mb = (await mainState()).bounds;
  xclick(mb.x + mb.width / 2, mb.y + mb.height - 40);
  await sleep(300);
  const ctrl = await win.evaluate(() => window.__xclicks);
  check(ctrl >= 1, `control: a real X11 click on the main window reaches its page (${ctrl})`);

  // befriend two browser pages
  await win.click('.tb-friends');
  await win.waitForSelector('.screen-friends:not([hidden]) .fcode', { timeout: T });
  const code = await win.getAttribute('.fcode', 'data-code');
  const A = await friendPage('Аня');
  const V = await friendPage('Вера');
  for (const P of [A, V]) {
    await P.page.goto(`${URL}#friend=${code}`);
    await P.page.waitForSelector('.fr-linkcard .fr-link-send', { timeout: T });
    await P.page.click('.fr-link-send');
    await win.waitForSelector('.fr-req .fr-req-accept', { timeout: T });
    await win.click('.fr-req .fr-req-accept');
    await P.page.waitForSelector('.fr-row[data-presence=online]', { timeout: T });
  }
  check(true, 'desktop app befriended two browser pages');

  // ---------------------------------------------------------------- focused window → in-page toast, no toast window
  await mainDo('show');
  await sleep(300);
  await invite(A.page);
  await win.waitForSelector('.invites .invite', { timeout: T }).catch(() => {});
  const inPage = await win.$$eval('.invites .invite', (x) => x.length);
  const tw0 = await toastState();
  check(inPage === 1 && !tw0?.visible, `main window in front → the toast is inside the page, no toast window (in page ${inPage}, window ${!!tw0?.visible})`);
  await win.click('.invites .invite .iv-later');
  await A.page.click('.fr-strip .fr-cancel');
  await sleep(600);

  // ---------------------------------------------------------------- in the tray → toast window, no focus stolen
  // (Xvfb has no window manager: minimize() is a no-op there, so the window is closed to the tray instead)
  await mainDo('close');
  await sleep(400);
  await invite(A.page);
  let ts = await waitToast(true);
  check(ts?.visible, 'app in the tray → the toast window appears');
  const ms1 = await mainState();
  check(!ms1.visible && !ts?.focused, `the toast window does not bring the app back or take focus (${JSON.stringify({ mainVisible: ms1.visible, toastFocused: ts?.focused })})`);
  // a second friend invites → stacked in the same window
  await invite(V.page);
  const tw = toastPage();
  await tw.waitForFunction(() => document.querySelectorAll('.invite').length === 2, null, { timeout: T }).catch(() => {});
  await sleep(500);
  ts = await toastState();
  const nCards = await tw.$$eval('.invite', (x) => x.length);
  const cardsFit = await tw.evaluate(() => [...document.querySelectorAll('.invite')].every((c) => c.getBoundingClientRect().top >= 0 && c.getBoundingClientRect().bottom <= innerHeight));
  check(nCards === 2 && cardsFit, `two invitations stack in one toast window, both inside it (cards ${nCards}, height ${ts?.bounds.height})`);
  xshot('e-toast-window-two');
  await tw.screenshot({ path: `${OUT}/e-toast-window-two-page.png` }).catch(() => {});

  // ---------------------------------------------------------------- IPC: unknown ids / actions from the toast window are ignored
  await tw.evaluate(() => {
    window.khodToast.act('not-a-card-id', 'accept');
    window.khodToast.act(document.querySelector('.invite').dataset.id, 'decline');
    window.khodToast.act(document.querySelector('.invite').dataset.id, 'join-room');
  });
  await sleep(500);
  const ms2 = await mainState();
  check(!ms2.visible && (await A.page.$('.fr-strip[data-state=waiting]')) && (await V.page.$('.fr-strip[data-state=waiting]')), 'forged toast actions (unknown id / action) are ignored by the main process');
  const tapi = await tw.evaluate(() => Object.keys(window.khodToast || {}).sort().join(','));
  check(tapi === 'act,height,hover,onCards' && (await tw.evaluate(() => typeof window.khodDesktop === 'undefined')), `toast window API is minimal (${tapi})`);

  // ---------------------------------------------------------------- real mouse: «Позже» on the newest card
  const geo = await tw.evaluate(() => {
    const c = document.querySelector('.invite');
    const b = c.querySelector('.iv-later').getBoundingClientRect();
    return { id: c.dataset.id, name: c.querySelector('.iv-name').textContent, x: b.x + b.width / 2, y: b.y + b.height / 2 };
  });
  await tw.evaluate(() => {
    window.__xclicks = 0;
    window.__moves = 0;
    addEventListener('click', () => window.__xclicks++, true);
    addEventListener('mousemove', () => window.__moves++, true);
  });
  xclick(ts.bounds.x + geo.x, ts.bounds.y + geo.y, true);
  await sleep(300);
  xclick(ts.bounds.x + geo.x, ts.bounds.y + geo.y);
  await sleep(800);
  const got = await tw.evaluate(() => ({ clicks: window.__xclicks, moves: window.__moves, cards: document.querySelectorAll('.invite:not(.leaving)').length }));
  // control: the same point with click-through switched off → the click lands on the button
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().endsWith('/toast.html')).setIgnoreMouseEvents(false));
  await sleep(200);
  await tw.evaluate(() => { window.__probe = 0; document.querySelector('.invite .iv-later').addEventListener('click', (e) => { e.stopImmediatePropagation(); window.__probe++; }, { capture: true, once: true }); });
  xclick(ts.bounds.x + geo.x, ts.bounds.y + geo.y);
  await sleep(500);
  const probe = await tw.evaluate(() => window.__probe);
  check(probe === 1, `control: with click-through off, the same screen point hits «Позже» (${probe})`);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().endsWith('/toast.html')).setIgnoreMouseEvents(true, { forward: true }));
  bug('BUG-060', got.clicks >= 1, `a real mouse click on a toast-window button reaches it on Linux (clicks ${got.clicks}, mousemoves ${got.moves}, cards left ${got.cards})`);
  // the rest of the flow with synthetic clicks (Playwright)
  if (got.cards === 2) await tw.click(`.invite[data-id="${geo.id}"] .iv-later`);
  await tw.waitForFunction(() => document.querySelectorAll('.invite:not(.leaving)').length === 1, null, { timeout: T }).catch(() => {});
  const ms3 = await mainState();
  check(!ms3.visible, `«Позже» leaves the app window alone (visible ${ms3.visible})`);
  await tw.click('.invite:not(.leaving) .iv-accept');
  let ms4 = null;
  for (let i = 0; i < 40; i++) {
    ms4 = await mainState();
    if (ms4.visible && !ms4.minimized) break;
    await sleep(100);
  }
  check(ms4.visible && !ms4.minimized, '«Принять» in the toast window brings the app back from the tray');
  const joined = await win.waitForSelector('.screen-online:not([hidden]) .on-game:not([hidden])', { timeout: T }).then(() => true).catch(() => false);
  check(joined, 'and the app joins the game');
  const tsAfter = await waitToast(false, 40);
  check(!tsAfter?.visible, 'toast window hides after the answer');
  xshot('e-after-accept');
  const leave = win.locator('.on-leave');
  if (await leave.isVisible().catch(() => false)) {
    await leave.click();
    await leave.click();
  }

  // ---------------------------------------------------------------- single instance
  const second = spawn(ELECTRON, ['--no-sandbox', join(ROOT, 'desktop')], { env, stdio: 'ignore' });
  const exited = await new Promise((r) => {
    const t = setTimeout(() => r(false), 8000);
    second.on('exit', () => {
      clearTimeout(t);
      r(true);
    });
  });
  check(exited, 'a second instance exits at once (single instance lock)');
  if (!exited) second.kill();
  const wins = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.getTitle() === 'Ход').length);
  check(wins === 1, `still one main window (${wins})`);

  // ---------------------------------------------------------------- background off → closing the window quits
  await win.click('.tb-friends');
  await win.waitForSelector('.fr-notif input[data-pref=background]', { timeout: T });
  await win.uncheck('.fr-notif input[data-pref=background]');
  await sleep(300);
  const proc = app.process();
  const quit = new Promise((r) => {
    const t = setTimeout(() => r(false), 8000);
    proc.on('exit', () => {
      clearTimeout(t);
      r(true);
    });
  });
  await mainDo('close').catch(() => {});
  check(await quit, 'background invitations off → closing the window quits the app');
  await A.ctx.close();
  await V.ctx.close();
} catch (e) {
  check(false, 'aborted: ' + (e.stack || e.message));
}

check(errors.length === 0, `no console errors/warnings${errors.length ? ':\n   ' + errors.join('\n   ') : ''}`);
console.log(bugs.length ? `\nbug checks failing: ${[...new Set(bugs)].join(', ')}` : '');
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
await app.close().catch(() => {});
await browser.close();
http.close();
await mq.close();
rmSync(userData, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
