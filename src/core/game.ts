/**
 * Game controller around chess.js: a game against the engine at level 1..6.
 * UI-independent; the UI subscribes to events.
 */
import { Chess, DEFAULT_POSITION, type Move, type Square } from 'chess.js';
import { isCancelled, type BestMoveOptions } from './engine.ts';
import type { GameResult } from './history.ts';
import { isUci, moveToUci, parseFen, parsePgn, splitPgnGames, uciToMoveInput, type Color, type ParseResult } from './notation.ts';

export { parseFen, parsePgn } from './notation.ts';

// ----------------------------------------------------------------- levels

export interface LevelSpec {
  level: number;
  /** Approximate playing strength shown to the user */
  elo: number;
  label: string;
  /** Options passed to engine.bestMove */
  engine: BestMoveOptions;
  /** Probability of replacing the engine move with a random legal move (weak levels only) */
  randomMoveChance: number;
}

/**
 * Stockfish 18 lite offers UCI_Elo 1320..3190. Levels below that floor use
 * Skill Level 0 (what engine.bestMove does for elo < 1320) plus a chance of a random move.
 */
export const LEVELS: LevelSpec[] = [
  { level: 1, elo: 800, label: 'Новичок', engine: { elo: 800, movetime: 100 }, randomMoveChance: 0.25 },
  { level: 2, elo: 1100, label: 'Начинающий', engine: { elo: 1100, movetime: 200 }, randomMoveChance: 0.1 },
  { level: 3, elo: 1400, label: 'Любитель', engine: { elo: 1400, movetime: 300 }, randomMoveChance: 0 },
  { level: 4, elo: 1700, label: 'Клубный игрок', engine: { elo: 1700, movetime: 400 }, randomMoveChance: 0 },
  { level: 5, elo: 2000, label: 'Сильный игрок', engine: { elo: 2000, movetime: 600 }, randomMoveChance: 0 },
  { level: 6, elo: 2400, label: 'Мастер', engine: { elo: 2400, movetime: 1000 }, randomMoveChance: 0 },
];

export function levelSpec(level: number): LevelSpec {
  return LEVELS[Math.min(LEVELS.length, Math.max(1, Math.round(level))) - 1];
}

// ----------------------------------------------------------------- types

/** What the controller needs from the engine (Engine satisfies it; tests use a fake). */
export interface MoveProvider {
  bestMove(fen: string, opts?: BestMoveOptions): Promise<string | null>;
  newGame?(): Promise<void>;
}

/** 'timeout' and 'agreement' only occur in online games (core/online.ts). */
export type GameOverReason =
  | 'checkmate'
  | 'stalemate'
  | 'threefold'
  | 'fifty-moves'
  | 'insufficient'
  | 'resign'
  | 'timeout'
  | 'agreement'
  | 'move-limit';

export const REASON_LABELS: Record<GameOverReason, string> = {
  checkmate: 'Мат',
  stalemate: 'Пат',
  threefold: 'Троекратное повторение позиции',
  'fifty-moves': 'Правило 50 ходов',
  insufficient: 'Недостаточно материала',
  resign: 'Сдача',
  timeout: 'Время истекло',
  agreement: 'Ничья по соглашению',
  'move-limit': 'Предел длины партии',
};

export interface GameStatus {
  over: boolean;
  result: GameResult;
  reason?: GameOverReason;
  /** undefined for draws and unfinished games */
  winner?: Color;
}

export type MoveInput = string | { from: string; to: string; promotion?: string };

export interface GameEvents {
  /** A move was made (by the player or the engine). */
  move: { move: Move; by: 'player' | 'engine' };
  /** Plies were taken back. */
  undo: { plies: number };
  /** Engine started / stopped thinking. */
  thinking: boolean;
  gameover: GameStatus;
  newgame: { playerColor: Color; level: number; fen: string };
  /** Any state change (convenient single re-render hook). */
  change: void;
  /** Engine failure (not cancellation). */
  error: Error;
}

export class Emitter<E> {
  private handlers = new Map<keyof E, Set<(payload: never) => void>>();

  on<K extends keyof E>(type: K, fn: (payload: E[K]) => void): () => void {
    let set = this.handlers.get(type);
    if (!set) this.handlers.set(type, (set = new Set()));
    set.add(fn as (payload: never) => void);
    return () => set!.delete(fn as (payload: never) => void);
  }

  emit<K extends keyof E>(type: K, ...payload: E[K] extends void ? [] : [E[K]]): void {
    const set = this.handlers.get(type);
    if (!set) return;
    for (const fn of [...set]) (fn as (p: E[K] | undefined) => void)(payload[0]);
  }
}

export interface NewGameOptions {
  playerColor?: Color;
  level?: number;
  /** Start position (validated; throws Error with a Russian message if invalid) */
  fen?: string;
  /** 'human' = two players on one board (no engine moves). Default 'engine'. */
  opponent?: Opponent;
}

export type Opponent = 'engine' | 'human';

/** Serializable snapshot of an unfinished game (see snapshot()/restore()). */
export interface GameSnapshot {
  startFen: string;
  /** SAN moves from startFen */
  moves: string[];
  playerColor: Color;
  level: number;
  opponent: Opponent;
  hintsUsed: number;
  /** ISO timestamp */
  startedAt: string;
}

// ----------------------------------------------------------------- controller

export class GameController extends Emitter<GameEvents> {
  private chess = new Chess();
  private engine: MoveProvider;
  private rng: () => number;
  private gen = 0;
  private abort: AbortController | null = null;
  private resignedBy: Color | null = null;
  /** side whose clock ran out (bot games with a time control; the clock lives in the UI) */
  private flaggedBy: Color | null = null;
  private thinkingFlag = false;
  private pendingEngine: Promise<void> = Promise.resolve();
  playerColor: Color = 'w';
  level = 3;
  opponent: Opponent = 'engine';
  startFen = DEFAULT_POSITION;
  hintsUsed = 0;
  /** Date the current game started (for PGN headers / history) */
  startedAt = new Date();

  constructor(engine: MoveProvider, opts: { rng?: () => number } = {}) {
    super();
    this.engine = engine;
    this.rng = opts.rng ?? Math.random;
  }

  // ---- state

  fen(): string {
    return this.chess.fen();
  }
  turn(): Color {
    return this.chess.turn();
  }
  history(): Move[] {
    return this.chess.history({ verbose: true });
  }
  lastMove(): Move | undefined {
    const h = this.history();
    return h[h.length - 1];
  }
  isThinking(): boolean {
    return this.thinkingFlag;
  }
  inCheck(): boolean {
    return this.chess.inCheck();
  }
  /** Board as chess.js 8x8 array (rank 8 first). */
  board() {
    return this.chess.board();
  }
  /** Legal moves, optionally from one square (for highlighting). */
  legalMoves(square?: string): Move[] {
    return square
      ? this.chess.moves({ square: square as Square, verbose: true })
      : this.chess.moves({ verbose: true });
  }
  /** Would moving from→to be a promotion (UI should ask for the piece)? */
  isPromotion(from: string, to: string): boolean {
    return this.legalMoves(from).some((m) => m.to === to && !!m.promotion);
  }
  isPlayerTurn(): boolean {
    if (this.status().over || this.thinkingFlag) return false;
    return this.opponent === 'human' || this.chess.turn() === this.playerColor;
  }
  /** Resolves when the engine has answered (or immediately if it is not thinking). */
  whenIdle(): Promise<void> {
    return this.pendingEngine;
  }

  status(): GameStatus {
    const c = this.chess;
    if (this.resignedBy) {
      const winner: Color = this.resignedBy === 'w' ? 'b' : 'w';
      return { over: true, result: winner === 'w' ? '1-0' : '0-1', reason: 'resign', winner };
    }
    if (this.flaggedBy) {
      const winner: Color = this.flaggedBy === 'w' ? 'b' : 'w';
      // a lone king cannot win on time
      if (!hasMatingMaterial(c, winner)) return { over: true, result: '1/2-1/2', reason: 'timeout' };
      return { over: true, result: winner === 'w' ? '1-0' : '0-1', reason: 'timeout', winner };
    }
    if (c.isCheckmate()) {
      const winner: Color = c.turn() === 'w' ? 'b' : 'w';
      return { over: true, result: winner === 'w' ? '1-0' : '0-1', reason: 'checkmate', winner };
    }
    const draw = (reason: GameOverReason): GameStatus => ({ over: true, result: '1/2-1/2', reason });
    if (c.isStalemate()) return draw('stalemate');
    if (c.isInsufficientMaterial()) return draw('insufficient');
    if (c.isThreefoldRepetition()) return draw('threefold');
    if (c.isDrawByFiftyMoves()) return draw('fifty-moves');
    return { over: false, result: '*' };
  }

  // ---- actions

  /** Start a new game. If the engine is to move it plays immediately (the returned promise waits for it). */
  async newGame(opts: NewGameOptions = {}): Promise<void> {
    let fen = DEFAULT_POSITION;
    if (opts.fen) {
      const r = parseFen(opts.fen);
      if (!r.ok) throw new Error(r.error);
      fen = r.value;
    }
    this.cancelEngine();
    this.chess = new Chess(fen);
    this.startFen = fen;
    this.playerColor = opts.playerColor ?? this.playerColor;
    this.level = levelSpec(opts.level ?? this.level).level;
    this.opponent = opts.opponent ?? 'engine';
    this.resignedBy = null;
    this.flaggedBy = null;
    this.hintsUsed = 0;
    this.startedAt = new Date();
    this.emit('newgame', { playerColor: this.playerColor, level: this.level, fen });
    this.emit('change');
    const gen = this.gen;
    try {
      await this.engine.newGame?.();
    } catch {
      /* not fatal */
    }
    // The player may already have moved while `ucinewgame` was pending (its 'move' handler
    // started the engine) — never start a second engine turn.
    if (gen === this.gen && !this.thinkingFlag && this.engineToMove()) await this.startEngineTurn();
  }

  /** Snapshot for persisting an unfinished game across reloads. */
  snapshot(): GameSnapshot {
    return {
      startFen: this.startFen,
      moves: this.history().map((m) => m.san),
      playerColor: this.playerColor,
      level: this.level,
      opponent: this.opponent,
      hintsUsed: this.hintsUsed,
      startedAt: this.startedAt.toISOString(),
    };
  }

  /**
   * Restore a snapshot (throws Error on an invalid one). If the engine is to move it plays
   * (the returned promise waits for it). Emits newgame + change.
   */
  async restore(s: GameSnapshot): Promise<void> {
    const r = parseFen(s.startFen);
    if (!r.ok) throw new Error(r.error);
    const chess = new Chess(r.value);
    for (const san of s.moves) {
      try {
        chess.move(san);
      } catch {
        throw new Error(`Недопустимый ход: ${san}`);
      }
    }
    this.cancelEngine();
    this.chess = chess;
    this.startFen = r.value;
    this.playerColor = s.playerColor === 'b' ? 'b' : 'w';
    this.level = levelSpec(s.level).level;
    this.opponent = s.opponent === 'human' ? 'human' : 'engine';
    this.resignedBy = null;
    this.flaggedBy = null;
    this.hintsUsed = Math.max(0, s.hintsUsed | 0);
    const d = new Date(s.startedAt);
    this.startedAt = isNaN(d.getTime()) ? new Date() : d;
    this.emit('newgame', { playerColor: this.playerColor, level: this.level, fen: this.startFen });
    this.emit('change');
    if (this.engineToMove()) await this.startEngineTurn();
  }

  private engineToMove(): boolean {
    return this.opponent === 'engine' && !this.status().over && this.chess.turn() !== this.playerColor;
  }

  /**
   * Player's move (SAN, UCI or {from,to,promotion}). Returns null if illegal or not the
   * player's turn. The 'move' event fires synchronously; the promise resolves after the engine reply.
   */
  async playerMove(input: MoveInput): Promise<Move | null> {
    if (!this.isPlayerTurn()) return null;
    let move: Move;
    try {
      move = this.chess.move(typeof input === 'string' && isUci(input) ? uciToMoveInput(input) : input);
    } catch {
      return null;
    }
    this.emit('move', { move, by: 'player' });
    this.emit('change');
    if (this.checkGameOver()) return move;
    if (this.opponent === 'human') return move;
    await this.startEngineTurn();
    return move;
  }

  /**
   * Take back the player's last move together with the engine's reply (2 plies).
   * While the engine is thinking, only the player's move is taken back.
   * Returns false when there is nothing of the player's to undo or after resignation.
   */
  undo(): boolean {
    if (this.resignedBy || this.flaggedBy) return false;
    if (this.opponent === 'human') {
      if (!this.chess.undo()) return false;
      this.emit('undo', { plies: 1 });
      this.emit('change');
      return true;
    }
    const hist = this.chess.history({ verbose: true });
    if (!hist.some((m) => m.color === this.playerColor)) return false;
    this.cancelEngine();
    let plies = 0;
    let poppedPlayer = false;
    while (this.chess.history().length > 0) {
      const m = this.chess.undo();
      if (!m) break;
      plies++;
      if (m.color === this.playerColor) poppedPlayer = true;
      if (poppedPlayer && this.chess.turn() === this.playerColor) break;
    }
    this.emit('undo', { plies });
    this.emit('change');
    return plies > 0;
  }

  /** The player resigns (in two-player mode: the side to move resigns). */
  resign(): void {
    if (this.status().over) return;
    this.cancelEngine();
    this.resignedBy = this.opponent === 'human' ? this.chess.turn() : this.playerColor;
    const st = this.status();
    this.emit('gameover', st);
    this.emit('change');
  }

  /** `color`'s clock ran out (the UI keeps the clocks). Ends the game: loss on time, or a draw vs a lone king. */
  flag(color: Color): void {
    if (this.status().over) return;
    this.cancelEngine();
    this.flaggedBy = color;
    const st = this.status();
    this.emit('gameover', st);
    this.emit('change');
  }

  /** Full-strength best move for the player (counts towards hintsUsed). Null if not the player's turn. */
  async hint(movetime = 800): Promise<string | null> {
    if (!this.isPlayerTurn()) return null;
    const gen = this.gen;
    const uci = await this.engine.bestMove(this.chess.fen(), { movetime });
    if (gen !== this.gen) return null;
    if (uci) this.hintsUsed++;
    return uci;
  }

  /** PGN with Seven Tag Roster (+ SetUp/FEN for custom starts, Termination). */
  pgn(): string {
    const c = new Chess(this.startFen);
    for (const m of this.history()) c.move(m.san);
    const st = this.status();
    const spec = levelSpec(this.level);
    const engineName = this.opponent === 'human' ? 'Соперник' : `Stockfish 18 (уровень ${spec.level}, ~${spec.elo})`;
    const d = this.startedAt;
    const date = `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
    c.setHeader('Event', 'Партия с компьютером');
    c.setHeader('Site', 'Ход');
    c.setHeader('Date', date);
    c.setHeader('Round', '-');
    c.setHeader('White', this.playerColor === 'w' ? 'Игрок' : engineName);
    c.setHeader('Black', this.playerColor === 'b' ? 'Игрок' : engineName);
    c.setHeader('Result', st.result);
    if (this.startFen !== DEFAULT_POSITION) {
      c.setHeader('SetUp', '1');
      c.setHeader('FEN', this.startFen);
    }
    if (st.reason) c.setHeader('Termination', REASON_LABELS[st.reason]);
    return c.pgn();
  }

  /** UCI moves of the game (handy for analyseGame). */
  uciMoves(): string[] {
    return this.history().map(moveToUci);
  }

  // ---- internals

  private checkGameOver(): boolean {
    const st = this.status();
    if (st.over) {
      this.emit('gameover', st);
      this.emit('change');
    }
    return st.over;
  }

  private cancelEngine(): void {
    this.gen++;
    this.abort?.abort();
    this.abort = null;
    if (this.thinkingFlag) {
      this.thinkingFlag = false;
      this.emit('thinking', false);
    }
  }

  private startEngineTurn(): Promise<void> {
    this.pendingEngine = this.engineTurn();
    return this.pendingEngine;
  }

  private async engineTurn(): Promise<void> {
    const gen = this.gen;
    const fen = this.chess.fen();
    const spec = levelSpec(this.level);
    const legal = this.chess.moves({ verbose: true });
    if (legal.length === 0) return;
    this.abort = new AbortController();
    this.thinkingFlag = true;
    this.emit('thinking', true);
    let uci: string | null = null;
    try {
      if (spec.randomMoveChance > 0 && this.rng() < spec.randomMoveChance) {
        uci = moveToUci(legal[Math.floor(this.rng() * legal.length)]);
      } else {
        uci = await this.engine.bestMove(fen, { ...spec.engine, signal: this.abort.signal });
      }
    } catch (e) {
      if (gen !== this.gen || isCancelled(e)) return;
      this.emit('error', e instanceof Error ? e : new Error(String(e)));
    }
    if (gen !== this.gen) return;
    this.thinkingFlag = false;
    this.abort = null;
    this.emit('thinking', false);
    let move: Move | null = null;
    if (uci) {
      try {
        move = this.chess.move(uciToMoveInput(uci));
      } catch {
        move = null;
      }
    }
    // Engine failed or returned an illegal move: never leave the player hanging.
    if (!move) move = this.chess.move(legal[Math.floor(this.rng() * legal.length)].san);
    this.emit('move', { move, by: 'engine' });
    this.emit('change');
    this.checkGameOver();
  }
}

/** Does `color` have anything besides the king (i.e. could still mate)? */
function hasMatingMaterial(c: Chess, color: Color): boolean {
  for (const row of c.board()) for (const p of row) if (p && p.color === color && p.type !== 'k') return true;
  return false;
}

/**
 * Import helper for the UI: PGN or FEN text → which kind it is. Text whose first word is a
 * slash-separated placement (even a malformed one) is treated as FEN, so FEN mistakes get FEN messages.
 * For PGN, `pgn` is the text of the (first) game; `notes` lists Russian remarks about corrections.
 */
export function detectImport(
  text: string,
): ParseResult<{ kind: 'pgn'; chess: Chess; pgn: string } | { kind: 'fen'; fen: string }> {
  const t = text.trim();
  if (!t) return { ok: false, error: 'Вставьте PGN или FEN' };
  const first = t.split(/\s+/)[0];
  const looksFen = first.includes('/') && /^[A-Za-z0-9/]+$/.test(first);
  if (looksFen) {
    const r = parseFen(t);
    return r.ok ? { ok: true, value: { kind: 'fen', fen: r.value }, notes: r.notes } : r;
  }
  const r = parsePgn(t);
  if (!r.ok) return r;
  return { ok: true, value: { kind: 'pgn', chess: r.value, pgn: splitPgnGames(t)[0] }, notes: r.notes };
}
