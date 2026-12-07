// Builds preview-round2.html (tokens.css + pieces.ts + bots.ts inlined) and screenshots it.
// Run: node --no-warnings design/build-preview-round2.mjs [--no-shots]
// Screens: ?s=menu|bots|online|game & theme=light|dark. Shots → design/shots-round2/<screen>-<desktop|phone>-<theme>.png
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const dir = new URL('.', import.meta.url).pathname;
const { PIECES } = await import(pathToFileURL(dir + 'pieces.ts').href);
const { BOTS } = await import(pathToFileURL(dir + 'bots.ts').href);
const tokens = readFileSync(dir + 'tokens.css', 'utf8').replace(/@import url\([^)]*\);/, '');
const html = readFileSync(dir + 'preview-round2.src.html', 'utf8')
  .replace('/*@@TOKENS@@*/', () => tokens)
  .replace('/*@@DATA@@*/', () => `const PIECES = ${JSON.stringify(PIECES)};\nconst BOTS = ${JSON.stringify(BOTS)};`);
writeFileSync(dir + 'preview-round2.html', html);
console.log('wrote preview-round2.html');

if (!process.argv.includes('--no-shots')) {
  const { chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs');
  const out = dir + 'shots-round2/';
  mkdirSync(out, { recursive: true });
  const browser = await chromium.launch();
  const vps = { desktop: { width: 1400, height: 900, deviceScaleFactor: 1 }, phone: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true } };
  for (const [vpName, vp] of Object.entries(vps)) {
    for (const theme of ['light', 'dark']) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.deviceScaleFactor, isMobile: vp.isMobile, hasTouch: vp.hasTouch, colorScheme: theme });
      const page = await ctx.newPage();
      page.on('console', m => { if (m.type() === 'error') console.log('console error:', m.text()); });
      page.on('pageerror', e => console.log('page error:', e.message));
      for (const s of ['menu', 'bots', 'online', 'game']) {
        await page.goto(pathToFileURL(dir + 'preview-round2.html').href + `?s=${s}&theme=${theme}`);
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(250);
        await page.screenshot({ path: `${out}${s}-${vpName}-${theme}.png` });
      }
      await ctx.close();
    }
  }
  await browser.close();
  console.log('shots in', out);
}
