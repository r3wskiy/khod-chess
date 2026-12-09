// Tester, round 7 (web): launch animation, friend links, invitations, notifications, artifact build.
//
//   npm run build && npm run build:e2e
//   node tests/e2e/tester-r7-friends.mjs        (exit 1 = a check failed; ONLY=r1,r2,… runs a subset)
//
// r1  splash: timing, skip by key, reduced motion, no leftovers (stage transform, phone tab bar), forced theme
// r2  links: lowercase link, own link, malformed link (BUG-055)
// r3  «Вдвоём против Фишера» invite: the friend's toast shows the team colour (BUG-056)
// r4  two invitations at once to two friends: the first friend can still join (BUG-057)
// r5  an invitation while in a live online game: «Принять» must not silently drop that game (BUG-058); no sound
// r6  stacking: 4 invitations → 3 cards + «Ещё 1 приглашение», F6 to the newest, Esc = «Позже», focus never taken
// r7  notifications: permission only from the button; hidden tab → «Отклонить» in the SW → sender «не может играть»;
//     click on the notification body → accepted
// r8  storage denied: the friend code changes on every load without any warning (BUG-059)
// r9  artifact build (dist): explanation panel, links, no broker traffic, splash present
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { serveStatic } from './static-server.mjs';
import { startBrokers } from './mqtt-broker.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = process.env.DIST || join(ROOT, 'dist-web-relay');
const PORT = 8797;
const APORT = 8798;
const URL = `http://127.0.0.1:${PORT}/a/b/`;
const AURL = `http://127.0.0.1:${APORT}/a/b/`;
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/tester-round7';
mkdirSync(OUT, { recursive: true });
const T = 25000;
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
const run = (id) => !ONLY || ONLY.includes(id);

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

const http = await serveStatic(DIST, { port: PORT });
const ahttp = await serveStatic(join(ROOT, 'dist'), { port: APORT });
const mq = await startBrokers([9883, 9884]);
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' });

const VISIBILITY = () => {
  const real = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get() { return window.__khodHidden ? 'hidden' : real.get.call(this); } });
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get() { return !!window.__khodHidden; } });
};
const noise = (t) => /WebSocket connection to 'ws:\/\/127\.0\.0\.1:9000|ERR_CONNECTION_REFUSED|Failed to load resource/.test(t);

async function device(tag, { name, viewport = { width: 1400, height: 900 }, notifications = false, theme = 'light', reduced = false, settings = null, url = URL, wait = true, init = null } = {}) {
  const ctx = await browser.newContext({ viewport, colorScheme: theme, reducedMotion: reduced ? 'reduce' : 'no-preference' });
  if (notifications) await ctx.grantPermissions(['notifications'], { origin: `http://127.0.0.1:${PORT}` });
  await ctx.addInitScript(VISIBILITY);
  await ctx.addInitScript(() => {
    window.__sounds = [];
    window.__khodSound = (n) => window.__sounds.push(n);
  });
  if (name || settings) await ctx.addInitScript((s) => { if (!localStorage.getItem('khod:settings.v1')) localStorage.setItem('khod:settings.v1', JSON.stringify(s)); }, { ...(settings || {}), ...(name ? { onlineName: name } : {}) });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if ((m.type() === 'error' || m.type() === 'warning') && !noise(m.text())) errors.push(`${tag} [${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`${tag} [pageerror] ${e.message}`));
  if (wait) {
    await page.goto(url);
    await page.waitForSelector('.screen-menu:not([hidden])');
  }
  return { ctx, page, tag };
}
const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png` }).catch(() => {});
async function openFriends(page) {
  await page.click('.tb-friends');
  await page.waitForSelector('.screen-friends:not([hidden]) .fcode', { timeout: T });
}
const myCode = (page) => page.getAttribute('.screen-friends .fcode', 'data-code');
/** X sends B a friend request through X's link opened by B → X accepts */
async function befriend(X, B) {
  await openFriends(X.page);
  const code = await myCode(X.page);
  await B.page.goto(`${URL}#friend=${code}`);
  await B.page.waitForSelector('.screen-friends:not([hidden]) .fr-linkcard', { timeout: T });
  await B.page.click('.fr-link-send');
  await X.page.waitForSelector('.fr-req .fr-req-accept', { timeout: T });
  await X.page.click('.fr-req .fr-req-accept');
  const n = await B.page.evaluate(() => 0);
  void n;
  await B.page.waitForFunction((c) => [...document.querySelectorAll('.fr-row:not(.fr-pending)')].length > 0 && !document.querySelector(`.fr-pending[data-code="${c.replace(/-/g, '').slice(4)}"]`), code, { timeout: T });
}
const rowSel = (name) => `.fr-row:not(.fr-pending):has(.fr-name b:text-is("${name}"))`;
const waitOnline = (page, name) => page.waitForSelector(`${rowSel(name)}[data-presence=online]`, { timeout: T }).then(() => true).catch(() => false);
async function inviteTo(page, name, { mode = 'Партия', color = 'Белые', time = 'Без часов' } = {}) {
  await page.click(`${rowSel(name)} .btn-invite:not([disabled])`, { timeout: T });
  await page.waitForSelector('.composer');
  await page.click(`.composer [role=tab]:has-text("${mode}")`);
  await page.click(`.composer .seg button:has-text("${color}")`);
  if (mode === 'Партия') await page.click(`.composer .seg button:has-text("${time}")`);
  const seen = await page.textContent('.composer .seen');
  await page.click('.composer .fr-send-invite');
  await page.waitForSelector(`${rowSel(name)} .fr-strip[data-state=waiting]`, { timeout: T }).catch(() => {});
  return seen;
}
const inGame = (page, t = T) => page.waitForSelector('.screen-online:not([hidden]) .on-game:not([hidden])', { timeout: t }).then(() => true).catch(() => false);
const G = '.on-game';
async function mv(page, from, to) {
  await page.click(`${G} .sq[data-sq="${from}"]`);
  await page.click(`${G} .sq[data-sq="${to}"]`);
}
const toastCount = (page) => page.$$eval('.invites .invite:not(.leaving)', (x) => x.filter((e) => !e.hidden).length);

try {
  // ================================================================ r1 splash
  if (run('r1')) {
    const TIMING = () => {
      window.__splash = { t0: performance.now() };
      new MutationObserver(() => {
        const s = document.getElementById('khod-splash');
        if (s && !window.__splash.seen) {
          window.__splash.seen = performance.now();
        }
        if (window.__splash.seen && !s && !window.__splash.gone) window.__splash.gone = performance.now();
        if (document.querySelector('.app-enter--go') && !window.__splash.go) window.__splash.go = performance.now();
      }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
      document.addEventListener('DOMContentLoaded', () => {
        const s = document.getElementById('khod-splash');
        window.__splash.bg = s ? getComputedStyle(s).backgroundColor : null;
        window.__splash.theme = document.documentElement.dataset.theme || null;
      });
    };
    // normal
    const N = await device('r1n', { init: TIMING });
    const s = await N.page.waitForFunction(() => window.__splash.gone && window.__splash, null, { timeout: 4000 }).then((h) => h.jsonValue()).catch(() => null);
    check(!!s?.seen, 'r1: splash is in the first document (before any app script)');
    check(s && s.gone <= 1000, `r1: splash gone ${s && Math.round(s.gone)} ms after navigation start (design ≤ 900)`);
    check(s && s.go >= 600 && s.gone - s.go <= 330, `r1: exit starts at the landing beat (${s && Math.round(s.go)} ms) and lasts ≤ 280 ms (${s && Math.round(s.gone - s.go)} ms)`);
    const left = await N.page.evaluate(() => {
      const st = document.querySelector('.stage');
      return { cls: st.className, tr: getComputedStyle(st).transform, css: !!document.getElementById('khod-splash-css') };
    });
    check(!/app-enter/.test(left.cls) && (left.tr === 'none' || left.tr === 'matrix(1, 0, 0, 1, 0, 0)') && !left.css, `r1: no leftovers after the splash (${JSON.stringify(left)})`);
    check(!/matrix/.test(left.tr), `r1: .stage has no transform at all (fixed descendants stay fixed): ${left.tr}`);
    await N.ctx.close();

    // mid-animation screenshot + skip by key
    const K = await device('r1k', { init: TIMING, wait: false });
    await K.page.goto(URL, { waitUntil: 'commit' });
    await K.page.waitForSelector('#khod-splash', { timeout: 5000 });
    await sleep(250);
    await shot(K.page, 'r1-splash-mid');
    const pressAt = await K.page.evaluate(() => performance.now());
    await K.page.keyboard.press('Shift');
    const k = await K.page.waitForFunction(() => window.__splash.gone && window.__splash, null, { timeout: 4000 }).then((h) => h.jsonValue()).catch(() => null);
    check(k && k.gone - Math.max(pressAt, k.go || 0) <= 250, `r1: a key skips the splash (gone ${k && Math.round(k.gone - pressAt)} ms after the key)`);
    await K.page.waitForSelector('.screen-menu:not([hidden])');
    await K.ctx.close();

    // reduced motion
    const R = await device('r1r', { init: TIMING, reduced: true });
    const r = await R.page.waitForFunction(() => window.__splash.gone && window.__splash, null, { timeout: 4000 }).then((h) => h.jsonValue()).catch(() => null);
    check(r && r.gone - r.go <= 200, `r1: reduced motion: fade-out ${r && Math.round(r.gone - r.go)} ms (≤ 150 + frame)`);
    const anim = await R.page.evaluate(() => 0);
    void anim;
    await R.ctx.close();

    // forced dark theme on a light OS (and forced light on a dark OS): the splash follows it from the first frame
    const D = await device('r1d', { init: TIMING, theme: 'light', settings: { theme: 'dark' } });
    const d = await D.page.evaluate(() => window.__splash);
    check(d.theme === 'dark' && d.bg === 'rgb(20, 22, 23)', `r1: forced dark on a light OS → dark splash at DOMContentLoaded (${d.theme}, ${d.bg})`);
    await D.ctx.close();
    const L = await device('r1l', { init: TIMING, theme: 'dark', settings: { theme: 'light' } });
    const l = await L.page.evaluate(() => window.__splash);
    check(l.theme === 'light' && l.bg === 'rgb(243, 244, 241)', `r1: forced light on a dark OS → light splash (${l.theme}, ${l.bg})`);
    await L.ctx.close();

    // phone: the bottom tab bar is fixed to the viewport bottom after the splash
    const P = await device('r1p', { viewport: { width: 390, height: 844 } });
    await P.page.waitForSelector('#khod-splash', { state: 'detached', timeout: 4000 });
    await P.page.evaluate(() => window.scrollTo(0, 400));
    const tb = await P.page.evaluate(() => {
      const n = document.querySelector('nav.tabs, .tabs, nav');
      const r = n?.getBoundingClientRect();
      return r ? { bottom: Math.round(r.bottom), h: innerHeight, pos: getComputedStyle(n).position } : null;
    });
    check(tb && tb.pos === 'fixed' && Math.abs(tb.bottom - tb.h) <= 1, `r1: phone tab bar fixed at the bottom after the splash (${JSON.stringify(tb)})`);
    await shot(P.page, 'r1-phone-after-splash');
    await P.ctx.close();
  }

  // ================================================================ r2 links
  if (run('r2')) {
    const A = await device('r2a', { name: 'Аня' });
    await openFriends(A.page);
    const code = await myCode(A.page);
    // own link
    await A.page.goto(`${URL}#friend=${code}`);
    await A.page.waitForSelector('.fr-linkcard', { timeout: T });
    check(/Это ваша ссылка/.test(await A.page.textContent('.fr-linkcard')), 'r2: own link → «Это ваша ссылка»');
    await shot(A.page, 'r2-own-link');
    // lowercase / spaced link of someone else
    const B = await device('r2b', { name: 'Борис' });
    await B.page.goto(`${URL}#friend=${code.toLowerCase()}`);
    await B.page.waitForSelector('.fr-linkcard', { timeout: T });
    check((await B.page.textContent('.fr-linkcard b.mono')) === code, 'r2: lowercase link → card with the normalised code');
    // typed code with typos: «О» instead of «0» does not exist in the alphabet → error under the field
    await B.page.fill('.fr-code-in', 'KHOD-ABCD-EFG');
    await B.page.click('.fr-send');
    check(/Такого кода не бывает/.test(await B.page.textContent('.fr-add-err').catch(() => '')), 'r2: short code → error under the field');
    // a stray «%» in the field must not throw
    const before = errors.length;
    await B.page.fill('.fr-code-in', 'KHOD-7F3K-Q9Z%');
    await B.page.click('.fr-send');
    await sleep(300);
    bug('BUG-048', errors.length === before && /Такого кода не бывает/.test(await B.page.textContent('.fr-add-err').catch(() => '')), 'a «%» in the code field shows the error (no URIError in the console)');
    errors.splice(before);
    // malformed link (truncated / double-encoded by a messenger)
    const M = await device('r2m', { name: 'Миша', wait: false });
    await M.page.goto(`${URL}#friend=KHOD-7F3K-Q9Z%`);
    const shown = await M.page.waitForSelector('.screen-menu:not([hidden]), .screen-friends:not([hidden])', { timeout: 6000 }).then(() => true).catch(() => false);
    await shot(M.page, 'r2-malformed-link');
    bug('BUG-055', shown, 'a malformed #friend= link still opens the app (menu or «Друзья»)');
    errors.splice(0, errors.length, ...errors.filter((e) => !/^r2m .*URI malformed/.test(e)));
    await Promise.all([A, B, M].map((x) => x.ctx.close()));
  }

  // ================================================================ r3 Fischer colour
  if (run('r3')) {
    const A = await device('r3a', { name: 'Аня' });
    const B = await device('r3b', { name: 'Борис' });
    await befriend(A, B);
    await waitOnline(A.page, 'Борис');
    const seen = await inviteTo(A.page, 'Борис', { mode: 'Против Фишера', color: 'Белые' });
    check(/за белых/.test(seen), `r3: composer preview «${seen.trim()}»`);
    await B.page.waitForSelector('.invites .invite.fischer', { timeout: T });
    const line = await B.page.textContent('.invites .invite .iv-line');
    await shot(B.page, 'r3-fischer-toast');
    bug('BUG-056', /за белых/.test(line), `friend's toast shows the same team colour as the composer promised («${line}»)`);
    const live = await B.page.textContent('.invites [aria-live=assertive]');
    check(/2 на 1|Фишера/.test(live), `r3: live region mentions Фишер («${live}»)`);
    await Promise.all([A, B].map((x) => x.ctx.close()));
  }

  // ================================================================ r4 + r5 + r6: one sender with several friends
  if (run('r4') || run('r5') || run('r6')) {
    const B = await device('r4b', { name: 'Борис' });
    const A = await device('r4a', { name: 'Аня' });
    const C = await device('r4c', { name: 'Вера' });
    await befriend(A, B);
    await befriend(A, C);
    await openFriends(A.page);
    await waitOnline(A.page, 'Борис');
    await waitOnline(A.page, 'Вера');

    if (run('r4')) {
      // A invites Борис, then — while waiting — Вера. Борис accepts the first invitation.
      await inviteTo(A.page, 'Борис');
      check(await A.page.isEnabled(`${rowSel('Вера')} .btn-invite`), 'r4: «Пригласить» for another friend stays enabled while one invitation waits');
      await inviteTo(A.page, 'Вера');
      await B.page.waitForSelector('.invites .invite .iv-accept', { timeout: T });
      await C.page.waitForSelector('.invites .invite .iv-accept', { timeout: T });
      await B.page.click('.invites .invite .iv-accept');
      const bIn = await inGame(B.page, 12000);
      const aIn = await inGame(A.page, 3000);
      await shot(B.page, 'r4-first-friend-after-accept');
      const bErr = await B.page.textContent('.screen-online .on-join').then((x) => x.replace(/\s+/g, ' ').trim().slice(0, 120)).catch(() => '');
      await shot(A.page, 'r4-sender-after-accept');
      bug('BUG-057', bIn && aIn, `the first invited friend can still join after a second invitation went out (Борис in game: ${bIn}, Аня: ${aIn}; Борис sees «${bErr}»)`);
      // clean up: everyone back to the menu, Вера declines
      await C.page.click('.invites .invite .iv-later').catch(() => {});
      for (const P of [A, B]) {
        const btn = P.page.locator('.on-leave');
        if (await btn.isVisible().catch(() => false)) {
          await btn.click();
          await btn.click();
        }
      }
      await sleep(500);
    }

    if (run('r5')) {
      // Вера and Борис play a live game (Вера invites Борис); then Аня invites Борис
      const D = await device('r5d', { name: 'Дина' });
      await befriend(D, B);
      await openFriends(D.page);
      await waitOnline(D.page, 'Борис');
      await inviteTo(D.page, 'Борис', { color: 'Белые' });
      await B.page.waitForSelector('.invites .invite .iv-accept', { timeout: T });
      await B.page.click('.invites .invite .iv-accept');
      const ok = (await inGame(B.page)) && (await inGame(D.page));
      check(ok, 'r5: Борис and Дина are in a live game');
      if (ok) {
        await mv(D.page, 'e2', 'e4');
        await B.page.waitForFunction(() => document.querySelectorAll('.on-game .moves .m[data-ply]').length === 1, null, { timeout: T });
        await mv(B.page, 'e7', 'e5');
        await D.page.waitForFunction(() => document.querySelectorAll('.on-game .moves .m[data-ply]').length === 2, null, { timeout: T });
        await B.page.evaluate(() => (window.__sounds.length = 0));
        await openFriends(A.page);
        await A.page.waitForSelector(`${rowSel('Борис')}[data-presence=ingame]`, { timeout: T }).catch(() => {});
        check(/в партии/.test(await A.page.textContent(`${rowSel('Борис')} .fr-name span`)), `r5: Аня sees Борис «${await A.page.textContent(`${rowSel('Борис')} .fr-name span`)}»`);
        await inviteTo(A.page, 'Борис');
        await B.page.waitForSelector('.invites .invite .iv-accept', { timeout: T });
        check(!(await B.page.evaluate(() => window.__sounds.includes('inviteReceived'))), 'r5: no invitation sound during my own live game');
        check(!(await B.page.evaluate(() => document.activeElement?.closest('.invites'))), 'r5: the toast does not take focus during the game');
        await shot(B.page, 'r5-toast-during-game');
        await B.page.click('.invites .invite .iv-accept');
        await sleep(2500);
        const opp = await B.page.textContent(`${G} .on-opp`).catch(() => '');
        const dMoves = await D.page.$$eval(`${G} .moves .m[data-ply]`, (x) => x.length).catch(() => -1);
        await sleep(1500);
        const dOpp = await D.page.textContent(`${G} .on-opp`).then((x) => x.replace(/\s+/g, ' ').trim()).catch(() => '');
        await shot(D.page, 'r5-abandoned-opponent');
        const warned = await B.page.$('.invites .invite, .on-banner, [role=alertdialog]').then((x) => !!x);
        await shot(B.page, 'r5-after-accept-during-game');
        bug('BUG-058', /Дина/.test(opp) || warned === true && /Дина/.test(opp), `«Принять» during a live game does not silently leave it (Борис's opponent now: «${opp.replace(/\s+/g, ' ').trim().slice(0, 40)}», Дина's moves ${dMoves}, Дина sees «${dOpp.slice(0, 60)}»)`);
      }
      await D.ctx.close();
      for (const P of [A, B]) {
        const btn = P.page.locator('.on-leave');
        if (await btn.isVisible().catch(() => false)) {
          await btn.click();
          await btn.click();
        }
      }
    }

    if (run('r6')) {
      // four friends invite Борис at about the same time
      const E = await device('r6e', { name: 'Егор' });
      const F = await device('r6f', { name: 'Фёдор' });
      await befriend(E, B);
      await befriend(F, B);
      await B.page.click('.tab[data-tab=menu]');
      const senders = [[A, 'Аня'], [C, 'Вера'], [E, 'Егор'], [F, 'Фёдор']];
      // Вера must be a friend of Борис too
      await befriend(C, B);
      await B.page.click('.tab[data-tab=menu]');
      await B.page.evaluate(() => (window.__sounds.length = 0));
      await B.page.focus('.tab[data-tab=menu]');
      for (const [P] of senders) {
        await openFriends(P.page);
        await waitOnline(P.page, 'Борис');
      }
      for (const [P] of senders) {
        await inviteTo(P.page, 'Борис');
        await sleep(400);
      }
      await B.page.waitForFunction(() => document.querySelectorAll('.invites .invite').length >= 4, null, { timeout: T }).catch(() => {});
      await sleep(500);
      const vis = await toastCount(B.page);
      const more = await B.page.textContent('.invites .iv-more:not([hidden])').catch(() => '');
      await shot(B.page, 'r6-stack');
      check(vis === 3, `r6: 3 cards visible (${vis})`);
      check(/Ещё 1 приглашение/.test(more), `r6: «${more}»`);
      const names = await B.page.$$eval('.invites .invite:not([hidden]) .iv-name', (x) => x.map((e) => e.textContent));
      check(names[0] === 'Фёдор', `r6: newest first (${names.join(', ')})`);
      const nSound = await B.page.evaluate(() => window.__sounds.filter((s) => s === 'inviteReceived').length);
      check(nSound === 4, `r6: one sound per invitation (${nSound})`);
      check(await B.page.evaluate(() => document.activeElement?.matches('.tab[data-tab=menu]')), 'r6: focus stays where it was');
      const live = await B.page.textContent('.invites [aria-live=assertive]');
      check(/^Фёдор приглашает сыграть/.test(live), `r6: live text announces the newest («${live.slice(0, 40)}…»)`);
      await B.page.keyboard.press('F6');
      const f6 = await B.page.evaluate(() => document.activeElement?.closest('.invite')?.querySelector('.iv-name')?.textContent);
      check(f6 === 'Фёдор', `r6: F6 → the newest card (${f6})`);
      await B.page.keyboard.press('Escape');
      await sleep(400);
      const after = await B.page.$$eval('.invites .invite:not([hidden]):not(.leaving) .iv-name', (x) => x.map((e) => e.textContent));
      check(!after.includes('Фёдор') && after.length === 3, `r6: Esc = «Позже» → card gone, the hidden one moves up (${after.join(', ')})`);
      check(await B.page.locator('.invites .iv-more').isHidden(), 'r6: «Ещё N» gone');
      const badge = await B.page.textContent('.tb-friends .tb-badge');
      check(badge === '4', `r6: badge counts unanswered invitations incl. «Позже» (${badge})`);
      await B.page.click('.tb-friends');
      await B.page.waitForSelector('.fr-strip.fr-in', { timeout: T });
      const strips = await B.page.$$eval('.fr-strip.fr-in', (x) => x.length);
      check(strips === 4, `r6: «… приглашает · Принять» strip in 4 friend rows (${strips})`);
      await shot(B.page, 'r6-friends-with-invites');
      await Promise.all([E, F].map((x) => x.ctx.close()));
    }
    await Promise.all([A, B, C].map((x) => x.ctx.close()));
  }

  // ================================================================ r7 notifications
  if (run('r7')) {
    const COUNT = () => {
      window.__perm = 0;
      const orig = Notification.requestPermission.bind(Notification);
      Notification.requestPermission = (...a) => {
        window.__perm++;
        return orig(...a);
      };
    };
    const A = await device('r7a', { name: 'Дима' });
    const B = await device('r7b', { name: 'Лена', notifications: false, init: COUNT });
    await befriend(A, B);
    await openFriends(B.page);
    await sleep(500);
    check((await B.page.evaluate(() => window.__perm)) === 0, 'r7: permission is not asked on load / on «Друзья»');
    check(await B.page.isVisible('.fr-notif-btn'), 'r7: «Разрешить уведомления» button');
    await B.ctx.grantPermissions(['notifications'], { origin: `http://127.0.0.1:${PORT}` });
    await B.page.click('.fr-notif-btn');
    await B.page.waitForSelector('.fr-notif-on', { timeout: 5000 }).catch(() => {});
    check((await B.page.evaluate(() => window.__perm)) === 1 && (await B.page.isVisible('.fr-notif-on')), 'r7: the button asks once → «Уведомления включены»');
    await B.page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await openFriends(A.page);
    await waitOnline(A.page, 'Лена');
    const notes = async () => {
      for (let i = 0; i < 100; i++) {
        const n = await B.page.evaluate(async () => {
          const reg = await navigator.serviceWorker.getRegistration();
          const l = reg ? await reg.getNotifications() : [];
          return l.length ? l.map((x) => x.tag) : null;
        });
        if (n) return n;
        await sleep(200);
      }
      return null;
    };
    // hidden → «Отклонить» from the notification
    await B.page.evaluate(() => {
      window.__khodHidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await inviteTo(A.page, 'Лена', { time: '10+0' });
    const n1 = await notes();
    check(!!n1, 'r7: system notification while the tab is hidden');
    const sw = B.ctx.serviceWorkers()[0];
    if (n1 && sw) {
      await sw.evaluate((tag) => self.__khodNotificationClick(tag, 'decline'), n1[0]);
      const st = await A.page.waitForSelector(`${rowSel('Лена')} .fr-strip[data-state=declined]`, { timeout: T }).then((e) => e.textContent()).catch(() => '');
      check(/пока не может играть/.test(st), `r7: «Отклонить» in the notification → sender «${st.trim()}»`);
      check((await B.page.$$eval('.invites .invite:not(.leaving)', (x) => x.length)) === 0, 'r7: the in-page toast is gone too');
      // click on the body (no action) → accept
      await sleep(6500);
      await inviteTo(A.page, 'Лена', { time: '10+0' });
      const n2 = await notes();
      if (n2) {
        await sw.evaluate((tag) => self.__khodNotificationClick(tag, ''), n2[0]);
        const both = (await inGame(B.page)) && (await inGame(A.page));
        check(both, 'r7: click on the notification body → accepted, both in the game');
      } else check(false, 'r7: second notification');
    }
    await Promise.all([A, B].map((x) => x.ctx.close()));
  }

  // ================================================================ r8 storage denied
  if (run('r8')) {
    const DENY = () => {
      Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('denied', 'SecurityError'); } });
    };
    const S = await device('r8', { init: DENY });
    await openFriends(S.page);
    const c1 = await myCode(S.page);
    await S.page.reload();
    await S.page.waitForSelector('.screen-menu:not([hidden])');
    await openFriends(S.page);
    const c2 = await myCode(S.page);
    const text = await S.page.textContent('.screen-friends');
    await shot(S.page, 'r8-storage-denied-friends');
    check(c1 !== c2, `r8: without storage the code is new on every load (${c1} → ${c2})`);
    bug('BUG-059', c1 === c2 || /не сохран|не запомн|новый код|временн/i.test(text), '«Друзья» warns that the code / friends will not survive a reload');
    await S.ctx.close();
  }

  // ================================================================ r9 artifact build
  if (run('r9')) {
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 860 } });
    const page = await ctx.newPage();
    let ws = 0;
    page.on('websocket', () => ws++);
    page.on('pageerror', (e) => errors.push(`r9 [pageerror] ${e.message}`));
    await page.goto(AURL, { waitUntil: 'commit' });
    const splash = await page.waitForSelector('#khod-splash', { state: 'attached', timeout: 4000 }).then(() => true).catch(() => false);
    check(splash, 'r9: artifact build has the launch splash');
    await page.waitForSelector('.screen-menu:not([hidden])', { timeout: T });
    await page.click('.tb-friends');
    await page.waitForSelector('.fr-artifact', { timeout: T });
    const t = await page.textContent('.fr-artifact');
    check(/работают на сайте и в приложении/.test(t), 'r9: «Друзья» explains where friends work');
    const links = await page.$$eval('.fr-artifact a', (x) => x.map((a) => a.textContent.trim() + '→' + a.getAttribute('href')));
    check(links.length === 2 && /Открыть сайт→https:/.test(links[0]) && /Скачать приложение→https:/.test(links[1]), `r9: links ${links.join(' | ')}`);
    await shot(page, 'r9-artifact-friends');
    await sleep(1500);
    check(ws === 0, `r9: no WebSocket connections in the artifact build (${ws})`);
    check(await page.locator('.tb-friends .tb-badge').isHidden(), 'r9: no badge');
    await ctx.close();
  }
} catch (e) {
  check(false, 'aborted: ' + (e.stack || e.message));
}

check(errors.length === 0, `no console errors/warnings${errors.length ? ':\n   ' + errors.join('\n   ') : ''}`);
console.log(bugs.length ? `\nbug checks failing: ${[...new Set(bugs)].join(', ')}` : '');
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
await browser.close();
http.close();
ahttp.close();
await mq.close();
process.exit(failures ? 1 : 0);
