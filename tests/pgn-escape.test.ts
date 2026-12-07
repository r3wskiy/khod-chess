/** BUG-019: PGN tag values with `"` and `\` — escaped on export, accepted on import. */
import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import { parsePgn, pgnTagValue } from '../src/core/notation.ts';

describe('PGN tag escaping (BUG-019)', () => {
  it.each(['Вася "Шах"', 'back\\slash', 'both \\" mixed "\\', 'line\u2028break\nnew', '""'])('round-trips %j', (name) => {
    const c = new Chess();
    c.move('e4');
    c.move('e5');
    c.setHeader('White', pgnTagValue(name));
    c.setHeader('Black', 'Борис');
    const r = parsePgn(c.pgn());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.getHeaders().White).toBe(name.replace(/[\n\u2028]/g, ' '));
    expect(r.value.getHeaders().Black).toBe('Борис');
    expect(r.value.history()).toEqual(['e4', 'e5']);
  });
  it('escaped tags next to SetUp/FEN still load the position', () => {
    const pgn = '[Event "x"]\n[White "a \\"b\\""]\n[SetUp "1"]\n[FEN "4k3/8/8/8/8/8/8/4K2R w K - 0 1"]\n\n1. O-O *';
    const r = parsePgn(pgn);
    expect(r.ok && r.value.getHeaders().White).toBe('a "b"');
    expect(r.ok && r.value.history()).toEqual(['O-O']);
  });
});
