import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { MATE_CP, type AnalyseOptions, type AnalysisResult, type PvLine } from '../src/core/engine.ts';
import {
  analyseGame,
  classifyMove,
  formatScore,
  gameAccuracy,
  moveAccuracy,
  volatilityWeights,
  winLoss,
  winPercent,
  winPercentFor,
  type Analyzer,
} from '../src/core/review.ts';

describe('winPercent', () => {
  it('maps cp to white win%', () => {
    expect(winPercent({ cp: 0 })).toBe(50);
    expect(winPercent({ cp: 100 })).toBeCloseTo(59.1, 1);
    expect(winPercent({ cp: -100 })).toBeCloseTo(40.9, 1);
    expect(winPercent({ cp: 1000 })).toBeGreaterThan(97);
  });
  it('mate = ±100%', () => {
    expect(winPercent({ mate: 3 })).toBe(100);
    expect(winPercent({ mate: -1 })).toBe(0);
    expect(winPercent({ cp: MATE_CP })).toBe(100);
    expect(winPercent({ cp: -MATE_CP })).toBe(0);
  });
  it('per side', () => {
    expect(winPercentFor({ cp: 100 }, 'b')).toBeCloseTo(40.9, 1);
    expect(winPercentFor({ mate: -2 }, 'b')).toBe(100);
  });
});

describe('classifyMove', () => {
  // find cp for a white win% target
  const cpFor = (w: number) => -Math.log(100 / w - 1) / 0.00368208; // inverse of the formula
  const at = (w: number) => ({ cp: cpFor(w) });

  it('inverse helper is consistent', () => {
    expect(winPercent(at(70))).toBeCloseTo(70, 6);
  });

  it('thresholds for White', () => {
    const before = at(60);
    const c = (after: number) => classifyMove(before, at(after), 'e2e4', 'd2d4', 'w');
    expect(c(58.5)).toBe('excellent'); // loss 1.5
    expect(c(56)).toBe('good'); // 4
    expect(c(51)).toBe('inaccuracy'); // 9
    expect(c(41)).toBe('mistake'); // 19
    expect(c(40)).toBe('blunder'); // 20
    expect(c(65)).toBe('excellent'); // gain
  });

  it('thresholds for Black use black win%', () => {
    // white win 40 → black 60; after white win 52 → black 48: loss 12 → mistake
    expect(classifyMove(at(40), at(52), 'e7e5', 'a7a6', 'b')).toBe('mistake');
    expect(classifyMove(at(40), at(30), 'e7e5', 'a7a6', 'b')).toBe('excellent');
  });

  it('best and only move', () => {
    expect(classifyMove(at(60), at(55), 'e2e4', 'e2e4', 'w')).toBe('best');
    expect(classifyMove(at(60), at(60), 'e2e4', 'e2e4', 'w', 14.9)).toBe('best');
    expect(classifyMove(at(60), at(60), 'e2e4', 'e2e4', 'w', 15)).toBe('only');
    // gap irrelevant when the played move is not the best
    expect(classifyMove(at(60), at(30), 'e2e4', 'd2d4', 'w', 40)).toBe('blunder');
  });

  it('winLoss is never negative', () => {
    expect(winLoss({ cp: 0 }, { cp: 300 }, 'w')).toBe(0);
    expect(winLoss({ mate: 2 }, { cp: 0 }, 'w')).toBe(50);
  });
});

describe('accuracy', () => {
  it('moveAccuracy', () => {
    expect(moveAccuracy(0)).toBeCloseTo(100, 3);
    expect(moveAccuracy(10)).toBeCloseTo(103.1668 * Math.exp(-0.4354) - 3.1669, 6);
    expect(moveAccuracy(100)).toBe(0);
    expect(moveAccuracy(-5)).toBeCloseTo(100, 3);
  });
  it('gameAccuracy = (weighted mean + harmonic mean) / 2', () => {
    expect(gameAccuracy([])).toBeNull();
    expect(gameAccuracy([100, 100])).toBeCloseTo(100);
    expect(gameAccuracy([100, 0])).toBeCloseTo((50 + 2 / (1 / 100 + 1)) / 2, 6);
    // weights shift the weighted mean
    expect(gameAccuracy([100, 50], [3, 1])!).toBeGreaterThan(gameAccuracy([100, 50])!);
  });
  it('volatilityWeights: one weight per move, within [0.5, 12]', () => {
    const wins = [50, 52, 48, 60, 20, 80, 50, 50, 50, 51, 49, 90, 10, 50, 50, 50, 50, 50, 50, 50, 50, 50];
    const w = volatilityWeights(wins);
    expect(w).toHaveLength(wins.length - 1);
    for (const x of w) {
      expect(x).toBeGreaterThanOrEqual(0.5);
      expect(x).toBeLessThanOrEqual(12);
    }
    expect(volatilityWeights([50])).toEqual([]);
    expect(volatilityWeights([50, 60])).toHaveLength(1);
  });
});

describe('formatScore', () => {
  it('formats', () => {
    expect(formatScore({ cp: 35 })).toBe('+0.35');
    expect(formatScore({ cp: -120 })).toBe('−1.20');
    expect(formatScore({ cp: 0 })).toBe('0.00');
    expect(formatScore({ mate: 3 })).toBe('#3');
    expect(formatScore({ mate: -2 })).toBe('#−2');
    expect(formatScore({ cp: MATE_CP })).toBe('1-0');
  });
});

// ---------------------------------------------------------------- analyseGame with a fake engine

function line(multipv: number, pv: string[], score: { cp?: number; mate?: number }): PvLine {
  return { multipv, pv, depth: 12, ...score };
}

class FakeAnalyzer implements Analyzer {
  calls: { fen: string; opts?: AnalyseOptions }[] = [];
  private table: Map<string, AnalysisResult>;
  constructor(table: Map<string, AnalysisResult>) {
    this.table = table;
  }
  async analyse(fen: string, opts?: AnalyseOptions): Promise<AnalysisResult> {
    this.calls.push({ fen, opts });
    const r = this.table.get(fen);
    if (!r) throw new Error('unexpected fen ' + fen);
    return r;
  }
}

function fensOf(sans: string[]): string[] {
  const c = new Chess();
  const out = [c.fen()];
  for (const s of sans) {
    c.move(s);
    out.push(c.fen());
  }
  return out;
}

describe('analyseGame', () => {
  // Fool's mate: 1. f3 e5 2. g4 Qh4#
  const sans = ['f3', 'e5', 'g4', 'Qh4#'];
  const fens = fensOf(sans);
  const table = new Map<string, AnalysisResult>([
    [fens[0], { bestmove: 'e2e4', lines: [line(1, ['e2e4'], { cp: 30 }), line(2, ['d2d4'], { cp: 25 })] }],
    [fens[1], { bestmove: 'e7e5', lines: [line(1, ['e7e5'], { cp: -50 }), line(2, ['d7d5'], { cp: -45 })] }],
    [fens[2], { bestmove: 'g2g3', lines: [line(1, ['g2g3'], { cp: -40 }), line(2, ['d2d4'], { cp: -60 })] }],
    [fens[3], { bestmove: 'd8h4', lines: [line(1, ['d8h4'], { mate: -1 }), line(2, ['b8c6'], { cp: -300 })] }],
  ]);

  it('classifies every ply and summarises both sides', async () => {
    const fake = new FakeAnalyzer(table);
    const progress: [number, number][] = [];
    const r = await analyseGame('1. f3 e5 2. g4 Qh4# 0-1', fake, (d, t) => progress.push([d, t]));

    // terminal (mated) position is not sent to the engine
    expect(fake.calls.map((c) => c.fen)).toEqual(fens.slice(0, 4));
    expect(fake.calls[0].opts).toMatchObject({ depth: 12, multipv: 2, key: 'review' });
    expect(progress).toEqual([[1, 5], [2, 5], [3, 5], [4, 5], [5, 5]]);

    expect(r.plies.map((p) => p.class)).toEqual(['inaccuracy', 'best', 'blunder', 'only']);
    expect(r.plies.map((p) => p.san)).toEqual(sans);
    expect(r.plies.map((p) => p.uci)).toEqual(['f2f3', 'e7e5', 'g2g4', 'd8h4']);
    expect(r.plies[0]).toMatchObject({ ply: 1, moveNumber: 1, color: 'w', best: 'e2e4', bestSan: 'e4', fenBefore: fens[0], fenAfter: fens[1] });
    expect(r.plies[3]).toMatchObject({ moveNumber: 2, color: 'b', evalAfter: { cp: -MATE_CP } });
    expect(r.plies[3].secondBestGap).toBeCloseTo(100 - winPercentFor({ cp: -300 }, 'b'), 6);
    expect(r.plies[1].accuracy).toBeCloseTo(100, 3);
    expect(r.plies[2].loss).toBeCloseTo(winPercent({ cp: -40 }), 6);

    expect(r.evals).toHaveLength(5);
    expect(r.whiteWins[4]).toBe(0);
    expect(r.white.counts).toMatchObject({ inaccuracy: 1, blunder: 1, best: 0 });
    expect(r.black.counts).toMatchObject({ best: 1, only: 1 });
    expect(r.black.accuracy!).toBeCloseTo(100, 2);
    expect(r.white.accuracy!).toBeLessThan(50);
    expect(r.headers.Result).toBe('0-1');
  });

  it('accepts UCI or SAN move lists', async () => {
    const r1 = await analyseGame(['f2f3', 'e7e5', 'g2g4', 'd8h4'], new FakeAnalyzer(table));
    const r2 = await analyseGame(sans, new FakeAnalyzer(table));
    expect(r1.plies.map((p) => p.class)).toEqual(r2.plies.map((p) => p.class));
  });

  it('throws Russian errors for bad input', async () => {
    await expect(analyseGame('1. e4 e5 2. Ke3', new FakeAnalyzer(table))).rejects.toThrow('Недопустимый ход в PGN: Ke3');
    await expect(analyseGame(['e4', 'e4'], new FakeAnalyzer(table))).rejects.toThrow('Недопустимый ход: e4');
  });

  it('a single engine line gives no only-move gap; custom start FEN', async () => {
    const fen = '7k/6pp/8/8/8/8/8/K6R w - - 0 1';
    const c = new Chess(fen);
    c.move({ from: 'h1', to: 'h2' });
    const table2 = new Map<string, AnalysisResult>([
      [fen, { bestmove: 'h1h2', lines: [line(1, ['h1h2'], { cp: 0 })] }],
      [c.fen(), { bestmove: 'g7g6', lines: [line(1, ['g7g6'], { cp: 0 }), line(2, ['g7g5'], { cp: 0 })] }],
    ]);
    const r = await analyseGame(['h1h2'], new FakeAnalyzer(table2), undefined, { startFen: fen });
    expect(r.plies[0].secondBestGap).toBeUndefined();
    expect(r.plies[0].class).toBe('best');
    expect(r.startFen).toBe(fen);
  });
});
