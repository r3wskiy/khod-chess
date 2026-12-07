// Tester, round 3 — the standalone web build (dist-web) served under a GitHub-Pages-like sub-path /khod-chess/.
//
//   VITE_PEER_HOST=127.0.0.1 VITE_PEER_PORT=9000 npx vite build --mode web --outDir dist-web-local
//   node tests/e2e/tester-r3-web.mjs          (exit code 1 = a check failed)
//
// Checks: no window.claude waits (menu/online/screens fast), every screen opens, fonts bundled (same origin),
// no request to another host, manifest valid (relative id/start_url/scope inside the sub-path, icons exist incl.
// maskable, right sizes), service worker scope = sub-path, offline reload incl. engine wasm, update flow when a
// new build is deployed (new index served at once, new SW takes over after the old tabs close, old shell caches
// removed, runtime cache pruned), navigating to a non-HTML file in scope does not replace the offline shell
// (BUG-024), runtime cache pruned (BUG-025), engine cached on the first visit (BUG-023), install button only after beforeinstallprompt.
import { createServer } from 'node:http';
import { cpSync, readFileSync, writeFileSync, readdirSync, renameSync, rmSync, statSync, createReadStream } from 'node:fs';
import { extname, join, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const BASE_DIST = process.env.DIST || join(ROOT, 'dist-web-local');
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/tester-round3';
const PORT = 8795;
const PREFIX = '/khod-chess/';
const SITE = `http://127.0.0.1:${PORT}${PREFIX}`;

let failures = 0;
const errors = [];
function check(cond, msg) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
  return cond;
}

// ------------------------------------------------------------------ builds A / B / C (simulated deploys)
const TMP = '/tmp/khod-r3-builds';
rmSync(TMP, { recursive: true, force: true });
/** A copy of the build with a new hashed CSS file name, a marker in index.html and a new SW version —
 *  what a real redeploy looks like to the browser. */
function makeBuild(tag) {
  const dir = join(TMP, tag);
  cpSync(BASE_DIST, dir, { recursive: true });
  if (tag === 'A') return dir;
  const css = readdirSync(join(dir, 'assets')).find((f) => /^index-.*\.css$/.test(f));
  const newCss = css.replace(/\.css$/, `-${tag}.css`);
  writeFileSync(join(dir, 'assets', newCss), readFileSync(join(dir, 'assets', css), 'utf8') + `\n/* build ${tag} */\n`);
  rmSync(join(dir, 'assets', css));
  let html = readFileSync(join(dir, 'index.html'), 'utf8').replace(css, newCss).replace('<head>', `<head>\n    <meta name="khod-build" content="${tag}">`);
  writeFileSync(join(dir, 'index.html'), html);
  let sw = readFileSync(join(dir, 'sw.js'), 'utf8').replace(css, newCss).replace(/const VERSION = '([^']+)'/, (_m, v) => `const VERSION = '${v}${tag}'`);
  writeFileSync(join(dir, 'sw.js'), sw);
  return dir;
}
const builds = { A: makeBuild('A'), B: makeBuild('B'), C: makeBuild('C') };
let current = builds.A;

// ------------------------------------------------------------------ server (GitHub Pages-like: max-age 600; HTML no-cache = the
// state 10 minutes after the last visit on Pages, so offline navigations really fall back to the SW shell)
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.woff': 'font/woff', '.txt': 'text/plain; charset=utf-8',
};
const served = [];
const http = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  served.push(url.pathname);
  if (!url.pathname.startsWith(PREFIX)) return res.writeHead(404).end('not found');
  let rel = decodeURIComponent(url.pathname.slice(PREFIX.length)) || 'index.html';
  if (rel.endsWith('/')) rel += 'index.html';
  const file = normalize(join(current, rel));
  let st;
  try {
    st = statSync(file);
  } catch {
    return res.writeHead(404).end('not found');
  }
  if (!st.isFile() || !file.startsWith(current)) return res.writeHead(404).end('not found');
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': rel.endsWith('.html') ? 'no-cache' : 'max-age=600' });
  createReadStream(file).pipe(res);
});
await new Promise((r) => http.listen(PORT, '127.0.0.1', r));
// also something outside the sub-path, to make sure the SW never controls it
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' });

async function device(tag) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const external = [];
  ctx.on('request', (r) => {
    const u = new URL(r.url());
    if (!['127.0.0.1', 'localhost'].includes(u.hostname) && !u.protocol.startsWith('data') && !u.protocol.startsWith('blob')) external.push(r.url());
  });
  const page = await ctx.newPage();
  hook(page, tag);
  return { ctx, page, external, tag };
}
function hook(page, tag) {
  page.on('console', (m) => {
    if ((m.type() === 'error' || m.type() === 'warning') && !(tag === 'outside' && /404/.test(m.text()))) errors.push(`${tag} [${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`${tag} [pageerror] ${e.message}`));
}
const shot = (page, name) => page.screenshot({ path: `${OUT}/web-${name}.png` }).catch(() => {});
const swReady = (page) => page.waitForFunction(() => !!navigator.serviceWorker?.controller, null, { timeout: 20000 }).then(() => true).catch(() => false);
const engineReady = (page) =>
  page.waitForFunction(() => {
    const n = document.querySelector('.screen-play .notice');
    return n && (n.hidden || !/загружается/i.test(n.textContent));
  }, null, { timeout: 30000 });
const buildTag = (page) => page.evaluate(() => document.querySelector('meta[name=khod-build]')?.content ?? 'A');

try {
  // ================================================================== 1. start-up without window.claude
  const D = await device('web');
  const t0 = Date.now();
  await D.page.goto(SITE);
  await D.page.waitForSelector('.screen-menu:not([hidden])');
  const tMenu = Date.now() - t0;
  check(tMenu < 3000, `menu shown ${tMenu} ms after navigation (no window.claude wait)`);
  check(await D.page.evaluate(() => typeof window.claude === 'undefined'), 'no window.claude on the page');
  await shot(D.page, '1-menu');

  // every tile / tab opens its screen quickly
  const screens = [
    ['bots', '.screen-bots'],
    ['online', '.screen-online'],
    ['review', '.screen-review'],
    ['train', '.screen-train'],
    ['progress', '.progress-page'],
  ];
  for (const [tile, sel] of screens) {
    await D.page.click('.logo');
    await D.page.waitForSelector('.screen-menu:not([hidden])');
    const t = Date.now();
    await D.page.click(`.mn-tile[data-tile=${tile}]`);
    const ok = await D.page.waitForSelector(`${sel}:not([hidden])`, { timeout: 5000 }).then(() => true).catch(() => false);
    check(ok, `tile «${tile}» opens ${sel} (${Date.now() - t} ms)`);
  }
  // online: the create button must be usable without the 4 s claude.use('room') wait
  await D.page.click('.logo');
  {
    const t = Date.now();
    await D.page.click('.mn-tile[data-tile=online]');
    const ok = await D.page.waitForSelector('.on-create .btn-primary', { timeout: 8000 }).then(() => true).catch(() => false);
    check(ok && Date.now() - t < 2000, `online lobby ready in ${Date.now() - t} ms`);
    check(/через интернет/.test(await D.page.textContent('.screen-online')), 'online subtitle «через интернет»');
    await shot(D.page, '2-online-lobby');
  }
  await D.page.click('.logo');
  await D.page.click('.mn-tile[data-tile=settings]');
  check(await D.page.waitForSelector('dialog[open], .dialog:not([hidden]), .modal:not([hidden])', { timeout: 3000 }).then(() => true).catch(() => false), 'settings dialog opens');
  await D.page.keyboard.press('Escape');
  for (const tab of ['play', 'review', 'train', 'menu']) {
    await D.page.click(`.tab[data-tab=${tab}]`);
    check(await D.page.isVisible(`.screen-${tab}`), `tab «${tab}» shows .screen-${tab}`);
  }
  // engine (the wasm comes from the sub-path, not the site root)
  await D.page.click('.tab[data-tab=play]');
  await engineReady(D.page);
  const warn = await D.page.$eval('.screen-play .notice', (n) => (!n.hidden && n.classList.contains('warn') ? n.textContent : ''));
  check(!warn, `engine ready under ${PREFIX} (${warn || 'ok'})`);
  check(!served.some((p) => !p.startsWith(PREFIX)), `nothing requested outside ${PREFIX} (${served.filter((p) => !p.startsWith(PREFIX)).join(', ') || 'none'})`);

  // fonts bundled
  const fonts = await D.page.evaluate(async () => {
    await document.fonts.ready;
    const css = [...document.styleSheets].map((s) => s.href || '').filter(Boolean);
    const faces = [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replace(/["']/g, ''));
    return { css, faces: [...new Set(faces)], onest: document.fonts.check('16px Onest'), mono: document.fonts.check('16px "JetBrains Mono"'), family: getComputedStyle(document.body).fontFamily };
  });
  check(!fonts.css.some((h) => !h.startsWith('http://127.0.0.1:' + PORT)) && fonts.faces.includes('Onest'), `Onest loaded from the site itself (${fonts.faces.join(', ')}; body: ${fonts.family})`);
  check(D.external.length === 0, `no requests to external hosts (${D.external.slice(0, 5).join(', ') || 'none'})`);
  check(!(await D.page.isVisible('.mn-install')), 'no install button without beforeinstallprompt');

  // ================================================================== 2. manifest
  const mf = await D.page.evaluate(async () => {
    const l = document.querySelector('link[rel=manifest]');
    const r = await fetch(l.href);
    return { href: l.href, type: r.headers.get('content-type'), json: await r.json() };
  });
  const m = mf.json;
  const abs = (u) => new URL(u, mf.href).href;
  check(mf.href === SITE + 'manifest.webmanifest', `manifest linked relative to the sub-path (${mf.href})`);
  check(abs(m.start_url) === SITE && abs(m.scope) === SITE && abs(m.id ?? m.start_url) === SITE, `start_url/scope/id resolve to ${SITE}`);
  check(!/^\//.test(m.start_url) && !/^\//.test(m.scope), 'start_url and scope are relative (no leading /)');
  check(m.display === 'standalone' && m.name && m.short_name && m.lang === 'ru', 'display standalone, name, short_name, lang ru');
  const iconInfo = [];
  for (const ic of m.icons) {
    const r = await D.page.evaluate(async (u) => {
      const res = await fetch(u);
      if (!res.ok) return { ok: false };
      const bmp = await createImageBitmap(await res.blob());
      return { ok: true, type: res.headers.get('content-type'), w: bmp.width, h: bmp.height };
    }, abs(ic.src));
    iconInfo.push({ ...ic, ...r });
    check(r.ok && r.type === ic.type && `${r.w}x${r.h}` === ic.sizes, `icon ${ic.src} (${ic.purpose}) exists, ${r.w}x${r.h} ${r.type}`);
  }
  check(iconInfo.some((i) => i.purpose === 'any' && i.sizes === '192x192') && iconInfo.some((i) => i.purpose === 'any' && i.sizes === '512x512'), 'any-purpose 192 + 512 icons');
  check(iconInfo.some((i) => /maskable/.test(i.purpose)), 'maskable icon present');
  // maskable: the safe zone (circle r = 40 %) must hold the artwork; the corners must be opaque (full bleed)
  const mask = await D.page.evaluate(async (u) => {
    const bmp = await createImageBitmap(await (await fetch(u)).blob());
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(bmp, 0, 0);
    const px = (a, b) => x.getImageData(a, b, 1, 1).data[3];
    return { corner: Math.min(px(0, 0), px(bmp.width - 1, 0), px(0, bmp.height - 1), px(bmp.width - 1, bmp.height - 1)) };
  }, abs(iconInfo.find((i) => /maskable/.test(i.purpose)).src));
  check(mask.corner === 255, `maskable icon is full-bleed (corner alpha ${mask.corner})`);
  const apple = await D.page.evaluate(async () => (await fetch(document.querySelector('link[rel=apple-touch-icon]').href)).status);
  check(apple === 200, 'apple-touch-icon exists');
  check(await D.page.evaluate(() => document.querySelector('meta[name=theme-color]')?.content === '#11744f'), 'theme-color meta');

  // ================================================================== 3. service worker: scope, offline
  check(await swReady(D.page), 'service worker controls the page');
  const reg = await D.page.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration();
    return { scope: r.scope, script: r.active.scriptURL };
  });
  check(reg.scope === SITE, `SW scope stays inside the sub-path (${reg.scope})`);
  check(reg.script === SITE + 'sw.js', `SW script ${reg.script}`);
  // an outside page in the same origin is not controlled
  const outside = await D.ctx.newPage();
  hook(outside, 'outside');
  await outside.goto(`http://127.0.0.1:${PORT}/other/`).catch(() => {});
  check(!(await outside.evaluate(() => !!navigator.serviceWorker?.controller)), 'a page outside /khod-chess/ is not controlled by the SW');
  await outside.close();

  // engine wasm in the cache after the first game; offline reload incl. engine
  const cached = await D.page.evaluate(async () => {
    const keys = [];
    for (const k of await caches.keys()) for (const r of await (await caches.open(k)).keys()) keys.push(k + ' ' + new URL(r.url).pathname);
    return keys;
  });
  check(cached.some((k) => k.endsWith('stockfish-18-lite-single.wasm')), 'BUG-023: engine wasm cached during the first visit (engine was used)');
  check(cached.some((k) => /woff2$/.test(k)), 'fonts precached');
  await D.ctx.setOffline(true);
  await D.page.reload();
  check(await D.page.waitForSelector('.screen-menu:not([hidden])', { timeout: 15000 }).then(() => true).catch(() => false), 'offline reload shows the menu');
  check(await D.page.evaluate(() => document.fonts.check('16px Onest') && [...document.fonts].some((f) => f.family.includes('Onest') && f.status === 'loaded')), 'offline: Onest still loaded');
  await D.page.click('.tab[data-tab=play]');
  await engineReady(D.page);
  const owarn = await D.page.$eval('.screen-play .notice', (n) => (!n.hidden && n.classList.contains('warn') ? n.textContent : ''));
  if (owarn) await shot(D.page, 'BUG-023-offline-engine-unavailable');
  check(!owarn, `BUG-023: offline after the first visit: engine ready (${owarn || 'ok'})`);
  await D.page.click('.screen-play .sq[data-sq="e2"]');
  await D.page.click('.screen-play .sq[data-sq="e4"]');
  check(
    await D.page.waitForFunction(() => document.querySelectorAll('.screen-play .moves .m[data-ply]').length >= 2, null, { timeout: 20000 }).then(() => true).catch(() => false),
    'BUG-023: offline after the first visit: the bot answers',
  );
  // the online lobby offline: the P2P chunk is precached; the join fails with a Russian message
  await D.page.click('.logo');
  await D.page.click('.mn-tile[data-tile=online]');
  check(await D.page.waitForSelector('.on-create .btn-primary', { timeout: 8000 }).then(() => true).catch(() => false), 'offline: online lobby opens (P2P chunk precached)');
  await shot(D.page, '3-offline-online-lobby');
  await D.ctx.setOffline(false);

  // ================================================================== 4. BUG-024: navigating to a non-HTML file in scope
  {
    const E = await device('poison');
    await E.page.goto(SITE);
    await E.page.waitForSelector('.screen-menu:not([hidden])');
    await swReady(E.page);
    await E.page.reload(); // the SW now sees navigations
    await E.page.waitForSelector('.screen-menu:not([hidden])');
    // user opens the manifest (or an icon, sw.js…) in the installed app's scope, e.g. from devtools / a link
    await E.page.goto(SITE + 'manifest.webmanifest');
    await E.ctx.setOffline(true);
    await E.page.goto(SITE).catch(() => {});
    const ok = await E.page.waitForSelector('.screen-menu:not([hidden])', { timeout: 8000 }).then(() => true).catch(() => false);
    if (!ok) await shot(E.page, 'BUG-024-offline-shell-is-manifest');
    check(ok, 'BUG-024: after opening manifest.webmanifest, the offline start page is still the app (not the JSON)');
    await E.ctx.close();
  }

  // ================================================================== 5. update flow: deploy B while a tab of A is open
  {
    current = builds.A;
    const U = await device('update');
    await U.page.goto(SITE);
    await U.page.waitForSelector('.screen-menu:not([hidden])');
    await swReady(U.page);
    const v1 = await U.page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).active.scriptURL && (await caches.keys()).filter((k) => k.startsWith('khod-shell-')));
    check(v1.length === 1, `one shell cache for build A (${v1})`);

    current = builds.B; // deploy
    await U.page.reload();
    await U.page.waitForSelector('.screen-menu:not([hidden])');
    check((await buildTag(U.page)) === 'B', 'after a deploy, the next reload serves the new index (network first, not the cached shell)');
    const st = await U.page.evaluate(async () => {
      const r = await navigator.serviceWorker.getRegistration();
      await r.update().catch(() => {});
      for (let i = 0; i < 50 && r.installing; i++) await new Promise((res) => setTimeout(res, 100));
      return { waiting: !!r.waiting, active: !!r.active };
    });
    check(st.waiting && st.active, 'new SW installed and waiting while the old tab is open');
    const cssOk = await U.page.evaluate(() => [...document.styleSheets].some((s) => /-B\.css$/.test(s.href || '') && s.cssRules.length > 0));
    check(cssOk, 'build B CSS loaded through the old SW');

    // close every tab of the site, open again → B's SW is active, A's shell cache deleted
    const P2 = await U.ctx.newPage();
    hook(P2, 'update2');
    await U.page.close();
    await P2.waitForTimeout(3000); // the waiting worker activates once the last client is gone
    await P2.goto(SITE);
    await P2.waitForSelector('.screen-menu:not([hidden])');
    await P2.waitForFunction(async () => {
      const r = await navigator.serviceWorker.getRegistration();
      return !r.waiting && (await caches.keys()).filter((k) => k.startsWith('khod-shell-')).length === 1;
    }, null, { timeout: 10000 }).catch(() => {});
    const after = await P2.evaluate(async () => {
      const r = await navigator.serviceWorker.getRegistration();
      return { waiting: !!r.waiting, shells: (await caches.keys()).filter((k) => k.startsWith('khod-shell-')) };
    });
    check(!after.waiting && after.shells.length === 1 && /B$/.test(after.shells[0]), `after all tabs closed: B active, old shell removed (${after.shells})`);
    await U.ctx.setOffline(true);
    await P2.reload();
    await P2.waitForSelector('.screen-menu:not([hidden])', { timeout: 10000 }).catch(() => {});
    check((await buildTag(P2)) === 'B', 'offline after the update: build B');
    check(await P2.evaluate(() => [...document.styleSheets].some((s) => /-B\.css$/.test(s.href || '') && s.cssRules.length > 0)), 'offline after the update: B CSS from the cache');
    await U.ctx.setOffline(false);

    // deploy C; let it take over; the runtime cache must not keep assets of B (and A) forever
    current = builds.C;
    await P2.reload();
    await P2.waitForSelector('.screen-menu:not([hidden])');
    await P2.evaluate(async () => {
      const r = await navigator.serviceWorker.getRegistration();
      await r.update().catch(() => {});
      for (let i = 0; i < 50 && r.installing; i++) await new Promise((res) => setTimeout(res, 100));
    });
    const P3 = await U.ctx.newPage();
    hook(P3, 'update3');
    await P2.close();
    await P3.waitForTimeout(3000);
    await P3.goto(SITE);
    await P3.waitForSelector('.screen-menu:not([hidden])');
    await P3.waitForTimeout(1500);
    check((await buildTag(P3)) === 'C', 'third deploy served');
    const rt = await P3.evaluate(async () => {
      const out = [];
      for (const k of await caches.keys()) if (!k.startsWith('khod-shell-')) for (const r of await (await caches.open(k)).keys()) out.push(new URL(r.url).pathname);
      return out;
    });
    const stale = rt.filter((p) => /-(B)\.css$/.test(p));
    check(stale.length === 0, `BUG-025: runtime cache pruned on update (stale entries: ${stale.join(', ') || 'none'}; runtime: ${rt.length} entries)`);
    await U.ctx.close();
  }

  // ================================================================== 6. install button only on beforeinstallprompt
  {
    current = builds.A;
    const I = await device('install');
    await I.page.goto(SITE);
    await I.page.waitForSelector('.screen-menu:not([hidden])');
    check(!(await I.page.isVisible('.mn-install')), 'install: hidden before the event');
    await I.page.evaluate(() => {
      const e = new Event('beforeinstallprompt', { cancelable: true });
      e.prompt = () => {
        window.__prompted = (window.__prompted || 0) + 1;
        return Promise.resolve();
      };
      e.userChoice = Promise.resolve({ outcome: 'dismissed', platform: 'web' });
      window.dispatchEvent(e);
      window.__defaultPrevented = e.defaultPrevented;
    });
    await I.page.waitForTimeout(200);
    check(await I.page.isVisible('.mn-install'), 'install: shown after beforeinstallprompt');
    check(await I.page.evaluate(() => window.__defaultPrevented), 'install: mini-infobar suppressed (preventDefault)');
    check(/Установить приложение/.test(await I.page.textContent('.mn-install')), 'install: «Установить приложение»');
    await shot(I.page, '4-install-button');
    await I.page.click('.mn-install');
    await I.page.waitForTimeout(200);
    check((await I.page.evaluate(() => window.__prompted)) === 1, 'install: click calls prompt() once');
    check(!(await I.page.isVisible('.mn-install')), 'install: hidden after the prompt was used (the event is single-use)');
    await I.page.evaluate(() => {
      const e = new Event('beforeinstallprompt', { cancelable: true });
      e.prompt = () => Promise.resolve();
      e.userChoice = Promise.resolve({ outcome: 'accepted' });
      window.dispatchEvent(e);
      window.dispatchEvent(new Event('appinstalled'));
    });
    await I.page.waitForTimeout(200);
    check(!(await I.page.isVisible('.mn-install')), 'install: hidden after appinstalled');
    await I.ctx.close();
  }
} catch (e) {
  check(false, 'aborted: ' + e.stack);
}

// consequences of BUG-023 (engine fetch offline) and BUG-024 (offline navigation) are reported above
const relevant = errors.filter((e) => !/WASM streaming failed|\[pageerror\] Failed to fetch/.test(e) && !e.startsWith('poison '));
check(relevant.length === 0, `no console errors/warnings${relevant.length ? ':\n   ' + relevant.join('\n   ') : ''}`);
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
await browser.close();
http.close();
process.exit(failures ? 1 : 0);
