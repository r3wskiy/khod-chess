/**
 * «Фишер» — the boss of the «Вдвоём против Фишера» mode: Stockfish at full strength (no UCI_LimitStrength,
 * Skill Level 20) with ~2.5 s per move and a minimum «theatrical» delay, plus a cheap classification of the
 * team's move (the bot-game badge mechanism: a short multipv-2 analysis of the position before the move —
 * prefetched while the team thinks — and a shorter one after it → review.ts `classifyMove`).
 *
 * Engine queue: the boss move is an un-keyed `bestMove` job (cancellable only through its AbortSignal);
 * the classification analyses use their own keys (`boss-pre`, `boss-post`), so they never cancel or garble
 * other consumers (`live`, `badge`, `review`) and vice versa. All jobs are serial in the engine's queue.
 */
import { Chess } from 'chess.js';
import type { AnalyseOptions, AnalysisResult, BestMoveOptions, Score } from './engine.ts';
import { EngineCancelledError, isCancelled } from './engine.ts';
import { classifyMove, winPercentFor, type MoveClass } from './review.ts';

export type Color = 'w' | 'b';

/** What the boss needs from the engine (the app's `Engine`, or a fake). */
export interface BossEngineLike {
  analyse(fen: string, opts?: AnalyseOptions): Promise<AnalysisResult>;
  bestMove(fen: string, opts?: BestMoveOptions): Promise<string | null>;
  newGame?(): Promise<void>;
}

/** Classification of a team move (null when it could not be computed). */
export interface MoveVerdict {
  cls: MoveClass;
  /** evaluation after the move, White's point of view */
  evalAfter: Score;
  /** win% of the team after the move (0..100) */
  teamWin: number;
  /** evaluation before the move (best line), White's point of view — e.g. «a sacrifice that keeps the eval» */
  evalBefore?: Score;
}

/** Strength of one stage of a persona (round 6: «The Sacrificer» — stage 1 UCI_Elo 2000 / 1.5 s, stage 2 full / 2.5 s). */
export interface BossStage {
  /** UCI_Elo (limited strength); null / undefined = full strength (Skill Level 20) */
  elo?: number | null;
  /** engine time per move, ms */
  movetime: number;
}

/** Options of one boss move. */
export interface BossMoveOptions {
  signal?: AbortSignal;
  /** the boss turn started at (the minimum delay counts from here) */
  startedAt?: number;
  /** persona stage (1, 2): picks `BossOptions.stages[stage]` (default: the boss's own strength) */
  stage?: number;
  /** a longer minimum for this move (e.g. the 2.5 s stage transition); the larger of this and minDelayMs wins */
  minDelayMs?: number;
}

/** The boss as CoopGame / CoopLocal use it (BossPlayer in tests can be any stub). */
export interface BossPlayer {
  /**
   * The boss's move in `fen` (UCI), or null when it has none. Resolves no earlier than
   * `minDelayMs` after `startedAt` (default: the call). Rejects with EngineCancelledError when aborted.
   */
  move(fen: string, opts?: BossMoveOptions): Promise<string | null>;
  /** Classify the move `uci` played in `fenBefore` by the side to move there. Never rejects (null on failure). */
  classify?(fenBefore: string, uci: string, opts?: { signal?: AbortSignal }): Promise<MoveVerdict | null>;
  /** The team is thinking in `fen`: start the analysis `classify` will need (optional). */
  prefetch?(fen: string): void;
  /** A new game starts (clear hash). */
  newGame?(): void;
}

export interface BossOptions {
  /** engine time per move, ms (default 2500) */
  movetime?: number;
  /** minimum time from the request to the published move, ms (default 1200) */
  minDelayMs?: number;
  /** analysis of the position before a team move (default depth 14, 600 ms, multipv 2) */
  pre?: { depth: number; movetime: number };
  /** analysis of the position after a team move (default depth 11, 300 ms) */
  post?: { depth: number; movetime: number };
  /** per-stage strength (round 6); a stage without an entry plays at full strength with `movetime` */
  stages?: Record<number, BossStage>;
  /** injectable clock / sleep (tests) */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const BOSS_DEFAULTS = {
  movetime: 2500,
  minDelayMs: 1200,
  pre: { depth: 14, movetime: 600 },
  post: { depth: 11, movetime: 300 },
} as const;

export const BOSS_KEYS = { pre: 'boss-pre', post: 'boss-post' } as const;

/** UCI options the boss move uses: full strength. */
export const BOSS_STRENGTH: BestMoveOptions = { skill: 20 };

const abortError = () => new EngineCancelledError();
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    if (ms <= 0) return resolve();
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const scoreOf = (r: AnalysisResult): Score => r.lines[0] ?? { cp: 0 };

export class Boss implements BossPlayer {
  readonly movetime: number;
  readonly minDelayMs: number;
  private engine: BossEngineLike;
  private pre: { depth: number; movetime: number };
  private post: { depth: number; movetime: number };
  private now: () => number;
  private sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private stages: Record<number, BossStage>;
  /** prefetched analyses of positions before a team move (by FEN) */
  private cache = new Map<string, Promise<AnalysisResult>>();

  constructor(engine: BossEngineLike, opts: BossOptions = {}) {
    this.engine = engine;
    this.movetime = Math.max(50, opts.movetime ?? BOSS_DEFAULTS.movetime);
    this.minDelayMs = Math.max(0, opts.minDelayMs ?? BOSS_DEFAULTS.minDelayMs);
    this.pre = opts.pre ?? { ...BOSS_DEFAULTS.pre };
    this.post = opts.post ?? { ...BOSS_DEFAULTS.post };
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
    this.stages = { ...(opts.stages ?? {}) };
  }

  /** The engine options of a move at `stage` (full strength unless the stage limits it). */
  strengthOf(stage?: number): BestMoveOptions {
    const st = stage !== undefined ? this.stages[stage] : undefined;
    if (!st) return { ...BOSS_STRENGTH, movetime: this.movetime };
    const movetime = Math.max(50, st.movetime);
    return typeof st.elo === 'number' ? { elo: st.elo, movetime } : { ...BOSS_STRENGTH, movetime };
  }

  async move(fen: string, opts: BossMoveOptions = {}): Promise<string | null> {
    const t0 = opts.startedAt ?? this.now();
    const uci = await this.engine.bestMove(fen, { ...this.strengthOf(opts.stage), signal: opts.signal });
    const wait = Math.max(this.minDelayMs, opts.minDelayMs ?? 0) - (this.now() - t0);
    if (wait > 0) await this.sleep(wait, opts.signal);
    if (opts.signal?.aborted) throw abortError();
    return uci;
  }

  prefetch(fen: string): void {
    void this.before(fen).catch(() => {});
  }

  private before(fen: string): Promise<AnalysisResult> {
    let p = this.cache.get(fen);
    if (!p) {
      p = this.engine.analyse(fen, { depth: this.pre.depth, movetime: this.pre.movetime, multipv: 2, key: BOSS_KEYS.pre });
      if (this.cache.size > 16) this.cache.clear();
      this.cache.set(fen, p);
      p.catch(() => this.cache.delete(fen));
    }
    return p;
  }

  async classify(fenBefore: string, uci: string, opts: { signal?: AbortSignal } = {}): Promise<MoveVerdict | null> {
    try {
      const c = new Chess(fenBefore);
      const color = c.turn() as Color;
      c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      const fenAfter = c.fen();
      let before: AnalysisResult;
      try {
        before = await this.before(fenBefore);
      } catch (e) {
        // the prefetch was superseded (another position took the key) — analyse again
        if (!isCancelled(e)) throw e;
        this.cache.delete(fenBefore);
        before = await this.before(fenBefore);
      }
      if (opts.signal?.aborted) return null;
      let evalAfter: Score;
      if (c.isCheckmate()) evalAfter = { mate: 0, cp: color === 'w' ? 100000 : -100000 };
      else if (c.isDraw()) evalAfter = { cp: 0 };
      else {
        const after = await this.engine.analyse(fenAfter, { depth: this.post.depth, movetime: this.post.movetime, multipv: 1, key: BOSS_KEYS.post, signal: opts.signal });
        evalAfter = scoreOf(after);
      }
      const gap = before.lines.length >= 2 ? winPercentFor(before.lines[0], color) - winPercentFor(before.lines[1], color) : undefined;
      const cls = classifyMove(scoreOf(before), evalAfter, before.bestmove, uci, color, gap);
      return { cls, evalAfter, teamWin: winPercentFor(evalAfter, color), evalBefore: scoreOf(before) };
    } catch {
      return null;
    }
  }

  newGame(): void {
    this.cache.clear();
    void this.engine.newGame?.().catch(() => {});
  }
}

export function createBoss(engine: BossEngineLike, opts?: BossOptions): Boss {
  return new Boss(engine, opts);
}
