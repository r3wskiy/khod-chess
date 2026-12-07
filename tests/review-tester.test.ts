/**
 * Tester: review logic — win%, thresholds, mate scores, accuracy, Black / custom-FEN / checkmate games.
 */
import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import type { AnalyseOptions, AnalysisResult, PvLine } from '../src/core/engine.ts';
import { MATE_CP } from '../src/core/engine.ts';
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

const K = 0.00368208;
/** cp for a given White win% (inverse of the formula). */
const cpFor = (w: number) => -Math.log(2 / ((w - 50) / 50 + 1) - 1) / K;

describe('winPercent', () => {
  it('is symmetric: w(cp) + w(−cp) = 100, and w(0) = 50', () => {
    for (const cp of [0, 1, 35, 100, 250, 999, 3000, 50000]) {
      expect(winPercent({ cp }) + winPercent({ cp: -cp })).toBeCloseTo(100, 9);
    }
    expect(winPercent({ cp: 0 })).toBe(50);
    expect(winPercent({})).toBe(50);
  });
  it('monotonic, bounded, mates are 100 / 0 for both signs', () => {
    let prev = -1;
    for (let cp = -5000; cp <= 5000; cp += 50) {
      const w = winPercent({ cp });
      expect(w).toBeGreaterThan(prev);
      expect(w).toBeGreaterThanOrEqual(0);
      expect(w).toBeLessThanOrEqual(100);
      prev = w;
    }
    expect(winPercent({ mate: 1 })).toBe(100);
    expect(winPercent({ mate: 30 })).toBe(100);
    expect(winPercent({ mate: -1 })).toBe(0);
    expect(winPercent({ cp: MATE_CP })).toBe(100);
    expect(winPercent({ cp: -MATE_CP })).toBe(0);
    expect(winPercentFor({ mate: -3 }, 'b')).toBe(100);
    expect(winPercentFor({ cp: 200 }, 'b')).toBeCloseTo(100 - winPercent({ cp: 200 }), 9);
  });
  it('cpFor helper inverts the formula', () => {
    expect(winPercent({ cp: cpFor(70) })).toBeCloseTo(70, 9);
  });
});

describe('classification thresholds (loss for the mover)', () => {
  const eps = 1e-6;
  const at = (loss: number) => ({ cp: cpFor(50 - loss) });
  const cases: [number, string][] = [
    [0, 'excellent'],
    [2 - eps, 'excellent'],
    [2 + eps, 'good'],
    [5 - eps, 'good'],
    [5 + eps, 'inaccuracy'],
    [10 - eps, 'inaccuracy'],
    [10 + eps, 'mistake'],
    [20 - eps, 'mistake'],
    [20 + eps, 'blunder'],
    [49, 'blunder'],
  ];
  it.each(cases)('White: loss %f → %s', (loss, cls) => {
    expect(classifyMove({ cp: 0 }, at(loss), 'e2e4', 'a2a3', 'w')).toBe(cls);
  });
  it.each(cases)('Black (mirror): loss %f → %s', (loss, cls) => {
    // for Black the loss is a White gain
    expect(classifyMove({ cp: 0 }, { cp: -at(loss).cp }, 'e7e5', 'a7a6', 'b')).toBe(cls);
  });
  it('a gain is never a loss', () => {
    expect(winLoss({ cp: 0 }, { cp: 300 }, 'w')).toBe(0);
    expect(winLoss({ cp: 0 }, { cp: -300 }, 'b')).toBe(0);
    expect(classifyMove({ cp: 0 }, { cp: -300 }, 'e7e5', 'a7a6', 'b')).toBe('excellent');
  });
});

describe('mate scores', () => {
  it('White mates in N → missing it (cp +300) is a blunder; keeping a longer mate is fine', () => {
    expect(classifyMove({ mate: 2 }, { cp: 300 }, 'h1h8', 'a2a3', 'w')).toBe('blunder');
    expect(classifyMove({ mate: 2 }, { mate: 5 }, 'h1h8', 'a2a3', 'w')).toBe('excellent');
    expect(classifyMove({ mate: 2 }, { cp: MATE_CP }, 'h1h8', 'h1h7', 'w')).toBe('excellent');
  });
  it('Black mates in N, both sides', () => {
    expect(classifyMove({ mate: -2 }, { cp: -300 }, 'h8h1', 'a7a6', 'b')).toBe('blunder');
    expect(classifyMove({ mate: -2 }, { mate: -4 }, 'h8h1', 'a7a6', 'b')).toBe('excellent');
    expect(classifyMove({ mate: -2 }, { cp: -MATE_CP }, 'h8h1', 'h8h2', 'b')).toBe('excellent');
  });
  it('being mated: any move when already lost loses nothing; allowing mate from +5 is a blunder', () => {
    expect(classifyMove({ mate: -3 }, { mate: -2 }, 'a2a3', 'b2b3', 'w')).toBe('excellent');
    expect(classifyMove({ mate: 3 }, { mate: 1 }, 'a7a6', 'b7b6', 'b')).toBe('excellent');
    expect(classifyMove({ cp: 500 }, { mate: -1 }, 'a2a3', 'b2b3', 'w')).toBe('blunder');
    expect(classifyMove({ cp: -500 }, { mate: 1 }, 'a7a6', 'b7b6', 'b')).toBe('blunder');
  });
  it('formatScore', () => {
    expect(formatScore({ mate: 3 })).toBe('#3');
    expect(formatScore({ mate: -2 })).toBe('#−2');
    expect(formatScore({ cp: -MATE_CP })).toBe('0-1');
  });
});

describe('accuracy', () => {
  it('moveAccuracy stays in 0..100 for any loss', () => {
    for (const l of [-10, 0, 0.5, 1, 5, 20, 50, 80, 100, 1000]) {
      const a = moveAccuracy(l);
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThanOrEqual(100);
    }
    expect(moveAccuracy(0)).toBeCloseTo(100, 3);
    expect(moveAccuracy(100)).toBe(0);
  });
  it('gameAccuracy in 0..100 incl. zeros and with weights', () => {
    expect(gameAccuracy([])).toBeNull();
    for (const xs of [[0, 0, 0], [100, 100], [0, 100], [37.5, 99, 2]]) {
      const g = gameAccuracy(xs, volatilityWeights([50, ...xs.map(() => 60)]))!;
      expect(g).toBeGreaterThanOrEqual(0);
      expect(g).toBeLessThanOrEqual(100);
    }
  });
  it('volatilityWeights: one weight per move for every length', () => {
    for (let n = 1; n <= 130; n++) {
      const ws = volatilityWeights(Array.from({ length: n + 1 }, (_, i) => 50 + 30 * Math.sin(i)));
      expect(ws).toHaveLength(n);
      for (const w of ws) expect(w).toBeGreaterThanOrEqual(0.5);
    }
  });
});

// ---------------------------------------------------------------- analyseGame with a scripted analyzer

function line(multipv: number, pv: string[], score: { cp?: number; mate?: number }): PvLine {
  return { multipv, pv, depth: 12, ...score };
}

/** Analyzer that returns a table entry, or a neutral line with the first legal move. */
class TableAnalyzer implements Analyzer {
  calls: string[] = [];
  private table: Map<string, AnalysisResult>;
  constructor(table: Map<string, AnalysisResult> = new Map()) {
    this.table = table;
  }
  async analyse(fen: string, _opts?: AnalyseOptions): Promise<AnalysisResult> {
    this.calls.push(fen);
    const r = this.table.get(fen);
    if (r) return r;
    const m = new Chess(fen).moves({ verbose: true })[0];
    const uci = m.from + m.to + (m.promotion ?? '');
    return { bestmove: uci, lines: [line(1, [uci], { cp: 0 })] };
  }
}

function fens(start: string | undefined, sans: string[]): string[] {
  const c = new Chess(start);
  const out = [c.fen()];
  for (const s of sans) out.push((c.move(s), c.fen()));
  return out;
}

describe('analyseGame — player is Black (sign handling)', () => {
  it('a Black blunder lowers Black accuracy, not White', async () => {
    const sans = ['e4', 'e5', 'Nf3', 'Qh4'];
    const f = fens(undefined, sans);
    const t = new Map<string, AnalysisResult>([
      [f[0], { bestmove: 'e2e4', lines: [line(1, ['e2e4'], { cp: 30 }), line(2, ['d2d4'], { cp: 28 })] }],
      [f[1], { bestmove: 'e7e5', lines: [line(1, ['e7e5'], { cp: 30 }), line(2, ['c7c5'], { cp: 35 })] }],
      [f[2], { bestmove: 'g1f3', lines: [line(1, ['g1f3'], { cp: 30 }), line(2, ['b1c3'], { cp: 25 })] }],
      [f[3], { bestmove: 'b8c6', lines: [line(1, ['b8c6'], { cp: 30 }), line(2, ['d7d6'], { cp: 40 })] }],
      [f[4], { bestmove: 'f3h4', lines: [line(1, ['f3h4'], { cp: 900 })] }],
    ]);
    const r = await analyseGame(sans, new TableAnalyzer(t));
    expect(r.plies.map((p) => p.class)).toEqual(['best', 'best', 'best', 'blunder']);
    expect(r.plies[3].color).toBe('b');
    expect(r.plies[3].loss).toBeCloseTo(winPercentFor({ cp: 30 }, 'b') - winPercentFor({ cp: 900 }, 'b'), 9);
    expect(r.black.accuracy!).toBeLessThan(r.white.accuracy!);
    expect(r.white.accuracy!).toBeCloseTo(100, 3);
    expect(r.black.counts.blunder).toBe(1);
  });

  it('a strong Black move that improves Black eval is not penalised', async () => {
    const sans = ['f3', 'e5', 'g4', 'Qh4#'];
    const f = fens(undefined, sans);
    const t = new Map<string, AnalysisResult>([
      [f[3], { bestmove: 'd8h4', lines: [line(1, ['d8h4'], { mate: -1 }), line(2, ['d7d5'], { cp: -200 })] }],
    ]);
    const r = await analyseGame(sans, new TableAnalyzer(t));
    expect(r.plies[3].class).toBe('only');
    expect(r.plies[3].accuracy).toBeCloseTo(100, 3);
    expect(r.evals[4]).toEqual({ cp: -MATE_CP });
  });
});

describe('analyseGame — custom FEN and checkmate end', () => {
  it('custom start FEN with Black to move: move numbers / colours / startFen', async () => {
    const start = 'r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 3 20';
    const r = await analyseGame(['O-O', 'O-O-O', 'Rf2'], new TableAnalyzer(), undefined, { startFen: start });
    expect(r.startFen).toBe(start);
    expect(r.plies.map((p) => [p.moveNumber, p.color])).toEqual([[20, 'b'], [21, 'w'], [21, 'b']]);
    expect(r.evals).toHaveLength(4);
  });

  it('PGN with SetUp/FEN and a mate at the end: the mated position is not sent to the engine', async () => {
    const pgn = '[SetUp "1"]\n[FEN "6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1"]\n\n1. Ra8# 1-0';
    const an = new TableAnalyzer(new Map([['6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1', { bestmove: 'a1a8', lines: [line(1, ['a1a8'], { mate: 1 })] }]]));
    const r = await analyseGame(pgn, an);
    expect(an.calls).toHaveLength(1);
    expect(r.plies[0]).toMatchObject({ class: 'best', san: 'Ra8#' });
    expect(r.whiteWins).toEqual([100, 100]);
    expect(r.white.accuracy).toBeCloseTo(100, 3);
    expect(r.black.accuracy).toBeNull();
  });

  it('stalemate at the end is scored 0 without the engine', async () => {
    const an = new TableAnalyzer();
    const r = await analyseGame(['Qf7'], an, undefined, { startFen: '7k/8/6K1/8/8/8/8/5Q2 w - - 0 1' });
    expect(an.calls).toHaveLength(1);
    expect(r.evals[1]).toEqual({ cp: 0 });
  });

  it('cancellation via signal propagates', async () => {
    const ac = new AbortController();
    const slow: Analyzer = {
      analyse: (_f, o) =>
        new Promise((_, rej) => o?.signal?.addEventListener('abort', () => rej(new Error('cancel')))),
    };
    const p = analyseGame(['e4'], slow, undefined, { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toThrow();
  });
});
