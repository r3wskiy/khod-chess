// Copies ../dist-web (npm run build:web in the repo root) into ./web for packaging.
const fs = require('node:fs');
const path = require('node:path');
const src = path.resolve(__dirname, '../../dist-web');
const dst = path.resolve(__dirname, '../web');
if (!fs.existsSync(path.join(src, 'index.html'))) {
  console.error('dist-web/ not found — run `npm run build:web` in the repository root first');
  process.exit(1);
}
fs.rmSync(dst, { recursive: true, force: true });
fs.cpSync(src, dst, { recursive: true });
// the desktop app has its own window: no service worker / install prompt needed (sw.js stays harmless)
console.log('copied', src, '→', dst);
