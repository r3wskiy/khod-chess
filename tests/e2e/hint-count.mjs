// Hint counter: every press that shows an arrow costs one hint; pressing again in the same position
// (arrow already shown) should not burn another hint. After 3 hints the button is disabled; count survives reload.
import { check, clickSq, finish, launch, newGame, newPage, open, P, plies, waitIdle, waitPlies, reloadPlay } from './lib.mjs';

const browser = await launch();
const { page } = await newPage(browser, 'hint');
await open(page);
await newGame(page, { color: 'Белые', level: '3' });
const hintBtn = page.locator(`${P} .actions button`, { hasText: 'Подсказка' });
const left = async () => Number((await hintBtn.textContent()).replace(/\D+/g, ''));
const arrow = async () => page.$eval(`${P} .arrow-hint line`, (l) => `${l.getAttribute('x1')},${l.getAttribute('y1')}`).catch(() => null);

check((await left()) === 3, 'starts with 3 hints');
await hintBtn.click();
await page.waitForFunction(() => /· 2/.test(document.querySelector('.screen-play .actions button:nth-child(2)').textContent), null, { timeout: 8000 }).catch(() => {});
check((await left()) === 2 && !!(await arrow()), `1st hint: arrow + 2 left (${await left()})`);
const a1 = await arrow();
await hintBtn.click();
await page.waitForTimeout(2000);
check((await left()) === 2, `2nd press in the same position (arrow already shown) does not burn a hint (${await left()} left)`);
// make the hinted move; then hints on following moves
for (let i = 0; i < 3; i++) {
  const n = await plies(page);
  const hs = await page.$eval(`${P} .sq.hint`, (e) => e.dataset.sq).catch(() => null);
  if (!hs) {
    await hintBtn.click().catch(() => {});
    await page.waitForSelector(`${P} .sq.hint`, { timeout: 8000 }).catch(() => {});
  }
  const from = await page.$eval(`${P} .sq.hint`, (e) => e.dataset.sq).catch(() => null);
  if (!from) break;
  await clickSq(page, from);
  const t = await page.$$eval(`${P} .sq.dot, ${P} .sq.cap`, (x) => x.map((e) => e.dataset.sq));
  await clickSq(page, t[0]);
  await waitPlies(page, n + 2);
  await waitIdle(page);
}
const l = await left();
check(l === 0 && (await hintBtn.isDisabled()), `after using all hints: 0 left and disabled (${l})`);
await reloadPlay(page);
await page.waitForSelector(`${P} .board`);
await page.waitForTimeout(800);
check((await left()) === l, `hint count survives reload (${await left()})`);
console.log('   arrow', a1);
await finish(browser);
