// Builds preview-round7.html (tokens.css + base CSS/header from preview-round2.src.html + social.css + splash.ts + social.ts)
// and screenshots it. Run: node --no-warnings design/build-preview-round7.mjs [--no-shots]
// Screens: ?s=friends | empty | composer[&mode=fischer] | toast | gallery | window[&tray=1] | splash[&t=ms] | strip ; theme=light|dark
// Shots → /mnt/project-files/chess/screenshots/design-round7/ ; key images → /mnt/project-files/chess/media/round7-*.png
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const dir = new URL('.', import.meta.url).pathname;
const S = await import(pathToFileURL(dir + 'social.ts').href);
const SP = await import(pathToFileURL(dir + 'splash.ts').href);
const tokens = readFileSync(dir + 'tokens.css', 'utf8').replace(/@import url\([^)]*\);/, '');
const r2 = readFileSync(dir + 'preview-round2.src.html', 'utf8');
const base = r2.slice(r2.indexOf('/*@@TOKENS@@*/') + 14, r2.indexOf('</style>'));
const header = r2.slice(r2.indexOf('<header class="top">'), r2.indexOf('</header>') + 9);
// fictional people; keys stand in for key fingerprints
const KEYS = { me: 'kMe0sasha7F3KQ9ZDxx0000', anya: 'kAnya9x2LpQ', misha: 'kMisha4tR8w', lena: 'kLena7mK2d', gosha: 'kGosha1zz8', dima: 'kDima5vB313', vera: 'kVera3hJ6r' };
const AV = Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k, S.avatarSvg(v)]));
const IC = Object.fromEntries(Object.keys(S.SOCIAL_ICON_PATHS).map((k) => [k, S.socialIcon(k)]));
IC.back = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 6 8.5 12l6 6"/></svg>';
IC.copy = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M5 15V6a1 1 0 0 1 1-1h9"/></svg>';
const appicon = 'data:image/svg+xml;utf8,' + encodeURIComponent(readFileSync(dir + 'appicon.svg', 'utf8'));
const html = readFileSync(dir + 'preview-round7.src.html', 'utf8')
  .replace('/*@@TOKENS@@*/', () => tokens)
  .replace('/*@@BASE@@*/', () => base)
  .replace('/*@@SOCIAL@@*/', () => readFileSync(dir + 'social.css', 'utf8'))
  .replace('/*@@SPLASHCSS@@*/', () => SP.splashCSS())
  .replace('<!--@@HEADER@@-->', () => header)
  .replace('/*@@DATA@@*/', () => [
    `const AV = ${JSON.stringify(AV)};`, `const IC = ${JSON.stringify(IC)};`,
    `const TRAY = ${JSON.stringify(S.trayIconSvg({ dark: true, badge: true }))};`, `const TRAY_L = ${JSON.stringify(S.trayIconSvg({ badge: true }))};`,
    `const APPICON = ${JSON.stringify(appicon)};`,
    `const SPLASH_MARKUP = ${JSON.stringify(SP.splashMarkup())};`, `const SPLASH_MARK = ${JSON.stringify(SP.splashMarkSvg())};`,
  ].join('\n'));
writeFileSync(dir + 'preview-round7.html', html);
console.log('wrote preview-round7.html');

if (!process.argv.includes('--no-shots')) {
  const { chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs');
  const out = '/mnt/project-files/chess/screenshots/design-round7/';
  const media = '/mnt/project-files/chess/media/';
  mkdirSync(out, { recursive: true }); mkdirSync(media, { recursive: true });
  const browser = await chromium.launch();
  const url = pathToFileURL(dir + 'preview-round7.html').href;
  const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7);
  const vps = {
    desktop: { viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 },
    phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  };
  const shots = [
    // name, query, viewports, themes, extra
    ['friends', 's=friends', ['desktop', 'phone'], ['light', 'dark']],
    ['friends-empty', 's=empty', ['desktop', 'phone'], ['light', 'dark']],
    ['composer', 's=composer', ['desktop', 'phone'], ['light', 'dark'], { viewport: { width: 1400, height: 980 } }],
    ['composer-fischer', 's=composer&mode=fischer', ['desktop', 'phone'], ['dark'], { viewport: { width: 1400, height: 980 } }],
    ['toast-inpage', 's=toast', ['desktop', 'phone'], ['light', 'dark']],
    ['toast-gallery', 's=gallery', ['desktop'], ['light', 'dark'], { viewport: { width: 860, height: 620 } }],
    ['toast-window', 's=window&tray=1', ['desktop'], ['light', 'dark'], { viewport: { width: 1200, height: 640 } }],
    ['toast-hero', 's=hero', ['desktop'], ['light', 'dark'], { viewport: { width: 800, height: 400 } }],
    ['splash-strip', 's=strip', ['desktop'], ['light', 'dark'], { viewport: { width: 1400, height: 520 } }],
    ...[0, 160, 300, 440, 560, 900].map((t) => [`splash-${t}ms`, `s=splash&t=${t}`, ['phone'], ['dark']]),
  ];
  const take = async (name, qs, vpName, theme, extra = {}, file) => {
    const ctx = await browser.newContext({ ...vps[vpName], ...(vpName === 'desktop' ? extra : {}), colorScheme: theme, reducedMotion: 'no-preference' });
    const page = await ctx.newPage();
    page.on('console', (m) => { if (m.type() === 'error') console.log('console error:', m.text()); });
    page.on('pageerror', (e) => console.log('page error:', e.message));
    await page.goto(`${url}?${qs}&theme=${theme}`);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(qs.startsWith('s=splash') || qs.startsWith('s=strip') ? 50 : 450);
    await page.screenshot({ path: file ?? `${out}${name}-${vpName}-${theme}.png` });
    await ctx.close();
  };
  for (const [name, qs, vpList, themes, extra] of shots) {
    if (only && !name.startsWith(only)) continue;
    for (const vp of vpList) for (const th of themes) await take(name, qs, vp, th, extra);
  }
  if (!only) {
    await take('k1', 's=friends', 'desktop', 'dark', { viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 }, media + 'round7-friends.png');
    await take('k2', 's=hero', 'desktop', 'dark', { viewport: { width: 800, height: 400 }, deviceScaleFactor: 2 }, media + 'round7-invite.png');
  }
  await browser.close();
  console.log('shots in', out);
}
