// Tester (round 5): «Вдвоём против Фишера» UI — cutscene focus/keyboard/boss hold, bubble layout, out-of-turn
// feedback, end screens, review PGN, progress; online over #dev-online (artifact build).
//
//   npm run build            (dist/)
//   node tests/e2e/tester-r5-fischer.mjs      (ONLY=cut,layout,end,online; exit 1 = a check failed)
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { serveStatic } from './static-server.mjs';
import { FISCHER_LINES, FISCHER_QUOTES, fillFischerLine } from '../../design/fischer.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/tester-round5';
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
const http = await serveStatic(join(ROOT, 'dist'), { port: 8831 });
const URL = 'http://127.0.0.1:8831/a/b/';

const HOOK = (hook) => {
  window.__khodFischerTest = hook;
  window.__cuts = 0;
  window.__bubbles = [];
  window.__boardTops = [];
  new MutationObserver((ms) => {
    for (const m of ms)
      for (const n of m.addedNodes) {
        if (!(n instanceof HTMLElement)) continue;
        if (n.classList.contains('fi-stage')) window.__cuts++;
        if (n.classList.contains('fi-bubble')) window.__bubbles.push(`${n.dataset.q}:${n.dataset.id}:${n.dataset.text}`);
      }
  }).observe(document, { childList: true, subtree: true });
  // sample the board's top edge: a growing profile must not push the board around
  const sample = () => {
    const b = document.querySelector('.screen-fischer:not([hidden]) .fi-bwrap .board');
    const g = document.querySelector('.screen-fischer .fi-game');
    if (b && g && !g.hidden && !document.querySelector('.fi-stage')) {
      const t = Math.round(b.getBoundingClientRect().top);
      if (window.__boardTops.at(-1) !== t) window.__boardTops.push(t);
    }
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
};
function watch(page, tag) {
  page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && errors.push(`${tag} [${m.type()}] ${m.text()}`));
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
async function drag(p, from, to) {
  const a = await (await p.$(`${F} .sq[data-sq="${from}"]`)).boundingBox();
  const b = await (await p.$(`${F} .sq[data-sq="${to}"]`)).boundingBox();
  await p.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await p.mouse.down();
  await p.mouse.move(a.x + a.width / 2 + 8, a.y + a.height / 2 + 4, { steps: 3 });
  await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  await p.mouse.up();
}
const shot = (p, name) => p.screenshot({ path: `${OUT}/${name}.png` }).catch(() => {});
const stageGone = (p, t = 3000) => p.waitForSelector('.fi-stage', { state: 'detached', timeout: t }).then(() => true).catch(() => false);
const histRecs = (p) => p.evaluate(() => JSON.parse(localStorage.getItem('khod:history.v1') || '[]'));

async function localGame(p, { color = 'Белые', n1 = 'Аня', n2 = 'Миша' } = {}) {
  await p.goto(URL);
  await p.waitForSelector('.screen-menu:not([hidden]) .mn-boss');
  await p.click('.mn-boss [data-act=fischer-local]');
  await p.waitForSelector('.fi-local [data-act=local-start]');
  await p.fill('.fi-n1', n1);
  await p.fill('.fi-n2', n2);
  await p.click(`.fi-local .seg button:has-text("${color}")`);
  await p.click('[data-act=local-start]');
  await p.waitForSelector('.fi-stage');
}

// longest bubble texts (names cut to 12 by fillFischerLine)
const NAMES = { a: 'Александрина', b: 'Константинов', p: 'Александрина' };
const longestLine = Object.values(FISCHER_LINES).flat().map((l) => fillFischerLine(l.text, NAMES)).sort((a, b) => b.length - a.length)[0];
const longestQuote = FISCHER_QUOTES.filter((q) => q.confidence === 'primary').sort((a, b) => b.ru.length - a.ru.length)[0];

// ====================================================================== cutscene: focus, keyboard, boss hold
if (run('cut')) {
  const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'light' });
  await ctx.addInitScript(HOOK, { movetime: 150, minDelayMs: 300, script: ['e2e4'] });
  const p = await ctx.newPage();
  watch(p, 'cut');
  await localGame(p, { color: 'Чёрные' });
  await sleep(600);
  const focus = await p.evaluate(() => {
    const a = document.activeElement;
    return { inStage: !!a?.closest('.fi-stage'), tag: a?.tagName, cls: a?.className };
  });
  check(focus.inStage, `cutscene (aria-modal dialog): keyboard focus moves into it (active: ${focus.tag}.${focus.cls})`);
  // Tab must not reach the game behind the modal
  let leaked = false;
  for (let i = 0; i < 6; i++) {
    await p.keyboard.press('Tab');
    leaked ||= await p.evaluate(() => !!document.activeElement && document.activeElement !== document.body && !document.activeElement.closest('.fi-stage'));
  }
  check(!leaked, 'cutscene: Tab stays inside the dialog (focus trap)');
  // no board input: flip key, arrows, a click on the board area
  const orient0 = await p.getAttribute(`${F} .board`, 'data-orient');
  await p.keyboard.press('f');
  await p.keyboard.press('ArrowLeft');
  const hit = await p.evaluate(() => {
    const b = document.querySelector('.screen-fischer .board').getBoundingClientRect();
    const el = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return !!el?.closest('.fi-stage');
  });
  check(hit, 'cutscene covers the board (a click cannot reach a square)');
  check((await p.getAttribute(`${F} .board`, 'data-orient')) === orient0, '«F» during the cutscene does not flip the board');
  // boss held (team black → Fischer opens only after the scene)
  await sleep(2500);
  check((await plies(p)) === 0, 'boss held during the cutscene (no move at 3 s)');
  await shot(p, 'cut-3s-desktop-light');
  // not skipped: ends by itself ~8.4 s
  const gone = await stageGone(p, 7000);
  check(gone, 'cutscene ends by itself (≈ 8.4 s)');
  await waitPlies(p, 1, 8000).catch(() => {});
  check((await plies(p)) === 1, 'after the cutscene Fischer makes the first move');
  const after = await p.evaluate(() => ({ tag: document.activeElement?.tagName, inBoard: !!document.activeElement?.closest('.screen-fischer') }));
  check(after.tag !== 'BODY' || after.inBoard, `after the cutscene focus is restored to the game (active: ${after.tag})`);
  check((await p.evaluate(() => window.__cuts)) === 1, 'cutscene shown once');
  // tap after 1 s on a rematch card is covered by fischer-ui; here: resign → rematch card closes alone
  await ctx.close();

  // reduced motion: static card focus + countdown + boss held
  const ctx2 = await browser.newContext({ viewport: PHONE, colorScheme: 'dark', reducedMotion: 'reduce', hasTouch: true, isMobile: true });
  await ctx2.addInitScript(HOOK, { movetime: 150, minDelayMs: 200, script: ['e2e4'] });
  const q = await ctx2.newPage();
  watch(q, 'cut-rm');
  await localGame(q, { color: 'Чёрные' });
  await q.waitForSelector('.fi-stage.static');
  await sleep(300);
  check(await q.evaluate(() => document.activeElement?.classList.contains('startbtn')), 'static card: «Начать» button has focus (Enter/Space start)');
  check(await q.isVisible('.fi-stage .disc') && /Персонаж по мотивам/.test(await q.textContent('.fi-stage .disc')), 'static card: disclaimer visible');
  check(/«Я не верю в психологию/.test(await q.textContent('.fi-stage .cq')) && /— цитата, 1972/.test(await q.textContent('.fi-stage .cq')), 'static card: genuine quote with «— цитата, 1972»');
  const t1 = await q.textContent('.fi-stage .startbtn');
  await sleep(2100);
  const t2 = await q.textContent('.fi-stage .startbtn');
  check(/Начать · 6/.test(t1) && /Начать · [34]/.test(t2), `countdown ticks (${t1} → ${t2})`);
  check((await plies(q)) === 0, 'static card: boss held');
  await shot(q, 'cut-static-phone-dark');
  check(await stageGone(q, 6000), 'static card: starts at zero');
  await waitPlies(q, 1, 8000).catch(() => {});
  check((await plies(q)) === 1, 'static card: Fischer moves after the start');
  await ctx2.close();
}

// ====================================================================== layout: profile, bubble, out-of-turn feedback
if (run('layout')) {
  for (const [vp, scheme, tag] of [
    [DESKTOP, 'light', 'desktop-light'],
    [DESKTOP, 'dark', 'desktop-dark'],
    [PHONE, 'light', 'phone-light'],
    [PHONE, 'dark', 'phone-dark'],
  ]) {
    const phone = vp === PHONE;
    const ctx = await browser.newContext({ viewport: vp, colorScheme: scheme, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
    await ctx.addInitScript(HOOK, { movetime: 150, minDelayMs: 2500, script: ['e7e5', 'b8c6', 'g8f6', 'f8c5'] });
    const p = await ctx.newPage();
    watch(p, `layout-${tag}`);
    await localGame(p, { n1: 'Александрина', n2: 'Константинов' });
    await p.keyboard.press('Escape');
    await stageGone(p);
    const geo = await p.evaluate(() => {
      const r = (s) => document.querySelector(s)?.getBoundingClientRect();
      const prof = r('.screen-fischer .fi-prof');
      const board = r('.screen-fischer .fi-bwrap .board');
      const disc = document.querySelector('.screen-fischer .fi-disc');
      const dr = disc.getBoundingClientRect();
      return {
        above: prof.bottom <= board.top + 1 && prof.top >= 0,
        boardInView: board.bottom <= innerHeight + 1 && board.right <= innerWidth + 1,
        disc: dr.height > 0 && dr.width > 0 && getComputedStyle(disc).visibility !== 'hidden' && dr.bottom <= prof.bottom + 1 && disc.scrollWidth <= disc.clientWidth + 1,
      };
    });
    check(geo.above, `${tag}: profile above the board`);
    check(geo.boardInView, `${tag}: the whole board is in the viewport`);
    check(geo.disc, `${tag}: disclaimer visible in the profile (not clipped)`);
    // a real move → a real bubble; expression changes
    const expr0 = await p.getAttribute(`${F} .fp-live`, 'data-expr');
    await mv(p, 'e2', 'e4');
    const gotBubble = await p.waitForSelector(`${F} .fi-bubble`, { timeout: 5000 }).then(() => true).catch(() => false);
    if (gotBubble) {
      await sleep(200);
      const expr1 = await p.getAttribute(`${F} .fp-live`, 'data-expr');
      const txt = await p.getAttribute(`${F} .fi-bubble`, 'data-text');
      const id = await p.getAttribute(`${F} .fi-bubble`, 'data-id');
      check(expr0 === 'neutral' && typeof expr1 === 'string', `${tag}: portrait expression on the bubble «${id}» (${expr0} → ${expr1})`);
      check(!/q-war|Шахматы — это война/.test(id + txt), `${tag}: never the attributed quote`);
    }
    await sleep(1500);
    await shot(p, `bubble-real-${tag}`);
    const topsReal = await p.evaluate(() => window.__boardTops);
    check(new Set(topsReal).size === 1, `${tag}: real bubbles so far do not move the board (tops: ${topsReal.join(', ')})`);
    // inject the longest line / the longest quote into the bubble (same CSS) and measure
    for (const [kind, text, quote] of [
      ['line', longestLine, false],
      ['quote', `«${longestQuote.ru}»`, true],
    ]) {
      const m = await p.evaluate(
        ([text, quote]) => {
          const slot = document.querySelector('.screen-fischer .fi-slot');
          let b = slot.querySelector('.fi-bubble');
          if (!b) {
            b = document.createElement('div');
            b.className = 'fi-bubble still';
            slot.append(b);
            slot.classList.add('has-bubble');
          }
          b.className = `fi-bubble still${quote ? ' quote' : ''}`;
          b.innerHTML = '';
          const s = document.createElement('span');
          s.className = 'fi-typed';
          s.textContent = text;
          b.append(s);
          if (quote) {
            const c = document.createElement('span');
            c.className = 'src';
            c.textContent = '— цитата, 1969';
            b.append(c);
          }
          const br = b.getBoundingClientRect();
          const board = document.querySelector('.screen-fischer .fi-bwrap .board').getBoundingClientRect();
          return {
            clipped: b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1 || br.left < 0 || br.right > innerWidth + 1,
            overlap: Math.max(0, br.bottom - board.top),
            square: board.height / 8,
            boardTop: board.top,
            h: br.height,
            // a square under the bubble (phone: the bubble overlays the board) — can it still be tapped?
            covered: (() => {
              const x = board.left + board.width * (5.5 / 8), y = board.top + Math.min(br.bottom - board.top - 4, board.height * (1.5 / 8));
              const el = document.elementFromPoint(x, y);
              return br.bottom > board.top + 4 ? !el?.closest('.sq') : false;
            })(),
          };
        },
        [text, quote],
      );
      check(!m.clipped, `${tag}: longest ${kind} (${text.length} chars) fits the bubble, no clipped text`);
      if (phone) {
        console.log(`     ${tag}: longest ${kind} bubble covers ${(m.overlap / m.square).toFixed(2)} ranks (${Math.round(m.h)} px)`);
        check(!m.covered, `${tag}: squares under the ${kind} bubble still take taps (bubble covers ${(m.overlap / m.square).toFixed(2)} ranks)`);
      } else check(m.overlap === 0, `${tag}: longest ${kind} bubble does not overlap the board`);
      const top2 = await p.evaluate(() => Math.round(document.querySelector('.screen-fischer .fi-bwrap .board').getBoundingClientRect().top));
      check(top2 === topsReal[0], `${tag}: longest ${kind} bubble does not push the board (top ${topsReal[0]} → ${top2})`);
      await shot(p, `bubble-longest-${kind}-${tag}`);
    }
    // out-of-turn feedback: while Fischer thinks, try to drag a team piece
    await p.evaluate(() => document.querySelector('.screen-fischer .fi-bubble')?.remove());
    await waitTurn(p, 'me', 8000);
    await mv(p, 'g1', 'f3');
    await sleep(150);
    const n = await plies(p);
    const vis = await p.evaluate(() => {
      const pill = document.querySelector('.screen-fischer .fi-pill');
      pill.classList.remove('shake');
      window.__shook = false;
      new MutationObserver(() => pill.classList.contains('shake') && (window.__shook = true)).observe(pill, { attributes: true });
      return getComputedStyle(pill).display !== 'none' && pill.getBoundingClientRect().height > 0;
    });
    if (phone) {
      await p.tap(`${F} .sq[data-sq="d2"]`);
      await p.tap(`${F} .sq[data-sq="d4"]`);
    } else await drag(p, 'd2', 'd4');
    await sleep(200);
    check((await plies(p)) === n, `${tag}: a move during Fischer's turn is refused`);
    check(vis && (await p.evaluate(() => window.__shook)), `${tag}: visible feedback for an out-of-turn move (pill shown and shakes)`);
    await shot(p, `out-of-turn-${tag}`);
    await ctx.close();
  }
}

// ====================================================================== end screens, review PGN, progress
if (run('end')) {
  const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'dark' });
  await ctx.addInitScript(HOOK, { movetime: 150, minDelayMs: 300, script: ['e7e5', 'a7a6', 'b7b6', 'c7c6', 'h7h6'] });
  const p = await ctx.newPage();
  watch(p, 'end');
  await localGame(p);
  await p.keyboard.press(' ');
  await stageGone(p);
  // resign before any move
  await p.click(`${F} .fi-actions button`);
  await p.click(`${F} .fi-actions button`);
  await p.waitForSelector(`${F} .fi-end[data-end=loss]`, { timeout: T });
  const eb = await p.textContent(`${F} .fi-end .eyebrow`);
  check(!/\b0-й ход/.test(eb), `resign before the first move: eyebrow «${eb}» (no «0-й ход»)`);
  await shot(p, 'end-resign-ply0-desktop-dark');
  // review of a game without moves
  await p.click(`${F} .fi-end [data-act=review]`);
  await p.waitForSelector('.screen-review:not([hidden])', { timeout: 5000 });
  await sleep(500);
  await shot(p, 'review-empty-coop');
  // back, rematch (team black), play some moves, resign by the second player → who resigned?
  await p.click('.tab[data-tab=menu]').catch(() => {});
  await p.goto(URL);
  await p.waitForSelector('.screen-menu:not([hidden]) .mn-boss');
  await localGame(p, { color: 'Белые' });
  await p.keyboard.press('Escape');
  await stageGone(p);
  await mv(p, 'e2', 'e4');
  await waitPlies(p, 2);
  await waitTurn(p, 'me');
  await mv(p, 'g1', 'f3');
  await waitPlies(p, 4);
  await waitTurn(p, 'me');
  await mv(p, 'f1', 'c4');
  await waitPlies(p, 6);
  await waitTurn(p, 'me');
  // Миша's turn: Миша resigns
  check(/Миша/.test(await p.textContent(`${F} .fi-pill`)), 'Миша to move');
  await p.click(`${F} .fi-actions button`);
  await p.click(`${F} .fi-actions button`);
  await p.waitForSelector(`${F} .fi-end[data-end=loss]`, { timeout: T });
  const card = await p.textContent(`${F} .fi-end-card`);
  check(/Команда сдалась|сдал/.test(card), `resign card: «${card.slice(0, 120)}»`);
  await shot(p, 'end-resign-desktop-dark');
  const said = await p.$(`${F} .fi-said`);
  check(!!said, 'resign card shows Fischer\'s final line');
  // PGN headers of the saved game
  const h = await histRecs(p);
  const rec = h.find((r) => r.mode === 'coop-local' && r.plies === 6);
  check(!!rec && /\[White "Аня и Миша"\]/.test(rec.pgn) && /\[Black "[^"]*Фишер[^"]*"\]/.test(rec.pgn), `PGN: White «Аня и Миша», Black with Фишер (${rec?.pgn.match(/\[(White|Black) "[^"]*"\]/g)})`);
  check(!!rec && /\[Result "0-1"\]/.test(rec.pgn) && /\[Termination "Сдача"\]/.test(rec.pgn), 'PGN: result 0-1, termination «Сдача»');
  await p.click(`${F} .fi-end [data-act=review]`);
  await p.waitForSelector('.screen-review:not([hidden])');
  const rvText = await p.textContent('.screen-review');
  check(/Аня и Миша/.test(rvText) && /Фишер/.test(rvText), 'review shows both team names and Фишер');
  await shot(p, 'review-coop-desktop-dark');
  await p.click('.tab[data-tab=progress]');
  await sleep(400);
  check((await p.$$('.games-tbl .fi-hist')).length >= 1, 'progress: the Fischer game is listed');
  await shot(p, 'progress-desktop-dark');
  await ctx.close();
}

// ====================================================================== online (#dev-online two tabs)
if (run('online')) {
  const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'light' });
  await ctx.addInitScript(HOOK, { movetime: 150, minDelayMs: 300, script: ['e7e5', 'b8c6', 'g8f6', 'f8c5', 'd7d6', 'e2e4', 'g1f3', 'f1c4'] });
  const p1 = await ctx.newPage();
  const p2 = await ctx.newPage();
  watch(p1, 'host');
  watch(p2, 'guest');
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
  await p1.click('[data-act=coop-create]');
  await p1.waitForSelector('.on-code[data-coop]');
  const code = await p1.getAttribute('.on-code', 'data-code');
  await p2.fill('.on-name', 'Миша');
  await p2.fill('.on-codein', code.toUpperCase());
  await p2.keyboard.press('Enter');
  await Promise.all([p1, p2].map((p) => p.waitForSelector('.fi-stage', { timeout: T })));
  await sleep(1200);
  // tap after 1 s skips
  await p2.mouse.click(300, 300);
  check(await stageGone(p2), 'guest: a tap after 1 s skips the cutscene');
  await p1.keyboard.press('Enter');
  check(await stageGone(p1), 'host: Enter skips');
  // drag on the partner's turn
  await drag(p2, 'e2', 'e4');
  await sleep(300);
  check((await plies(p1)) === 0 && (await plies(p2)) === 0, 'guest drag on the host\'s turn: no move');
  check(/Ходит Аня/.test(await p2.textContent(`${F} .fi-pill`)), 'guest pill: «Ходит Аня»');
  await mv(p1, 'e2', 'e4');
  await waitPlies(p2, 2);
  check(await waitTurn(p2, 'me'), 'guest: «Ваш ход» after Fischer');
  check(/Ваш ход/.test(await p2.textContent(`${F} .fi-pill`)) && /Ходит Миша/.test(await p1.textContent(`${F} .fi-pill`)), 'pills: guest «Ваш ход», host «Ходит Миша»');
  await drag(p1, 'd2', 'd4');
  await sleep(300);
  check((await plies(p1)) === 2, 'host drag on the guest\'s turn: no move');
  await mv(p2, 'g1', 'f3');
  await waitPlies(p1, 4);
  await waitTurn(p1, 'me');
  // the guest resigns while the host is to move
  await p2.click(`${F} .fi-actions button`);
  await p2.click(`${F} .fi-actions button`);
  await Promise.all([p1, p2].map((p) => p.waitForSelector(`${F} .fi-end[data-end=loss]`, { timeout: T })));
  const hostCard = await p1.textContent(`${F} .fi-end-card`);
  check(/Миша сдал/.test(hostCard), `host's end card says who resigned (DESIGN «Аня сдала партию»): «${hostCard.slice(0, 100)}»`);
  await shot(p1, 'online-resign-host-desktop-light');
  // rematch: host asks, guest accepts → colours swap, Fischer (white) opens, then the guest
  await p1.click(`${F} .fi-end [data-act=rematch]`);
  await p2.waitForFunction(() => /Принять реванш/.test(document.querySelector('.screen-fischer .fi-end [data-act=rematch]')?.textContent ?? ''), null, { timeout: T });
  check(true, 'guest sees «Принять реванш»');
  await p2.click(`${F} .fi-end [data-act=rematch]`);
  const rc = await Promise.all([p1, p2].map((p) => p.waitForSelector('.fi-stage.rematch', { timeout: T }).then(() => true).catch(() => false)));
  check(rc.every(Boolean), 'rematch: name card on both');
  await Promise.all([p1, p2].map((p) => stageGone(p, 4000)));
  await waitPlies(p2, 1);
  check((await p2.getAttribute(`${F} .board`, 'data-orient')) === 'b', 'rematch: team plays black');
  check(await waitTurn(p2, 'me'), 'rematch: the guest opens for the team');
  check((await p1.evaluate(() => window.__cuts)) === 2 && (await p2.evaluate(() => window.__cuts)) === 2, 'cutscene + rematch card exactly once each');
  const b1 = await p1.evaluate(() => window.__bubbles);
  const b2 = await p2.evaluate(() => window.__bubbles);
  check(JSON.stringify(b1) === JSON.stringify(b2), `taunt bubbles identical (${b1.length}) host: ${b1.join(' / ')} guest: ${b2.join(' / ')}`);
  // review of the online game
  const h = await histRecs(p1);
  check(h.some((r) => r.mode === 'coop' && /\[White "Аня и Миша"\]/.test(r.pgn) && r.result === '0-1'), 'history: coop game «Аня и Миша» 0-1');
  await shot(p2, 'online-rematch-guest-desktop-light');
  await ctx.close();
}

http.close?.();
check(errors.length === 0, `no console errors/warnings${errors.length ? ':\n   ' + errors.join('\n   ') : ''}`);
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
await browser.close();
process.exit(failures ? 1 : 0);
