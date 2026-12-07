import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetPlatformCache, getDesktop, getRoom, installState } from '../src/core/platform.ts';

const g = globalThis as { claude?: unknown };

beforeEach(() => {
  vi.useFakeTimers();
  _resetPlatformCache();
  delete g.claude;
});
afterEach(() => {
  delete g.claude;
  vi.useRealTimers();
});

describe('platform helpers', () => {
  it('no window.claude → null after the timeout, never throws', async () => {
    const p = getRoom(1000);
    await vi.advanceTimersByTimeAsync(1200);
    await expect(p).resolves.toBeNull();
  });

  it('window.claude appearing later is picked up', async () => {
    const room = { join: vi.fn() };
    const p = getRoom(3000);
    await vi.advanceTimersByTimeAsync(500);
    g.claude = { use: async (n: string) => (n === 'room' ? room : null) };
    await vi.advanceTimersByTimeAsync(200);
    await expect(p).resolves.toBe(room);
    // cached
    await expect(getRoom(10)).resolves.toBe(room);
  });

  it.each([
    ['null', async () => null],
    ['not_granted string', async () => 'not_granted'],
    ['wrong shape', async () => ({ nope: 1 })],
    ['rejects', async () => Promise.reject(new Error('denied'))],
    ['throws synchronously', () => {
      throw new Error('boom');
    }],
  ])('use() → %s gives null', async (_n, use) => {
    g.claude = { use };
    const p = getRoom(1000);
    await vi.advanceTimersByTimeAsync(1100);
    await expect(p).resolves.toBeNull();
  });

  it('use() that never resolves times out to null', async () => {
    g.claude = { use: () => new Promise(() => {}) };
    const p = getDesktop(1000);
    await vi.advanceTimersByTimeAsync(1500);
    await expect(p).resolves.toBeNull();
  });

  it('desktop + installState', async () => {
    const desktop = { install: { state: async () => 'available' } };
    g.claude = { use: async (n: string) => (n === 'desktop' ? desktop : null) };
    const d = await getDesktop(500);
    expect(d).toBe(desktop);
    await expect(installState(d)).resolves.toBe('available');
    await expect(installState(null)).resolves.toBeNull();
    await expect(installState({ install: { state: () => { throw new Error('x'); } } })).resolves.toBeNull();
  });
});
