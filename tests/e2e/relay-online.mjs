// End-to-end: the encrypted MQTT relay fallback (room-relay.ts / room-multi.ts) between separate Chromium contexts.
//
//   npm run build:e2e        (→ dist-web-relay: signalling 127.0.0.1:9000, brokers ws://127.0.0.1:9883 + 9884)
//   node tests/e2e/relay-online.mjs          (exit code 1 = a check failed; ONLY=r1,r2,r3 runs a subset)
//
// Local brokers: aedes over WebSockets (tests/e2e/mqtt-broker.mjs) — public brokers are blocked in the sandbox.
// r1  relay only: PeerServer down → create, join, badge «через ретранслятор», diagnostics (PeerJS fail, relay OK),
//     guest reload over the relay, mate → result on both; everything on the brokers is encrypted (no names / moves)
// r2  WebRTC blocked (ICE candidates dropped in both pages, signalling works) → automatic fallback to the relay;
//     diagnostics: PeerJS OK, WebRTC fail; one broker dies mid-game → the other carries on
// r3  failover mid-game: direct connection first («напрямую»), then every RTCPeerConnection is closed and new ones
//     are blocked → the game continues over the relay with no «соперник отключился» / «Нет связи»
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { serveStatic } from './static-server.mjs';
import { startBrokers } from './mqtt-broker.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = process.env.DIST || join(ROOT, 'dist-web-relay');
const PORT = 8792;
const URL = `http://127.0.0.1:${PORT}/a/b/`;
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/relay';
const T = 25000;
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
const run = (id) => !ONLY || ONLY.includes(id);

let failures = 0;
const errors = [];
const netNoise = [];
function check(cond, msg) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
  return cond;
}

const http = await serveStatic(DIST, { port: PORT });
const mq = await startBrokers([9883, 9884]);
let peerServer = null;
async function startPeerServer() {
  const { PeerServer } = await import(join(ROOT, 'node_modules/peer/dist/module.mjs'));
  peerServer = PeerServer({ host: '127.0.0.1', port: 9000, path: '/' });
  await new Promise((r) => setTimeout(r, 300));
}
async function stopPeerServer() {
  if (!peerServer) return;
  await new Promise((r) => peerServer.close?.(() => r()) ?? r());
  peerServer = null;
}

const browser = await chromium.launch({
  executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
});

/** WebRTC switch inside the page: `__khodRTC.block()` drops every ICE candidate (no path can be found) and
 * `__khodRTC.kill()` also closes the existing connections. Signalling still works. */
const RTC_SWITCH = () => {
  const Orig = window.RTCPeerConnection;
  const all = [];
  const ctl = { blocked: false, block() { ctl.blocked = true; }, kill() { ctl.blocked = true; for (const pc of all) try { pc.close(); } catch {} }, count: () => all.length };
  window.__khodRTC = ctl;
  if (sessionStorage.getItem('rtc-blocked') === '1') ctl.blocked = true;
  class PC extends Orig {
    constructor(cfg) {
      super(cfg);
      all.push(this);
    }
    set onicecandidate(fn) {
      super.onicecandidate = fn && ((e) => { if (!ctl.blocked || !e.candidate) fn.call(this, e); });
    }
    get onicecandidate() {
      return super.onicecandidate;
    }
    addIceCandidate(c, ...rest) {
      if (ctl.blocked) return Promise.resolve();
      return super.addIceCandidate(c, ...rest);
    }
    setRemoteDescription(d) {
      if (ctl.blocked && d?.sdp) d = { type: d.type, sdp: d.sdp.split('\r\n').filter((l) => !l.startsWith('a=candidate')).join('\r\n') };
      return super.setRemoteDescription(d);
    }
  }
  window.RTCPeerConnection = PC;
};

async function device(tag, { rtcBlocked = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  if (rtcBlocked) await ctx.addInitScript(() => sessionStorage.setItem('rtc-blocked', '1'));
  await ctx.addInitScript(RTC_SWITCH);
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    // a server that is down on purpose shows up as a failed WebSocket / request in the console
    if (/WebSocket connection to 'ws:\/\/127\.0\.0\.1:(9000|9883|9884)|ERR_CONNECTION_REFUSED|Failed to load resource/.test(m.text())) netNoise.push(`${tag} ${m.text()}`);
    else errors.push(`${tag} [${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`${tag} [pageerror] ${e.message}`));
  await page.goto(URL);
  await page.waitForSelector('.screen-menu:not([hidden])');
  return { ctx, page, tag };
}

const G = '.on-game';
const nPlies = (page) => page.$$eval(`${G} .moves .m[data-ply]`, (x) => x.length);
const waitN = (page, n, t = T) => page.waitForFunction((n) => document.querySelectorAll('.on-game .moves .m[data-ply]').length === n, n, { timeout: t });
const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png` }).catch(() => {});
const banners = (page) => page.$$eval(`${G} .on-banner`, (b) => b.map((x) => x.textContent.trim()));
const pathOf = (page) => page.getAttribute(`${G} .on-path`, 'data-path').catch(() => null);
const waitPath = (page, p, t = T) => page.waitForSelector(`${G} .on-path[data-path=${p}]`, { timeout: t }).then(() => true).catch(() => false);
async function openOnline(page) {
  await page.click('.tab[data-tab=menu]');
  await page.click('.mn-tile[data-tile=online]');
  await page.waitForSelector('.on-create .btn-primary', { timeout: 8000 });
}
async function mv(page, from, to) {
  await page.click(`${G} .sq[data-sq="${from}"]`);
  await page.click(`${G} .sq[data-sq="${to}"]`);
}
async function pair(tagA, tagB, opts = {}) {
  const A = await device(tagA, opts);
  const B = await device(tagB, opts);
  await openOnline(A.page);
  await A.page.fill('.on-name', 'Аня');
  await A.page.dispatchEvent('.on-name', 'change');
  await A.page.click('.on-create .seg button:has-text("Белые")');
  await A.page.click('.on-create .seg button:has-text("Без часов")');
  await A.page.click('.on-create .btn-primary');
  const codeEl = await A.page.waitForSelector('.on-code', { timeout: T }).catch(() => null);
  if (!codeEl) throw new Error('no code: ' + (await A.page.textContent('.on-create')).replace(/\s+/g, ' ').slice(0, 200));
  const code = await A.page.getAttribute('.on-code', 'data-code');
  await openOnline(B.page);
  await B.page.fill('.on-name', 'Борис');
  await B.page.dispatchEvent('.on-name', 'change');
  await B.page.fill('.on-codein', code);
  await B.page.click('.on-join .btn-primary');
  const ok = await Promise.all([A, B].map((P) => P.page.waitForSelector(`${G}:not([hidden])`, { timeout: T }).then(() => true).catch(() => false)));
  if (!ok.every(Boolean)) throw new Error('join failed: ' + (await B.page.textContent('.on-join')).replace(/\s+/g, ' ').slice(0, 200));
  return { A, B, code };
}
/** open the diagnostics panel in the game view and wait until the probes are done */
async function diag(page) {
  const d = `${G} .on-diag`;
  if (!(await page.$eval(d, (x) => x.open).catch(() => false))) await page.click(`${d} > summary`);
  await page
    .waitForFunction(
      (d) => !!document.querySelector(`${d} .on-diag-row[data-step=path]`) && !document.querySelector(`${d} .on-diag-row[data-state=pending]`) && !/Проверяем/.test(document.querySelector(d).textContent),
      d,
      { timeout: 20000 },
    )
    .catch(() => {});
  return page.$$eval(`${d} .on-diag-row`, (rows) => Object.fromEntries(rows.map((r) => [r.dataset.step, { state: r.dataset.state, text: r.textContent.trim() }])));
}

try {
  // ------------------------------------------------------------ r1: relay only
  if (run('r1')) {
    console.log('--- r1: PeerServer down → relay only');
    await stopPeerServer();
    const { A, B, code } = await pair('r1-A', 'r1-B');
    check(true, `r1: game created and joined with the signalling server down (code ${code})`);
    check((await waitPath(A.page, 'relay')) && (await waitPath(B.page, 'relay')), 'r1: badge «Связь: через ретранслятор» on both');
    check((await B.page.textContent(`${G} .on-path`)).includes('через ретранслятор'), 'r1: badge text in Russian');
    await mv(A.page, 'e2', 'e4');
    await waitN(B.page, 1);
    await mv(B.page, 'e7', 'e5');
    await waitN(A.page, 2);
    check((await nPlies(A.page)) === 2, 'r1: moves both ways over the relay');
    const d = await diag(B.page);
    check(d.signal?.state === 'fail' && /PeerJS/.test(d.signal.text) && /недоступен/.test(d.signal.text), `r1: diagnostics — PeerJS «недоступен» (${d.signal?.text})`);
    check(d.relay?.state === 'ok' && /127\.0\.0\.1/.test(d.relay.text), `r1: diagnostics — relay OK with the broker named (${d.relay?.text})`);
    check(d.path?.state === 'ok' && /через ретранслятор/.test(d.path.text), `r1: diagnostics — «Сейчас: через ретранслятор» (${d.path?.text})`);
    await shot(B.page, 'r1-relay-diag');
    // guest reload over the relay
    await B.page.reload();
    await B.page.waitForSelector('.screen-menu:not([hidden])');
    const cont = await B.page.waitForSelector('.mn-continue:not([hidden]) .btn-primary', { timeout: 5000 }).catch(() => null);
    if (cont) await cont.click();
    await B.page.waitForSelector(`${G}:not([hidden])`, { timeout: T });
    await waitN(B.page, 2).catch(() => {});
    check((await nPlies(B.page)) === 2, 'r1: guest reloaded and resumed over the relay');
    // host reload over the relay
    await A.page.reload();
    await A.page.waitForSelector('.screen-menu:not([hidden])');
    const contA = await A.page.waitForSelector('.mn-continue:not([hidden]) .btn-primary', { timeout: 5000 }).catch(() => null);
    if (contA) await contA.click();
    await A.page.waitForSelector(`${G}:not([hidden])`, { timeout: T });
    await waitN(A.page, 2).catch(() => {});
    check((await nPlies(A.page)) === 2, 'r1: host reloaded and resumed over the relay');
    await A.page.waitForTimeout(800);
    for (const [P, f, t, n] of [[A, 'f1', 'c4', 3], [B, 'b8', 'c6', 4], [A, 'd1', 'h5', 5], [B, 'g8', 'f6', 6], [A, 'h5', 'f7', 7]]) {
      await waitN(P.page, n - 1).catch(() => {});
      await mv(P.page, f, t);
    }
    const mateA = await A.page.waitForSelector(`${G} .on-banner:has-text("Победа — мат")`, { timeout: T }).then(() => true).catch(() => false);
    const mateB = await B.page.waitForSelector(`${G} .on-banner:has-text("Поражение — мат")`, { timeout: T }).then(() => true).catch(() => false);
    check(mateA && mateB, 'r1: mate over the relay → «Победа — мат» / «Поражение — мат»');
    await shot(A.page, 'r1-relay-mate');
    // nothing readable on the brokers
    const all = mq.brokers.flatMap((b) => b.log);
    const game = all.filter((m) => m.topic.startsWith('khod/v1/') && !m.topic.includes('/probe/'));
    check(game.length > 10, `r1: game traffic went through the local brokers (${game.length} messages)`);
    check(game.every((m) => /^khod\/v1\/[0-9a-f]{32}\/m\/k[A-Za-z0-9_-]{22}$/.test(m.topic) && !m.topic.includes(code)), 'r1: topics are hashed (no game code in them)');
    check(game.every((m) => m.payload === '' || /^1\.[A-Za-z0-9_-]+$/.test(m.payload)), 'r1: every payload is sealed (AES-GCM, base64url)');
    check(!game.some((m) => /Аня|Борис|e2e4|"mv"|presence/.test(m.payload)), 'r1: no names / moves in clear text on the brokers');
    check(game.some((m) => m.retain), 'r1: presence is retained (late joiners / reloads)');
    await A.ctx.close();
    await B.ctx.close();
  }

  // ------------------------------------------------------------ r2: WebRTC blocked
  if (run('r2')) {
    console.log('--- r2: WebRTC blocked → automatic fallback');
    await startPeerServer();
    const { A, B } = await pair('r2-A', 'r2-B', { rtcBlocked: true });
    const r2p = (await waitPath(B.page, 'relay')) && (await waitPath(A.page, 'relay'));
    check(r2p, `r2: blocked WebRTC → «через ретранслятор» without user action (A: ${await pathOf(A.page)}, B: ${await pathOf(B.page)})`);
    await mv(A.page, 'd2', 'd4');
    await waitN(B.page, 1);
    await mv(B.page, 'd7', 'd5');
    await waitN(A.page, 2);
    check(true, 'r2: moves both ways');
    const bb = await banners(B.page);
    check(!bb.some((b) => /Нет связи|отключился|блокирует/.test(b)), `r2: no error banners while the relay works (${bb.join(' | ') || 'none'})`);
    await B.page.waitForTimeout(16000); // P2P link timeout (15 s) → the direct step is known to fail
    const d = await diag(B.page);
    check(d.signal?.state === 'ok', `r2: diagnostics — PeerJS OK (${d.signal?.text})`);
    check(d.direct?.state === 'fail' && /блокирует/.test(d.direct.text), `r2: diagnostics — WebRTC fails, says the network blocks it (${d.direct?.text})`);
    check(d.relay?.state === 'ok', `r2: diagnostics — relay OK (${d.relay?.text})`);
    await shot(B.page, 'r2-blocked-diag');
    // one broker dies: the other one carries on
    await mq.brokers[0].stop();
    await mv(A.page, 'c2', 'c4');
    const got = await waitN(B.page, 3, 15000).then(() => true).catch(() => false);
    check(got, 'r2: one broker down → moves still arrive through the other one');
    const bb2 = await banners(B.page);
    check(!bb2.some((b) => /Нет связи|отключился/.test(b)), `r2: no disconnect banner after losing one broker (${bb2.join(' | ') || 'none'})`);
    await A.ctx.close();
    await B.ctx.close();
    mq.brokers[0] = await (await import('./mqtt-broker.mjs')).startBroker(9883);
  }

  // ------------------------------------------------------------ r3: failover mid-game
  if (run('r3')) {
    console.log('--- r3: direct first, WebRTC dies mid-game → relay');
    if (!peerServer) await startPeerServer();
    const { A, B } = await pair('r3-A', 'r3-B');
    check((await waitPath(A.page, 'direct')) && (await waitPath(B.page, 'direct')), 'r3: WebRTC works → badge «Связь: напрямую»');
    await mv(A.page, 'e2', 'e4');
    await waitN(B.page, 1);
    await mv(B.page, 'c7', 'c5');
    await waitN(A.page, 2);
    await shot(A.page, 'r3-direct');
    const seen = new Set();
    const watch = setInterval(async () => {
      for (const P of [A, B]) for (const b of await banners(P.page).catch(() => [])) seen.add(b);
    }, 300);
    await A.page.evaluate(() => window.__khodRTC.kill());
    await B.page.evaluate(() => window.__khodRTC.kill());
    await mv(A.page, 'g1', 'f3');
    const got = await waitN(B.page, 3, 15000).then(() => true).catch(() => false);
    check(got, 'r3: the move after the data channel died arrives (relay hot standby)');
    await mv(B.page, 'd7', 'd6');
    await waitN(A.page, 4, 15000).catch(() => {});
    check((await nPlies(A.page)) === 4, 'r3: game continues both ways');
    const switched = (await waitPath(A.page, 'relay', 20000)) && (await waitPath(B.page, 'relay', 20000));
    check(switched, `r3: badge switches to «через ретранслятор» (A: ${await pathOf(A.page)}, B: ${await pathOf(B.page)})`);
    await mv(A.page, 'd2', 'd4');
    await waitN(B.page, 5, 15000).catch(() => {});
    check((await nPlies(B.page)) === 5, 'r3: moves after the switch');
    clearInterval(watch);
    check(![...seen].some((b) => /Нет связи|отключился/.test(b)), `r3: no «Нет связи» / «соперник отключился» during the failover (${[...seen].join(' | ') || 'none'})`);
    await shot(A.page, 'r3-after-failover');
    await A.ctx.close();
    await B.ctx.close();
  }
} catch (e) {
  check(false, 'flow aborted: ' + e.message);
}

check(errors.length === 0, `no console errors/warnings${errors.length ? ':\n   ' + errors.join('\n   ') : ''}`);
if (netNoise.length) console.log(`   (${netNoise.length} expected network errors from servers that were down on purpose)`);
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
await browser.close();
http.close();
await stopPeerServer();
await mq.close();
process.exit(failures ? 1 : 0);
