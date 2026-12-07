import { describe, expect, it } from 'vitest';
import { GameHistory, MAX_GAMES, outcomeFor } from '../src/core/history.ts';
import { createMemoryStore } from '../src/core/storage.ts';

const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString();

describe('GameHistory', () => {
  it('outcomeFor', () => {
    expect(outcomeFor('1-0', 'w')).toBe('win');
    expect(outcomeFor('1-0', 'b')).toBe('loss');
    expect(outcomeFor('0-1', 'b')).toBe('win');
    expect(outcomeFor('1/2-1/2', 'w')).toBe('draw');
    expect(outcomeFor('*', 'w')).toBe('unfinished');
  });

  it('adds, lists newest first, updates and removes', () => {
    const h = new GameHistory(createMemoryStore());
    const a = h.add({ pgn: '1. e4 *', result: '1-0', level: 3, playerColor: 'w', date: day(1) });
    const b = h.add({ pgn: '1. d4 *', result: '0-1', level: 3, playerColor: 'w', date: day(2) });
    expect(h.list().map((g) => g.id)).toEqual([b.id, a.id]);
    h.update(a.id, { accuracy: 81.5, blunders: 1, mistakes: 2 });
    expect(h.get(a.id)).toMatchObject({ accuracy: 81.5, blunders: 1 });
    expect(h.update('missing', { accuracy: 1 })).toBeUndefined();
    h.remove(b.id);
    expect(h.list()).toHaveLength(1);
  });

  it('persists via the store', () => {
    const store = createMemoryStore();
    new GameHistory(store).add({ pgn: '', result: '1/2-1/2', playerColor: 'b' });
    expect(new GameHistory(store).list()).toHaveLength(1);
  });

  it('stats: results, by level, accuracy trend, avg blunders', () => {
    const h = new GameHistory(createMemoryStore());
    h.add({ pgn: '', result: '1-0', level: 2, playerColor: 'w', date: day(1), accuracy: 60, blunders: 3 });
    h.add({ pgn: '', result: '1-0', level: 2, playerColor: 'b', date: day(2), accuracy: 70, blunders: 1 });
    h.add({ pgn: '', result: '1/2-1/2', level: 4, playerColor: 'b', date: day(3) });
    h.add({ pgn: '', result: '*', level: 4, playerColor: 'b', date: day(4) });
    h.add({ pgn: '', result: '0-1', playerColor: 'b', date: day(5), accuracy: 80, blunders: 2 }); // imported, no level
    const s = h.stats();
    expect(s).toMatchObject({ games: 4, wins: 2, losses: 1, draws: 1 });
    expect(s.byLevel).toEqual({
      2: { games: 2, wins: 1, losses: 1, draws: 0 },
      4: { games: 1, wins: 0, losses: 0, draws: 1 },
    });
    expect(s.accuracyTrend.map((t) => t.accuracy)).toEqual([60, 70, 80]);
    expect(s.avgAccuracy).toBeCloseTo(70);
    expect(s.avgBlunders).toBeCloseTo(2);
    expect(s.recentAccuracy).toBeCloseTo(70);
    expect(s.previousAccuracy).toBeNull();
    expect(h.stats(2).accuracyTrend.map((t) => t.accuracy)).toEqual([70, 80]);
  });

  it('empty stats', () => {
    const s = new GameHistory(createMemoryStore()).stats();
    expect(s).toMatchObject({ games: 0, avgAccuracy: null, avgBlunders: null, accuracyTrend: [], byLevel: {} });
  });

  it(`keeps at most ${MAX_GAMES} games (drops the oldest)`, () => {
    const h = new GameHistory(createMemoryStore());
    for (let i = 0; i < MAX_GAMES + 5; i++) h.add({ pgn: String(i), result: '1-0', playerColor: 'w', date: day(i) });
    const list = h.list();
    expect(list).toHaveLength(MAX_GAMES);
    expect(list[list.length - 1].pgn).toBe('5');
  });
});
