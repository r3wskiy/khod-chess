/**
 * Standalone web build only: service worker registration and the browser's install flow
 * (`beforeinstallprompt` → «Установить приложение»). Nothing here runs in the artifact build.
 */
import { desktopShell } from './target.ts';

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferred: InstallPromptEvent | null = null;
const fns = new Set<() => void>();
const fire = () => fns.forEach((fn) => fn());

/** Call once at startup (the event can fire before the menu is shown). */
export function initPwa() {
  if (desktopShell()) return; // the desktop app has its own window and no service worker
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // our own button instead of the mini-infobar
    deferred = e as InstallPromptEvent;
    fire();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    fire();
  });
  const secure = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if ('serviceWorker' in navigator && secure) {
    // registered at once (not on `load`): it installs the engine files into its cache, so the app — Stockfish
    // included — works offline after the first visit even if the tab is closed soon
    navigator.serviceWorker.register('./sw.js').catch((err) => console.info('service worker not registered', err));
  }
}

/** true when the browser offers installation right now */
export const canInstall = () => !!deferred;

/** subscribe to availability changes */
export function onInstallChange(fn: () => void): () => void {
  fns.add(fn);
  return () => void fns.delete(fn);
}

/** show the browser's install dialog; resolves true when accepted */
export async function promptInstall(): Promise<boolean> {
  const e = deferred;
  if (!e) return false;
  deferred = null;
  await e.prompt();
  const choice = await e.userChoice.catch(() => ({ outcome: 'dismissed' as const }));
  fire();
  return choice.outcome === 'accepted';
}

/** running as an installed PWA window */
export const isInstalledWindow = () => window.matchMedia?.('(display-mode: standalone)').matches === true;
