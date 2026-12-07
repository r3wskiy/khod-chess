// Rasterise design/appicon.svg into the PNG icons committed in web/icons/ (PWA) and desktop/build/ (Electron).
// Run after changing the SVG:  node scripts/make-icons.mjs   (needs Playwright's Chromium)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pwPath = process.env.PLAYWRIGHT || '/opt/node22/lib/node_modules/playwright/index.mjs';
const { chromium } = await import(pwPath);
const exe = process.env.CHROMIUM || '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome';

const svg = readFileSync(join(root, 'design/appicon.svg'), 'utf8');
// maskable: full-bleed tile, artwork inside the 80% safe zone
const inner = svg.replace(/^[\s\S]*?<rect[^>]*\/>/, '').replace(/<\/svg>\s*$/, '');
const maskable = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256"><rect width="256" height="256" fill="#11744f"/><g transform="translate(128 128) scale(0.8) translate(-128 -128)">${inner}</g></svg>`;

const jobs = [
  [svg, 192, 'web/icons/icon-192.png'],
  [svg, 512, 'web/icons/icon-512.png'],
  [maskable, 512, 'web/icons/maskable-512.png'],
  [maskable, 180, 'web/icons/apple-touch-icon.png'],
  [svg, 1024, 'desktop/build/icon.png'],
  [svg, 256, 'desktop/build/icons/256x256.png'],
  [svg, 512, 'desktop/build/icons/512x512.png'],
];

const browser = await chromium.launch({ executablePath: exe });
const page = await browser.newPage();
for (const [src, size, out] of jobs) {
  await page.setViewportSize({ width: size, height: size });
  const url = 'data:image/svg+xml;base64,' + Buffer.from(src).toString('base64');
  await page.setContent(`<html><body style="margin:0;background:transparent"><img src="${url}" width="${size}" height="${size}" style="display:block"></body></html>`);
  await page.waitForFunction(() => document.images[0].complete);
  const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  mkdirSync(dirname(join(root, out)), { recursive: true });
  writeFileSync(join(root, out), png);
  console.log(out, png.length, 'bytes');
}
await browser.close();
