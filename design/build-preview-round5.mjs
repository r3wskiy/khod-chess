// Builds preview-round5.html (tokens.css + base CSS/header from preview-round2.src.html + pieces.ts + fischer.ts inlined)
// and screenshots it. Run: node --no-warnings design/build-preview-round5.mjs [--no-shots]
// Screens: ?s=lobby | game&st=bubble|typing|quote|think|anya|me|win|lose|draw | profile | cut&t=<sec> | cut&static=1 | cut&play=1
// theme=light|dark. Shots → design/shots-round5/
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const dir = new URL('.', import.meta.url).pathname;
const { PIECES } = await import(pathToFileURL(dir + 'pieces.ts').href);
const F = await import(pathToFileURL(dir + 'fischer.ts').href);
const tokens = readFileSync(dir + 'tokens.css', 'utf8').replace(/@import url\([^)]*\);/, '');
const r2 = readFileSync(dir + 'preview-round2.src.html', 'utf8');
const base = r2.slice(r2.indexOf('/*@@TOKENS@@*/') + 14, r2.indexOf('</style>'));
const header = r2.slice(r2.indexOf('<header class="top">'), r2.indexOf('</header>') + 9);
const FP = Object.fromEntries(F.FISCHER_EXPRESSIONS.map((e) => [e, { l: F.fischerPortrait(e), s: F.fischerPortrait(e, { small: true }) }]));
const pick = (k, i) => [k, F.fillFischerLine(F.FISCHER_LINES[k][i].text, { a: 'Аня', b: 'Миша', p: 'Аня' })];
const SAMPLE = [pick('game_start', 0), pick('blunder', 1), pick('blunder', 4), pick('mistake', 0), pick('inaccuracy', 2), pick('good', 2), pick('excellent', 0), pick('best', 0),
  pick('check_on_him', 1), pick('team_captures_queen', 0), pick('he_captures', 4), pick('castle', 2), pick('long_think', 1), pick('team_winning', 3), pick('team_losing', 0), pick('mate_he_wins', 0), pick('team_wins', 0), pick('draw', 1)];
const html = readFileSync(dir + 'preview-round5.src.html', 'utf8')
  .replace('/*@@TOKENS@@*/', () => tokens)
  .replace('/*@@BASE@@*/', () => base)
  .replace('<!--@@HEADER@@-->', () => header)
  .replace('/*@@DATA@@*/', () => `const PIECES = ${JSON.stringify(PIECES)};\nconst FP = ${JSON.stringify(FP)};\nconst QUOTES = ${JSON.stringify(F.FISCHER_QUOTES)};\nconst CUT_QUOTE = ${JSON.stringify(F.FISCHER_CUTSCENE_QUOTE_ID)};\nconst SAMPLE = ${JSON.stringify(SAMPLE)};`);
writeFileSync(dir + 'preview-round5.html', html);
console.log('wrote preview-round5.html');

if (!process.argv.includes('--no-shots')) {
  const { chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs');
  const out = dir + 'shots-round5/';
  mkdirSync(out, { recursive: true });
  const browser = await chromium.launch();
  const vps = { desktop: { width: 1400, height: 900, deviceScaleFactor: 1 }, phone: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true } };
  const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7);
  const shots = [
    ['lobby', 's=lobby', ['light', 'dark']],
    ['profile', 's=profile', ['light', 'dark']],
    ['game-bubble', 's=game&st=bubble', ['light', 'dark']],
    ['game-quote', 's=game&st=quote', ['light']],
    ['game-anya', 's=game&st=anya', ['light', 'dark']],
    ['game-me', 's=game&st=me', ['dark']],
    ['game-think', 's=game&st=think', ['light']],
    ['end-win', 's=game&st=win', ['light', 'dark']],
    ['end-lose', 's=game&st=lose', ['light']],
    ['end-draw', 's=game&st=draw', ['dark']],
    ...[0.7, 1.4, 2.2, 3.4, 4.4, 5.6, 6.9, 7.5, 8.0].map((t) => [`cut-${String(t).replace('.', '_')}s`, `s=cut&t=${t}`, ['dark']]),
    ['cut-static', 's=cut&static=1', ['dark']],
  ];
  for (const [vpName, vp] of Object.entries(vps)) {
    for (const theme of ['light', 'dark']) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.deviceScaleFactor, isMobile: vp.isMobile, hasTouch: vp.hasTouch, colorScheme: theme, reducedMotion: 'no-preference' });
      const page = await ctx.newPage();
      page.on('console', (m) => { if (m.type() === 'error') console.log('console error:', m.text()); });
      page.on('pageerror', (e) => console.log('page error:', e.message));
      for (const [name, qs, themes] of shots) {
        if (!themes.includes(theme) || (only && !name.startsWith(only))) continue;
        await page.goto(pathToFileURL(dir + 'preview-round5.html').href + `?${qs}&theme=${theme}`);
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(name.startsWith('end-win') ? 900 : 350);
        await page.screenshot({ path: `${out}${name}-${vpName}-${theme}.png` });
      }
      await ctx.close();
    }
  }
  await browser.close();
  console.log('shots in', out);
}
