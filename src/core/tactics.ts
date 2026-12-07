/**
 * Small tactical helpers for persona reactions (round 6, «The Sacrificer»): static exchange evaluation (SEE),
 * «how much material does this move hang» and «what kind of rook move is this». Pure, chess.js only.
 *
 * Values in pawns: P 1, N 3, B 3, R 5, Q 9 (the king is never captured).
 */
import { Chess, type Square } from 'chess.js';

export const PIECE_PAWNS: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

const parse = (uci: string) => ({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });

/**
 * SEE: material the side to move wins by capturing on `square` and continuing the exchange there with its least
 * valuable piece each time (either side may stop). Legal moves only (pins respected). ≥ 0.
 */
export function see(c: Chess, square: string, depth = 0): number {
  const target = c.get(square as Square);
  if (!target || depth > 12) return 0;
  const caps = c.moves({ verbose: true }).filter((m) => m.to === square && m.captured);
  if (!caps.length) return 0;
  caps.sort((a, b) => PIECE_PAWNS[a.piece] - PIECE_PAWNS[b.piece] || (a.promotion ? 1 : 0) - (b.promotion ? 1 : 0));
  const m = caps[0];
  const gain = PIECE_PAWNS[target.type] + (m.promotion ? PIECE_PAWNS[m.promotion] - 1 : 0);
  c.move(m);
  const reply = see(c, square, depth + 1);
  c.undo();
  return Math.max(0, gain - reply);
}

/**
 * Material (pawns) the mover of `uci` hangs: after the move, the best SEE the opponent has against any of the mover's
 * pieces, minus what the move itself captured. ≥ 2 → a candidate sacrifice (the engine decides if it is sound).
 */
export function hangsAfter(fenBefore: string, uci: string): number {
  let c: Chess;
  try {
    c = new Chess(fenBefore);
    const mv = c.move(parse(uci));
    const took = mv.captured ? PIECE_PAWNS[mv.captured] : 0;
    if (c.isGameOver()) return 0;
    const mover = mv.color;
    let worst = 0;
    for (const row of c.board())
      for (const p of row) {
        if (!p || p.color !== mover || p.type === 'k') continue;
        worst = Math.max(worst, see(c, p.square));
      }
    return Math.max(0, worst - took);
  } catch {
    return 0;
  }
}

/** A rook move (castling is not one): 'loud' = capture, check, rook sacrifice, 7th/2nd rank or an open file; else 'quiet'. */
export function rookMove(fenBefore: string, uci: string): 'loud' | 'quiet' | null {
  try {
    const c = new Chess(fenBefore);
    const mv = c.move(parse(uci));
    if (mv.piece !== 'r' || mv.flags.includes('k') || mv.flags.includes('q')) return null;
    if (mv.captured || mv.san.includes('+') || mv.san.includes('#')) return 'loud';
    const rank = mv.to[1];
    if ((mv.color === 'w' && rank === '7') || (mv.color === 'b' && rank === '2')) return 'loud';
    const file = mv.to[0];
    let pawns = 0;
    for (const row of c.board()) for (const p of row) if (p && p.type === 'p' && p.square[0] === file) pawns++;
    if (pawns === 0) return 'loud';
    if (hangsAfter(fenBefore, uci) >= 2) return 'loud';
    return 'quiet';
  } catch {
    return null;
  }
}

/** Score (White POV) → centipawns from `color`'s side; mates as ±10000. */
export function cpFor(score: { cp?: number; mate?: number }, color: 'w' | 'b'): number {
  let cp: number;
  if (score.mate !== undefined && score.mate !== 0) cp = score.mate > 0 ? 10000 : -10000;
  else cp = Math.max(-10000, Math.min(10000, score.cp ?? 0));
  return color === 'w' ? cp : -cp;
}

/** DESIGN «he_sacrifices»: hangs ≥ 2 pawns by SEE while the engine's evaluation drops by ≤ 0.5 for the mover. */
export function isSoundSacrifice(hangs: number, before: { cp?: number; mate?: number } | undefined, after: { cp?: number; mate?: number }, mover: 'w' | 'b'): boolean {
  if (hangs < 2 || !before) return false;
  return cpFor(before, mover) - cpFor(after, mover) <= 50;
}
