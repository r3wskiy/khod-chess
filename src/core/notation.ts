/**
 * PGN / FEN / UCI helpers shared by review.ts and game.ts.
 * All user-facing errors are in Russian.
 */
import { Chess, validateFen, type Move, type Square } from 'chess.js';

export type Color = 'w' | 'b';

/** `notes`: Russian remarks about what was corrected on import (e.g. impossible castling rights). */
export type ParseResult<T> = { ok: true; value: T; notes?: string[] } | { ok: false; error: string };

const FEN_ERRORS: [RegExp, string][] = [
  [/six space-delimited fields/, 'FEN должен состоять из 6 полей, разделённых пробелами'],
  [/move number/, 'Номер хода в FEN должен быть положительным целым числом'],
  [/half move counter/, 'Счётчик полуходов в FEN должен быть неотрицательным целым числом'],
  [/illegal en-passant/, 'Невозможное поле для взятия на проходе'],
  [/en-passant square is invalid/, 'Некорректное поле для взятия на проходе'],
  [/castling availability/, 'Некорректные права на рокировку'],
  [/side-to-move/, 'Очередь хода должна быть «w» или «b»'],
  [/8 '\/'-delimited rows/, 'Расстановка в FEN должна содержать 8 горизонталей, разделённых «/»'],
  [/consecutive number/, 'Ошибка в расстановке: две цифры подряд'],
  [/invalid piece/, 'Ошибка в расстановке: неизвестная фигура'],
  [/too many squares/, 'Ошибка в расстановке: в горизонтали больше 8 полей'],
  [/missing white king/, 'На доске нет белого короля'],
  [/missing black king/, 'На доске нет чёрного короля'],
  [/too many white kings/, 'На доске больше одного белого короля'],
  [/too many black kings/, 'На доске больше одного чёрного короля'],
  [/pawns are on the edge/, 'Пешки не могут стоять на первой или последней горизонтали'],
];

function translateFenError(msg: string | undefined): string {
  if (!msg) return 'Некорректный FEN';
  for (const [re, ru] of FEN_ERRORS) if (re.test(msg)) return ru;
  return 'Некорректный FEN';
}

/**
 * Complete short FEN forms: placement only → «w - - 0 1», 4 fields (EPD style) → «0 1», etc.
 * Anything with more than 6 fields is left for validateFen to reject.
 */
function completeFen(fen: string): string {
  const f = fen.split(' ');
  if (f.length >= 6) return fen;
  const defaults = ['', 'w', '-', '-', '0', '1'];
  return [...f, ...defaults.slice(f.length)].join(' ');
}

/** Piece letter at a square of a FEN placement ('' when empty). */
function placementAt(placement: string, square: string): string {
  const file = square.charCodeAt(0) - 97;
  const rank = Number(square[1]);
  const row = placement.split('/')[8 - rank] ?? '';
  let x = 0;
  for (const ch of row) {
    if (/\d/.test(ch)) x += Number(ch);
    else {
      if (x === file) return ch;
      x++;
    }
    if (x > file) return '';
  }
  return '';
}

const CASTLING_NEEDS: Record<string, [string, string, string, string]> = {
  K: ['e1', 'K', 'h1', 'R'],
  Q: ['e1', 'K', 'a1', 'R'],
  k: ['e8', 'k', 'h8', 'r'],
  q: ['e8', 'k', 'a8', 'r'],
};

/**
 * Drop castling rights whose king/rook are not on their start squares and an en-passant square
 * that no double pawn step could have produced. Returns the fixed FEN and Russian notes.
 */
function sanitizeFen(fen: string): { fen: string; notes: string[] } {
  const f = fen.split(' ');
  const [placement, turn, castling, ep] = f;
  const notes: string[] = [];
  if (castling !== '-') {
    const kept = [...castling].filter((c) => {
      const need = CASTLING_NEEDS[c];
      return need && placementAt(placement, need[0]) === need[1] && placementAt(placement, need[2]) === need[3];
    });
    const fixed = kept.length ? kept.join('') : '-';
    if (fixed !== castling) {
      notes.push(`Права на рокировку исправлены: ${castling} → ${fixed} (король или ладья не на исходном поле)`);
      f[2] = fixed;
    }
  }
  if (ep !== '-') {
    // ep square on rank 3 (Black to move) or 6 (White to move): the pawn that just moved stands one
    // rank further, the ep square and the pawn's start square are empty.
    const file = ep[0];
    const ok =
      turn === 'b'
        ? ep[1] === '3' && placementAt(placement, file + '4') === 'P' && !placementAt(placement, file + '3') && !placementAt(placement, file + '2')
        : ep[1] === '6' && placementAt(placement, file + '5') === 'p' && !placementAt(placement, file + '6') && !placementAt(placement, file + '7');
    if (!ok) {
      notes.push(`Невозможное поле взятия на проходе ${ep} убрано`);
      f[3] = '-';
    }
  }
  return { fen: f.join(' '), notes };
}

/**
 * Validate a FEN (chess.js checks + "side not to move is in check"). Returns the normalised FEN.
 * Short forms (placement only, 4-field EPD style) are completed; impossible castling rights and
 * en-passant squares are removed and reported in `notes` (Russian).
 */
export function parseFen(text: string): ParseResult<string> {
  const raw = text.trim().replace(/\s+/g, ' ');
  if (!raw) return { ok: false, error: 'Вставьте FEN' };
  const v = validateFen(completeFen(raw));
  if (!v.ok) return { ok: false, error: translateFenError(v.error) };
  const { fen, notes } = sanitizeFen(completeFen(raw));
  const chess = new Chess(fen);
  const them: Color = chess.turn() === 'w' ? 'b' : 'w';
  const [theirKing] = chess.findPiece({ type: 'k', color: them });
  if (theirKing && chess.isAttacked(theirKing, chess.turn())) {
    return { ok: false, error: 'Невозможная позиция: король стороны, которая не ходит, под шахом' };
  }
  return notes.length ? { ok: true, value: chess.fen(), notes } : { ok: true, value: chess.fen() };
}

/**
 * Split a PGN file into games. A new game starts at a tag line («[Event "…"]») that follows movetext.
 * Brace comments are skipped so a «[%clk …]» inside a comment never splits a game.
 */
export function splitPgnGames(text: string): string[] {
  const games: string[] = [];
  let cur: string[] = [];
  let seenMoves = false;
  let depth = 0;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const isTag = depth === 0 && /^\s*\[\w+\s+"/.test(line);
    if (isTag && seenMoves) {
      games.push(cur.join('\n'));
      cur = [];
      seenMoves = false;
    }
    cur.push(line);
    if (!isTag && depth === 0 && line.trim() && !line.trim().startsWith('%')) seenMoves = true;
    for (const ch of line) {
      if (ch === '{') depth++;
      else if (ch === '}' && depth > 0) depth--;
    }
  }
  games.push(cur.join('\n'));
  return games.map((g) => g.trim()).filter(Boolean);
}

export const MULTI_GAME_NOTE = 'В PGN несколько партий, загружена первая';

/**
 * A PGN tag value: line breaks / control characters removed, `\` and `"` escaped (PGN spec 8.1.1).
 * chess.js `setHeader` writes values verbatim, so escape before calling it.
 */
export function pgnTagValue(v: string): string {
  // eslint-disable-next-line no-control-regex
  return String(v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const TAG_LINE_RE = /^\s*\[([A-Za-z0-9_]+)\s+"((?:[^"\\]|\\.)*)"\s*\]\s*$/;

/**
 * chess.js (1.4) cannot parse escaped quotes / backslashes in tag values. Tag lines with escapes are taken
 * out of the text, unescaped and set with `setHeader` after loading (FEN/SetUp never need escapes).
 */
function extractEscapedTags(pgn: string): { pgn: string; tags: [string, string][] } {
  const tags: [string, string][] = [];
  const lines = pgn.split('\n').filter((line) => {
    const m = TAG_LINE_RE.exec(line);
    if (!m || !m[2].includes('\\')) return true;
    tags.push([m[1], m[2].replace(/\\(.)/g, '$1')]);
    return false;
  });
  return { pgn: lines.join('\n'), tags };
}

/** Load a PGN into a fresh Chess instance (headers, optional SetUp/FEN start). */
export function parsePgn(text: string): ParseResult<Chess> {
  const games = splitPgnGames(text.replace(/^\uFEFF/, ''));
  let pgn = games[0] ?? '';
  if (!pgn) return { ok: false, error: 'Вставьте PGN' };
  const escaped = extractEscapedTags(pgn);
  pgn = escaped.pgn;
  const notes: string[] = games.length > 1 ? [MULTI_GAME_NOTE] : [];
  // Same castling / en-passant clean-up as for a pasted FEN.
  pgn = pgn.replace(/^(\s*\[FEN\s+")([^"]*)("\s*\])/m, (all, a: string, fen: string, b: string) => {
    const r = parseFen(fen);
    if (!r.ok || !r.notes) return all;
    notes.push(...r.notes);
    return a + r.value + b;
  });
  const chess = new Chess();
  try {
    chess.loadPgn(pgn);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const bad = /Invalid move in PGN: (\S+)/.exec(msg);
    if (bad) return { ok: false, error: `Недопустимый ход в PGN: ${bad[1]}` };
    if (/FEN tag must be supplied/.test(msg)) return { ok: false, error: 'В PGN указан тег SetUp, но нет тега FEN' };
    if (/Invalid FEN/.test(msg)) return { ok: false, error: `Некорректный FEN в PGN: ${translateFenError(msg)}` };
    const loc = (e as { location?: { start?: { line: number; column: number } } }).location?.start;
    if (loc) return { ok: false, error: `Не удалось разобрать PGN (строка ${loc.line}, символ ${loc.column})` };
    return { ok: false, error: 'Не удалось разобрать PGN' };
  }
  if (chess.history().length === 0 && !chess.getHeaders()['FEN']) {
    return { ok: false, error: 'В PGN нет ни одного хода' };
  }
  for (const [k, v] of escaped.tags) chess.setHeader(k, v);
  return notes.length ? { ok: true, value: chess, notes } : { ok: true, value: chess };
}

export function moveToUci(m: Pick<Move, 'from' | 'to' | 'promotion'>): string {
  return m.from + m.to + (m.promotion ?? '');
}

export function uciToMoveInput(uci: string): { from: Square; to: Square; promotion?: string } {
  return {
    from: uci.slice(0, 2) as Square,
    to: uci.slice(2, 4) as Square,
    promotion: uci.length > 4 ? uci[4] : undefined,
  };
}

/** Is the string a UCI move like e2e4 / e7e8q? */
export function isUci(s: string): boolean {
  return /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(s);
}

/** SAN of a UCI move in the given position, or null if illegal. */
export function uciToSan(fen: string, uci: string): string | null {
  try {
    const c = new Chess(fen);
    return c.move(uciToMoveInput(uci)).san;
  } catch {
    return null;
  }
}

/** Convert a UCI PV into SAN moves (stops at the first illegal move). */
export function pvToSan(fen: string, pv: string[]): string[] {
  const c = new Chess(fen);
  const out: string[] = [];
  for (const u of pv) {
    try {
      out.push(c.move(uciToMoveInput(u)).san);
    } catch {
      break;
    }
  }
  return out;
}
