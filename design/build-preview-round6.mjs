// Builds preview-round6.html (tokens.css + base CSS/header from preview-round2.src.html + round-5 CSS + pieces.ts +
// fischer.ts + streamer.ts inlined) and screenshots it. Run: node --no-warnings design/build-preview-round6.mjs [--no-shots] [--only=prefix]
// Screens: ?s=lobby | warn[&calm=1] | profile | game&ph=1|2&st=bubble|think|me|freeze|win|lose|draw[&calm=1]
//          | trans&t=<sec>[&calm=1] | cut&t=<sec> | cut&static=1 | cut&play=1      theme=light|dark
// Shots → design/shots-round6/
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const dir = new URL('.', import.meta.url).pathname;
const { PIECES } = await import(pathToFileURL(dir + 'pieces.ts').href);
const F = await import(pathToFileURL(dir + 'fischer.ts').href);
const S = await import(pathToFileURL(dir + 'streamer.ts').href);
const tokens = readFileSync(dir + 'tokens.css', 'utf8').replace(/@import url\([^)]*\);/, '');
const r2 = readFileSync(dir + 'preview-round2.src.html', 'utf8');
const base = r2.slice(r2.indexOf('/*@@TOKENS@@*/') + 14, r2.indexOf('</style>'));
const header = r2.slice(r2.indexOf('<header class="top">'), r2.indexOf('</header>') + 9);
const r5 = readFileSync(dir + 'preview-round5.src.html', 'utf8');
const r5css = r5.slice(r5.indexOf(':root {\n  --gold'), r5.indexOf('</style>'));

// every portrait variant the page needs (the page re-ids each insertion)
const PORTRAITS = {};
for (const e of S.LIVE_EXPRESSIONS) {
  PORTRAITS[`live-${e}`] = S.streamerPortrait('live', e);
  PORTRAITS[`live-${e}-s`] = S.streamerPortrait('live', e, { small: true });
  PORTRAITS[`live-${e}-nb`] = S.streamerPortrait('live', e, { badges: false });
  PORTRAITS[`live-${e}-bare`] = S.streamerPortrait('live', e, { bare: true });
}
for (const e of S.CORRUPT_EXPRESSIONS) {
  for (const seed of [1, 2, 3]) {
    PORTRAITS[`c-${e}-${seed}`] = S.streamerPortrait('corrupt', e, { seed });
    PORTRAITS[`c-${e}-${seed}-nb`] = S.streamerPortrait('corrupt', e, { seed, badges: false });
  }
  PORTRAITS[`c-${e}-s`] = S.streamerPortrait('corrupt', e, { small: true });
  PORTRAITS[`c-${e}-bare`] = S.streamerPortrait('corrupt', e, { bare: true, seed: 2 });
  PORTRAITS[`eyes-${e}`] = S.streamerPortrait('corrupt', e, { crop: 'eyes' });
}
const FISCHER = { smug: F.fischerPortrait('smug', { small: false }) };
const NOISE = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter><rect width="100%" height="100%" filter="url(#n)"/></svg>');
const fillN = (t) => S.fillStreamLine(t, { a: 'Аня', b: 'Миша', p: 'Аня' });
const s1 = (k, i) => [k, fillN(S.STREAMER_LINES[k][i].text)];
const s2 = (k, i) => [k, fillN(S.CORRUPT_LINES[k][i].text)];
const SAMPLE1 = [s1('game_start', 0), s1('good', 0), s1('mistake', 2), s1('best', 1), s1('check_on_him', 0), s1('he_captures', 0), s1('rook', 0), s1('he_sacrifices', 0), s1('long_think', 2), s1('blunder', 0), s1('mate_he_wins', 0),
  ['chat', S.STREAM_CHAT.idle.slice(0, 3).map((m) => `${m.user}: ${m.text}`).join(' · ')]];
const SAMPLE2 = [s2('enter', 2), s2('good', 0), s2('he_captures', 1), s2('rook', 1), s2('long_think', 1), s2('check_on_him', 0), s2('team_losing', 0), s2('mate_he_wins', 0), s2('team_wins', 1),
  ['chat', S.CORRUPT_CHAT.slice(0, 5).map((m) => `${m.user}: ${m.text}`).join(' · ')]];
const look = `const STREAMER_EYES = ${JSON.stringify(S.STREAMER_EYES)};\nconst streamerLookAt = ${S.streamerLookAt.toString()};`;
const html = readFileSync(dir + 'preview-round6.src.html', 'utf8')
  .replace('/*@@TOKENS@@*/', () => tokens)
  .replace('/*@@BASE@@*/', () => base)
  .replace('/*@@R5@@*/', () => r5css)
  .replace('<!--@@HEADER@@-->', () => header)
  .replace('/*@@LOOK@@*/', () => look)
  .replace('/*@@DATA@@*/', () => [
    `const PIECES = ${JSON.stringify(PIECES)};`,
    `const PORTRAITS = ${JSON.stringify(PORTRAITS)};`,
    `const FISCHER = ${JSON.stringify(FISCHER)};`,
    `const NOISE = ${JSON.stringify(NOISE)};`,
    `const LINES = ${JSON.stringify(S.STREAMER_LINES)};`,
    `const CLINES = ${JSON.stringify(S.CORRUPT_LINES)};`,
    `const CHAT_IDLE = ${JSON.stringify(S.STREAM_CHAT.idle.slice(0, 5))};`,
    `const CHAT_GOOD = ${JSON.stringify([...S.STREAM_CHAT.idle.slice(0, 2), ...S.STREAM_CHAT.team_good.slice(0, 3)])};`,
    `const CHAT_START = ${JSON.stringify(S.STREAM_CHAT.start)};`,
    `const CHAT_ROOK = ${JSON.stringify([S.STREAM_CHAT.idle[1], ...[1, 2, 4, 0].map((i) => S.STREAM_CHAT.boss_good[i])])};`,
    `const CCHAT = ${JSON.stringify(S.CORRUPT_CHAT)};`,
    `const ZUSER = ${JSON.stringify(S.CORRUPT_CHAT_USER)};`,
    `const TXT = ${JSON.stringify({ ...S.STREAM_TEXT, profile: S.STREAMER_PROFILE })};`,
    `const SAMPLE1 = ${JSON.stringify(SAMPLE1)};`,
    `const SAMPLE2 = ${JSON.stringify(SAMPLE2)};`,
  ].join('\n'));
writeFileSync(dir + 'preview-round6.html', html);
console.log('wrote preview-round6.html', (html.length / 1024).toFixed(0) + ' KB');

if (!process.argv.includes('--no-shots')) {
  const { chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs');
  const out = dir + 'shots-round6/';
  mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' });
  const vps = { desktop: { width: 1400, height: 900, deviceScaleFactor: 1 }, phone: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true } };
  const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7);
  const shots = [
    ['lobby', 's=lobby', ['light', 'dark']],
    ['warn', 's=warn', ['light', 'dark']],
    ['warn-calm', 's=warn&calm=1', ['dark']],
    ['profile', 's=profile', ['light', 'dark']],
    ['p1-bubble', 's=game&ph=1&st=bubble', ['light', 'dark']],
    ['p1-think', 's=game&ph=1&st=think', ['dark']],
    ['p1-me', 's=game&ph=1&st=me', ['light']],
    ...[0.2, 0.45, 0.8, 1.4, 1.65, 1.95, 2.3].map((t) => [`trans-${String(t).replace('.', '_')}s`, `s=trans&t=${t}`, ['dark']]),
    ...[0.6, 1.6].map((t) => [`trans-calm-${String(t).replace('.', '_')}s`, `s=trans&t=${t}&calm=1`, ['dark']]),
    ['p2-bubble', 's=game&ph=2&st=bubble', ['dark']],
    ['p2-think', 's=game&ph=2&st=think', ['dark']],
    ['p2-me', 's=game&ph=2&st=me', ['dark']],
    ['p2-freeze', 's=game&ph=2&st=freeze', ['dark']],
    ['p2-calm', 's=game&ph=2&st=bubble&calm=1', ['dark']],
    ...[0.6, 1.6, 2.4, 3.8, 4.7, 5.9, 6.8, 7.24, 7.6].map((t) => [`cut-${String(t).replace('.', '_')}s`, `s=cut&t=${t}`, ['dark']]),
    ['cut-static', 's=cut&static=1', ['dark']],
    ['end1-win', 's=game&ph=1&st=win', ['dark', 'light']],
    ['end1-lose', 's=game&ph=1&st=lose', ['dark']],
    ['end2-win', 's=game&ph=2&st=win', ['dark']],
    ['end2-lose', 's=game&ph=2&st=lose', ['dark']],
    ['end2-draw', 's=game&ph=2&st=draw', ['dark']],
    ['show-p1', 's=game&ph=1&st=show', ['dark']],
    ['show-p2', 's=game&ph=2&st=show', ['dark']],
  ];
  for (const [vpName, vp] of Object.entries(vps)) {
    for (const theme of ['light', 'dark']) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.deviceScaleFactor, isMobile: vp.isMobile, hasTouch: vp.hasTouch, colorScheme: theme, reducedMotion: 'no-preference' });
      const page = await ctx.newPage();
      page.on('console', (m) => { if (m.type() === 'error') console.log('console error:', m.text()); });
      page.on('pageerror', (e) => console.log('page error:', e.message));
      for (const [name, qs, themes] of shots) {
        if (!themes.includes(theme) || (only && !name.startsWith(only))) continue;
        await page.goto(pathToFileURL(dir + 'preview-round6.html').href + `?${qs}&theme=${theme}`);
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(name.includes('win') ? 900 : 350);
        await page.screenshot({ path: `${out}${name}-${vpName}-${theme}.png` });
      }
      await ctx.close();
    }
  }
  await browser.close();
  console.log('shots in', out);
}
