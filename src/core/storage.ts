/**
 * Tiny key/value storage adapter. Uses localStorage when it is available and
 * writable (every call wrapped in try/catch — artifact sandboxes and private
 * modes may throw), otherwise falls back to an in-memory Map.
 */
export interface KeyValueStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
  /** true when data survives a reload (localStorage), false for the memory fallback */
  readonly persistent: boolean;
}

export function createMemoryStore(): KeyValueStore {
  const map = new Map<string, string>();
  return {
    persistent: false,
    get: (k) => (map.has(k) ? map.get(k)! : null),
    set: (k, v) => void map.set(k, v),
    remove: (k) => void map.delete(k),
  };
}

/** localStorage (or sessionStorage: per tab, survives a reload) when usable, else memory. Individual write failures (quota) are swallowed into the memory mirror. */
export function createStore(prefix = 'khod:', kind: 'local' | 'session' = 'local'): KeyValueStore {
  let ls: Storage | null = null;
  try {
    const candidate = kind === 'session' ? (globalThis as { sessionStorage?: Storage }).sessionStorage : (globalThis as { localStorage?: Storage }).localStorage;
    if (candidate) {
      const probe = prefix + '__probe__';
      candidate.setItem(probe, '1');
      candidate.removeItem(probe);
      ls = candidate;
    }
  } catch {
    ls = null;
  }
  const mem = createMemoryStore();
  if (!ls) return mem;
  const storage = ls;
  // Keys whose latest write failed (quota): the memory copy is newer than localStorage.
  const unsaved = new Set<string>();
  return {
    persistent: true,
    get(k) {
      if (unsaved.has(k)) return mem.get(k);
      try {
        const v = storage.getItem(prefix + k);
        return v ?? mem.get(k);
      } catch {
        return mem.get(k);
      }
    },
    set(k, v) {
      mem.set(k, v);
      try {
        storage.setItem(prefix + k, v);
        unsaved.delete(k);
      } catch {
        /* quota / denied: keep in memory only */
        unsaved.add(k);
      }
    },
    remove(k) {
      unsaved.delete(k);
      mem.remove(k);
      try {
        storage.removeItem(prefix + k);
      } catch {
        unsaved.add(k); // the old value is still in localStorage; memory (empty) is authoritative
      }
    },
  };
}

export function readJson<T>(store: KeyValueStore, key: string, fallback: T): T {
  const raw = store.get(key);
  if (raw == null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(store: KeyValueStore, key: string, value: unknown): void {
  store.set(key, JSON.stringify(value));
}

/** Local calendar day as 'YYYY-MM-DD'. */
export function dayKey(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Adds whole days to a 'YYYY-MM-DD' key (DST-safe: works in UTC). */
export function addDays(key: string, days: number): string {
  const [y, m, d] = key.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

export function makeId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
