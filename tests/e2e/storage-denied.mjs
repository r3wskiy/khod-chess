// localStorage unavailable (sandboxed iframe / privacy mode): the app must boot, play, and say progress won't be kept.
import { check, clickSq, finish, launch, newPage, open, P, plies, waitPlies } from './lib.mjs';

const browser = await launch();
for (const mode of ['getter-throws', 'quota']) {
  const { ctx, page } = await newPage(browser, mode);
  await page.addInitScript((mode) => {
    if (mode === 'getter-throws') {
      Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('denied', 'SecurityError'); } });
    } else {
      Storage.prototype.setItem = function () { throw new DOMException('quota', 'QuotaExceededError'); };
    }
  }, mode);
  await open(page);
  await clickSq(page, 'e2');
  await clickSq(page, 'e4');
  await waitPlies(page, 2);
  check((await plies(page)) === 2, `${mode}: game playable`);
  await page.click('.tab[data-tab=progress]');
  const noteVisible = await page.$eval('.progress-page .notice', (n) => !n.hidden && n.offsetParent !== null).catch(() => false);
  check(noteVisible, `${mode}: Progress says progress will not be saved`);
  await ctx.close();
}
await finish(browser);
