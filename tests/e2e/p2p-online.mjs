// Real end-to-end online play over WebRTC (PeerJS) between separate Chromium contexts (= separate devices).
//
//   SIGNAL=local (default): starts a PeerServer (npm `peer`) on localhost:9000 and serves dist-web-local/
//                           (build it with: VITE_PEER_HOST=127.0.0.1 VITE_PEER_PORT=9000 npx vite build --mode web --outDir dist-web-local)
//   SIGNAL=cloud          : serves dist-web/ (signalling = 0.peerjs.com, the public PeerJS cloud)
//
// Checks: create → code → join, moves both ways, a spectator (3rd context) is relayed by the host, guest reload,
// host reload (same hub id re-registered, guests reconnect), mate → result on all three, history saved,
// service worker + manifest present, no console errors. Exit code 1 = a check failed.
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { serveStatic } from './static-server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const SIGNAL = process.env.SIGNAL || 'local';
const DIST = process.env.DIST || join(ROOT, SIGNAL === 'cloud' ? 'dist-web' : 'dist-web-local');
const PORT = 8790;
const URL = `http://127.0.0.1:${PORT}/a/b/`;
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/p2p';
const T = SIGNAL === 'cloud' ? 40000 : 20000;

let failures = 0;
const errors = [];
function check(cond, msg) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
  return cond;
}

// ------------------------------------------------------------------ servers
const http = await serveStatic(DIST, { port: PORT });
let peerServer = null;
const signalLog = [];
if (SIGNAL === 'local') {
  const { PeerServer } = await import(join(ROOT, 'node_modules/peer/dist/module.mjs'));
  peerServer = PeerServer({ host: '127.0.0.1', port: 9000, path: '/' });
  peerServer.on('connection', (c) => signalLog.push(['+', c.getId()]));
  peerServer.on('disconnect', (c) => signalLog.push(['-', c.getId()]));
  await new Promise((r) => setTimeout(r, 300));
}

const launchOpts = {
  executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  // headless Chromium on one host: plain host candidates instead of mDNS names
  args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
};
if (SIGNAL === 'cloud' && process.env.HTTPS_PROXY) launchOpts.proxy = { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1,localhost' };
const browser = await chromium.launch(launchOpts);

async function device(tag) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') errors.push(`${tag} [${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`${tag} [pageerror] ${e.message}`));
  await page.goto(URL);
  await page.waitForSelector('.screen-menu:not([hidden])');
  return { ctx, page, tag };
}

const G = '.on-game';
const nPlies = (page) => page.$$eval(`${G} .moves .m[data-ply]`, (x) => x.length);
const waitN = (page, n, t = T) => page.waitForFunction((n) => document.querySelectorAll('.on-game .moves .m[data-ply]').length === n, n, { timeout: t });
const shot = (page, name) => page.screenshot({ path: `${OUT}/${SIGNAL}-${name}.png` }).catch(() => {});
async function openOnline(page) {
  await page.click('.tab[data-tab=menu]');
  await page.click('.mn-tile[data-tile=online]');
  await page.waitForSelector('.on-create .btn-primary', { timeout: 8000 });
}
async function mv(page, from, to) {
  await page.click(`${G} .sq[data-sq="${from}"]`);
  await page.click(`${G} .sq[data-sq="${to}"]`);
}
async function resume(P) {
  await P.page.waitForSelector('.screen-menu:not([hidden])');
  const cont = await P.page.waitForSelector('.mn-continue:not([hidden]) .btn-primary', { timeout: 5000 }).catch(() => null);
  if (cont) await cont.click();
  await P.page.waitForSelector(`${G}:not([hidden])`, { timeout: T });
  return !!cont;
}

try {
  const A = await device('A-host');
  const B = await device('B-guest');
  const C = await device('C-spectator');

  // ---- PWA bits of the standalone build
  const manifest = await A.page.evaluate(async () => {
    const l = document.querySelector('link[rel=manifest]');
    return l ? (await fetch(l.href)).json() : null;
  });
  check(manifest?.name === 'Ход — шахматный тренер' && manifest.icons?.length === 3, 'web app manifest linked (name, 3 icons)');
  const sw = await A.page
    .waitForFunction(() => navigator.serviceWorker?.controller || navigator.serviceWorker?.getRegistration().then((r) => !!r?.active), null, { timeout: 15000 })
    .then(() => true)
    .catch(() => false);
  check(sw, 'service worker registered and active');
  check(!(await A.page.isVisible('.mn-install')), 'no install button without beforeinstallprompt');

  // ---- host creates
  await openOnline(A.page);
  check(/через интернет/.test(await A.page.textContent('.screen-online')), 'online page says «через интернет» (not Claude)');
  await A.page.fill('.on-name', 'Аня');
  await A.page.dispatchEvent('.on-name', 'change');
  await A.page.click('.on-create .seg button:has-text("Белые")');
  await A.page.click('.on-create .seg button:has-text("Без часов")');
  await A.page.click('.on-create .btn-primary');
  const codeEl = await A.page.waitForSelector('.on-code', { timeout: T }).catch(() => null);
  if (!check(!!codeEl, 'host got a code (hub id registered with the signalling server)')) {
    const err = await A.page.textContent('.on-create').catch(() => '');
    console.log('   create panel:', err.replace(/\s+/g, ' ').slice(0, 300));
    throw new Error('no code');
  }
  const code = await A.page.getAttribute('.on-code', 'data-code');
  console.log('   code', code);
  await shot(A.page, '1-host-code');

  // ---- guest joins
  await openOnline(B.page);
  await B.page.fill('.on-name', 'Борис');
  await B.page.fill('.on-codein', code);
  await B.page.click('.on-join .btn-primary');
  const joined = await Promise.all([A, B].map((P) => P.page.waitForSelector(`${G}:not([hidden])`, { timeout: T }).then(() => true).catch(() => false)));
  if (!check(joined.every(Boolean), 'guest joined over WebRTC; both see the board')) {
    console.log('   guest panel:', (await B.page.textContent('.on-join').catch(() => '')).replace(/\s+/g, ' ').slice(0, 300));
    throw new Error('join failed');
  }
  check((await A.page.textContent(`${G} .on-opp`)).includes('Борис') && (await B.page.textContent(`${G} .on-opp`)).includes('Аня'), 'names exchanged');

  // ---- spectator
  await openOnline(C.page);
  await C.page.fill('.on-codein', code);
  await C.page.click('.on-join .btn-primary');
  await C.page.waitForSelector(`${G}:not([hidden])`, { timeout: T });
  await C.page.waitForSelector(`${G} .on-banner:has-text("Вы смотрите партию")`, { timeout: T }).catch(() => {});
  check(await C.page.isVisible(`${G} .on-banner:has-text("Вы смотрите партию")`), '3rd context is a spectator');

  // ---- moves
  await mv(A.page, 'f2', 'f3');
  await waitN(B.page, 1);
  await mv(B.page, 'e7', 'e5');
  await waitN(A.page, 2);
  await waitN(C.page, 2).catch(() => {});
  check((await nPlies(C.page)) === 2, 'spectator receives both moves through the host relay');
  await shot(B.page, '2-guest-after-2');

  // ---- guest reload (new document, new key, seat chain)
  await B.page.reload();
  check(await resume(B), 'guest: «Продолжить партию» after reload');
  await waitN(B.page, 2).catch(() => {});
  check((await nPlies(B.page)) === 2, 'guest rejoined with both moves');

  // ---- host reload: the hub id is re-registered, guest + spectator reconnect
  const t0 = Date.now();
  await A.page.reload();
  check(await resume(A), 'host: «Продолжить партию» after reload');
  await waitN(A.page, 2).catch(() => {});
  check((await nPlies(A.page)) === 2, 'host rejoined with both moves');
  await A.page.waitForFunction(() => !document.querySelector('.on-game .on-banner')?.textContent?.includes('Соперник отключился'), null, { timeout: T }).catch(() => {});
  await A.page.waitForTimeout(500);
  await mv(A.page, 'g2', 'g4');
  const ok3 = await waitN(B.page, 3).then(() => true).catch(() => false);
  check(ok3, `guest reconnected to the reloaded host and got the move (${Math.round((Date.now() - t0) / 100) / 10} s)`);
  await waitN(C.page, 3).catch(() => {});
  check((await nPlies(C.page)) === 3, 'spectator reconnected to the reloaded host');

  // ---- mate
  await mv(B.page, 'd8', 'h4');
  await A.page.waitForSelector(`${G} .on-banner:has-text("Поражение")`, { timeout: T }).catch(() => {});
  await B.page.waitForSelector(`${G} .on-banner:has-text("Победа")`, { timeout: T }).catch(() => {});
  await C.page.waitForSelector(`${G} .on-banner:has-text("Победа чёрных")`, { timeout: T }).catch(() => {});
  check(await A.page.isVisible(`${G} .on-banner:has-text("Поражение — мат")`), 'host sees «Поражение — мат»');
  check(await B.page.isVisible(`${G} .on-banner:has-text("Победа — мат")`), 'guest sees «Победа — мат»');
  check(await C.page.isVisible(`${G} .on-banner:has-text("Победа чёрных")`), 'spectator sees «Победа чёрных»');
  await shot(A.page, '3-host-mate');
  await shot(B.page, '3-guest-mate');
  await shot(C.page, '3-spectator-mate');
  const hist = async (page) => page.evaluate(() => {
    const v = JSON.parse(localStorage.getItem('khod:history.v1') || 'null');
    return (Array.isArray(v) ? v : v?.games ?? []).length;
  });
  check((await hist(A.page)) === 1 && (await hist(B.page)) === 1, 'finished game saved to history on both players');

  // ---- wrong code → not found (no host registered)
  const D = await device('D');
  await openOnline(D.page);
  await D.page.fill('.on-codein', 'zzzzzz');
  await D.page.click('.on-join .btn-primary');
  await D.page.waitForSelector('.on-err:has-text("не найдена")', { timeout: 25000 }).catch(() => {});
  check(await D.page.isVisible('.on-err:has-text("не найдена")'), 'unknown code → «Партия с таким кодом не найдена»');

  // ---- offline: the service worker serves the shell + cached engine; a bot game works without network
  {
    const E = await device('E-offline');
    E.page.on('requestfailed', (r) => console.log('   (offline request failed: ' + r.url().replace(URL, '') + ')'));
    await E.page.waitForFunction(() => !!navigator.serviceWorker?.controller, null, { timeout: 15000 }).catch(() => {});
    await E.page.reload();
    await E.page.waitForSelector('.screen-menu:not([hidden])');
    const engineReady = (page) =>
      page.waitForFunction(() => {
        const n = document.querySelector('.screen-play .notice');
        return n && (n.hidden || !/загружается/i.test(n.textContent));
      }, null, { timeout: 30000 });
    await engineReady(E.page);
    await E.ctx.setOffline(true);
    await E.page.reload();
    await E.page.waitForSelector('.screen-menu:not([hidden])', { timeout: 15000 });
    check(true, 'offline reload: the app shell comes from the service worker');
    await E.page.click('.tab[data-tab=play]');
    await engineReady(E.page);
    const warn = await E.page.$eval('.screen-play .notice', (n) => (!n.hidden && n.classList.contains('warn') ? n.textContent : ''));
    check(!warn, `offline: engine loaded from the cache (${warn || 'ready'})`);
    // play e2e4 against the bot and wait for its reply
    await E.page.click('.screen-play .sq[data-sq="e2"]');
    await E.page.click('.screen-play .sq[data-sq="e4"]');
    const replied = await E.page
      .waitForFunction(() => document.querySelectorAll('.screen-play .moves .m[data-ply]').length >= 2, null, { timeout: 20000 })
      .then(() => true)
      .catch(() => false);
    check(replied, 'offline: Stockfish answers a move');
    await shot(E.page, '4-offline-bot');
    await E.ctx.close();
  }

  if (SIGNAL === 'local') check(signalLog.some(([k, id]) => k === '+' && id === `khod-${code}`), `hub id khod-${code} registered on the local PeerServer`);
} catch (e) {
  check(false, 'flow aborted: ' + e.message);
}

check(errors.length === 0, `no console errors/warnings${errors.length ? ':\n   ' + errors.join('\n   ') : ''}`);
console.log(failures ? `\n${failures} check(s) FAILED (${SIGNAL})` : `\nall checks passed (${SIGNAL})`);
await browser.close();
http.close();
if (peerServer) peerServer.emit?.('close');
process.exit(failures ? 1 : 0);
