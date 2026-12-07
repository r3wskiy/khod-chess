// Visual / layout sanity: every tab at 1400x900 and 390x844, light + dark; horizontal overflow,
// text contrast in the dark theme, keyboard focus, badge on the h-file / 8th rank, flipped arrows.
import { check, clickSq, DESKTOP, finish, launch, newPage, open, P, PHONE, playFromFen, shot, waitIdle, waitPlies } from './lib.mjs';

const browser = await launch();

/** Contrast ratio of visible text against its effective background, worst offenders. */
async function lowContrast(page, scope) {
  return page.evaluate((scope) => {
    const lum = (c) => {
      const [r, g, b] = c.map((v) => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const parse = (s) => {
      const m = s.match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
      return { rgb: p.slice(0, 3), a: p.length > 3 ? p[3] : 1 };
    };
    const bgOf = (el) => {
      for (let e = el; e; e = e.parentElement) {
        const c = parse(getComputedStyle(e).backgroundColor);
        if (c && c.a > 0.5) return c.rgb;
      }
      return [255, 255, 255];
    };
    const out = [];
    for (const el of document.querySelectorAll(`${scope} *`)) {
      if (!el.childNodes.length || ![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || el.closest('[hidden]') || el.closest('.board')) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || +cs.opacity < 0.5) continue;
      const fg = parse(cs.color);
      if (!fg) continue;
      const L1 = lum(fg.rgb), L2 = lum(bgOf(el));
      const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      if (ratio < 3 && !el.disabled && !el.closest(':disabled')) out.push(`${el.tagName.toLowerCase()}.${[...el.classList].join('.')} «${el.textContent.trim().slice(0, 25)}» ${ratio.toFixed(2)}`);
    }
    return out;
  }, scope);
}
const overflowX = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

async function tour(page, tag) {
  for (const tab of ['play', 'review', 'train', 'progress']) {
    await page.click(`.tab[data-tab=${tab}]`);
    await page.waitForTimeout(250);
    const ox = await overflowX(page);
    check(ox <= 0, `${tag} ${tab}: no horizontal overflow (${ox}px)`);
    await shot(page, `vis-${tag}-${tab}`, tag.includes('phone'));
    if (tag.includes('phone')) {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(150);
      const r = await page.evaluate(() => {
        const scr = [...document.querySelectorAll('.stage > *')].find((e) => !e.hidden);
        const items = [...scr.querySelectorAll('button, a, p, td, h3, .panel')].filter((e) => e.getBoundingClientRect().height > 0 && !e.closest('[hidden]'));
        const lowest = Math.max(...items.map((e) => e.getBoundingClientRect().bottom));
        return { lowest: Math.round(lowest), navTop: Math.round(document.querySelector('nav.tabs').getBoundingClientRect().top) };
      });
      check(r.lowest <= r.navTop + 1, `${tag} ${tab}: content not hidden under the bottom tab bar when scrolled to the end ${JSON.stringify(r)}`);
      await shot(page, `vis-${tag}-${tab}-end`);
      await page.evaluate(() => window.scrollTo(0, 0));
    }
  }
}

// ---- desktop + phone, light + dark, seeded with a reviewed game and a puzzle
const { ctx, page } = await newPage(browser, 'vis');
await open(page);
for (const theme of ['light', 'dark']) {
  await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
  await page.setViewportSize(DESKTOP);
  await tour(page, `desktop-${theme}`);
  await page.setViewportSize(PHONE);
  await tour(page, `phone-${theme}`);
  for (const tab of ['play', 'review', 'train', 'progress']) {
    await page.click(`.tab[data-tab=${tab}]`);
    await page.waitForTimeout(150);
    const bad = await lowContrast(page, 'body');
    check(bad.length === 0, `${theme} ${tab}: text contrast ≥ 3:1${bad.length ? ' — ' + bad.slice(0, 5).join('; ') : ''}`);
  }
}
await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));

// ---- phone: badge on the h-file / 8th rank must not overflow the page
await page.setViewportSize(PHONE);
await playFromFen(page, '6k1/8/8/8/8/8/6PP/R5K1 w - - 0 1');
await clickSq(page, 'h2');
await clickSq(page, 'h4');
await waitPlies(page, 2);
await page.waitForSelector(`${P} .moves .m[data-ply="1"] .q`, { timeout: 15000 }).catch(() => {});
await waitIdle(page);
await page.click(`${P} .moves .m[data-ply="1"]`);
await page.waitForTimeout(300);
const ox = await overflowX(page);
check(ox <= 0, `phone: badge on the h-file does not cause horizontal scroll (${ox}px)`);
const bb = await page.evaluate(() => {
  const b = document.querySelector('.screen-play .board-badge');
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return { right: r.right, vw: window.innerWidth };
});
check(!!bb && bb.right <= bb.vw, `phone: h-file badge fully on screen ${JSON.stringify(bb)}`);
await shot(page, 'vis-phone-badge-h-file');

// ---- phone: player strips / eval bar don't overlap the board
const lay = await page.evaluate(() => {
  const r = (s) => document.querySelector(s)?.getBoundingClientRect();
  return { board: r('.screen-play .board'), side: r('.screen-play .side'), tabs: r('nav.tabs') };
});
check(lay.board.bottom <= lay.side.top + 1, 'phone: side panel below the board (no overlap)');
check(lay.board.left >= 0 && lay.board.right <= PHONE.width, 'phone: board fits the screen width');
// bottom tab bar must not cover the actions when scrolled to the end
await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
await page.waitForTimeout(200);
const cover = await page.evaluate(() => {
  const a = document.querySelector('.screen-play .actions').getBoundingClientRect();
  const t = document.querySelector('nav.tabs').getBoundingClientRect();
  return { actionsBottom: a.bottom, tabsTop: t.top };
});
check(cover.actionsBottom <= cover.tabsTop + 1, `phone: bottom tab bar does not cover action buttons ${JSON.stringify(cover)}`);
await shot(page, 'vis-phone-play-scrolled-end');

// ---- keyboard: Tab reaches the tabs and buttons with a visible focus ring
await page.setViewportSize(DESKTOP);
await page.evaluate(() => window.scrollTo(0, 0));
await page.click(`.tab[data-tab=play]`);
await page.mouse.click(5, 880);
const seen = [];
for (let i = 0; i < 14; i++) {
  await page.keyboard.press('Tab');
  const f = await page.evaluate(() => {
    const e = document.activeElement;
    const cs = getComputedStyle(e);
    if (e === document.body) return { t: 'BODY', ring: true };
    return { t: (e.getAttribute('aria-label') || e.textContent || e.tagName).trim().slice(0, 20), ring: cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0 || cs.boxShadow !== 'none' };
  });
  seen.push(f);
}
console.log('   tab order:', seen.map((s) => s.t + (s.ring ? '' : '(no ring)')).join(' → '));
check(seen.some((s) => /Разбор/.test(s.t)) && seen.some((s) => /Новая партия/.test(s.t)), 'Tab reaches nav tabs and «Новая партия»');
check(seen.every((s) => s.ring), 'every focused control shows a focus ring');
// Enter on a focused tab switches screens
await page.focus('.tab[data-tab=progress]');
await page.keyboard.press('Enter');
check(!(await page.$eval('.progress-page', (e) => e.hidden || !!e.closest('[hidden]'))), 'Enter on a focused tab opens it');
// F flips the board
await page.click('.tab[data-tab=play]');
const o1 = await page.$eval(`${P} .board`, (b) => b.dataset.orient ?? 'w');
await page.keyboard.press('f');
const o2 = await page.$eval(`${P} .board`, (b) => b.dataset.orient ?? 'w');
check(o1 !== o2, 'F flips the board');
// Escape closes the settings dialog and returns focus
await page.click('button[aria-label="Настройки"]');
await page.keyboard.press('Escape');
check(!(await page.$('dialog[open]')), 'Escape closes the settings dialog');

// ---- flipped board: review arrows land on the right squares
await page.click('.tab[data-tab=review]');
await page.click('.screen-review .rv-head .btn-ghost').catch(() => {});
await page.fill('.screen-review textarea', '[White "Соперник"]\n[Black "Игрок"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bc4 Nd4 4. Nxe5 Qg5 5. Nxf7 Qxg2 6. Rf1 Qxe4+ 7. Be2 Nf3# 0-1');
await page.click('.screen-review .import .btn-primary');
await page.waitForFunction(() => !document.querySelector('.screen-review .progress') && !document.querySelector('.screen-review .rv-acc').hidden, null, { timeout: 90000 });
await page.click('.screen-review .moves .m[data-ply="9"]');
await page.keyboard.press('f');
await page.waitForTimeout(200);
const arr = await page.evaluate(() => {
  const board = document.querySelector('.screen-review .board');
  const flip = board.dataset.orient === 'b';
  const toSq = (x, y) => 'abcdefgh'[flip ? 7 - Math.floor(x) : Math.floor(x)] + (flip ? Math.floor(y) + 1 : 8 - Math.floor(y));
  return [...board.querySelectorAll('.arrow')].map((g) => {
    const l = g.querySelector('line');
    const tip = g.querySelector('path').getAttribute('d').match(/M([\d.]+) ([\d.]+)/);
    return { kind: g.getAttribute('class'), from: toSq(+l.getAttribute('x1'), +l.getAttribute('y1')), to: toSq(+tip[1], +tip[2]) };
  });
});
const best = arr.find((a) => /best/.test(a.kind)), bad = arr.find((a) => /bad/.test(a.kind));
check(bad?.from === 'e5' && bad?.to === 'f7', `flipped review: played-move arrow e5→f7 (${JSON.stringify(bad)})`);
check(!!best && best.from.length === 2, `flipped review: best-move arrow present (${JSON.stringify(best)})`);
await shot(page, 'vis-review-flipped-arrows');

await ctx.close();
await finish(browser);
