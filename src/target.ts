/**
 * Build target. `npm run build` → the Claude artifact (platform capabilities via window.claude);
 * `npm run build:web` (vite --mode web) → the standalone site / desktop app (PWA, P2P online play).
 * Constant per build, so the bundler drops the other target's code.
 */
export const STANDALONE: boolean = __KHOD_STANDALONE__;

/** Inside the Electron app (exposed by desktop/preload.cjs). */
export function desktopShell(): { platform: string; version: string } | null {
  if (!STANDALONE) return null;
  const d = (globalThis as { khodDesktop?: { platform?: unknown; version?: unknown } }).khodDesktop;
  return d && typeof d === 'object' ? { platform: String(d.platform ?? ''), version: String(d.version ?? '') } : null;
}
