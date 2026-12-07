// Tester, round 3 — the packaged desktop app (Linux AppImage from desktop/out/).
//
//   cd desktop && npm run dist:linux          (→ desktop/out/Khod-<v>-linux-x86_64.AppImage)
//   xvfb-run -a node tests/e2e/tester-r3-electron.mjs
//
// Checks: the AppImage itself starts (APPIMAGE_EXTRACT_AND_RUN, no FUSE) and shows the app; packaged app ignores the
// dev-only env overrides; window size / minimum size; icon in the AppImage (.DirIcon, hicolor, desktop entry) and on
// the window; X11 WM_CLASS matches StartupWMClass of the desktop entry; no application menu / devtools shortcuts;
// external links → system browser (shell.openExternal), never a new window; navigation to other origins / file:
// blocked; window.open denied; path traversal on app://; CSP blocks eval; permission prompts denied; single instance.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from '/opt/node22/lib/node_modules/playwright/index.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/tester-round3';
const OUTDIR = join(ROOT, 'desktop/out');
const IMAGE = process.env.APPIMAGE_FILE || join(OUTDIR, readdirSync(OUTDIR).find((f) => f.endsWith('.AppImage')) ?? 'missing.AppImage');
let failures = 0;
const errors = [];
function check(cond, msg) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
  return cond;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** X11 WM_CLASS of every top-level window whose name matches (libX11 via ctypes; no xprop in the sandbox) */
const WMCLASS_PY = '/tmp/khod-r3-wmclass.py';
writeFileSync(
  WMCLASS_PY,
  `import ctypes, json
x = ctypes.cdll.LoadLibrary('libX11.so.6')
x.XOpenDisplay.restype = ctypes.c_void_p
d = x.XOpenDisplay(None)
class CH(ctypes.Structure):
    _fields_ = [('res_name', ctypes.c_char_p), ('res_class', ctypes.c_char_p)]
x.XDefaultRootWindow.restype = ctypes.c_ulong
x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x.XQueryTree.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)), ctypes.POINTER(ctypes.c_uint)]
x.XGetClassHint.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(CH)]
out = []
def walk(w, depth):
    h = CH()
    if x.XGetClassHint(d, w, ctypes.byref(h)):
        out.append([h.res_name.decode('utf-8', 'replace') if h.res_name else None, h.res_class.decode('utf-8', 'replace') if h.res_class else None])
    if depth > 3: return
    r = ctypes.c_ulong(); p = ctypes.c_ulong(); ch = ctypes.POINTER(ctypes.c_ulong)(); n = ctypes.c_uint()
    if x.XQueryTree(d, w, ctypes.byref(r), ctypes.byref(p), ctypes.byref(ch), ctypes.byref(n)):
        for i in range(n.value): walk(ch[i], depth + 1)
walk(x.XDefaultRootWindow(d), 0)
print(json.dumps(out))
`,
);
const wmClasses = () => JSON.parse(execFileSync('python3', ['-I', WMCLASS_PY], { encoding: 'utf8' }));

// ------------------------------------------------------------------ AppImage contents
check(existsSync(IMAGE), `AppImage present (${IMAGE})`);
const EX = '/tmp/khod-r3-appimage';
rmSync(EX, { recursive: true, force: true });
mkdirSync(EX, { recursive: true });
execFileSync(IMAGE, ['--appimage-extract'], { cwd: EX, stdio: 'ignore' });
const SQ = join(EX, 'squashfs-root');
const desktopFile = readdirSync(SQ).find((f) => f.endsWith('.desktop'));
const entry = readFileSync(join(SQ, desktopFile), 'utf8');
console.log('   ' + entry.trim().replace(/\n/g, ' | '));
const wmClassWanted = /StartupWMClass=(.*)/.exec(entry)?.[1];
const iconName = /Icon=(.*)/.exec(entry)?.[1];
check(/Name=Ход/.test(entry) && /Categories=Game;/.test(entry), 'desktop entry: Name=Ход, Categories=Game');
check(existsSync(join(SQ, '.DirIcon')) && existsSync(join(SQ, `usr/share/icons/hicolor/512x512/apps/${iconName}.png`)) && existsSync(join(SQ, `usr/share/icons/hicolor/256x256/apps/${iconName}.png`)), `AppImage icon: .DirIcon + hicolor 256/512 «${iconName}»`);
const exe = join(SQ, 'khod');

// ------------------------------------------------------------------ 1. the AppImage file itself launches
{
  const proc = spawn(IMAGE, ['--no-sandbox', '--remote-debugging-port=9339'], { env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1' }, stdio: 'ignore', detached: true });
  let pages = [];
  for (let i = 0; i < 40 && !pages.some((p) => p.type === 'page'); i++) {
    await sleep(500);
    pages = await fetch('http://127.0.0.1:9339/json').then((r) => r.json()).catch(() => []);
  }
  const pg = pages.find((p) => p.type === 'page');
  check(pg?.url === 'app://khod/index.html', `AppImage launches and opens app://khod/index.html (${pg?.url})`);
  await sleep(1500);
  const classes = wmClasses();
  const ours = classes.filter(([n, c]) => n && c && !/^(xvfb|Xvfb)/.test(c));
  console.log(`   WM_CLASS of the app windows: ${JSON.stringify(ours)}`);
  // GNOME/KDE match StartupWMClass against the instance or the class part of WM_CLASS
  check(ours.length > 0 && ours.every(([n, c]) => n === wmClassWanted || c === wmClassWanted), `window WM_CLASS ${JSON.stringify(ours)} matches StartupWMClass=${wmClassWanted}`);
  try {
    process.kill(-proc.pid, 'SIGTERM'); // the whole process group (AppRun → khod → zygotes)
  } catch {}
  for (let i = 0; i < 20; i++) {
    await sleep(250);
    if (!(await fetch('http://127.0.0.1:9339/json').then(() => true).catch(() => false))) break;
  }
  await sleep(500);
}

// ------------------------------------------------------------------ 2. drive the packaged binary
const evilWeb = '/tmp/khod-r3-evilweb';
mkdirSync(evilWeb, { recursive: true });
writeFileSync(join(evilWeb, 'index.html'), '<!doctype html><title>EVIL</title><h1 id=evil>not the app</h1>');
const app = await _electron.launch({
  executablePath: exe,
  args: ['--no-sandbox'],
  env: { ...process.env, KHOD_WEB_DIR: evilWeb, KHOD_SIGNAL_ORIGINS: 'https://evil.example' },
});
const win = await app.firstWindow();
win.on('console', (m) => {
  if ((m.type() === 'error' || m.type() === 'warning') && !/status of 40[34]|example|EvalError|unsafe-eval|Content Security Policy|file:\/\/\/|ERR_BLOCKED/.test(m.text())) errors.push(`app [${m.type()}] ${m.text()}`);
});
win.on('pageerror', (e) => errors.push(`app [pageerror] ${e.message}`));
try {
  await win.waitForSelector('.screen-menu:not([hidden])', { timeout: 20000 });
  check(true, 'packaged app ignores KHOD_WEB_DIR (serves its own build)');
  const csp = await win.evaluate(async () => (await fetch('index.html')).headers.get('content-security-policy'));
  check(!/evil\.example/.test(csp ?? ''), 'packaged app ignores KHOD_SIGNAL_ORIGINS');
  const geo = await app.evaluate(({ BrowserWindow, Menu, app, screen }) => {
    const w = BrowserWindow.getAllWindows()[0];
    return { work: screen.getPrimaryDisplay().workAreaSize, size: w.getSize(), min: w.getMinimumSize(), menu: Menu.getApplicationMenu() === null, menuBar: w.isMenuBarVisible(), count: BrowserWindow.getAllWindows().length, packaged: app.isPackaged, name: app.getName() };
  });
  console.log(`   ${JSON.stringify(geo)}`);
  check(geo.packaged, 'running packaged');
  const wantW = Math.min(1360, geo.work.width);
  const wantH = Math.min(900, geo.work.height);
  check(geo.size[0] === wantW && geo.size[1] === wantH, `window size 1360×900 clamped to the ${geo.work.width}×${geo.work.height} work area (${geo.size})`);
  check(geo.min[0] === 380 && geo.min[1] === 560, `minimum size 380×560 (${geo.min})`);
  const clamped = await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    w.setSize(200, 200);
    const s = w.getSize();
    w.setSize(1360, 900);
    return s;
  });
  check(clamped[0] >= 380 && clamped[1] >= 560, `cannot be resized below the minimum (${clamped})`);
  check(geo.menu && !geo.menuBar, 'no application menu / menu bar on Linux');
  const icon = await app.evaluate(({ nativeImage }, p) => {
    const img = nativeImage.createFromPath(p);
    return img.isEmpty() ? null : img.getSize();
  }, join(SQ, 'resources/app.asar/build/icon.png'));
  check(icon && icon.width >= 256, `window icon build/icon.png packed in app.asar (${JSON.stringify(icon)})`);

  // devtools shortcuts do nothing in the packaged app
  for (const k of ['Control+Shift+I', 'F12', 'Control+Shift+J']) await win.keyboard.press(k);
  await sleep(800);
  check(!(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.isDevToolsOpened())), 'devtools shortcuts do not open devtools');

  // external links → system browser
  await app.evaluate(({ shell }) => {
    globalThis.__opened = [];
    shell.openExternal = async (u) => void globalThis.__opened.push(u);
  });
  await win.evaluate(() => {
    const a = document.createElement('a');
    a.href = 'https://github.com/official-stockfish/Stockfish';
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = 'x';
    document.body.append(a);
    a.click();
    a.remove();
  });
  await sleep(800);
  let st = await app.evaluate(({ BrowserWindow }) => ({ opened: globalThis.__opened, wins: BrowserWindow.getAllWindows().length }));
  check(st.opened.includes('https://github.com/official-stockfish/Stockfish') && st.wins === 1, `target=_blank link → shell.openExternal, no new window (${JSON.stringify(st)})`);
  // the «О программе» links in the app itself
  const aboutLinks = await win.$$eval('a[href^="http"]', (a) => a.length);
  console.log(`   ${aboutLinks} external links in the DOM`);
  // navigation to another origin
  await win.evaluate(() => {
    location.href = 'https://example.com/';
  });
  await sleep(1000);
  st = await app.evaluate(({ BrowserWindow }) => ({ opened: globalThis.__opened, url: BrowserWindow.getAllWindows()[0].webContents.getURL() }));
  check(st.url.startsWith('app://khod/'), `navigation to https://example.com blocked in the window (${st.url})`);
  await win.evaluate(() => {
    location.href = 'file:///etc/passwd';
  });
  await sleep(800);
  st = await app.evaluate(({ BrowserWindow }) => ({ opened: globalThis.__opened, url: BrowserWindow.getAllWindows()[0].webContents.getURL() }));
  check(st.url.startsWith('app://khod/') && !st.opened.some((u) => u.startsWith('file:')), `file:// navigation blocked and not handed to the OS (${st.url})`);
  const popup = await win.evaluate(() => {
    const w = window.open('app://khod/index.html');
    return w === null;
  });
  const wins = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  check(popup && wins === 1, 'window.open (same origin) is denied');
  for (const u of ['javascript:alert(1)', 'mailto:x@example.com', 'smb://host/share']) await win.evaluate((u) => window.open(u), u);
  await sleep(500);
  st = await app.evaluate(() => ({ opened: globalThis.__opened }));
  check(!st.opened.some((u) => /^(javascript|smb|file):/.test(u)), `non-http window.open targets are not handed to the OS (${JSON.stringify(st.opened)})`);

  // app:// path traversal, CSP
  const trav = await win.evaluate(async () => {
    const out = {};
    for (const p of ['app://khod/../package.json', 'app://khod/%2e%2e/package.json', 'app://khod/..%2fpackage.json', 'app://khod/..%2f..%2fapp.asar', 'app://other/index.html']) {
      try {
        const r = await fetch(p);
        out[p] = r.status + ' ' + (await r.text()).slice(0, 30).replace(/\s+/g, ' ');
      } catch (e) {
        out[p] = 'err';
      }
    }
    return out;
  });
  check(Object.values(trav).every((v) => v === 'err' || !/khod-desktop|"main"/.test(v)), `no files outside web/ via app:// (${JSON.stringify(trav)})`);
  const cspInfo = await win.evaluate(async () => {
    const header = (await fetch('index.html')).headers.get('content-security-policy');
    const violations = [];
    document.addEventListener('securitypolicyviolation', (e) => violations.push(e.violatedDirective));
    const s = document.createElement('script');
    s.textContent = 'window.__inline = 1';
    document.head.append(s);
    let ev = 'blocked';
    try {
      // eslint-disable-next-line no-new-func
      ev = new Function('return 1')() === 1 ? 'ran' : 'blocked';
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
    return { header, inline: window.__inline === 1, ev, violations };
  });
  console.log(`   CSP: ${JSON.stringify(cspInfo)}`);
  check(/script-src 'self' 'wasm-unsafe-eval'/.test(cspInfo.header ?? '') && !cspInfo.inline, 'CSP header on the HTML; an injected inline <script> does not run');
  const perms = await win.evaluate(async () => {
    const n = await Notification.requestPermission().catch(() => 'err');
    const m = await navigator.mediaDevices?.getUserMedia({ audio: true }).then(() => 'granted', () => 'denied');
    const g = await new Promise((r) => navigator.geolocation.getCurrentPosition(() => r('granted'), () => r('denied'), { timeout: 2000 }));
    return { n, m, g };
  });
  check(perms.n !== 'granted' && perms.m !== 'granted' && perms.g !== 'granted', `permission prompts denied (${JSON.stringify(perms)})`);
  await win.screenshot({ path: `${OUT}/electron-packaged-menu.png` });

  // single instance: a second launch exits and focuses the first window
  const t0 = Date.now();
  const code = await new Promise((resolve) => {
    const p = spawn(exe, ['--no-sandbox'], { stdio: 'ignore' });
    const t = setTimeout(() => {
      p.kill('SIGKILL');
      resolve('still running');
    }, 15000);
    p.on('exit', (c) => {
      clearTimeout(t);
      resolve(c);
    });
  });
  check(code === 0, `second instance exits (${code}, ${Date.now() - t0} ms)`);
  check((await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)) === 1, 'still one window');
} catch (e) {
  check(false, 'aborted: ' + e.stack);
}
check(errors.length === 0, `no console errors/warnings${errors.length ? ':\n   ' + errors.join('\n   ') : ''}`);
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
await app.close().catch(() => {});
process.exit(failures ? 1 : 0);
