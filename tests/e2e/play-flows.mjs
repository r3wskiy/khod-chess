// Play screen flows (desktop 1400x900): play as Black, castling (drag + click), promotion,
// undo after reply / while thinking, rapid clicks, hints, resign → review → «Попробовать снова».
import { Chess } from 'chess.js';
import {
  anyMove, check, clickSq, dragSq, finish, isOver, isThinking, launch, ls, newGame, newPage, open, P,
  playFromFen, plies, sans, screenPieces, shot, waitIdle, waitPlies,
  reloadPlay,
} from './lib.mjs';

const browser = await launch();
const { page } = await newPage(browser, 'play');
await open(page);

/** Replays the saved snapshot with chess.js: every move legal, returns history length. */
async function savedGameValid() {
  const raw = await ls(page, 'khod:game.current.v1');
  if (!raw) return { ok: true, n: 0 };
  const { snap } = JSON.parse(raw);
  const c = new Chess(snap.startFen);
  try {
    for (const m of snap.moves) c.move(m);
  } catch {
    return { ok: false, n: -1 };
  }
  return { ok: true, n: snap.moves.length, fen: c.fen() };
}

// ---------------------------------------------------------------- 1. play as Black
await newGame(page, { color: 'Чёрные', level: '3' });
await waitPlies(page, 1);
await waitIdle(page);
check((await plies(page)) === 1, 'as Black: engine made the first move');
check((await page.$eval(`${P} .board`, (b) => b.dataset.orient)) === 'b', 'board flipped for Black');
const sp = await screenPieces(page);
check(sp.e8 === 'bK' && sp.d8 === 'bQ', 'flipped board: pieces drawn on the right squares (geometry)');
const firstWhite = (await sans(page))[0];
await shot(page, 'play-01-black-start');
const mv = await anyMove(page, 'b');
check(!!mv, `Black can move by clicking (${mv})`);
await waitPlies(page, 3);
await waitIdle(page);
check((await plies(page)) === 3, 'engine replied to Black');
console.log('   moves:', (await sans(page)).join(' '), '| first:', firstWhite);

// ---------------------------------------------------------------- 2. undo right after the engine replied
const nBefore = await plies(page);
await page.click(`${P} .actions button[aria-label="Отменить ход"]`);
await page.waitForTimeout(200);
check((await plies(page)) === nBefore - 2, `undo after reply takes back 2 plies (${nBefore} → ${await plies(page)})`);
await page.waitForTimeout(2000);
check((await plies(page)) === nBefore - 2 && !(await isThinking(page)), 'engine does not move again after undo (Black to move)');
check(await page.$eval(`${P} .actions button[aria-label="Отменить ход"]`, (b) => b.disabled), 'undo disabled when only the engine first move remains');

// ---------------------------------------------------------------- 3. undo while the engine is thinking
await anyMove(page, 'b');
await page.waitForTimeout(80);
const thinking = await isThinking(page);
await page.click(`${P} .actions button[aria-label="Отменить ход"]`);
await page.waitForTimeout(2500);
check(thinking, 'engine was thinking when undo was pressed');
check((await plies(page)) === 1 && !(await isThinking(page)), `undo while thinking: back to 1 ply, stale reply discarded (plies ${await plies(page)})`);
let v = await savedGameValid();
check(v.ok && v.n === 1, `saved game consistent after undo-while-thinking (${v.n})`);
await anyMove(page, 'b');
await waitPlies(page, 3);
await waitIdle(page);
check((await plies(page)) === 3, 'game continues normally after undo-while-thinking');

// ---------------------------------------------------------------- 4. rapid clicks
// hammer a move + random squares while the engine thinks; then validate the game
const ps = Object.entries(await screenPieces(page)).filter(([, c]) => c[0] === 'b');
await anyMove(page, 'b');
for (let i = 0; i < 25; i++) await clickSq(page, ps[i % ps.length][0]).catch(() => {});
for (const s of ['e5', 'e4', 'd5', 'd4', 'a6', 'h6']) await clickSq(page, s).catch(() => {});
await waitIdle(page);
await page.waitForTimeout(1500);
v = await savedGameValid();
const n4 = await plies(page);
check(v.ok && v.n === n4 && n4 % 2 === 1, `rapid clicks: game stays legal and alternating (${n4} plies, saved ${v.n})`);
// double click move: select+target clicked twice quickly
const dbl = Object.entries(await screenPieces(page)).filter(([, c]) => c[0] === 'b');
let did = false;
for (const [sq] of dbl) {
  await clickSq(page, sq);
  const t = await page.$$eval(`${P} .sq.dot`, (x) => x.map((e) => e.dataset.sq));
  if (t.length) {
    await page.dblclick(`${P} .sq[data-sq="${t[0]}"]`);
    did = true;
    break;
  }
}
await waitIdle(page);
await page.waitForTimeout(1200);
v = await savedGameValid();
check(did && v.ok && (await plies(page)) === n4 + 2, `double-click on target makes exactly one move (${n4} → ${await plies(page)})`);

// ---------------------------------------------------------------- 5. hints
const hintBtn = page.locator(`${P} .actions button`, { hasText: 'Подсказка' });
const hintText = async () => (await hintBtn.textContent()).trim();
check((await hintText()) === 'Подсказка · 3', `hint counter starts at 3 (${await hintText()})`);
for (let i = 0; i < 1; i++) {
  await hintBtn.click();
  await page.waitForSelector(`${P} .arrow-hint`, { timeout: 8000 }).catch(() => {});
  check(!!(await page.$(`${P} .arrow-hint`)), `hint ${i + 1}: arrow shown`);
  await page.waitForTimeout(150);
  if (i === 0) {
    await shot(page, 'play-02-hint-flipped');
    // arrow must start on a square holding a black piece
    const a = await page.evaluate(() => {
      const g = document.querySelector('.screen-play .arrow-hint line');
      return g ? { x: +g.getAttribute('x1'), y: +g.getAttribute('y1') } : null;
    });
    const hintSq = await page.$eval(`${P} .sq.hint`, (e) => e.dataset.sq).catch(() => null);
    const spx = await screenPieces(page);
    check(!!hintSq && spx[hintSq]?.[0] === 'b', `hint square ${hintSq} holds a black piece on the flipped board`);
    if (a && hintSq) {
      // svg coords are in "cells" from the top-left of the drawn board
      const col = Math.floor(a.x), row = Math.floor(a.y);
      const f = 7 - col, r = row + 1;
      check('abcdefgh'[f] + r === hintSq, `hint arrow starts at the hint square on a flipped board (${'abcdefgh'[f] + r} vs ${hintSq})`);
    }
  }
}
// (exhausting hints / repeated presses: see hint-count.mjs)
await reloadPlay(page);
await page.waitForSelector(`${P} .board`);
await page.waitForTimeout(800);
check((await hintText()) === 'Подсказка · 2', `hint count persists after reload (${await hintText()})`);
check((await plies(page)) === n4 + 2, `game restored after reload (${await plies(page)} plies)`);

// ---------------------------------------------------------------- 6. castling
const CASTLE = 'r3k2r/pppq1ppp/2npbn2/2b1p3/2B1P3/2NPBN2/PPPQ1PPP/R3K2R w KQkq - 0 1';
await playFromFen(page, CASTLE);
await dragSq(page, 'e1', 'g1');
await page.waitForTimeout(400);
let pcs = await screenPieces(page);
check(pcs.g1 === 'wK' && pcs.f1 === 'wR' && !pcs.h1, 'O-O by dragging the king two squares');
await waitIdle(page);
await playFromFen(page, CASTLE);
await clickSq(page, 'e1');
await clickSq(page, 'c1');
await page.waitForTimeout(400);
pcs = await screenPieces(page);
check(pcs.c1 === 'wK' && pcs.d1 === 'wR' && !pcs.a1, 'O-O-O by clicking king then c1');
await waitIdle(page);
await playFromFen(page, CASTLE);
await clickSq(page, 'e1');
const kTargets = await page.$$eval(`${P} .sq.dot, ${P} .sq.cap`, (x) => x.map((e) => e.dataset.sq));
await clickSq(page, 'h1');
await page.waitForTimeout(400);
pcs = await screenPieces(page);
check(pcs.g1 === 'wK' && pcs.f1 === 'wR', `O-O by clicking king then its rook (h1) — targets shown: ${kTargets.join(',')}`);
await waitIdle(page);
// Black castling on a flipped board by drag
await playFromFen(page, 'r3k2r/pppq1ppp/2npbn2/2b1p3/2B1P3/2NPBN2/PPPQ1PPP/R3K2R b KQkq - 0 1');
check((await page.$eval(`${P} .board`, (b) => b.dataset.orient)) === 'b', '«Играть отсюда» with Black to move flips the board');
await dragSq(page, 'e8', 'c8');
await page.waitForTimeout(400);
pcs = await screenPieces(page);
check(pcs.c8 === 'bK' && pcs.d8 === 'bR', 'Black O-O-O by drag on a flipped board');
await waitIdle(page);
await shot(page, 'play-03-black-castled');

// ---------------------------------------------------------------- 7. promotion via UI
await playFromFen(page, '1r4k1/P7/8/8/8/8/6PP/6K1 w - - 0 1');
await dragSq(page, 'a7', 'b8');
await page.waitForSelector('.promo-btn', { timeout: 3000 }).catch(() => {});
check(!!(await page.$('.promo-btn')), 'capture-promotion by drag opens the picker');
await shot(page, 'play-04-promo-picker');
await page.click('.promo-btn[aria-label="Конь"]');
await page.waitForTimeout(200);
check(/^bx?a?xb8=К|axb8=К/.test((await sans(page))[0] ?? ''), `underpromotion to knight recorded: ${(await sans(page))[0]}`);
pcs = await screenPieces(page);
check(pcs.b8 === 'wN', 'knight on b8 after underpromotion');
await waitIdle(page);
// cancel promotion (Escape / click outside) keeps the pawn
await playFromFen(page, '6k1/P7/8/8/8/8/6PP/6K1 w - - 0 1');
await clickSq(page, 'a7');
await clickSq(page, 'a8');
await page.waitForSelector('.promo-btn', { timeout: 3000 }).catch(() => {});
await page.keyboard.press('Escape');
await page.waitForTimeout(200);
if (await page.$('.promo-btn')) await page.click('.promo-shade').catch(() => {});
await page.waitForTimeout(300);
pcs = await screenPieces(page);
check(!(await page.$('.promo-btn')) && pcs.a7 === 'wP' && (await plies(page)) === 0, 'cancelling the promotion picker puts the pawn back');
// Black promotion on a flipped board
await playFromFen(page, '6k1/8/8/8/8/8/p5PP/6K1 b - - 0 1');
await clickSq(page, 'a2');
await clickSq(page, 'a1');
await page.waitForSelector('.promo-btn', { timeout: 3000 }).catch(() => {});
await shot(page, 'play-05-promo-picker-black');
const promoBox = await page.$eval('.promo', (e) => { const r = e.getBoundingClientRect(); const b = document.querySelector('.screen-play .board').getBoundingClientRect(); return { top: r.top - b.top, bottom: b.bottom - r.bottom, left: r.left - b.left, right: b.right - r.right }; }).catch(() => null);
check(!!promoBox && promoBox.top >= -1 && promoBox.bottom >= -1 && promoBox.left >= -1 && promoBox.right >= -1, `Black promotion picker inside the board ${JSON.stringify(promoBox)}`);
await page.click('.promo-btn[aria-label="Ферзь"]').catch(() => {});
await page.waitForTimeout(200);
check(((await sans(page))[0] ?? '').startsWith('a1=Ф'), `Black promotion recorded: ${(await sans(page))[0]}`);
await waitIdle(page);

// ---------------------------------------------------------------- 8. resign → review → «Попробовать снова»
await newGame(page, { color: 'Белые', level: '1' });
for (const [f, t] of [['e2', 'e4'], ['d1', 'h5'], ['f1', 'c4']]) {
  const n = await plies(page);
  await clickSq(page, f);
  await clickSq(page, t);
  await waitPlies(page, n + 2);
  await waitIdle(page);
  if (await isOver(page)) break;
}
await page.click(`${P} .actions .btn-danger`);
await page.click(`${P} .actions .btn-danger`);
await page.waitForSelector(`${P} .gameover:not([hidden])`);
check(/Поражение/.test(await page.$eval(`${P} .gameover`, (e) => e.textContent)), 'resign → «Поражение»');
check(await page.$eval(`${P} .actions button[aria-label="Отменить ход"]`, (b) => b.disabled), 'undo disabled after resignation');
await page.click(`${P} .gameover .btn-primary`);
await page.waitForFunction(() => !document.querySelector('.screen-review .progress') && !document.querySelector('.screen-review .rv-acc').hidden, null, { timeout: 60000 });
check(true, 'review finished');
await page.click('.screen-review .moves .m[data-ply="3"]');
await page.waitForTimeout(200);
const explain = await page.$eval('.screen-review .rv-explain', (e) => e.textContent);
console.log('   explain ply 3:', explain.slice(0, 140));
let tryBtn = await page.$('.screen-review button:has-text("Попробовать снова")');
if (!tryBtn) {
  const bad = await page.$('.screen-review .moves .m:has(.q-blunder), .screen-review .moves .m:has(.q-mistake), .screen-review .moves .m:has(.q-inacc)');
  if (bad) await bad.click();
  tryBtn = await page.$('.screen-review button:has-text("Попробовать снова")');
}
if (check(!!tryBtn, '«Попробовать снова» available for a bad move')) {
  const plyN = await page.$eval('.screen-review .moves .m.cur', (e) => +e.dataset.ply);
  await shot(page, 'play-06-review-bad-move');
  await tryBtn.click();
  await page.waitForSelector('.screen-play:not([hidden])');
  await page.waitForTimeout(1500);
  check((await plies(page)) === 0 || (await page.$eval(`${P} .board`, (b) => b.dataset.orient)) === (plyN % 2 ? 'w' : 'b'), `«Попробовать снова» opens Игра from the position before ply ${plyN}`);
  await shot(page, 'play-07-try-again');
}

await finish(browser);
