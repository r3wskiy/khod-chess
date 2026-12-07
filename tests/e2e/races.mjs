// Races around the engine turn: new game / resign / reload / tab switch / browsing while the engine thinks.
import { Chess } from 'chess.js';
import { check, clickSq, finish, isThinking, launch, ls, newGame, newPage, open, P, plies, sans, waitIdle, waitPlies, reloadPlay } from './lib.mjs';

const browser = await launch();
const { page } = await newPage(browser, 'race');
await open(page);
const startNewNow = async (color = 'Белые') => {
  await page.click(`${P} .actions .btn-primary`);
  await page.click(`.setup .seg button:has-text("${color}")`);
  await page.click('.setup .btn-primary:has-text("Начать")');
};

// 1. new game while the engine is thinking → no stale engine move lands in the new game
await newGame(page, { color: 'Белые', level: '4' });
await clickSq(page, 'e2');
await clickSq(page, 'e4');
await page.waitForTimeout(60);
check(await isThinking(page), 'engine thinking after 1. e4');
await startNewNow('Белые');
await page.waitForTimeout(2500);
check((await plies(page)) === 0 && !(await isThinking(page)), `new game during engine turn: board is clean (${await plies(page)} plies)`);

// 2. resign while thinking → no engine move afterwards, result recorded
await clickSq(page, 'd2');
await clickSq(page, 'd4');
await page.waitForTimeout(60);
await page.click(`${P} .actions .btn-danger`);
await page.click(`${P} .actions .btn-danger`);
await page.waitForTimeout(2500);
check((await plies(page)) === 1, `resign while thinking: engine reply discarded (${await plies(page)} plies)`);
const hist = JSON.parse((await ls(page, 'khod:history.v1')) || '[]');
check(hist.length >= 1 && hist.at(-1).result === '0-1', 'resignation during engine turn saved as 0-1');

// 3. reload while thinking → engine moves after restore
await newGame(page, { color: 'Белые', level: '3' });
await clickSq(page, 'g1');
await clickSq(page, 'f3');
await page.waitForTimeout(60);
await reloadPlay(page);
await waitPlies(page, 2, 20000).catch(() => {});
await waitIdle(page);
check((await plies(page)) === 2, `reload during engine turn: engine answers after restore (${await plies(page)})`);

// 4. browse back (←) while the engine thinks; the reply returns the view to the live position
await clickSq(page, 'e2');
await clickSq(page, 'e4');
await page.keyboard.press('Home');
await waitPlies(page, 4);
await waitIdle(page);
await page.waitForTimeout(300);
const curIsLast = await page.$eval(`${P} .moves .m.cur`, (e) => +e.dataset.ply).catch(() => 0);
check(curIsLast === 4, `after the reply the list highlights the live move (${curIsLast})`);
const interactive = await page.evaluate(() => {
  const b = document.querySelector('.screen-play .board');
  return !b.classList.contains('readonly') && !b.classList.contains('locked');
});
check(interactive, 'board interactive again after the reply');

// 5. switch tabs while thinking, come back
await clickSq(page, 'd2');
await clickSq(page, 'd4');
await page.click('.tab[data-tab=progress]');
await page.waitForTimeout(1500);
await page.click('.tab[data-tab=play]');
await waitIdle(page);
check((await plies(page)) === 6, `engine answered while another tab was open (${await plies(page)})`);

// 6. the whole game is legal
const s = await sans(page);
const raw = JSON.parse(await ls(page, 'khod:game.current.v1'));
const c = new Chess(raw.snap.startFen);
let ok = true;
for (const m of raw.snap.moves) try { c.move(m); } catch { ok = false; }
check(ok && raw.snap.moves.length === s.length, `saved game legal and matches the move list (${raw.snap.moves.join(' ')})`);

await finish(browser);
