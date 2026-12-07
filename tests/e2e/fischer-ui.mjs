// End-to-end: «Вдвоём против Фишера» (round 5 UI).
//
//   npm run build && npm run build:e2e
//   node tests/e2e/fischer-ui.mjs          (exit code 1 = a check failed; ONLY=local,tabs,relay runs a subset)
//
// The boss is made fast through the test hook `window.__khodFischerTest = { movetime, minDelayMs, script, takeoverMs }`
// (scripted boss moves are played while legal, then the real Stockfish answers with a short movetime).
//
// local  (artifact build dist/) one device: menu card → setup (names, colour) → cutscene (typed quote, skip with Enter)
//        → turn alternates between the two names → scripted boss → mate → gold win card + confetti → history
//        (mode coop-local) → «Разобрать партию»; rematch (1.5 s name card, colours swap, boss opens) → resign → loss
//        card; reduced motion (phone, dark): static intro card «Начать · 6», real engine mates the team; the profile
//        is above the board at 1400×900 and 390×844, light and dark
// tabs   (artifact build, #dev-online «две вкладки»): host + guest (desktop + phone) create / join by a coop code,
//        the cutscene shows once on both (guest skips with Esc, host with the button), turn order enforced in the UI,
//        taunt bubbles identical on both, guest reload → resume without a second cutscene, guest leaves →
//        takeover banner «Играть за двоих» → host mates alone → win card, history (mode coop), review, progress row
// relay  (web build dist-web-relay, local MQTT brokers, no PeerServer): two devices over the encrypted relay,
//        cutscene on both (Space skips), identical taunts, host closes while Fischer is to move → guest sees
//        «Фишер ждёт хозяина партии» → host returns via «Продолжить» → Fischer moves
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { serveStatic } from './static-server.mjs';
import { startBrokers } from './mqtt-broker.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/round5-ui';
mkdirSync(OUT, { recursive: true });
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
const run = (id) => !ONLY || ONLY.includes(id);
const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 844 };
const T = 25000;

let failures = 0;
const errors = [];
function check(cond, msg) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
  return cond;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' });

/** init script: fast boss + counters for cutscenes and bubbles */
const HOOK = (hook) => {
  window.__khodFischerTest = hook;
  window.__cuts = 0;
  window.__bubbles = [];
  new MutationObserver((ms) => {
    for (const m of ms)
      for (const n of m.addedNodes) {
        if (!(n instanceof HTMLElement)) continue;
        if (n.classList.contains('fi-stage')) window.__cuts++;
        if (n.classList.contains('fi-bubble')) window.__bubbles.push(`${n.dataset.q}:${n.dataset.id}:${n.dataset.text}`);
      }
  }).observe(document, { childList: true, subtree: true });
};

function watch(page, tag, noise = null) {
  page.on('console', (m) => {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    if (noise && noise.test(m.text())) return;
    errors.push(`${tag} [${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`${tag} [pageerror] ${e.message}`));
}

const F = '.screen-fischer';
const plies = (p) => p.$$eval(`${F} .moves .m[data-ply]`, (x) => x.length);
const waitPlies = (p, n, t = T) => p.waitForFunction((n) => document.querySelectorAll('.screen-fischer .moves .m[data-ply]').length >= n, n, { timeout: t });
const pillTurn = (p) => p.getAttribute(`${F} .fi-pill`, 'data-turn');
const waitTurn = (p, k, t = T) => p.waitForFunction((k) => document.querySelector('.screen-fischer .fi-pill')?.dataset.turn === k, k, { timeout: t }).then(() => true).catch(() => false);
async function mv(p, from, to) {
  await p.click(`${F} .sq[data-sq="${from}"]`);
  await p.click(`${F} .sq[data-sq="${to}"]`);
}
const shot = (p, name) => p.screenshot({ path: `${OUT}/${name}.png` }).catch(() => {});
/** the mini-profile is above the board (and both are visible) */
async function profileAbove(p) {
  return p.evaluate(() => {
    const prof = document.querySelector('.screen-fischer .fi-prof')?.getBoundingClientRect();
    const board = document.querySelector('.screen-fischer .board')?.getBoundingClientRect();
    if (!prof || !board || !prof.height || !board.height) return false;
    return prof.bottom <= board.top + 1 && Math.abs(prof.left - board.left) < 2 && prof.top >= 0;
  });
}
const stageGone = (p, t = 3000) => p.waitForSelector('.fi-stage', { state: 'detached', timeout: t }).then(() => true).catch(() => false);
const histRecs = (p) => p.evaluate(() => JSON.parse(localStorage.getItem('khod:history.v1') || '[]'));

// ====================================================================== local (artifact build)
if (run('local')) {
  const http = await serveStatic(join(ROOT, 'dist'), { port: 8821 });
  const URL = 'http://127.0.0.1:8821/a/b/';
  {
    const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'light' });
    await ctx.addInitScript(HOOK, { movetime: 150, minDelayMs: 300, script: ['f7f6', 'g7g5'] });
    const p = await ctx.newPage();
    watch(p, 'local');
    await p.goto(URL);
    await p.waitForSelector('.screen-menu:not([hidden]) .mn-boss');
    check(await p.isVisible('.mn-boss [data-act=fischer-online]'), 'menu: the «Вдвоём против Фишера» card with both entries');
    await shot(p, 'menu-desktop-light');
    await p.click('.mn-boss [data-act=fischer-local]');
    await p.waitForSelector('.fi-local [data-act=local-start]');
    check((await p.getAttribute('.fi-mode[data-mode=local]', 'aria-checked')) === 'true', 'lobby: «Вдвоём за одним устройством» preselected');
    await p.fill('.fi-n1', 'Аня');
    await p.fill('.fi-n2', 'Миша');
    await p.click('.fi-local .seg button:has-text("Белые")');
    await shot(p, 'lobby-local-desktop-light');
    await p.click('[data-act=local-start]');
    await p.waitForSelector('.fi-stage');
    await sleep(3300);
    const typed = await p.textContent('.fi-stage .qtext');
    check(/^«Я не верю/.test(typed) && typed.length < 49, `cutscene: the genuine quote is being typed («${typed}»)`);
    await sleep(2200);
    await shot(p, 'cut-5_5s-desktop');
    check(/Аня|Миша|Две|Вдвоём|Договоритесь|двадцать|садитесь/i.test(await p.getAttribute('.fi-stage .dare', 'data-dare')), 'cutscene: the challenge line (game_start)');
    await p.keyboard.press('Enter');
    check(await stageGone(p), 'Enter skips the cutscene (exit ≤ 300 ms)');
    check((await p.evaluate(() => window.__cuts)) === 1, 'cutscene shown once');
    check(await profileAbove(p), 'desktop 1400×900: Fischer profile above the board');
    check(/Персонаж по мотивам/.test(await p.textContent(`${F} .fi-disc`)), 'disclaimer in the profile');
    check((await pillTurn(p)) === 'me' && /Ходит Аня/.test(await p.textContent(`${F} .fi-pill`)), 'turn pill: «Ходит Аня»');
    await mv(p, 'e2', 'e4');
    await waitPlies(p, 2);
    await p.waitForFunction(() => /Ходит Миша/.test(document.querySelector('.screen-fischer .fi-pill')?.textContent ?? ''), null, { timeout: T });
    check(true, 'after Fischer: «Ходит Миша»');
    await p.waitForSelector(`${F} .fi-bubble`, { timeout: 6000 }).catch(() => null);
    await shot(p, 'game-local-bubble-desktop-light');
    await mv(p, 'd2', 'd4');
    await waitPlies(p, 4);
    await mv(p, 'd1', 'h5');
    await p.waitForSelector(`${F} .fi-end[data-end=win]`, { timeout: T });
    check(await p.isVisible(`${F} .fi-end .fi-trophy`), 'win card: «★ Победа над чемпионом»');
    check((await p.$$(`${F} .fi-end .fi-confetti i`)).length === 28, 'confetti (28 pieces)');
    check(/Аня и Миша — 1:0/.test(await p.textContent(`${F} .fi-end-card`)), 'win text with the names');
    await sleep(1200);
    await shot(p, 'end-win-desktop-light');
    const h1 = await histRecs(p);
    check(h1.length === 1 && h1[0].mode === 'coop-local' && h1[0].result === '1-0', 'history: one coop-local game 1-0');
    // badges on team moves only
    const badges = await p.$$eval(`${F} .moves .m[data-ply]`, (x) => x.map((e) => !!e.querySelector('.q')));
    check(badges[0] && !badges[1] && !badges[3], 'move list: badges on team moves, none on Fischer');
    // look at the board, then the side card
    await p.click(`${F} .fi-end`, { position: { x: 10, y: 10 } });
    check(!(await p.$(`${F} .fi-end`)) && (await p.isVisible(`${F} .fi-result`)), 'click on the backdrop shows the board, result stays in the side column');
    await p.click(`${F} .fi-result button:has-text("Итог")`);
    // rematch: colours swap, Fischer opens, 1.5 s name card
    await p.click(`${F} .fi-end [data-act=rematch]`);
    await p.waitForSelector('.fi-stage.rematch', { timeout: 3000 });
    check(true, 'rematch: the short name card');
    check(await stageGone(p, 4000), 'rematch card closes by itself');
    await waitPlies(p, 1);
    check((await p.getAttribute(`${F} .board`, 'data-orient')) === 'b', 'rematch: the team plays black (board flipped)');
    await waitTurn(p, 'me');
    check(/Ходит Миша/.test(await p.textContent(`${F} .fi-pill`)), 'rematch: the other player opens');
    await p.click(`${F} .fi-actions button`);
    await p.click(`${F} .fi-actions button`);
    await p.waitForSelector(`${F} .fi-end[data-end=loss]`, { timeout: T });
    check(/Миша сдал партию/.test(await p.textContent(`${F} .fi-end`)), 'resign → loss card «Миша сдал партию» (the player to move resigned; DESIGN «Аня сдала партию»)');
    await sleep(600);
    await shot(p, 'end-resign-desktop-light');
    await p.click(`${F} .fi-end [data-act=review]`);
    await p.waitForSelector('.screen-review:not([hidden])');
    check(true, '«Разобрать партию» opens the review');
    await p.click('.tab[data-tab=progress]');
    check((await p.$$('.games-tbl .fi-hist')).length === 2 && (await p.$$('.games-tbl .fi-star')).length === 1, 'progress: two Fischer games, the win with a gold ★');
    await ctx.close();
  }
  {
    // reduced motion, phone, dark: static intro card; the real engine mates the team
    const ctx = await browser.newContext({ viewport: PHONE, colorScheme: 'dark', reducedMotion: 'reduce', hasTouch: true, isMobile: true });
    await ctx.addInitScript(HOOK, { movetime: 200, minDelayMs: 200, script: ['e7e5'] });
    const p = await ctx.newPage();
    watch(p, 'local-rm');
    await p.goto(URL);
    await p.waitForSelector('.screen-menu:not([hidden]) .mn-boss');
    await shot(p, 'menu-phone-dark');
    await p.click('.mn-boss [data-act=fischer-local]');
    await p.click('.fi-local .seg button:has-text("Белые")');
    await p.click('[data-act=local-start]');
    await p.waitForSelector('.fi-stage.static');
    check(/Начать · \d/.test(await p.textContent('.fi-stage .startbtn')), 'reduced motion: static card with «Начать · N»');
    check(!(await p.$('.fi-stage .sboard')) && (await p.isVisible('.fi-stage .disc')), 'static card: no mini board, disclaimer shown');
    await shot(p, 'cut-static-phone-dark');
    await p.click('.fi-stage .startbtn');
    check(await stageGone(p), 'static card: «Начать» starts the game');
    check(await profileAbove(p), 'phone 390×844: Fischer profile strip above the board');
    await mv(p, 'f2', 'f3');
    await waitPlies(p, 2);
    await p.waitForSelector(`${F} .fi-bubble`, { timeout: 4000 }).catch(() => null);
    await shot(p, 'game-phone-dark');
    // reload mid-game → menu «Продолжить» → the same position, no intro again
    await p.reload();
    await p.waitForSelector('.mn-continue:not([hidden])', { timeout: T });
    check(/Фишер/.test(await p.textContent('.mn-continue')), 'local reload: menu «Продолжить» the Fischer game');
    await p.click('.mn-continue .btn-primary');
    await waitPlies(p, 2);
    check((await p.evaluate(() => window.__cuts)) === 0 && (await waitTurn(p, 'me')), 'local reload: game resumed (2 plies, team to move), no intro');
    await mv(p, 'g2', 'g4');
    await p.waitForSelector(`${F} .fi-end[data-end=loss]`, { timeout: T });
    check(/Мат · 2-й ход/i.test(await p.textContent(`${F} .fi-end`)), 'loss card: «Мат · 2-й ход»');
    check(!(await p.$(`${F} .fi-confetti`)), 'no confetti under reduced motion');
    await shot(p, 'end-loss-phone-dark');
    await ctx.close();
  }
  http.close?.();
}

// ====================================================================== tabs (artifact build, #dev-online)
if (run('tabs')) {
  const http = await serveStatic(join(ROOT, 'dist'), { port: 8822 });
  const URL = 'http://127.0.0.1:8822/a/b/';
  const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'dark' });
  await ctx.addInitScript(HOOK, { movetime: 150, minDelayMs: 300, script: ['f7f6', 'g7g5', 'a7a6'], takeoverMs: 3000 });
  const p1 = await ctx.newPage();
  const p2 = await ctx.newPage();
  watch(p1, 'host');
  watch(p2, 'guest');
  await p2.setViewportSize(PHONE);
  async function lobby(p) {
    await p.goto(URL + '#dev-online');
    await p.waitForSelector('.screen-menu:not([hidden]) .mn-boss');
    await p.click('.mn-boss [data-act=fischer-online]');
    await p.waitForSelector('a[data-dev=tabs]', { timeout: 15000 });
    await p.click('a[data-dev=tabs]');
    await p.waitForSelector('.on-create [data-act=coop-create]', { timeout: 8000 });
  }
  await lobby(p1);
  await lobby(p2);
  await p1.fill('.on-name', 'Аня');
  await p1.click('.on-create .seg button:has-text("Белые")');
  await shot(p1, 'lobby-fischer-desktop-dark');
  await p1.click('[data-act=coop-create]');
  await p1.waitForSelector('.on-code[data-coop]');
  const code = await p1.getAttribute('.on-code', 'data-code');
  await shot(p1, 'lobby-code-desktop-dark');
  await p2.fill('.on-name', 'Миша');
  await p2.fill('.on-codein', code.toUpperCase());
  await shot(p2, 'lobby-join-phone-dark');
  await p2.keyboard.press('Enter');
  const both = await Promise.all([p1, p2].map((p) => p.waitForSelector('.fi-stage', { timeout: T }).then(() => true).catch(() => false)));
  check(both.every(Boolean), 'cutscene starts on both after the guest joins');
  await sleep(1500);
  await p2.keyboard.press('Escape');
  check(await stageGone(p2), 'guest: Esc skips');
  await sleep(3400);
  await shot(p1, 'cut-4_9s-desktop-dark');
  await p1.click('.fi-stage .skip');
  check(await stageGone(p1), 'host: «Пропустить» button skips');
  check((await p1.evaluate(() => window.__cuts)) === 1 && (await p2.evaluate(() => window.__cuts)) === 1, 'cutscene shown exactly once on both');
  check(await profileAbove(p1), 'host desktop: profile above the board');
  check(await profileAbove(p2), 'guest phone: profile above the board');
  check((await pillTurn(p1)) === 'me' && (await pillTurn(p2)) === 'partner', 'turn: host «Ваш ход», guest «Ходит Аня»');
  check(/Ходит Аня/.test(await p2.textContent(`${F} .fi-mates`)) || /Ходит сейчас/.test(await p2.textContent(`${F} .fi-mates`)), 'guest team card: Аня to move');
  // the guest cannot move in the host's slot
  await mv(p2, 'e2', 'e4');
  await sleep(400);
  check((await plies(p1)) === 0 && (await plies(p2)) === 0, 'turn order: guest cannot move in the host slot');
  check(await p2.$eval(`${F} .board`, (b) => b.classList.contains('locked')), 'guest board locked (not-allowed cursor)');
  await mv(p1, 'e2', 'e4');
  await waitPlies(p2, 2);
  check(await waitTurn(p2, 'me'), 'after Fischer: guest «Ваш ход»');
  check((await pillTurn(p1)) === 'partner', 'host waits for Миша');
  await sleep(500);
  await shot(p2, 'game-guest-phone-dark');
  await mv(p1, 'd2', 'd4');
  await sleep(300);
  check((await plies(p1)) === 2, 'host cannot move in the guest slot');
  await mv(p2, 'a2', 'a3');
  await waitPlies(p1, 4);
  await waitPlies(p2, 4);
  await sleep(1800);
  const b1 = await p1.evaluate(() => window.__bubbles);
  const b2 = await p2.evaluate(() => window.__bubbles);
  check(b1.length >= 1 && JSON.stringify(b1) === JSON.stringify(b2), `taunt bubbles identical on both (${b1.length}: ${b1.map((x) => x.split(':')[1]).join(', ')})`);
  check(!b1.some((x) => x.includes('q-war')), 'no attributed quote');
  await shot(p1, 'game-host-desktop-dark');
  // guest reload → resume, no second cutscene
  await p2.reload();
  await p2.waitForSelector('.screen-menu:not([hidden])');
  await p2.click('.mn-tile[data-tile=online]');
  await p2.waitForSelector('a[data-dev=tabs]', { timeout: 15000 });
  await p2.click('a[data-dev=tabs]');
  await p2.waitForSelector('[data-act=coop-resume]', { timeout: 8000 });
  await p2.click('[data-act=coop-resume]');
  await waitPlies(p2, 4);
  await sleep(800);
  check((await plies(p2)) === 4 && (await p2.evaluate(() => window.__cuts)) === 0, 'guest reload: the game resumes, no second cutscene');
  check(await waitTurn(p2, 'partner'), 'guest after reload: host to move');
  await mv(p1, 'h2', 'h3');
  await waitPlies(p2, 6);
  check(await waitTurn(p2, 'me'), 'guest to move again');
  // the guest leaves for good → takeover
  await p2.close();
  const tk = await p1.waitForSelector(`${F} [data-act=takeover]`, { timeout: 30000 }).then(() => true).catch(() => false);
  check(tk, 'host: «Играть за двоих» after the partner is gone > takeoverMs');
  check(/не в сети/.test(await p1.textContent(`${F} .on-banners`)), 'takeover banner: partner offline time');
  await shot(p1, 'takeover-desktop-dark');
  await p1.click(`${F} [data-act=takeover]`);
  check(await waitTurn(p1, 'me'), 'after takeover the host plays the guest slot');
  await mv(p1, 'd1', 'h5');
  await p1.waitForSelector(`${F} .fi-end[data-end=win]`, { timeout: T });
  check(true, 'host mates alone → win card');
  check(await p1.$eval(`${F} .fi-end [data-act=rematch]`, (b) => b.disabled), 'rematch disabled while the partner is offline');
  await sleep(1500);
  await shot(p1, 'end-win-desktop-dark');
  const h = await histRecs(p1);
  check(h.some((r) => r.mode === 'coop' && r.result === '1-0' && /Аня и Миша/.test(r.pgn)), 'history: coop game 1-0 «Аня и Миша»');
  await p1.click(`${F} .fi-end [data-act=review]`);
  await p1.waitForSelector('.screen-review:not([hidden])');
  check(true, 'review opens from the end card');
  await ctx.close();
  http.close?.();
}

// ====================================================================== relay (web build, local brokers)
if (run('relay')) {
  const DIST = process.env.DIST || join(ROOT, 'dist-web-relay');
  const http = await serveStatic(DIST, { port: 8823 });
  const mq = await startBrokers([9883, 9884]);
  const URL = 'http://127.0.0.1:8823/a/b/';
  const NOISE = /WebSocket connection to 'ws:\/\/127\.0\.0\.1:(9000|9883|9884)|ERR_CONNECTION_REFUSED|Failed to load resource/;
  async function device(tag, hook, viewport = DESKTOP, scheme = 'light') {
    const ctx = await browser.newContext({ viewport, colorScheme: scheme });
    await ctx.addInitScript(HOOK, hook);
    const page = await ctx.newPage();
    watch(page, tag, NOISE);
    await page.goto(URL);
    await page.waitForSelector('.screen-menu:not([hidden])');
    return { ctx, page };
  }
  const A = await device('relay-host', { movetime: 150, minDelayMs: 2500, script: ['f7f6', 'g7g5', 'a7a6'] });
  const B = await device('relay-guest', { movetime: 150, minDelayMs: 300 }, PHONE, 'light');
  await A.page.click('.mn-boss [data-act=fischer-online]');
  await A.page.waitForSelector('[data-act=coop-create]', { timeout: T });
  await A.page.fill('.on-name', 'Аня');
  await A.page.click('.on-create .seg button:has-text("Белые")');
  await A.page.click('[data-act=coop-create]');
  const okCode = await A.page.waitForSelector('.on-code[data-coop]', { timeout: T }).then(() => true).catch(() => false);
  check(okCode, 'relay: coop game created (code shown)');
  const code = await A.page.getAttribute('.on-code', 'data-code');
  await B.page.click('.mn-tile[data-tile=online]');
  await B.page.waitForSelector('.on-codein', { timeout: T });
  await B.page.fill('.on-name', 'Миша');
  await B.page.fill('.on-codein', code);
  await B.page.click('.on-join .btn-primary');
  const both = await Promise.all([A, B].map((P) => P.page.waitForSelector('.fi-stage', { timeout: 40000 }).then(() => true).catch(() => false)));
  check(both.every(Boolean), 'relay: the guest typed the code in the ordinary join field → cutscene on both');
  await sleep(1300);
  for (const P of [A, B]) await P.page.keyboard.press(' ');
  check((await stageGone(A.page)) && (await stageGone(B.page)), 'relay: Space skips');
  check(await profileAbove(B.page), 'relay guest (phone, light): profile above the board');
  await mv(A.page, 'e2', 'e4');
  await waitPlies(B.page, 2, 40000);
  await mv(B.page, 'a2', 'a3');
  await waitPlies(A.page, 4, 40000);
  await waitPlies(B.page, 4, 40000);
  await sleep(1500);
  const b1 = await A.page.evaluate(() => window.__bubbles);
  const b2 = await B.page.evaluate(() => window.__bubbles);
  check(b1.length >= 1 && JSON.stringify(b1) === JSON.stringify(b2), `relay: identical taunts (${b1.length})`);
  const path = await A.page.getAttribute(`${F} .on-path`, 'data-path').catch(() => null);
  check(path === 'relay', `relay: path badge «через ретранслятор» (${path})`);
  await shot(B.page, 'relay-guest-phone-light');
  // the host moves and leaves while Fischer (computed by the host) is still thinking
  await mv(A.page, 'h2', 'h3');
  await waitPlies(B.page, 5, 40000);
  await A.page.close();
  const bw = await B.page.waitForSelector(`${F} [data-banner=boss-waiting]`, { timeout: 40000 }).then(() => true).catch(() => false);
  check(bw, 'guest: «Фишер ждёт хозяина партии» while the host is away');
  check(/Фишер ждёт хозяина партии/.test(await B.page.textContent(`${F} .fi-prof`)), 'profile status: «Фишер ждёт хозяина партии»');
  await shot(B.page, 'boss-waiting-phone-light');
  // the host comes back through the menu's «Продолжить»
  const A2 = await A.ctx.newPage();
  watch(A2, 'relay-host2', NOISE);
  await A2.goto(URL);
  await A2.waitForSelector('.mn-continue:not([hidden])', { timeout: T });
  check(/Фишер/.test(await A2.textContent('.mn-continue')), 'host menu: «Продолжить» the Fischer game');
  await A2.click('.mn-continue .btn-primary');
  await waitPlies(A2, 5, 40000);
  await waitPlies(B.page, 6, 60000);
  check(await waitTurn(B.page, 'me'), 'host back → Fischer moved → guest to move');
  check(!(await B.page.$(`${F} [data-banner=boss-waiting]`)), 'boss-waiting banner gone');
  check((await A2.evaluate(() => window.__cuts)) === 0, 'host resume: no cutscene');
  await A.ctx.close();
  await B.ctx.close();
  await mq.close?.();
  http.close?.();
}

check(errors.length === 0, `no console errors/warnings${errors.length ? ':\n   ' + errors.join('\n   ') : ''}`);
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
await browser.close();
process.exit(failures ? 1 : 0);
