// Games that end on the board (mate / stalemate / draw) must be saved to history like resignations.
// Also: progress after 2 games, review from Progress.
import { check, finish, launch, newPage, open, playFromFen, clickSq, isOver, ls, P, shot, waitPlies, newGame } from './lib.mjs';

const browser = await launch();
const { page } = await newPage(browser, 'end');
await open(page);
const hist = async () => JSON.parse((await ls(page, 'khod:history.v1')) || '[]');

// 1) player gives mate: Ra8#
await playFromFen(page, '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1');
await clickSq(page, 'a1');
await clickSq(page, 'a8');
await page.waitForFunction(() => !document.querySelector('.screen-play .gameover').hidden, null, { timeout: 5000 });
check(/Победа/.test(await page.$eval(`${P} .gameover`, (e) => e.textContent)), 'mate by player → «Победа»');
check((await hist()).length === 1, `player's checkmate saved to history (history length ${(await hist()).length})`);
await shot(page, 'end-01-player-mates');

// 2) engine gives mate: player plays Kh1?? and the engine answers Ra1#
await newGame(page, { level: '6' });
await playFromFen(page, 'r5k1/8/8/8/8/8/5PPP/6K1 w - - 0 1');
await clickSq(page, 'g1');
await clickSq(page, 'h1');
await waitPlies(page, 2);
await page.waitForFunction(() => !document.querySelector('.screen-play .gameover').hidden, null, { timeout: 15000 }).catch(() => {});
const over2 = await isOver(page);
check(over2 && /Поражение/.test(await page.$eval(`${P} .gameover`, (e) => e.textContent)), 'mate by engine → «Поражение»');
check((await hist()).length === 2, `engine's checkmate saved to history (history length ${(await hist()).length})`);

// 3) resignation is saved
await newGame(page);
await waitPlies(page, 0);
await clickSq(page, 'e2');
await clickSq(page, 'e4');
await waitPlies(page, 2);
await page.click(`${P} .actions .btn-danger`);
await page.click(`${P} .actions .btn-danger`);
await page.waitForSelector(`${P} .gameover:not([hidden])`);
const h3 = await hist();
check(h3.some((g) => g.reason === 'resign'), `resignation saved to history (history length ${h3.length})`);

// 4) progress after the games
await page.click('.tab[data-tab=progress]');
await page.waitForTimeout(300);
const tiles = await page.$eval('.progress-page', (e) => e.textContent);
const rows = await page.$$eval('.progress-page .games-tbl tbody tr', (x) => x.length).catch(() => 0);
check(rows === 3, `Progress lists all 3 finished games (rows: ${rows})`);
await shot(page, 'end-02-progress-after-3-games');
console.log('   progress text:', tiles.replace(/\s+/g, ' ').slice(0, 200));

await finish(browser);
