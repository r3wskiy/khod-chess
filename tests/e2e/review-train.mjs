// Разбор (PGN import with comments/variations/NAGs/CRLF, bad input), Тренировка (solve + fail),
// reload persistence.
import { check, clickSq, finish, launch, ls, newPage, open, shot, screenPieces } from './lib.mjs';

const R = '.screen-review';
const T = '.screen-train';
const browser = await launch();
const { page } = await newPage(browser, 'review');
await open(page, { tab: 'review' });

async function importText(text) {
  const ta = page.locator(`${R} textarea`);
  if (!(await ta.isVisible())) await page.click(`${R} .rv-head .btn-ghost`);
  await ta.fill(text);
  await page.click(`${R} .import .btn-primary`);
  await page.waitForTimeout(200);
}
const err = () => page.$eval(`${R} .import .error`, (e) => e.textContent.trim()).catch(() => '');
const waitReview = () =>
  page.waitForFunction(() => !document.querySelector('.screen-review .progress') && !document.querySelector('.screen-review .rv-acc').hidden, null, { timeout: 90000 });

// ---- bad inputs keep a Russian message
for (const [txt, re] of [
  ['1. e4 e5 2. Ke3', /Недопустимый ход в PGN: Ke3/],
  ['4k3/8/8/8/8/8/8/4K2P w - - 0 1', /Пешки/],
  ['', /Вставьте/],
]) {
  await importText(txt);
  const e = await err();
  check(re.test(e), `bad input «${txt.slice(0, 20)}» → «${e}»`);
}
await shot(page, 'review-01-bad-input');

// ---- PGN with headers, comments, variations, NAGs, CRLF; player Black ("Игрок")
const PGN =
  '[Event "Клуб"]\r\n[White "Соперник"]\r\n[Black "Игрок"]\r\n[Result "1-0"]\r\n\r\n' +
  '1. e4 {дебют} e5 (1... c5 2. Nf3) 2. Nf3 $1 Nc6 3. Bc4 Nd4?! 4. Nxe5 Qg5 5. Nxf7?? Qxg2 6. Rf1 Qxe4+ 7. Be2 Nf3# 0-1\r\n';
await importText(PGN);
check((await err()) === '', 'PGN with comments/variations/NAGs/CRLF imported without error');
await waitReview();
const n = await page.$$eval(`${R} .moves .m[data-ply]`, (x) => x.length);
check(n === 14, `14 plies in the move list (${n})`);
const title = await page.$eval(`${R} .rv-head`, (e) => e.textContent);
check(/Соперник — Игрок/.test(title), `header names shown: ${title.slice(0, 60)}`);
const acc = await page.$eval(`${R} .rv-acc`, (e) => e.textContent);
check(/\d/.test(acc), `accuracy shown: ${acc.replace(/\s+/g, ' ').slice(0, 80)}`);
const blunder = await page.$(`${R} .moves .m[data-ply="9"] .q-blunder`);
check(!!blunder, '5. Nxf7?? classified as Зевок');
const lastCls = await page.$eval(`${R} .moves .m[data-ply="14"]`, (e) => e.innerHTML);
check(/q-best|q-only/.test(lastCls), '7...Nf3# best/only');
// puzzle side defaults to Black because Black is «Игрок»
const sideSel = await page.$eval(`${R} .puzzle-add .seg button[aria-pressed="true"]`, (e) => e.textContent).catch(() => '');
check(sideSel === 'Чёрные', `«Чьи ошибки» defaults to the «Игрок» side (Чёрные) — got «${sideSel}»`);
check((await page.$eval(`${R} .board`, (b) => b.dataset.orient)) === 'b', 'imported game where «Игрок» is Black is shown from Black\'s side');
await page.click(`${R} .moves .m[data-ply="9"]`);
await shot(page, 'review-02-imported-blunder');
// graph click → selects a move
const gb = await (await page.$(`${R} .graph`)).boundingBox();
await page.mouse.click(gb.x + gb.width * 0.5, gb.y + gb.height / 2);
await page.waitForTimeout(150);
const curPly = await page.$eval(`${R} .moves .m.cur`, (e) => +e.dataset.ply).catch(() => -1);
check(curPly >= 5 && curPly <= 9, `graph click selects a middle move (${curPly})`);
// keyboard navigation in review
await page.keyboard.press('End');
await page.waitForTimeout(100);
check((await page.$eval(`${R} .moves .m.cur`, (e) => +e.dataset.ply)) === 14, 'End → last move');
await page.keyboard.press('Home');
await page.keyboard.press('ArrowRight');
await page.keyboard.press('ArrowRight');
await page.waitForTimeout(100);
check((await page.$eval(`${R} .moves .m.cur`, (e) => +e.dataset.ply).catch(() => 0)) === 2, 'Home, →, → → ply 2');
// typing in the textarea must not navigate
await page.click(`${R} .rv-head .btn-ghost`);
await page.focus(`${R} textarea`);
await page.keyboard.press('ArrowLeft');
await page.keyboard.type('f');
check((await page.$eval(`${R} .moves .m.cur`, (e) => +e.dataset.ply).catch(() => 0)) === 2, 'arrow keys inside the textarea do not move through the game');
await page.click(`${R} .rv-head .btn-ghost`);

// ---- add both sides' mistakes to training
await page.click(`${R} .puzzle-add .seg button:has-text("Белые")`);
await page.click(`${R} button:has-text("Добавить ошибки в тренировку")`);
const note = await page.$eval(`${R} .puzzle-add`, (e) => e.textContent);
check(/Новых задач: [1-9]/.test(note), `puzzles added: ${note.replace(/\s+/g, ' ').slice(-50)}`);
await page.click(`${R} button:has-text("Добавить ошибки в тренировку")`);
const note2 = await page.$eval(`${R} .puzzle-add`, (e) => e.textContent);
check(/Новых задач: 0/.test(note2), `re-adding → 0 new (dedupe): ${note2.replace(/\s+/g, ' ').slice(-60)}`);

// ---- training: solve one, fail one
const puzzles = () => JSON.parse(localStorage.getItem('khod:trainer.v1')).puzzles;
await page.click('.tab[data-tab=train]');
await page.waitForTimeout(300);
await shot(page, 'train-01-puzzle');
const total = (await page.evaluate(puzzles)).length;
const due0 = await page.$eval(`${T} .tstats`, (e) => e.textContent);
check(total >= 1, `deck has ${total} puzzle(s): ${due0}`);
// solve: find the current puzzle by board position
async function currentPuzzle() {
  const ps = await page.evaluate(puzzles);
  const scr = await screenPieces(page, T);
  return ps.find((p) => {
    const c = {};
    const rows = p.fen.split(' ')[0].split('/');
    rows.forEach((row, i) => {
      let f = 0;
      for (const ch of row) {
        if (/\d/.test(ch)) f += +ch;
        else {
          c['abcdefgh'[f] + (8 - i)] = (ch === ch.toUpperCase() ? 'w' : 'b') + ch.toUpperCase();
          f++;
        }
      }
    });
    return JSON.stringify(Object.entries(c).sort()) === JSON.stringify(Object.entries(scr).sort());
  });
}
let pz = await currentPuzzle();
check(!!pz, 'puzzle on the board matches a stored puzzle');
if (pz) {
  { const o = await page.$eval(`${T} .board`, (b) => b.dataset.orient); check((o ?? 'w') === pz.color, `puzzle board oriented to the side to move (orient ${o}, to move ${pz.color}, fen ${pz.fen})`); }
  await clickSq(page, pz.best.slice(0, 2), T);
  await clickSq(page, pz.best.slice(2, 4), T);
  if (await page.$('.promo-btn')) await page.click('.promo-btn[aria-label="Ферзь"]');
  await page.waitForTimeout(200);
  const fb = await page.$eval(`${T} .feedback`, (e) => e.textContent);
  check(/Верно/.test(fb), `solving with the best move → «${fb}»`);
  const after = (await page.evaluate(puzzles)).find((p) => p.id === pz.id);
  check(after.box === 1 && after.lastResult === 'solved', `solved puzzle moved to box 1 (due ${after.due})`);
  await shot(page, 'train-02-solved');
  await page.click(`${T} button:has-text("Следующая")`);
  await page.waitForTimeout(200);
}
pz = await currentPuzzle();
if (pz) {
  // fail: any legal move that is not accepted
  const { Chess } = await import('chess.js');
  const wrong = new Chess(pz.fen).moves({ verbose: true }).find((m) => !pz.accept.includes(m.from + m.to + (m.promotion ?? '')) && !m.promotion);
  await clickSq(page, wrong.from, T);
  await clickSq(page, wrong.to, T);
  await page.waitForTimeout(200);
  const fb = await page.$eval(`${T} .feedback`, (e) => e.textContent);
  check(/Не то/.test(fb), `wrong move → «${fb}»`);
  const after = (await page.evaluate(puzzles)).find((p) => p.id === pz.id);
  check(after.box === 0 && after.lastResult === 'failed', 'failed puzzle stays in box 0');
  check((await page.$$(`${T} .arrow-bad`)).length === 1 && (await page.$$(`${T} .arrow-best`)).length === 1, 'wrong + best arrows shown');
  await shot(page, 'train-03-failed');
  const streak = await page.$eval(`${T} .tstats div .big`, (e) => e.textContent);
  check(streak === '0', `streak reset after a failure (${streak})`);
} else console.log('   (only one puzzle due — fail case skipped)');

// ---- reload persistence: tab, puzzles, theme
await page.click('button[aria-label="Переключить тему"]');
const theme = await page.evaluate(() => document.documentElement.dataset.theme);
await page.reload();
// Round 2 (DESIGN «Навигация»): the app always opens on «Меню»; the last tab is no longer restored.
await page.waitForSelector('.screen-menu:not([hidden])', { timeout: 5000 }).catch(() => {});
check(!(await page.$eval('.screen-menu', (e) => e.hidden)), 'reload opens the menu (round 2)');
await page.click('.tab[data-tab=train]');
await page.waitForSelector(`${T}:not([hidden])`, { timeout: 5000 }).catch(() => {});
check(!(await page.$eval(T, (e) => e.hidden)), 'Тренировка reachable from the menu after reload');
check((await page.evaluate(() => document.documentElement.dataset.theme)) === theme, `theme persists after reload (${theme})`);
check((await page.evaluate(puzzles)).length === total, 'puzzles persist after reload');
await shot(page, 'train-04-after-reload-' + theme);

await finish(browser);
