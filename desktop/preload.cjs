// Runs in an isolated world (contextIsolation on, no Node in the page). Exposes a marker so the web app knows it is
// inside the desktop shell (hides the PWA install button, skips the service worker) and, since round 7, a small
// API for friends' invitations: the toast window, the tray, desktop preferences. Only plain data crosses the bridge;
// listeners get the payload, never the IPC event.
const { contextBridge, ipcRenderer } = require('electron');

const listen = (channel) => (fn) => {
  if (typeof fn !== 'function') return;
  ipcRenderer.on(channel, (_e, data) => fn(data));
};

contextBridge.exposeInMainWorld(
  'khodDesktop',
  Object.freeze({
    platform: process.platform,
    version: process.versions.electron,
    /** the app window is visible and in front (else invitations go to the toast window) */
    windowFocused: () => ipcRenderer.sendSync('khod:focused') === true,
    /** cards for the toast window (empty = hide it) */
    showToasts: (cards) => ipcRenderer.send('khod:toasts', cards),
    /** a button in the toast window: { id, action: 'accept' | 'later' } */
    onToastAction: listen('khod:toast-action'),
    /** tray menu → a screen ('friends') */
    onNavigate: listen('khod:navigate'),
    setTray: (info) => ipcRenderer.send('khod:tray', info),
    prefs: () => ipcRenderer.invoke('khod:prefs'),
    setPref: (key, value) => ipcRenderer.send('khod:set-pref', key, value),
    onPrefs: listen('khod:prefs'),
    /** the page's theme setting ('auto' | 'light' | 'dark'): the next window opens on that background colour */
    setTheme: (theme) => ipcRenderer.send('khod:theme', theme),
  }),
);
