import { describe, expect, it, vi } from 'vitest';
import type { PvLine } from '../src/core/engine.ts';
import type { GameReview, MoveClass, ReviewPly } from '../src/core/review.ts';
import { createMemoryStore, createStore } from '../src/core/storage.ts';
import { fenKey, LEITNER_DAYS, Trainer } from '../src/core/trainer.ts';

const FEN_A = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const FEN_B = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
const FEN_C = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2';

function ply(color: 'w' | 'b', cls: MoveClass, fen: string, extra: Partial<ReviewPly> = {}): ReviewPly {
  return {
    ply: 1,
    moveNumber: 1,
    color,
    san: 'a6',
    uci: 'a7a6',
    fenBefore: fen,
    fenAfter: fen,
    evalBefore: { cp: 0 },
    evalAfter: { cp: 300 },
    best: 'e7e5',
    bestSan: 'e5',
    lines: [],
    loss: 25,
    class: cls,
    accuracy: 10,
    ...extra,
  };
}

function review(plies: ReviewPly[]): GameReview {
  const counts = { only: 0, best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 };
  return { startFen: FEN_A, headers: {}, plies, evals: [], whiteWins: [], white: { accuracy: 0, counts }, black: { accuracy: 0, counts } };
}

describe('Trainer', () => {
  it('adds only the player\'s mistakes and blunders', () => {
    const t = new Trainer(createMemoryStore());
    const n = t.addFromReview(
      review([
        ply('b', 'blunder', FEN_A),
        ply('w', 'blunder', FEN_B), // opponent
        ply('b', 'inaccuracy', FEN_C),
        ply('b', 'mistake', FEN_C, { best: 'b8c6', bestSan: 'Nc6' }),
      ]),
      'b',
      { today: '2026-12-07', gameId: 'g1' },
    );
    expect(n).toBe(2);
    const all = t.all();
    expect(all.map((p) => p.class).sort()).toEqual(['blunder', 'mistake']);
    expect(all[0]).toMatchObject({ fen: FEN_A, color: 'b', best: 'e7e5', bestSan: 'e5', played: 'a7a6', box: 0, due: '2026-12-07', gameId: 'g1' });
  });

  it('dedupes by FEN (ignoring move counters) and resets the box', () => {
    const t = new Trainer(createMemoryStore());
    t.addFromReview(review([ply('b', 'blunder', FEN_A)]), 'b', { today: '2026-12-01' });
    const id = t.all()[0].id;
    t.grade(id, true, '2026-12-01');
    expect(t.get(id)!.box).toBe(1);
    const sameDifferentCounters = FEN_A.replace(/0 1$/, '4 9');
    expect(fenKey(sameDifferentCounters)).toBe(fenKey(FEN_A));
    const added = t.addFromReview(review([ply('b', 'mistake', sameDifferentCounters)]), 'b', { today: '2026-12-01' });
    expect(added).toBe(0);
    expect(t.all()).toHaveLength(1);
    expect(t.get(id)).toMatchObject({ box: 0, due: '2026-12-01' });
  });

  it('Leitner schedule 1, 3, 7, 14 days; failure resets to box 0', () => {
    const t = new Trainer(createMemoryStore());
    t.addFromReview(review([ply('w', 'blunder', FEN_B)]), 'w', { today: '2026-12-07' });
    const id = t.all()[0].id;
    expect(t.due('2026-12-07').map((p) => p.id)).toEqual([id]);
    expect(t.due('2026-12-06')).toEqual([]);

    let day = '2026-12-07';
    const expected = ['2026-12-08', '2026-12-11', '2026-12-18', '2027-01-01', '2027-01-15'];
    for (const exp of expected) {
      const p = t.grade(id, true, day);
      expect(p.due).toBe(exp);
      expect(t.due(day)).toEqual([]);
      day = exp;
    }
    expect(t.get(id)!.box).toBe(LEITNER_DAYS.length - 1);
    expect(t.stats(day)).toMatchObject({ total: 1, due: 1, streak: 5, bestStreak: 5, mastered: 1 });

    const failed = t.grade(id, false, day);
    expect(failed).toMatchObject({ box: 0, due: '2027-01-16', lastResult: 'failed', attempts: 6, solvedCount: 5 });
    expect(t.stats(day)).toMatchObject({ streak: 0, bestStreak: 5, byBox: [1, 0, 0, 0] });
  });

  it('due() lists overdue first', () => {
    const t = new Trainer(createMemoryStore());
    t.addFromReview(review([ply('b', 'blunder', FEN_A)]), 'b', { today: '2026-12-05' });
    t.addFromReview(review([ply('b', 'blunder', FEN_C)]), 'b', { today: '2026-12-07' });
    expect(t.due('2026-12-07').map((p) => p.fen)).toEqual([FEN_A, FEN_C]);
  });

  it('accepts a near-equal second line as a solution', () => {
    const t = new Trainer(createMemoryStore());
    const lines: PvLine[] = [
      { multipv: 1, depth: 12, pv: ['e7e5'], cp: -20 },
      { multipv: 2, depth: 12, pv: ['c7c5'], cp: -10 }, // black POV: 1.0 ... within 2%
    ];
    const far: PvLine[] = [lines[0], { multipv: 2, depth: 12, pv: ['c7c5'], cp: 200 }];
    t.addFromReview(review([ply('b', 'blunder', FEN_A, { lines })]), 'b');
    t.addFromReview(review([ply('b', 'blunder', FEN_C, { lines: far })]), 'b');
    const [a, c] = t.all();
    expect(a.accept).toEqual(['e7e5', 'c7c5']);
    expect(t.isSolution(a, 'c7c5')).toBe(true);
    expect(c.accept).toEqual(['e7e5']);
    expect(t.isSolution(c, 'a7a6')).toBe(false);
  });

  it('persists through the storage adapter', () => {
    const store = createMemoryStore();
    const t1 = new Trainer(store);
    t1.addFromReview(review([ply('b', 'blunder', FEN_A)]), 'b');
    t1.grade(t1.all()[0].id, true);
    const t2 = new Trainer(store);
    expect(t2.all()).toHaveLength(1);
    expect(t2.stats().streak).toBe(1);
    expect(() => t2.grade('nope', true)).toThrow('Задача не найдена');
  });

  it('survives a throwing localStorage (in-memory fallback)', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    });
    try {
      const store = createStore();
      expect(store.persistent).toBe(false);
      const t = new Trainer(store);
      t.addFromReview(review([ply('b', 'blunder', FEN_A)]), 'b');
      expect(new Trainer(store).all()).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses localStorage when available and tolerates corrupt data', () => {
    const map = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    });
    try {
      const store = createStore();
      expect(store.persistent).toBe(true);
      new Trainer(store).addFromReview(review([ply('b', 'blunder', FEN_A)]), 'b');
      expect(map.has('khod:trainer.v1')).toBe(true);
      map.set('khod:trainer.v1', '{not json');
      expect(new Trainer(createStore()).all()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
