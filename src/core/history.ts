/**
 * Saved games and progress statistics.
 */
import type { Color } from './notation.ts';
import { createStore, makeId, readJson, writeJson, type KeyValueStore } from './storage.ts';

export type GameResult = '1-0' | '0-1' | '1/2-1/2' | '*';
export type Outcome = 'win' | 'loss' | 'draw' | 'unfinished';

export interface SavedGame {
  id: string;
  pgn: string;
  /** ISO timestamp */
  date: string;
  result: GameResult;
  /** Termination reason (see game.ts GameOverReason), if any */
  reason?: string;
  /** Engine level 1..6; undefined for imported games */
  level?: number;
  playerColor: Color;
  /** Player's accuracy 0..100 once reviewed */
  accuracy?: number;
  /** Player's blunder / mistake counts once reviewed */
  blunders?: number;
  mistakes?: number;
  plies?: number;
  /** special modes: 'coop' (вдвоём против Фишера по сети), 'coop-local' (вдвоём за одним устройством),
   *  'stream' / 'stream-local' (вдвоём против стримера, раунд 6) */
  mode?: 'coop' | 'coop-local' | 'stream' | 'stream-local';
}

export type NewGame = Omit<SavedGame, 'id' | 'date'> & { id?: string; date?: string };

export interface LevelStats {
  games: number;
  wins: number;
  losses: number;
  draws: number;
}

export interface HistoryStats {
  games: number;
  wins: number;
  losses: number;
  draws: number;
  /** Reviewed games in chronological order (oldest → newest), last `trendLength` */
  accuracyTrend: { id: string; date: string; accuracy: number }[];
  /** Mean of the whole trend, null if none reviewed */
  avgAccuracy: number | null;
  /** Mean accuracy over the last 5 reviewed games vs the 5 before (for "↑ / ↓") */
  recentAccuracy: number | null;
  previousAccuracy: number | null;
  /** Mean blunders per reviewed game */
  avgBlunders: number | null;
  byLevel: Record<number, LevelStats>;
}

export const MAX_GAMES = 300;
const KEY = 'history.v1';

export function outcomeFor(result: GameResult, color: Color): Outcome {
  if (result === '1/2-1/2') return 'draw';
  if (result === '*') return 'unfinished';
  return (result === '1-0') === (color === 'w') ? 'win' : 'loss';
}

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
}

export class GameHistory {
  private store: KeyValueStore;
  private games: SavedGame[];

  constructor(store: KeyValueStore = createStore()) {
    this.store = store;
    const raw = readJson<SavedGame[]>(store, KEY, []);
    this.games = Array.isArray(raw) ? raw : [];
  }

  /** Save a game; returns the stored record. Oldest games are dropped above MAX_GAMES. */
  add(game: NewGame): SavedGame {
    const rec: SavedGame = { ...game, id: game.id ?? makeId(), date: game.date ?? new Date().toISOString() };
    this.games.push(rec);
    this.games.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    if (this.games.length > MAX_GAMES) this.games = this.games.slice(-MAX_GAMES);
    this.save();
    return { ...rec };
  }

  /** Patch a saved game, e.g. attach accuracy/blunders after the review. */
  update(id: string, patch: Partial<Omit<SavedGame, 'id'>>): SavedGame | undefined {
    const g = this.games.find((x) => x.id === id);
    if (!g) return undefined;
    Object.assign(g, patch);
    this.save();
    return { ...g };
  }

  get(id: string): SavedGame | undefined {
    const g = this.games.find((x) => x.id === id);
    return g && { ...g };
  }

  /** Newest first. */
  list(): SavedGame[] {
    return this.games.slice().reverse();
  }

  remove(id: string): void {
    this.games = this.games.filter((g) => g.id !== id);
    this.save();
  }

  clear(): void {
    this.games = [];
    this.save();
  }

  stats(trendLength = 30): HistoryStats {
    const finished = this.games.filter((g) => g.result !== '*');
    const outcomes = finished.map((g) => outcomeFor(g.result, g.playerColor));
    const reviewed = this.games.filter((g) => typeof g.accuracy === 'number');
    const trend = reviewed.slice(-trendLength).map((g) => ({ id: g.id, date: g.date, accuracy: g.accuracy! }));
    const accs = reviewed.map((g) => g.accuracy!);
    const byLevel: Record<number, LevelStats> = {};
    finished.forEach((g, i) => {
      if (g.level === undefined) return;
      const s = (byLevel[g.level] ??= { games: 0, wins: 0, losses: 0, draws: 0 });
      s.games++;
      const o = outcomes[i];
      if (o === 'win') s.wins++;
      else if (o === 'loss') s.losses++;
      else s.draws++;
    });
    return {
      games: finished.length,
      wins: outcomes.filter((o) => o === 'win').length,
      losses: outcomes.filter((o) => o === 'loss').length,
      draws: outcomes.filter((o) => o === 'draw').length,
      accuracyTrend: trend,
      avgAccuracy: mean(trend.map((t) => t.accuracy)),
      recentAccuracy: mean(accs.slice(-5)),
      previousAccuracy: mean(accs.slice(-10, -5)),
      avgBlunders: mean(reviewed.filter((g) => typeof g.blunders === 'number').map((g) => g.blunders!)),
      byLevel,
    };
  }

  private save(): void {
    writeJson(this.store, KEY, this.games);
  }
}
