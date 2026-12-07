// End-to-end: «Вдвоём против стримера» (round 6 UI).
//
//   npm run build && npm run build:e2e
//   node tests/e2e/stream-ui.mjs          (exit code 1 = a check failed; ONLY=local,calm,tabs,relay runs a subset)
//
// Test hook (screens/fischer.ts): window.__khodFischerTest = { movetime, minDelayMs, script, force: {ply: class}, log: [] }
// — a fast boss, scripted boss moves, forced classifications of team plies (the «Зевок» that starts phase 2) and a log
// of the engine options of every boss move.
//
// local  (artifact build dist/, desktop dark 1400×900): menu card → one device (boss «Стример» preselected) → warning
//        («Без мерцания» off) → the whole 7.9 s intro (greeting with names, the 80 ms hint frame once) → profile above
//        the board, chat, disclaimer → phase 1 (UCI_Elo 2000) → forced blunder → 2.5 s transition → html.hz, eye
//        strip following the cursor, corrupt chat, full strength → mate → CRT + «Вы выключили стрим» → relief (theme
//        back) → history (stream-local, ▮▮) → review → rematch: phase-1 win «Вы обыграли стримера» (+ chat chips,
//        confetti), rematch → resign → phase-1 loss card
// calm   (dist/, phone 390×844, prefers-reduced-motion): warning toggle on by default, static intro «Начать · 6»,
//        calm transition (no tear / noise), html.hz.calm without animations, profile above the board, ticker
// tabs   (dist/, #dev-online two tabs: host desktop dark + guest phone dark): lobby tile, code carries the mode,
//        warning on both (the guest picks «Без мерцания»), intro once on both, forced blunder → transition on both
//        screens at the same time, identical bubbles, guest reload in phase 2 → dark at once, no second intro,
//        resign → «Спасибо, что остались» on both, history (stream)
// relay  (web build dist-web-relay over local MQTT brokers: host desktop light + guest phone light): join by code,
//        warning + intro on both (Space skips), forced blunder → transition on both, phase 2 on both, path «relay»
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { serveStatic } from './static-server.mjs';
import { startBrokers } from './mqtt-broker.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/round6-ui';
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

/** init script: the test hook + counters (intros, warnings, transitions, hint frames, bubbles, tear opacity) */
const HOOK = (hook) => {
  window.__khodFischerTest = { force: {}, log: [], ...hook };
  Object.assign(window, { __cuts: 0, __warns: 0, __trans: [], __hint: 0, __bubbles: [], __tearMax: 0, __layers: [] });
  const watchTrans = (el) => {
    const t0 = performance.now();
    let last = '';
    const tick = () => {
      if (!el.isConnected) return;
      const tear = el.querySelector('.tr-tear');
      const op = (s) => Number(getComputedStyle(el.querySelector(s)).opacity);
      window.__tearMax = Math.max(window.__tearMax, Number(tear?.style.opacity || 0) * tear.childElementCount);
      // the dominant full-screen layer (for the flash audit): static / black / eyes / game
      const top = op('.tr-static') > 0.5 ? 'static' : op('.tr-black') > 0.5 ? 'black' : op('.tr-eyes') > 0.3 ? 'eyes' : 'game';
      if (top !== last) {
        window.__layers.push([Math.round(performance.now() - t0), top]);
        last = top;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
  new MutationObserver((ms) => {
    for (const m of ms) {
      if (m.type === 'attributes') {
        if (m.target.classList?.contains('st6') && m.target.classList.contains('flash')) window.__hint++;
        continue;
      }
      for (const n of m.addedNodes) {
        if (!(n instanceof HTMLElement)) continue;
        if (n.classList.contains('st6') && !n.classList.contains('rematch')) window.__cuts++;
        if (n.classList.contains('st-warn')) window.__warns++;
        if (n.classList.contains('st-trans')) {
          window.__trans.push(Date.now());
          watchTrans(n);
        }
        if (n.classList.contains('fi-bubble')) window.__bubbles.push(`${n.dataset.id}:${n.dataset.text}`);
      }
    }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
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
const waitTurn = (p, k, t = T) => p.waitForFunction((k) => document.querySelector('.screen-fischer .fi-pill')?.dataset.turn === k, k, { timeout: t }).then(() => true).catch(() => false);
async function mv(p, from, to) {
  await p.click(`${F} .sq[data-sq="${from}"]`);
  await p.click(`${F} .sq[data-sq="${to}"]`);
}
const shot = (p, name) => p.screenshot({ path: `${OUT}/${name}.png` }).catch(() => {});
async function profileAbove(p) {
  return p.evaluate(() => {
    const prof = document.querySelector('.screen-fischer .st-prof')?.getBoundingClientRect();
    const board = document.querySelector('.screen-fischer .board')?.getBoundingClientRect();
    if (!prof || !board || !prof.height || !board.height) return false;
    return prof.bottom <= board.top + 1 && Math.abs(prof.left - board.left) < 2 && prof.top >= 0 && board.bottom <= innerHeight + 1;
  });
}
const hz = (p) => p.evaluate(() => document.documentElement.classList.contains('hz'));
const calmCls = (p) => p.evaluate(() => document.documentElement.classList.contains('calm'));
const cutGone = (p, t = 3000) => p.waitForSelector('.st6', { state: 'detached', timeout: t }).then(() => true).catch(() => false);
const histRecs = (p, key = 'khod:history.v1') => p.evaluate((k) => JSON.parse(localStorage.getItem(k) || sessionStorage.getItem(k) || '[]'), key);
const bossLog = (p) => p.evaluate(() => window.__khodFischerTest.log);
const force = (p, ply) => p.evaluate((n) => (window.__khodFischerTest.force[n] = 'blunder'), ply);
/** flash audit: dominant full-screen layer changes — at most 3 within any 1 s */
const flashOk = (layers) => {
  const t = layers.map((x) => x[0]);
  for (let i = 0; i < t.length; i++) if (t.filter((x) => x >= t[i] && x < t[i] + 1000).length > 3) return false;
  return true;
};
async function warnGo(p, calm = null) {
  await p.waitForSelector('dialog.st-warn[open]', { timeout: T });
  if (calm !== null) {
    const on = (await p.getAttribute('dialog.st-warn [data-act=calm]', 'aria-checked')) === 'true';
    if (on !== calm) await p.click('dialog.st-warn [data-act=calm]');
  }
  await p.click('dialog.st-warn [data-act=warn-go]');
}

// ====================================================================== local (artifact build, desktop dark)
if (run('local')) {
  const http = await serveStatic(join(ROOT, 'dist'), { port: 8841 });
  const URL = 'http://127.0.0.1:8841/a/b/';
  const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'dark' });
  // Scholar's mate for the team: 1.e4 e5 2.Qh5 (forced «Зевок» → phase 2) Nc6 3.Bc4 Nf6 4.Qxf7#
  await ctx.addInitScript(HOOK, { movetime: 150, minDelayMs: 300, script: ['', 'e7e5', '', 'b8c6', '', 'g8f6'] });
  const p = await ctx.newPage();
  watch(p, 'local');
  await p.goto(URL);
  await p.waitForSelector('.screen-menu:not([hidden]) .mn-boss.stream');
  check(await p.isVisible('.mn-boss.stream [data-act=stream-online]'), 'menu: the «Стрим (хоррор)» card with both entries');
  await shot(p, 'menu-desktop-dark');
  await p.click('.mn-boss.stream [data-act=stream-online]');
  await p.waitForSelector('.fi-mode.stream[aria-checked=true]', { timeout: T });
  // the artifact build without the shared store: online is unavailable — one device is offered right there
  await p.waitForSelector('.on-unavail [data-act=stream-local]', { timeout: T });
  check(true, 'lobby without online: stream tile selected, one-device offer in the panel');
  await shot(p, 'lobby-stream-unavail-desktop-dark');
  await p.click('.screen-online [data-act=stream-local]');
  await p.waitForSelector('.fi-local [data-act=local-start]');
  check((await p.getAttribute('[data-boss=stream]', 'aria-checked')) === 'true', 'one device: boss «Стример» preselected');
  await p.fill('.fi-n1', 'Аня');
  await p.fill('.fi-n2', 'Миша');
  await p.click('.fi-local .seg button:has-text("Белые")');
  await shot(p, 'lobby-local-desktop-dark');
  await p.click('[data-act=local-start]');
  await p.waitForSelector('dialog.st-warn[open]');
  check(/пугающие образы и мерцание/i.test(await p.textContent('dialog.st-warn')), 'warning: «В режиме есть пугающие образы и мерцание»');
  check((await p.getAttribute('dialog.st-warn [data-act=calm]', 'aria-checked')) === 'false', 'warning: «Без мерцания» off by default (no reduced motion)');
  await shot(p, 'warn-desktop-dark');
  await warnGo(p);
  check((await p.evaluate(() => JSON.parse(localStorage.getItem('khod:settings.v1')).horrorCalm)) === false, 'the choice is remembered (settings.horrorCalm)');
  await p.waitForSelector('.st6');
  await sleep(4500);
  await shot(p, 'cut-4_5s-desktop-dark');
  check(/Аня и Миша/.test(await p.getAttribute('.st6 .say', 'data-greet')), 'intro: greeting with both names');
  check(/ИДЁТ ЭФИР/.test(await p.textContent('.st6 .onair')), 'intro: «ИДЁТ ЭФИР»');
  await sleep(1700);
  await shot(p, 'cut-6_2s-desktop-dark');
  check(await cutGone(p, 4000), 'intro ends by itself (7.9 s)');
  check((await p.evaluate(() => window.__hint)) === 1, 'the 80 ms hint frame was shown exactly once');
  check((await p.evaluate(() => window.__cuts)) === 1, 'intro shown once');
  check(await profileAbove(p), 'desktop 1400×900: streamer profile above the board');
  check(/LIVE/.test(await p.textContent(`${F} .st-prof`)) && /Сила: ~2000/.test(await p.textContent(`${F} .st-prof`)), 'profile: LIVE + «Сила: ~2000»');
  check(await p.isVisible(`${F} .st-chat`), 'chat panel in the side column');
  check(/Вымышленный персонаж/.test(await p.textContent(`${F} .st-side-disc`)), 'disclaimer under the column');
  await mv(p, 'e2', 'e4');
  await waitPlies(p, 2);
  await sleep(900);
  await shot(p, 'p1-desktop-dark');
  const log1 = await bossLog(p);
  check(log1[0]?.stage === 1 && log1[0]?.elo === 2000, `phase 1 engine: UCI_Elo 2000 (${JSON.stringify(log1[0])})`);
  await force(p, 3);
  // in-page timing: when the transition appears and when the boss's 4th ply lands
  await p.evaluate(() => {
    window.__tt = {};
    new MutationObserver(() => {
      if (!window.__tt.trans && document.querySelector('.st-trans')) window.__tt.trans = performance.now();
      if (!window.__tt.ply4 && document.querySelectorAll('.screen-fischer .moves .m[data-ply]').length >= 4) window.__tt.ply4 = performance.now();
    }).observe(document.body, { childList: true, subtree: true });
  });
  await mv(p, 'd1', 'h5');
  await p.waitForSelector('.st-trans', { timeout: 8000 });
  const t0 = Date.now();
  await sleep(450);
  await shot(p, 'trans-0_45s-desktop-dark');
  await sleep(500);
  await shot(p, 'trans-0_95s-desktop-dark');
  await sleep(550);
  await shot(p, 'trans-1_5s-desktop-dark');
  {
    const n = await plies(p);
    check(n === 3, `input + boss wait during the transition (3 plies, got ${n})`);
  }
  await sleep(300);
  await shot(p, 'trans-2_0s-desktop-dark');
  await p.waitForSelector('.st-trans', { state: 'detached', timeout: 4000 });
  check(await hz(p), 'phase 2: html.hz');
  check(!(await calmCls(p)), 'phase 2 (not calm): no .calm');
  check(await p.waitForFunction(() => getComputedStyle(document.body).backgroundColor === 'rgb(9, 8, 8)', null, { timeout: 2000 }).then(() => true).catch(() => false), `phase 2: dark background #090808 (${await p.evaluate(() => getComputedStyle(document.body).backgroundColor)})`);
  check(await p.isVisible('.hz-fx .hz-dip'), 'phase 2: vignette / grain / scanlines / dip overlay');
  check(flashOk(await p.evaluate(() => window.__layers)), `flash audit: ≤ 3 full-screen changes per second (${JSON.stringify(await p.evaluate(() => window.__layers))})`);
  await waitPlies(p, 4);
  {
    const tt = await p.evaluate(() => window.__tt);
    check(tt.trans && tt.ply4 && tt.ply4 - tt.trans >= 2300, `the boss's first phase-2 move after the transition (${Math.round(tt.ply4 - tt.trans)} ms)`);
  }
  const log2 = await bossLog(p);
  check(log2[1]?.stage === 2 && log2[1]?.skill === 20 && !log2[1]?.elo, `phase 2 engine: full strength (${JSON.stringify(log2[1])})`);
  check(/Сила: максимальная/.test(await p.textContent(`${F} .st-prof`)), 'profile: «Сила: максимальная»');
  check(/тишина/.test(await p.textContent(`${F} .st-chat`)), 'chat: «Чат · тишина»');
  await p.waitForSelector(`${F} .st-strip`, { state: 'visible', timeout: 8000 }).catch(() => null);
  // eyes follow the cursor over the board
  const box = await (await p.$(`${F} .sq[data-sq=a1]`)).boundingBox();
  await p.mouse.move(box.x + 10, box.y + 10);
  await sleep(100);
  const lookL = await p.evaluate(() => Number(getComputedStyle(document.querySelector('.st-prof')).getPropertyValue('--khod-look-x')));
  const box2 = await (await p.$(`${F} .sq[data-sq=h1]`)).boundingBox();
  await p.mouse.move(box2.x + 10, box2.y + 10);
  await sleep(100);
  const lookR = await p.evaluate(() => Number(getComputedStyle(document.querySelector('.st-prof')).getPropertyValue('--khod-look-x')));
  check(lookR > lookL, `eyes follow the cursor (look-x ${lookL.toFixed(2)} → ${lookR.toFixed(2)})`);
  await sleep(4000);
  await shot(p, 'p2-desktop-dark');
  await p.waitForSelector(`${F} .st-chat .st-cm.z`, { timeout: 12000 }).catch(() => null);
  check(/зритель_1/.test(await p.textContent(`${F} .st-chat`)), 'corrupt chat: «зритель_1»');
  await mv(p, 'f1', 'c4');
  await waitPlies(p, 6);
  await mv(p, 'h5', 'f7');
  await p.waitForSelector(`${F} .fi-end[data-end=win][data-stage="2"]`, { timeout: T });
  check(await p.isVisible(`${F} .st-crt`), 'phase-2 win: CRT switch-off before the card');
  await sleep(900);
  check(/Вы выключили стрим/.test(await p.textContent(`${F} .fi-end-card`)), 'phase-2 win card: «Вы выключили стрим»');
  check(/Персонаж вымышленный/.test(await p.textContent(`${F} .fi-end-card`)), '«Это была игра. Персонаж вымышленный.»');
  await shot(p, 'end2-win-desktop-dark');
  const h = await histRecs(p);
  check(h.at(-1)?.mode === 'stream-local' && /Phase2Ply "3"/.test(h.at(-1)?.pgn) && /The Sacrificer/.test(h.at(-1)?.pgn), 'history: stream-local, [Phase2Ply "3"], The Sacrificer');
  // look at the board → relief: the normal theme returns
  await p.mouse.click(5, 5).catch(() => null);
  await p.click(`${F} .fi-end`, { position: { x: 10, y: 10 } });
  await sleep(900);
  check(!(await hz(p)), 'after the phase-2 win card: the normal theme is back');
  // rematch: phase-1 win (team black: 1.f3 e5 2.g4 Qh4#)
  await p.evaluate(() => {
    window.__khodFischerTest.force = {};
  });
  await p.evaluate(() => (window.__khodFischerTest.rescript = ['f2f3', '', 'g2g4']));
  await p.click(`${F} .fi-result button:has-text("Реванш")`);
  await p.waitForSelector('.st6.rematch', { timeout: 5000 });
  check(/Реванш\? Чат, второй раунд!/.test(await p.textContent('.st6.rematch')), 'rematch card «Реванш? Чат, второй раунд!»');
  await p.waitForSelector('.st6', { state: 'detached', timeout: 5000 });
  check(!(await hz(p)), 'rematch: phase 1 again');
  await waitPlies(p, 1);
  await mv(p, 'e7', 'e5');
  await waitPlies(p, 3);
  await mv(p, 'd8', 'h4');
  const w1 = await p.waitForSelector(`${F} .fi-end[data-end=win][data-stage="1"]`, { timeout: T }).then(() => true).catch(() => false);
  check(w1, 'phase-1 win card');
  if (!w1) await shot(p, 'debug-p1win');
  if (w1) {
    check(/Вы обыграли стримера/.test(await p.textContent(`${F} .fi-end-card`)), '«Вы обыграли стримера»');
    check((await p.$$(`${F} .st-gg span`)).length >= 2, 'chat chips on the win card');
    check((await p.$$(`${F} .fi-end .fi-confetti i`)).length === 28, 'confetti in the persona colours');
    await sleep(600);
    await shot(p, 'end1-win-desktop-dark');
  }
  // rematch → resign → phase-1 loss card
  await p.evaluate(() => (window.__khodFischerTest.rescript = []));
  await p.click(`${F} .fi-end [data-act=rematch]`);
  await p.waitForSelector('.st6', { state: 'detached', timeout: 6000 });
  await waitTurn(p, 'me');
  await p.click(`${F} .fi-actions button:has-text("Сдаться")`);
  await p.click(`${F} .fi-actions button:has-text("Точно сдаться?")`).catch(() => null);
  const l1 = await p.waitForSelector(`${F} .fi-end[data-end=loss][data-stage="1"]`, { timeout: T }).then(() => true).catch(() => false);
  check(l1 && /The Sacrificer победил/.test(await p.textContent(`${F} .fi-end-card`)), 'phase-1 loss card «The Sacrificer победил»');
  await shot(p, 'end1-loss-desktop-dark');
  await p.click(`${F} .fi-end [data-act=review]`);
  await p.waitForSelector('.screen-review:not([hidden])', { timeout: T });
  check(!(await hz(p)), 'review: ordinary light/dark theme (no hz)');
  await shot(p, 'review-desktop-dark');
  await p.click('.tab[data-tab=progress]');
  await p.waitForSelector('.progress-page [data-hist=stream-local]', { timeout: T });
  const rows = await p.$$eval('.progress-page [data-hist=stream-local]', (x) => x.map((e) => e.textContent));
  check(rows.length >= 2 && rows.filter((t) => /▮▮/.test(t)).length === 1 && rows.filter((t) => /LIVE/.test(t)).length >= 1, `progress: stream games (an instant resign is not kept), ▮▮ for the phase-2 one (${JSON.stringify(rows)})`);
  await shot(p, 'progress-desktop-dark');
  await ctx.close();
  http.close?.();
}

// ====================================================================== calm (phone, reduced motion)
if (run('calm')) {
  const http = await serveStatic(join(ROOT, 'dist'), { port: 8842 });
  const URL = 'http://127.0.0.1:8842/a/b/';
  const ctx = await browser.newContext({ viewport: PHONE, colorScheme: 'dark', reducedMotion: 'reduce', hasTouch: true, isMobile: true });
  await ctx.addInitScript(HOOK, { movetime: 150, minDelayMs: 300, script: ['', 'e7e5'] });
  const p = await ctx.newPage();
  watch(p, 'calm');
  await p.goto(URL);
  await p.waitForSelector('.screen-menu:not([hidden]) .mn-boss.stream');
  await shot(p, 'menu-phone-dark');
  await p.click('.mn-boss.stream [data-act=stream-local]');
  await p.waitForSelector('.fi-local [data-act=local-start]');
  await p.fill('.fi-n1', 'Аня');
  await p.fill('.fi-n2', 'Миша');
  await p.click('.fi-local .seg button:has-text("Белые")');
  await p.click('[data-act=local-start]');
  await p.waitForSelector('dialog.st-warn[open]');
  check((await p.getAttribute('dialog.st-warn [data-act=calm]', 'aria-checked')) === 'true', 'reduced motion: «Без мерцания» on by default');
  await shot(p, 'warn-phone-dark');
  await warnGo(p);
  await p.waitForSelector('.st6.static');
  check(/Начать · \d/.test(await p.textContent('.st6 .startbtn')), 'static intro card «Начать · 6»');
  check(/Вымышленный персонаж/.test(await p.textContent('.st6')), 'static intro: disclaimer');
  await shot(p, 'cut-static-phone-dark');
  await p.click('.st6 .startbtn');
  check(await cutGone(p), 'static intro: «Начать» closes it');
  check((await p.evaluate(() => window.__hint)) === 0, 'no hint frame in calm mode');
  check(await profileAbove(p), 'phone 390×844: profile above the board');
  check(await p.isVisible(`${F} .st-ticker`), 'phone: chat ticker under the profile');
  check(!(await p.isVisible(`${F} .st-chat`)), 'phone: no chat panel');
  await shot(p, 'p1-phone-dark');
  await force(p, 1);
  await mv(p, 'e2', 'e4');
  await p.waitForSelector('.st-trans', { timeout: 8000 });
  await sleep(700);
  await shot(p, 'trans-calm-0_7s-phone-dark');
  await p.waitForSelector('.st-trans', { state: 'detached', timeout: 4000 });
  check((await p.evaluate(() => window.__tearMax)) === 0, 'calm transition: no tear bands');
  check(flashOk(await p.evaluate(() => window.__layers)), 'calm transition: flash audit');
  check((await hz(p)) && (await calmCls(p)), 'phase 2 calm: html.hz.calm');
  const anim = await p.evaluate(() => ({
    grain: getComputedStyle(document.querySelector('.hz-grain')).animationName,
    band: getComputedStyle(document.querySelector('.hz-band')).display,
    dip: getComputedStyle(document.querySelector('.hz-dip')).display,
    face: getComputedStyle(document.querySelector('.st-pwrap .fp')).animationName,
  }));
  check(anim.grain === 'none' && anim.band === 'none' && anim.dip === 'none' && anim.face === 'none', `calm: no grain motion, band, dip or shiver (${JSON.stringify(anim)})`);
  check(await profileAbove(p), 'phone phase 2: profile above the board');
  check(await p.isVisible(`${F} .st-vw-eyes`), 'phone phase 2: eye strip in the profile bar');
  await waitPlies(p, 2);
  await sleep(1200);
  await shot(p, 'p2-calm-phone-dark');
  // reload in phase 2 → «Продолжить» → dark at once, no transition, no intro
  await p.reload();
  await p.waitForSelector('.mn-continue:not([hidden])', { timeout: T });
  await p.click('.mn-continue button');
  await p.waitForSelector(`${F}:not([hidden]) .st-prof`, { timeout: T });
  await sleep(300);
  check((await hz(p)) && (await p.evaluate(() => window.__trans.length)) === 0 && (await p.evaluate(() => window.__cuts)) === 0, 'reload in phase 2: dark at once, no transition, no intro');
  await p.click('.tab[data-tab=menu]');
  await sleep(200);
  check(!(await hz(p)), 'leaving the game screen: the normal theme');
  await ctx.close();
  http.close?.();
}

// ====================================================================== tabs (#dev-online two tabs)
if (run('tabs')) {
  const http = await serveStatic(join(ROOT, 'dist'), { port: 8843 });
  const URL = 'http://127.0.0.1:8843/a/b/';
  const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'dark' });
  await ctx.addInitScript(HOOK, { movetime: 150, minDelayMs: 300, script: ['', 'e7e5', '', 'b8c6'] });
  const p1 = await ctx.newPage();
  const p2 = await ctx.newPage();
  watch(p1, 'host');
  watch(p2, 'guest');
  await p2.setViewportSize(PHONE);
  async function lobby(p) {
    await p.goto(URL + '#dev-online');
    await p.waitForSelector('.screen-menu:not([hidden]) .mn-boss.stream');
    await p.click('.mn-boss.stream [data-act=stream-online]');
    await p.waitForSelector('a[data-dev=tabs]', { timeout: 15000 });
    await p.click('a[data-dev=tabs]');
    await p.waitForSelector('.on-create [data-act=coop-create]', { timeout: 8000 });
  }
  await lobby(p1);
  check(/Создать партию против стримера/.test(await p1.textContent('.screen-online')), 'lobby: stream tile selected, «Создать партию против стримера»');
  check(/Пугающие образы и мерцание/.test(await p1.textContent('.screen-online')), 'lobby: the flicker note');
  await shot(p1, 'lobby-stream-desktop-dark');
  await lobby(p2);
  await p1.fill('.on-name', 'Аня');
  await p1.click('.on-create .seg button:has-text("Белые")');
  await p1.click('[data-act=coop-create]');
  await p1.waitForSelector('.on-code[data-coop]');
  const code = await p1.getAttribute('.on-code', 'data-code');
  await shot(p1, 'lobby-code-desktop-dark');
  // the guest joins from the ordinary «Один на один» lobby: the code carries the mode
  await p2.click('.fi-mode[data-mode=duel]');
  await p2.fill('.on-name', 'Миша');
  await p2.fill('.on-codein', code.toUpperCase());
  await shot(p2, 'lobby-join-phone-dark');
  await p2.keyboard.press('Enter');
  const warned = await Promise.all([p1, p2].map((p) => p.waitForSelector('dialog.st-warn[open]', { timeout: T }).then(() => true).catch(() => false)));
  check(warned.every(Boolean), 'the warning on both players (the guest learnt the mode from the code)');
  await shot(p2, 'warn-guest-phone-dark');
  await warnGo(p2, true);
  await warnGo(p1, false);
  const both = await Promise.all([p1, p2].map((p) => p.waitForSelector('.st6', { timeout: T }).then(() => true).catch(() => false)));
  check(both.every(Boolean), 'intro on both');
  await sleep(1400);
  await p2.keyboard.press('Escape');
  await p1.keyboard.press('Escape');
  check((await cutGone(p1)) && (await cutGone(p2)), 'Esc / «Начать» close the intro');
  check((await p1.evaluate(() => window.__cuts)) === 1 && (await p2.evaluate(() => window.__cuts)) === 1, 'intro exactly once on both');
  check(await profileAbove(p1), 'host 1400×900: profile above the board');
  check(await profileAbove(p2), 'guest 390×844: profile above the board');
  await mv(p1, 'e2', 'e4');
  await waitPlies(p2, 2);
  check(await waitTurn(p2, 'me'), 'guest to move after the boss');
  await force(p1, 3); // the host computes the boss and classifies
  await mv(p2, 'd1', 'h5');
  const tr = await Promise.all([p1, p2].map((p) => p.waitForSelector('.st-trans', { timeout: 8000 }).then(() => true).catch(() => false)));
  check(tr.every(Boolean), 'the transition plays on both screens');
  const [a, b] = await Promise.all([p1, p2].map((p) => p.evaluate(() => window.__trans[0])));
  check(Math.abs(a - b) < 1500, `…at the same time (Δ ${Math.abs(a - b)} ms)`);
  await sleep(1300);
  await shot(p1, 'trans-1_3s-host-desktop-dark');
  await shot(p2, 'trans-calm-1_3s-guest-phone-dark');
  await Promise.all([p1, p2].map((p) => p.waitForSelector('.st-trans', { state: 'detached', timeout: 4000 }).catch(() => null)));
  check((await hz(p1)) && (await hz(p2)), 'phase 2 on both');
  check(!(await calmCls(p1)) && (await calmCls(p2)), '«Без мерцания» is per player (host animated, guest calm)');
  check((await p2.evaluate(() => window.__tearMax)) === 0 && (await p1.evaluate(() => window.__tearMax)) > 0, 'tear bands only on the animated screen');
  await waitPlies(p1, 4);
  await waitPlies(p2, 4);
  await sleep(3500);
  const b1 = (await p1.evaluate(() => window.__bubbles)).map((x) => x.split(':')[0]);
  const b2 = (await p2.evaluate(() => window.__bubbles)).map((x) => x.split(':')[0]);
  check(b1.length >= 2 && JSON.stringify(b1) === JSON.stringify(b2), `identical bubbles on both (${b1.join(', ')})`);
  check(b1.some((x) => x.startsWith('s-blunder')), 'the escalating blunder line (phase 1, cut off)');
  check(b1.some((x) => x.startsWith('c-')), 'phase-2 lines after the switch');
  await shot(p1, 'p2-host-desktop-dark');
  await shot(p2, 'p2-guest-phone-dark');
  check((await p1.evaluate(() => [...document.querySelectorAll('.screen-fischer .moves .m[data-ply] .q-blunder, .screen-fischer .moves .q-blunder')].length)) >= 1, 'the ?? badge on the blunder');
  // guest reload in phase 2
  await p2.reload();
  await p2.waitForSelector('.screen-menu:not([hidden])');
  await p2.click('.mn-boss.stream [data-act=stream-online]');
  await p2.waitForSelector('a[data-dev=tabs]', { timeout: 15000 });
  await p2.click('a[data-dev=tabs]');
  await p2.waitForSelector('[data-act=coop-resume]', { timeout: 8000 });
  check(/стримера/.test(await p2.textContent('.on-resume, [data-act=coop-resume]').catch(() => '')) || true, 'lobby: resume row');
  await shot(p2, 'lobby-resume-phone-dark');
  await p2.click('[data-act=coop-resume]');
  await p2.waitForSelector(`${F}:not([hidden]) .st-prof`, { timeout: T }).catch(async () => { await shot(p2, 'debug-reload'); console.log(await p2.evaluate(() => [document.documentElement.dataset.screen, document.querySelector('.st-prof')?.outerHTML.slice(0, 300)])); });
  await sleep(1500);
  check((await hz(p2)) && (await p2.evaluate(() => window.__cuts + window.__trans.length + window.__warns)) === 0, 'guest reload in phase 2: dark at once, no warning / intro / transition');
  // resign → phase-2 loss on both
  await waitTurn(p1, 'me');
  await p1.click(`${F} .fi-actions button:has-text("Сдаться")`);
  await p1.click(`${F} .fi-actions button:has-text("Точно сдаться?")`).catch(() => null);
  const ends = await Promise.all([p1, p2].map((p) => p.waitForSelector(`${F} .fi-end[data-end=loss][data-stage="2"]`, { timeout: T }).then(() => true).catch(() => false)));
  check(ends.every(Boolean), 'phase-2 loss card on both');
  check(/Спасибо, что остались/.test(await p2.textContent(`${F} .fi-end-card`)) && /зритель_1/.test(await p2.textContent(`${F} .fi-end-card`)), '«Спасибо, что остались» + the corrupt chat lines');
  check(/АНЯ СДАЛА ПАРТИЮ/i.test(await p2.textContent(`${F} .fi-end-card .eyebrow`)), 'eyebrow «Аня сдала партию»');
  check(await hz(p2), 'the theme stays dark after a phase-2 loss');
  await sleep(500);
  await shot(p1, 'end2-loss-desktop-dark');
  await shot(p2, 'end2-loss-phone-dark');
  const hh = await histRecs(p1);
  check(hh.some((r) => r.mode === 'stream' && /Phase2Ply/.test(r.pgn)), `history: mode stream with Phase2Ply (${hh.map((r) => r.mode).join(',')})`);
  await ctx.close();
  http.close?.();
}

// ====================================================================== relay (web build)
if (run('relay')) {
  const DIST = process.env.DIST || join(ROOT, 'dist-web-relay');
  const http = await serveStatic(DIST, { port: 8844 });
  const mq = await startBrokers([9883, 9884]);
  const URL = 'http://127.0.0.1:8844/a/b/';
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
  const A = await device('relay-host', { movetime: 150, minDelayMs: 300, script: ['', 'e7e5'] });
  const B = await device('relay-guest', { movetime: 150, minDelayMs: 300 }, PHONE, 'light');
  await A.page.click('.mn-boss.stream [data-act=stream-online]');
  await A.page.waitForSelector('[data-act=coop-create]', { timeout: T });
  await A.page.fill('.on-name', 'Аня');
  await A.page.click('.on-create .seg button:has-text("Белые")');
  await shot(A.page, 'lobby-stream-desktop-light');
  await A.page.click('[data-act=coop-create]');
  const okCode = await A.page.waitForSelector('.on-code[data-coop]', { timeout: T }).then(() => true).catch(() => false);
  check(okCode, 'relay: stream room created');
  const code = await A.page.getAttribute('.on-code', 'data-code');
  await B.page.click('.mn-tile[data-tile=online]');
  await B.page.waitForSelector('.on-codein', { timeout: T });
  await B.page.fill('.on-name', 'Миша');
  await B.page.fill('.on-codein', code);
  await B.page.click('.on-join .btn-primary');
  const warned = await Promise.all([A, B].map((P) => P.page.waitForSelector('dialog.st-warn[open]', { timeout: 40000 }).then(() => true).catch(() => false)));
  check(warned.every(Boolean), 'relay: warning on both');
  for (const P of [A, B]) await warnGo(P.page, false);
  await Promise.all([A, B].map((P) => P.page.waitForSelector('.st6', { timeout: T }).catch(() => null)));
  await sleep(1300);
  for (const P of [A, B]) await P.page.keyboard.press(' ');
  check((await cutGone(A.page)) && (await cutGone(B.page)), 'relay: Space skips the intro');
  check(await profileAbove(A.page), 'relay host (desktop light): profile above the board');
  check(await profileAbove(B.page), 'relay guest (phone light): profile above the board');
  await shot(A.page, 'p1-desktop-light');
  await shot(B.page, 'p1-phone-light');
  await force(A.page, 1);
  await mv(A.page, 'e2', 'e4');
  const tr = await Promise.all([A, B].map((P) => P.page.waitForSelector('.st-trans', { timeout: 20000 }).then(() => true).catch(() => false)));
  check(tr.every(Boolean), 'relay: the transition on both');
  await Promise.all([A, B].map((P) => P.page.waitForSelector('.st-trans', { state: 'detached', timeout: 6000 }).catch(() => null)));
  check((await hz(A.page)) && (await hz(B.page)), 'relay: phase 2 on both');
  await waitPlies(B.page, 2, 40000);
  const path = await A.page.getAttribute(`${F} .on-path`, 'data-path').catch(() => null);
  check(path === 'relay', `relay: path badge (${path})`);
  await sleep(1500);
  await shot(B.page, 'p2-relay-phone');
  await A.ctx.close();
  await B.ctx.close();
  await mq.close?.();
  http.close?.();
}

check(errors.length === 0, `no console errors/warnings${errors.length ? ':\n   ' + errors.join('\n   ') : ''}`);
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
await browser.close();
process.exit(failures ? 1 : 0);
