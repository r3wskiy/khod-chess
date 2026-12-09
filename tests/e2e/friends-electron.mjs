// Desktop app (round 7): launch animation without a white flash, tray mode and the invitation toast window.
//
//   npm run build:e2e && xvfb-run -a node tests/e2e/friends-electron.mjs
//
// The desktop app (Electron, dist-web-relay, local brokers 9883/9884) befriends a browser page; its window is closed
// → it stays in the tray (hidden, the mailbox keeps running); the browser invites → a frameless, always-on-top,
// non-focusable toast window appears in the corner without taking focus; «Принять» in it → the main window is shown,
// restored and focused and joins the game; both are in the same game.
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { _electron, chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { serveStatic } from './static-server.mjs';
import { startBrokers } from './mqtt-broker.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = join(ROOT, 'dist-web-relay');
const PORT = 8795;
const URL = `http://127.0.0.1:${PORT}/a/b/`;
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/friends';
mkdirSync(OUT, { recursive: true });
const T = 25000;
let failures = 0;
const errors = [];
function check(cond, msg) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
  return cond;
}

const http = await serveStatic(DIST, { port: PORT });
const mq = await startBrokers([9883, 9884]);
const userData = mkdtempSync(join(tmpdir(), 'khod-e2e-'));
const env = {
  ...process.env,
  ELECTRON_DISABLE_SECURITY_WARNINGS: '',
  KHOD_WEB_DIR: DIST,
  KHOD_RELAY_ORIGINS: 'ws://127.0.0.1:9883 ws://127.0.0.1:9884',
  KHOD_SIGNAL_ORIGINS: 'ws://127.0.0.1:9000 http://127.0.0.1:9000',
  KHOD_USER_DATA: userData,
};
const app = await _electron.launch({ executablePath: join(ROOT, 'desktop/node_modules/electron/dist/electron'), args: ['--no-sandbox', join(ROOT, 'desktop')], env });
const win = await app.firstWindow();
if (process.env.DEBUG) { app.process().stdout.on('data', (d) => process.stdout.write('[main] ' + d)); app.process().stderr.on('data', (d) => process.stdout.write('[main!] ' + d)); }
const noise = (t) => /WebSocket connection to 'ws:\/\/127\.0\.0\.1:9000|ERR_CONNECTION_REFUSED|Failed to load resource/.test(t);
win.on('console', (m) => {
  if ((m.type() === 'error' || m.type() === 'warning') && !noise(m.text())) errors.push(`electron [${m.type()}] ${m.text()}`);
});
win.on('pageerror', (e) => errors.push(`electron [pageerror] ${e.message}`));
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' });

const mainState = () =>
  app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.getTitle() === 'Ход');
    return w ? { visible: w.isVisible(), focused: w.isFocused(), minimized: w.isMinimized(), bg: w.getBackgroundColor() } : null;
  });
const toastState = () =>
  app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().endsWith('/toast.html'));
    if (!w) return null;
    const b = w.getBounds();
    return { visible: w.isVisible(), focusable: w.isFocusable(), onTop: w.isAlwaysOnTop(), focused: w.isFocused(), bounds: b, work: screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea };
  });

try {
  // ---------------------------------------------------------------- start: no white flash, splash
  const st0 = await mainState();
  check(st0 && /^#(F3F4F1|141617)$/i.test(st0.bg), `window background = theme --bg (${st0?.bg})`);
  await win.waitForSelector('.screen-menu:not([hidden])', { timeout: 20000 });
  const splashGone = await win.waitForSelector('#khod-splash', { state: 'detached', timeout: 3000 }).then(() => true).catch(() => false);
  check(splashGone, 'launch splash shown and gone');
  const api = await win.evaluate(() => Object.keys(window.khodDesktop || {}).sort().join(','));
  check(api === 'onNavigate,onPrefs,onToastAction,platform,prefs,setPref,setTheme,setTray,showToasts,version,windowFocused', `preload API is small and data-only (${api})`);
  check(await win.evaluate(() => typeof require === 'undefined' && typeof process === 'undefined'), 'no Node in the page');

  // ---------------------------------------------------------------- befriend a browser page
  await win.click('.tb-friends');
  await win.waitForSelector('.screen-friends:not([hidden]) .fcode', { timeout: T });
  check(await win.isVisible('.fr-notif input[data-pref=background]'), 'desktop notifications panel: «Получать приглашения в фоне»');
  check(await win.isChecked('.fr-notif input[data-pref=background]'), 'background invitations on by default');
  const code = await win.getAttribute('.fcode', 'data-code');
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 860 } });
  await ctx.addInitScript(() => localStorage.setItem('khod:settings.v1', JSON.stringify({ onlineName: 'Аня Морозова' })));
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`browser [pageerror] ${e.message}`));
  await page.goto(`${URL}#friend=${code}`);
  await page.waitForSelector('.fr-linkcard .fr-link-send', { timeout: T });
  await page.click('.fr-link-send');
  await win.waitForSelector('.fr-req .fr-req-accept', { timeout: T });
  await win.click('.fr-req .fr-req-accept');
  await page.waitForSelector('.fr-row[data-presence=online]', { timeout: T });
  await win.waitForSelector('.fr-row[data-presence=online]', { timeout: T });
  check(true, 'desktop app and browser are friends, both online');

  // ---------------------------------------------------------------- close → tray
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((x) => x.getTitle() === 'Ход').close());
  await new Promise((r) => setTimeout(r, 500));
  const hidden = await mainState();
  check(hidden && !hidden.visible, 'closing the window hides it to the tray (app keeps running)');
  // the page keeps running while hidden: presence stays «в сети» for the friend after 3 ping intervals would be too long — check the mailbox answers
  await page.click('.fr-row .btn-invite:not([disabled])', { timeout: T });
  await page.click('.composer [role=tab]:has-text("Партия")');
  await page.click('.composer .seg button:has-text("Чёрные")');
  await page.click('.composer .seg button:has-text("Без часов")');
  await page.click('.composer .fr-send-invite');

  // ---------------------------------------------------------------- toast window
  let ts = null;
  for (let i = 0; i < 100; i++) {
    ts = await toastState();
    if (ts?.visible) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  check(ts?.visible, 'invitation toast window appears while the app is in the tray');
  if (process.env.DEBUG) console.log(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => [w.getTitle(), w.webContents.getURL(), w.isVisible()])), await win.evaluate(() => [document.hasFocus(), document.querySelectorAll('.invites .invite').length, document.querySelector('.fr-strip')?.textContent]));
  if (ts?.visible) {
    check(ts.onTop && !ts.focusable && !ts.focused, `toast: always on top, not focusable, did not take focus (${JSON.stringify({ onTop: ts.onTop, focusable: ts.focusable, focused: ts.focused })})`);
    const right = ts.bounds.x + ts.bounds.width;
    const bottom = ts.bounds.y + ts.bounds.height;
    check(Math.abs(ts.work.x + ts.work.width - 8 - right) <= 2 && Math.abs(ts.work.y + ts.work.height - 8 - bottom) <= 2 && ts.bounds.width === 392, `toast in the bottom-right corner of the work area (${JSON.stringify(ts.bounds)})`);
    const tw = app.windows().find((w) => w.url().endsWith('/toast.html'));
    check(!!tw, 'toast page reachable');
    if (tw) {
      await tw.waitForSelector('.invite .iv-accept', { timeout: T });
      check((await tw.textContent('.invite .iv-name')) === 'Аня Морозова', 'toast: friend name');
      check(/партия без часов · вы белыми/.test(await tw.textContent('.invite .iv-line')), `toast: game line «${await tw.textContent('.invite .iv-line')}»`);
      check(/^[12]:\d\d$/.test(await tw.textContent('.invite .iv-time')), 'toast: countdown');
      check(await tw.evaluate(() => document.body.classList.contains('invite-window') && getComputedStyle(document.body).backgroundColor === 'rgba(0, 0, 0, 0)'), 'toast: transparent body');
      await tw.screenshot({ path: `${OUT}/electron-toast.png` }).catch(() => {});
      await tw.click('.invite .iv-accept');
      let ms = null;
      for (let i = 0; i < 50; i++) {
        ms = await mainState();
        if (ms?.visible) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      check(ms?.visible && !ms.minimized, `«Принять» restores the main window (${JSON.stringify(ms)})`);
      const both = await Promise.all([win, page].map((p) => p.waitForSelector('.screen-online:not([hidden]) .on-game:not([hidden])', { timeout: T }).then(() => true).catch(() => false)));
      check(both.every(Boolean), 'desktop app and browser are in the same game');
      await win.screenshot({ path: `${OUT}/electron-after-accept.png` }).catch(() => {});
      let gone = false;
      for (let i = 0; i < 30 && !gone; i++) {
        gone = !(await toastState())?.visible;
        if (!gone) await new Promise((r) => setTimeout(r, 200));
      }
      check(gone, 'toast window hides after the answer');
    }
  }

  // ---------------------------------------------------------------- tray preference round trip
  await win.click('.tb-friends');
  await win.waitForSelector('.fr-notif input[data-pref=background]', { timeout: T });
  await win.uncheck('.fr-notif input[data-pref=background]');
  await new Promise((r) => setTimeout(r, 300));
  const prefs = JSON.parse(readFileSync(join(userData, 'prefs.json'), 'utf8'));
  check(prefs.background === false, 'turning background invitations off is saved by the main process');
  await ctx.close();
} catch (e) {
  check(false, 'aborted: ' + (e.stack || e.message));
}

check(errors.length === 0, `no console errors/warnings${errors.length ? ':\n   ' + errors.join('\n   ') : ''}`);
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
await app.close().catch(() => {});
await browser.close();
http.close();
await mq.close();
rmSync(userData, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
