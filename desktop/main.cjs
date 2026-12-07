/**
 * «Ход» desktop app: an Electron shell around the standalone web build (dist-web, copied to ./web).
 * - The app is served from the privileged custom scheme app://khod/ (secure context, correct MIME types
 *   incl. application/wasm for Stockfish, localStorage persisted per user).
 * - contextIsolation on, nodeIntegration off, sandboxed renderer, strict CSP.
 * - No remote content: every network request except the PeerJS signalling server and the public MQTT brokers
 *   (encrypted relay fallback for online play, src/core/room-relay.ts) is blocked. WebRTC data channels to other
 *   players are peer-to-peer and not HTTP requests (STUN is not HTTP either).
 * - External links (licences, sources) open in the system browser.
 */
const { app, BrowserWindow, Menu, protocol, session, shell } = require('electron');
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

function createWindow() {
  const win = new BrowserWindow({
    title: 'Ход',
    width: 1360,
    height: 900,
    minWidth: 380,
    minHeight: 560,
    backgroundColor: '#f3f4f1',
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
    },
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

app.on('second-instance', () => {
  const [win] = BrowserWindow.getAllWindows();
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.whenReady().then(() => {
  protocol.handle(SCHEME, serve);
  session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !allowedRequest(details.url) }));
  Menu.setApplicationMenu(appMenu());
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

