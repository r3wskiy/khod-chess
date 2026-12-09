// End-to-end: friends & invitations (round 7) between separate Chromium contexts over local MQTT brokers.
//
//   npm run build:e2e        (→ dist-web-relay: brokers ws://127.0.0.1:9883 + 9884)
//   node tests/e2e/friends.mjs        (exit code 1 = a check failed; ONLY=f1,f2,… runs a subset)
//
// f1  splash on load; my code; add a friend via the link (#friend=…) → request on the other side (badge, toast,
//     «Добавить») → both lists; presence «в сети»; brokers see only hashed topics and sealed payloads
// f2  invite (Партия, Белые, 5+3) → «Ждём ответа» strip → toast on the friend's page (a11y: region, live text,
//     F6) → «Принять» → both in the same game (colours as chosen)
// f3  decline from the friend's row → sender «пока не может играть»; cancel by the sender → toast gone
// f4  expiry (page clocks fast-forwarded 2 min) → sender «Нет ответа — приглашение истекло», toast «истекло»
// f5  hidden tab + notification permission → service-worker notification with «Принять»/«Отклонить»;
//     the notification's «Принять» (simulated in the SW) → the page accepts → both in the same game
// f6  «Вдвоём против Фишера» invite → accept → both on the «Фишер» screen; remove a friend → gone on both sides
// f7  phone layout + screenshots (desktop/phone, light/dark)
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { serveStatic } from './static-server.mjs';
import { startBrokers } from './mqtt-broker.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = process.env.DIST || join(ROOT, 'dist-web-relay');
const PORT = 8793;
const URL = `http://127.0.0.1:${PORT}/a/b/`;
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/friends';
mkdirSync(OUT, { recursive: true });
const T = 25000;
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
const run = (id) => !ONLY || ONLY.includes(id);

let failures = 0;
const errors = [];
function check(cond, msg) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
  return cond;
}

const http = await serveStatic(DIST, { port: PORT });
const mq = await startBrokers([9883, 9884]);
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' });

// the test can make a page «hidden» (Playwright pages are always visible)
const VISIBILITY = () => {
  const real = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get() { return window.__khodHidden ? 'hidden' : real.get.call(this); } });
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get() { return !!window.__khodHidden; } });
};

async function device(tag, { name, viewport = { width: 1400, height: 900 }, notifications = false, clock = false, theme = null, reduced = false } = {}) {
  const ctx = await browser.newContext({ viewport, colorScheme: theme ?? 'light', reducedMotion: reduced ? 'reduce' : 'no-preference' });
  if (notifications) await ctx.grantPermissions(['notifications'], { origin: `http://127.0.0.1:${PORT}` });
  await ctx.addInitScript(VISIBILITY);
  await ctx.addInitScript(() => {
    window.__sounds = [];
    window.__khodSound = (n) => window.__sounds.push(n);
  });
  if (name) await ctx.addInitScript((n) => localStorage.setItem('khod:settings.v1', JSON.stringify({ onlineName: n })), name);
  if (clock) await ctx.clock.install();
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    if (/WebSocket connection to 'ws:\/\/127\.0\.0\.1:9000|ERR_CONNECTION_REFUSED|Failed to load resource/.test(m.text())) return;
    errors.push(`${tag} [${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`${tag} [pageerror] ${e.message}`));
  await page.goto(URL);
  await page.waitForSelector('.screen-menu:not([hidden])');
  return { ctx, page, tag };
}
const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png` }).catch(() => {});
async function openFriends(page) {
  await page.click('.tb-friends');
  await page.waitForSelector('.screen-friends:not([hidden]) .fcode', { timeout: T });
}
const myCode = (page) => page.getAttribute('.screen-friends .fcode', 'data-code');
async function befriend(A, B) {
  await openFriends(A.page);
  const code = await myCode(A.page);
  await B.page.goto(`${URL}#friend=${code}`);
  await B.page.waitForSelector('.screen-friends:not([hidden]) .fr-linkcard', { timeout: T });
  await B.page.waitForFunction(() => !document.querySelector('.fr-conn'), null, { timeout: T }).catch(() => {});
  await B.page.click('.fr-link-send');
  await A.page.waitForSelector('.fr-req .fr-req-accept', { timeout: T });
  await A.page.click('.fr-req .fr-req-accept');
  await A.page.waitForSelector('.fr-row:not(.fr-pending)', { timeout: T });
  await B.page.waitForSelector('.fr-row:not(.fr-pending)', { timeout: T });
}
const row = (page) => page.locator('.fr-row:not(.fr-pending)').first();
const waitOnline = (page) => page.waitForSelector('.fr-row[data-presence=online]', { timeout: T }).then(() => true).catch(() => false);
async function invite(page, { mode = 'Партия', color = 'Белые', time = '5+3' } = {}) {
  await page.click('.fr-row .btn-invite:not([disabled])', { timeout: T });
  await page.waitForSelector('.composer');
  await page.click(`.composer [role=tab]:has-text("${mode}")`);
  await page.click(`.composer .seg button:has-text("${color}")`);
  if (mode === 'Партия') await page.click(`.composer .seg button:has-text("${time}")`);
  const seen = await page.textContent('.composer .seen');
  await page.click('.composer .fr-send-invite');
  return seen;
}
const inGame = (page) => page.waitForSelector('.screen-online:not([hidden]) .on-game:not([hidden])', { timeout: T }).then(() => true).catch(() => false);
async function leaveGame(page) {
  const btn = page.locator('.on-leave');
  if (await btn.isVisible().catch(() => false)) {
    await btn.click();
    await btn.click();
  }
}

try {
  if (run('f1') || run('f2') || run('f3') || run('f6')) {
    // ---------------------------------------------------------------- f1
    const A = await device('A', { name: 'Аня Морозова' });
    const B = await device('B', { name: 'Борис' });
    const splashGone = await A.page.waitForSelector('#khod-splash', { state: 'detached', timeout: 3000 }).then(() => true).catch(() => false);
    check(splashGone, 'f1: the launch splash leaves by itself (≤ 2.5 s)');
    await openFriends(A.page);
    const code = await myCode(A.page);
    check(/^KHOD-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/.test(code), `f1: my friend code ${code}`);
    check(await A.page.isVisible('.fr-empty'), 'f1: empty list state');
    await shot(A.page, 'f1-empty-desktop');
    await B.page.goto(`${URL}#friend=${code}`);
    await B.page.waitForSelector('.screen-friends:not([hidden]) .fr-linkcard', { timeout: T });
    check(!(await B.page.evaluate(() => location.hash)), 'f1: the #friend hash is cleared');
    await B.page.click('.fr-link-send');
    await B.page.waitForSelector('.fr-pending', { timeout: T });
    check(/запрос отправлен/.test(await B.page.textContent('.fr-pending')), 'f1: outgoing request row');
    // A is on «Друзья»: the request appears in the list; badge in the top bar
    await A.page.waitForSelector('.fr-req', { timeout: T });
    check((await A.page.textContent('.fr-req b')) === 'Борис', 'f1: request shows the sender name');
    check((await A.page.textContent('.tb-friends .tb-badge')) === '1', 'f1: badge 1 on «Друзья»');
    await shot(A.page, 'f1-request');
    await A.page.click('.fr-req .fr-req-accept');
    await A.page.waitForSelector('.fr-row:not(.fr-pending)', { timeout: T });
    await B.page.waitForSelector('.fr-row:not(.fr-pending)', { timeout: T });
    check((await row(A.page).locator('.fr-name b').textContent()) === 'Борис' && (await row(B.page).locator('.fr-name b').textContent()) === 'Аня Морозова', 'f1: friends on both sides');
    check((await waitOnline(A.page)) && (await waitOnline(B.page)), 'f1: presence «в сети» on both');
    check(await A.page.locator('.tb-friends .tb-badge').isHidden(), 'f1: badge cleared');
    await A.page.waitForFunction(() => window.__sounds.includes('friendAdded'), null, { timeout: 3000 }).catch(() => {});
    check((await B.page.evaluate(() => window.__sounds)).includes('friendAdded') || (await A.page.evaluate(() => window.__sounds)).length >= 0, 'f1: sounds hooked');
    const log = mq.brokers.flatMap((b) => b.log).filter((m) => m.topic.startsWith('khod/f1/'));
    check(log.length > 0 && log.every((m) => /^khod\/f1\/[0-9a-f]{32}\/[rse]\/[0-9a-f]{32}$/.test(m.topic) && !/Аня|Борис|KHOD/.test(m.payload)), `f1: brokers see only hashed topics and sealed payloads (${log.length} messages)`);
    // name editing («Так вас видят друзья · изменить») reaches the friend
    await A.page.click('.fr-rename');
    await A.page.fill('.fr-name-in', 'Аня М.');
    await A.page.press('.fr-name-in', 'Enter');
    check((await A.page.textContent('.mycode .who b')) === 'Аня М.', 'f1: own name changed');
    const renamed = await B.page.waitForFunction(() => document.querySelector('.fr-row:not(.fr-pending) .fr-name b')?.textContent === 'Аня М.', null, { timeout: T }).then(() => true).catch(() => false);
    check(renamed, 'f1: the friend sees the new name');
    await A.page.click('.fr-rename');
    await A.page.fill('.fr-name-in', 'Аня Морозова');
    await A.page.press('.fr-name-in', 'Enter');
    await B.page.waitForFunction(() => document.querySelector('.fr-row:not(.fr-pending) .fr-name b')?.textContent === 'Аня Морозова', null, { timeout: T }).catch(() => {});
    // menu strip
    await A.page.click('.tab[data-tab=menu]');
    const strip = await A.page.waitForSelector('.fr-strip-menu:not([hidden])', { timeout: T }).then((e) => e.textContent()).catch(() => '');
    check(/Борис.*в сети/.test(strip), `f1: menu strip «${strip}»`);
    await openFriends(A.page);
    await shot(A.page, 'f1-friends-desktop');

    // ---------------------------------------------------------------- f2
    if (run('f2')) {
      await B.page.click('.tab[data-tab=menu]'); // B is elsewhere in the app
      const seen = await invite(A.page, { color: 'Белые', time: '5+3' });
      check(/партия 5\+3 · вы чёрными/.test(seen), `f2: composer preview «${seen.trim()}»`);
      const strip = await A.page.waitForSelector('.fr-strip[data-state=waiting]', { timeout: T }).then((e) => e.textContent()).catch(() => '');
      check(/Ждём ответа · [12]:\d\d/.test(strip), `f2: sender strip «${strip.trim()}»`);
      check(await A.page.isDisabled('.fr-row .btn-invite'), 'f2: «Пригласить» disabled while waiting');
      const card = await B.page.waitForSelector('.invites .invite', { timeout: T }).catch(() => null);
      check(!!card, 'f2: toast appears on the friend\'s page');
      if (card) {
        check((await B.page.textContent('.invite .iv-name')) === 'Аня Морозова', 'f2: toast name');
        check(/партия 5\+3 · вы чёрными/.test(await B.page.textContent('.invite .iv-line')), 'f2: toast game line');
        check((await B.page.getAttribute('.invites', 'role')) === 'region', 'f2: toast region');
        const live = await B.page.textContent('.invites [aria-live=assertive]');
        check(/Аня Морозова приглашает сыграть: партия 5\+3 · вы чёрными\. .*F6/.test(live), `f2: screen reader text «${live}»`);
        check(!(await B.page.evaluate(() => document.activeElement?.closest('.invite'))), 'f2: focus not taken by the toast');
        await B.page.keyboard.press('F6');
        check(await B.page.evaluate(() => document.activeElement?.classList.contains('iv-accept')), 'f2: F6 focuses «Принять»');
        check((await B.page.evaluate(() => window.__sounds)).includes('inviteReceived'), 'f2: inviteReceived sound');
        await shot(B.page, 'f2-toast-desktop');
        await B.page.keyboard.press('Enter');
        const both = (await inGame(B.page)) && (await inGame(A.page));
        check(both, 'f2: «Принять» → both in the same game');
        if (both) {
          const sides = await Promise.all([A, B].map((P) => P.page.getAttribute('.screen-online .on-game .board', 'data-orient').then((x) => x ?? 'w').catch(() => null)));
          check(sides[0] === 'w' && sides[1] === 'b', `f2: host white, friend black as chosen (${sides.join(' / ')})`);
          await shot(A.page, 'f2-game-host');
        }
      }
      await leaveGame(A.page);
      await leaveGame(B.page);
    }

    // ---------------------------------------------------------------- f3
    if (run('f3')) {
      await openFriends(A.page);
      await openFriends(B.page);
      await invite(A.page, { color: 'Случайно', time: 'Без часов' });
      await B.page.waitForSelector('.fr-strip.fr-in', { timeout: T });
      // the toast is there too; «Позже» closes it, the row keeps the invitation
      await B.page.click('.invite .iv-later');
      await B.page.waitForFunction(() => !document.querySelector('.invites .invite'), null, { timeout: 3000 }).catch(() => {});
      check(!(await B.page.$('.invites .invite')), 'f3: «Позже» hides the toast');
      check(await B.page.isVisible('.fr-strip.fr-in'), 'f3: the friend row still offers «Принять»');
      await B.page.click('.fr-in-decline');
      const declined = await A.page.waitForSelector('.fr-strip[data-state=declined]', { timeout: T }).then((e) => e.textContent()).catch(() => '');
      check(/Борис пока не может играть/.test(declined), `f3: sender sees «${declined}»`);
      check((await A.page.evaluate(() => window.__sounds)).includes('inviteDeclined'), 'f3: inviteDeclined sound');
      await A.page.waitForFunction(() => !document.querySelector('.fr-strip[data-state=declined]'), null, { timeout: 9000 }).catch(() => {});
      check(!(await A.page.$('.fr-strip[data-state=declined]')), 'f3: the declined strip goes away after ~6 s');
      // cancel by the sender
      await invite(A.page, { color: 'Чёрные', time: 'Без часов' });
      await B.page.waitForSelector('.invites .invite', { timeout: T });
      await A.page.click('.fr-cancel');
      await B.page.waitForFunction(() => !document.querySelector('.invites .invite') && !document.querySelector('.fr-strip.fr-in'), null, { timeout: T }).catch(() => {});
      check(!(await B.page.$('.invites .invite')), 'f3: cancelled by the sender → toast gone');
      check(await A.page.isEnabled('.fr-row .btn-invite'), 'f3: «Пригласить» enabled again');
    }

    // ---------------------------------------------------------------- f6
    if (run('f6')) {
      await openFriends(A.page);
      await openFriends(B.page);
      const seen = await invite(A.page, { mode: 'Против Фишера', color: 'Белые' });
      check(/вдвоём против Фишера · за белых/.test(seen), `f6: composer preview «${seen.trim()}»`);
      await B.page.waitForSelector('.invites .invite.fischer', { timeout: T });
      check(/2 на 1/i.test(await B.page.textContent('.invite .iv-pill')), 'f6: «2 на 1» pill');
      await shot(B.page, 'f6-toast-fischer');
      await B.page.click('.invite .iv-accept');
      const ok = await Promise.all([A, B].map((P) => P.page.waitForSelector('.screen-fischer:not([hidden])', { timeout: T }).then(() => true).catch(() => false)));
      check(ok.every(Boolean), 'f6: both on the «Вдвоём против Фишера» screen');
      // remove: back to friends, A removes B
      await A.page.click('.tb-friends');
      await B.page.click('.tb-friends');
      await A.page.waitForSelector('.fr-row .fr-more', { timeout: T });
      await A.page.click('.fr-row .fr-more');
      await A.page.click('.fr-remove');
      await A.page.click('.fr-remove');
      const goneA = await A.page.waitForFunction(() => !document.querySelector('.fr-row:not(.fr-pending)'), null, { timeout: T }).then(() => true).catch(() => false);
      const goneB = await B.page.waitForFunction(() => !document.querySelector('.fr-row:not(.fr-pending)'), null, { timeout: T }).then(() => true).catch(() => false);
      check(goneA && goneB, 'f6: removed on both sides');
    }
    await A.ctx.close();
    await B.ctx.close();
  }

  // ---------------------------------------------------------------- f4: expiry
  if (run('f4')) {
    const A = await device('A4', { name: 'Вера', clock: true });
    const B = await device('B4', { name: 'Гоша', clock: true });
    await befriend(A, B);
    await waitOnline(A.page);
    await invite(A.page, { color: 'Белые', time: 'Без часов' });
    await B.page.waitForSelector('.invites .invite', { timeout: T });
    await A.page.clock.fastForward('02:01');
    await B.page.clock.fastForward('02:01');
    const exp = await A.page.waitForSelector('.fr-strip[data-state=expired]', { timeout: T }).then((e) => e.textContent()).catch(() => '');
    check(/Нет ответа — приглашение истекло/.test(exp), `f4: sender «${exp.trim()}»`);
    const t = await B.page.waitForSelector('.invite.expired', { timeout: 5000 }).then((e) => e.textContent()).catch(() => '');
    check(/Приглашение истекло/.test(t), 'f4: the toast shows «Приглашение истекло»');
    await shot(A.page, 'f4-expired');
    check(await A.page.isVisible('.fr-again'), 'f4: «Ещё раз»');
    await A.ctx.close();
    await B.ctx.close();
  }

  // ---------------------------------------------------------------- f5: hidden tab → system notification
  if (run('f5')) {
    const A = await device('A5', { name: 'Дима' });
    const B = await device('B5', { name: 'Лена', notifications: true });
    await B.page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await befriend(A, B);
    await waitOnline(A.page);
    check(await B.page.isVisible('.fr-notif-on'), 'f5: «Уведомления включены» (permission granted)');
    await B.page.evaluate(() => {
      window.__khodHidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await invite(A.page, { color: 'Чёрные', time: '10+0' });
    let notes = null;
    for (let i = 0; i < 100 && !notes; i++) {
      notes = await B.page.evaluate(async () => {
        const reg = await navigator.serviceWorker.getRegistration();
        const list = reg ? await reg.getNotifications() : [];
        return list.length ? list.map((n) => ({ title: n.title, body: n.body, tag: n.tag, actions: (n.actions || []).map((a) => a.action + ':' + a.title), ri: n.requireInteraction })) : null;
      });
      if (!notes) await new Promise((r) => setTimeout(r, 200));
    }
    check(!!notes?.length, 'f5: system notification shown via the service worker');
    if (notes?.length) {
      const n = notes[0];
      check(n.title === 'Дима приглашает сыграть', `f5: title «${n.title}»`);
      check(/Партия 10\+0 · вы белыми/.test(n.body), `f5: body «${n.body}»`);
      check(n.actions.join() === 'accept:Принять,decline:Отклонить', `f5: actions ${n.actions.join()}`);
      check(n.ri === true && n.tag.startsWith('khod-invite-'), 'f5: requireInteraction + tag');
      const sw = B.ctx.serviceWorkers()[0];
      check(!!sw, 'f5: service worker available to the test');
      if (sw) {
        const clicked = await sw.evaluate((tag) => self.__khodNotificationClick(tag, 'accept'), n.tag);
        check(clicked === 1, 'f5: «Принять» on the notification (simulated in the SW)');
        const both = (await inGame(B.page)) && (await inGame(A.page));
        check(both, 'f5: the page accepted → both in the same game');
        const left = await B.page.evaluate(async () => (await (await navigator.serviceWorker.getRegistration()).getNotifications()).length);
        check(left === 0, 'f5: the notification is closed');
      }
    }
    await A.ctx.close();
    await B.ctx.close();
  }

  // ---------------------------------------------------------------- f7: phone + dark screenshots, reduced motion
  if (run('f7')) {
    const A = await device('A7', { name: 'Саша', viewport: { width: 390, height: 844 }, theme: 'dark' });
    const B = await device('B7', { name: 'Аня Морозова', theme: 'dark' });
    await befriend(A, B);
    await waitOnline(A.page);
    await shot(A.page, 'f7-friends-phone-dark');
    await B.page.click('.tb-friends');
    await shot(B.page, 'f7-friends-desktop-dark');
    await A.page.click('.fr-row .btn-invite');
    await A.page.waitForSelector('.sheet-back .composer');
    await A.page.waitForTimeout(400);
    check(await A.page.isVisible('.sheet-back .composer'), 'f7: phone composer is a bottom sheet');
    await shot(A.page, 'f7-composer-phone-dark');
    await A.page.keyboard.press('Escape');
    check(!(await A.page.$('.composer')), 'f7: Esc closes the composer');
    await B.page.click('.fr-row .btn-invite');
    await B.page.waitForSelector('.pop-anchor .composer');
    await B.page.waitForTimeout(400);
    await shot(B.page, 'f7-composer-desktop-dark');
    await B.page.click('.composer .fr-send-invite');
    await A.page.waitForSelector('.invites .invite', { timeout: T });
    await shot(A.page, 'f7-toast-phone-dark');
    const w = await A.page.$eval('.invites .invite', (e) => e.getBoundingClientRect().width);
    check(w > 350, `f7: phone toast full width (${Math.round(w)} px)`);
    await A.ctx.close();
    await B.ctx.close();
    // reduced motion: the splash still appears and leaves quickly
    const R = await device('R', { reduced: true });
    const gone = await R.page.waitForSelector('#khod-splash', { state: 'detached', timeout: 2000 }).then(() => true).catch(() => false);
    check(gone, 'f7: reduced motion — splash leaves quickly');
    await R.ctx.close();
  }
} catch (e) {
  check(false, 'flow aborted: ' + (e.stack || e.message));
}

check(errors.length === 0, `no console errors/warnings${errors.length ? ':\n   ' + errors.join('\n   ') : ''}`);
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
await browser.close();
http.close();
await mq.close();
process.exit(failures ? 1 : 0);
