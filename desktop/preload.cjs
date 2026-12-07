// Runs in an isolated world (contextIsolation on, no Node in the page). Exposes only a marker so the web
// app knows it is inside the desktop shell (hides the PWA install button, skips the service worker).
const { contextBridge } = require('electron');
contextBridge.exposeInMainWorld('khodDesktop', Object.freeze({ platform: process.platform, version: process.versions.electron }));
