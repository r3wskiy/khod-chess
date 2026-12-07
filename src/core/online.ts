/**
 * Online play over the platform `room` capability — presence only (no emit).
 *
 * Every client keeps its whole state in its own presence (absolute, ≤ 4 KiB) and re-publishes it on every
 * change plus a heartbeat, so lost or reordered updates heal by themselves. Moves are merged with
 * validation: an opponent's list is accepted only if it extends ours with legal moves of the opponent's
 * colour (chess.js). Everything received from peers is untrusted and parsed by `parsePresence()`.
 *
 * Identity (see NOTES.md «Online identity»): ids written *inside* presence (cid, sid, opp) are only hints.
 * Trust decisions use what the platform stamps on every peer: `by` (durable user id, when the `user`
 * capability is granted) or `peer` (one open document). A seat is bound to the opponent's `by` when it is
 * known, else to its `peer`; a player who reloads (new `peer`, `by` null) reclaims the seat by publishing
 * the next link of a per-game hash chain (seat.ts) — only the holder of the secret in its localStorage can.
 *
 * Roles: the creator is the host; the first joiner is the guest; everyone else is a spectator. Colours swap
 * on each rematch (game number parity). Results are derived identically by every client from both
 * presences (`computeResult`): the earliest terminal event by ply wins (chess end, resign, flag / time
 * claim, draw agreement), and the move list is cut at that ply on every client.
 */
import { Chess } from 'chess.js';
import { Emitter, type GameOverReason } from './game.ts';
import { CHAIN_LEN, chainLink, isLaterLink, LINK_RE, newSecret } from './seat.ts';
import { createMemoryStore, readJson, writeJson, type KeyValueStore } from './storage.ts';

export type Color = 'w' | 'b';
export type Role = 'host' | 'guest' | 'spectator';

// ------------------------------------------------------------ platform room types

export interface RoomPeer {
  /** platform-stamped: one open document (stable across reconnects, new on reload) */
  peer: string;
  /** platform-stamped durable user id; null/absent unless the artifact declares the `user` capability */
  by?: string | null;
  isMe: boolean;
  sameTab?: boolean;
  presence: unknown;
  updatedAt?: number;
}
export interface NamedRoom {
  presence(patch: Record<string, unknown>): void;
  peers(): RoomPeer[];
  onPeers(fn: (peers: RoomPeer[]) => void): (() => void) | void;
  connected(): boolean;
  onConnection(fn: (connected: boolean) => void): (() => void) | void;
  leave(): void;
  /** optional (P2P transport): transport problems in Russian, null when resolved */
  onIssue?(fn: (msg: string | null) => void): (() => void) | void;
  /**
   * optional (P2P transport): true when the network answered that the game's host is not there (its address is
   * not registered); false while it is reachable or the answer is still pending (slow network).
   */
  hostMissing?(): boolean;
  /** optional (standalone multi-transport): how the other members are reached — 'direct' (WebRTC) or 'relay' */
  path?(): 'direct' | 'relay' | null;
}
/** The `room` capability (window.claude.use('room')) or the in-memory fake (room-fake.ts). */
export interface RoomTransport {
  join(name: string): NamedRoom | Promise<NamedRoom>;
  /**
   * optional (P2P transport): join knowing our role — the host's document becomes the hub; `create` makes a
   * taken room a code collision (rejects with an error named 'RoomTakenError' → a new code is drawn).
   */
  joinAs?(name: string, opts: { hub?: boolean; create?: boolean }): Promise<NamedRoom>;
}

// ------------------------------------------------------------ codes

/** No 0/o, 1/l/i — easy to read aloud and type. */
export const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export const CODE_LENGTH = 6;

/**
 * Codes carry their mode (so a guest just types the code): a «Вдвоём против Фишера» code has
 * (sum of alphabet indices) % 8 === 0, an ordinary game code never has. `kind` picks the class.
 */
const codeSum = (code: string) => [...code].reduce((a, ch) => a + Math.max(0, CODE_ALPHABET.indexOf(ch)), 0);
export const isCoopCode = (code: string): boolean => codeSum(code) % 8 === 0;
export function generateCode(random: () => number = secureRandom, kind: 'game' | 'coop' = 'game'): string {
  const N = CODE_ALPHABET.length;
  let s = '';
  for (let i = 0; i < CODE_LENGTH; i++) s += CODE_ALPHABET[Math.floor(random() * N) % N];
  const head = s.slice(0, -1);
  const last = CODE_ALPHABET.indexOf(s[s.length - 1]);
  if (kind === 'coop') {
    // the last character completes the checksum: one of the ~4 characters that make it 0 mod 8
    const fits = [...CODE_ALPHABET].filter((_, i) => (codeSum(head) + i) % 8 === 0);
    return head + fits[last % fits.length];
  }
  // ordinary game: step the last character out of the coop class (+1 or wrap −30, never ≡ 0 mod 8)
  return isCoopCode(s) ? head + CODE_ALPHABET[(last + 1) % N] : s;
}
/** User input → code, or null. Case, spaces and dashes are ignored. */
export function normalizeCode(input: string): string | null {
  const s = String(input ?? '').toLowerCase().replace(/[\s-]+/g, '');
  if (s.length !== CODE_LENGTH) return null;
  for (const ch of s) if (!CODE_ALPHABET.includes(ch)) return null;
  return s;
}
export const roomName = (code: string) => 'g-' + code;

export function secureRandom(): number {
  try {
    const a = new Uint32Array(1);
    globalThis.crypto.getRandomValues(a);
    return a[0] / 2 ** 32;
  } catch {
    return Math.random();
  }
}
export function randomId(n = 10): string {
  let s = '';
  for (let i = 0; i < n; i++) s += CODE_ALPHABET[Math.floor(secureRandom() * CODE_ALPHABET.length)];
  return s;
}

// ------------------------------------------------------------ compact move encoding

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const PROMO_CODES = ['', 'q', 'r', 'b', 'n'];
const sqIndex = (s: string) => s.charCodeAt(0) - 97 + (s.charCodeAt(1) - 49) * 8;
const sqName = (i: number) => String.fromCharCode(97 + (i % 8)) + String.fromCharCode(49 + Math.floor(i / 8));

/** UCI list → base64url of 2 bytes per ply (from 6 bits | to 6 bits | promotion 3 bits), ≈ 2.67 chars/ply. */
export function encodeMoves(moves: readonly string[]): string {
  const bytes: number[] = [];
  for (const m of moves) {
    const code = sqIndex(m) | (sqIndex(m.slice(2)) << 6) | (Math.max(0, PROMO_CODES.indexOf(m[4] ?? '')) << 12);
    bytes.push(code >> 8, code & 255);
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = i + 2 < bytes.length ? 4 : i + 1 < bytes.length ? 3 : 2;
    for (let k = 0; k < chars; k++) out += B64[(n >> (18 - 6 * k)) & 63];
  }
  return out;
}
/** Inverse of encodeMoves; null if the string is not a valid encoding. */
export function decodeMoves(s: string): string[] | null {
  if (typeof s !== 'string' || s.length % 4 === 1) return null;
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i += 4) {
    const chunk = s.slice(i, i + 4);
    let n = 0;
    for (let k = 0; k < 4; k++) {
      const v = k < chunk.length ? B64.indexOf(chunk[k]) : 0;
      if (v < 0) return null;
      n = (n << 6) | v;
    }
    const count = chunk.length - 1;
    for (let k = 0; k < count; k++) bytes.push((n >> (16 - 8 * k)) & 255);
  }
  if (bytes.length % 2) return null;
  const out: string[] = [];
  for (let i = 0; i < bytes.length; i += 2) {
    const code = (bytes[i] << 8) | bytes[i + 1];
    const from = code & 63;
    const to = (code >> 6) & 63;
    const p = code >> 12;
    if (p > 4 || from === to) return null;
    out.push(sqName(from) + sqName(to) + PROMO_CODES[p]);
  }
  return out;
}

// ------------------------------------------------------------ presence

export interface TimeControl {
  /** ms */
  base: number;
  /** ms added after each own move */
  inc: number;
}
/** Parsed presence. On the wire the move list is `mv` (encodeMoves); a plain `moves` array is also accepted. */
export interface Presence {
  v: 1;
  role: Role;
  /** persistent client id (localStorage) — a self-declared hint, never used for trust decisions */
  cid: string;
  /** connection session id (new on each join) — seq is ordered per session */
  sid: string;
  /** when this client first joined the game (tie-break between two would-be guests) */
  since: number;
  name: string;
  /** game number in this room; increases with each rematch */
  game: number;
  /** host: its colour in game 0 (colours alternate by game parity) */
  c0: Color | null;
  /** own colour in the current game (null for spectators) */
  color: Color | null;
  moves: string[];
  seq: number;
  hb: number;
  /** host: time control for the room */
  tc: TimeControl | null;
  /** cid of the bound opponent (hint: lets a reloaded guest recognise that the host chose it) */
  opp: string | null;
  /** platform identity of the bound opponent ('u:<by>' or 'p:<peer>') — spectators follow it */
  oid: string | null;
  /** seat chain link: index and value (seat.ts) */
  ki: number | null;
  kv: string | null;
  /** ply (moves.length) at which this side resigned / lost on time / offered, accepted, declined a draw */
  resign: number | null;
  flag: number | null;
  /** ply at which this side claimed that the opponent (to move there) ran out of time */
  claim: number | null;
  drawOffer: number | null;
  drawAccept: number | null;
  drawDecline: number | null;
  /** game number after which this side wants a rematch */
  rematch: number | null;
  /** own remaining ms after own last move; `ply` = moves.length when published */
  clock: { rem: number; ply: number } | null;
}

export const MAX_PRESENCE_BYTES = 4096;
/** Longest game the protocol carries; at this ply the game is drawn ('move-limit'). */
export const MAX_PLIES = 1000;
export const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
export const ID_RE = /^[a-z0-9]{4,24}$/;
export const OID_RE = /^[pu]:[\x21-\x7e]{1,120}$/;

export const isInt = (x: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): x is number =>
  typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max;
const optInt = (x: unknown, max = 100000): number | null => (isInt(x, 0, max) ? x : null);
const isColor = (x: unknown): x is Color => x === 'w' || x === 'b';

let encoder: TextEncoder | null = null;
/** UTF-8 length of a string (the platform limit is in bytes). */
export function utf8Bytes(s: string): number {
  try {
    encoder ??= new TextEncoder();
    return encoder.encode(s).length;
  } catch {
    return s.length * 3;
  }
}

/** Untrusted peer presence → Presence, or null if it is not a valid v1 game presence. */
export function parsePresence(raw: unknown): Presence | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let json: string;
  try {
    json = JSON.stringify(raw);
  } catch {
    return null;
  }
  if (json.length > MAX_PRESENCE_BYTES || utf8Bytes(json) > MAX_PRESENCE_BYTES) return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1) return null;
  if (r.role !== 'host' && r.role !== 'guest' && r.role !== 'spectator') return null;
  if (typeof r.cid !== 'string' || !ID_RE.test(r.cid)) return null;
  if (typeof r.sid !== 'string' || !ID_RE.test(r.sid)) return null;
  if (!isInt(r.seq) || !isInt(r.game, 0, 100000) || !isInt(r.since)) return null;
  let moves: unknown[];
  if (r.moves !== undefined) {
    if (!Array.isArray(r.moves)) return null;
    moves = r.moves;
  } else if (r.mv !== undefined) {
    const d = typeof r.mv === 'string' ? decodeMoves(r.mv) : null;
    if (!d) return null;
    moves = d;
  } else moves = [];
  if (moves.length > MAX_PLIES) return null;
  for (const m of moves) if (typeof m !== 'string' || !UCI_RE.test(m)) return null;
  let tc: TimeControl | null = null;
  if (r.tc && typeof r.tc === 'object') {
    const t = r.tc as Record<string, unknown>;
    if (isInt(t.base, 1000, 6 * 3600_000) && isInt(t.inc, 0, 600_000)) tc = { base: t.base, inc: t.inc };
  }
  let clock: Presence['clock'] = null;
  if (r.clock && typeof r.clock === 'object') {
    const c = r.clock as Record<string, unknown>;
    if (typeof c.rem === 'number' && Number.isFinite(c.rem) && isInt(c.ply, 0, MAX_PLIES))
      clock = { rem: Math.max(-1e9, Math.min(1e9, Math.round(c.rem))), ply: c.ply };
  }
  const name = typeof r.name === 'string' ? cleanName(r.name) : '';
  const ki = isInt(r.ki, 0, CHAIN_LEN - 1) ? r.ki : null;
  const kv = typeof r.kv === 'string' && LINK_RE.test(r.kv) ? r.kv : null;
  const link = ki !== null && kv !== null;
  return {
    v: 1,
    role: r.role,
    cid: r.cid,
    sid: r.sid,
    since: r.since,
    name,
    game: r.game,
    c0: isColor(r.c0) ? r.c0 : null,
    color: isColor(r.color) ? r.color : null,
    moves: moves as string[],
    seq: r.seq,
    hb: isInt(r.hb) ? r.hb : 0,
    tc,
    opp: typeof r.opp === 'string' && ID_RE.test(r.opp) ? r.opp : null,
    oid: typeof r.oid === 'string' && OID_RE.test(r.oid) ? r.oid : null,
    ki: link ? ki : null,
    kv: link ? kv : null,
    resign: optInt(r.resign, MAX_PLIES),
    flag: optInt(r.flag, MAX_PLIES),
    claim: optInt(r.claim, MAX_PLIES),
    drawOffer: optInt(r.drawOffer, MAX_PLIES),
    drawAccept: optInt(r.drawAccept, MAX_PLIES),
    drawDecline: optInt(r.drawDecline, MAX_PLIES),
    rematch: optInt(r.rematch),
    clock,
  };
}

/** Presence → what is published: the move list packed into `mv` (2 bytes/ply, base64url). */
export function wirePresence(p: Presence): Record<string, unknown> {
  const { moves, ...rest } = p;
  return { ...rest, mv: encodeMoves(moves) };
}

// ------------------------------------------------------------ names

export const NAME_MAX_GRAPHEMES = 24;
/** UTF-16 code units — bounds a name made of huge grapheme clusters (combining-mark towers) */
export const NAME_MAX_UNITS = 48;

// Cc control, Cf format (bidi marks/isolates, ZW*, U+061C, U+FEFF, U+2060…), Zl/Zp line/paragraph
// separators, Cs lone surrogates, Co private use.
const STRIP_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}]/gu;
const SPACE_RE = /\p{Zs}+/gu;
type Segmenter = { segment(s: string): Iterable<{ segment: string }> };
let segmenter: Segmenter | null | undefined;
function graphemes(s: string): string[] {
  if (segmenter === undefined) {
    try {
      const I = (globalThis as { Intl?: { Segmenter?: new (l?: string, o?: { granularity: string }) => Segmenter } }).Intl;
      segmenter = I?.Segmenter ? new I.Segmenter(undefined, { granularity: 'grapheme' }) : null;
    } catch {
      segmenter = null;
    }
  }
  if (segmenter) return Array.from(segmenter.segment(s), (x) => x.segment);
  return graphemesFallback(s);
}
/** Without Intl.Segmenter: code points, combining marks / variation selectors stay with their base. */
export function graphemesFallback(s: string): string[] {
  const out: string[] = [];
  for (const cp of Array.from(s)) {
    if (out.length && /^[\p{M}\u{FE00}-\u{FE0F}\u{1F3FB}-\u{1F3FF}]$/u.test(cp)) out[out.length - 1] += cp;
    else out.push(cp);
  }
  return out;
}

/**
 * Display names: plain text — control/format/separator characters removed, whitespace collapsed,
 * ≤ 24 grapheme clusters and ≤ 48 UTF-16 units, never cut inside a cluster or a surrogate pair.
 * Render with textContent; escape for PGN with `pgnTagValue` (notation.ts).
 */
export function cleanName(s: string, split: (s: string) => string[] = graphemes): string {
  let str: string;
  try {
    str = String(s);
  } catch {
    return '';
  }
  if (str.length > 1024) str = str.slice(0, 1024);
  str = str.replace(STRIP_RE, '').replace(SPACE_RE, ' ').trim();
  let out = '';
  let count = 0;
  for (const g of split(str)) {
    if (count >= NAME_MAX_GRAPHEMES || out.length + g.length > NAME_MAX_UNITS) break;
    out += g;
    count++;
  }
  return out.trim();
}

// ------------------------------------------------------------ rules helpers

const validCache = new Map<string, boolean>();
/** All moves legal from the start position (memoised by list). */
export function isLegalLine(moves: readonly string[]): boolean {
  const key = moves.join(' ');
  const hit = validCache.get(key);
  if (hit !== undefined) return hit;
  const ok = replay(moves) !== null;
  if (validCache.size > 200) validCache.clear();
  validCache.set(key, ok);
  return ok;
}
/** chess.js position after `moves` from the start, or null if any is illegal. */
export function replay(moves: readonly string[]): Chess | null {
  const c = new Chess();
  for (const m of moves) {
    try {
      c.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
    } catch {
      return null;
    }
  }
  return c;
}
export function isPrefix(a: readonly string[], b: readonly string[]): boolean {
  if (a.length > b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
const moverOf = (ply: number): Color => (ply % 2 === 0 ? 'w' : 'b');
const other = (c: Color): Color => (c === 'w' ? 'b' : 'w');
/** Host colour in game `g` given its colour in game 0. */
export const hostColor = (c0: Color, game: number): Color => (game % 2 === 0 ? c0 : other(c0));

export interface OnlineResult {
  result: '1-0' | '0-1' | '1/2-1/2';
  reason: GameOverReason;
  winner?: Color;
}
/** computeResult's answer: the result plus the ply at which the game ended (moves after it are void). */
export type EndedResult = OnlineResult & { ply: number };

export interface SideInfo {
  resign: number | null;
  flag: number | null;
  drawOffer: number | null;
  drawAccept: number | null;
  /** this side claims the opponent ran out of time at this ply (the opponent is to move there) */
  claim?: number | null;
}
const NO_SIDE: SideInfo = { resign: null, flag: null, drawOffer: null, drawAccept: null, claim: null };

/**
 * Deterministic result from the move list and both sides' flags (absolute-state merge rule).
 *
 * Terminal events and their plies: resign / flag at the published ply; a time claim by X at k = flag of
 * the side to move at k (ignored if X itself is to move at k); a draw agreement at k = offer by one side
 * at k plus accept (or offer) by the other at k, void if a move after k was made by anyone but the offerer
 * (valid: n ≤ k, or n = k + 1 and the offerer was to move at k — its move was in flight when the accept
 * was sent); the chess.js end of the position after all n moves (ply n); MAX_PLIES → draw.
 * The **earliest ply wins** (ties: chess end, resign W/B, flag W/B, agreement); moves after that ply are
 * void (every client cuts its list there), so all clients converge on one result and one move list.
 */
export function computeResult(
  moves: readonly string[],
  w: SideInfo = NO_SIDE,
  b: SideInfo = NO_SIDE,
  /** the position after `moves`, if already built (saves a replay) */
  position?: Chess,
): EndedResult | null {
  const n = moves.length;
  const win = (winner: Color, reason: GameOverReason, ply: number): EndedResult => ({ result: winner === 'w' ? '1-0' : '0-1', reason, winner, ply });
  const draw = (reason: GameOverReason, ply: number): EndedResult => ({ result: '1/2-1/2', reason, ply });

  type Ev = { ply: number; order: number; color: Color; kind: 'resign' | 'flag' | 'agree' };
  const evs: Ev[] = [];
  for (const [color, s] of [['w', w], ['b', b]] as const) {
    if (s.resign !== null) evs.push({ ply: s.resign, order: 1, color, kind: 'resign' });
    if (s.flag !== null) evs.push({ ply: s.flag, order: 2, color, kind: 'flag' });
    const cl = s.claim ?? null;
    if (cl !== null && moverOf(cl) !== color) evs.push({ ply: cl, order: 2, color: other(color), kind: 'flag' });
  }
  for (const [color, s, o] of [['w', w, b], ['b', b, w]] as const) {
    const k = s.drawOffer;
    if (k === null || !(o.drawAccept === k || o.drawOffer === k)) continue;
    if (n <= k || (n === k + 1 && moverOf(k) === color)) evs.push({ ply: k, order: 3, color, kind: 'agree' });
  }
  evs.sort((x, y) => x.ply - y.ply || x.order - y.order || (x.color === 'w' ? -1 : 1));
  const e = evs[0];

  // the chess end of the full list counts only if no event came earlier
  if (!e || e.ply >= n) {
    const c = position ?? replay(moves);
    if (!c) return null;
    if (c.isCheckmate()) return win(other(c.turn()), 'checkmate', n);
    if (c.isStalemate()) return draw('stalemate', n);
    if (c.isInsufficientMaterial()) return draw('insufficient', n);
    if (c.isThreefoldRepetition()) return draw('threefold', n);
    if (c.isDrawByFiftyMoves()) return draw('fifty-moves', n);
    if (!e && n >= MAX_PLIES) return draw('move-limit', n);
  }
  if (!e) return null;
  if (e.kind === 'resign') return win(other(e.color), 'resign', e.ply);
  if (e.kind === 'agree') return draw('agreement', e.ply);
  // on time: the winner needs mating material in the position at that ply
  const winner = other(e.color);
  const at = e.ply >= n ? (position ?? replay(moves)) : replay(moves.slice(0, e.ply));
  if (!at) return null;
  const hasMaterial = at.board().some((row) => row.some((p) => p && p.color === winner && p.type !== 'k'));
  return hasMaterial ? win(winner, 'timeout', e.ply) : draw('timeout', e.ply);
}

const sameResult = (a: OnlineResult | null, b: OnlineResult | null) =>
  !!a && !!b && a.result === b.result && a.reason === b.reason && a.winner === b.winner;
const publicResult = (r: EndedResult): OnlineResult => {
  const out: OnlineResult = { result: r.result, reason: r.reason };
  if (r.winner) out.winner = r.winner;
  return out;
};

// ------------------------------------------------------------ OnlineGame

export type OnlineStatus =
  /** joining the room */
  | 'connecting'
  /** no opponent yet (host before the guest came / guest before the host is there) */
  | 'waiting'
  /** both players present */
  | 'playing'
  /** opponent gone for > disconnectMs */
  | 'opponent-away'
  /** our own connection is down */
  | 'offline'
  | 'over'
  | 'left';

export const STATUS_LABELS: Record<OnlineStatus, string> = {
  connecting: 'Подключение…',
  waiting: 'Ожидание соперника',
  playing: 'Соперник подключился',
  'opponent-away': 'Соперник отключился',
  offline: 'Нет связи',
  over: 'Партия окончена',
  left: 'Вы вышли из партии',
};

export const ONLINE_UNAVAILABLE =
  'Игра по сети работает в приложении Claude, когда владелец открыл доступ к приложению. Попросите доступ и войдите в Claude';

export interface ClockState {
  w: number;
  b: number;
  /** colour whose clock is running now, or null */
  running: Color | null;
  tc: TimeControl;
}

export interface OnlineState {
  code: string;
  role: Role;
  status: OnlineStatus;
  game: number;
  /** own colour (players); null for spectators and for a guest that has not seen the host yet */
  myColor: Color | null;
  myName: string;
  /** names by colour (spectators get both) */
  white: string;
  black: string;
  opponentName: string;
  opponentPresent: boolean;
  moves: string[];
  fen: string;
  turn: Color;
  result: OnlineResult | null;
  /** pending draw offer for the current ply */
  drawOffer: 'me' | 'opponent' | null;
  rematch: { me: boolean; opponent: boolean };
  clock: ClockState | null;
  spectators: number;
  connected: boolean;
  /** transport problem to show (P2P: blocked network, no signalling), or null */
  issue: string | null;
  /** P2P: the signalling server says the host is not registered (true) / not known to be missing (false);
   *  null when the transport cannot tell (the platform room) */
  hostMissing: boolean | null;
  /** standalone build: path to the other members ('direct' WebRTC / 'relay' MQTT); null = unknown / platform room */
  path: 'direct' | 'relay' | null;
}

export interface OnlineMoveEvent {
  uci: string;
  san: string;
  ply: number;
  color: Color;
  by: 'me' | 'opponent';
}

export interface OnlineEvents {
  /** any state change */
  change: OnlineState;
  move: OnlineMoveEvent;
  status: OnlineStatus;
  /** opponent present for the first time in this session (sound «соперник подключился») */
  opponentJoined: { name: string };
  opponentLeft: void;
  opponentReturned: void;
  drawOffered: void;
  drawDeclined: void;
  rematchOffered: void;
  /** a new game started in this room (first game or rematch) */
  newGame: { game: number; myColor: Color | null };
  /**
   * The game ended while this client was following it live (once per game). Not emitted when a game is
   * re-opened already finished (restored from storage, or first seen finished) — nothing is replayed.
   */
  gameover: OnlineResult;
  /** an announced result was replaced by one at an earlier ply (rare race, e.g. accept vs. the offerer's mating move) */
  resultChanged: OnlineResult;
  role: Role;
  /** another document of the same player (newer tab / reload) took this seat; this one stopped */
  superseded: void;
}

export interface OnlineOptions {
  store?: KeyValueStore;
  /** opponent missing for this long → 'opponent-away' (default 5000) */
  disconnectMs?: number;
  /** heartbeat re-publish interval (default 2000) */
  heartbeatMs?: number;
  /** internal tick (default 250) */
  tickMs?: number;
}

/** A seat bound to platform-stamped identity: user id when known, else the document (+ hash-chain anchor). */
export interface SeatBinding {
  peer: string;
  by: string | null;
  /** last verified chain link of the seat holder */
  ki: number;
  kv: string;
}
/** A peer's presence together with its platform-stamped identity. */
interface Seen {
  p: Presence;
  peer: string;
  by: string | null;
}

interface SavedGame {
  code: string;
  role: Role;
  since: number;
  name: string;
  game: number;
  c0: Color | null;
  tc: TimeControl | null;
  moves: string[];
  seq: number;
  opp: string | null;
  oppName: string;
  /** opponent seat binding (platform identity + chain anchor) */
  oppSeat?: SeatBinding | null;
  /** own seat secret and the last chain index published */
  secret?: string;
  ki?: number;
  resign: number | null;
  flag: number | null;
  claim?: number | null;
  drawOffer: number | null;
  drawAccept: number | null;
  drawDecline: number | null;
  rematch: number | null;
  rem: number | null;
  /** wall time when our turn started (own clock) */
  turnStart: number | null;
  /** wall time when the opponent's turn started (our last move) + its last published clock */
  oppTurnStart?: number | null;
  oppClock?: { rem: number; ply: number } | null;
  endClock?: { w: number; b: number } | null;
  /** the result of the current game, once over (with its end ply) */
  result?: EndedResult | null;
  savedAt: number;
}
interface SavedAll {
  cid: string;
  games: SavedGame[];
}
const STORE_KEY = 'online.v1';
const MAX_SAVED = 10;
/** time claim against an absent opponent: its clock must be this far below zero */
export const CLAIM_GRACE_AWAY = 1000;
/** … and against a present opponent whose client did not flag itself (frozen / throttled tab) */
export const CLAIM_GRACE_PRESENT = 5000;
const ESCALATE_MS = 1500;

export interface SavedOnlineGame {
  code: string;
  role: Role;
  opponentName: string;
  plies: number;
  savedAt: number;
  over: boolean;
}

/** Saved online games (newest first) — for a «Продолжить» list. */
export function savedOnlineGames(store: KeyValueStore): SavedOnlineGame[] {
  const all = readJson<SavedAll | null>(store, STORE_KEY, null);
  if (!all || !Array.isArray(all.games)) return [];
  return all.games
    .filter((g) => g && typeof g.code === 'string' && g.role !== 'spectator')
    .map((g) => ({
      code: g.code,
      role: g.role,
      opponentName: g.oppName ?? '',
      plies: g.moves?.length ?? 0,
      savedAt: g.savedAt ?? 0,
      over: isSavedOver(g),
    }))
    .sort((a, b) => b.savedAt - a.savedAt);
}
/** A saved record is finished: persisted result, own resign/flag, or a finished position. */
export function isSavedOver(g: { result?: unknown; resign?: unknown; flag?: unknown; moves?: unknown }): boolean {
  if (g.result || g.resign != null || g.flag != null) return true;
  const moves = Array.isArray(g.moves) ? g.moves.filter((m): m is string => typeof m === 'string') : [];
  return !!computeResult(moves);
}

export class OnlineGame extends Emitter<OnlineEvents> {
  private store: KeyValueStore;
  private disconnectMs: number;
  private heartbeatMs: number;
  private tickMs: number;

  private room: NamedRoom | null = null;
  private unsubs: (() => void)[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastBeat = 0;

  private cid: string;
  private sid = randomId();
  private code = '';
  private role: Role = 'guest';
  private since = 0;
  private name = '';
  private game = 0;
  private c0: Color | null = null;
  private tc: TimeControl | null = null;
  private moves: string[] = [];
  private seq = 0;
  private hb = 0;
  private opp: string | null = null;
  private oppName = '';
  private oppSeat: SeatBinding | null = null;
  private secret: string | null = null;
  private ki = 0;
  private lastEscalate = 0;
  private resignPly: number | null = null;
  private flagPly: number | null = null;
  private claimPly: number | null = null;
  private drawOfferPly: number | null = null;
  private drawAcceptPly: number | null = null;
  private drawDeclinePly: number | null = null;
  private rematchGame: number | null = null;
  private rem: number | null = null;
  private turnStart: number | null = null;
  /** wall time our last move was made (the opponent's clock runs from it) */
  private oppTurnStart: number | null = null;
  /** opponent's last published clock in this game (kept while it is away and across reloads) */
  private oppClock: { rem: number; ply: number } | null = null;
  /** both clocks at the moment the game ended */
  private endClock: { w: number; b: number } | null = null;
  /** accept our own moves from the opponent's list until we synced once (lost local state) */
  private restoring = false;

  private oppP: Presence | null = null;
  private oppSeen = 0;
  private oppPresent = false;
  private oppEverSeen = false;
  private oppAway = false;
  /** last accepted (sid, seq) per platform peer */
  private seqs = new Map<string, { sid: string; seq: number }>();
  /** spectator view */
  private spec: { host: Presence | null; guest: Presence | null } = { host: null, guest: null };
  private specHostSeat: SeatBinding | null = null;
  private spectators = 0;
  private connectedFlag = false;
  private issue: string | null = null;
  private result: EndedResult | null = null;
  /** the current game was seen unfinished in this session → its end is a live transition (gameover) */
  private seenLive = false;
  private overEmitted = -1;
  private status: OnlineStatus = 'connecting';
  private announcedOffer: string | null = null;
  private announcedRematch: number | null = null;
  private left = false;

  private transport: RoomTransport;

  constructor(transport: RoomTransport, opts: OnlineOptions = {}) {
    super();
    this.transport = transport;
    this.store = opts.store ?? createMemoryStore();
    this.disconnectMs = opts.disconnectMs ?? 5000;
    this.heartbeatMs = opts.heartbeatMs ?? 2000;
    this.tickMs = opts.tickMs ?? 250;
    const all = this.loadAll();
    this.cid = all.cid;
  }

  // ---------------------------------------------------------------- lifecycle

  /** Create a game as host. Returns the code to share. color 'random' picks one. */
  async create(opts: { name: string; color?: Color | 'random'; timeControl?: TimeControl | null; code?: string }): Promise<string> {
    const code = opts.code ? normalizeCode(opts.code) : generateCode();
    if (!code) throw new Error('Неверный код партии');
    const color = opts.color === 'w' || opts.color === 'b' ? opts.color : secureRandom() < 0.5 ? 'w' : 'b';
    this.reset(code);
    this.role = 'host';
    this.name = cleanName(opts.name) || 'Игрок';
    this.c0 = color;
    this.tc = opts.timeControl && opts.timeControl.base > 0 ? { base: Math.round(opts.timeControl.base), inc: Math.max(0, Math.round(opts.timeControl.inc)) } : null;
    this.rem = this.tc?.base ?? null;
    this.newSeat();
    this.seenLive = true;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.connect(true);
        break;
      } catch (e) {
        // P2P: the code is held by another live game → draw a new one (an explicit code is kept)
        if (!(e instanceof Error && e.name === 'RoomTakenError') || opts.code || attempt >= 4) throw e;
        this.code = generateCode();
        this.left = false;
      }
    }
    this.emit('newGame', { game: this.game, myColor: this.myColor() });
    return this.code;
  }

  /** Join by code as guest (or spectator if the game already has two players). Resumes a saved game with this code. */
  async join(codeInput: string, name: string): Promise<void> {
    const code = normalizeCode(codeInput);
    if (!code) throw new Error('Неверный код партии');
    this.reset(code);
    const saved = this.loadAll().games.find((g) => g.code === code);
    if (saved) this.restore(saved);
    else {
      this.role = 'guest';
      this.restoring = true; // nothing local — adopt the agreed game from the host
      this.newSeat();
    }
    if (name) this.name = cleanName(name) || this.name || 'Игрок';
    if (!this.name) this.name = 'Игрок';
    await this.connect();
  }

  /** Leave the room (the game stays saved for reconnecting with the same code). */
  leave() {
    if (this.left) return;
    this.persist();
    this.stop();
    this.setStatus('left');
  }

  private stop() {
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

  /** Forget a saved game. */
  forget(code: string) {
    const all = this.loadAll();
    all.games = all.games.filter((g) => g.code !== code);
    writeJson(this.store, STORE_KEY, all);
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
    this.oppName = '';
    this.oppSeat = null;
    this.specHostSeat = null;
    this.secret = null;
    this.ki = 0;
    this.seqs.clear();
    this.clearGameFlags();
    this.result = null;
    this.seenLive = false;
    this.restoring = false;
  }

  private newSeat() {
    this.secret = newSecret();
    this.ki = 0;
  }

  private clearGameFlags() {
    this.resignPly = this.flagPly = this.claimPly = this.drawOfferPly = this.drawAcceptPly = this.drawDeclinePly = null;
    this.rematchGame = null;
    this.rem = this.tc?.base ?? null;
    this.turnStart = null;
    this.oppTurnStart = null;
    this.oppClock = null;
    this.endClock = null;
    this.announcedOffer = null;
  }

  private restore(s: SavedGame) {
    this.role = s.role;
    this.since = s.since || this.since;
    this.name = s.name || '';
    this.game = s.game | 0;
    this.c0 = s.c0;
    this.tc = s.tc;
    const okList = Array.isArray(s.moves) && s.moves.length <= MAX_PLIES && s.moves.every((m) => typeof m === 'string' && UCI_RE.test(m));
    this.moves = okList && isLegalLine(s.moves) ? [...s.moves] : [];
    this.seq = s.seq | 0;
    this.opp = s.opp;
    this.oppName = s.oppName || '';
    this.oppSeat = validSeat(s.oppSeat) ? { ...s.oppSeat } : null;
    if (typeof s.secret === 'string' && LINK_RE.test(s.secret)) {
      this.secret = s.secret;
      // a new document: publish the next link of the chain (a copy of an older one proves nothing)
      this.ki = Math.min(CHAIN_LEN - 1, (isInt(s.ki, 0, CHAIN_LEN - 1) ? s.ki : 0) + 1);
    } else this.newSeat();
    this.resignPly = s.resign;
    this.flagPly = s.flag;
    this.claimPly = s.claim ?? null;
    this.drawOfferPly = s.drawOffer;
    this.drawAcceptPly = s.drawAccept;
    this.drawDeclinePly = s.drawDecline;
    this.rematchGame = s.rematch;
    this.rem = s.rem ?? this.tc?.base ?? null;
    this.turnStart = s.turnStart;
    this.oppTurnStart = typeof s.oppTurnStart === 'number' ? s.oppTurnStart : null;
    this.oppClock = s.oppClock && typeof s.oppClock.rem === 'number' && isInt(s.oppClock.ply) ? { rem: s.oppClock.rem, ply: s.oppClock.ply } : null;
    this.endClock = s.endClock && typeof s.endClock.w === 'number' && typeof s.endClock.b === 'number' ? { w: s.endClock.w, b: s.endClock.b } : null;
    const r = s.result;
    if (r && typeof r === 'object' && isInt(r.ply, 0, MAX_PLIES) && r.ply <= this.moves.length && typeof r.result === 'string' && typeof r.reason === 'string') {
      this.result = { ...r };
      this.moves = this.moves.slice(0, r.ply);
      this.overEmitted = this.game; // announced in an earlier session
    }
    this.seenLive = !this.result;
    this.restoring = false;
  }

  private async connect(create = false) {
    this.setStatus('connecting');
    let room: NamedRoom;
    try {
      const t = this.transport;
      room = t.joinAs ? await t.joinAs(roomName(this.code), { hub: this.role === 'host', create }) : await t.join(roomName(this.code));
    } catch (e) {
      this.setStatus('offline');
      throw e instanceof Error ? e : new Error(String(e));
    }
    if (this.left) {
      try {
        room.leave();
      } catch {
        /* ignore */
      }
      return;
    }
    this.room = room;
    const u1 = room.onPeers(() => this.sync());
    const u2 = room.onConnection((c) => {
      this.connectedFlag = c;
      if (c) {
        this.sid = randomId(); // server presence was lost — new session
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
    this.oppSeen = Date.now(); // grace period before «соперник отключился»
    if (this.role !== 'spectator') this.computeAndAnnounce(null);
    this.persist();
    this.publish();
    this.sync();
  }

  // ---------------------------------------------------------------- public queries

  myColor(): Color | null {
    if (this.role === 'spectator') return null;
    const c0 = this.role === 'host' ? this.c0 : this.c0 ? other(this.c0) : null;
    return c0 ? hostColor(c0, this.game) : null;
  }

  /** Current chess.js position of the agreed game (a fresh copy — safe to mutate). */
  chess(): Chess {
    const c = new Chess();
    for (const m of this.viewMoves()) c.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
    return c;
  }
  fen(): string {
    return this.pos().fen();
  }

  private memo: { moves: string[]; chess: Chess } = { moves: [], chess: new Chess() };
  /** Position after viewMoves(), built incrementally (read-only!). */
  private pos(): Chess {
    const list = this.viewMoves();
    const m = this.memo;
    if (!isPrefix(m.moves, list)) this.memo = { moves: [], chess: new Chess() };
    const cur = this.memo;
    for (let i = cur.moves.length; i < list.length; i++) {
      const u = list[i];
      cur.chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      cur.moves.push(u);
    }
    return cur.chess;
  }
  pgnMoves(): string[] {
    return [...this.viewMoves()];
  }
  isMyTurn(): boolean {
    const me = this.myColor();
    return !!me && !this.result && !this.left && moverOf(this.moves.length) === me && !!this.opp && this.moves.length < MAX_PLIES;
  }
  legalMoves(square?: string) {
    if (!this.isMyTurn()) return [];
    const c = this.pos();
    return square ? c.moves({ square: square as never, verbose: true }) : c.moves({ verbose: true });
  }

  getState(): OnlineState {
    const moves = [...this.viewMoves()];
    const c = this.pos();
    const me = this.myColor();
    let white = '';
    let black = '';
    if (this.role === 'spectator') {
      const h = this.spec.host;
      const g = this.spec.guest;
      if (h?.c0) {
        const hc = hostColor(h.c0, h.game);
        white = hc === 'w' ? h.name : (g?.name ?? '');
        black = hc === 'b' ? h.name : (g?.name ?? '');
      }
    } else if (me) {
      white = me === 'w' ? this.name : this.oppName;
      black = me === 'b' ? this.name : this.oppName;
    }
    const n = this.moves.length;
    let drawOffer: OnlineState['drawOffer'] = null;
    if (this.role !== 'spectator' && !this.result) {
      if (this.drawOfferPly === n) drawOffer = 'me';
      else if (this.oppP && this.oppP.game === this.game && this.oppP.drawOffer === n && this.drawDeclinePly !== n) drawOffer = 'opponent';
    }
    return {
      code: this.code,
      role: this.role,
      status: this.status,
      game: this.role === 'spectator' ? (this.spec.host?.game ?? 0) : this.game,
      myColor: me,
      myName: this.name,
      white,
      black,
      opponentName: this.oppName,
      opponentPresent: this.oppPresent,
      moves,
      fen: c.fen(),
      turn: c.turn(),
      result: this.result ? publicResult(this.result) : null,
      drawOffer,
      rematch: {
        me: this.rematchGame === this.game,
        opponent: !!this.oppP && this.oppP.rematch === this.game && this.oppP.game === this.game,
      },
      clock: this.clocks(),
      spectators: this.spectators,
      connected: this.connectedFlag,
      issue: this.issue,
      hostMissing: this.room?.hostMissing ? safe(() => this.room!.hostMissing!() === true, false) : null,
      path: this.room?.path ? safe(() => this.room!.path!() ?? null, null) : null,
    };
  }

  /** Clocks now (ms, may be ≤ 0 for a flagged side) — poll it from the UI (rAF / 100 ms). */
  clocks(now = Date.now()): ClockState | null {
    const tc = this.role === 'spectator' ? (this.spec.host?.tc ?? null) : this.tc;
    if (!tc) return null;
    if (this.role === 'spectator') {
      const h = this.spec.host;
      const g = this.spec.guest;
      const hc = h?.c0 ? hostColor(h.c0, h.game) : 'w';
      const remOf = (p: Presence | null) => (p?.clock && p.game === h?.game ? p.clock.rem : tc.base);
      const w = hc === 'w' ? remOf(h) : remOf(g);
      const b = hc === 'b' ? remOf(h) : remOf(g);
      return { w, b, running: null, tc };
    }
    const me = this.myColor();
    if (!me) return { w: tc.base, b: tc.base, running: null, tc };
    if (this.result && this.endClock) return { w: this.endClock.w, b: this.endClock.b, running: null, tc };
    const n = this.moves.length;
    const timed = n >= 2 && !this.result;
    const turn = moverOf(n);
    let mine = this.rem ?? tc.base;
    if (timed && turn === me && this.turnStart !== null) mine -= now - this.turnStart;
    // the opponent's clock: its last published remaining time, running since our last move
    let theirs = this.oppClock?.rem ?? tc.base;
    if (timed && turn !== me && this.oppTurnStart !== null) theirs -= now - this.oppTurnStart;
    return {
      w: me === 'w' ? mine : theirs,
      b: me === 'b' ? mine : theirs,
      running: timed ? turn : null,
      tc,
    };
  }

  // ---------------------------------------------------------------- actions

  /** Make own move ('e2e4' / 'e7e8q' / {from,to,promotion}). Returns the SAN or null if not allowed. */
  move(input: string | { from: string; to: string; promotion?: string }): string | null {
    if (!this.isMyTurn() || this.left) return null;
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
    const san = full.san;
    const now = Date.now();
    if (this.tc && this.moves.length >= 2) {
      const left = (this.rem ?? this.tc.base) - (this.turnStart !== null ? now - this.turnStart : 0);
      if (left <= 0) {
        this.doFlag();
        return null;
      }
      this.rem = left + this.tc.inc;
    }
    const real = full.from + full.to + (full.promotion ?? '');
    this.moves.push(real);
    this.turnStart = null;
    this.oppTurnStart = now;
    this.restoring = false;
    this.bump();
    this.emit('move', { uci: real, san, ply: this.moves.length, color: full.color, by: 'me' });
    this.afterChange();
    return san;
  }

  resign() {
    if (!this.canAct()) return;
    this.resignPly = this.moves.length;
    this.bump();
    this.afterChange();
  }
  offerDraw() {
    if (!this.canAct() || this.drawOfferPly === this.moves.length) return;
    const n = this.moves.length;
    if (this.oppP?.game === this.game && this.oppP.drawOffer === n) {
      this.acceptDraw();
      return;
    }
    this.drawOfferPly = n;
    this.bump();
    this.afterChange();
  }
  /** Accept the opponent's offer — only for the ply it was made at (= our current ply). */
  acceptDraw() {
    if (!this.canAct()) return;
    const n = this.moves.length;
    if (!(this.oppP?.game === this.game && this.oppP.drawOffer === n)) return;
    this.drawAcceptPly = n;
    this.bump();
    this.afterChange();
  }
  declineDraw() {
    if (!this.canAct()) return;
    const n = this.moves.length;
    if (!(this.oppP?.game === this.game && this.oppP.drawOffer === n)) return;
    this.drawDeclinePly = n;
    this.bump();
    this.afterChange();
  }
  /** Ask for (or agree to) a rematch after the game is over. Colours swap. */
  requestRematch() {
    if (this.role === 'spectator' || !this.result || this.left) return;
    if (this.rematchGame === this.game) return;
    this.rematchGame = this.game;
    this.bump();
    this.afterChange();
  }

  private canAct() {
    return this.role !== 'spectator' && !this.result && !this.left && !!this.opp && !!this.myColor();
  }

  private doFlag() {
    if (this.flagPly !== null || this.result) return;
    this.flagPly = this.moves.length;
    this.bump();
    this.afterChange();
  }

  /** Win on time against an opponent whose clock ran out and who did not flag itself (see tick()). */
  private doClaim() {
    if (this.claimPly !== null || this.result) return;
    this.claimPly = this.moves.length;
    this.bump();
    this.afterChange();
  }

  // ---------------------------------------------------------------- presence

  private oid(): string | null {
    const s = this.oppSeat;
    if (!s) return null;
    return s.by ? 'u:' + s.by : 'p:' + s.peer;
  }

  /** Own presence (decoded form). */
  private presence(): Presence {
    const me = this.myColor();
    const player = this.role !== 'spectator';
    let kv: string | null = null;
    if (player && this.secret) {
      try {
        kv = chainLink(this.secret, this.ki);
      } catch {
        kv = null;
      }
    }
    return {
      v: 1,
      role: this.role,
      cid: this.cid,
      sid: this.sid,
      since: this.since,
      name: this.name,
      game: this.game,
      c0: this.role === 'host' ? this.c0 : null,
      color: me,
      moves: player ? this.moves : [],
      seq: this.seq,
      hb: this.hb,
      tc: this.role === 'host' ? this.tc : null,
      opp: this.opp,
      oid: player ? this.oid() : null,
      ki: kv ? this.ki : null,
      kv,
      resign: this.resignPly,
      flag: this.flagPly,
      claim: this.claimPly,
      drawOffer: this.drawOfferPly,
      drawAccept: this.drawAcceptPly,
      drawDecline: this.drawDeclinePly,
      rematch: this.rematchGame,
      clock: this.tc && player ? { rem: Math.round(this.rem ?? this.tc.base), ply: this.moves.length } : null,
    };
  }

  /** Size in UTF-8 bytes of our current presence JSON (must stay < 4 KiB). */
  presenceSize(): number {
    return utf8Bytes(JSON.stringify(wirePresence(this.presence())));
  }

  private publish() {
    if (!this.room || this.left) return;
    try {
      this.room.presence(wirePresence(this.presence()));
    } catch {
      /* transport hiccup — the heartbeat retries */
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
    const me = this.myColor();
    if (this.tc && me && !this.result && this.moves.length >= 2) {
      const n = this.moves.length;
      if (moverOf(n) === me) {
        // own flag
        if (this.turnStart !== null && (this.rem ?? this.tc.base) - (now - this.turnStart) <= 0) this.doFlag();
      } else if (this.oppTurnStart !== null && this.opp && this.connectedFlag) {
        // the opponent's clock ran out and its client did not flag (it is away, or frozen)
        const c = this.clocks(now);
        const theirs = c ? c[other(me)] : Infinity;
        if ((this.oppAway && !this.oppPresent && theirs <= -CLAIM_GRACE_AWAY) || (this.oppPresent && theirs <= -CLAIM_GRACE_PRESENT)) this.doClaim();
      }
    }
    if (!this.left) this.sync();
  }

  private peersSafe(): RoomPeer[] {
    if (!this.room) return [];
    const list = safe(() => this.room!.peers(), []);
    return Array.isArray(list) ? list : [];
  }

  /** Accept a presence only if it is not older than the last one from that document (peer) and session. */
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
      const p = parsePresence(peer.presence);
      if (!p) continue;
      others.push({ p, peer: peer.peer, by: typeof peer.by === 'string' && peer.by ? peer.by : null });
    }
    this.connectedFlag = safe(() => this.room!.connected(), this.connectedFlag);
    this.spectators = others.filter((s) => s.p.role === 'spectator').length;

    if (this.role !== 'spectator' && this.checkOwnSeat(others, now)) return;
    // own other tabs (same cid) are never opponents
    const rest = others.filter((s) => s.p.cid !== this.cid);
    if (this.role === 'spectator') this.syncSpectator(rest);
    else this.syncPlayer(rest, now);

    this.updateStatus(now);
    this.emit('change', this.getState());
  }

  /**
   * Another document presenting a later link of *our* chain is us in a newer tab (only we hold the
   * secret) → this document stops. Another document presenting exactly our current link copied it →
   * publish the next link, so the opponent can tell the copy from us.
   * @returns true when this document was superseded
   */
  private checkOwnSeat(others: Seen[], now: number): boolean {
    if (!this.secret) return false;
    let mine: string;
    try {
      mine = chainLink(this.secret, this.ki);
    } catch {
      return false;
    }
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

  private matchSeat(seat: SeatBinding, cands: Seen[]): Seen | null {
    return matchSeat(seat, cands, (peer) => this.seqs.delete(peer));
  }

  private bindSeat(c: Seen): SeatBinding {
    return bindSeat(c);
  }

  private pickOpponent(others: Seen[]): Seen | null {
    const want: Role = this.role === 'host' ? 'guest' : 'host';
    const cands = others.filter((s) => s.p.role === want);
    if (this.oppSeat) {
      const before = JSON.stringify(this.oppSeat);
      const m = this.matchSeat(this.oppSeat, cands);
      if (JSON.stringify(this.oppSeat) !== before) this.persist();
      return m;
    }
    // legacy record (bound by cid only, no seat): bind once to that cid
    if (this.opp) {
      const legacy = cands.find((s) => s.p.cid === this.opp) ?? null;
      if (legacy) this.oppSeat = this.bindSeat(legacy);
      return legacy;
    }
    // a host that already bound someone else is not ours
    const free = cands.filter((s) => !s.p.opp || s.p.opp === this.cid);
    free.sort((a, b) => a.p.since - b.p.since || (a.p.cid < b.p.cid ? -1 : 1));
    return free[0] ?? null;
  }

  private syncPlayer(others: Seen[], now: number) {
    const ps = others.map((s) => s.p);
    // the host we bound to chose another guest (two guests joined at once) → spectator
    if (this.role === 'guest' && this.oppSeat && this.moves.length === 0 && this.game === 0) {
      const h = this.matchSeat({ ...this.oppSeat }, others.filter((s) => s.p.role === 'host'));
      if (h && h.p.opp && h.p.opp !== this.cid) {
        this.becomeSpectator();
        this.syncSpectator(others);
        return;
      }
    }
    // an unbound guest becomes a spectator if the host is bound to someone else, or another guest
    // is already bound / came earlier
    if (this.role === 'guest' && !this.opp) {
      const hosts = ps.filter((p) => p.role === 'host');
      const chosen = hosts.some((h) => h.opp === this.cid);
      const hostTaken = hosts.length > 0 && hosts.every((h) => h.opp && h.opp !== this.cid);
      const rival = ps.some(
        (p) => p.role === 'guest' && (!!p.opp || p.since < this.since || (p.since === this.since && p.cid < this.cid)),
      );
      if (!chosen && (hostTaken || rival)) {
        this.becomeSpectator();
        this.syncSpectator(others);
        return;
      }
    }
    const s = this.pickOpponent(others);
    if (!s) {
      this.oppPresent = false;
      this.markLive();
      return;
    }
    const p = s.p;
    this.oppSeen = now;
    if (!this.oppPresent) {
      this.oppPresent = true;
      if (!this.oppEverSeen) {
        this.oppEverSeen = true;
        this.emit('opponentJoined', { name: p.name });
      } else if (this.oppAway) this.emit('opponentReturned');
      this.oppAway = false;
    }
    if (!this.fresh(s)) return;
    this.oppP = p;
    let changed = false;
    if (!this.oppSeat) {
      this.oppSeat = this.bindSeat(s);
      changed = true;
    }
    if (!this.opp) {
      this.opp = p.cid;
      changed = true;
    }
    if (p.name && p.name !== this.oppName) {
      this.oppName = p.name;
      changed = true;
    }
    if (this.role === 'guest') {
      if (p.c0 && p.c0 !== this.c0) {
        this.c0 = p.c0;
        changed = true;
      }
      const tcKey = JSON.stringify(p.tc);
      if (tcKey !== JSON.stringify(this.tc) && this.moves.length === 0) {
        this.tc = p.tc;
        this.rem = p.tc?.base ?? null;
        changed = true;
      }
    }
    // game number alignment (rematch / restore)
    if (p.game > this.game) {
      if ((this.result && this.rematchGame === this.game) || this.restoring) {
        this.startGame(p.game);
        changed = true;
      }
    }
    if (p.game === this.game) {
      if (p.clock && (!this.oppClock || this.oppClock.rem !== p.clock.rem || this.oppClock.ply !== p.clock.ply)) {
        this.oppClock = { ...p.clock };
        this.persist();
      }
      if (this.mergeMoves(p, now)) changed = true;
      if (this.handleOffers(p)) changed = true;
      if (this.restoring && isPrefix(p.moves, this.moves)) this.restoring = false;
      this.computeAndAnnounce(p);
      // both want a rematch
      if (this.result && this.rematchGame === this.game && p.rematch === this.game) {
        this.startGame(this.game + 1);
        changed = true;
      } else if (this.result && p.rematch === this.game && this.announcedRematch !== this.game) {
        this.announcedRematch = this.game;
        this.emit('rematchOffered');
      }
    }
    this.markLive();
    if (changed) this.bump();
  }

  /** The current game is known unfinished in this session (its later end is a live transition). */
  private markLive() {
    if (this.result || this.seenLive) return;
    if (this.role === 'spectator') {
      if (this.spec.host && this.spec.guest) this.seenLive = true;
    } else if (!this.restoring || this.oppP) this.seenLive = true;
  }

  private becomeSpectator() {
    this.role = 'spectator';
    this.moves = [];
    this.opp = null;
    this.oppSeat = null;
    this.secret = null;
    this.restoring = false;
    this.seenLive = false;
    this.forget(this.code);
    this.emit('role', 'spectator');
    this.seq++;
    this.publish();
  }

  private startGame(game: number) {
    this.game = game;
    this.moves = [];
    this.clearGameFlags();
    this.result = null;
    this.seenLive = true;
    this.announcedRematch = null;
    this.emit('newGame', { game, myColor: this.myColor() });
  }

  /** Accept the opponent's move list if it extends ours with legal opponent moves. */
  private mergeMoves(p: Presence, now: number): boolean {
    const me = this.myColor();
    if (!me) return false;
    let theirs = p.moves;
    // a finished game only takes moves up to its end ply (a lagging list catching up)
    if (this.result) theirs = theirs.slice(0, this.result.ply);
    if (theirs.length <= this.moves.length) return false;
    if (!isPrefix(this.moves, theirs)) return false;
    for (let i = this.moves.length; i < theirs.length; i++) {
      if (moverOf(i) === me && !this.restoring && !this.result) return false;
    }
    // apply the new moves to the cached position; roll back if any is illegal
    const c = this.pos();
    const start = this.moves.length;
    const events: OnlineMoveEvent[] = [];
    for (let i = start; i < theirs.length; i++) {
      const m = theirs[i];
      let mv;
      try {
        mv = c.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
      } catch {
        for (let k = start; k < i; k++) c.undo();
        return false;
      }
      events.push({ uci: m, san: mv.san, ply: i + 1, color: mv.color, by: moverOf(i) === me ? 'me' : 'opponent' });
    }
    this.memo.moves.push(...theirs.slice(start));
    this.moves = [...theirs];
    this.restoring = false;
    if (!this.result) {
      if (moverOf(this.moves.length) === me) {
        this.turnStart = now;
        this.oppTurnStart = null;
      } else {
        this.oppTurnStart = now;
        this.turnStart = null;
      }
    }
    for (const e of events) this.emit('move', e);
    return true;
  }

  private handleOffers(p: Presence): boolean {
    const n = this.moves.length;
    let changed = false;
    if (this.drawOfferPly !== null && p.drawDecline === this.drawOfferPly && this.drawOfferPly === n) {
      this.drawOfferPly = null;
      changed = true;
      this.emit('drawDeclined');
    }
    const key = `${this.game}:${n}`;
    if (p.drawOffer === n && this.drawDeclinePly !== n && this.drawAcceptPly !== n && this.drawOfferPly !== n && this.announcedOffer !== key && !this.result) {
      this.announcedOffer = key;
      this.emit('drawOffered');
    }
    return changed;
  }

  private sides(p: Presence | null): { w: SideInfo; b: SideInfo } {
    const me = this.myColor() ?? 'w';
    const mine: SideInfo = { resign: this.resignPly, flag: this.flagPly, drawOffer: this.drawOfferPly, drawAccept: this.drawAcceptPly, claim: this.claimPly };
    const theirs: SideInfo = p && p.game === this.game ? p : NO_SIDE;
    return me === 'w' ? { w: mine, b: theirs } : { w: theirs, b: mine };
  }

  private computeAndAnnounce(p: Presence | null) {
    const s = this.sides(p);
    const r = computeResult(this.moves, s.w, s.b, this.pos());
    this.apply(r);
  }

  /** Result monotonicity: a result is replaced only by one at an earlier ply (or the same ply, by the tie order). */
  private apply(r: EndedResult | null) {
    if (!r) return;
    if (!this.result) this.finish(r);
    else if (r.ply < this.result.ply || (r.ply === this.result.ply && !sameResult(r, this.result))) this.revise(r);
  }

  /** Cut the move list at the end ply (moves after the end are void on every client). */
  private cutAt(ply: number) {
    if (this.moves.length > ply) {
      this.moves = this.moves.slice(0, ply);
      this.memo = { moves: [], chess: new Chess() };
    }
  }

  private finish(r: EndedResult) {
    // clocks stop where they were when the game ended
    if (this.role !== 'spectator' && this.tc && !this.endClock) {
      const c = this.clocks();
      if (c) this.endClock = { w: c.w, b: c.b };
    }
    this.result = r;
    this.cutAt(r.ply);
    this.turnStart = null;
    this.oppTurnStart = null;
    this.persist();
    const game = this.role === 'spectator' ? (this.spec.host?.game ?? 0) : this.game;
    if (this.overEmitted !== game) {
      this.overEmitted = game;
      if (this.seenLive) this.emit('gameover', publicResult(r));
    }
  }

  private revise(r: EndedResult) {
    this.result = r;
    this.cutAt(r.ply);
    this.persist();
    this.emit('resultChanged', publicResult(r));
  }

  private afterChange() {
    this.computeAndAnnounce(this.oppP);
    this.updateStatus(Date.now());
    this.emit('change', this.getState());
  }

  private syncSpectator(others: Seen[]) {
    // host: trust on first sight, then followed by platform identity / seat chain; guest: the identity
    // the host published as its bound opponent (`oid`)
    const hostCands = others.filter((s) => s.p.role === 'host');
    let hostSeen: Seen | null;
    if (this.specHostSeat) hostSeen = this.matchSeat(this.specHostSeat, hostCands);
    else {
      hostSeen = [...hostCands].sort((a, b) => a.p.since - b.p.since)[0] ?? null;
      if (hostSeen) this.specHostSeat = this.bindSeat(hostSeen);
    }
    const guests = others.filter((s) => s.p.role === 'guest');
    let guestSeen: Seen | null;
    const oid = hostSeen?.p.oid;
    if (oid) guestSeen = guests.find((g) => (g.by !== null && 'u:' + g.by === oid) || 'p:' + g.peer === oid) ?? null;
    else if (hostSeen?.p.opp) guestSeen = guests.find((g) => g.p.cid === hostSeen!.p.opp) ?? null;
    else guestSeen = [...guests].sort((a, b) => a.p.since - b.p.since)[0] ?? null;

    const prevMoves = this.viewMoves();
    const prevGame = this.spec.host?.game;
    if (hostSeen && this.fresh(hostSeen)) this.spec.host = hostSeen.p;
    else if (!hostSeen) this.spec.host = null;
    if (guestSeen && this.fresh(guestSeen)) this.spec.guest = guestSeen.p;
    else if (!guestSeen) this.spec.guest = null;
    const h = this.spec.host;
    const g = this.spec.guest;
    this.oppPresent = !!(h && g);
    if (h && prevGame !== undefined && h.game !== prevGame) {
      this.result = null;
      this.seenLive = true;
      this.emit('newGame', { game: h.game, myColor: null });
    }
    const next = this.viewMoves();
    if (h && isPrefix(prevMoves, next) && next.length > prevMoves.length && h.game === prevGame) {
      const c = new Chess();
      prevMoves.forEach((m) => c.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] }));
      for (let i = prevMoves.length; i < next.length; i++) {
        const m = next[i];
        const mv = c.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
        this.emit('move', { uci: m, san: mv.san, ply: i + 1, color: mv.color, by: 'opponent' });
      }
    }
    if (h && h.c0) {
      const hc = hostColor(h.c0, h.game);
      const hs: SideInfo = h;
      const gs: SideInfo = g && g.game === h.game ? g : NO_SIDE;
      const all = this.mergedMoves();
      this.apply(computeResult(all, hc === 'w' ? hs : gs, hc === 'w' ? gs : hs, this.result ? undefined : this.pos()));
    }
    this.markLive();
  }

  /** Spectators: the longer of the host/guest lists when one extends the other (else the common prefix). */
  private mergedMoves(): readonly string[] {
    const h = this.spec.host;
    const g = this.spec.guest;
    const hm = h && isLegalLine(h.moves) ? h.moves : [];
    const gm = g && h && g.game === h.game && isLegalLine(g.moves) ? g.moves : [];
    if (isPrefix(hm, gm)) return gm;
    if (isPrefix(gm, hm)) return hm;
    let i = 0;
    while (i < hm.length && i < gm.length && hm[i] === gm[i]) i++;
    return hm.slice(0, i);
  }

  /** Agreed move list (own list for players; merged host/guest lists, cut at the end ply, for spectators). */
  private viewMoves(): readonly string[] {
    if (this.role !== 'spectator') return this.moves;
    const all = this.mergedMoves();
    return this.result && all.length > this.result.ply ? all.slice(0, this.result.ply) : all;
  }

  private updateStatus(now: number) {
    if (this.left) return;
    let s: OnlineStatus;
    if (!this.connectedFlag) s = 'offline';
    else if (this.result) s = 'over';
    else if (this.role === 'spectator') s = this.spec.host && this.spec.guest ? 'playing' : 'waiting';
    else if (!this.opp) s = 'waiting';
    else if (this.oppPresent) s = 'playing';
    else if (now - this.oppSeen > this.disconnectMs) s = 'opponent-away';
    else s = this.oppAway ? 'opponent-away' : this.oppEverSeen ? 'playing' : 'waiting';
    if (s === 'opponent-away' && !this.oppAway) {
      this.oppAway = true;
      this.emit('opponentLeft');
    }
    this.setStatus(s);
  }

  private setStatus(s: OnlineStatus) {
    if (s === this.status) return;
    this.status = s;
    this.emit('status', s);
  }

  // ---------------------------------------------------------------- persistence

  private loadAll(): SavedAll {
    const all = readJson<SavedAll | null>(this.store, STORE_KEY, null);
    if (all && typeof all.cid === 'string' && ID_RE.test(all.cid) && Array.isArray(all.games)) return all;
    const fresh: SavedAll = { cid: randomId(12), games: [] };
    writeJson(this.store, STORE_KEY, fresh);
    return fresh;
  }

  private persist() {
    if (!this.code || this.role === 'spectator' || this.left) return;
    const all = this.loadAll();
    const rec: SavedGame = {
      code: this.code,
      role: this.role,
      since: this.since,
      name: this.name,
      game: this.game,
      c0: this.c0,
      tc: this.tc,
      moves: [...this.moves],
      seq: this.seq,
      opp: this.opp,
      oppName: this.oppName,
      oppSeat: this.oppSeat ? { ...this.oppSeat } : null,
      secret: this.secret ?? undefined,
      ki: this.ki,
      resign: this.resignPly,
      flag: this.flagPly,
      claim: this.claimPly,
      drawOffer: this.drawOfferPly,
      drawAccept: this.drawAcceptPly,
      drawDecline: this.drawDeclinePly,
      rematch: this.rematchGame,
      rem: this.rem,
      turnStart: this.turnStart,
      oppTurnStart: this.oppTurnStart,
      oppClock: this.oppClock,
      endClock: this.endClock,
      result: this.result,
      savedAt: Date.now(),
    };
    all.games = [rec, ...all.games.filter((g) => g.code !== this.code)].slice(0, MAX_SAVED);
    writeJson(this.store, STORE_KEY, all);
  }
}

/** A peer's presence (anything with a seat-chain link) with its platform-stamped identity. */
export interface SeatCandidate {
  p: { ki: number | null; kv: string | null };
  peer: string;
  by: string | null;
}

/**
 * Find the holder of a bound seat among candidates and update the binding in place: same platform user
 * id; else a strictly later chain link (a reload / new tab of the seat holder — the deepest wins; a tie
 * between documents is ambiguous and binds nobody new); else the same document.
 * `onNewPeer(peer)` is called when the seat moves to another document (forget its stale seq).
 */
export function matchSeat<T extends SeatCandidate>(seat: SeatBinding, cands: T[], onNewPeer?: (peer: string) => void): T | null {
  let pool = cands;
  if (seat.by) {
    const same = cands.filter((c) => c.by === seat.by);
    if (same.length === 1) return rebindSeat(seat, same[0], onNewPeer);
    if (same.length > 1) pool = same;
  }
  const samePeer = pool.find((c) => c.peer === seat.peer) ?? null;
  let best: T[] = [];
  let bestKi = -1;
  for (const c of pool) {
    if (c.peer === seat.peer || c.p.ki === null || c.p.kv === null) continue;
    if (!seat.kv || !isLaterLink(seat.ki, seat.kv, c.p.ki, c.p.kv)) continue;
    if (c.p.ki > bestKi) {
      bestKi = c.p.ki;
      best = [c];
    } else if (c.p.ki === bestKi) best.push(c);
  }
  const peerAhead = !!samePeer && samePeer.p.ki !== null && samePeer.p.ki >= bestKi;
  if (best.length === 1 && !peerAhead) return rebindSeat(seat, best[0], onNewPeer);
  if (samePeer) return rebindSeat(seat, samePeer, onNewPeer);
  if (seat.by && pool !== cands) return rebindSeat(seat, pool[0], onNewPeer);
  return null;
}
function rebindSeat<T extends SeatCandidate>(seat: SeatBinding, c: T, onNewPeer?: (peer: string) => void): T {
  const later = c.p.ki !== null && c.p.kv !== null && !!seat.kv && isLaterLink(seat.ki, seat.kv, c.p.ki, c.p.kv);
  const samePeer = c.peer === seat.peer;
  if (!samePeer) {
    seat.peer = c.peer;
    onNewPeer?.(c.peer);
  }
  if (later) {
    seat.ki = c.p.ki!;
    seat.kv = c.p.kv!;
  }
  if (!seat.by && c.by && (samePeer || later)) seat.by = c.by;
  return c;
}
/** First contact (trust on first use): the seat is whoever we bind now. */
export function bindSeat(c: SeatCandidate): SeatBinding {
  return { peer: c.peer, by: c.by, ki: c.p.ki ?? 0, kv: c.p.kv ?? '' };
}

/** A persisted seat binding is well-formed. */
export function validSeat(s: unknown): s is SeatBinding {
  if (!s || typeof s !== 'object') return false;
  const x = s as SeatBinding;
  return typeof x.peer === 'string' && (x.by === null || typeof x.by === 'string') && isInt(x.ki, 0, CHAIN_LEN - 1) && typeof x.kv === 'string';
}

/** fn(), or `fallback` if it throws (transport calls). */
export function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
