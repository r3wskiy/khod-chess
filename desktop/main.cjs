/**
 * «Ход» desktop app: an Electron shell around the standalone web build (dist-web, copied to ./web).
 * - The app is served from the privileged custom scheme app://khod/ (secure context, correct MIME types
 *   incl. application/wasm for Stockfish, localStorage persisted per user).
 * - contextIsolation on, nodeIntegration off, sandboxed renderer, strict CSP.
 * - No remote content: every network request except the PeerJS signalling server and the public MQTT brokers
 *   (encrypted relay fallback for online play, src/core/room-relay.ts) is blocked. WebRTC data channels to other
 *   players are peer-to-peer and not HTTP requests (STUN is not HTTP either).
 * - External links (licences, sources) open in the system browser.
 * - Round 7 (friends): the window opens on the theme's background colour once painted (no white flash); invitations
 *   arrive in a frameless, transparent, always-on-top toast window in the screen corner (never steals focus);
 *   a tray icon keeps «Ход» running when the window is closed («Получать приглашения в фоне», default on), so the
 *   page — which owns the mailbox — stays alive (hidden, not throttled).
 */
const { app, BrowserWindow, Menu, Notification, Tray, ipcMain, nativeImage, nativeTheme, protocol, screen, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const SCHEME = 'app';
const HOST = 'khod';
const ORIGIN = `${SCHEME}://${HOST}`;
// dev/test only: serve another build and allow its signalling server (ignored in packaged apps)
const DEV = !app.isPackaged;
const WEB_DIR = DEV && process.env.KHOD_WEB_DIR ? path.resolve(process.env.KHOD_WEB_DIR) : path.join(__dirname, 'web');
const SIGNAL_ORIGINS = ['https://0.peerjs.com', 'wss://0.peerjs.com'];
if (DEV && process.env.KHOD_SIGNAL_ORIGINS) SIGNAL_ORIGINS.push(...process.env.KHOD_SIGNAL_ORIGINS.split(/[\s,]+/).filter(Boolean));
// relay brokers — keep in step with DEFAULT_BROKERS in src/core/room-relay.ts (secure WebSockets only)
const RELAY_ORIGINS = ['wss://broker.emqx.io:8084', 'wss://broker.hivemq.com:8884', 'wss://test.mosquitto.org:8081'];
if (DEV && process.env.KHOD_RELAY_ORIGINS) RELAY_ORIGINS.push(...process.env.KHOD_RELAY_ORIGINS.split(/[\s,]+/).filter(Boolean));
const NET_ORIGINS = [...SIGNAL_ORIGINS, ...RELAY_ORIGINS];
// dev/test only: a separate profile (local storage = friend identity, prefs.json)
if (DEV && process.env.KHOD_USER_DATA) app.setPath('userData', path.resolve(process.env.KHOD_USER_DATA));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "media-src 'self' data: blob:",
  `connect-src 'self' ${NET_ORIGINS.join(' ')}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true } },
]);

if (!app.requestSingleInstanceLock()) app.quit();

function serve(request) {
  const url = new URL(request.url);
  if (url.host !== HOST) return new Response('not found', { status: 404 });
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(WEB_DIR, rel));
  if (!file.startsWith(WEB_DIR + path.sep)) return new Response('forbidden', { status: 403 });
  let data;
  try {
    data = fs.readFileSync(file);
  } catch {
    return new Response('not found', { status: 404 });
  }
  const headers = { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' };
  if (headers['Content-Type'].startsWith('text/html')) headers['Content-Security-Policy'] = CSP;
  return new Response(data, { status: 200, headers });
}

function allowedRequest(url) {
  if (url.startsWith(ORIGIN + '/') || url.startsWith('devtools:') || url.startsWith('data:') || url.startsWith('blob:')) return true;
  return NET_ORIGINS.some((o) => url.startsWith(o + '/') || url === o);
}

// ------------------------------------------------------------------ preferences (userData/prefs.json)
const PREFS_DEFAULT = { background: true, inviteSound: true, dndUntil: 0, theme: 'auto', trayHintShown: false };
let prefs = { ...PREFS_DEFAULT };
const prefsFile = () => path.join(app.getPath('userData'), 'prefs.json');
function loadPrefs() {
  try {
    const p = JSON.parse(fs.readFileSync(prefsFile(), 'utf8'));
    prefs = {
      background: p.background !== false,
      inviteSound: p.inviteSound !== false,
      dndUntil: Number(p.dndUntil) || 0,
      theme: ['light', 'dark'].includes(p.theme) ? p.theme : 'auto',
      trayHintShown: p.trayHintShown === true,
    };
  } catch {
    prefs = { ...PREFS_DEFAULT };
  }
}
function savePrefs() {
  try {
    fs.mkdirSync(path.dirname(prefsFile()), { recursive: true });
    fs.writeFileSync(prefsFile(), JSON.stringify(prefs));
  } catch {
    /* not fatal */
  }
}
const publicPrefs = () => ({ background: prefs.background, inviteSound: prefs.inviteSound, dndUntil: prefs.dndUntil });
function broadcastPrefs() {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('khod:prefs', publicPrefs());
  updateTray();
}

/** = --bg of design/tokens.css (design/splash.ts SPLASH_BG): the window is painted before the page */
const BG = { light: '#f3f4f1', dark: '#141617' };
const dark = () => (prefs.theme === 'auto' ? nativeTheme.shouldUseDarkColors : prefs.theme === 'dark');
const backgroundColor = () => (dark() ? BG.dark : BG.light);

let mainWin = null;
let quitting = false;

function createWindow() {
  const win = new BrowserWindow({
    title: 'Ход',
    width: 1360,
    height: 900,
    minWidth: 380,
    minHeight: 560,
    backgroundColor: backgroundColor(),
    icon: path.join(__dirname, 'build', 'icon.png'),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      // the mailbox of friends runs in this page: keep its timers alive while the window is hidden in the tray
      backgroundThrottling: false,
      // the invitation sound may ring before any click in the window
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  mainWin = win;
  // closing the window keeps «Ход» in the tray while background invitations are on
  win.on('close', (e) => {
    if (quitting || !prefs.background || !tray) return;
    e.preventDefault();
    win.hide();
    if (!prefs.trayHintShown && Notification.isSupported()) {
      prefs.trayHintShown = true;
      savePrefs();
      new Notification({ title: 'Ход', body: '«Ход» работает в трее, чтобы получать приглашения' }).show();
    }
  });
  win.on('closed', () => {
    if (mainWin === win) mainWin = null;
    // really closed (no background mode): the hidden toast window must not keep the app alive
    if (process.platform !== 'darwin') {
      if (toastWin && !toastWin.isDestroyed()) toastWin.destroy();
      app.quit();
    }
  });
  // keep «Ход» as the window title (the page title is longer)
  win.on('page-title-updated', (e) => e.preventDefault());
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(ORIGIN + '/')) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    }
  });
  win.webContents.session.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'clipboard-sanitized-write'));
  void win.loadURL(`${ORIGIN}/index.html`);
  return win;
}

function appMenu() {
  if (process.platform !== 'darwin') return null;
  return Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]);
}

function showMain() {
  if (!mainWin || mainWin.isDestroyed()) {
    createWindow();
    return;
  }
  if (!mainWin.isVisible()) mainWin.show();
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.focus();
}

app.on('second-instance', () => showMain());

// ------------------------------------------------------------------ invitation toast window
const TOAST_W = 392;
/** `setIgnoreMouseEvents(…, { forward: true })` forwards mousemove only on macOS and Windows */
const CLICK_THROUGH = process.platform === 'darwin' || process.platform === 'win32';
const CARD_H = 156;
let toastWin = null;
let toastCards = [];
let toastHeight = CARD_H;
let toastCount = 0;

function validCards(x) {
  if (!Array.isArray(x)) return [];
  const str = (v, n) => typeof v === 'string' && v.length <= n;
  return x
    .slice(0, 3)
    .filter((c) => c && typeof c === 'object' && str(c.id, 40) && (c.type === 'invite' || c.type === 'request') && str(c.fp, 40) && str(c.name, 64) && ['open', 'accepting', 'expired', 'busy'].includes(c.state))
    .map((c) => ({
      id: c.id,
      type: c.type,
      fp: c.fp,
      name: c.name.slice(0, 24),
      state: c.state,
      note: c.state === 'busy' && str(c.note, 160) ? c.note : undefined,
      expiresAt: Number(c.expiresAt) || 0,
      ttl: Number(c.ttl) || 120000,
      game: c.game && typeof c.game === 'object' ? { kind: c.game.kind === 'fischer' ? 'fischer' : 'game', time: str(c.game.time, 8) ? c.game.time : 'none', color: ['w', 'b', 'random'].includes(c.game.color) ? c.game.color : 'random' } : undefined,
    }));
}

function placeToast() {
  if (!toastWin || toastWin.isDestroyed()) return;
  const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const h = Math.max(60, Math.min(toastHeight, CARD_H * 3 + 40));
  const x = Math.round(wa.x + wa.width - TOAST_W - 8);
  // macOS: top right under the menu bar (like system notifications); Windows / Linux: bottom right over the taskbar
  const y = Math.round(process.platform === 'darwin' ? wa.y + 8 : wa.y + wa.height - h - 8);
  toastWin.setBounds({ x, y, width: TOAST_W, height: h });
}

function ensureToastWindow() {
  if (toastWin && !toastWin.isDestroyed()) return toastWin;
  toastWin = new BrowserWindow({
    width: TOAST_W,
    height: CARD_H,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    title: 'Ход — приглашение',
    webPreferences: {
      preload: path.join(__dirname, 'toast-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  toastWin.setAlwaysOnTop(true, 'pop-up-menu');
  toastWin.setVisibleOnAllWorkspaces(true);
  // macOS / Windows: transparent parts pass clicks through; the page turns this off while the pointer is over a card
  // (mousemove forwarding). Linux has no forwarding — a click-through window would never get the pointer back
  // (BUG-060): there the window takes the mouse and is sized to the cards exactly (`khod:toast-height`).
  if (CLICK_THROUGH) toastWin.setIgnoreMouseEvents(true, { forward: true });
  toastWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  toastWin.webContents.on('will-navigate', (e) => e.preventDefault());
  toastWin.on('closed', () => {
    toastWin = null;
  });
  toastWin.webContents.once('did-finish-load', () => sendToast());
  void toastWin.loadURL(`${ORIGIN}/toast.html`);
  return toastWin;
}

function sendToast() {
  if (!toastWin || toastWin.isDestroyed() || toastWin.webContents.isLoading()) return;
  toastWin.webContents.send('khod:cards', toastCards, { bottom: process.platform !== 'darwin', theme: prefs.theme === 'auto' ? null : prefs.theme });
}

function showToasts(cards) {
  toastCards = cards;
  if (!cards.length) {
    toastCount = 0;
    if (toastWin && !toastWin.isDestroyed()) {
      sendToast();
      // let the card leave first
      setTimeout(() => {
        if (!toastCards.length && toastWin && !toastWin.isDestroyed()) toastWin.hide();
      }, 260);
    }
    return;
  }
  const w = ensureToastWindow();
  // a new card: grow at once (the page reports the exact height of the cards right after)
  if (cards.length > toastCount) toastHeight = Math.max(toastHeight, CARD_H * cards.length);
  toastCount = cards.length;
  placeToast();
  sendToast();
  if (!w.isVisible()) w.showInactive();
}

// ------------------------------------------------------------------ tray
let tray = null;
let trayInfo = { online: 0, invites: 0 };
const TRAY_DIR = path.join(__dirname, 'build', 'tray');
function trayImage() {
  const badge = trayInfo.invites > 0 ? '-badge' : '';
  const file = process.platform === 'darwin' ? `trayTemplate${badge}.png` : `tray-${nativeTheme.shouldUseDarkColors ? 'dark' : 'light'}${badge}.png`;
  const img = nativeImage.createFromPath(path.join(TRAY_DIR, file));
  if (process.platform === 'darwin') img.setTemplateImage(true);
  return img;
}
function plural(n, one, few, many) {
  const a = n % 100;
  const b = n % 10;
  return a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many;
}
function updateTray() {
  if (!tray) return;
  const n = trayInfo.invites;
  tray.setImage(trayImage());
  tray.setToolTip(n ? `Ход — ${n} ${plural(n, 'приглашение', 'приглашения', 'приглашений')}` : 'Ход');
  const items = [
    { label: 'Открыть «Ход»', click: () => showMain() },
    { label: 'Друзья', sublabel: trayInfo.online ? `${trayInfo.online} в сети` : undefined, click: () => openFriends() },
  ];
  if (n) items.push({ label: `Приглашения · ${n}`, click: () => openFriends() });
  items.push(
    { type: 'separator' },
    {
      label: 'Получать приглашения в фоне',
      type: 'checkbox',
      checked: prefs.background,
      click: (item) => {
        prefs.background = item.checked;
        savePrefs();
        broadcastPrefs();
      },
    },
    {
      label: 'Не беспокоить 1 час',
      type: 'checkbox',
      checked: prefs.dndUntil > Date.now(),
      click: (item) => {
        prefs.dndUntil = item.checked ? Date.now() + 3600_000 : 0;
        savePrefs();
        broadcastPrefs();
      },
    },
    { type: 'separator' },
    {
      label: 'Выйти',
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  );
  tray.setContextMenu(Menu.buildFromTemplate(items));
}
function openFriends() {
  showMain();
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('khod:navigate', 'friends');
}
function createTray() {
  try {
    tray = new Tray(trayImage());
    tray.on('click', () => showMain());
    updateTray();
  } catch (e) {
    console.info('tray not available', e && e.message);
    tray = null;
  }
}

// ------------------------------------------------------------------ IPC (only from our own pages)
const fromMain = (e) => mainWin && !mainWin.isDestroyed() && e.sender === mainWin.webContents;
const fromToast = (e) => toastWin && !toastWin.isDestroyed() && e.sender === toastWin.webContents;
ipcMain.on('khod:toasts', (e, cards) => {
  if (fromMain(e)) showToasts(validCards(cards));
});
ipcMain.on('khod:focused', (e) => {
  e.returnValue = !!(fromMain(e) && mainWin.isVisible() && !mainWin.isMinimized() && mainWin.isFocused());
});
ipcMain.on('khod:tray', (e, info) => {
  if (!fromMain(e) || !info || typeof info !== 'object') return;
  trayInfo = { online: Math.max(0, Math.min(999, Number(info.online) || 0)), invites: Math.max(0, Math.min(99, Number(info.invites) || 0)) };
  updateTray();
});
ipcMain.handle('khod:prefs', (e) => (fromMain(e) ? publicPrefs() : null));
ipcMain.on('khod:set-pref', (e, key, value) => {
  if (!fromMain(e) || !['background', 'inviteSound'].includes(key) || typeof value !== 'boolean') return;
  prefs[key] = value;
  savePrefs();
  broadcastPrefs();
});
ipcMain.on('khod:theme', (e, theme) => {
  if (!fromMain(e)) return;
  prefs.theme = ['light', 'dark'].includes(theme) ? theme : 'auto';
  savePrefs();
  if (mainWin && !mainWin.isDestroyed()) mainWin.setBackgroundColor(backgroundColor());
  sendToast();
});
ipcMain.on('khod:toast-act', (e, id, action) => {
  if (!fromToast(e) || typeof id !== 'string' || !toastCards.some((c) => c.id === id) || !['accept', 'later'].includes(action)) return;
  // «Принять»: the app window comes to the front and joins the room; «Позже» leaves the window alone
  // (a «busy» card — my own online game is live — only answers «я в партии»: the window stays where it is)
  if (action === 'accept' && toastCards.find((c) => c.id === id)?.state !== 'busy') showMain();
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('khod:toast-action', { id, action });
});
ipcMain.on('khod:toast-hover', (e, inside) => {
  if (fromToast(e) && CLICK_THROUGH) toastWin.setIgnoreMouseEvents(!inside, { forward: true });
});
ipcMain.on('khod:toast-height', (e, px) => {
  if (!fromToast(e)) return;
  const h = Math.round(Number(px) || 0);
  if (h > 0 && Math.abs(h - toastHeight) > 2) {
    toastHeight = h;
    placeToast();
  }
});

app.whenReady().then(() => {
  loadPrefs();
  protocol.handle(SCHEME, serve);
  session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !allowedRequest(details.url) }));
  Menu.setApplicationMenu(appMenu());
  createWindow();
  createTray();
  nativeTheme.on('updated', () => updateTray());
  app.on('activate', () => showMain());
});

app.on('before-quit', () => {
  quitting = true;
});

app.on('window-all-closed', () => {
  // the toast window alone does not keep the app running
  if (process.platform !== 'darwin') app.quit();
});

