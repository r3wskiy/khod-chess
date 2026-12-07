import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { describeMove, parsePlacement } from '../src/board.ts';

function ev(fen: string, san: string) {
  const c = new Chess(fen);
  const m = c.move(san);
  return describeMove(parsePlacement(fen), parsePlacement(c.fen()), { from: m.from, to: m.to }, c.inCheck() ? 'x' : null);
}

describe('board move events (describeMove)', () => {
  const start = new Chess().fen();
  it('quiet move', () => expect(ev(start, 'e4')).toMatchObject({ kind: 'move', capture: false, color: 'w' }));
  it('capture', () => {
    const fen = 'rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
    expect(ev(fen, 'exd5')).toMatchObject({ kind: 'capture', capture: true });
  });
  it('en passant is a capture', () => {
    const fen = 'rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3';
    expect(ev(fen, 'exf6')).toMatchObject({ kind: 'capture', capture: true });
  });
  it('castling both sides, both colours', () => {
    expect(ev('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'O-O')).toMatchObject({ kind: 'castle', castle: true });
    expect(ev('r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1', 'O-O-O')).toMatchObject({ kind: 'castle', color: 'b' });
  });
  it('promotion (with capture) and check priority', () => {
    expect(ev('1n5k/P7/8/8/8/8/8/K7 w - - 0 1', 'axb8=N')).toMatchObject({ kind: 'promote', promotion: true, capture: true });
    expect(ev('7k/P7/8/8/8/8/8/K7 w - - 0 1', 'a8=Q+')).toMatchObject({ kind: 'check', promotion: true, check: true });
  });
  it('not a single move → null', () => {
    const after = new Chess();
    after.move('e4');
    after.move('e5');
    expect(describeMove(parsePlacement(start), parsePlacement(after.fen()), { from: 'e7', to: 'e5' }, null)).toBeNull();
    expect(describeMove(parsePlacement(start), parsePlacement(start), null, null)).toBeNull();
    // new game from a midgame position
    expect(describeMove(parsePlacement('4k3/8/8/8/8/8/8/4K3 w - - 0 1'), parsePlacement(start), { from: 'e2', to: 'e4' }, null)).toBeNull();
  });
});
