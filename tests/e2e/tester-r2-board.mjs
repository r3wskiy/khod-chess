// chess-tester round 2 — drag animation edge cases and sounds (stub AudioContext + the app's __khodSound hook).
// Screenshots → $SHOTS (default /mnt/project-files/chess/screenshots/tester-round2).
import { check, clickSq, dragSq, finish, launch, newPage, PHONE, URL, P, screenPieces, waitIdle, waitPlies, plies, playFromFen } from './lib.mjs';

const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/tester-round2';
const shot = async (page, name) => {
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${OUT}/${name}.png` });
};

const AUDIO_STUB = () => {
  window.__sounds = [];
  window.__ctxCount = 0;
  window.__gains = [];
  window.__khodSound = (n) => window.__sounds.push(n);
  const param = () => {
    const p = { value: 0, setValueAtTime(v) { p.value = v; }, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, setTargetAtTime() {} };
    return p;
  };
  const node = (extra = {}) => ({ connect: (x) => x, disconnect() {}, ...extra });
  window.AudioContext = class {
    constructor() { this.state = 'running'; this.sampleRate = 48000; this.destination = node(); window.__ctxCount++; }
    get currentTime() { return performance.now() / 1000; }
    resume() { return Promise.resolve(); }
    createGain() { const g = node({ gain: param() }); window.__gains.push(g.gain); return g; }
    createBiquadFilter() { return node({ type: 'lowpass', frequency: param(), Q: param() }); }
    createBuffer(_c, len) { const d = new Float32Array(len); return { getChannelData: () => d }; }
    createBufferSource() { return node({ buffer: null, start() {}, stop() {} }); }
    createOscillator() { return node({ type: 'sine', frequency: param(), start() {}, stop() {} }); }
  };
};
const sounds = (page) => page.evaluate(() => window.__sounds.slice());
/** sounds produced by `fn` within `ms` after it */
async function soundsOf(page, fn, ms = 250) {
  const n0 = (await sounds(page)).length;
  await fn();
  await page.waitForTimeout(ms);
  return (await sounds(page)).slice(n0);
}
async function waitEngine(page) {
  await page.waitForFunction(() => !/загружается/.test(document.querySelector('.screen-play .notice')?.textContent ?? ''), null, { timeout: 30000 });
}
const box = async (page, sq, scr = P) => (await page.$(`${scr} .sq[data-sq="${sq}"]`)).boundingBox();
async function grab(page, sq) {
  const a = await box(page, sq);
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 8, a.y + a.height / 2 + 4, { steps: 3 });
  return a;
}
async function moveTo(page, sq) {
  const b = await box(page, sq);
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 6 });
}
const stuck = (page) => page.evaluate(() => document.querySelectorAll('.screen-play .piece.dragging, .screen-play .ghost, .screen-play .board.grabbing').length);
const gamePlies = (page) => plies(page);

const browser = await launch();
const { page, ctx } = await newPage(browser, 'board');
await page.addInitScript(AUDIO_STUB);
await page.goto(URL);
await page.waitForSelector('.screen-menu:not([hidden])');
check((await page.evaluate(() => window.__ctxCount)) === 0, 'no AudioContext before the first gesture');

// ------------------------------------------------------------------ move sounds by kind (player's own moves)
await page.click('.tab[data-tab=play]');
await waitEngine(page);
await page.click(`${P} .actions .btn-primary`);
await page.click('.setup .seg button:has-text("Белые")');
await page.click('.setup .btn-primary:has-text("Начать")');
await page.waitForTimeout(400);
let s = await soundsOf(page, () => dragSq(page, 'e2', 'e4'));
check(s[0] === 'move', `pawn move → move (${s})`);
await waitPlies(page, 2);
await waitIdle(page);

// re-render during a drag: keep holding a piece for 3 s while the eval bar / badge analysis runs
{
  await grab(page, 'g1');
  await moveTo(page, 'f3');
  await page.waitForTimeout(3000);
  const still = await page.evaluate(() => !!document.querySelector('.screen-play .piece.dragging'));
  check(still, 'a drag is not interrupted by background analysis (held 3 s)');
  await page.mouse.up();
  await page.waitForTimeout(300);
  check((await gamePlies(page)) === 3 || !still, 'drop after holding makes the move');
  await waitPlies(page, 4);
  await waitIdle(page);
}
// drag off the board → snap back, no move, no «illegal» sound
{
  await page.waitForTimeout(600); // let the engine's slide finish
  const before = await screenPieces(page);
  s = await soundsOf(page, async () => {
    await grab(page, 'b1');
    const b = await (await page.$(`${P} .board`)).boundingBox();
    await page.mouse.move(b.x + b.width + 120, b.y + b.height / 2, { steps: 6 });
    await page.mouse.up();
  }, 400);
  check(JSON.stringify(await screenPieces(page)) === JSON.stringify(before), 'drop off the board: piece back on b1');
  check(!s.includes('illegal') && !s.includes('move'), `drop off the board is silent (${s})`);
  check((await stuck(page)) === 0, 'no ghost / dragging piece left after an off-board drop');
}
// right click during a drag
{
  const before = await screenPieces(page);
  await grab(page, 'b1');
  await moveTo(page, 'c3');
  await page.mouse.down({ button: 'right' });
  await page.mouse.up({ button: 'right' });
  await page.waitForTimeout(100);
  await page.mouse.up();
  await page.waitForTimeout(400);
  const after = await screenPieces(page);
  const n = await gamePlies(page);
  check((await stuck(page)) === 0, 'right click during a drag leaves no stuck piece');
  check((n === 4 && JSON.stringify(after) === JSON.stringify(before)) || (n >= 5 && after.c3 === 'wN'), `right click during a drag: either cancelled or the move made, board consistent (plies ${n})`);
  if (n >= 5) {
    await waitPlies(page, 6);
    await waitIdle(page);
  }
}
// a second pointer during a drag must not take over / break the first one
{
  const n0 = await gamePlies(page);
  await grab(page, 'f1');
  const piecesBefore = await screenPieces(page);
  await page.evaluate(() => {
    const sq = document.querySelector('.screen-play .sq[data-sq="a2"]').getBoundingClientRect();
    const b = document.querySelector('.screen-play .board');
    b.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 77, pointerType: 'touch', isPrimary: false, button: 0, buttons: 1, bubbles: true, clientX: sq.x + sq.width / 2, clientY: sq.y + sq.height / 2 }));
    b.dispatchEvent(new PointerEvent('pointermove', { pointerId: 77, pointerType: 'touch', isPrimary: false, button: -1, buttons: 1, bubbles: true, clientX: sq.x + sq.width / 2, clientY: sq.y - 2 * sq.height }));
    b.dispatchEvent(new PointerEvent('pointerup', { pointerId: 77, pointerType: 'touch', isPrimary: false, button: 0, buttons: 0, bubbles: true, clientX: sq.x + sq.width / 2, clientY: sq.y - 2 * sq.height }));
  });
  const stillDragging = await page.evaluate(() => document.querySelector('.screen-play .piece.dragging')?.dataset.code ?? null);
  await page.mouse.up();
  await page.waitForTimeout(400);
  check(stillDragging === 'wB' || stillDragging === null, `second pointer: first drag kept or cleanly cancelled (${stillDragging})`);
  check((await stuck(page)) === 0, 'second pointer during a drag leaves no stuck piece');
  const after = await screenPieces(page);
  const n1 = await gamePlies(page);
  check(n1 === n0 && JSON.stringify(after) === JSON.stringify(piecesBefore), `BUG-022: a second pointer during a drag does not take over and make its own move (plies ${n0} → ${n1})`);
  if (n1 > n0) {
    await waitPlies(page, n1 + 1);
    await waitIdle(page);
  }
}
// flip (F) during a drag
{
  const before = await screenPieces(page);
  await grab(page, 'd2');
  await moveTo(page, 'd3');
  await page.keyboard.press('f');
  await page.waitForTimeout(200);
  await page.mouse.up();
  await page.waitForTimeout(400);
  check((await stuck(page)) === 0, 'flip during a drag leaves no stuck piece');
  const after = await screenPieces(page);
  check(JSON.stringify(after) === JSON.stringify(before) || (await gamePlies(page)) > 4, 'flip during a drag: position on screen consistent');
  await page.keyboard.press('f');
  await page.waitForTimeout(300);
}
// undo is silent
{
  const n = await gamePlies(page);
  s = await soundsOf(page, () => page.click(`${P} button[aria-label="Отменить ход"]`), 400);
  check(s.length === 0 && (await gamePlies(page)) < n, `undo is silent (${s})`);
  await waitIdle(page);
}
// hint sound
{
  s = await soundsOf(page, async () => {
    await page.click(`${P} button:has-text("Подсказка")`);
    await page.waitForFunction(() => !!document.querySelector('.screen-play .sq.hint, .screen-play .arrows path, .screen-play svg .hint'), null, { timeout: 10000 }).catch(() => {});
  }, 300);
  check(s.includes('hint'), `hint → hint sound (${s})`);
}
// reload: restoring the game is silent, and no AudioContext before a gesture
{
  await page.reload();
  await page.waitForSelector('.screen-menu:not([hidden])');
  await page.waitForTimeout(1500);
  check((await page.evaluate(() => window.__ctxCount)) === 0, 'reload: still no AudioContext before a gesture');
  await page.click('.mn-continue .btn-primary');
  await page.waitForTimeout(1200);
  check((await sounds(page)).length === 0, `continuing a restored game is silent (${await sounds(page)})`);
}

// ------------------------------------------------------------------ positions for capture / castle / check / promote
async function fenGame(fen) {
  await playFromFen(page, fen);
  await waitEngine(page);
  await page.waitForTimeout(300);
}
await fenGame('4k3/8/8/3p4/4P3/8/8/4K3 w - - 0 1');
s = await soundsOf(page, () => dragSq(page, 'e4', 'd5'));
check(s[0] === 'capture', `capture → capture (${s})`);
await page.waitForTimeout(250);
check(await page.evaluate(() => document.querySelectorAll('.screen-play .captured').length === 0), 'captured piece removed after its fade');

await fenGame('r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1');
s = await soundsOf(page, () => dragSq(page, 'e1', 'g1'), 400);
let pos = await screenPieces(page);
check(s[0] === 'castle' && pos.g1 === 'wK' && pos.f1 === 'wR' && !pos.h1, `O-O by drag: king g1, rook f1, castle sound (${s})`);
await fenGame('r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1');
s = await soundsOf(page, () => dragSq(page, 'e1', 'c1'), 400);
pos = await screenPieces(page);
check(s[0] === 'castle' && pos.c1 === 'wK' && pos.d1 === 'wR' && !pos.a1, `O-O-O by drag: king c1, rook d1 (${s})`);
await fenGame('r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1');
await dragSq(page, 'e1', 'a1');
await page.waitForTimeout(400);
pos = await screenPieces(page);
check(pos.c1 === 'wK' && pos.d1 === 'wR', 'O-O-O by dragging the king onto its rook (a1)');

await fenGame('4k3/8/8/8/8/8/8/R3K3 w - - 0 1');
s = await soundsOf(page, () => dragSq(page, 'a1', 'a8'));
check(s[0] === 'check', `check → check (${s})`);
await page.waitForTimeout(100);
check(await page.evaluate(() => !!document.querySelector('.screen-play .sq.chk, .screen-play .sq.check')), 'king in check highlighted');

// promotion by drag: cancel the picker → the pawn snaps back to a7
await fenGame('8/P6k/8/8/8/8/8/4K3 w - - 0 1');
await dragSq(page, 'a7', 'a8');
await page.waitForSelector(`${P} .promo`);
await shot(page, 'promo-picker-drag');
await page.click(`${P} .promo-shade`, { position: { x: 5, y: 400 } });
await page.waitForTimeout(350);
pos = await screenPieces(page);
check(pos.a7 === 'wP' && !pos.a8 && !(await page.$(`${P} .promo`)), 'cancelled promotion picker: pawn back on a7');
s = await soundsOf(page, async () => {
  await dragSq(page, 'a7', 'a8');
  await page.click(`${P} .promo-btn[aria-label="Ферзь"]`);
});
pos = await screenPieces(page);
check(pos.a8 === 'wQ' && s[0] === 'promote', `promotion by drag → queen on a8, promote sound (${s})`);

// promotion picker open, then «Сдаться»: the pawn must not stay drawn on the promotion square
await fenGame('8/P6k/8/8/8/8/8/4K3 w - - 0 1');
await dragSq(page, 'e1', 'e2'); // «Сдаться» is enabled after the first move
await waitPlies(page, 2);
await waitIdle(page);
await page.waitForTimeout(400);
await dragSq(page, 'a7', 'a8');
await page.waitForSelector(`${P} .promo`);
await page.click(`${P} .actions button:has-text("Сдаться")`);
await page.click(`${P} .actions button:has-text("Точно сдаться?")`);
await page.waitForTimeout(400);
pos = await screenPieces(page);
check(pos.a7 === 'wP' && !pos.a8, `BUG-021: resign with the promotion picker open → pawn shown on a7, not a8 (${JSON.stringify(pos)})`);
if (pos.a8) await shot(page, 'BUG-021-pawn-left-on-a8');

// win / lose sounds as Black
await fenGame('r6k/8/8/8/8/8/5PPP/6K1 b - - 0 1');
check((await page.$eval(`${P} .board`, (b) => b.dataset.orient)) === 'b', 'playing Black from a FEN: board flipped');
s = await soundsOf(page, () => dragSq(page, 'a8', 'a1'), 500);
check(s.includes('win') && !s.includes('lose'), `Black mates → win (${s})`);
await fenGame('4k3/8/8/8/8/8/8/R3K3 b - - 0 1');
await dragSq(page, 'e8', 'f7');
await waitPlies(page, 2);
await waitIdle(page);
s = await soundsOf(page, async () => {
  await page.click(`${P} .actions button:has-text("Сдаться")`);
  await page.click(`${P} .actions button:has-text("Точно сдаться?")`);
}, 500);
check(s.includes('lose') && !s.includes('win'), `Black resigns → lose (${s})`);
// flipped-board drag as Black
await fenGame('4k3/4p3/8/8/8/8/8/4K3 b - - 0 1');
s = await soundsOf(page, () => dragSq(page, 'e7', 'e5'));
pos = await screenPieces(page);
check(pos.e5 === 'bP' && s[0] === 'move', `drag on a flipped board (Black e7→e5) (${s})`);
await shot(page, 'drag-flipped-black');

// review navigation is silent
{
  await page.click('.tab[data-tab=review]');
  const ta = page.locator('.screen-review textarea');
  if (!(await ta.isVisible())) await page.click('.screen-review .rv-head .btn-ghost');
  await ta.fill('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Bxc6 dxc6 5. O-O f6 6. d4 exd4 7. Nxd4 c5 8. Qh5+ g6 9. Qxc5 *');
  await page.click('.screen-review .import .btn-primary');
  await page.waitForTimeout(800);
  s = await soundsOf(page, async () => {
    await page.click('.screen-review .board');
    for (let i = 0; i < 17; i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Home');
    await page.keyboard.press('End');
  }, 400);
  check(s.length === 0, `Разбор navigation is silent (${s})`);
}

// trainer: correct / wrong
{
  const fen = '4k3/8/8/8/8/8/8/R3K3 w - - 0 1';
  await page.evaluate((fen) => {
    const today = new Date();
    const d = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const pz = (id) => ({ id, fen, color: 'w', best: 'a1a8', bestSan: 'Ra8+', accept: ['a1a8'], played: 'a1a2', playedSan: 'Ra2', class: 'blunder', evalBefore: { cp: 900 }, evalAfter: { cp: 0 }, loss: 30, moveNumber: 1, createdAt: d, box: 0, due: d, attempts: 0, solvedCount: 0 });
    localStorage.setItem('khod:trainer.v1', JSON.stringify({ puzzles: [pz('p1'), pz('p2')], streak: 0, bestStreak: 0 }));
  }, fen);
  await page.reload();
  await page.click('.tab[data-tab=train]');
  await page.waitForSelector('.screen-train .board');
  s = await soundsOf(page, () => dragSq(page, 'a1', 'a8', '.screen-train'), 500);
  check(s.includes('correct') && !s.includes('wrong'), `trainer: right answer → correct (${s})`);
  await page.click('.screen-train button:has-text("Следующая")').catch(() => {});
  await page.waitForTimeout(400);
  s = await soundsOf(page, () => dragSq(page, 'a1', 'a2', '.screen-train'), 500);
  check(s.includes('wrong') && !s.includes('correct'), `trainer: wrong answer → wrong (${s})`);
}

// volume / mute persistence and the master gain
{
  await page.click('.top button[aria-label="Настройки"]');
  await page.fill('dialog[open] input[type=range]', '25');
  await page.keyboard.press('Escape');
  await page.reload();
  await page.waitForSelector('.screen-menu:not([hidden])');
  await page.click('.mn-tile[data-tile=bots]'); // first gesture → AudioContext + master gain
  await page.waitForTimeout(200);
  const g = await page.evaluate(() => window.__gains[0]?.value);
  check(Math.abs(g - 0.25) < 1e-6, `master gain = saved volume after reload (${g})`);
  await page.click('.top .sound-btn');
  await page.reload();
  await page.waitForSelector('.screen-menu:not([hidden])');
  check((await page.getAttribute('.top .sound-btn', 'aria-pressed')) === 'false', 'mute persists across reload');
  await page.click('.tab[data-tab=play]');
  await waitEngine(page);
  await page.click(`${P} .actions .btn-primary`);
  await page.click('.setup .seg button:has-text("Белые")');
  await page.click('.setup .btn-primary:has-text("Начать")');
  await page.waitForTimeout(300);
  await dragSq(page, 'e2', 'e4');
  await page.waitForTimeout(1500);
  check((await sounds(page)).length === 0, 'muted after reload: no sounds');
  await page.click('.top .sound-btn');
  await page.click('.top button[aria-label="Настройки"]');
  await page.fill('dialog[open] input[type=range]', '0');
  await page.keyboard.press('Escape');
  await waitIdle(page);
  s = await soundsOf(page, () => dragSq(page, 'd2', 'd4'), 400);
  check(s.length === 0, `volume 0: no sounds (${s})`);
  await page.click('.top button[aria-label="Настройки"]');
  await page.fill('dialog[open] input[type=range]', '70');
  await page.keyboard.press('Escape');
}
await ctx.close();

// ------------------------------------------------------------------ touch drag on a phone
{
  const { page, ctx } = await newPage(browser, 'touch', { viewport: PHONE, hasTouch: true, isMobile: true });
  await page.addInitScript(AUDIO_STUB);
  await page.goto(URL);
  await page.click('.tab[data-tab=play]');
  await waitEngine(page);
  const cdp = await ctx.newCDPSession(page);
  const a = await box(page, 'e2');
  const b = await box(page, 'e4');
  const pt = (x, y) => [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt(a.x + a.width / 2, a.y + a.height / 2) });
  for (let i = 1; i <= 8; i++) {
    const x = a.x + a.width / 2 + ((b.x - a.x) * i) / 8;
    const y = a.y + a.height / 2 + ((b.y - a.y) * i) / 8;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(x, y) });
    await page.waitForTimeout(16);
  }
  const lifted = await page.evaluate(() => document.querySelector('.screen-play .piece.dragging')?.style.transform ?? '');
  await shot(page, 'touch-drag-phone');
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(400);
  check(/scale\(1\.35\)/.test(lifted), `touch drag lifts the piece more (${lifted})`);
  const pos = await screenPieces(page);
  check(pos.e4 === 'wP' && !pos.e2, 'touch drag e2→e4 makes the move');
  check((await sounds(page)).includes('move'), 'touch: move sound (first touch unlocks audio)');
  await ctx.close();
}

// ------------------------------------------------------------------ reduced motion
{
  const { page, ctx } = await newPage(browser, 'reduced', { reducedMotion: 'reduce' });
  await page.goto(URL);
  await page.click('.tab[data-tab=play]');
  await waitEngine(page);
  await grab(page, 'e2');
  await moveTo(page, 'e4');
  await page.waitForTimeout(100);
  const tr = await page.evaluate(() => document.querySelector('.screen-play .piece.dragging')?.style.transform ?? '');
  check(/scale\(1\)/.test(tr), `reduced motion: no lift scale (${tr})`);
  await page.mouse.up();
  const t = await page.evaluate(() => {
    const p = document.querySelector('.screen-play .piece[data-code=wP]');
    const cs = getComputedStyle(p);
    return [cs.transitionDuration, cs.animationDuration].join('|');
  });
  check(t.split('|').every((x) => x.split(',').every((v) => parseFloat(v) === 0)), `reduced motion: no transitions/animations on pieces (${t})`);
  await waitPlies(page, 2);
  const t2 = await page.evaluate(() => [...document.querySelectorAll('.screen-play .piece, .screen-play .sq')].some((e) => {
    const cs = getComputedStyle(e);
    return parseFloat(cs.transitionDuration) > 0 || (cs.animationName !== 'none' && parseFloat(cs.animationDuration) > 0);
  }));
  check(!t2, 'reduced motion: the engine move does not animate');
  await ctx.close();
}

await finish(browser);
