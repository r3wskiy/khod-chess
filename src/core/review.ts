/**
 * Game review: win%, move classification, accuracy (lichess formulas) and full-game analysis.
 * Everything except analyseGame() is pure.
 */
import { Chess, type Move } from 'chess.js';
import { MATE_CP, type AnalyseOptions, type AnalysisResult, type PvLine, type Score } from './engine.ts';
import { isUci, moveToUci, parsePgn, uciToMoveInput, uciToSan, type Color } from './notation.ts';

export type MoveClass = 'best' | 'only' | 'excellent' | 'good' | 'inaccuracy' | 'mistake' | 'blunder';

export const MOVE_CLASSES: MoveClass[] = ['only', 'best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder'];

export const CLASS_LABELS: Record<MoveClass, string> = {
  only: 'Единственный',
  best: 'Лучший',
  excellent: 'Отличный',
  good: 'Хороший',
  inaccuracy: 'Неточность',
  mistake: 'Ошибка',
  blunder: 'Зевок',
};

/** Win% gap between best and 2nd-best line (mover's POV) at which the best move counts as «Единственный». */
export const ONLY_MOVE_GAP = 15;

// ----------------------------------------------------------------- win% / accuracy

/** Winning chances for WHITE, 0..100. Mate = 100 / 0. */
export function winPercent(score: Score): number {
  if (score.mate !== undefined && score.mate !== 0) return score.mate > 0 ? 100 : 0;
  const cp = score.cp ?? 0;
  if (cp >= MATE_CP) return 100;
  if (cp <= -MATE_CP) return 0;
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

/** Winning chances for the given side. */
export function winPercentFor(score: Score, color: Color): number {
  const w = winPercent(score);
  return color === 'w' ? w : 100 - w;
}

/** Loss of winning chances (≥ 0) for the side that moved. */
export function winLoss(evalBefore: Score, evalAfter: Score, sideToMove: Color): number {
  return Math.max(0, winPercentFor(evalBefore, sideToMove) - winPercentFor(evalAfter, sideToMove));
}

/** Per-move accuracy (lichess): 103.1668·e^(−0.04354·loss) − 3.1669, clamped to 0..100. */
export function moveAccuracy(loss: number): number {
  const a = 103.1668 * Math.exp(-0.04354 * Math.max(0, loss)) - 3.1669;
  return Math.min(100, Math.max(0, a));
}

/**
 * Game accuracy as on lichess: average of the volatility-weighted mean and the
 * harmonic mean of move accuracies. Without weights → plain weights of 1.
 * Returns null for an empty list.
 */
export function gameAccuracy(accuracies: number[], weights?: number[]): number | null {
  if (accuracies.length === 0) return null;
  const w = weights ?? accuracies.map(() => 1);
  let ws = 0;
  let wsum = 0;
  let inv = 0;
  accuracies.forEach((a, i) => {
    ws += a * w[i];
    wsum += w[i];
    inv += 1 / Math.max(a, 1);
  });
  const weighted = ws / wsum;
  const harmonic = accuracies.length / inv;
  return (weighted + harmonic) / 2;
}

/**
 * lichess volatility weights: one weight per move, = std-dev of white win% in a
 * sliding window, clamped to [0.5, 12]. `whiteWins` has one entry per position (plies + 1).
 */
export function volatilityWeights(whiteWins: number[]): number[] {
  const moves = whiteWins.length - 1;
  if (moves <= 0) return [];
  const size = Math.min(8, Math.max(2, Math.floor(whiteWins.length / 10)));
  const windows: number[][] = [];
  const first = whiteWins.slice(0, size);
  for (let i = 0; i < Math.min(size, whiteWins.length) - 2; i++) windows.push(first);
  if (whiteWins.length <= size) windows.push(whiteWins.slice());
  else for (let i = 0; i + size <= whiteWins.length; i++) windows.push(whiteWins.slice(i, i + size));
  const weights = windows.map((xs) => {
    const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / xs.length);
    return Math.min(12, Math.max(0.5, sd));
  });
  // Normalise length to exactly one weight per move.
  while (weights.length < moves) weights.push(weights[weights.length - 1] ?? 1);
  return weights.slice(0, moves);
}

/**
 * Classify a move by the loss of winning chances of the side that moved.
 * - played = best → «Лучший», or «Единственный» when best beats the 2nd line by ≥ 15 win%.
 * - otherwise loss < 2 Отличный, < 5 Хороший, < 10 Неточность, < 20 Ошибка, ≥ 20 Зевок.
 */
export function classifyMove(
  evalBefore: Score,
  evalAfter: Score,
  bestMoveUci: string | null,
  playedUci: string,
  sideToMove: Color,
  secondBestGap?: number,
): MoveClass {
  if (bestMoveUci && bestMoveUci === playedUci) {
    return secondBestGap !== undefined && secondBestGap >= ONLY_MOVE_GAP ? 'only' : 'best';
  }
  const loss = winLoss(evalBefore, evalAfter, sideToMove);
  if (loss < 2) return 'excellent';
  if (loss < 5) return 'good';
  if (loss < 10) return 'inaccuracy';
  if (loss < 20) return 'mistake';
  return 'blunder';
}

/** "+0.35", "−1.20", "#3", "#−2", "1-0"/"0-1" for an already-mated position. */
export function formatScore(score: Score): string {
  if (score.mate !== undefined && score.mate !== 0) return score.mate > 0 ? `#${score.mate}` : `#−${-score.mate}`;
  const cp = score.cp ?? 0;
  if (cp >= MATE_CP) return '1-0';
  if (cp <= -MATE_CP) return '0-1';
  const v = (cp / 100).toFixed(2);
  return cp > 0 ? `+${v}` : cp < 0 ? `−${v.slice(1)}` : '0.00';
}

// ----------------------------------------------------------------- full-game analysis

/** Anything that can analyse a position (the Engine, or a fake in tests). */
export interface Analyzer {
  analyse(fen: string, opts?: AnalyseOptions): Promise<AnalysisResult>;
}

export interface ReviewPly {
  /** 1-based half-move index */
  ply: number;
  moveNumber: number;
  color: Color;
  san: string;
  uci: string;
  fenBefore: string;
  fenAfter: string;
  /** White-POV scores */
  evalBefore: Score;
  evalAfter: Score;
  /** Best move (UCI) in fenBefore, null if unknown */
  best: string | null;
  bestSan: string | null;
  /** Engine lines in fenBefore (≤ multipv), White POV */
  lines: PvLine[];
  /** best − 2nd best win% for the mover; undefined with < 2 legal moves */
  secondBestGap?: number;
  /** loss of win% for the mover (0 for the best move) */
  loss: number;
  class: MoveClass;
  accuracy: number;
}

export interface SideSummary {
  accuracy: number | null;
  counts: Record<MoveClass, number>;
}

export interface GameReview {
  startFen: string;
  headers: Record<string, string>;
  plies: ReviewPly[];
  /** White-POV score for every position (plies.length + 1) — for the eval graph */
  evals: Score[];
  /** White win% for every position */
  whiteWins: number[];
  white: SideSummary;
  black: SideSummary;
}

export interface AnalyseGameOptions {
  depth?: number;
  multipv?: number;
  signal?: AbortSignal;
  /** Start position when `input` is a move list. */
  startFen?: string;
}

export type ReviewProgress = (done: number, total: number) => void;

function emptyCounts(): Record<MoveClass, number> {
  return { only: 0, best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 };
}

/** Replays the input and returns the start FEN, headers and verbose moves. Throws Error with a Russian message. */
export function loadGameInput(input: string | string[], startFen?: string) {
  let chess: Chess;
  if (typeof input === 'string') {
    const r = parsePgn(input);
    if (!r.ok) throw new Error(r.error);
    chess = r.value;
  } else {
    chess = new Chess(startFen);
    for (const m of input) {
      try {
        chess.move(isUci(m) ? uciToMoveInput(m) : m);
      } catch {
        throw new Error(`Недопустимый ход: ${m}`);
      }
    }
  }
  const headers = chess.getHeaders();
  const moves: Move[] = chess.history({ verbose: true });
  const start = moves.length ? moves[0].before : chess.fen();
  return { startFen: start, headers, moves };
}

/** Static evaluation for positions without legal moves; null if the engine is needed. */
function terminalScore(chess: Chess): Score | null {
  if (chess.isCheckmate()) return { cp: chess.turn() === 'w' ? -MATE_CP : MATE_CP };
  if (chess.isStalemate()) return { cp: 0 };
  return null;
}

/**
 * Analyse every position of a game (depth ~12, multipv 2) and classify each move.
 * `onProgress(done, total)` is called after each analysed position.
 * Engine jobs use key 'review' so they do not cancel / get cancelled by the live analysis.
 */
export async function analyseGame(
  input: string | string[],
  engine: Analyzer,
  onProgress?: ReviewProgress,
  opts: AnalyseGameOptions = {},
): Promise<GameReview> {
  const { startFen, headers, moves } = loadGameInput(input, opts.startFen);
  const depth = opts.depth ?? 12;
  const multipv = opts.multipv ?? 2;
  const fens = [startFen, ...moves.map((m) => m.after)];
  const total = fens.length;

  const results: { score: Score; lines: PvLine[]; best: string | null }[] = [];
  const replay = new Chess(startFen);
  for (let i = 0; i < fens.length; i++) {
    if (i > 0) replay.move(moves[i - 1].san);
    const term = terminalScore(replay);
    if (term) {
      results.push({ score: term, lines: [], best: null });
    } else {
      const r = await engine.analyse(fens[i], { depth, multipv, key: 'review', signal: opts.signal });
      const top = r.lines[0];
      results.push({
        score: top ? { cp: top.cp, mate: top.mate } : { cp: 0 },
        lines: r.lines,
        best: r.bestmove ?? top?.pv[0] ?? null,
      });
    }
    onProgress?.(i + 1, total);
  }

  const plies: ReviewPly[] = moves.map((m, i) => {
    const color = m.color as Color;
    const before = results[i];
    const after = results[i + 1];
    const uci = moveToUci(m);
    const gap =
      before.lines.length >= 2
        ? winPercentFor(before.lines[0], color) - winPercentFor(before.lines[1], color)
        : undefined;
    const cls = classifyMove(before.score, after.score, before.best, uci, color, gap);
    const loss = cls === 'best' || cls === 'only' ? 0 : winLoss(before.score, after.score, color);
    return {
      ply: i + 1,
      moveNumber: Number(m.before.split(' ')[5] ?? 1),
      color,
      san: m.san,
      uci,
      fenBefore: m.before,
      fenAfter: m.after,
      evalBefore: before.score,
      evalAfter: after.score,
      best: before.best,
      bestSan: before.best ? uciToSan(m.before, before.best) : null,
      lines: before.lines,
      secondBestGap: gap,
      loss,
      class: cls,
      accuracy: moveAccuracy(loss),
    };
  });

  const evals = results.map((r) => r.score);
  const whiteWins = evals.map(winPercent);
  const weights = volatilityWeights(whiteWins);
  const side = (c: Color): SideSummary => {
    const idx = plies.map((p, i) => (p.color === c ? i : -1)).filter((i) => i >= 0);
    const counts = emptyCounts();
    for (const i of idx) counts[plies[i].class]++;
    return {
      accuracy: gameAccuracy(
        idx.map((i) => plies[i].accuracy),
        idx.map((i) => weights[i]),
      ),
      counts,
    };
  };

  return { startFen, headers, plies, evals, whiteWins, white: side('w'), black: side('b') };
}
