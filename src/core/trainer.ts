/**
 * «Мои ошибки»: the player's mistakes/blunders from reviews become puzzles,
 * scheduled with Leitner boxes (1, 3, 7, 14 days).
 */
import type { Score } from './engine.ts';
import type { Color } from './notation.ts';
import { winPercentFor, type GameReview, type MoveClass } from './review.ts';
import { addDays, createStore, dayKey, makeId, readJson, writeJson, type KeyValueStore } from './storage.ts';

/** Interval (days) after a successful solve from box i. */
export const LEITNER_DAYS = [1, 3, 7, 14] as const;
export const LAST_BOX = LEITNER_DAYS.length - 1;
/** Classes that become puzzles. */
export const PUZZLE_CLASSES: MoveClass[] = ['mistake', 'blunder'];
/** A 2nd engine line within this many win% of the best is also accepted as a solution. */
export const ALT_ACCEPT_GAP = 2;

export interface Puzzle {
  id: string;
  /** Position before the mistake; `color` is to move. */
  fen: string;
  color: Color;
  /** Best move (UCI / SAN) */
  best: string;
  bestSan: string;
  /** All UCI moves accepted as a solution (best + near-equal alternatives) */
  accept: string[];
  /** The move actually played in the game */
  played: string;
  playedSan: string;
  class: MoveClass;
  evalBefore: Score;
  evalAfter: Score;
  loss: number;
  moveNumber: number;
  gameId?: string;
  /** 'YYYY-MM-DD' */
  createdAt: string;
  /** Leitner box 0..3 (next interval = LEITNER_DAYS[box]) */
  box: number;
  /** 'YYYY-MM-DD' — due when due <= today */
  due: string;
  attempts: number;
  solvedCount: number;
  lastResult?: 'solved' | 'failed';
  lastReviewed?: string;
}

export interface TrainerStats {
  total: number;
  due: number;
  /** puzzle count per box */
  byBox: number[];
  /** consecutive solved puzzles (серия) */
  streak: number;
  bestStreak: number;
  /** puzzles in the last box that were solved there at least once */
  mastered: number;
}

interface TrainerData {
  puzzles: Puzzle[];
  streak: number;
  bestStreak: number;
}

const KEY = 'trainer.v1';

/** Position part of a FEN (board, side, castling, ep) — move counters are ignored for dedupe. */
export function fenKey(fen: string): string {
  return fen.trim().split(/\s+/).slice(0, 4).join(' ');
}

export class Trainer {
  private store: KeyValueStore;
  private data: TrainerData;

  constructor(store: KeyValueStore = createStore()) {
    this.store = store;
    this.data = readJson<TrainerData>(store, KEY, { puzzles: [], streak: 0, bestStreak: 0 });
    if (!Array.isArray(this.data.puzzles)) this.data = { puzzles: [], streak: 0, bestStreak: 0 };
  }

  /**
   * Turn the player's mistakes/blunders into puzzles. Dedupes by FEN: an existing
   * puzzle for the same position is reset to box 0 and made due today.
   * Returns the number of NEW puzzles.
   */
  addFromReview(review: GameReview, playerColor: Color, opts: { gameId?: string; today?: string } = {}): number {
    const today = opts.today ?? dayKey();
    let added = 0;
    for (const p of review.plies) {
      if (p.color !== playerColor || !PUZZLE_CLASSES.includes(p.class) || !p.best || !p.bestSan) continue;
      const key = fenKey(p.fenBefore);
      const existing = this.data.puzzles.find((x) => fenKey(x.fen) === key);
      if (existing) {
        existing.box = 0;
        if (existing.due > today) existing.due = today;
        continue;
      }
      const accept = [p.best];
      const [l1, l2] = p.lines;
      if (l1 && l2 && l2.pv[0] && l2.pv[0] !== p.uci && !accept.includes(l2.pv[0])) {
        if (winPercentFor(l1, p.color) - winPercentFor(l2, p.color) < ALT_ACCEPT_GAP) accept.push(l2.pv[0]);
      }
      this.data.puzzles.push({
        id: makeId(),
        fen: p.fenBefore,
        color: p.color,
        best: p.best,
        bestSan: p.bestSan,
        accept,
        played: p.uci,
        playedSan: p.san,
        class: p.class,
        evalBefore: p.evalBefore,
        evalAfter: p.evalAfter,
        loss: p.loss,
        moveNumber: p.moveNumber,
        gameId: opts.gameId,
        createdAt: today,
        box: 0,
        due: today,
        attempts: 0,
        solvedCount: 0,
      });
      added++;
    }
    this.save();
    return added;
  }

  all(): Puzzle[] {
    return this.data.puzzles.slice();
  }

  get(id: string): Puzzle | undefined {
    return this.data.puzzles.find((p) => p.id === id);
  }

  /** Puzzles due on `today` (overdue first, then lower box first). */
  due(today: string = dayKey()): Puzzle[] {
    return this.data.puzzles
      .filter((p) => p.due <= today)
      .sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : a.box - b.box));
  }

  /** Does `uci` solve the puzzle? */
  isSolution(puzzle: Puzzle, uci: string): boolean {
    return puzzle.accept.includes(uci);
  }

  /**
   * Record an attempt. Solved → due in LEITNER_DAYS[box] days, box+1 (capped).
   * Failed → box 0, due tomorrow; the streak resets.
   */
  grade(id: string, solved: boolean, today: string = dayKey()): Puzzle {
    const p = this.get(id);
    if (!p) throw new Error(`Задача не найдена: ${id}`);
    p.attempts++;
    p.lastReviewed = today;
    if (solved) {
      p.due = addDays(today, LEITNER_DAYS[p.box]);
      p.box = Math.min(p.box + 1, LAST_BOX);
      p.solvedCount++;
      p.lastResult = 'solved';
      this.data.streak++;
      this.data.bestStreak = Math.max(this.data.bestStreak, this.data.streak);
    } else {
      p.box = 0;
      p.due = addDays(today, LEITNER_DAYS[0]);
      p.lastResult = 'failed';
      this.data.streak = 0;
    }
    this.save();
    return { ...p };
  }

  remove(id: string): void {
    this.data.puzzles = this.data.puzzles.filter((p) => p.id !== id);
    this.save();
  }

  clear(): void {
    this.data = { puzzles: [], streak: 0, bestStreak: 0 };
    this.save();
  }

  stats(today: string = dayKey()): TrainerStats {
    const byBox = LEITNER_DAYS.map(() => 0);
    for (const p of this.data.puzzles) byBox[p.box]++;
    return {
      total: this.data.puzzles.length,
      due: this.due(today).length,
      byBox,
      streak: this.data.streak,
      bestStreak: this.data.bestStreak,
      mastered: this.data.puzzles.filter((p) => p.box === LAST_BOX && p.lastResult === 'solved').length,
    };
  }

  private save(): void {
    writeJson(this.store, KEY, this.data);
  }
}
