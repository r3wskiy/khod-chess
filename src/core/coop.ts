/**
 * «Вдвоём против Фишера»: two humans (host + guest) play one colour against the boss engine.
 *
 * Network model — the same as OnlineGame (online.ts): presence only, absolute state (every client publishes
 * its whole game in its own presence, ≤ 4 KiB, on every change + heartbeat), identity from platform-stamped
 * `peer`/`by` plus the per-game seat hash chain (seat.ts) for reloads. Room `f-<code>` (never mixes with
 * ordinary online games in `g-<code>`).
 *
 * Rules
 * - The host picks the team colour (w / b / random) for game 0; it alternates on every rematch, and so does
 *   who opens: team plies alternate host, guest, host… in even games and guest, host… in odd games.
 * - Boss plies are produced by the *engine holder* — the host (it runs the engine). Everyone else only checks
 *   legality. A peer's move list is accepted only if it extends ours and every new ply is either a boss ply
 *   of an engine holder or a team ply of that peer's own turn slot (`authorOf`).
 * - Seat migration (epochs): when the partner has been gone ≥ `takeoverMs`, the remaining player may claim
 *   the game alone (`takeOver()`, or automatically with `autoTakeover`): an epoch entry {at, eng, solo} —
 *   from ply `at` all team plies are the claimant's and the boss plies are computed by the claimant (a guest
 *   takes over the engine). When the partner comes back and has adopted the claim, the claimant publishes a
 *   resume entry (duo again, engine back to the host). Two claims made at once during a network partition
 *   conflict at the same index: the host's entry wins, the loser rolls back to the common prefix and adopts
 *   the winner's list. Only the author of an entry can add it (claim: the claimant; resume: the solo holder).
 * - Taunts: the engine holder classifies each team move (boss.ts), picks a line id from the catalogue (no
 *   immediate repeat) and publishes it, so every client shows the same line.
 *
 * `CoopLocal` (bottom): the same rules on one device without a network («Игрок 1» / «Игрок 2»).
 */
import { Chess } from 'chess.js';
import type { BossPlayer, MoveVerdict } from './boss.ts';
import { isCancelled } from './engine.ts';
import { Emitter, type GameOverReason } from './game.ts';
import type { GameHistory } from './history.ts';
import { pgnTagValue } from './notation.ts';
import {
  bindSeat,
  cleanName,
  computeResult,
  decodeMoves,
  encodeMoves,
  generateCode,
  ID_RE,
  isInt,
  isLegalLine,
  isPrefix,
  matchSeat,
  MAX_PLIES,
  normalizeCode,
  OID_RE,
  randomId,
  replay,
  safe,
  secureRandom,
  UCI_RE,
  utf8Bytes,
  validSeat,
  type EndedResult,
  type NamedRoom,
  type OnlineResult,
  type RoomPeer,
  type RoomTransport,
  type SeatBinding,
  type SideInfo,
} from './online.ts';
import type { MoveClass } from './review.ts';
import { CHAIN_LEN, chainLink, isLaterLink, LINK_RE, newSecret } from './seat.ts';
import { createMemoryStore, readJson, writeJson, type KeyValueStore } from './storage.ts';

export type Color = 'w' | 'b';
export type Seat = 'host' | 'guest';
export type CoopRole = Seat | 'spectator';
/** who made a ply */
export type Author = Seat | 'boss';

export const coopRoomName = (code: string) => 'f-' + code;
export const BOSS_NAME = 'Фишер';
/** PGN tag of the boss = design/fischer.ts FISCHER_PROFILE.pgnName («имя движка оставить честным»). */
export const BOSS_PGN_NAME = 'Stockfish 18 («Бобби Фишер», полная сила)';
export const LOCAL_NAMES: [string, string] = ['Игрок 1', 'Игрок 2'];

const moverOf = (ply: number): Color => (ply % 2 === 0 ? 'w' : 'b');
const other = (c: Color): Color => (c === 'w' ? 'b' : 'w');
const isColor = (x: unknown): x is Color => x === 'w' || x === 'b';

// ------------------------------------------------------------ rules (pure, shared by CoopGame and CoopLocal)

/** Team colour in game `game` given the colour in game 0 (alternates on rematches). */
export const teamColorOf = (tc0: Color, game: number): Color => (game % 2 === 0 ? tc0 : other(tc0));
/** Is ply `ply` (0-based index into the move list) a boss ply? */
export const isBossPly = (ply: number, teamColor: Color) => moverOf(ply) !== teamColor;
/** Whose turn slot team ply `ply` is (duo): host opens even games, guest opens odd ones. */
export function teamSeat(ply: number, game: number): Seat {
  return (Math.floor(ply / 2) + game) % 2 === 0 ? 'host' : 'guest';
}

/** Seat-migration epoch: from ply `at`, boss plies are computed by `eng`, and team plies belong to `solo` (null = duo). */
export interface Epoch {
  at: number;
  eng: Seat;
  solo: Seat | null;
}
export const BASE_EPOCH: Epoch = { at: 0, eng: 'host', solo: null };
export const MAX_EPOCHS = 8;

export function epochAt(epochs: readonly Epoch[], ply: number): Epoch {
  let e = BASE_EPOCH;
  for (const x of epochs) if (x.at <= ply) e = x;
  return e;
}
/** Who may publish ply `ply`. */
export function authorOf(ply: number, teamColor: Color, game: number, epochs: readonly Epoch[]): Author {
  const e = epochAt(epochs, ply);
  if (isBossPly(ply, teamColor)) return e.eng;
  return e.solo ?? teamSeat(ply, game);
}
/** The seat entitled to add epoch entry `k` (claim: the claimant; resume: the solo holder before it). */
export function epochAuthor(epochs: readonly Epoch[], k: number): Seat {
  const e = epochs[k];
  if (e.solo) return e.solo;
  const prev = k > 0 ? epochs[k - 1] : BASE_EPOCH;
  return prev.solo ?? 'host';
}
/** Structural validity: claims only from duo (eng = claimant), resumes only from solo (engine back to the host), `at` non-decreasing. */
export function validEpochs(epochs: readonly Epoch[]): boolean {
  if (epochs.length > MAX_EPOCHS) return false;
  let prev = BASE_EPOCH;
  for (const e of epochs) {
    if (!isInt(e.at, 0, MAX_PLIES) || e.at < prev.at) return false;
    if (e.solo) {
      if (prev.solo !== null || e.eng !== e.solo) return false;
    } else if (prev.solo === null || e.eng !== 'host') return false;
    prev = e;
  }
  return true;
}
const sameEpoch = (a: Epoch, b: Epoch) => a.at === b.at && a.eng === b.eng && a.solo === b.solo;
function commonEpochs(a: readonly Epoch[], b: readonly Epoch[]): number {
  let k = 0;
  while (k < a.length && k < b.length && sameEpoch(a[k], b[k])) k++;
  return k;
}
function commonPrefix(a: readonly string[], b: readonly string[]): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/** Result of a coop game: chess end, team resignation (the boss never resigns), move limit. */
export function coopResult(moves: readonly string[], teamColor: Color, resignPly: number | null, position?: Chess): EndedResult | null {
  const team: SideInfo = { resign: resignPly, flag: null, drawOffer: null, drawAccept: null };
  const none: SideInfo = { resign: null, flag: null, drawOffer: null, drawAccept: null };
  return computeResult(moves, teamColor === 'w' ? team : none, teamColor === 'w' ? none : team, position);
}

// ------------------------------------------------------------ taunts

export type GamePhase = 'opening' | 'middlegame' | 'endgame';
/**
 * What happened. Team moves: `move` (ordinary, see moveClass), `check` (the team checks the boss), `queen`
 * (the team took the boss's queen), `castle`, `winning` / `losing` (team win% crossed 70 % up / 20 % down).
 * `slow` — the player to move has been thinking > 30 s. `start` — both players are here (once per game).
 * Ends: `win` (team won), `loss` (boss mated the team), `resign` (team resigned), `draw`.
 */
export type TauntEvent = 'start' | 'move' | 'check' | 'queen' | 'castle' | 'winning' | 'losing' | 'slow' | 'win' | 'loss' | 'resign' | 'draw';
export const TAUNT_EVENTS: TauntEvent[] = ['start', 'move', 'check', 'queen', 'castle', 'winning', 'losing', 'slow', 'win', 'loss', 'resign', 'draw'];

export interface TauntContext {
  event: TauntEvent;
  /** classification of the team move this reacts to (null when unknown / not a move event) */
  moveClass: MoveClass | null;
  phase: GamePhase;
  names: { host: string; guest: string; /** the team member who made the move / is thinking (null otherwise) */ mover: string | null };
  teamColor: Color;
  /** plies played */
  ply: number;
  game: number;
  /** the line shown last (excluded by the picker) */
  lastId: string | null;
  /** the last ≤ 5 lines of this game, oldest first (for a catalogue that avoids recent repeats) */
  recentIds: string[];
  /** the last ≤ 32 lines of this game with the ply they were said at, oldest first (persisted: survives reloads and
   *  engine hand-overs — e.g. for «a quote at most once per N plies») */
  said?: readonly SaidLine[];
}
export interface SaidLine {
  id: string;
  ply: number;
  event: TauntEvent;
}
export const SAID_MAX = 32;
/** Team-move reaction events (said by the engine holder at the start of the boss turn, `ply` = the boss's ply). */
export const REACTION_EVENTS: readonly TauntEvent[] = ['move', 'check', 'queen', 'castle', 'winning', 'losing'];
/** DESIGN: «team_winning / team_losing … не чаще раза в 10 ходов». */
export const SWING_GAP_PLIES = 20;
const cleanSaid = (x: unknown): SaidLine[] =>
  Array.isArray(x)
    ? x
        .filter((e): e is SaidLine => !!e && typeof e.id === 'string' && Number.isInteger(e.ply) && (TAUNT_EVENTS as string[]).includes(e.event))
        .map((e) => ({ id: e.id, ply: e.ply, event: e.event }))
        .slice(-SAID_MAX)
    : [];
const addSaid = (log: SaidLine[], t: { id: string; ply: number; event: TauntEvent }): SaidLine[] =>
  [...log, { id: t.id, ply: t.ply, event: t.event }].slice(-SAID_MAX);
/** Ply of the last winning/losing line in the log (null = none). */
const lastSwingPly = (log: readonly SaidLine[]): number | null => {
  for (let i = log.length - 1; i >= 0; i--) if (log[i].event === 'winning' || log[i].event === 'losing') return log[i].ply;
  return null;
};
/** The persona's catalogue (design/fischer.ts): candidate line ids for a situation (null / [] = stay silent). */
export type TauntCatalogue = (ctx: TauntContext) => string | readonly string[] | null | undefined;

export const TAUNT_ID_RE = /^[a-z0-9][a-z0-9_.-]{0,31}$/i;
export interface Taunt {
  /** sequence number within the game (1, 2, …) */
  q: number;
  /** plies played when it was said */
  ply: number;
  id: string;
  event: TauntEvent;
  moveClass: MoveClass | null;
}

/** Pick a line: candidates from the catalogue minus the last one; null if nothing is left. */
export function pickTaunt(catalogue: TauntCatalogue | undefined, ctx: TauntContext, random: () => number = Math.random): string | null {
  if (!catalogue) return null;
  let raw: unknown;
  try {
    raw = catalogue(ctx);
  } catch {
    return null;
  }
  const list = (typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : []).filter(
    (x): x is string => typeof x === 'string' && TAUNT_ID_RE.test(x) && x !== ctx.lastId,
  );
  if (!list.length) return null;
  return list[Math.min(list.length - 1, Math.floor(random() * list.length))];
}

const PIECE_VALUE: Record<string, number> = { p: 0, n: 3, b: 3, r: 5, q: 9, k: 0 };
/** opening: ≤ 10 full moves with most material; endgame: ≤ 26 points of non-pawn material on the board. */
export function phaseOf(c: Chess): GamePhase {
  let material = 0;
  for (const row of c.board()) for (const p of row) if (p) material += PIECE_VALUE[p.type];
  if (material <= 26) return 'endgame';
  if (c.history().length < 20 && c.moveNumber() <= 10) return 'opening';
  return 'middlegame';
}

const WIN_UP = 70;
const WIN_DOWN = 20;
/** The event for a team move (`c` = position after it, `mv` = chess.js move, `verdict` from the boss). */
export function teamMoveEvent(
  mv: { flags: string; captured?: string; san: string },
  verdict: MoveVerdict | null,
  trend: { state: 'even' | 'up' | 'down' },
  /** plies played now and the ply of the last swing line: a swing at most once per SWING_GAP_PLIES */
  gap?: { ply: number; lastSwing: number | null },
): TauntEvent {
  let swing: TauntEvent | null = null;
  if (verdict) {
    if (verdict.teamWin >= WIN_UP && trend.state !== 'up') swing = 'winning';
    else if (verdict.teamWin <= WIN_DOWN && trend.state !== 'down') swing = 'losing';
    if (swing && gap && gap.lastSwing !== null && gap.ply - gap.lastSwing < SWING_GAP_PLIES) swing = null;
    trend.state = verdict.teamWin >= WIN_UP ? 'up' : verdict.teamWin <= WIN_DOWN ? 'down' : trend.state === 'up' && verdict.teamWin < 55 ? 'even' : trend.state === 'down' && verdict.teamWin > 35 ? 'even' : trend.state;
  }
  if (mv.san.includes('+')) return 'check';
  if (mv.captured === 'q') return 'queen';
  if (mv.flags.includes('k') || mv.flags.includes('q')) return 'castle';
  return swing ?? 'move';
}
export function endEvent(r: OnlineResult, teamColor: Color): TauntEvent {
  if (!r.winner) return 'draw';
  if (r.winner === teamColor) return 'win';
  return r.reason === 'resign' ? 'resign' : 'loss';
}

/** PGN of a coop game (team names joined by « и »). */
export function coopPgn(o: { moves: readonly string[]; teamColor: Color; team: string[]; /** PGN tag of the boss (default BOSS_PGN_NAME) */ bossName?: string; result: OnlineResult | null; game?: number; event?: string }): string {
  const c = new Chess();
  for (const u of o.moves) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  const d = new Date();
  c.setHeader('Event', pgnTagValue(o.event ?? 'Вдвоём против Фишера'));
  c.setHeader('Site', 'Ход');
  c.setHeader('Date', `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`);
  c.setHeader('Round', String((o.game ?? 0) + 1));
  const team = pgnTagValue(o.team.filter(Boolean).join(' и ') || 'Команда');
  const boss = pgnTagValue(o.bossName ?? BOSS_PGN_NAME);
  c.setHeader('White', o.teamColor === 'w' ? team : boss);
  c.setHeader('Black', o.teamColor === 'b' ? team : boss);
  c.setHeader('Result', o.result?.result ?? '*');
  if (o.result) c.setHeader('Termination', REASON_RU[o.result.reason] ?? o.result.reason);
  return c.pgn();
}
const REASON_RU: Partial<Record<GameOverReason, string>> = {
  checkmate: 'Мат',
  stalemate: 'Пат',
  threefold: 'Троекратное повторение',
  'fifty-moves': 'Правило 50 ходов',
  insufficient: 'Недостаточно материала',
  resign: 'Сдача',
  'move-limit': 'Предел длины партии',
};

// ------------------------------------------------------------ presence

export interface CoopPresence {
  v: 'c1';
  role: CoopRole;
  cid: string;
  sid: string;
  since: number;
  name: string;
  game: number;
  /** host: team colour in game 0 */
  tc0: Color | null;
  moves: string[];
  seq: number;
  hb: number;
  /** bound partner's cid (hint) and platform identity ('u:<by>' / 'p:<peer>') — spectators follow it */
  opp: string | null;
  oid: string | null;
  ki: number | null;
  kv: string | null;
  /** ply at which this player resigned for the team */
  resign: number | null;
  /** game number after which this player wants a rematch */
  rematch: number | null;
  /** seat-migration epochs of the current game */
  ep: Epoch[];
  /** last taunt of the current game (engine holders publish it) */
  tn: Taunt | null;
  /** engine holder: ply the boss is thinking at */
  th: number | null;
}

export const COOP_MAX_PRESENCE_BYTES = 4096;
const SEATS: Seat[] = ['host', 'guest'];
const MOVE_CLASSES_SET = new Set<string>(['only', 'best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder']);

/** Untrusted presence → CoopPresence or null. */
export function parseCoopPresence(raw: unknown): CoopPresence | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let json: string;
  try {
    json = JSON.stringify(raw);
  } catch {
    return null;
  }
  if (json.length > COOP_MAX_PRESENCE_BYTES || utf8Bytes(json) > COOP_MAX_PRESENCE_BYTES) return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 'c1') return null;
  if (r.role !== 'host' && r.role !== 'guest' && r.role !== 'spectator') return null;
  if (typeof r.cid !== 'string' || !ID_RE.test(r.cid)) return null;
  if (typeof r.sid !== 'string' || !ID_RE.test(r.sid)) return null;
  if (!isInt(r.seq) || !isInt(r.game, 0, 100000) || !isInt(r.since)) return null;
  let moves: unknown[] = [];
  if (r.mv !== undefined) {
    const d = typeof r.mv === 'string' ? decodeMoves(r.mv) : null;
    if (!d) return null;
    moves = d;
  }
  if (moves.length > MAX_PLIES) return null;
  for (const m of moves) if (typeof m !== 'string' || !UCI_RE.test(m)) return null;
  let ep: Epoch[] = [];
  if (r.ep !== undefined) {
    if (!Array.isArray(r.ep) || r.ep.length > MAX_EPOCHS) return null;
    for (const x of r.ep) {
      if (!Array.isArray(x) || x.length !== 3 || !isInt(x[0], 0, MAX_PLIES) || !isInt(x[1], 0, 1) || !isInt(x[2], 0, 2)) return null;
      ep.push({ at: x[0], eng: SEATS[x[1]], solo: x[2] === 0 ? null : SEATS[x[2] - 1] });
    }
    if (!validEpochs(ep)) ep = [];
  }
  let tn: Taunt | null = null;
  if (r.tn && typeof r.tn === 'object' && !Array.isArray(r.tn)) {
    const t = r.tn as Record<string, unknown>;
    if (isInt(t.q, 1, 1_000_000) && isInt(t.p, 0, MAX_PLIES) && typeof t.id === 'string' && TAUNT_ID_RE.test(t.id) && TAUNT_EVENTS.includes(t.e as TauntEvent))
      tn = { q: t.q, ply: t.p, id: t.id, event: t.e as TauntEvent, moveClass: typeof t.c === 'string' && MOVE_CLASSES_SET.has(t.c) ? (t.c as MoveClass) : null };
  }
  const ki = isInt(r.ki, 0, CHAIN_LEN - 1) ? r.ki : null;
  const kv = typeof r.kv === 'string' && LINK_RE.test(r.kv) ? r.kv : null;
  const link = ki !== null && kv !== null;
  return {
    v: 'c1',
    role: r.role,
    cid: r.cid,
    sid: r.sid,
    since: r.since,
    name: typeof r.name === 'string' ? cleanName(r.name) : '',
    game: r.game,
    tc0: isColor(r.tc0) ? r.tc0 : null,
    moves: moves as string[],
    seq: r.seq,
    hb: isInt(r.hb) ? r.hb : 0,
    opp: typeof r.opp === 'string' && ID_RE.test(r.opp) ? r.opp : null,
    oid: typeof r.oid === 'string' && OID_RE.test(r.oid) ? r.oid : null,
    ki: link ? ki : null,
    kv: link ? kv : null,
    resign: isInt(r.resign, 0, MAX_PLIES) ? r.resign : null,
    rematch: isInt(r.rematch, 0, 100000) ? r.rematch : null,
    ep,
    tn,
    th: isInt(r.th, 0, MAX_PLIES) ? r.th : null,
  };
}

/** CoopPresence → wire form (packed moves and epochs). */
export function wireCoopPresence(p: CoopPresence): Record<string, unknown> {
  const { moves, ep, tn, ...rest } = p;
  const out: Record<string, unknown> = { ...rest, mv: encodeMoves(moves) };
  // Transports MERGE presence patches, so a cleared game-scoped key must go out as an explicit [] / null:
  // an omitted key would keep its value from the previous game (BUG-042: stale takeover/taunt in a rematch).
  out.ep = ep.map((e) => [e.at, SEATS.indexOf(e.eng), e.solo ? SEATS.indexOf(e.solo) + 1 : 0]);
  out.tn = tn ? { q: tn.q, p: tn.ply, id: tn.id, e: tn.event, ...(tn.moveClass ? { c: tn.moveClass } : {}) } : null;
  return out;
}

// ------------------------------------------------------------ CoopGame

export type CoopStatus =
  | 'connecting'
  /** the partner has not come yet */
  | 'waiting'
  | 'playing'
  /** the partner is gone for > disconnectMs */
  | 'partner-away'
  /** guest: the boss is to move and its engine holder (the host) is gone */
  | 'boss-waiting'
  | 'offline'
  | 'over'
  | 'left';

export const COOP_STATUS_LABELS: Record<CoopStatus, string> = {
  connecting: 'Подключение…',
  waiting: 'Ждём второго игрока',
  playing: 'Партия идёт',
  'partner-away': 'Напарник отключился',
  'boss-waiting': 'Фишер ждёт хозяина партии',
  offline: 'Нет связи',
  over: 'Партия окончена',
  left: 'Вы вышли из партии',
};

export interface CoopTurn {
  /** plies played */
  ply: number;
  kind: 'boss' | 'team';
  /** team turn: whose slot */
  seat: Seat | null;
  name: string;
  /** this client may move now */
  mine: boolean;
}

export interface CoopState {
  code: string;
  role: CoopRole;
  status: CoopStatus;
  game: number;
  /** team colour of the current game (null until known) */
  teamColor: Color | null;
  myName: string;
  hostName: string;
  guestName: string;
  partnerName: string;
  partnerPresent: boolean;
  moves: string[];
  fen: string;
  turn: CoopTurn | null;
  result: OnlineResult | null;
  rematch: { me: boolean; partner: boolean };
  taunt: Taunt | null;
  bossThinking: boolean;
  /** classifications of team plies (ply number 1-based → class), as published with taunts */
  verdicts: Record<number, MoveClass>;
  /** the game ended by a resignation: the seat that resigned (null = unknown / not a resignation) */
  resignedBy: Seat | null;
  /** who runs the engine now / who plays all team moves (null = both, alternating) */
  engineHolder: Seat;
  solo: Seat | null;
  /** the partner has been gone long enough: `takeOver()` is possible */
  canTakeOver: boolean;
  /** ms the partner has been gone (0 when present) */
  partnerAwayMs: number;
  spectators: number;
  connected: boolean;
  issue: string | null;
  hostMissing: boolean | null;
  path: 'direct' | 'relay' | null;
}

export interface CoopMoveEvent {
  uci: string;
  san: string;
  ply: number;
  color: Color;
  by: Author;
  /** display name of the mover (the boss name for boss plies) */
  name: string;
  /** made by this client */
  mine: boolean;
}

export interface CoopEvents {
  change: CoopState;
  move: CoopMoveEvent;
  turn: CoopTurn;
  bossThinking: boolean;
  taunt: Taunt;
  /** both players present for the first time in this game (once per game per client, survives reloads) */
  bothConnected: { game: number; host: string; guest: string; teamColor: Color };
  gameover: OnlineResult;
  resultChanged: OnlineResult | null;
  /** the partner asked for a rematch */
  rematch: { game: number };
  newGame: { game: number; teamColor: Color | null };
  status: CoopStatus;
  partnerLeft: void;
  partnerReturned: void;
  /** the move list was rolled back to `ply` (a conflicting seat-migration claim lost) */
  rollback: { ply: number };
  /** a seat-migration epoch was added (claim or resume) */
  epoch: Epoch;
  role: CoopRole;
  superseded: void;
}

export interface CoopOptions {
  store?: KeyValueStore;
  /** the engine (required for the host; a guest needs it only to take over) */
  boss?: BossPlayer | null;
  catalogue?: TauntCatalogue;
  /** finished games are written here once per game (both players) */
  history?: GameHistory | null;
  bossName?: string;
  /** partner missing this long → 'partner-away' (default 5000) */
  disconnectMs?: number;
  heartbeatMs?: number;
  tickMs?: number;
  /** partner gone this long → takeover possible (default 180 000 = 3 min) */
  takeoverMs?: number;
  /** take over automatically when possible (default false: the UI offers `takeOver()`) */
  autoTakeover?: boolean;
  /** a team member thinking longer → `slow` taunt (default 30 000) */
  slowMs?: number;
  /** engine failure → retry after (default 3000) */
  bossRetryMs?: number;
  random?: () => number;
}

interface Seen {
  p: CoopPresence;
  peer: string;
  by: string | null;
}

interface CoopSaved {
  code: string;
  role: Seat;
  since: number;
  name: string;
  game: number;
  tc0: Color | null;
  moves: string[];
  seq: number;
  opp: string | null;
  partnerName: string;
  partnerSeat: SeatBinding | null;
  secret: string;
  ki: number;
  resign: number | null;
  rematch: number | null;
  epochs: Epoch[];
  taunt: Taunt | null;
  /** highest taunt q announced to this client (no replay after reload) */
  tauntSeen: number;
  recent?: string[];
  said?: SaidLine[];
  /** engine holder: last team ply reacted to / game whose end was taunted */
  reacted: number;
  endTaunt: number;
  met: number;
  verdicts: Record<number, MoveClass>;
  result: EndedResult | null;
  savedAt: number;
}
interface CoopSavedAll {
  cid: string;
  games: CoopSaved[];
  /** code:game → history record id (saved once) */
  hist?: Record<string, string>;
}
const STORE_KEY = 'coop.v1';
const MAX_SAVED = 10;
const ESCALATE_MS = 1500;

export interface SavedCoopGame {
  code: string;
  role: Seat;
  partnerName: string;
  plies: number;
  savedAt: number;
  over: boolean;
}
/** Saved coop games (newest first) — for a «Продолжить» list. */
export function savedCoopGames(store: KeyValueStore): SavedCoopGame[] {
  const all = readJson<CoopSavedAll | null>(store, STORE_KEY, null);
  if (!all || !Array.isArray(all.games)) return [];
  return all.games
    .filter((g) => g && typeof g.code === 'string')
    .map((g) => ({ code: g.code, role: g.role, partnerName: g.partnerName ?? '', plies: g.moves?.length ?? 0, savedAt: g.savedAt ?? 0, over: !!g.result }))
    .sort((a, b) => b.savedAt - a.savedAt);
}

export class CoopGame extends Emitter<CoopEvents> {
  private transport: RoomTransport;
  private store: KeyValueStore;
  private boss: BossPlayer | null;
  private catalogue: TauntCatalogue | undefined;
  private history: GameHistory | null;
  private bossName: string;
  private disconnectMs: number;
  private heartbeatMs: number;
  private tickMs: number;
  private takeoverMs: number;
  private autoTakeover: boolean;
  private slowMs: number;
  private bossRetryMs: number;
  private random: () => number;

  private room: NamedRoom | null = null;
  private unsubs: (() => void)[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastBeat = 0;

  private cid: string;
  private sid = randomId();
  private code = '';
  private role: CoopRole = 'guest';
  private since = 0;
  private name = '';
  private game = 0;
  private tc0: Color | null = null;
  private moves: string[] = [];
  private seq = 0;
  private hb = 0;
  private opp: string | null = null;
  private partnerName = '';
  private partnerSeat: SeatBinding | null = null;
  private secret: string | null = null;
  private ki = 0;
  private lastEscalate = 0;
  private resignPly: number | null = null;
  private rematchGame: number | null = null;
  private epochs: Epoch[] = [];
  private taunt: Taunt | null = null;
  private tauntSeen = 0;
  private said: SaidLine[] = [];
  private recent: string[] = [];
  private reacted = -1;
  private endTaunt = -1;
  private met = -1;
  private verdicts: Record<number, MoveClass> = {};
  private result: EndedResult | null = null;
  private restoring = false;
  private seenLive = false;
  private overEmitted = -1;

  private partnerP: CoopPresence | null = null;
  private partnerSeen = 0;
  private partnerPresent = false;
  private partnerEverSeen = false;
  private partnerAway = false;
  private partnerGoneAt: number | null = null;
  private seqs = new Map<string, { sid: string; seq: number }>();
  private spec: { host: CoopPresence | null; guest: CoopPresence | null; moves: string[]; taunt: Taunt | null } = { host: null, guest: null, moves: [], taunt: null };
  private specHostSeat: SeatBinding | null = null;
  private spectators = 0;
  private connectedFlag = false;
  private issue: string | null = null;
  private status: CoopStatus = 'connecting';
  private left = false;
  private announcedRematch: number | null = null;

  // engine holder
  private bossJob: { ply: number; game: number; ac: AbortController } | null = null;
  private thinkingPly: number | null = null;
  private bossRetryAt = 0;
  private bossHeld = false;
  private trend: { state: 'even' | 'up' | 'down' } = { state: 'even' };
  private turnSince = Date.now();
  private turnKey = '';
  private slowTaunted = -1;
  private prefetched = '';
  private lastThinking = false;
  private lastTurnEmit = '';

  constructor(transport: RoomTransport, opts: CoopOptions = {}) {
    super();
    this.transport = transport;
    this.store = opts.store ?? createMemoryStore();
    this.boss = opts.boss ?? null;
    this.catalogue = opts.catalogue;
    this.history = opts.history ?? null;
    this.bossName = opts.bossName ?? BOSS_NAME;
    this.disconnectMs = opts.disconnectMs ?? 5000;
    this.heartbeatMs = opts.heartbeatMs ?? 2000;
    this.tickMs = opts.tickMs ?? 250;
    this.takeoverMs = opts.takeoverMs ?? 180_000;
    this.autoTakeover = !!opts.autoTakeover;
    this.slowMs = opts.slowMs ?? 30_000;
    this.bossRetryMs = opts.bossRetryMs ?? 3000;
    this.random = opts.random ?? Math.random;
    this.cid = this.loadAll().cid;
  }

  // ---------------------------------------------------------------- lifecycle

  /** Create a game as host (runs the boss). Returns the code. */
  async create(opts: { name: string; color?: Color | 'random'; code?: string }): Promise<string> {
    if (!this.boss) throw new Error('Движок недоступен — Фишер не может играть');
    const code = opts.code ? normalizeCode(opts.code) : generateCode(secureRandom, 'coop');
    if (!code) throw new Error('Неверный код партии');
    this.reset(code);
    this.role = 'host';
    this.name = cleanName(opts.name) || 'Игрок';
    this.tc0 = opts.color === 'w' || opts.color === 'b' ? opts.color : secureRandom() < 0.5 ? 'w' : 'b';
    this.newSeat();
    this.seenLive = true;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.connect(true);
        break;
      } catch (e) {
        if (!(e instanceof Error && e.name === 'RoomTakenError') || opts.code || attempt >= 4) throw e;
        this.code = generateCode(secureRandom, 'coop');
        this.left = false;
      }
    }
    this.boss.newGame?.();
    this.emit('newGame', { game: this.game, teamColor: this.teamColor() });
    return this.code;
  }

  /** Join by code as guest (spectator when two players are already bound); resumes a saved game with this code. */
  async join(codeInput: string, name: string): Promise<void> {
    const code = normalizeCode(codeInput);
    if (!code) throw new Error('Неверный код партии');
    this.reset(code);
    const saved = this.loadAll().games.find((g) => g.code === code);
    if (saved) this.restore(saved);
    else {
      this.role = 'guest';
      this.restoring = true;
      this.newSeat();
    }
    if (name) this.name = cleanName(name) || this.name || 'Игрок';
    if (!this.name) this.name = 'Игрок';
    await this.connect();
  }

  leave() {
    if (this.left) return;
    this.persist();
    this.stop();
    this.setStatus('left');
  }

  forget(code: string) {
    const all = this.loadAll();
    all.games = all.games.filter((g) => g.code !== code);
    writeJson(this.store, STORE_KEY, all);
  }

  private stop() {
    this.abortBoss();
    this.left = true;
    for (const u of this.unsubs) u();
    this.unsubs = [];
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try {
      this.room?.leave();
    } catch {
      /* ignore */
    }
    this.room = null;
  }

  private reset(code: string) {
    this.code = code;
    this.since = Date.now();
    this.left = false;
    this.issue = null;
    this.game = 0;
    this.moves = [];
    this.seq = 0;
    this.opp = null;
    this.partnerName = '';
    this.partnerSeat = null;
    this.specHostSeat = null;
    this.secret = null;
    this.ki = 0;
    this.seqs.clear();
    this.clearGame();
    this.met = -1;
    this.restoring = false;
  }

  private clearGame() {
    this.moves = [];
    this.resignPly = null;
    this.rematchGame = null;
    this.epochs = [];
    this.taunt = null;
    this.tauntSeen = 0;
    this.recent = [];
    this.said = [];
    this.reacted = -1;
    this.endTaunt = -1;
    this.verdicts = {};
    this.result = null;
    this.seenLive = false;
    this.trend = { state: 'even' };
    this.slowTaunted = -1;
    this.announcedRematch = null;
    this.abortBoss();
  }

  private newSeat() {
    this.secret = newSecret();
    this.ki = 0;
  }

  private restore(s: CoopSaved) {
    this.role = s.role === 'host' ? 'host' : 'guest';
    this.since = s.since || this.since;
    this.name = s.name || '';
    this.game = s.game | 0;
    this.tc0 = isColor(s.tc0) ? s.tc0 : null;
    const ok = Array.isArray(s.moves) && s.moves.length <= MAX_PLIES && s.moves.every((m) => typeof m === 'string' && UCI_RE.test(m));
    this.moves = ok && isLegalLine(s.moves) ? [...s.moves] : [];
    this.seq = s.seq | 0;
    this.opp = typeof s.opp === 'string' ? s.opp : null;
    this.partnerName = s.partnerName || '';
    this.partnerSeat = validSeat(s.partnerSeat) ? { ...s.partnerSeat } : null;
    if (typeof s.secret === 'string' && LINK_RE.test(s.secret)) {
      this.secret = s.secret;
      this.ki = Math.min(CHAIN_LEN - 1, (isInt(s.ki, 0, CHAIN_LEN - 1) ? s.ki : 0) + 1);
    } else this.newSeat();
    this.resignPly = isInt(s.resign, 0, MAX_PLIES) ? s.resign : null;
    this.rematchGame = isInt(s.rematch) ? s.rematch : null;
    this.epochs = Array.isArray(s.epochs) && validEpochs(s.epochs) ? s.epochs.map((e) => ({ ...e })) : [];
    this.taunt = s.taunt && typeof s.taunt.id === 'string' ? { ...s.taunt } : null;
    this.tauntSeen = isInt(s.tauntSeen) ? s.tauntSeen : 0;
    this.recent = Array.isArray(s.recent) ? s.recent.filter((x) => typeof x === 'string').slice(-5) : [];
    this.said = cleanSaid(s.said);
    this.reacted = typeof s.reacted === 'number' ? s.reacted : -1;
    this.endTaunt = typeof s.endTaunt === 'number' ? s.endTaunt : -1;
    this.met = typeof s.met === 'number' ? s.met : -1;
    this.verdicts = s.verdicts && typeof s.verdicts === 'object' ? { ...s.verdicts } : {};
    const r = s.result;
    if (r && typeof r === 'object' && isInt(r.ply, 0, MAX_PLIES) && r.ply <= this.moves.length) {
      this.result = { ...r };
      this.moves = this.moves.slice(0, r.ply);
      this.overEmitted = this.game;
    }
    this.seenLive = !this.result;
    this.restoring = false;
  }

  private async connect(create = false) {
    this.setStatus('connecting');
    let room: NamedRoom;
    try {
      const t = this.transport;
      room = t.joinAs ? await t.joinAs(coopRoomName(this.code), { hub: this.role === 'host', create }) : await t.join(coopRoomName(this.code));
    } catch (e) {
      this.setStatus('offline');
      throw e instanceof Error ? e : new Error(String(e));
    }
    if (this.left) {
      safe(() => room.leave(), undefined);
      return;
    }
    this.room = room;
    const u1 = room.onPeers(() => this.sync());
    const u2 = room.onConnection((c) => {
      this.connectedFlag = c;
      if (c) {
        this.sid = randomId();
        this.publish();
      }
      this.sync();
    });
    if (typeof u1 === 'function') this.unsubs.push(u1);
    if (typeof u2 === 'function') this.unsubs.push(u2);
    const u3 = safe(
      () =>
        room.onIssue?.((msg) => {
          this.issue = typeof msg === 'string' ? msg : null;
          this.emit('change', this.getState());
        }),
      undefined,
    );
    if (typeof u3 === 'function') this.unsubs.push(u3);
    this.connectedFlag = safe(() => room.connected(), true);
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.lastBeat = Date.now();
    this.partnerSeen = Date.now();
    if (this.role !== 'spectator') this.computeResult();
    this.persist();
    this.publish();
    this.sync();
  }

  // ---------------------------------------------------------------- queries

  teamColor(): Color | null {
    if (this.role === 'spectator') {
      const h = this.spec.host;
      return h?.tc0 ? teamColorOf(h.tc0, h.game) : null;
    }
    return this.tc0 ? teamColorOf(this.tc0, this.game) : null;
  }
  private curGame(): number {
    return this.role === 'spectator' ? (this.spec.host?.game ?? 0) : this.game;
  }
  private curEpochs(): readonly Epoch[] {
    if (this.role !== 'spectator') return this.epochs;
    return this.specEpochs();
  }
  private viewMoves(): readonly string[] {
    return this.role === 'spectator' ? this.spec.moves : this.moves;
  }
  /** Who may make ply `ply` of the current game (null before the team colour is known). */
  authorAt(ply: number): Author | null {
    const tc = this.teamColor();
    return tc ? authorOf(ply, tc, this.curGame(), this.curEpochs()) : null;
  }
  private nameOf(a: Author): string {
    if (a === 'boss') return this.bossName;
    if (this.role === 'spectator') return (a === 'host' ? this.spec.host?.name : this.spec.guest?.name) ?? '';
    return a === this.role ? this.name : this.partnerName;
  }
  private started(): boolean {
    return this.met === this.game;
  }

  isMyTurn(): boolean {
    if (this.role === 'spectator' || this.result || this.left || !this.opp || !this.started()) return false;
    const n = this.moves.length;
    if (n >= MAX_PLIES) return false;
    return this.authorAt(n) === this.role && !isBossPly(n, this.teamColor()!);
  }
  legalMoves(square?: string) {
    if (!this.isMyTurn()) return [];
    const c = this.pos();
    return square ? c.moves({ square: square as never, verbose: true }) : c.moves({ verbose: true });
  }
  chess(): Chess {
    return replay(this.viewMoves()) ?? new Chess();
  }
  fen(): string {
    return this.pos().fen();
  }
  pgn(): string {
    const st = this.getState();
    return coopPgn({ moves: st.moves, teamColor: st.teamColor ?? 'w', team: [st.hostName, st.guestName], result: st.result, game: st.game });
  }

  private memo: { moves: string[]; chess: Chess } = { moves: [], chess: new Chess() };
  private pos(): Chess {
    const list = this.viewMoves();
    if (!isPrefix(this.memo.moves, list)) this.memo = { moves: [], chess: new Chess() };
    const cur = this.memo;
    for (let i = cur.moves.length; i < list.length; i++) {
      const u = list[i];
      cur.chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      cur.moves.push(u);
    }
    return cur.chess;
  }

  private turnInfo(): CoopTurn | null {
    const tc = this.teamColor();
    if (!tc || this.result) return null;
    const n = this.viewMoves().length;
    const a = authorOf(n, tc, this.curGame(), this.curEpochs());
    const boss = isBossPly(n, tc);
    return { ply: n, kind: boss ? 'boss' : 'team', seat: boss ? null : (a as Seat), name: this.nameOf(boss ? 'boss' : a), mine: this.isMyTurn() };
  }

  private bossThinkingNow(): boolean {
    if (this.result) return false;
    const n = this.viewMoves().length;
    if (this.role !== 'spectator' && this.bossJob && this.bossJob.ply === n) return true;
    const tc = this.teamColor();
    if (!tc || !isBossPly(n, tc)) return false;
    const eng = epochAt(this.curEpochs(), n).eng;
    if (this.role === 'spectator') {
      const p = eng === 'host' ? this.spec.host : this.spec.guest;
      return !!p && p.th === n;
    }
    return eng !== this.role && this.partnerPresent && !!this.partnerP && this.partnerP.game === this.game && this.partnerP.th === n;
  }

  canTakeOver(now = Date.now()): boolean {
    if (this.role === 'spectator' || this.result || this.left || !this.opp || !this.started()) return false;
    if (this.partnerPresent || this.partnerGoneAt === null || now - this.partnerGoneAt < this.takeoverMs) return false;
    if (this.epochs.length >= MAX_EPOCHS || epochAt(this.epochs, this.moves.length).solo !== null) return false;
    if (this.epochs.length && this.epochs[this.epochs.length - 1].at > this.moves.length) return false;
    // a guest needs its own engine to play the boss
    return this.role === 'host' || !!this.boss;
  }

  getState(): CoopState {
    const moves = [...this.viewMoves()];
    const c = this.pos();
    const now = Date.now();
    const e = epochAt(this.curEpochs(), moves.length);
    let hostName = '';
    let guestName = '';
    if (this.role === 'spectator') {
      hostName = this.spec.host?.name ?? '';
      guestName = this.spec.guest?.name ?? '';
    } else {
      hostName = this.role === 'host' ? this.name : this.partnerName;
      guestName = this.role === 'guest' ? this.name : this.partnerName;
    }
    return {
      code: this.code,
      role: this.role,
      status: this.status,
      game: this.curGame(),
      teamColor: this.teamColor(),
      myName: this.name,
      hostName,
      guestName,
      partnerName: this.partnerName,
      partnerPresent: this.partnerPresent,
      moves,
      fen: c.fen(),
      turn: this.turnInfo(),
      result: this.result ? publicResult(this.result) : null,
      rematch: {
        me: this.rematchGame === this.game && this.role !== 'spectator',
        partner: !!this.partnerP && this.partnerP.game === this.game && this.partnerP.rematch === this.game,
      },
      taunt: this.role === 'spectator' ? this.spec.taunt : this.taunt,
      bossThinking: this.bossThinkingNow(),
      verdicts: { ...this.verdicts },
      resignedBy: this.resignedBy(),
      engineHolder: e.eng,
      solo: e.solo,
      canTakeOver: this.canTakeOver(now),
      partnerAwayMs: this.partnerPresent || this.partnerGoneAt === null ? 0 : now - this.partnerGoneAt,
      spectators: this.spectators,
      connected: this.connectedFlag,
      issue: this.issue,
      hostMissing: this.room?.hostMissing ? safe(() => this.room!.hostMissing!() === true, false) : null,
      path: this.room?.path ? safe(() => this.room!.path!() ?? null, null) : null,
    };
  }

  // ---------------------------------------------------------------- actions

  /** Own team move. Returns SAN, or null when it is not this player's slot / illegal. */
  move(input: string | { from: string; to: string; promotion?: string }): string | null {
    if (!this.isMyTurn()) return null;
    const uci = typeof input === 'string' ? input : input.from + input.to + (input.promotion ?? '');
    if (!UCI_RE.test(uci)) return null;
    const c = this.pos();
    let full;
    try {
      full = c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    } catch {
      return null;
    }
    c.undo();
    const real = full.from + full.to + (full.promotion ?? '');
    this.moves.push(real);
    this.restoring = false;
    this.bump();
    this.emit('move', { uci: real, san: full.san, ply: this.moves.length, color: full.color, by: this.role as Seat, name: this.name, mine: true });
    this.afterChange();
    return full.san;
  }

  /** The seat whose resignation ended the game (DESIGN «Аня сдала партию»), null if it did not end by one. */
  private resignedBy(): Seat | null {
    const r = this.result;
    if (!r || r.reason !== 'resign') return null;
    if (this.role === 'spectator') {
      if (this.spec.host?.resign === r.ply) return 'host';
      if (this.spec.guest?.resign === r.ply) return 'guest';
      return null;
    }
    const me = this.role as Seat;
    if (this.resignPly === r.ply) return me;
    return me === 'host' ? 'guest' : 'host';
  }

  /** Resign for the team. */
  resign() {
    if (this.role === 'spectator' || this.result || this.left || !this.opp) return;
    this.resignPly = this.moves.length;
    this.bump();
    this.afterChange();
  }

  requestRematch() {
    if (this.role === 'spectator' || !this.result || this.left || this.rematchGame === this.game) return;
    this.rematchGame = this.game;
    this.bump();
    if (this.partnerP && this.partnerP.game === this.game && this.partnerP.rematch === this.game) this.startGame(this.game + 1);
    this.afterChange();
  }

  /** Continue alone after the partner has been gone ≥ takeoverMs (a guest also takes over the engine). */
  takeOver(): boolean {
    if (!this.canTakeOver()) return false;
    const seat = this.role as Seat;
    this.addEpoch({ at: this.moves.length, eng: seat, solo: seat });
    return true;
  }

  /** Host UI: hold the boss (e.g. during the intro cutscene). */
  holdBoss(on: boolean) {
    this.bossHeld = on;
    if (on) this.abortBoss();
    else this.afterChange();
  }

  private addEpoch(e: Epoch) {
    this.epochs = [...this.epochs, e];
    this.bump();
    this.emit('epoch', e);
    this.afterChange();
  }

  // ---------------------------------------------------------------- presence

  private oid(): string | null {
    const s = this.partnerSeat;
    if (!s) return null;
    return s.by ? 'u:' + s.by : 'p:' + s.peer;
  }

  private presence(): CoopPresence {
    const player = this.role !== 'spectator';
    let kv: string | null = null;
    if (player && this.secret) kv = safe(() => chainLink(this.secret!, this.ki), null);
    return {
      v: 'c1',
      role: this.role,
      cid: this.cid,
      sid: this.sid,
      since: this.since,
      name: this.name,
      game: this.game,
      tc0: this.role === 'host' ? this.tc0 : null,
      moves: player ? this.moves : [],
      seq: this.seq,
      hb: this.hb,
      opp: player ? this.opp : null,
      oid: player ? this.oid() : null,
      ki: kv ? this.ki : null,
      kv,
      resign: player ? this.resignPly : null,
      rematch: player ? this.rematchGame : null,
      ep: player ? this.epochs : [],
      tn: player ? this.taunt : null,
      th: player ? this.thinkingPly : null,
    };
  }

  /** UTF-8 bytes of our presence (must stay ≤ 4 KiB). */
  presenceSize(): number {
    return utf8Bytes(JSON.stringify(wireCoopPresence(this.presence())));
  }

  private publish() {
    if (!this.room || this.left) return;
    try {
      this.room.presence(wireCoopPresence(this.presence()));
    } catch {
      /* the heartbeat retries */
    }
  }
  private bump() {
    this.seq++;
    this.persist();
    this.publish();
  }

  // ---------------------------------------------------------------- sync

  private tick() {
    if (this.left) return;
    const now = Date.now();
    if (now - this.lastBeat >= this.heartbeatMs) {
      this.lastBeat = now;
      this.hb++;
      this.publish();
    }
    if (this.autoTakeover && this.canTakeOver(now)) this.takeOver();
    this.holderDuties(now);
    if (!this.left) this.sync();
  }

  private peersSafe(): RoomPeer[] {
    if (!this.room) return [];
    const list = safe(() => this.room!.peers(), []);
    return Array.isArray(list) ? list : [];
  }

  private fresh(s: Seen): boolean {
    const last = this.seqs.get(s.peer);
    if (last && last.sid === s.p.sid && s.p.seq < last.seq) return false;
    this.seqs.set(s.peer, { sid: s.p.sid, seq: s.p.seq });
    return true;
  }

  private sync() {
    if (this.left || !this.room) return;
    const now = Date.now();
    const others: Seen[] = [];
    for (const peer of this.peersSafe()) {
      if (!peer || typeof peer !== 'object' || peer.isMe) continue;
      if (typeof peer.peer !== 'string' || !peer.peer) continue;
      const p = parseCoopPresence(peer.presence);
      if (!p) continue;
      others.push({ p, peer: peer.peer, by: typeof peer.by === 'string' && peer.by ? peer.by : null });
    }
    this.connectedFlag = safe(() => this.room!.connected(), this.connectedFlag);
    this.spectators = others.filter((s) => s.p.role === 'spectator').length;
    if (this.role !== 'spectator' && this.checkOwnSeat(others, now)) return;
    const rest = others.filter((s) => s.p.cid !== this.cid);
    if (this.role === 'spectator') this.syncSpectator(rest);
    else this.syncPlayer(rest, now);
    this.updateStatus(now);
    this.afterSync();
  }

  /** a later link of our own chain → our newer tab: stop; our current link copied → escalate */
  private checkOwnSeat(others: Seen[], now: number): boolean {
    if (!this.secret) return false;
    const mine = safe(() => chainLink(this.secret!, this.ki), null);
    if (!mine) return false;
    let copied = false;
    for (const s of others) {
      if (s.p.ki === null || s.p.kv === null || s.p.role !== this.role) continue;
      if (isLaterLink(this.ki, mine, s.p.ki, s.p.kv)) {
        this.stop();
        this.setStatus('left');
        this.emit('superseded');
        return true;
      }
      if (s.p.ki === this.ki && s.p.kv === mine) copied = true;
    }
    if (copied && now - this.lastEscalate >= ESCALATE_MS && this.ki < CHAIN_LEN - 1) {
      this.lastEscalate = now;
      this.ki++;
      this.bump();
    }
    return false;
  }

  private pickPartner(others: Seen[]): Seen | null {
    const want: Seat = this.role === 'host' ? 'guest' : 'host';
    const cands = others.filter((s) => s.p.role === want);
    if (this.partnerSeat) {
      const before = JSON.stringify(this.partnerSeat);
      const m = matchSeat(this.partnerSeat, cands, (peer) => this.seqs.delete(peer));
      if (JSON.stringify(this.partnerSeat) !== before) this.persist();
      return m;
    }
    const free = cands.filter((s) => !s.p.opp || s.p.opp === this.cid);
    free.sort((a, b) => a.p.since - b.p.since || (a.p.cid < b.p.cid ? -1 : 1));
    return free[0] ?? null;
  }

  private syncPlayer(others: Seen[], now: number) {
    const ps = others.map((s) => s.p);
    if (this.role === 'guest' && this.partnerSeat && this.moves.length === 0 && this.game === 0) {
      const h = matchSeat({ ...this.partnerSeat }, others.filter((s) => s.p.role === 'host'));
      if (h && h.p.opp && h.p.opp !== this.cid) return this.becomeSpectator(others);
    }
    if (this.role === 'guest' && !this.opp) {
      const hosts = ps.filter((p) => p.role === 'host');
      const chosen = hosts.some((h) => h.opp === this.cid);
      const hostTaken = hosts.length > 0 && hosts.every((h) => h.opp && h.opp !== this.cid);
      const rival = ps.some((p) => p.role === 'guest' && (!!p.opp || p.since < this.since || (p.since === this.since && p.cid < this.cid)));
      if (!chosen && (hostTaken || rival)) return this.becomeSpectator(others);
    }
    const s = this.pickPartner(others);
    if (!s) {
      if (this.partnerPresent) this.partnerGoneAt = now;
      this.partnerPresent = false;
      if (this.opp && this.partnerGoneAt === null) this.partnerGoneAt = now;
      this.markLive();
      return;
    }
    const p = s.p;
    this.partnerSeen = now;
    this.partnerGoneAt = null;
    if (!this.partnerPresent) {
      this.partnerPresent = true;
      if (!this.partnerEverSeen) this.partnerEverSeen = true;
      else if (this.partnerAway) this.emit('partnerReturned');
      this.partnerAway = false;
    }
    if (!this.fresh(s)) return;
    this.partnerP = p;
    this.markLive();
    let changed = false;
    if (!this.partnerSeat) {
      this.partnerSeat = bindSeat(s);
      changed = true;
    }
    if (!this.opp) {
      this.opp = p.cid;
      changed = true;
    }
    if (p.name && p.name !== this.partnerName) {
      this.partnerName = p.name;
      changed = true;
    }
    if (this.role === 'guest' && p.tc0 && p.tc0 !== this.tc0 && (this.moves.length === 0 || this.restoring)) {
      this.tc0 = p.tc0;
      changed = true;
    }
    if (p.game > this.game && ((this.result && this.rematchGame === this.game) || this.restoring)) {
      this.startGame(p.game);
      changed = true;
    }
    if (p.game === this.game) {
      if (this.mergeEpochs(p)) changed = true;
      if (this.mergeMoves(p)) changed = true;
      if (this.restoring && isPrefix(p.moves, this.moves)) this.restoring = false;
      if (this.mergeTaunt(p)) changed = true;
      this.computeResult();
      if (this.result && this.rematchGame === this.game && p.rematch === this.game) {
        this.startGame(this.game + 1);
        changed = true;
      } else if (this.result && p.rematch === this.game && this.announcedRematch !== this.game) {
        this.announcedRematch = this.game;
        this.emit('rematch', { game: this.game });
      }
      // both here for the first time in this game
      if (this.met !== this.game && this.tc0) {
        this.met = this.game;
        changed = true;
        this.emit('bothConnected', {
          game: this.game,
          host: this.role === 'host' ? this.name : this.partnerName,
          guest: this.role === 'guest' ? this.name : this.partnerName,
          teamColor: this.teamColor()!,
        });
        if (this.isHolder() && this.moves.length === 0) this.say('start', null, null);
      }
    }
    this.markLive();
    if (changed) this.bump();
  }

  private becomeSpectator(others: Seen[]) {
    this.abortBoss();
    this.role = 'spectator';
    this.moves = [];
    this.opp = null;
    this.partnerSeat = null;
    this.secret = null;
    this.restoring = false;
    this.seenLive = false;
    this.forget(this.code);
    this.emit('role', 'spectator');
    this.seq++;
    this.publish();
    this.syncSpectator(others);
  }

  private markLive() {
    if (this.result || this.seenLive) return;
    if (this.role === 'spectator') {
      if (this.spec.host && this.spec.guest) this.seenLive = true;
    } else if (!this.restoring || this.partnerP) this.seenLive = true;
  }

  private startGame(game: number) {
    this.game = game;
    this.clearGame();
    this.seenLive = true;
    this.boss?.newGame?.();
    this.emit('newGame', { game, teamColor: this.teamColor() });
  }

  /**
   * Seat-migration epochs from the partner. Extension: every new entry must be the partner's to add.
   * Conflict at index k: the host-authored entry wins; adopting the partner's list rolls our moves back to the
   * common prefix with its list.
   */
  private mergeEpochs(p: CoopPresence): boolean {
    const mine = this.epochs;
    const theirs = p.ep;
    const k = commonEpochs(mine, theirs);
    if (k === theirs.length) return false;
    const partner = p.role as Seat;
    if (this.restoring) return this.adoptEpochs(theirs, p.moves);
    if (k < mine.length) {
      // conflict: the host's entry wins
      const a = epochAuthor(mine, k);
      const b = epochAuthor(theirs, k);
      if (!(b === 'host' && a !== 'host') && !(a === b && a === partner)) return false;
    }
    for (let i = k; i < theirs.length; i++) {
      if (epochAuthor(theirs, i) !== partner || theirs[i].at > p.moves.length) return false;
    }
    return this.adoptEpochs(theirs, p.moves);
  }
  private adoptEpochs(epochs: Epoch[], theirMoves: string[]): boolean {
    const added = epochs.slice(commonEpochs(this.epochs, epochs));
    this.epochs = epochs.map((e) => ({ ...e }));
    const keep = commonPrefix(this.moves, theirMoves);
    if (keep < this.moves.length) {
      this.moves = this.moves.slice(0, keep);
      this.memo = { moves: [], chess: new Chess() };
      for (const k of Object.keys(this.verdicts)) if (Number(k) > keep) delete this.verdicts[Number(k)];
      if (this.resignPly !== null && this.resignPly > keep) this.resignPly = null;
      if (this.result && this.result.ply > keep) {
        // a finished game re-opens (its end was in the losing branch)
        this.result = null;
        this.overEmitted = -1;
        this.endTaunt = -1;
        this.seenLive = true;
        this.emit('resultChanged', null);
      }
      this.abortBoss();
      this.emit('rollback', { ply: keep });
    }
    for (const e of added) this.emit('epoch', e);
    return true;
  }

  /** Accept the partner's list only if it extends ours and every new ply is the partner's to make. */
  private mergeMoves(p: CoopPresence): boolean {
    const tc = this.teamColor();
    if (!tc) return false;
    let theirs = p.moves;
    if (this.result) theirs = theirs.slice(0, this.result.ply);
    if (theirs.length <= this.moves.length || !isPrefix(this.moves, theirs)) return false;
    const partner = p.role as Seat;
    for (let i = this.moves.length; i < theirs.length; i++) {
      if (i >= MAX_PLIES) return false;
      const a = authorOf(i, tc, this.game, this.epochs);
      if (a === partner) continue;
      if (a === 'boss') return false; // boss plies only from the engine holder (`a` is the holder seat, never 'boss')
      if (!(this.restoring || this.result)) return false; // our own slot: only when we lost our state
    }
    const c = this.pos();
    const start = this.moves.length;
    const events: CoopMoveEvent[] = [];
    for (let i = start; i < theirs.length; i++) {
      const m = theirs[i];
      let mv;
      try {
        mv = c.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
      } catch {
        for (let k = start; k < i; k++) c.undo();
        return false;
      }
      const a = authorOf(i, tc, this.game, this.epochs);
      const by: Author = isBossPly(i, tc) ? 'boss' : (a as Seat);
      events.push({ uci: m, san: mv.san, ply: i + 1, color: mv.color, by, name: this.nameOf(by), mine: by === this.role });
    }
    this.memo.moves.push(...theirs.slice(start));
    this.moves = [...theirs];
    this.restoring = false;
    for (const e of events) this.emit('move', e);
    return true;
  }

  /** The partner's taunt counts if it is newer and the partner computes (or computed) the boss in this game. */
  private mergeTaunt(p: CoopPresence): boolean {
    const t = p.tn;
    if (!t || (this.taunt && t.q <= this.taunt.q)) return false;
    const partner = p.role as Seat;
    const holderEver = partner === 'host' || this.epochs.some((e) => e.eng === partner);
    if (!holderEver || t.ply > Math.max(this.moves.length, p.moves.length)) return false;
    this.setTaunt(t);
    return true;
  }

  private setTaunt(t: Taunt) {
    this.taunt = { ...t };
    this.recent = [...this.recent, t.id].slice(-5);
    this.said = addSaid(this.said, t);
    // a published reaction to the team move before ply t.ply: whoever computed it, it is not said again
    // (e.g. the host taking the engine back after the guest's engine already reacted)
    if (REACTION_EVENTS.includes(t.event) && t.ply > this.reacted) this.reacted = t.ply;
    if (t.moveClass && t.event !== 'start' && t.ply > 0) this.verdicts[t.ply] = t.moveClass;
    if (t.q > this.tauntSeen) {
      this.tauntSeen = t.q;
      if (this.seenLive || this.result) this.emit('taunt', { ...t });
    }
  }

  private computeResult() {
    const tc = this.teamColor();
    if (!tc || this.role === 'spectator') return;
    const pr = this.partnerP && this.partnerP.game === this.game ? this.partnerP.resign : null;
    const resign = [this.resignPly, pr !== null && pr <= this.moves.length ? pr : null].filter((x): x is number => x !== null);
    const r = coopResult(this.moves, tc, resign.length ? Math.min(...resign) : null, this.pos());
    if (!r) return;
    if (!this.result) this.finish(r);
    else if (r.ply < this.result.ply) {
      this.result = r;
      this.cutAt(r.ply);
      this.persist();
      this.saveHistory();
      this.emit('resultChanged', publicResult(r));
    }
  }

  private cutAt(ply: number) {
    if (this.moves.length > ply) {
      this.moves = this.moves.slice(0, ply);
      this.memo = { moves: [], chess: new Chess() };
    }
  }

  private finish(r: EndedResult) {
    this.result = r;
    this.cutAt(r.ply);
    this.abortBoss();
    this.persist();
    const game = this.curGame();
    if (this.overEmitted !== game) {
      this.overEmitted = game;
      if (this.seenLive) this.emit('gameover', publicResult(r));
    }
    this.saveHistory();
    if (this.role !== 'spectator' && this.isHolder() && this.endTaunt !== this.game && this.seenLive) {
      this.endTaunt = this.game;
      this.say(endEvent(r, this.teamColor()!), null, null);
    }
  }

  /** Finished games → GameHistory once per code:game (record id kept for a revised result). */
  private saveHistory() {
    if (!this.history || this.role === 'spectator' || !this.result || this.moves.length === 0) return;
    const all = this.loadAll();
    const hist = all.hist && typeof all.hist === 'object' ? all.hist : {};
    const key = `${this.code}:${this.game}`;
    const st = this.getState();
    const rec = { pgn: this.pgn(), result: st.result!.result, reason: st.result!.reason, playerColor: st.teamColor ?? 'w', plies: st.moves.length, mode: 'coop' as const };
    try {
      if (hist[key]) this.history.update(hist[key], rec);
      else {
        hist[key] = this.history.add(rec).id;
        const keys = Object.keys(hist);
        if (keys.length > 100) delete hist[keys[0]];
        all.hist = hist;
        writeJson(this.store, STORE_KEY, all);
      }
    } catch {
      /* storage full — not fatal */
    }
  }

  private afterChange() {
    this.computeResult();
    this.updateStatus(Date.now());
    this.afterSync();
  }

  /** Engine duties + derived events after any change. */
  private afterSync() {
    const t0 = this.turnInfo();
    const k0 = t0 ? `${this.curGame()}:${t0.ply}:${t0.kind}:${t0.seat}` : '';
    if (k0 !== this.turnKey) {
      this.turnKey = k0;
      this.turnSince = Date.now();
    }
    this.holderDuties(Date.now());
    const turn = this.turnInfo();
    const key = turn ? `${this.curGame()}:${turn.ply}:${turn.kind}:${turn.seat}:${turn.mine}` : '';
    if (turn && key !== this.lastTurnEmit) {
      this.lastTurnEmit = key;
      this.emit('turn', turn);
    }
    const th = this.bossThinkingNow();
    if (th !== this.lastThinking) {
      this.lastThinking = th;
      this.emit('bossThinking', th);
    }
    this.emit('change', this.getState());
  }

  // ---------------------------------------------------------------- engine holder

  private isHolder(ply = this.moves.length): boolean {
    return this.role !== 'spectator' && epochAt(this.epochs, ply).eng === this.role;
  }

  private holderDuties(now: number) {
    if (this.role === 'spectator' || this.left) return;
    // the solo holder hands the game back when the partner is here again and has adopted our claim
    const cur = epochAt(this.epochs, this.moves.length);
    if (
      cur.solo === this.role &&
      !this.result &&
      this.partnerPresent &&
      this.partnerP &&
      this.partnerP.game === this.game &&
      commonEpochs(this.epochs, this.partnerP.ep) === this.epochs.length &&
      this.epochs.length < MAX_EPOCHS
    ) {
      this.addEpoch({ at: this.moves.length, eng: 'host', solo: null });
      return;
    }
    if (!this.boss || this.result || !this.isHolder() || !this.started()) {
      if (!this.isHolder()) this.abortBoss();
      return;
    }
    const tc = this.teamColor();
    if (!tc) return;
    const n = this.moves.length;
    if (isBossPly(n, tc)) {
      this.runBoss(now);
      return;
    }
    // team to move: prefetch the classification, taunt a long think
    this.abortBoss();
    const fen = this.pos().fen();
    if (this.prefetched !== fen) {
      this.prefetched = fen;
      safe(() => this.boss!.prefetch?.(fen), undefined);
    }
    if (this.slowTaunted !== n && now - this.turnSince >= this.slowMs && n > 0) {
      this.slowTaunted = n;
      const seat = authorOf(n, tc, this.game, this.epochs) as Seat;
      this.say('slow', null, this.nameOf(seat));
    }
  }

  private abortBoss() {
    if (!this.bossJob) return;
    this.bossJob.ac.abort();
    this.bossJob = null;
    if (this.thinkingPly !== null) {
      this.thinkingPly = null;
      if (!this.left) this.bump();
    }
  }

  private runBoss(now: number) {
    const n = this.moves.length;
    if (this.bossJob && this.bossJob.ply === n && this.bossJob.game === this.game) return;
    if (this.bossHeld || now < this.bossRetryAt) return;
    this.abortBoss();
    const job = { ply: n, game: this.game, ac: new AbortController() };
    this.bossJob = job;
    this.thinkingPly = n;
    this.bump();
    void this.bossTurn(job);
  }

  private stale(job: { ply: number; game: number }) {
    return this.bossJob !== job || this.left || this.result !== null || this.moves.length !== job.ply || this.game !== job.game;
  }

  private async bossTurn(job: { ply: number; game: number; ac: AbortController }) {
    const startedAt = Date.now();
    const boss = this.boss!;
    try {
      await this.react(job);
      if (this.stale(job)) return;
      const fen = this.pos().fen();
      const uci = await boss.move(fen, { signal: job.ac.signal, startedAt });
      if (this.stale(job)) return;
      if (!uci || !UCI_RE.test(uci)) throw new Error('no boss move');
      const c = this.pos();
      let mv;
      try {
        mv = c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      } catch {
        throw new Error('illegal boss move');
      }
      c.undo();
      const real = mv.from + mv.to + (mv.promotion ?? '');
      this.bossJob = null;
      this.thinkingPly = null;
      this.moves.push(real);
      this.bump();
      this.emit('move', { uci: real, san: mv.san, ply: this.moves.length, color: mv.color, by: 'boss', name: this.bossName, mine: false });
      this.afterChange();
    } catch (e) {
      if (this.bossJob === job) {
        this.bossJob = null;
        this.thinkingPly = null;
        if (!isCancelled(e) && !job.ac.signal.aborted) this.bossRetryAt = Date.now() + this.bossRetryMs;
        if (!this.left) {
          this.bump();
          this.afterSync();
        }
      }
    }
  }

  /** Classify the team move that led to the boss's turn and taunt (once per ply, survives reloads). */
  private async react(job: { ply: number; game: number; ac: AbortController }) {
    const n = job.ply;
    const tc = this.teamColor()!;
    if (n === 0 || this.reacted >= n || isBossPly(n - 1, tc)) return;
    const before = replay(this.moves.slice(0, n - 1));
    if (!before) return;
    const fenBefore = before.fen();
    const uci = this.moves[n - 1];
    const mv = before.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    const verdict = this.boss?.classify ? await this.boss.classify(fenBefore, uci, { signal: job.ac.signal }) : null;
    if (this.stale(job) || this.reacted >= n) return;
    this.reacted = n;
    const seat = authorOf(n - 1, tc, this.game, this.epochs) as Seat;
    const ev = teamMoveEvent(mv, verdict, this.trend, { ply: n, lastSwing: lastSwingPly(this.said) });
    if (!this.say(ev, verdict?.cls ?? null, this.nameOf(seat)) && verdict) {
      // silent catalogue: still share the classification
      this.verdicts[n] = verdict.cls;
      this.persist();
    }
  }

  /** Engine holder: pick a line and publish it. Returns true if a line was said. */
  private say(event: TauntEvent, moveClass: MoveClass | null, mover: string | null): boolean {
    const tc = this.teamColor();
    if (!tc) return false;
    const ctx: TauntContext = {
      event,
      moveClass,
      phase: phaseOf(this.pos()),
      names: { host: this.role === 'host' ? this.name : this.partnerName, guest: this.role === 'guest' ? this.name : this.partnerName, mover },
      teamColor: tc,
      ply: this.moves.length,
      game: this.game,
      lastId: this.taunt?.id ?? null,
      recentIds: [...this.recent],
      said: [...this.said],
    };
    const id = pickTaunt(this.catalogue, ctx, this.random);
    if (!id) return false;
    const q = Math.max(this.taunt?.q ?? 0, this.tauntSeen) + 1;
    this.setTaunt({ q, ply: this.moves.length, id, event, moveClass });
    this.bump();
    return true;
  }

  // ---------------------------------------------------------------- spectators

  private specEpochs(): Epoch[] {
    const h = this.spec.host;
    const g = this.spec.guest;
    const he = h?.ep ?? [];
    if (!g || !h || g.game !== h.game) return he;
    const k = commonEpochs(he, g.ep);
    if (k === he.length && g.ep.length > k) {
      for (let i = k; i < g.ep.length; i++) if (epochAuthor(g.ep, i) !== 'guest') return he;
      return g.ep;
    }
    return he;
  }

  private syncSpectator(others: Seen[]) {
    const hostCands = others.filter((s) => s.p.role === 'host');
    let hostSeen: Seen | null;
    if (this.specHostSeat) hostSeen = matchSeat(this.specHostSeat, hostCands, (peer) => this.seqs.delete(peer));
    else {
      hostSeen = [...hostCands].sort((a, b) => a.p.since - b.p.since)[0] ?? null;
      if (hostSeen) this.specHostSeat = bindSeat(hostSeen);
    }
    const guests = others.filter((s) => s.p.role === 'guest');
    const oid = hostSeen?.p.oid;
    let guestSeen: Seen | null;
    if (oid) guestSeen = guests.find((g) => (g.by !== null && 'u:' + g.by === oid) || 'p:' + g.peer === oid) ?? null;
    else guestSeen = null;
    const prevGame = this.spec.host?.game;
    const prev = this.spec.moves;
    if (hostSeen && this.fresh(hostSeen)) this.spec.host = hostSeen.p;
    else if (!hostSeen) this.spec.host = null;
    if (guestSeen && this.fresh(guestSeen)) this.spec.guest = guestSeen.p;
    else if (!guestSeen) this.spec.guest = null;
    const h = this.spec.host;
    const g = this.spec.guest;
    this.partnerPresent = !!(h && g);
    if (h && prevGame !== undefined && h.game !== prevGame) {
      this.result = null;
      this.seenLive = true;
      this.spec.taunt = null;
      this.spec.moves = [];
      this.memo = { moves: [], chess: new Chess() };
      this.emit('newGame', { game: h.game, teamColor: h.tc0 ? teamColorOf(h.tc0, h.game) : null });
    }
    if (!h || !h.tc0) return;
    const tc = teamColorOf(h.tc0, h.game);
    const epochs = this.specEpochs();
    let list = isLegalLine(h.moves) ? h.moves : [];
    if (g && g.game === h.game && g.moves.length > list.length && isPrefix(list, g.moves) && isLegalLine(g.moves)) {
      let ok = true;
      for (let i = list.length; i < g.moves.length; i++) if (authorOf(i, tc, h.game, epochs) !== 'guest') ok = false;
      if (ok) list = g.moves;
    }
    if (this.result && list.length > this.result.ply) list = list.slice(0, this.result.ply);
    const before = h.game === prevGame ? prev : [];
    this.spec.moves = [...list];
    if (isPrefix(before, list) && list.length > before.length) {
      const c = replay(before) ?? new Chess();
      for (let i = before.length; i < list.length; i++) {
        const m = list[i];
        const mv = c.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
        const a = authorOf(i, tc, h.game, epochs);
        const by: Author = isBossPly(i, tc) ? 'boss' : (a as Seat);
        this.emit('move', { uci: m, san: mv.san, ply: i + 1, color: mv.color, by, name: this.nameOf(by), mine: false });
      }
    }
    // taunts: the newest from an engine holder
    for (const p of [h, g]) {
      if (!p || p.game !== h.game || !p.tn) continue;
      if (p === g && !epochs.some((e) => e.eng === 'guest')) continue;
      if (!this.spec.taunt || p.tn.q > this.spec.taunt.q) {
        this.spec.taunt = p.tn;
        if (p.tn.moveClass && p.tn.ply > 0) this.verdicts[p.tn.ply] = p.tn.moveClass;
        if (this.seenLive) this.emit('taunt', { ...p.tn });
      }
    }
    const resigns = [h.resign, g && g.game === h.game ? g.resign : null].filter((x): x is number => x !== null && x <= list.length);
    const r = coopResult(list, tc, resigns.length ? Math.min(...resigns) : null);
    if (r && (!this.result || r.ply < this.result.ply)) {
      const wasOver = !!this.result;
      this.result = r;
      this.spec.moves = this.spec.moves.slice(0, r.ply);
      if (!wasOver && this.overEmitted !== h.game) {
        this.overEmitted = h.game;
        if (this.seenLive) this.emit('gameover', publicResult(r));
      }
    }
    this.markLive();
  }

  // ---------------------------------------------------------------- status

  private updateStatus(now: number) {
    if (this.left) return;
    let s: CoopStatus;
    if (!this.connectedFlag) s = 'offline';
    else if (this.result) s = 'over';
    else if (this.role === 'spectator') s = this.spec.host && this.spec.guest ? 'playing' : 'waiting';
    else if (!this.opp) s = 'waiting';
    else if (this.partnerPresent) s = 'playing';
    else if (now - this.partnerSeen > this.disconnectMs || this.partnerAway) {
      const n = this.moves.length;
      const holder = epochAt(this.epochs, n).eng;
      s = this.authorAt(n) === holder && holder !== this.role && isBossPly(n, this.teamColor() ?? 'w') ? 'boss-waiting' : 'partner-away';
    } else s = this.partnerEverSeen ? 'playing' : 'waiting';
    if ((s === 'partner-away' || s === 'boss-waiting') && !this.partnerAway) {
      this.partnerAway = true;
      this.emit('partnerLeft');
    }
    this.setStatus(s);
  }

  private setStatus(s: CoopStatus) {
    if (s === this.status) return;
    this.status = s;
    this.emit('status', s);
  }

  // ---------------------------------------------------------------- persistence

  private loadAll(): CoopSavedAll {
    const all = readJson<CoopSavedAll | null>(this.store, STORE_KEY, null);
    if (all && typeof all.cid === 'string' && ID_RE.test(all.cid) && Array.isArray(all.games)) return all;
    const fresh: CoopSavedAll = { cid: randomId(12), games: [] };
    writeJson(this.store, STORE_KEY, fresh);
    return fresh;
  }

  private persist() {
    if (!this.code || this.role === 'spectator' || this.left || !this.secret) return;
    const all = this.loadAll();
    const rec: CoopSaved = {
      code: this.code,
      role: this.role,
      since: this.since,
      name: this.name,
      game: this.game,
      tc0: this.tc0,
      moves: [...this.moves],
      seq: this.seq,
      opp: this.opp,
      partnerName: this.partnerName,
      partnerSeat: this.partnerSeat ? { ...this.partnerSeat } : null,
      secret: this.secret,
      ki: this.ki,
      resign: this.resignPly,
      rematch: this.rematchGame,
      epochs: this.epochs.map((e) => ({ ...e })),
      taunt: this.taunt,
      tauntSeen: this.tauntSeen,
      recent: [...this.recent],
      said: [...this.said],
      reacted: this.reacted,
      endTaunt: this.endTaunt,
      met: this.met,
      verdicts: { ...this.verdicts },
      result: this.result,
      savedAt: Date.now(),
    };
    all.games = [rec, ...all.games.filter((g) => g.code !== this.code)].slice(0, MAX_SAVED);
    writeJson(this.store, STORE_KEY, all);
  }
}


const publicResult = (r: EndedResult): OnlineResult => {
  const out: OnlineResult = { result: r.result, reason: r.reason };
  if (r.winner) out.winner = r.winner;
  return out;
};

// ------------------------------------------------------------ CoopLocal

export interface CoopLocalState {
  game: number;
  teamColor: Color;
  names: [string, string];
  moves: string[];
  fen: string;
  turn: CoopTurn | null;
  result: OnlineResult | null;
  taunt: Taunt | null;
  bossThinking: boolean;
  verdicts: Record<number, MoveClass>;
  /** the player who resigned for the team (null = unknown / not a resignation) */
  resignedBy: Seat | null;
}
export interface CoopLocalEvents {
  change: CoopLocalState;
  move: CoopMoveEvent;
  turn: CoopTurn;
  bossThinking: boolean;
  taunt: Taunt;
  bothConnected: { game: number; host: string; guest: string; teamColor: Color };
  gameover: OnlineResult;
  newGame: { game: number; teamColor: Color };
}
export interface CoopLocalOptions {
  boss: BossPlayer;
  catalogue?: TauntCatalogue;
  store?: KeyValueStore | null;
  history?: GameHistory | null;
  bossName?: string;
  slowMs?: number;
  bossRetryMs?: number;
  random?: () => number;
}
interface LocalSaved {
  game: number;
  tc0: Color;
  names: [string, string];
  moves: string[];
  resign: number | null;
  resignBy?: Seat | null;
  taunt: Taunt | null;
  recent?: string[];
  said?: SaidLine[];
  reacted: number;
  verdicts: Record<number, MoveClass>;
  saved: boolean;
}
const LOCAL_KEY = 'coop.local.v1';

/**
 * «Вдвоём за одним устройством»: the same rules without a network. Seat 'host' = «Игрок 1», 'guest' = «Игрок 2».
 * The boss moves automatically; `move()` accepts the move of whoever's slot it is.
 */
export class CoopLocal extends Emitter<CoopLocalEvents> {
  private boss: BossPlayer;
  private catalogue: TauntCatalogue | undefined;
  private store: KeyValueStore | null;
  private history: GameHistory | null;
  private bossName: string;
  private slowMs: number;
  private bossRetryMs: number;
  private random: () => number;

  private game = 0;
  private tc0: Color = 'w';
  private names: [string, string] = [...LOCAL_NAMES];
  private moves: string[] = [];
  private resignPly: number | null = null;
  private resignBy: Seat | null = null;
  private taunt: Taunt | null = null;
  private reacted = -1;
  private recent: string[] = [];
  private said: SaidLine[] = [];
  private verdicts: Record<number, MoveClass> = {};
  private saved = false;
  private result: EndedResult | null = null;
  private job: { ply: number; ac: AbortController } | null = null;
  private trend: { state: 'even' | 'up' | 'down' } = { state: 'even' };
  private slowTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private held = false;
  private c = new Chess();

  constructor(opts: CoopLocalOptions) {
    super();
    this.boss = opts.boss;
    this.catalogue = opts.catalogue;
    this.store = opts.store ?? null;
    this.history = opts.history ?? null;
    this.bossName = opts.bossName ?? BOSS_NAME;
    this.slowMs = opts.slowMs ?? 30_000;
    this.bossRetryMs = opts.bossRetryMs ?? 3000;
    this.random = opts.random ?? Math.random;
  }

  /** A new game (game 0). color 'random' picks one; names default to «Игрок 1» / «Игрок 2». */
  start(opts: { color?: Color | 'random'; names?: [string, string] } = {}) {
    this.tc0 = opts.color === 'w' || opts.color === 'b' ? opts.color : secureRandom() < 0.5 ? 'w' : 'b';
    if (opts.names) this.names = [cleanName(opts.names[0]) || LOCAL_NAMES[0], cleanName(opts.names[1]) || LOCAL_NAMES[1]];
    this.begin(0);
  }
  /** Next game: team colour and the opening player alternate. */
  rematch() {
    this.begin(this.game + 1);
  }
  /** Restore the saved local game; false if there is none. */
  resume(): boolean {
    const s = this.store ? readJson<LocalSaved | null>(this.store, LOCAL_KEY, null) : null;
    if (!s || !isColor(s.tc0) || !Array.isArray(s.moves) || !isLegalLine(s.moves)) return false;
    this.stopBoss();
    this.game = s.game | 0;
    this.tc0 = s.tc0;
    this.names = Array.isArray(s.names) && s.names.length === 2 ? [String(s.names[0]), String(s.names[1])] : [...LOCAL_NAMES];
    this.moves = [...s.moves];
    this.resignPly = isInt(s.resign) ? s.resign : null;
    this.resignBy = s.resignBy === 'host' || s.resignBy === 'guest' ? s.resignBy : null;
    this.taunt = s.taunt ?? null;
    this.recent = Array.isArray(s.recent) ? s.recent.filter((x) => typeof x === 'string').slice(-5) : [];
    this.said = cleanSaid(s.said);
    this.reacted = typeof s.reacted === 'number' ? s.reacted : -1;
    this.verdicts = s.verdicts ?? {};
    this.saved = !!s.saved;
    this.c = replay(this.moves) ?? new Chess();
    this.result = coopResult(this.moves, this.teamColor(), this.resignPly, this.c);
    this.boss.newGame?.();
    this.step();
    return true;
  }
  dispose() {
    this.disposed = true;
    this.stopBoss();
  }
  /** Hold the boss (the intro cutscene); releasing it lets the boss move if it is its turn. */
  holdBoss(on: boolean) {
    if (this.held === on) return;
    this.held = on;
    if (on) {
      if (this.job) {
        this.job.ac.abort();
        this.job = null;
        this.emit('bossThinking', false);
        this.emitChange();
      }
    } else this.step();
  }

  teamColor(): Color {
    return teamColorOf(this.tc0, this.game);
  }
  private seatName(s: Seat) {
    return s === 'host' ? this.names[0] : this.names[1];
  }
  isHumanTurn(): boolean {
    return !this.result && !this.disposed && !isBossPly(this.moves.length, this.teamColor());
  }
  legalMoves(square?: string) {
    if (!this.isHumanTurn()) return [];
    return square ? this.c.moves({ square: square as never, verbose: true }) : this.c.moves({ verbose: true });
  }
  fen() {
    return this.c.fen();
  }
  pgn() {
    return coopPgn({ moves: this.moves, teamColor: this.teamColor(), team: this.names, result: this.result ? publicResult(this.result) : null, game: this.game, event: 'Вдвоём против Фишера (одно устройство)' });
  }

  getState(): CoopLocalState {
    return {
      game: this.game,
      teamColor: this.teamColor(),
      names: [...this.names],
      moves: [...this.moves],
      fen: this.c.fen(),
      turn: this.turnInfo(),
      result: this.result ? publicResult(this.result) : null,
      taunt: this.taunt,
      bossThinking: !!this.job,
      verdicts: { ...this.verdicts },
      resignedBy: this.result?.reason === 'resign' ? this.resignBy : null,
    };
  }

  private turnInfo(): CoopTurn | null {
    if (this.result) return null;
    const n = this.moves.length;
    const tc = this.teamColor();
    if (isBossPly(n, tc)) return { ply: n, kind: 'boss', seat: null, name: this.bossName, mine: false };
    const seat = teamSeat(n, this.game);
    return { ply: n, kind: 'team', seat, name: this.seatName(seat), mine: true };
  }

  move(input: string | { from: string; to: string; promotion?: string }): string | null {
    if (!this.isHumanTurn()) return null;
    const uci = typeof input === 'string' ? input : input.from + input.to + (input.promotion ?? '');
    if (!UCI_RE.test(uci)) return null;
    let mv;
    try {
      mv = this.c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    } catch {
      return null;
    }
    const seat = teamSeat(this.moves.length, this.game);
    this.moves.push(mv.from + mv.to + (mv.promotion ?? ''));
    this.emit('move', { uci: this.moves[this.moves.length - 1], san: mv.san, ply: this.moves.length, color: mv.color, by: seat, name: this.seatName(seat), mine: true });
    this.step();
    return mv.san;
  }

  /** Resign for the team; `by` = the player who pressed it (shown on the end card), if known. */
  resign(by: Seat | null = null) {
    if (this.result || this.disposed) return;
    this.resignPly = this.moves.length;
    this.resignBy = by === 'host' || by === 'guest' ? by : null;
    this.step();
  }

  private begin(game: number) {
    this.stopBoss();
    this.game = game;
    this.moves = [];
    this.resignPly = null;
    this.resignBy = null;
    this.taunt = null;
    this.recent = [];
    this.said = [];
    this.reacted = -1;
    this.verdicts = {};
    this.saved = false;
    this.result = null;
    this.trend = { state: 'even' };
    this.c = new Chess();
    this.boss.newGame?.();
    this.emit('newGame', { game, teamColor: this.teamColor() });
    this.emit('bothConnected', { game, host: this.names[0], guest: this.names[1], teamColor: this.teamColor() });
    this.say('start', null, null);
    this.step();
  }

  private stopBoss() {
    this.job?.ac.abort();
    this.job = null;
    if (this.slowTimer) clearTimeout(this.slowTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.slowTimer = this.retryTimer = null;
  }

  /** After any change: result, boss turn, events, save. */
  private step() {
    if (this.disposed) return;
    const tc = this.teamColor();
    if (!this.result) {
      const r = coopResult(this.moves, tc, this.resignPly, this.c);
      if (r) {
        this.result = r;
        this.stopBoss();
        this.emit('gameover', publicResult(r));
        this.say(endEvent(r, tc), null, null);
        if (this.history && !this.saved && this.moves.length) {
          this.saved = true;
          try {
            this.history.add({ pgn: this.pgn(), result: r.result, reason: r.reason, playerColor: tc, plies: this.moves.length, mode: 'coop-local' });
          } catch {
            /* ignore */
          }
        }
      }
    }
    const turn = this.turnInfo();
    if (turn) this.emit('turn', turn);
    if (this.slowTimer) clearTimeout(this.slowTimer);
    this.slowTimer = null;
    if (turn?.kind === 'team') {
      const n = this.moves.length;
      safe(() => this.boss.prefetch?.(this.c.fen()), undefined);
      if (n > 0)
        this.slowTimer = setTimeout(() => {
          if (this.moves.length === n && !this.result) this.say('slow', null, turn.name), this.emitChange();
        }, this.slowMs);
    } else if (turn?.kind === 'boss' && !this.job && !this.held) void this.bossTurn();
    this.persist();
    this.emitChange();
  }

  private emitChange() {
    this.emit('change', this.getState());
  }

  private async bossTurn() {
    const n = this.moves.length;
    const job = { ply: n, ac: new AbortController() };
    this.job = job;
    this.emit('bossThinking', true);
    const startedAt = Date.now();
    const stale = () => this.job !== job || this.disposed || !!this.result || this.moves.length !== n;
    try {
      const tc = this.teamColor();
      if (n > 0 && this.reacted < n && !isBossPly(n - 1, tc)) {
        const before = replay(this.moves.slice(0, n - 1))!;
        const fenBefore = before.fen();
        const uci = this.moves[n - 1];
        const mv = before.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
        const verdict = this.boss.classify ? await this.boss.classify(fenBefore, uci, { signal: job.ac.signal }) : null;
        if (stale()) return;
        this.reacted = n;
        const seat = teamSeat(n - 1, this.game);
        if (verdict) this.verdicts[n] = verdict.cls;
        this.say(teamMoveEvent(mv, verdict, this.trend, { ply: n, lastSwing: lastSwingPly(this.said) }), verdict?.cls ?? null, this.seatName(seat));
        this.emitChange();
      }
      const uci = await this.boss.move(this.c.fen(), { signal: job.ac.signal, startedAt });
      if (stale()) return;
      if (!uci) throw new Error('no boss move');
      const mv = this.c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      this.job = null;
      this.moves.push(mv.from + mv.to + (mv.promotion ?? ''));
      this.emit('bossThinking', false);
      this.emit('move', { uci: this.moves[this.moves.length - 1], san: mv.san, ply: this.moves.length, color: mv.color, by: 'boss', name: this.bossName, mine: false });
      this.step();
    } catch (e) {
      if (this.job !== job) return;
      this.job = null;
      this.emit('bossThinking', false);
      if (!isCancelled(e) && !this.disposed) this.retryTimer = setTimeout(() => this.step(), this.bossRetryMs);
      this.emitChange();
    }
  }

  private say(event: TauntEvent, moveClass: MoveClass | null, mover: string | null) {
    const ctx: TauntContext = {
      event,
      moveClass,
      phase: phaseOf(this.c),
      names: { host: this.names[0], guest: this.names[1], mover },
      teamColor: this.teamColor(),
      ply: this.moves.length,
      game: this.game,
      lastId: this.taunt?.id ?? null,
      recentIds: [...this.recent],
      said: [...this.said],
    };
    const id = pickTaunt(this.catalogue, ctx, this.random);
    if (!id) return;
    this.recent = [...this.recent, id].slice(-5);
    this.said = addSaid(this.said, { id, ply: this.moves.length, event });
    this.taunt = { q: (this.taunt?.q ?? 0) + 1, ply: this.moves.length, id, event, moveClass };
    this.emit('taunt', { ...this.taunt });
  }

  private persist() {
    if (!this.store) return;
    const s: LocalSaved = {
      game: this.game,
      tc0: this.tc0,
      names: this.names,
      moves: this.moves,
      resign: this.resignPly,
      resignBy: this.resignBy,
      taunt: this.taunt,
      recent: this.recent,
      said: this.said,
      reacted: this.reacted,
      verdicts: this.verdicts,
      saved: this.saved,
    };
    writeJson(this.store, LOCAL_KEY, s);
  }
}
