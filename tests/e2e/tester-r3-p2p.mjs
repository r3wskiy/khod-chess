// Tester, round 3 — P2P online play (room-p2p.ts) over real WebRTC between separate Chromium contexts, local PeerServer.
//
//   VITE_PEER_HOST=127.0.0.1 VITE_PEER_PORT=9000 npx vite build --mode web --outDir dist-web-local
//   npm run build            (the artifact build is checked for PeerJS / SW / manifest code)
//   node tests/e2e/tester-r3-p2p.mjs        (exit code 1 = a check failed; ONLY=g1,g2,… runs a subset)
//
// g1  host + guest + spectator; a malicious peer (raw PeerJS client in a page) connecting straight to the hub:
//     messages before the handshake, impersonating the guest's public key, replayed proof, a member forging and
//     replaying the guest's presence, oversized (binary serialization, 1 MB) and flooding messages, a presence just
//     under the 16 KiB limit that the hub cannot relay (BUG-027), unauthenticated links kept alive with `hb` that
//     fill the 32 slots (BUG-028)
// g2  30 rapid plies; signalling server down mid-game (moves still flow over the data channel); back up → reload;
//     Russian error when the server is down at create/join
// g3  host leaves for good: the guest's status and the host's clock / win on time (BUG-026)
// g4  guest leaves for good: host sees «Соперник отключился» and wins on time
// g5  slow network («Slow 3G» on HTTP/WebSocket + 250 ± 100 ms app-level latency each way on the data channel): join, moves, no false «отключился»
// g6  code collision: the generated code is already registered → a new code is drawn
// art the artifact build (dist/) has no PeerJS / service worker / manifest
import { mkdirSync, writeFileSync, copyFileSync, readFileSync, readdirSync } from 'node:fs';
import { join as pjoin, dirname } from "node:path";
import { fileURLToPath } from 'node:url';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { serveStatic } from './static-server.mjs';

const ROOT = pjoin(dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = process.env.DIST || pjoin(ROOT, 'dist-web-local');
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/tester-round3';
const PORT = 8797;
const APP = `http://127.0.0.1:${PORT}/a/b/`;
const EVIL_PORT = 8798;
const EVIL = `http://127.0.0.1:${EVIL_PORT}/e/`;
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
const run = (k) => !ONLY || ONLY.includes(k);
const T = 20000;

let failures = 0;
const errors = [];
function check(cond, msg) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
  return cond;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ signalling server that can be stopped / restarted
const { PeerServer } = await import(pjoin(ROOT, 'node_modules/peer/dist/module.mjs'));
let signal = null;
function startSignal() {
  return new Promise((resolve) => {
    const sockets = new Set();
    PeerServer({ host: '127.0.0.1', port: 9000, path: '/' }, (server) => {
      server.on('connection', (s) => {
        sockets.add(s);
        s.on('close', () => sockets.delete(s));
      });
      signal = {
        stop: () =>
          new Promise((r) => {
            server.close(() => r());
            for (const s of sockets) s.destroy();
          }),
      };
      resolve(signal);
    });
  });
}
await startSignal();

// ------------------------------------------------------------------ the malicious client page
const EVIL_DIR = '/tmp/khod-r3-evil';
mkdirSync(EVIL_DIR, { recursive: true });
copyFileSync(pjoin(ROOT, 'node_modules/peerjs/dist/peerjs.min.js'), pjoin(EVIL_DIR, 'peerjs.min.js'));
writeFileSync(
  pjoin(EVIL_DIR, 'index.html'),
  `<!doctype html><meta charset=utf-8><title>evil</title><script src="peerjs.min.js"></script><script>
const enc = new TextEncoder();
const b64url = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
const rnd = (n = 16) => b64url(crypto.getRandomValues(new Uint8Array(n)));
window.evil = {
  peer: null, conns: [],
  init(id) {
    return new Promise((res, rej) => {
      const p = new peerjs.Peer(id, { host: '127.0.0.1', port: 9000, path: '/', secure: false, debug: 0, config: { iceServers: [] } });
      p.on('open', () => res(true));
      p.on('error', (e) => rej(new Error(e.type)));
      this.peer = p;
    });
  },
  connect(hub, serialization = 'json') {
    const c = this.peer.connect(hub, { reliable: true, serialization });
    const st = { c, rx: [], open: false, closed: false, errors: [] };
    c.on('open', () => (st.open = true));
    c.on('data', (d) => st.rx.push(d));
    c.on('close', () => (st.closed = true));
    c.on('error', (e) => st.errors.push(String(e && (e.type || e.message))));
    this.conns.push(st);
    return this.conns.length - 1;
  },
  async waitOpen(i, ms = 15000) {
    const t = Date.now();
    while (!this.conns[i].open && !this.conns[i].closed && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 50));
    return this.conns[i].open && !this.conns[i].closed;
  },
  async waitMsg(i, pred, ms = 8000) {
    const t = Date.now();
    for (;;) {
      const m = this.conns[i].rx.find(pred);
      if (m) return m;
      if (Date.now() - t > ms || this.conns[i].closed) return null;
      await new Promise((r) => setTimeout(r, 30));
    }
  },
  send(i, m) { try { this.conns[i].c.send(m); return true; } catch (e) { return String(e); } },
  state(i) { const s = this.conns[i]; return { open: s.open, closed: s.closed, rx: s.rx.length, errors: s.errors }; },
  async newKey() {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    return { kp, pub: b64url(await crypto.subtle.exportKey('spki', kp.publicKey)) };
  },
  /** full challenge–response with a fresh key → an authenticated member */
  async handshake(i, room) {
    const k = await this.newKey();
    const hi = await this.waitMsg(i, (m) => m && m.t === 'hi');
    if (!hi) return 'no hi';
    this.send(i, { t: 'hi', v: 1, room, pub: k.pub, ch: rnd() });
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k.kp.privateKey, enc.encode('khod-p2p/1|' + room + '|' + hi.ch + '|' + hi.pub));
    this.send(i, { t: 'proof', sig: b64url(sig) });
    const own = await this.waitMsg(i, (m) => m && (m.t === 'own' || m.t === 'rel'), 8000);
    return own ? 'ok' : 'no own';
  },
  rnd,
};
</script>`,
);

// ------------------------------------------------------------------ http + browser
const http = await serveStatic(DIST, { port: PORT });
const evilHttp = await serveStatic(EVIL_DIR, { port: EVIL_PORT, prefix: '/e/' });
const browser = await chromium.launch({
  executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
});

/** init script: record own outgoing data-channel messages (to learn the guest's public key from its `hi`) */
const RECORD_SENDS = () => {
  const orig = RTCDataChannel.prototype.send;
  window.__sent = [];
  RTCDataChannel.prototype.send = function (d) {
    try {
      const s = typeof d === 'string' ? d : new TextDecoder().decode(d instanceof ArrayBuffer ? d : d.buffer ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array());
      if (s.startsWith('{"t":"hi"') || s.startsWith('{"t":"proof"')) window.__sent.push(s);
    } catch {}
    return orig.call(this, d);
  };
};
/** init script: app-level latency on every outgoing data-channel message (order kept) */
const LATENCY = ([base, jitter]) => {
  const orig = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function (d) {
    const ch = this;
    const copy = d instanceof ArrayBuffer ? d.slice(0) : ArrayBuffer.isView(d) ? new Uint8Array(d) : d;
    ch.__q = (ch.__q || Promise.resolve())
      .then(() => new Promise((r) => setTimeout(r, base + (Math.random() * 2 - 1) * jitter)))
      .then(() => {
        try {
          if (ch.readyState === 'open') orig.call(ch, copy);
        } catch {}
      });
  };
};

async function device(tag, { clock = false, record = false, latency = null, throttle = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  if (clock) await ctx.clock.install();
  if (record) await ctx.addInitScript(RECORD_SENDS);
  if (latency) await ctx.addInitScript(LATENCY, latency);
  const page = await ctx.newPage();
  if (throttle) {
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 400, downloadThroughput: 50_000, uploadThroughput: 50_000 /* DevTools «Slow 3G» */ });
  }
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') errors.push(`${tag} [${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`${tag} [pageerror] ${e.message}`));
  await page.goto(APP);
  await page.waitForSelector('.screen-menu:not([hidden])', { timeout: 60000 });
  return { ctx, page, tag };
}
async function evilPage() {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(EVIL + 'index.html');
  await page.waitForFunction(() => !!window.evil);
  return { ctx, page };
}

const G = '.on-game';
const nPlies = (page) => page.$$eval(`${G} .moves .m[data-ply]`, (x) => x.length);
const sanList = (page) => page.$$eval(`${G} .moves .m[data-ply]`, (x) => x.map((e) => e.textContent.trim()));
const waitN = (page, n, t = T) => page.waitForFunction((n) => document.querySelectorAll('.on-game .moves .m[data-ply]').length >= n, n, { timeout: t }).then(() => true).catch(() => false);
const banners = (page) => page.$$eval(`${G} .on-banner`, (x) => x.map((e) => e.textContent.replace(/\s+/g, ' ').trim())).catch(() => []);
const shot = (page, name) => page.screenshot({ path: `${OUT}/p2p-${name}.png` }).catch(() => {});
async function openOnline(page) {
  await page.click('.logo');
  await page.click('.mn-tile[data-tile=online]');
  await page.waitForSelector('.on-create .btn-primary', { timeout: 8000 });
}
async function create(P, name, { color = 'Белые', time = 'Без часов' } = {}) {
  await openOnline(P.page);
  await P.page.fill('.on-name', name);
  await P.page.dispatchEvent('.on-name', 'change');
  await P.page.click(`.on-create .seg button:has-text("${color}")`);
  await P.page.click(`.on-create .seg button:has-text("${time}")`);
  await P.page.click('.on-create .btn-primary');
  const el = await P.page.waitForSelector('.on-code', { timeout: 30000 }).catch(() => null);
  return el ? P.page.getAttribute('.on-code', 'data-code') : null;
}
async function join(P, code, name = '') {
  await openOnline(P.page);
  if (name) await P.page.fill('.on-name', name);
  await P.page.fill('.on-codein', code);
  await P.page.click('.on-join .btn-primary');
  const ok = await P.page.waitForSelector(`${G}:not([hidden])`, { timeout: 30000 }).then(() => true).catch(() => false);
  if (!ok) console.log(`   ${P.tag} join panel: ${(await P.page.textContent('.on-join').catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)}`);
  return ok;
}
async function mv(page, from, to) {
  await page.click(`${G} .sq[data-sq="${from}"]`);
  await page.click(`${G} .sq[data-sq="${to}"]`);
}
const RUY = 'e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7 f1e1 b7b5 a4b3 d7d6 c2c3 e8g8 h2h3 c6b8 d2d4 b8d7 c3c4 c7c6 c4b5 a6b5 b1c3 c8b7 c1g5 b5b4 c3b1 h7h6'.split(' ');
const all = [];

try {
  // ================================================================== art: the artifact build
  if (run('art')) {
    const files = readdirSync(pjoin(ROOT, 'dist/assets')).map((f) => pjoin(ROOT, 'dist/assets', f));
    const text = files.map((f) => readFileSync(f, 'utf8')).join('\n') + readFileSync(pjoin(ROOT, 'dist/index.html'), 'utf8');
    check(!/peerjs|0\.peerjs\.com|RTCPeerConnection|khod-p2p/.test(text), 'artifact dist/: no PeerJS / WebRTC code');
    check(!/serviceWorker|manifest\.webmanifest|sw\.js/.test(text), 'artifact dist/: no service worker / manifest');
    check(/use\(['"`]room['"`]\)|['"`]room['"`]/.test(text), 'artifact dist/: uses the platform room capability');
    check(readdirSync(pjoin(ROOT, 'dist/assets')).filter((f) => f.endsWith('.js')).length === 1, 'artifact dist/: one JS chunk (no lazy P2P chunk)');
  }

  // ================================================================== g1: malicious peer
  if (run('g1')) {
    console.log('--- g1: host + guest + spectator + malicious peer');
    const A = await device('g1-host');
    const B = await device('g1-guest', { record: true });
    const C = await device('g1-spec');
    all.push(A, B, C);
    const code = await create(A, 'Аня');
    check(!!code, `g1: code ${code}`);
    const room = 'g-' + code;
    const hub = 'khod-' + code;
    check(await join(B, code, 'Борис'), 'g1: guest joined');
    check(await join(C, code), 'g1: spectator joined');
    await mv(A.page, 'e2', 'e4');
    await waitN(B.page, 1);
    await mv(B.page, 'e7', 'e5');
    check((await waitN(A.page, 2)) && (await waitN(C.page, 2)), 'g1: 2 plies everywhere');
    const guestHi = JSON.parse((await B.page.evaluate(() => window.__sent.find((s) => s.startsWith('{"t":"hi"')))) || 'null');
    const guestProof = JSON.parse((await B.page.evaluate(() => window.__sent.find((s) => s.startsWith('{"t":"proof"')))) || 'null');
    check(!!guestHi?.pub && !!guestProof?.sig, 'g1: captured the guest\'s public key and a proof it sent');

    const E = await evilPage();
    all.push(E);
    await E.page.evaluate((id) => evil.init(id), `${hub}-evil1`);
    // (a) messages before the handshake
    const c0 = await E.page.evaluate((hub) => evil.connect(hub), hub);
    check(await E.page.evaluate((i) => evil.waitOpen(i), c0), 'g1: raw PeerJS client opened a data connection to the hub');
    await E.page.evaluate(([i]) => {
      evil.send(i, { t: 'p', presence: { role: 'guest', name: 'Злодей', moves: [] }, at: Date.now() });
      evil.send(i, { t: 'own', presence: { x: 1 }, at: Date.now() });
      evil.send(i, { t: 'rel', peer: 'kAAAAAAAAAAAAAAAAAAAAAA', presence: { x: 1 }, at: Date.now() });
      evil.send(i, { t: 'gone', peer: 'kAAAAAAAAAAAAAAAAAAAAAA' });
      evil.send(i, 'string');
      evil.send(i, [1, 2, 3]);
      evil.send(i, null);
    }, [c0]);
    await sleep(1500);
    const pe = errors.filter((e) => e.startsWith('g1-host [pageerror]'));
    check(pe.length === 0, `BUG-030: a JSON \`null\` / junk from a peer before the handshake raises no uncaught error in the host page (${pe.join('; ') || 'none'})`);
    const rx0 = await E.page.evaluate((i) => evil.conns[i].rx.map((m) => m && m.t), c0);
    check(!rx0.includes('own') && !rx0.includes('rel'), `g1: nothing but the handshake is answered before it (${rx0.join(',')})`);
    // (b) impersonating the guest: its public key, then a garbage proof and the guest's replayed proof
    const c1 = await E.page.evaluate((hub) => evil.connect(hub), hub);
    await E.page.evaluate((i) => evil.waitOpen(i), c1);
    await E.page.evaluate(([i, room, pub, sig]) => {
      evil.send(i, { t: 'hi', v: 1, room, pub, ch: evil.rnd() });
      evil.send(i, { t: 'proof', sig });
    }, [c1, room, guestHi.pub, guestProof.sig]);
    const c2 = await E.page.evaluate((hub) => evil.connect(hub), hub);
    await E.page.evaluate((i) => evil.waitOpen(i), c2);
    await E.page.evaluate(([i, room, pub]) => {
      evil.send(i, { t: 'hi', v: 1, room, pub, ch: evil.rnd() });
      evil.send(i, { t: 'proof', sig: evil.rnd(64) });
    }, [c2, room, guestHi.pub]);
    await sleep(2500);
    const st1 = await E.page.evaluate(([a, b]) => [evil.state(a), evil.state(b), evil.conns[a].rx.map((m) => m && m.t), evil.conns[b].rx.map((m) => m && m.t)], [c1, c2]);
    check(st1[0].closed && st1[1].closed, `g1: impersonation of the guest's key (replayed / forged proof) → hub closes the link (${JSON.stringify(st1)})`);
    check(!st1[2].includes('own') && !st1[3].includes('own'), 'g1: impostor never receives the game');
    await mv(A.page, 'g1', 'f3');
    check(await waitN(B.page, 3), 'g1: the real guest is still connected and gets the next move');
    await E.page.evaluate((i) => evil.conns[i].c.close(), c0);

    // (c) an authenticated member (own key) forging / replaying the guest's presence
    const c3 = await E.page.evaluate((hub) => evil.connect(hub), hub);
    await E.page.evaluate((i) => evil.waitOpen(i), c3);
    const hs = await E.page.evaluate(([i, room]) => evil.handshake(i, room), [c3, room]);
    check(hs === 'ok', `g1: a member with its own key completes the handshake (${hs})`);
    await sleep(500);
    const relGuest = await E.page.evaluate((i) => {
      const rels = evil.conns[i].rx.filter((m) => m && m.t === 'rel');
      return rels.length ? rels[rels.length - 1] : null;
    }, c3);
    check(!!relGuest, 'g1: the hub relays other members\' presence to the new member');
    if (relGuest) {
      await E.page.evaluate(([i, p]) => {
        evil.send(i, { t: 'p', presence: p.presence, at: Date.now() }); // impostor: copy of the guest/spectator presence
        const bad = JSON.parse(JSON.stringify(p.presence));
        for (const k of Object.keys(bad)) if (typeof bad[k] === 'number') bad[k] = 0;
        evil.send(i, { t: 'p', presence: bad, at: Date.now() + 1 });
        evil.send(i, { t: 'rel', peer: p.peer, presence: bad, at: Date.now() + 2 }); // clients may not send rel
        evil.send(i, { t: 'gone', peer: p.peer });
      }, [c3, relGuest]);
    }
    await sleep(2500);
    check((await A.page.textContent(`${G} .on-opp`)).includes('Борис'), 'g1: host still plays Борис after the forged presences');
    check(!(await banners(A.page)).some((b) => /отключился|Победа|Поражение/.test(b)) && !(await banners(B.page)).some((b) => /отключился|Победа|Поражение|Нет связи/.test(b)), `g1: no false result / disconnect (host: ${await banners(A.page)} | guest: ${await banners(B.page)})`);
    await mv(B.page, 'b8', 'c6');
    check((await waitN(A.page, 4)) && (await waitN(C.page, 4)), 'g1: game continues for host and spectator');

    // (d) oversized: a binary-serialised connection (PeerJS chunks it) carrying 1 MB
    const c4 = await E.page.evaluate((hub) => evil.connect(hub, 'binary'), hub);
    await E.page.evaluate((i) => evil.waitOpen(i), c4);
    const hs4 = await E.page.evaluate(([i, room]) => evil.handshake(i, room), [c4, room]);
    const big = await E.page.evaluate((i) => {
      const r = evil.send(i, { t: 'p', presence: { junk: 'x'.repeat(1_000_000) }, at: Date.now() });
      evil.send(i, { t: 'p', presence: { buf: new ArrayBuffer(64), nested: { a: [new Uint8Array(4)] } }, at: Date.now() + 5 });
      return r;
    }, c4);
    await sleep(3000);
    check(hs4 === 'ok' && big === true, `g1: 1 MB message sent over a binary connection (${hs4}, ${big})`);
    await mv(A.page, 'f1', 'b5');
    check((await waitN(B.page, 5, 8000)) && (await waitN(C.page, 5, 8000)), 'g1: after the 1 MB / ArrayBuffer messages the game continues');

    // (e) flood: 3000 presence updates in a burst
    // baseline latency of a guest move
    const tB = Date.now();
    await mv(B.page, 'a7', 'a6');
    await waitN(A.page, 6, 15000);
    const base = Date.now() - tB;
    await mv(A.page, 'b5', 'a4');
    await waitN(B.page, 7, 15000);
    await E.page.evaluate((i) => {
      for (let k = 0; k < 3000; k++) evil.send(i, { t: 'p', presence: { n: k, pad: 'y'.repeat(200) }, at: Date.now() + k });
    }, c3);
    const tF = Date.now();
    await mv(B.page, 'g8', 'f6');
    const fl = await waitN(A.page, 8, 20000);
    const lag = Date.now() - tF;
    check(fl && lag < 2000, `BUG-029: during a 3000-message presence flood from one member the host gets the guest's move within 2 s (${lag} ms; without flood ${base} ms)`);
    check(await waitN(C.page, 8, 20000), 'g1: spectator gets it too');
    await sleep(1500);
    check(!(await banners(B.page)).some((b) => /Нет связи|отключился/.test(b)), `g1: no disconnect banners after the flood (${await banners(B.page)})`);

    // (f) BUG-027: a presence the hub accepts (≤ 16 KiB chars) but cannot relay (PeerJS JSON MTU 16300 bytes)
    const sz = await E.page.evaluate((i) => {
      const pad = 16240 - JSON.stringify({ junk: '' }).length;
      const presence = { junk: 'z'.repeat(pad) };
      evil.send(i, { t: 'p', presence, at: Date.now() + 10000 });
      return JSON.stringify(presence).length;
    }, c3);
    console.log(`   sent a ${sz}-char presence`);
    await sleep(6000);
    const bB = await banners(B.page);
    const bC = await banners(C.page);
    await mv(A.page, 'e1', 'g1');
    const got = (await waitN(B.page, 9, 10000)) && (await waitN(C.page, 9, 4000));
    if (!got) {
      await shot(B.page, 'BUG-027-guest-cut-off');
      await shot(A.page, 'BUG-027-host');
    }
    check(got && !bB.some((b) => /Нет связи/.test(b)), `BUG-027: a ${sz}-char presence from one member does not cut the guest and spectator off the hub (guest: ${bB} | spectator: ${bC})`);
    await E.page.evaluate(() => {
      for (const s of evil.conns) s.c.close();
    });
    await sleep(4000);
    // after the malicious member left, everyone is back
    await mv(B.page, 'f8', 'e7');
    check(await waitN(A.page, 10, 25000), 'g1: after the malicious member left, the guest reconnects and the game goes on');

    // (g) BUG-028: unauthenticated links kept alive with bare `hb` fill all 32 slots for good
    await E.page.evaluate((hub) => {
      evil.holding = [];
      evil.keep = setInterval(() => {
        for (const i of evil.holding) if (evil.conns[i].open && !evil.conns[i].closed) evil.send(i, { t: 'hb' });
        // refill freed slots at once
        const live = evil.holding.filter((i) => !evil.conns[i].closed).length;
        for (let k = live; k < 34; k++) evil.holding.push(evil.connect(hub));
      }, 500);
    }, hub);
    await sleep(25000); // > 15 s «unauthenticated links dropped after 15 s»
    const held = await E.page.evaluate(() => evil.holding.filter((i) => evil.conns[i].open && !evil.conns[i].closed && evil.conns[i].rx.some((m) => m && m.t === 'hi')).length);
    console.log(`   ${held} unauthenticated links still open after 25 s`);
    const D = await device('g1-late-spectator');
    all.push(D);
    const dJoined = await join(D, code);
    await D.page.waitForTimeout(3000);
    const dPlies = dJoined ? await nPlies(D.page) : 0;
    if (dPlies < 10) await shot(D.page, 'BUG-028-locked-out');
    check(held <= 2, `BUG-028: unauthenticated links that only send hb are dropped after 15 s (${held} still open)`);
    check(dPlies >= 10, `BUG-028: a new spectator can still join while a peer holds unauthenticated links (sees ${dPlies} plies)`);
    await B.page.reload();
    await B.page.waitForSelector('.screen-menu:not([hidden])');
    const cont = await B.page.waitForSelector('.mn-continue:not([hidden]) .btn-primary', { timeout: 5000 }).catch(() => null);
    if (cont) await cont.click();
    const back = await waitN(B.page, 10, 25000);
    check(back, 'BUG-028: the reloaded guest gets back into its game while the slots are being held');
    await E.page.evaluate(() => {
      clearInterval(evil.keep);
      for (const s of evil.conns) s.c.close();
      evil.peer.destroy();
    });
    for (const P of [A, B, C, D, E]) await P.ctx.close();
  }

  // ================================================================== g2: rapid moves, signalling down mid-game
  if (run('g2')) {
    console.log('--- g2: rapid moves, signalling server down mid-game');
    const A = await device('g2-host');
    const B = await device('g2-guest');
    const code = await create(A, 'Хост');
    check(await join(B, code, 'Гость'), 'g2: joined');
    const t0 = Date.now();
    let ok = true;
    for (let i = 0; i < RUY.length; i++) {
      const P = i % 2 === 0 ? A : B;
      const Q = i % 2 === 0 ? B : A;
      if (!(await waitN(P.page, i, 10000))) {
        ok = false;
        break;
      }
      await mv(P.page, RUY[i].slice(0, 2), RUY[i].slice(2, 4));
    }
    ok = ok && (await waitN(A.page, 30, 10000)) && (await waitN(B.page, 30, 10000));
    const sa = await sanList(A.page);
    const sb = await sanList(B.page);
    check(ok && sa.length === 30 && JSON.stringify(sa) === JSON.stringify(sb), `g2: 30 rapid plies in ${Date.now() - t0} ms, identical move lists (${sa.length}/${sb.length})`);

    // signalling server goes away
    await signal.stop();
    await sleep(3000);
    await mv(A.page, 'g5', 'f6');
    const m1 = await waitN(B.page, 31, 8000);
    await mv(B.page, 'e7', 'f6');
    const m2 = await waitN(A.page, 32, 8000);
    check(m1 && m2, 'g2: signalling server down → moves still flow over the open data channel');
    await sleep(12000);
    const ba = await banners(A.page);
    const bb = await banners(B.page);
    check(!ba.some((b) => /Нет связи|отключился/.test(b)) && !bb.some((b) => /Нет связи|отключился/.test(b)), `g2: no disconnect banners while the data channel lives (host: ${ba} | guest: ${bb})`);
    await mv(A.page, 'b1', 'd2');
    check(await waitN(B.page, 33, 8000), 'g2: still playing 15 s after the server went down');
    await shot(B.page, 'g2-signalling-down');

    // Russian errors when the server is down
    const F = await device('g2-nosignal');
    await openOnline(F.page);
    await F.page.click('.on-create .btn-primary');
    const errEl = await F.page.waitForSelector('.screen-online .on-err:not([hidden]), .screen-online .on-issue, .screen-online [role=alert]', { timeout: 25000 }).catch(() => null);
    const errText = errEl ? (await errEl.textContent()).trim() : '';
    check(/[а-яё]/i.test(errText) && /сервер|интернет|соедин/i.test(errText), `g2: create with the server down → Russian error («${errText}»)`);
    await shot(F.page, 'g2-create-no-signalling');
    await F.page.fill('.on-codein', code);
    await F.page.click('.on-join .btn-primary');
    const jerr = await F.page
      .waitForFunction(() => {
        const e = document.querySelector('.screen-online .on-join .on-err:not([hidden]), .screen-online .on-join [role=alert]');
        return e && e.textContent.trim();
      }, null, { timeout: 25000 })
      .then((h) => h.jsonValue())
      .catch(() => '');
    check(/[а-яё]/i.test(jerr) && !/не найдена/.test(jerr), `g2: join with the server down → Russian error that is not «не найдена» («${jerr}»)`);
    await shot(F.page, 'g2-join-no-signalling');
    await F.ctx.close();

    // server back: a guest reload must work again (the hub re-registered by itself)
    await startSignal();
    await sleep(12000);
    await B.page.reload();
    await B.page.waitForSelector('.screen-menu:not([hidden])');
    const cont = await B.page.waitForSelector('.mn-continue:not([hidden]) .btn-primary', { timeout: 5000 }).catch(() => null);
    if (cont) await cont.click();
    check(await waitN(B.page, 33, 25000), 'g2: server back → the hub re-registered, the reloaded guest rejoins');
    await mv(B.page, 'f6', 'g5');
    check(await waitN(A.page, 34, 8000), 'g2: game continues after the server came back');
    await A.ctx.close();
    await B.ctx.close();
  }

  // ================================================================== g3: host leaves for good
  if (run('g3')) {
    console.log('--- g3: host leaves for good (3+2)');
    const A = await device('g3-host');
    const B = await device('g3-guest', { clock: true });
    const code = await create(A, 'Хозяин', { time: '3+2' });
    check(await join(B, code, 'Гость'), 'g3: joined');
    await mv(A.page, 'e2', 'e4');
    await waitN(B.page, 1);
    await mv(B.page, 'e7', 'e5');
    await waitN(A.page, 2);
    await A.ctx.close(); // closes the tab: pagehide → the hub is gone for good, the host's clock runs
    await sleep(12000);
    const bb = await banners(B.page);
    await shot(B.page, 'BUG-026-guest-after-host-left');
    await sleep(20000);
    const bb30 = await banners(B.page);
    console.log(`   guest banners 12 s: ${bb.join(' | ')}; 32 s: ${bb30.join(' | ')}`);
    check(bb.some((b) => /Соперник отключился/.test(b)) && !bb.some((b) => /Нет связи/.test(b)), `BUG-026: guest sees «Соперник отключился», not «Нет связи / check your internet» (${bb.join(' | ')})`);
    check(!bb30.some((b) => /блокирует/.test(b)), `BUG-026: 32 s after the host left, no «сеть блокирует прямые соединения» (${bb30.join(' | ')})`);
    await B.page.clock.fastForward('03:20');
    await sleep(2500);
    const won = await B.page.waitForSelector(`${G} .on-banner:has-text("Победа")`, { timeout: 8000 }).then(() => true).catch(() => false);
    const bb2 = await banners(B.page);
    if (!won) await shot(B.page, 'BUG-026-no-win-on-time');
    check(won, `BUG-026: the host's clock ran out while it was gone → guest wins on time (${bb2.join(' | ')})`);
    await B.ctx.close();
  }

  // ================================================================== g4: guest leaves for good
  if (run('g4')) {
    console.log('--- g4: guest leaves for good (3+2)');
    const A = await device('g4-host', { clock: true });
    const B = await device('g4-guest');
    const code = await create(A, 'Хозяин', { time: '3+2' });
    check(await join(B, code, 'Гость'), 'g4: joined');
    await mv(A.page, 'e2', 'e4');
    await waitN(B.page, 1);
    await mv(B.page, 'e7', 'e5');
    await waitN(A.page, 2);
    await mv(A.page, 'g1', 'f3');
    await waitN(B.page, 3);
    await B.ctx.close();
    await sleep(12000);
    const ba = await banners(A.page);
    check(ba.some((b) => /Соперник отключился/.test(b)), `g4: host sees «Соперник отключился» (${ba.join(' | ')})`);
    await A.page.clock.fastForward('03:20');
    const won = await A.page.waitForSelector(`${G} .on-banner:has-text("Победа")`, { timeout: 10000 }).then(() => true).catch(() => false);
    check(won, `g4: guest's clock ran out while away → host wins on time (${(await banners(A.page)).join(' | ')})`);
    await shot(A.page, 'g4-host-wins-on-time');
    await A.ctx.close();
  }

  // ================================================================== g5: slow network
  if (run('g5')) {
    console.log('--- g5: slow network');
    const LAT = process.env.LAT ? JSON.parse(process.env.LAT) : [250, 100]; // ≈ DevTools «Slow 3G» RTT on the data channel
    const THR = process.env.THR !== '0';
    const A = await device('g5-host', { latency: LAT, throttle: THR });
    const B = await device('g5-guest', { latency: LAT, throttle: THR });
    for (const P of [A, B])
      await P.page.evaluate(() => {
        window.__banners = new Set();
        new MutationObserver(() => document.querySelectorAll('.on-game .on-banner').forEach((b) => window.__banners.add(b.textContent.replace(/\s+/g, ' ').trim()))).observe(document.body, { subtree: true, childList: true, characterData: true });
      });
    const t0 = Date.now();
    const code = await create(A, 'Медленный');
    check(!!code, `g5: code over throttled signalling (${Date.now() - t0} ms)`);
    const t1 = Date.now();
    check((await join(B, code, 'Тоже')) && (await A.page.waitForSelector(`${G}:not([hidden])`, { timeout: 20000 }).then(() => true).catch(() => false)), `g5: joined over a slow link, both on the board (${Date.now() - t1} ms)`);
    let ok = true;
    for (let i = 0; i < 12; i++) {
      const P = i % 2 === 0 ? A : B;
      if (!(await waitN(P.page, i, 15000))) {
        ok = false;
        break;
      }
      await mv(P.page, RUY[i].slice(0, 2), RUY[i].slice(2, 4));
    }
    ok = ok && (await waitN(A.page, 12, 15000)) && (await waitN(B.page, 12, 15000));
    if (!ok) console.log(`   host: ${await sanList(A.page)} | guest: ${await sanList(B.page)} | banners ${await banners(A.page)} / ${await banners(B.page)}`);
    check(ok && JSON.stringify(await sanList(A.page)) === JSON.stringify(await sanList(B.page)), `g5: 12 plies over a ${LAT[0]} ± ${LAT[1]} ms link, same move list`);
    const seen = [...(await A.page.evaluate(() => [...window.__banners])), ...(await B.page.evaluate(() => [...window.__banners]))];
    check(!seen.some((b) => /отключился|Нет связи/.test(b)), `g5: no false «отключился» / «Нет связи» on a slow link (${seen.join(' | ') || 'no banners'})`);
    await shot(B.page, 'g5-slow');
    await A.ctx.close();
    await B.ctx.close();
  }

  // ================================================================== g6: code collision
  if (run('g6')) {
    console.log('--- g6: code collision');
    const E = await evilPage();
    await E.page.evaluate(() => evil.init('khod-aaaaaa')); // someone holds the code the host will draw
    const H = await device('g6-host');
    await H.page.evaluate(() => {
      const orig = crypto.getRandomValues.bind(crypto);
      window.__zero = 6; // the next 6 Uint32 draws (= the next code) are 0 → 'aaaaaa'
      crypto.getRandomValues = (a) => {
        if (a instanceof Uint32Array && a.length === 1 && window.__zero > 0) {
          window.__zero--;
          a[0] = 0;
          return a;
        }
        return orig(a);
      };
    });
    const code = await create(H, 'Коллизия');
    check((await H.page.evaluate(() => window.__zero)) === 0, 'g6: the first code drawn was «aaaaaa» (held by another peer)');
    check(!!code && code !== 'aaaaaa', `g6: a taken code is replaced by a fresh one (${code})`);
    const err = await H.page.$eval('.screen-online', (e) => e.textContent).catch(() => '');
    check(!/занят|ошибка/i.test(err), 'g6: no error shown to the host');
    const B = await device('g6-guest');
    check(await join(B, code, 'Гость'), 'g6: guest joins the new code');
    await E.page.evaluate(() => evil.peer.destroy());
    await E.ctx.close();
    await H.ctx.close();
    await B.ctx.close();
  }
} catch (e) {
  check(false, 'aborted: ' + e.stack);
}

const relevant = errors.filter((e) => !/reading '__peerData'/.test(e) /* BUG-030, reported above */).filter((e) => !/WebRTC|ICE|RTCPeerConnection|Failed to load resource: net::ERR_CONNECTION_REFUSED|websocket|WebSocket/i.test(e));
check(relevant.length === 0, `no console errors/warnings${relevant.length ? ':\n   ' + relevant.join('\n   ') : ''}`);
if (relevant.length !== errors.length) console.log(`   (${errors.length - relevant.length} transport-level console messages while the server was down / peers vanished)`);
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
await browser.close();
http.close();
evilHttp.close();
await signal?.stop();
process.exit(failures ? 1 : 0);
