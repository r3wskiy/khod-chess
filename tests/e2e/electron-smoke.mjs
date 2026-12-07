// Desktop app smoke test: launches the Electron main (desktop/main.cjs) under a display (xvfb-run) with
// Playwright's _electron and checks: window title «Ход», desktop marker, secure isolated renderer, engine
// (Stockfish WASM via app://) answers a move, remote requests blocked, external links not opened in-app,
// and — with a local PeerServer — an online game between the desktop app (host) and a browser (guest).
//
//   xvfb-run -a node tests/e2e/electron-smoke.mjs
//   APP=/path/to/Khod.AppImage-extracted/khod  → test a packaged binary instead of `electron desktop/`
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron, chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { serveStatic } from './static-server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/p2p';
let failures = 0;
const errors = [];
function check(cond, msg) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
  return cond;
}

const P2P = !process.env.APP; // the packaged app only talks to the public signalling server
let peerServer = null;
let http = null;
if (P2P) {
  const { PeerServer } = await import(join(ROOT, 'node_modules/peer/dist/module.mjs'));
  peerServer = PeerServer({ host: '127.0.0.1', port: 9000, path: '/' });
  http = await serveStatic(join(ROOT, 'dist-web-local'), { port: 8791 });
}

const env = { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '' };
if (P2P) {
  env.KHOD_WEB_DIR = join(ROOT, 'dist-web-local');
  env.KHOD_SIGNAL_ORIGINS = 'ws://127.0.0.1:9000 http://127.0.0.1:9000';
}
const app = process.env.APP
  ? await _electron.launch({ executablePath: process.env.APP, args: ['--no-sandbox'], env })
  : await _electron.launch({
      executablePath: join(ROOT, 'desktop/node_modules/electron/dist/electron'),
      args: ['--no-sandbox', join(ROOT, 'desktop')],
      env,
    });
const win = await app.firstWindow();
win.on('console', (m) => {
  if ((m.type() === 'error' || m.type() === 'warning') && !m.text().includes('example.com')) errors.push(`electron [${m.type()}] ${m.text()}`);
});
win.on('pageerror', (e) => errors.push(`electron [pageerror] ${e.message}`));
let browser = null;

try {
  await win.waitForSelector('.screen-menu:not([hidden])', { timeout: 20000 });
  const title = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle());
  check(title === 'Ход', `window title «Ход» (${title})`);
  check((await win.evaluate(() => location.href)).startsWith('app://khod/'), 'served from app://khod/');
  const marker = await win.evaluate(() => window.khodDesktop);
  check(!!marker?.platform, `desktop marker exposed by the preload (${JSON.stringify(marker)})`);
  check(await win.evaluate(() => typeof require === 'undefined' && typeof process === 'undefined'), 'no Node.js in the page (nodeIntegration off, contextIsolation on)');
  check(await win.evaluate(() => window.isSecureContext), 'secure context');
  const prefs = await app.evaluate(({ BrowserWindow }) => {
    const p = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
    return { ci: p.contextIsolation, ni: p.nodeIntegration, sb: p.sandbox };
  });
  check(prefs.ci === true && prefs.ni === false && prefs.sb === true, `webPreferences ${JSON.stringify(prefs)}`);
  check(!(await win.isVisible('.mn-install')), 'no install button inside the desktop app');
  check(!(await win.evaluate(() => navigator.serviceWorker?.controller)), 'no service worker in the desktop app');

  // engine
  await win.click('.tab[data-tab=play]');
  await win.waitForFunction(() => {
    const n = document.querySelector('.screen-play .notice');
    return n && (n.hidden || !/загружается/i.test(n.textContent));
  }, null, { timeout: 30000 });
  const warn = await win.$eval('.screen-play .notice', (n) => (!n.hidden && n.classList.contains('warn') ? n.textContent : ''));
  check(!warn, `engine ready (${warn || 'ok'})`);
  await win.click('.screen-play .sq[data-sq="e2"]');
  await win.click('.screen-play .sq[data-sq="e4"]');
  const replied = await win
    .waitForFunction(() => document.querySelectorAll('.screen-play .moves .m[data-ply]').length >= 2, null, { timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  check(replied, 'Stockfish (WASM over app://) answers a move');
  const wasmMime = await win.evaluate(async () => (await fetch('engine/stockfish-18-lite-single.wasm')).headers.get('content-type'));
  check(wasmMime === 'application/wasm', `wasm served as ${wasmMime}`);
  await win.screenshot({ path: `${OUT}/electron-play.png` });

  // remote content blocked
  const remote = await win.evaluate(async () => {
    try {
      await fetch('https://example.com/');
      return 'loaded';
    } catch (e) {
      return 'blocked';
    }
  });
  check(remote === 'blocked', `remote requests blocked (${remote})`);
  // relay fallback: the public MQTT brokers are allowed by the CSP (and the request filter), nothing else is
  const csp = await win.evaluate(async () => (await fetch(location.href)).headers.get('content-security-policy') || '');
  const brokers = ['wss://broker.emqx.io:8084', 'wss://broker.hivemq.com:8884', 'wss://test.mosquitto.org:8081'];
  check(brokers.every((b) => csp.includes(b)), 'CSP connect-src allows the relay brokers (wss)');
  const otherWs = await win.evaluate(
    () =>
      new Promise((resolve) => {
        try {
          const ws = new WebSocket('wss://example.com/mqtt');
          ws.onopen = () => resolve('open');
          ws.onerror = () => resolve('blocked');
          setTimeout(() => resolve('blocked'), 3000);
        } catch {
          resolve('blocked');
        }
      }),
  );
  check(otherWs === 'blocked', `WebSocket to a host that is not allowed is blocked (${otherWs})`);
  const fonts = await win.evaluate(() => [...document.styleSheets].some((s) => (s.href || '').includes('googleapis')));
  check(!fonts, 'no Google Fonts stylesheet (fonts are bundled)');

  // online: the desktop app hosts, a browser joins through the local PeerServer
  if (P2P) {
    await win.click('.tab[data-tab=menu]');
    await win.click('.mn-tile[data-tile=online]');
    await win.waitForSelector('.on-create .btn-primary', { timeout: 8000 });
    await win.fill('.on-name', 'Десктоп');
    await win.click('.on-create .seg button:has-text("Белые")');
    await win.click('.on-create .btn-primary');
    await win.waitForSelector('.on-code', { timeout: 20000 });
    const code = await win.getAttribute('.on-code', 'data-code');
    browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome', args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
    const page = await (await browser.newContext()).newPage();
    page.on('pageerror', (e) => errors.push(`browser [pageerror] ${e.message}`));
    await page.goto('http://127.0.0.1:8791/a/b/');
    await page.waitForSelector('.screen-menu:not([hidden])');
    await page.click('.mn-tile[data-tile=online]');
    await page.fill('.on-name', 'Браузер');
    await page.fill('.on-codein', code);
    await page.click('.on-join .btn-primary');
    const both = await Promise.all([win, page].map((p) => p.waitForSelector('.on-game:not([hidden])', { timeout: 20000 }).then(() => true).catch(() => false)));
    check(both.every(Boolean), 'desktop app ↔ browser connected over WebRTC');
    await win.click('.on-game .sq[data-sq="e2"]');
    await win.click('.on-game .sq[data-sq="e4"]');
    const got = await page.waitForFunction(() => document.querySelectorAll('.on-game .moves .m[data-ply]').length === 1, null, { timeout: 15000 }).then(() => true).catch(() => false);
    check(got, 'browser received the desktop move');
    await page.click('.on-game .sq[data-sq="e7"]');
    await page.click('.on-game .sq[data-sq="e5"]');
    const got2 = await win.waitForFunction(() => document.querySelectorAll('.on-game .moves .m[data-ply]').length === 2, null, { timeout: 15000 }).then(() => true).catch(() => false);
    check(got2, 'desktop received the browser move');
    await win.screenshot({ path: `${OUT}/electron-online.png` });
  }
} catch (e) {
  check(false, 'aborted: ' + e.message);
}

check(errors.length === 0, `no console errors/warnings${errors.length ? ':\n   ' + errors.join('\n   ') : ''}`);
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
await app.close().catch(() => {});
await browser?.close();
http?.close();
process.exit(failures ? 1 : 0);
