// «Ход» — launch micro-animation (round 7). Spec: DESIGN.md → «Раунд 7 → Анимация запуска».
//
// The mark: a malachite rhombus (the logo's diamond) + the white knight from appicon.svg.
// Story: the square turns into the rhombus → the knight makes its «Г» move into it → the tile settles
// with a soft ring → the overlay fades and the app shell rises 6px. ≤ 900 ms in total, once per load.
//
// Usage
//   1. index.html (first paint, before any JS): inject `splashHTML()` right after <body> — e.g. a tiny Vite
//      plugin `transformIndexHtml: html => html.replace('<body>', '<body>' + splashHTML())`.
//      It is self-contained: no tokens.css, no webfont, its own reduced-motion rule.
//   2. main.ts, after the first screen is mounted: `splashReady()`. It waits until the landing beat
//      (SPLASH.exitAt ms after navigation start) and then fades the overlay out with WAAPI (so tokens.css's
//      reduced-motion `animation-duration: 0 !important` cannot cut the fade into a jump).
//   3. Optional: add class `app-enter` (social.css) to the app root — it rises 6px while the overlay leaves.
// A click / tap / key / wheel during the splash skips it (120 ms fade). The overlay never blocks longer than
// SPLASH.hardStop even if the app is not ready (then it simply leaves; the app shows its own loading state).

export const SPLASH = {
  /** keyframe beats, ms after navigation start (≈ first paint) */
  tileIn: [0, 260],        // square 0° scale .72 → rhombus 45° scale 1, opacity in over the first 120
  knightIn: [160, 520],    // «Г»: up 18px (160–360), then right 9px (360–520)
  settle: [460, 640],      // tile 1 → 1.045 → 1, ring 1 → 1.55 fading .5 → 0
  exitAt: 620,             // earliest start of the exit
  exitMs: 280,             // overlay opacity 1 → 0, mark scale 1 → .96; app shell rises at the same time
  skipMs: 120,             // exit length after a click / key
  reducedIn: 120,          // reduced motion: mark fades in, no movement
  reducedExitMs: 150,      //                 overlay fades out
  reducedExitAt: 200,
  hardStop: 2500,          // never keep the overlay longer than this
} as const;

/** Electron: BrowserWindow backgroundColor (= --bg), so the window never flashes white before the first paint. */
export const SPLASH_BG = { light: '#f3f4f1', dark: '#141617' } as const;
export const electronBackgroundColor = (dark: boolean) => (dark ? SPLASH_BG.dark : SPLASH_BG.light);

/**
 * Optional inline <head> script (use it only where inline scripts are allowed — the website and Electron;
 * the Claude artifact may refuse it, then the splash just follows the OS theme and cross-fades into the app).
 * Applies the saved theme before the first paint so a forced light/dark theme does not flash the other one.
 */
export const THEME_BOOT_SCRIPT =
  `try{var s=JSON.parse(localStorage.getItem('khod:settings.v1')||'{}');` +
  `if(s.theme==='light'||s.theme==='dark')document.documentElement.dataset.theme=s.theme}catch(e){}`;

const KNIGHT =
  'M13.5 35C13.5 29.5 16 27 19.5 23.5L14.5 25.5Q11.2 26.8 10 24.8L8.8 22.8Q8 21.2 9.4 19.6L17 11.5 17.2 7.6 20.5 10 23 6 24.6 9.8C31 11.6 34 18 33.2 26.5L32.5 35z';

/** The mark (viewBox 96). Each animated part is its own element so CSS can move it independently. */
export function splashMarkSvg(): string {
  return (
    `<svg class="ks-mark" viewBox="0 0 96 96" width="96" height="96" aria-hidden="true">` +
    `<g class="ks-ring"><rect x="26" y="26" width="44" height="44" rx="9" transform="rotate(45 48 48)"/></g>` +
    `<g class="ks-tile"><rect x="26" y="26" width="44" height="44" rx="9" transform="rotate(45 48 48)"/></g>` +
    `<g class="ks-knight"><g transform="translate(30.5 29) scale(.8)">` +
    `<path d="${KNIGHT}"/><rect x="10" y="35" width="25" height="4.5" rx="1.6"/>` +
    `<circle class="ks-eye" cx="18.4" cy="14.6" r="1.25"/>` +
    `</g></g></svg>`
  );
}

export function splashCSS(): string {
  const S = SPLASH;
  const pct = (t: number, [a, b]: readonly [number, number]) => `${(((t - a) / (b - a)) * 100).toFixed(1)}%`;
  return `
#khod-splash{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;
  color-scheme:light dark;background:light-dark(${SPLASH_BG.light},${SPLASH_BG.dark});cursor:default;
  -webkit-user-select:none;user-select:none}
:root[data-theme=light] #khod-splash{color-scheme:light}
:root[data-theme=dark] #khod-splash{color-scheme:dark}
#khod-splash .ks-mark{width:96px;height:96px;overflow:visible}
#khod-splash .ks-tile{fill:light-dark(#11744f,#1f9467);transform-origin:48px 48px;
  animation:ks-tile ${S.tileIn[1]}ms cubic-bezier(.2,.7,.3,1) both,
            ks-settle ${S.settle[1] - S.settle[0]}ms cubic-bezier(.3,1.45,.5,1) ${S.settle[0]}ms}
#khod-splash .ks-ring{fill:none;stroke:light-dark(#11744f,#3fbf8a);stroke-width:1.5;transform-origin:48px 48px;opacity:0;
  animation:ks-ring ${S.settle[1] - S.settle[0]}ms cubic-bezier(.25,.8,.35,1) ${S.settle[0]}ms forwards}
#khod-splash .ks-knight{fill:#f7f7f4;stroke:#0e2a1f;stroke-width:1.5;stroke-linejoin:round;
  animation:ks-knight ${S.knightIn[1] - S.knightIn[0]}ms linear ${S.knightIn[0]}ms both}
#khod-splash .ks-eye{fill:#0e2a1f;stroke:none}
@keyframes ks-tile{0%{opacity:0;transform:rotate(-45deg) scale(.72)}
  ${pct(120, S.tileIn)}{opacity:1}100%{opacity:1;transform:none}}
@keyframes ks-knight{
  0%{opacity:0;transform:translate(-9px,18px);animation-timing-function:cubic-bezier(.25,.8,.35,1)}
  ${pct(240, S.knightIn)}{opacity:1}
  ${pct(360, S.knightIn)}{opacity:1;transform:translate(-9px,0);animation-timing-function:cubic-bezier(.2,.7,.3,1)}
  100%{opacity:1;transform:none}}
@keyframes ks-settle{0%{transform:none}35%{transform:scale(1.045)}100%{transform:none}}
@keyframes ks-ring{0%{opacity:.5;transform:none}100%{opacity:0;transform:scale(1.55)}}
@media (prefers-reduced-motion:reduce){
  #khod-splash .ks-tile,#khod-splash .ks-knight{animation:ks-fade ${S.reducedIn}ms linear both}
  #khod-splash .ks-ring{display:none}
}
@keyframes ks-fade{from{opacity:0}to{opacity:1}}
`.trim();
}

/** Overlay markup: `role="presentation"` — the splash is decoration; the app announces nothing for it. */
export function splashMarkup(): string {
  return `<div id="khod-splash" role="presentation" aria-hidden="true">${splashMarkSvg()}</div>`;
}

/** Everything for index.html: <style> + overlay. */
export function splashHTML(): string {
  return `<style id="khod-splash-css">${splashCSS()}</style>${splashMarkup()}`;
}

// ---------------------------------------------------------------- runtime (≈30 lines)
let leaving = false;
function leave(fast = false) {
  const el = document.getElementById('khod-splash');
  if (!el || leaving) return;
  leaving = true;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const ms = fast ? SPLASH.skipMs : reduced ? SPLASH.reducedExitMs : SPLASH.exitMs;
  el.style.pointerEvents = 'none';
  document.querySelector('.app-enter')?.classList.add('app-enter--go');
  const fade = el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: ms, easing: 'cubic-bezier(.5,0,.75,.4)', fill: 'forwards' });
  if (!reduced) el.querySelector('.ks-mark')?.animate([{ transform: 'none' }, { transform: 'scale(.96)' }], { duration: ms, easing: 'ease-in', fill: 'forwards' });
  fade.finished.then(() => { el.remove(); document.getElementById('khod-splash-css')?.remove(); }, () => el.remove());
}

/** Call once the first screen is in the DOM. Safe to call when the splash is absent. */
export function splashReady() {
  const el = document.getElementById('khod-splash');
  if (!el) { document.querySelector('.app-enter')?.classList.add('app-enter--go'); return; }
  const skip = () => leave(true);
  for (const ev of ['pointerdown', 'keydown', 'wheel'] as const) addEventListener(ev, skip, { once: true, capture: true, passive: true });
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const wait = Math.max(0, (reduced ? SPLASH.reducedExitAt : SPLASH.exitAt) - performance.now());
  setTimeout(() => leave(), wait);
}

/** Safety net: call right after injecting / at module start; removes the overlay even if the app crashes. */
export function splashSafety() {
  setTimeout(() => leave(), Math.max(0, SPLASH.hardStop - performance.now()));
}
