// Preload of the invitation toast window (round 7): cards in, button presses / pointer hover / height out.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld(
  'khodToast',
  Object.freeze({
    onCards: (fn) => {
      if (typeof fn === 'function') ipcRenderer.on('khod:cards', (_e, cards, opts) => fn(cards, opts));
    },
    act: (id, action) => ipcRenderer.send('khod:toast-act', id, action),
    hover: (inside) => ipcRenderer.send('khod:toast-hover', !!inside),
    height: (px) => ipcRenderer.send('khod:toast-height', px),
  }),
);
