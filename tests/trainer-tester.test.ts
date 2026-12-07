/**
 * Tester: trainer (Leitner, dedupe, local dates), history, storage fallbacks.
 * Runs in a UTC+3 zone so that "local date ≠ UTC date" right after midnight.
 */
(globalThis as unknown as { process: { env: Record<string, string> } }).process.env.TZ = 'Europe/Moscow';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GameReview, ReviewPly } from '../src/core/review.ts';
import { GameHistory } from '../src/core/history.ts';
import { addDays, createMemoryStore, createStore, dayKey } from '../src/core/storage.ts';
import { Trainer } from '../src/core/trainer.ts';

function ply(over: Partial<ReviewPly>): ReviewPly {
  return {
    ply: 1, moveNumber: 1, color: 'w', san: 'a3', uci: 'a2a3',
    fenBefore: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    fenAfter: 'x', evalBefore: { cp: 0 }, evalAfter: { cp: -300 }, best: 'e2e4', bestSan: 'e4',
    lines: [{ multipv: 1, pv: ['e2e4'], depth: 12, cp: 30 }, { multipv: 2, pv: ['d2d4'], depth: 12, cp: 28 }],
    loss: 25, class: 'blunder', accuracy: 10, ...over,
  };
}
const review = (plies: ReviewPly[]) => ({ plies }) as unknown as GameReview;

afterEach(() => vi.useRealTimers());

describe('dates are local', () => {
  it('dayKey uses the local calendar day (00:30 Moscow = previous day in UTC)', () => {
    const d = new Date('2026-03-01T21:30:00Z'); // 00:30 on 2 March in Moscow
    expect(dayKey(d)).toBe('2026-03-02');
  });
  it('addDays crosses month/year/leap boundaries', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-03-28', 3)).toBe('2026-03-31');
    expect(addDays('2026-01-31', 14)).toBe('2026-02-14');
  });
  it('trainer default "today" right after local midnight is the local date', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-01T21:05:00Z')); // 00:05 on 2 March local
    const t = new Trainer(createMemoryStore());
    t.addFromReview(review([ply({})]), 'w');
    expect(t.all()[0].due).toBe('2026-03-02');
    const g = t.grade(t.all()[0].id, true);
    expect(g.due).toBe('2026-03-03');
  });
});

describe('Leitner schedule', () => {
  it('1 → 3 → 7 → 14 → 14 days, fail → box 0 tomorrow', () => {
    const t = new Trainer(createMemoryStore());
    t.addFromReview(review([ply({})]), 'w', { today: '2026-12-30' });
    const id = t.all()[0].id;
    expect(t.due('2026-12-30')).toHaveLength(1);
    let p = t.grade(id, true, '2026-12-30');
    expect([p.box, p.due]).toEqual([1, '2026-12-31']);
    expect(t.due('2026-12-30')).toHaveLength(0);
    expect(t.due('2026-12-31')).toHaveLength(1);
    p = t.grade(id, true, '2026-12-31');
    expect([p.box, p.due]).toEqual([2, '2027-01-03']);
    p = t.grade(id, true, '2027-01-03');
    expect([p.box, p.due]).toEqual([3, '2027-01-10']);
    p = t.grade(id, true, '2027-01-10');
    expect([p.box, p.due]).toEqual([3, '2027-01-24']);
    expect(t.stats('2027-01-10')).toMatchObject({ streak: 4, bestStreak: 4, mastered: 1 });
    p = t.grade(id, false, '2027-01-24');
    expect([p.box, p.due]).toEqual([0, '2027-01-25']);
    expect(t.stats('2027-01-24')).toMatchObject({ streak: 0, bestStreak: 4, due: 0 });
  });
  it('overdue puzzles are still due and come first', () => {
    const t = new Trainer(createMemoryStore());
    t.addFromReview(review([ply({})]), 'w', { today: '2026-01-01' });
    t.addFromReview(review([ply({ fenBefore: '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1', best: 'e2e4', bestSan: 'e4', uci: 'e1d1', lines: [] })]), 'w', { today: '2026-01-05' });
    expect(t.due('2026-01-05').map((p) => p.createdAt)).toEqual(['2026-01-01', '2026-01-05']);
  });
});

describe('dedupe / filtering', () => {
  it('same position (different move counters) is one puzzle; re-adding resets it to box 0 due today', () => {
    const t = new Trainer(createMemoryStore());
    expect(t.addFromReview(review([ply({})]), 'w', { today: '2026-01-01' })).toBe(1);
    t.grade(t.all()[0].id, true, '2026-01-01');
    t.grade(t.all()[0].id, true, '2026-01-02');
    const again = ply({ fenBefore: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 4 9' });
    expect(t.addFromReview(review([again, again]), 'w', { today: '2026-01-03' })).toBe(0);
    expect(t.all()).toHaveLength(1);
    expect(t.all()[0]).toMatchObject({ box: 0, due: '2026-01-03' });
  });
  it('only the player\'s mistakes/blunders become puzzles', () => {
    const t = new Trainer(createMemoryStore());
    const n = t.addFromReview(
      review([
        ply({ class: 'inaccuracy' }),
        ply({ class: 'mistake', fenBefore: '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1' }),
        ply({ class: 'blunder', color: 'b', fenBefore: '4k3/8/8/8/8/8/4P3/4K3 b - - 0 1' }),
      ]),
      'w',
    );
    expect(n).toBe(1);
  });
  it('near-equal 2nd line is accepted; the played move is never accepted', () => {
    const t = new Trainer(createMemoryStore());
    t.addFromReview(review([ply({})]), 'w');
    const p = t.all()[0];
    expect(p.accept).toEqual(['e2e4', 'd2d4']);
    expect(t.isSolution(p, 'a2a3')).toBe(false);
    const t2 = new Trainer(createMemoryStore());
    t2.addFromReview(review([ply({ uci: 'd2d4' })]), 'w');
    expect(t2.all()[0].accept).toEqual(['e2e4']);
  });
});

function throwingLocalStorage(mode: 'all' | 'set-after-probe') {
  let n = 0;
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => {
      if (mode === 'all') throw new Error('denied');
      return data.has(k) ? data.get(k)! : null;
    },
    setItem: (k: string, v: string) => {
      if (mode === 'all') throw new Error('denied');
      n++;
      if (n > 2) throw new DOMException('quota', 'QuotaExceededError');
      data.set(k, v);
    },
    removeItem: (k: string) => {
      if (mode === 'all') throw new Error('denied');
      data.delete(k);
    },
  };
}

describe('storage failure fallback', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).localStorage;
  });
  it('localStorage that throws on every call → memory store, everything still works', () => {
    (globalThis as Record<string, unknown>).localStorage = throwingLocalStorage('all');
    const s = createStore();
    expect(s.persistent).toBe(false);
    const t = new Trainer(s);
    t.addFromReview(review([ply({})]), 'w');
    expect(new Trainer(s).all()).toHaveLength(1);
    const h = new GameHistory(s);
    h.add({ pgn: '1. e4 *', result: '1-0', playerColor: 'w' });
    expect(h.stats().wins).toBe(1);
  });
  it('localStorage getter itself throws (sandboxed iframe SecurityError)', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('denied', 'SecurityError');
      },
    });
    expect(() => createStore()).not.toThrow();
    expect(createStore().persistent).toBe(false);
  });
  it('corrupt JSON in storage does not crash the trainer / history', () => {
    const s = createMemoryStore();
    s.set('trainer.v1', '{not json');
    s.set('history.v1', '{"a":1}');
    expect(new Trainer(s).all()).toEqual([]);
    expect(new GameHistory(s).list()).toEqual([]);
  });

  it('BUG-005: after a quota error, reads return the stale persisted value instead of the new one', () => {
    // probe uses 1 setItem; 2nd setItem succeeds ('1'); 3rd throws (quota) → value '2' only in memory
    (globalThis as Record<string, unknown>).localStorage = throwingLocalStorage('set-after-probe');
    const s = createStore();
    expect(s.persistent).toBe(true);
    s.set('a', '1');
    s.set('a', '2');
    expect(s.get('a')).toBe('2');
  });
});

describe('history', () => {
  it('stats ignore unfinished games, count by level, trend oldest→newest', () => {
    const h = new GameHistory(createMemoryStore());
    h.add({ pgn: '', result: '1-0', playerColor: 'w', level: 3, accuracy: 80, blunders: 1, date: '2026-01-02T10:00:00Z' });
    h.add({ pgn: '', result: '1-0', playerColor: 'b', level: 3, accuracy: 60, blunders: 3, date: '2026-01-01T10:00:00Z' });
    h.add({ pgn: '', result: '*', playerColor: 'w', level: 3 });
    const s = h.stats();
    expect(s).toMatchObject({ games: 2, wins: 1, losses: 1, draws: 0, avgBlunders: 2 });
    expect(s.accuracyTrend.map((x) => x.accuracy)).toEqual([60, 80]);
    expect(s.byLevel[3]).toEqual({ games: 2, wins: 1, losses: 1, draws: 0 });
  });
});
