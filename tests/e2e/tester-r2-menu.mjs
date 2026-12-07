// chess-tester round 2 — bots (levels 1–6: name, icon, Elo, engine options), random colour, bot loses on time,
// «Продолжить партию» for a bot game, install button states with a stubbed window.claude, dock icon once,
// and screenshots + overflow checks of menu / bots / online / settings at 1400×900 and 390×844, light/dark.
// Screenshots → $SHOTS (default /mnt/project-files/chess/screenshots/tester-round2).
import { check, clickSq, dragSq, finish, launch, newPage, DESKTOP, PHONE, URL, P, waitIdle, waitPlies } from './lib.mjs';

const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/tester-round2';
const shot = async (page, name, full = false) => {
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: full });
};
const UCI_HOOK = () => {
  window.__uci = [];
  const W = window.Worker;
  window.Worker = class extends W {
    postMessage(m, ...r) {
      if (typeof m === 'string') window.__uci.push(m);
      return super.postMessage(m, ...r);
    }
  };
  window.__sounds = [];
  window.__khodSound = (n) => window.__sounds.push(n);
};
const waitEngine = (page) => page.waitForFunction(() => !/загружается/.test(document.querySelector('.screen-play .notice')?.textContent ?? ''), null, { timeout: 30000 });

const browser = await launch();
const NAMES = ['Кнопка', 'Рыжик', 'Сыч', 'Гранит', 'Гадюка', 'Кощей'];
const ELO = [800, 1100, 1400, 1700, 2000, 2400];
const MOVETIME = [100, 200, 300, 400, 600, 1000];

// ------------------------------------------------------------------ levels 1–6
{
  const { page, ctx } = await newPage(browser, 'levels');
  await page.addInitScript(UCI_HOOK);
  await page.goto(URL);
  await page.waitForSelector('.screen-menu:not([hidden])');
  const icons = [];
  for (let L = 1; L <= 6; L++) {
    await page.click('.tab[data-tab=menu]');
    await page.click('.mn-tile[data-tile=bots]');
    await page.click(`.bp-bot[data-level="${L}"]`);
    const card = await page.$eval(`.bp-bot[data-level="${L}"]`, (c) => ({ t: c.textContent, svg: c.querySelector('svg')?.outerHTML.length ?? 0 }));
    check(card.t.includes(NAMES[L - 1]) && card.t.includes(`≈ ${ELO[L - 1]}`) && card.t.includes(`Уровень ${L}`), `bot card ${L}: ${NAMES[L - 1]} ≈ ${ELO[L - 1]}`);
    await page.click('.bp-setup .seg button:has-text("Белые")');
    await page.click('.bp-setup .seg button:has-text("Без часов")');
    await page.click('.bp-startbar .btn-primary');
    await page.waitForSelector('.screen-play:not([hidden])');
    await waitEngine(page);
    const opp = await page.$eval(`${P} .players:not(.me-card)`, (c) => ({ name: c.querySelector('b')?.textContent, text: c.textContent, icon: c.querySelector('.bi')?.innerHTML ?? '' }));
    check(opp.name === NAMES[L - 1] && opp.text.includes(`≈ ${ELO[L - 1]}`) && opp.text.includes(`уровень ${L}`), `level ${L}: opponent card ${opp.name} · ${opp.text.replace(/\s+/g, ' ').slice(0, 40)}`);
    icons.push(opp.icon);
    await page.evaluate(() => (window.__uci = []));
    // levels 1–2 sometimes play a random move without asking the engine: try a few moves
    let uci = [];
    for (const [i, [f, t]] of [['a2', 'a3'], ['h2', 'h3'], ['b2', 'b3'], ['g2', 'g3']].entries()) {
      await dragSq(page, f, t);
      await waitPlies(page, 2 * (i + 1), 30000);
      await waitIdle(page);
      uci = await page.evaluate(() => window.__uci.slice());
      if (uci.some((x) => /^go .*movetime/.test(x) && !/depth/.test(x))) break;
    }
    const go = uci.filter((x) => x.startsWith('go') && /movetime/.test(x) && !/depth/.test(x));
    const opts = uci.filter((x) => /setoption name (UCI_LimitStrength|UCI_Elo|Skill Level)/.test(x));
    const strength = L <= 2 ? opts.some((x) => /Skill Level value 0\b/.test(x)) /* LimitStrength=false is only re-sent on change */ : opts.some((x) => new RegExp(`UCI_Elo value ${ELO[L - 1]}\\b`).test(x));
    check(strength, `level ${L}: engine strength options (${opts.join(' | ')})`);
    check(go.some((x) => new RegExp(`movetime ${MOVETIME[L - 1]}\\b`).test(x)), `level ${L}: movetime ${MOVETIME[L - 1]} (${go.join(' | ')})`);
    const pgn = await page.evaluate(() => JSON.parse(localStorage.getItem('khod:game.current.v1') || '{}')?.snap?.level);
    check(pgn === L, `level ${L} saved with the game (${pgn})`);
  }
  check(new Set(icons).size === 6 && icons.every((x) => x.length > 100), 'six different bot icons on the opponent card');

  // random colour
  const colours = [];
  for (let i = 0; i < 10; i++) {
    await page.click('.tab[data-tab=menu]');
    await page.click('.mn-tile[data-tile=bots]');
    await page.click('.bp-setup .seg button:has-text("Случайно")');
    await page.click('.bp-startbar .btn-primary');
    await page.waitForSelector('.screen-play:not([hidden])');
    await page.waitForTimeout(150);
    colours.push(await page.$eval(`${P} .board`, (b) => b.dataset.orient));
  }
  check(colours.includes('w') && colours.includes('b'), `«Случайно» gives both colours (${colours.join('')})`);
  check(JSON.parse(await page.evaluate(() => localStorage.getItem('khod:settings.v1'))).color === 'random', '«Случайно» is remembered as random (not the drawn colour)');
  await ctx.close();
}

// ------------------------------------------------------------------ the bot loses on time + continue card as Black
{
  const { page, ctx } = await newPage(browser, 'botflag');
  await page.addInitScript(UCI_HOOK);
  await page.goto(URL);
  await page.click('.mn-tile[data-tile=bots]');
  await page.click('.bp-bot[data-level="6"]');
  await page.click('.bp-setup .seg button:has-text("Белые")');
  await page.click('.bp-setup .seg button:has-text("3+2")');
  await page.click('.bp-startbar .btn-primary');
  await waitEngine(page);
  await dragSq(page, 'e2', 'e4');
  await waitPlies(page, 2, 30000);
  await waitIdle(page);
  // give the bot 300 ms, then make a move and reload before it answers
  await page.addInitScript(() => {
    if (sessionStorage.getItem('botflag')) return;
    sessionStorage.setItem('botflag', '1');
    const k = 'khod:game.current.v1';
    const v = JSON.parse(localStorage.getItem(k));
    if (v?.clock) v.clock.b = 300;
    localStorage.setItem(k, JSON.stringify(v));
  });
  await dragSq(page, 'g1', 'f3');
  await page.reload();
  await page.waitForSelector('.screen-menu:not([hidden])');
  const meta = await page.textContent('.mn-continue .mn-meta').catch(() => '');
  check(/Ход соперника/.test(meta) && /у вас/.test(meta), `continue card while the bot is to move (${meta})`);
  await page.click('.mn-continue .btn-primary');
  await page.waitForSelector(`${P} .gameover:not([hidden])`, { timeout: 10000 }).catch(() => {});
  const over = await page.textContent(`${P} .gameover`).catch(() => '');
  check(/Победа/.test(over) && /Время истекло/.test(over), `the bot runs out of time → «Победа», «Время истекло» (${over.replace(/\s+/g, ' ').slice(0, 50)})`);
  await page.waitForTimeout(300);
  check((await page.evaluate(() => window.__sounds)).includes('win'), 'win sound when the bot flags');
  const hist = JSON.parse(await page.evaluate(() => localStorage.getItem('khod:history.v1')));
  const hs = Array.isArray(hist) ? hist : hist?.games ?? [];
  check(hs.length === 1 && hs[0].reason === 'timeout' && hs[0].result === '1-0', `saved once as 1-0 on time (${hs.map((x) => x.result + '/' + x.reason)})`);
  await page.click('.tab[data-tab=menu]');
  check(!(await page.isVisible('.mn-continue')), 'no «Продолжить» card after the game ended on time');
  await shot(page, 'bot-flag-win');
  await ctx.close();
}

// ------------------------------------------------------------------ install button with a stubbed window.claude
async function installCase(tag, stub) {
  const { page, ctx } = await newPage(browser, tag);
  await page.addInitScript(stub);
  await page.goto(URL);
  await page.waitForSelector('.screen-menu:not([hidden])');
  await page.waitForTimeout(5000);
  return { page, ctx };
}
{
  const { page, ctx } = await installCase('inst-installed', () => {
    window.__calls = [];
    window.claude = { use: async (n) => (n === 'desktop' ? { install: { state: async () => 'installed', request: async () => window.__calls.push('request'), open: async () => window.__calls.push('open') } } : null) };
  });
  check(/Открыть приложение/.test(await page.textContent('.mn-install')) && (await page.isVisible('.mn-install')), 'installed → «Открыть приложение»');
  check((await page.evaluate(() => window.__calls)).length === 0, 'installed: nothing called without a click');
  await page.click('.mn-install');
  await page.waitForTimeout(300);
  check(JSON.stringify(await page.evaluate(() => window.__calls)) === '["open"]', `click → open() only (${await page.evaluate(() => window.__calls)})`);
  await ctx.close();
}
for (const [tag, use] of [
  ['unavailable', "async (n) => (n === 'desktop' ? { install: { state: async () => 'unavailable', request: async () => {} } } : null)"],
  ['not_granted', "async () => 'not_granted'"],
  ['state-throws', "async (n) => (n === 'desktop' ? { install: { state: () => { throw new Error('x'); } } } : null)"],
  ['use-rejects', "() => Promise.reject(new Error('nope'))"],
  ['use-hangs', '() => new Promise(() => {})'],
]) {
  const { page, ctx } = await installCase('inst-' + tag, new Function(`window.claude = { use: ${use} };`));
  check(await page.$eval('.mn-install', (b) => b.hidden), `install button hidden when ${tag}`);
  await ctx.close();
}
{
  // available, but request() fails → error line; no request without a click
  const { page, ctx } = await installCase('inst-fail', () => {
    window.__req = 0;
    window.claude = { use: async (n) => (n === 'desktop' ? { install: { state: async () => 'available', request: async () => { window.__req++; throw new Error('denied'); } } } : null) };
  });
  check((await page.evaluate(() => window.__req)) === 0, 'available: request() not called before a click');
  await page.click('.mn-install');
  await page.waitForTimeout(500);
  check((await page.evaluate(() => window.__req)) === 1, 'click → request() once');
  check(await page.isVisible('.mn-err'), `failed install shows an error line (${await page.textContent('.mn-err').catch(() => '')})`);
  check(/Установить приложение/.test(await page.textContent('.mn-install')) && !(await page.$eval('.mn-install', (b) => b.disabled)), 'button usable again after a failed install');
  await shot(page, 'install-failed');
  await ctx.close();
}
{
  // inside the app window: dock icon once, also after navigating around
  const { page, ctx } = await installCase('dock', () => {
    window.__icons = 0;
    window.__setOptions = 0;
    window.claude = { use: async (n) => (n === 'desktop' ? { app: { dock: { setIcon: async () => window.__icons++ }, window: { setOptions: () => window.__setOptions++ } }, install: { state: async () => 'installed' } } : null) };
  });
  for (const t of ['bots', 'online']) {
    await page.click(`.mn-tile[data-tile=${t}]`);
    await page.click('.tab[data-tab=menu]');
  }
  await page.click('.tab[data-tab=play]');
  await page.click('.tab[data-tab=menu]');
  await page.waitForTimeout(1000);
  check((await page.evaluate(() => window.__icons)) === 1, `dock icon set exactly once (${await page.evaluate(() => window.__icons)})`);
  check((await page.evaluate(() => window.__setOptions)) === 0, 'window.setOptions never called');
  check(await page.$eval('.mn-install', (b) => b.hidden), 'no install button inside the app window');
  await ctx.close();
}

// ------------------------------------------------------------------ visual: menu / bots / online / settings
async function overflow(page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const bad = [];
    if (document.documentElement.scrollWidth > vw + 1) bad.push(`page scrollWidth ${document.documentElement.scrollWidth} > ${vw}`);
    for (const el of document.querySelectorAll('body *')) {
      if (el.closest('[hidden], dialog:not([open])')) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.position === 'fixed' && r.right <= vw + 1) continue;
      if (r.right > vw + 1 || r.left < -1) {
        // inside a horizontally scrolling container is fine
        let p = el.parentElement, scrolls = false;
        while (p) {
          const s = getComputedStyle(p);
          if (/(auto|scroll|hidden|clip)/.test(s.overflowX) && p !== document.body && p !== document.documentElement) { scrolls = true; break; }
          p = p.parentElement;
        }
        if (!scrolls) bad.push(`${el.tagName.toLowerCase()}.${[...el.classList].join('.')} ${Math.round(r.left)}..${Math.round(r.right)}`);
      }
    }
    return bad.slice(0, 5);
  });
}
async function clipped(page, sel) {
  // text that does not fit its box (ellipsis or overflow) in visible buttons / headings
  return page.evaluate((sel) => [...document.querySelectorAll(sel)].filter((e) => !e.closest('[hidden]') && e.offsetParent && e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent.trim().slice(0, 30)), sel);
}
for (const [vp, vtag] of [[DESKTOP, 'desktop'], [PHONE, 'phone']]) {
  for (const scheme of ['light', 'dark']) {
    const { page, ctx } = await newPage(browser, `vis-${vtag}-${scheme}`, { viewport: vp, colorScheme: scheme });
    await page.goto(URL + '#dev-online');
    await page.waitForSelector('.screen-menu:not([hidden])');
    await page.waitForTimeout(400);
    const tag = `${vtag}-${scheme}`;
    let o = await overflow(page);
    check(o.length === 0, `${tag} menu: no horizontal overflow ${o.join('; ')}`);
    await shot(page, `vis-menu-${tag}`);
    await page.click('.mn-tile[data-tile=bots]');
    await page.waitForTimeout(300);
    await shot(page, `vis-bots-${tag}`);
    o = await overflow(page);
    check(o.length === 0, `${tag} bots: no horizontal overflow ${o.join('; ')}`);
    const cl = await clipped(page, '.bp-bot b, .bp-bot .bp-elo, .bp-setup .seg button, .bp-summary');
    check(cl.length === 0, `${tag} bots: no clipped labels ${cl.join('; ')}`);
    // the sticky «Начать» bar must not cover the controls above it at the end of the page (phone)
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(200);
    const cover = await page.evaluate(() => {
      const bar = document.querySelector('.bp-startbar')?.getBoundingClientRect();
      const tabs = document.querySelector('.tabs')?.getBoundingClientRect();
      const ctrls = [...document.querySelectorAll('.bp-setup .seg, .bp-setup label')].map((e) => e.getBoundingClientRect());
      const hit = ctrls.filter((r) => bar && r.bottom > bar.top + 1 && r.top < bar.bottom - 1);
      const underTabs = bar && tabs && getComputedStyle(document.querySelector('.tabs')).position === 'fixed' && bar.bottom > tabs.top + 1;
      return { hit: hit.length, underTabs: !!underTabs };
    });
    check(cover.hit === 0 && !cover.underTabs, `${tag} bots: start bar covers nothing and sits above the tab bar (${JSON.stringify(cover)})`);
    await shot(page, `vis-bots-end-${tag}`);
    await page.click('.tab[data-tab=menu]');
    await page.click('.mn-tile[data-tile=online]');
    await page.waitForSelector('a[data-dev=tabs]', { timeout: 8000 });
    await page.click('a[data-dev=tabs]');
    await page.waitForSelector('.on-create .btn-primary');
    o = await overflow(page);
    check(o.length === 0, `${tag} online lobby: no horizontal overflow ${o.join('; ')}`);
    await shot(page, `vis-online-${tag}`);
    await page.click('.on-create .btn-primary');
    await page.waitForSelector('.on-code');
    o = await overflow(page);
    check(o.length === 0, `${tag} online waiting: no horizontal overflow ${o.join('; ')}`);
    await shot(page, `vis-online-waiting-${tag}`);
    await page.click('.top button[aria-label="Настройки"]');
    await page.waitForSelector('dialog[open]');
    const dlg = await page.$eval('dialog[open]', (d) => {
      const r = d.getBoundingClientRect();
      return { fits: r.left >= 0 && r.right <= window.innerWidth + 1, scroll: d.scrollHeight > d.clientHeight + 1 ? 'scrolls' : 'fits', h: Math.round(r.height), vh: window.innerHeight };
    });
    check(dlg.fits && dlg.h <= dlg.vh, `${tag} settings dialog fits the viewport (${JSON.stringify(dlg)})`);
    await shot(page, `vis-settings-${tag}`);
    await page.keyboard.press('Escape');
    await ctx.close();
  }
}

await finish(browser);
