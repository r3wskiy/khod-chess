/**
 * Safe access to the host platform capabilities (`window.claude.use(name)`).
 *
 * `window.claude` appears asynchronously (after the first paint) and may never appear (plain browser,
 * public link). Every helper here waits a bounded time, never throws and resolves to `null` when the
 * capability is absent, refused (`not_granted`) or broken. Successful results are cached; `null` is not
 * (a later call may succeed once the host is ready).
 */
import type { RoomTransport } from './online.ts';

interface ClaudeHost {
  use?: (name: string) => unknown;
}

export interface DesktopCapability {
  install?: { state?: () => Promise<string> | string; install?: () => Promise<unknown> | unknown; open?: () => Promise<unknown> | unknown };
  app?: { dock?: { setIcon?: (png: Blob | ArrayBuffer | Uint8Array | string) => Promise<unknown> | unknown } } & Record<string, unknown>;
  [k: string]: unknown;
}

function host(): ClaudeHost | null {
  try {
    const c = (globalThis as { claude?: unknown }).claude;
    return c && typeof c === 'object' && typeof (c as ClaudeHost).use === 'function' ? (c as ClaudeHost) : null;
  } catch {
    return null;
  }
}

/** Resolves with window.claude once it has `use()`, or null after `timeoutMs`. */
export function waitForClaude(timeoutMs = 3000, pollMs = 100): Promise<ClaudeHost | null> {
  const now = host();
  if (now) return Promise.resolve(now);
  return new Promise((resolve) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const h = host();
      if (h || Date.now() - t0 >= timeoutMs) {
        clearInterval(iv);
        resolve(h);
      }
    }, pollMs);
  });
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve(null);
      },
    );
  });
}

const cache = new Map<string, unknown>();

/** `claude.use(name)` with a timeout; null when unavailable. `accept` validates the namespace shape. */
export async function useCapability<T>(
  name: string,
  accept: (x: unknown) => boolean = (x) => !!x && typeof x === 'object',
  timeoutMs = 4000,
): Promise<T | null> {
  if (cache.has(name)) return cache.get(name) as T;
  const t0 = Date.now();
  const h = await waitForClaude(timeoutMs);
  if (!h?.use) return null;
  let res: unknown;
  try {
    res = await withTimeout(Promise.resolve(h.use(name)), Math.max(500, timeoutMs - (Date.now() - t0)));
  } catch {
    return null;
  }
  if (!res || !accept(res)) return null; // null / 'not_granted' / {error} / wrong shape
  cache.set(name, res);
  return res as T;
}

/** The `room` capability (online play), or null — show ONLINE_UNAVAILABLE from online.ts then. */
export function getRoom(timeoutMs?: number): Promise<RoomTransport | null> {
  return useCapability<RoomTransport>('room', (x) => !!x && typeof (x as RoomTransport).join === 'function', timeoutMs);
}

/** The `desktop` capability (install as an app, dock icon), or null. */
export function getDesktop(timeoutMs?: number): Promise<DesktopCapability | null> {
  return useCapability<DesktopCapability>('desktop', (x) => !!x && typeof x === 'object', timeoutMs);
}

/** desktop.install.state() → 'available' | 'installed' | … or null; never throws. */
export async function installState(desktop: DesktopCapability | null): Promise<string | null> {
  try {
    const st = await withTimeout(Promise.resolve(desktop?.install?.state?.()), 3000);
    return typeof st === 'string' ? st : null;
  } catch {
    return null;
  }
}

/** tests only */
export function _resetPlatformCache() {
  cache.clear();
}
