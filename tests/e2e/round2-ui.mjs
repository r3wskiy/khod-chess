// Round 2 UI: menu, bot picker, sounds (stubbed AudioContext counts plays), drag animation, bot clocks + flag,
// install button hidden in a plain browser, online play via #dev-online (two boards on one page, two pages).
// Screenshots → $SHOTS (default /mnt/project-files/chess/screenshots/round2-ui).
import { check, clickSq, dragSq, finish, launch, newPage, PHONE, DESKTOP, URL, screenPieces, waitIdle, waitPlies } from './lib.mjs';

const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/round2-ui';
const shot = async (page, name, full = false) => {
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: full });
};

/** Fake Web Audio: records every sound name (via the app's test hook) and counts oscillator starts. */
const AUDIO_STUB = () => {
  window.__sounds = [];
  window.__starts = 0;
  window.__khodSound = (n) => window.__sounds.push(n);
  const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} });
  const node = (extra = {}) => ({ connect: (x) => x, disconnect() {}, ...extra });
  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.destination = node();
      window.__ctxCount = (window.__ctxCount || 0) + 1;
    }
    get currentTime() { return performance.now() / 1000; }
    resume() { this.state = 'running'; return Promise.resolve(); }
    createGain() { return node({ gain: param() }); }
    createBiquadFilter() { return node({ type: 'lowpass', frequency: param(), Q: param() }); }
    createBuffer(_c, len) { const d = new Float32Array(len); return { getChannelData: () => d }; }
    createBufferSource() { return node({ buffer: null, start() { window.__starts++; }, stop() {} }); }
    createOscillator() { return node({ type: 'sine', frequency: param(), start() { window.__starts++; }, stop() {} }); }
  }
  window.AudioContext = FakeAudioContext;
};
const sounds = (page) => page.evaluate(() => window.__sounds.slice());
const ctxCount = (page) => page.evaluate(() => window.__ctxCount || 0);

const browser = await launch();

// ---------------------------------------------------------------- 1. menu + install hidden + bot game with sounds
{
  const { page } = await newPage(browser, 'menu');
  await page.addInitScript(AUDIO_STUB);
  await page.goto(URL);
  await page.waitForSelector('.screen-menu:not([hidden])');
  check(await page.isVisible('.mn-tile[data-tile=bots]'), 'menu is the start screen');
  check((await page.$$('.mn-tile')).length === 6, 'six menu tiles');
  check((await page.$$('.mn-stack .bi')).length === 6, 'six bot icons in the main tile');
  check(await page.$eval('.tab[data-tab=menu]', (t) => t.getAttribute('aria-current') === 'page'), 'Меню tab is current');
  check((await ctxCount(page)) === 0, 'no AudioContext before a user gesture');
  await page.waitForTimeout(4600); // getDesktop() gives up after 4 s in a plain browser
  check(await page.$eval('.mn-install', (b) => b.hidden), 'install button hidden in a plain browser');
  check((await page.$$('.mn-continue:not([hidden])')).length === 0, 'no «Продолжить» card without an unfinished game');

  // bot picker
  await page.click('.mn-tile[data-tile=bots]');
  await page.waitForSelector('.screen-bots:not([hidden])');
  check((await ctxCount(page)) === 1, 'AudioContext created on the first gesture');
  check((await page.$$('.bp-bot')).length === 6, 'six bot cards');
  await page.click('.bp-bot[data-level="2"]');
  await page.keyboard.press('ArrowRight');
  check(await page.$eval('.bp-bot[data-level="3"]', (c) => c.getAttribute('aria-checked') === 'true'), 'arrow keys move the selection');
  await page.click('.bp-setup .seg button:has-text("Белые")');
  await page.click('.bp-setup .seg button:has-text("3+2")');
  check(/Сыч · белыми · 3 мин \+ 2 с/.test(await page.textContent('.bp-summary')), 'summary line');
  await page.click('.bp-startbar .btn-primary');
  await page.waitForSelector('.screen-play:not([hidden])');
  await page.waitForFunction(() => !/загружается/.test(document.querySelector('.screen-play .notice')?.textContent ?? ''), null, { timeout: 30000 });
  check((await page.textContent('.screen-play .players b')) === 'Сыч', 'opponent card shows the bot name');
  check(!!(await page.$('.screen-play .players .bi svg')), 'opponent card shows the bot icon');
  check((await sounds(page)).includes('start'), 'start sound on a new game');
  check(await page.isVisible('.screen-play .me-card .clock'), 'clocks shown for a timed bot game');
  check((await page.textContent('.screen-play .me-card .clock')) === '3:00', 'player clock starts at 3:00');

  // drag animation: lift, ghost, outline on the legal square
  const a = await (await page.$('.screen-play .sq[data-sq="e2"]')).boundingBox();
  const b = await (await page.$('.screen-play .sq[data-sq="e4"]')).boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 6, a.y + a.height / 2, { steps: 2 });
  await page.mouse.move(b.x + b.width / 2 + 10, b.y + b.height / 2 - 12, { steps: 6 });
  await page.waitForTimeout(120);
  const drag = await page.evaluate(() => {
    const p = document.querySelector('.screen-play .piece.dragging');
    return { tr: p?.style.transform ?? '', ghost: !!document.querySelector('.screen-play .ghost'), over: document.querySelector('.screen-play .sq.over')?.dataset.sq, filter: p ? getComputedStyle(p).filter : '' };
  });
  check(/scale\(1\.12\)/.test(drag.tr), `dragged piece lifted with scale 1.12 (${drag.tr})`);
  check(drag.ghost, 'ghost piece on the origin square');
  check(drag.over === 'e4', `legal square under the pointer outlined (${drag.over})`);
  check(/drop-shadow/.test(drag.filter), 'lift shadow');
  await shot(page, 'drag-desktop-light');
  await page.mouse.up();
  const settling = await page.$eval('.screen-play .piece[data-code=wP]', () => !!document.querySelector('.screen-play .piece.settling'));
  check(settling, 'dropped piece settles (transition class)');
  await page.waitForTimeout(60);
  let s = await sounds(page);
  check(s.at(-1) === 'move' || s.includes('move'), `move sound on the drop (${s.join(',')})`);
  // clocks start after both first moves (as online)
  await page.waitForTimeout(200);
  const oppRun0 = await page.$eval('.screen-play .players:not(.me-card) .clock', (c) => c.classList.contains('run'));
  check(!oppRun0, 'first move is free: no clock runs yet');
  await waitPlies(page, 2);
  await waitIdle(page);
  s = await sounds(page);
  check(s.filter((x) => ['move', 'capture', 'check', 'castle'].includes(x)).length >= 2, `engine move made a sound too (${s.join(',')})`);
  await page.waitForTimeout(1200);
  const myClock = await page.$eval('.screen-play .me-card .clock', (c) => ({ t: c.textContent, run: c.classList.contains('run') }));
  check(myClock.run && myClock.t !== '3:00', `player clock running after the reply (${myClock.t})`);
  await shot(page, 'game-clock-desktop-light');

  // illegal drop → illegal sound, piece returns
  const n0 = (await sounds(page)).length;
  await dragSq(page, 'd2', 'd5');
  await page.waitForTimeout(250);
  s = await sounds(page);
  check(s.slice(n0).includes('illegal'), 'illegal drop → illegal sound');
  check((await screenPieces(page)).d2 === 'wP', 'piece returned to d2 after an illegal drop');
  // browsing the history is silent
  const n1 = (await sounds(page)).length;
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('End');
  await page.waitForTimeout(200);
  check((await sounds(page)).length === n1, 'no sounds while browsing moves');
  // mute
  await page.click('.top .sound-btn');
  check((await page.getAttribute('.top .sound-btn', 'aria-pressed')) === 'false', 'header mute button toggles');
  const n2 = (await sounds(page)).length;
  await clickSq(page, 'g1');
  await clickSq(page, 'f3');
  await page.waitForTimeout(200);
  const oppRun = await page.$eval('.screen-play .players:not(.me-card) .clock', (c) => c.classList.contains('run'));
  check(oppRun, 'bot clock runs while it thinks');
  await waitPlies(page, 4);
  await waitIdle(page);
  check((await sounds(page)).length === n2, 'muted: no sounds');
  check(JSON.parse(await page.evaluate(() => localStorage.getItem('khod:settings.v1'))).sound === false, 'mute persisted in settings');
  await page.click('.top .sound-btn');

  // settings dialog: sound section
  await page.click('.top button[aria-label="Настройки"]');
  check(await page.isVisible('dialog[open] input[type=range]'), 'settings: volume slider');
  await page.fill('dialog[open] input[type=range]', '40');
  check(JSON.parse(await page.evaluate(() => localStorage.getItem('khod:settings.v1'))).volume === 0.4, 'volume persisted');
  await shot(page, 'settings-desktop-light');
  await page.keyboard.press('Escape');

  // menu now offers «Продолжить партию»
  await page.click('.tab[data-tab=menu]');
  check(await page.isVisible('.mn-continue'), '«Продолжить партию» card for the unfinished bot game');
  check(/Против Сыча/.test(await page.textContent('.mn-continue h2')), 'continue card names the bot');
  check(/3\+2, у вас/.test(await page.textContent('.mn-continue .mn-meta')), 'continue card shows the clock');
  await shot(page, 'menu-continue-desktop-light');
  await page.click('.mn-continue .btn-primary');
  check(await page.isVisible('.screen-play'), 'continue → Игра');

  // flag: set the player's saved clock to 1.5 s and reload
  // (edited before the app starts: the page itself saves the clock on pagehide)
  await page.addInitScript(() => {
    if (sessionStorage.getItem('flagged')) return;
    sessionStorage.setItem('flagged', '1');
    const k = 'khod:game.current.v1';
    const v = JSON.parse(localStorage.getItem(k));
    v.clock.w = 1500;
    localStorage.setItem(k, JSON.stringify(v));
  });
  await page.reload();
  await page.click('.mn-continue .btn-primary');
  await page.waitForSelector('.screen-play .gameover:not([hidden])', { timeout: 8000 }).catch(() => {});
  const over = await page.textContent('.screen-play .gameover').catch(() => '');
  check(/Поражение/.test(over) && /Время истекло/.test(over), `flag → loss on time (${over.slice(0, 40)})`);
  await page.waitForTimeout(300);
  check((await sounds(page)).includes('lose'), 'lose sound on flag');
  const hist = JSON.parse(await page.evaluate(() => localStorage.getItem('khod:history.v1')));
  const hs = Array.isArray(hist) ? hist : hist.games;
  check(hs?.[0]?.reason === 'timeout', 'lost-on-time game saved to history');
  await page.context().close();
}

// ---------------------------------------------------------------- 2. online unavailable (plain) + no dev link
{
  const { page } = await newPage(browser, 'online-plain');
  await page.goto(URL);
  await page.click('.mn-tile[data-tile=online]');
  await page.waitForSelector('.on-unavail p', { timeout: 8000 });
  await page.waitForTimeout(4500);
  check(/работает в приложении Claude/.test(await page.textContent('.on-unavail')), 'ONLINE_UNAVAILABLE text without the room capability');
  check((await page.$$('a[data-dev]')).length === 0, 'no dev demo link without #dev-online');
  await page.context().close();
}

// ---------------------------------------------------------------- 3. two boards on one page (#dev-online)
async function demoPage(tag, viewport, scheme) {
  const { page } = await newPage(browser, tag, { viewport, colorScheme: scheme });
  await page.addInitScript(AUDIO_STUB);
  await page.goto(URL + '#dev-online');
  await page.click('.mn-tile[data-tile=online]');
  await page.waitForSelector('a[data-dev=demo]', { timeout: 8000 });
  await page.click('a[data-dev=demo]');
  await page.waitForSelector('.on-demo .on-create');
  return page;
}
const L = '.on-demo > .on-view:nth-child(1)';
const R = '.on-demo > .on-view:nth-child(2)';
{
  const page = await demoPage('demo', { width: 1600, height: 1000 }, 'light');
  await page.click(`${L} .on-create .seg button:has-text("Белые")`);
  await page.click(`${L} .on-create .seg button:has-text("5+3")`);
  await page.click(`${L} .on-create .btn-primary`);
  await page.waitForSelector(`${L} .on-code`);
  const code = await page.getAttribute(`${L} .on-code`, 'data-code');
  check(/^[a-z0-9]{6}$/.test(code), `code created (${code})`);
  await shot(page, 'online-demo-waiting');
  check((await page.inputValue(`${R} .on-codein`)).toLowerCase() === code, 'demo: code filled in for player 2');
  await page.click(`${R} .on-join .btn-primary`);
  await page.waitForSelector(`${L} .on-game:not([hidden])`, { timeout: 8000 });
  await page.waitForSelector(`${R} .on-game:not([hidden])`, { timeout: 8000 });
  check(true, 'both players entered the game');
  check((await sounds(page)).includes('opponentJoined'), 'opponentJoined sound');
  check((await page.$eval(`${R} .board`, (b) => b.dataset.orient)) === 'b', 'guest plays Black (board flipped)');
  const LG = `${L} .on-game`, RG = `${R} .on-game`;
  await clickSq(page, 'e2', LG);
  await clickSq(page, 'e4', LG);
  await page.waitForFunction((s) => document.querySelectorAll(`${s} .moves .m[data-ply]`).length === 1, RG, { timeout: 5000 });
  await dragSq(page, 'e7', 'e5', RG);
  await page.waitForFunction((s) => document.querySelectorAll(`${s} .moves .m[data-ply]`).length === 2, LG, { timeout: 5000 });
  await clickSq(page, 'g1', LG);
  await clickSq(page, 'f3', LG);
  await page.waitForFunction((s) => document.querySelectorAll(`${s} .moves .m[data-ply]`).length === 3, RG, { timeout: 5000 });
  const ml = await page.$$eval(`${LG} .moves .m[data-ply]`, (x) => x.map((e) => e.textContent.trim()).join(' '));
  const mr = await page.$$eval(`${RG} .moves .m[data-ply]`, (x) => x.map((e) => e.textContent.trim()).join(' '));
  check(ml === mr && /e4 e5 Кf3/.test(ml), `move lists agree (${ml} | ${mr})`);
  const clk = await page.$eval(`${RG} .on-side .on-me .clock`, (c) => c.classList.contains('run')).catch(() => false);
  check(clk, 'Black clock running on Black’s turn');
  await page.waitForTimeout(1100);
  // draw offer → decline
  await page.click(`${RG} .on-actions button:has-text("Предложить ничью")`).catch(() => {});
  await clickSq(page, 'b8', RG);
  await clickSq(page, 'c6', RG);
  await page.waitForFunction((s) => document.querySelectorAll(`${s} .moves .m[data-ply]`).length === 4, LG, { timeout: 5000 });
  await page.click(`${LG} .on-actions button:has-text("Предложить ничью")`);
  await page.waitForSelector(`${RG} .on-banner:has-text("предлагает ничью")`, { timeout: 5000 });
  check(true, 'draw offer banner for the opponent');
  await shot(page, 'online-demo-draw-offer');
  await page.click(`${RG} .on-banner button:has-text("Отклонить")`);
  await page.waitForSelector(`${LG} .on-banner:has-text("отклонил")`, { timeout: 5000 }).catch(() => {});
  check(await page.isVisible(`${LG} .on-banner:has-text("отклонил")`), 'decline shown to the offerer');
  // resign → game over, rematch
  await page.click(`${RG} .on-actions button:has-text("Сдаться")`);
  await page.click(`${RG} .on-actions button:has-text("Точно сдаться?")`);
  await page.waitForSelector(`${LG} .on-banner:has-text("Победа")`, { timeout: 5000 });
  check(true, 'winner sees «Победа — сдача»');
  check(await page.isVisible(`${RG} .on-banner:has-text("Поражение")`), 'loser sees «Поражение»');
  await page.waitForTimeout(400);
  const s = await sounds(page);
  check(s.includes('win') && s.includes('lose'), `win + lose sounds (${s.slice(-4).join(',')})`);
  await shot(page, 'online-demo-over');
  await page.click(`${LG} .on-banner button:has-text("Реванш")`);
  await page.waitForSelector(`${RG} .on-banner:has-text("предлагает реванш")`, { timeout: 5000 });
  await page.click(`${RG} .on-banner button:has-text("Играть")`);
  await page.waitForFunction((s) => document.querySelector(`${s} .board`)?.dataset.orient === 'w', RG, { timeout: 5000 });
  check(true, 'rematch: colours swapped');
  const fresh = await page.waitForFunction((s) => document.querySelectorAll(`${s} .moves .m[data-ply]`).length === 0, LG, { timeout: 5000 }).then(() => true, () => false);
  check(fresh, 'rematch: new game on both boards');
  await shot(page, 'online-demo-rematch');
  await page.context().close();
}

// ---------------------------------------------------------------- 4. two pages (BroadcastChannel dev transport), phone + desktop
{
  const { ctx, page: p1 } = await newPage(browser, 'tab1', { viewport: DESKTOP });
  p1.on('dialog', (d) => d.dismiss());
  await p1.addInitScript(AUDIO_STUB);
  const p2 = await ctx.newPage();
  p2.on('pageerror', (e) => console.log('tab2 pageerror', e.message));
  for (const p of [p1, p2]) {
    await p.goto(URL + '#dev-online');
    await p.click('.mn-tile[data-tile=online]');
    await p.waitForSelector('a[data-dev=tabs]', { timeout: 8000 });
    await p.click('a[data-dev=tabs]');
    await p.waitForSelector('.on-create .btn-primary', { timeout: 8000 });
  }
  await p1.fill('.on-name', 'Аня');
  await p1.click('.on-create .seg button:has-text("Белые")');
  await p1.click('.on-create .seg button:has-text("10+0")');
  await p1.click('.on-create .btn-primary');
  await p1.waitForSelector('.on-code');
  await shot(p1, 'online-lobby-code-desktop-light');
  const code = await p1.getAttribute('.on-code', 'data-code');
  await p2.fill('.on-name', 'Борис');
  await p2.fill('.on-codein', code.toUpperCase());
  await p2.keyboard.press('Enter');
  await p1.waitForSelector('.on-game:not([hidden])', { timeout: 10000 });
  await p2.waitForSelector('.on-game:not([hidden])', { timeout: 10000 });
  check(true, 'two pages joined over BroadcastChannel');
  check((await p1.textContent('.on-side .on-pl b')) === 'Борис', 'opponent name on the host page');
  await clickSq(p1, 'd2', '.on-game');
  await clickSq(p1, 'd4', '.on-game');
  await p2.waitForFunction(() => document.querySelectorAll('.on-game .moves .m[data-ply]').length === 1, null, { timeout: 5000 });
  await p2.waitForTimeout(400); // opponent move slides (--t-slide-opp)
  check((await screenPieces(p2, '.on-game')).d4 === 'wP', 'move arrived on the other page');
  await clickSq(p2, 'd7', '.on-game');
  await clickSq(p2, 'd5', '.on-game');
  await p1.waitForFunction(() => document.querySelectorAll('.on-game .moves .m[data-ply]').length === 2, null, { timeout: 5000 });
  await p1.waitForTimeout(1200);
  await shot(p1, 'online-game-desktop-light');
  await shot(p2, 'online-game-guest-desktop');
  // menu continue card for the running online game
  await p1.click('.tab[data-tab=menu]');
  check(await p1.isVisible('.mn-continue'), 'continue card for the online game');
  check(/Борис/.test(await p1.textContent('.mn-continue h2')), 'continue card names the online opponent');
  await p1.click('.mn-continue .btn-primary');
  check(await p1.isVisible('.on-game'), 'continue → online game');
  // phone view of the same game
  await p2.setViewportSize(PHONE);
  await p2.waitForTimeout(300);
  await shot(p2, 'online-game-phone-light');
  await ctx.close();
}

// ---------------------------------------------------------------- 5. screenshots: menu / bots / online lobby, desktop + phone, light + dark
for (const [vp, vtag] of [[DESKTOP, 'desktop'], [PHONE, 'phone']]) {
  for (const scheme of ['light', 'dark']) {
    const { page, ctx } = await newPage(browser, `shots-${vtag}-${scheme}`, { viewport: vp, colorScheme: scheme });
    await page.goto(URL + '#dev-online');
    await page.waitForSelector('.screen-menu:not([hidden])');
    await shot(page, `menu-${vtag}-${scheme}`);
    await page.click('.mn-tile[data-tile=bots]');
    await page.click('.bp-bot[data-level="6"]');
    await shot(page, `bots-${vtag}-${scheme}`);
    await page.click('.bp-setup .seg button:has-text("5+3")');
    await page.click('.bp-startbar .btn-primary');
    await page.waitForFunction(() => !/загружается/.test(document.querySelector('.screen-play .notice')?.textContent ?? ''), null, { timeout: 30000 });
    await clickSq(page, 'e2');
    await clickSq(page, 'e4');
    await waitPlies(page, 2);
    await waitIdle(page);
    await page.waitForTimeout(800);
    await shot(page, `game-${vtag}-${scheme}`);
    await page.click('.tab[data-tab=menu]');
    await shot(page, `menu-continue-${vtag}-${scheme}`);
    await page.click('.mn-tile[data-tile=online]');
    await page.waitForSelector('a[data-dev=tabs]', { timeout: 8000 });
    await page.click('a[data-dev=tabs]');
    await page.waitForSelector('.on-create .btn-primary');
    await shot(page, `online-lobby-${vtag}-${scheme}`);
    await page.click('.on-create .btn-primary');
    await page.waitForSelector('.on-code');
    await page.fill('.on-codein', 'abc');
    await shot(page, `online-waiting-${vtag}-${scheme}`, vtag === 'phone');
    await ctx.close();
  }
}
{
  const page = await demoPage('demo-dark', { width: 1600, height: 1000 }, 'dark');
  await page.click(`${L} .on-create .btn-primary`);
  await page.waitForSelector(`${L} .on-code`);
  await page.click(`${R} .on-join .btn-primary`);
  await page.waitForSelector(`${R} .on-game:not([hidden])`, { timeout: 8000 });
  await page.waitForTimeout(800);
  await shot(page, 'online-demo-dark');
  await page.context().close();
}

// ---------------------------------------------------------------- 6. desktop capability (stubbed window.claude)
{
  // browser with the desktop capability: «Установить приложение», request() only on click
  const { page, ctx } = await newPage(browser, 'desktop-available');
  await page.addInitScript(() => {
    window.__req = 0;
    setTimeout(() => {
      window.claude = {
        use: async (n) =>
          n === 'desktop' ? { install: { state: async () => (window.__req ? 'installed' : 'available'), request: async () => { window.__req++; }, open: async () => { window.__open = 1; } } } : null,
      };
    }, 300);
  });
  await page.goto(URL);
  await page.waitForSelector('.mn-install:not([hidden])', { timeout: 6000 }).catch(() => {});
  check(/Установить приложение/.test(await page.textContent('.mn-install')) && (await page.isVisible('.mn-install')), 'install button when state() = available');
  check((await page.evaluate(() => window.__req)) === 0, 'install.request() not called without a click');
  await page.click('.mn-install');
  await page.waitForFunction(() => /Открыть приложение/.test(document.querySelector('.mn-install')?.textContent ?? ''), null, { timeout: 4000 }).catch(() => {});
  check((await page.evaluate(() => window.__req)) === 1, 'click → install.request()');
  check(/Открыть приложение/.test(await page.textContent('.mn-install')), 'after install: «Открыть приложение»');
  await shot(page, 'menu-install-desktop-light');
  await ctx.close();
}
{
  // inside the installed app window: dock icon set once from appicon.svg, no install button
  const { page, ctx } = await newPage(browser, 'desktop-app');
  await page.addInitScript(() => {
    window.__icons = [];
    window.claude = { use: async (n) => (n === 'desktop' ? { app: { dock: { setIcon: async (png) => window.__icons.push(png) } }, install: { state: async () => 'installed' } } : null) };
  });
  await page.goto(URL);
  await page.waitForFunction(() => window.__icons.length > 0, null, { timeout: 6000 }).catch(() => {});
  const icons = await page.evaluate(() => window.__icons.map((x) => (typeof x === 'string' ? x.slice(0, 22) + ':' + x.length : typeof x)));
  check(icons.length === 1 && icons[0].startsWith('data:image/png;base64,'), `dock icon set once with a PNG (${icons.join(',')})`);
  const size = await page.evaluate(() => new Promise((r) => { const i = new Image(); i.onload = () => r(i.width + 'x' + i.height); i.src = window.__icons[0]; }));
  check(size === '256x256', `dock icon is 256px (${size})`);
  await page.waitForTimeout(500);
  check(await page.$eval('.mn-install', (b) => b.hidden), 'no install button inside the app window');
  await ctx.close();
}

await finish(browser);
