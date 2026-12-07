/**
 * Tester: chess rules through the app's GameController / notation layer.
 * (chess-tester; regression + bug tests — see BUGS.md)
 */
import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { GameController, parseFen, type MoveProvider } from '../src/core/game.ts';

/** Engine that never gets asked (two-player mode) or replies from a script. */
class ScriptEngine implements MoveProvider {
  replies: string[];
  constructor(replies: string[] = []) {
    this.replies = replies;
  }
  async bestMove(): Promise<string | null> {
    return this.replies.shift() ?? null;
  }
}

async function board(fen?: string) {
  const game = new GameController(new ScriptEngine(), { rng: () => 0.99 });
  await game.newGame({ fen, opponent: 'human' });
  return game;
}

async function play(game: GameController, moves: string[]) {
  for (const m of moves) {
    const r = await game.playerMove(m);
    if (!r) throw new Error(`illegal in test: ${m} @ ${game.fen()}`);
  }
}

const sans = (g: GameController, sq?: string) => g.legalMoves(sq).map((m) => m.san);

describe('castling', () => {
  const both = 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1';
  it('white and black castle both sides (SAN and UCI)', async () => {
    const g = await board(both);
    expect(sans(g, 'e1')).toEqual(expect.arrayContaining(['O-O', 'O-O-O']));
    await play(g, ['O-O', 'e8c8']);
    expect(g.fen().split(' ')[0]).toBe('2kr3r/pppppppp/8/8/8/8/PPPPPPPP/R4RK1');
    const g2 = await board(both);
    await play(g2, ['e1c1', 'O-O']);
    expect(g2.fen().split(' ')[0]).toBe('r4rk1/pppppppp/8/8/8/8/PPPPPPPP/2KR3R');
  });

  it('king-to-rook-square input (e1h1) is not accepted as castling by chess.js', async () => {
    const g = await board(both);
    expect(await g.playerMove('e1h1')).toBeNull();
  });

  it('forbidden out of check, through check and into check', async () => {
    // out of check: black rook on e8 gives check
    let g = await board('4r1k1/8/8/8/8/8/8/R3K2R w KQ - 0 1');
    expect(sans(g).filter((m) => m.startsWith('O-O'))).toEqual([]);
    // through check: f1 attacked (rook f8) / d1 attacked (rook d8)
    g = await board('3r1rk1/8/8/8/8/8/8/R3K2R w KQ - 0 1');
    expect(sans(g).filter((m) => m.startsWith('O-O'))).toEqual([]);
    // into check: g1 attacked / c1 attacked
    g = await board('k1r3r1/p7/8/8/8/8/8/R3K2R w KQ - 0 1');
    expect(sans(g).filter((m) => m.startsWith('O-O'))).toEqual([]);
    // b1 attacked does NOT forbid O-O-O
    g = await board('1r5k/8/8/8/8/8/8/R3K3 w Q - 0 1');
    expect(sans(g)).toContain('O-O-O');
    // piece in between
    g = await board('4k3/8/8/8/8/8/8/RN2K1NR w KQ - 0 1');
    expect(sans(g).filter((m) => m.startsWith('O-O'))).toEqual([]);
  });

  it('forbidden after the king moved (and came back)', async () => {
    const g = await board('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1');
    await play(g, ['Ke2', 'Ke7', 'Ke1', 'Ke8']);
    expect(sans(g).filter((m) => m.startsWith('O-O'))).toEqual([]);
    expect(g.fen().split(' ')[2]).toBe('-');
  });

  it('forbidden on one side after that rook moved; rook captured removes the right', async () => {
    const g = await board('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1');
    await play(g, ['Rh2', 'Rh7', 'Rh1', 'Rh8']);
    expect(sans(g)).toContain('O-O-O');
    expect(sans(g)).not.toContain('O-O');
    const g2 = await board('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1');
    await play(g2, ['Rxa8+']);
    expect(g2.fen().split(' ')[2]).toBe('Kk');
  });
});

describe('en passant', () => {
  it('allowed only immediately after the double step', async () => {
    const g = await board();
    await play(g, ['e4', 'a6', 'e5', 'd5']);
    expect(g.fen().split(' ')[3]).toBe('d6');
    expect(sans(g, 'e5')).toContain('exd6');
    // play another move pair → no longer possible
    await play(g, ['a3', 'a5']);
    expect(sans(g, 'e5')).not.toContain('exd6');
  });

  it('capture removes the pawn; FEN ep square imported correctly', async () => {
    const g = await board('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 2');
    const m = await g.playerMove('exd6');
    expect(m?.flags).toContain('e');
    expect(g.fen().split(' ')[0]).toBe('4k3/8/3P4/8/8/8/8/4K3');
    expect(g.status().over).toBe(false); // K+P vs K is NOT insufficient
  });

  it('ep capture that exposes own king is illegal', async () => {
    const g = await board('8/8/8/K2pP2r/8/8/8/4k3 w - d6 0 2');
    expect(sans(g, 'e5')).not.toContain('exd6');
  });
});

describe('promotion', () => {
  it('all four pieces, incl. underpromotion and capture-promotion, via SAN/UCI/object', async () => {
    for (const p of ['q', 'r', 'b', 'n']) {
      const g = await board('1r2k3/P7/8/8/8/8/8/4K3 w - - 0 1');
      const m = await g.playerMove(`a7a8${p}`);
      expect(m?.promotion).toBe(p);
      const g2 = await board('1r2k3/P7/8/8/8/8/8/4K3 w - - 0 1');
      const c = await g2.playerMove({ from: 'a7', to: 'b8', promotion: p });
      expect(c?.san).toMatch(new RegExp(`^axb8=${p.toUpperCase()}`));
      expect(c?.captured).toBe('r');
    }
    const g = await board('4k3/8/8/8/8/8/p7/4K3 b - - 0 1');
    expect((await g.playerMove('a1=N'))?.san).toBe('a1=N');
  });

  it('isPromotion tells the UI to ask; a promotion without the piece is rejected', async () => {
    const g = await board('1r2k3/P7/8/8/8/8/8/4K3 w - - 0 1');
    expect(g.isPromotion('a7', 'a8')).toBe(true);
    expect(g.isPromotion('a7', 'b8')).toBe(true);
    expect(g.isPromotion('e1', 'e2')).toBe(false);
    expect(await g.playerMove({ from: 'a7', to: 'a8' })).toBeNull();
  });
});

describe('game end detection', () => {
  it('checkmate (fool\'s mate) → 0-1', async () => {
    const g = await board();
    await play(g, ['f3', 'e5', 'g4', 'Qh4#']);
    expect(g.status()).toEqual({ over: true, result: '0-1', reason: 'checkmate', winner: 'b' });
  });

  it('stalemate', async () => {
    const g2 = await board('7k/8/6K1/8/8/8/8/5Q2 w - - 0 1');
    await play(g2, ['Qf7']);
    expect(g2.status()).toMatchObject({ over: true, result: '1/2-1/2', reason: 'stalemate' });
  });

  it('threefold repetition ends the game automatically', async () => {
    const g = await board();
    await play(g, ['Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Ng1']);
    expect(g.status().over).toBe(false);
    await play(g, ['Ng8']);
    expect(g.status()).toMatchObject({ over: true, result: '1/2-1/2', reason: 'threefold' });
    expect(g.isPlayerTurn()).toBe(false);
  });

  it('50-move rule at halfmove 100, but mate on that move wins', async () => {
    const g = await board('4k3/8/8/8/8/8/R7/4K3 w - - 99 80');
    await play(g, ['Ra3']);
    expect(g.status()).toMatchObject({ over: true, reason: 'fifty-moves' });
    const g2 = await board('k7/8/1K6/8/8/8/8/7R w - - 99 80');
    await play(g2, ['Rh8#']);
    expect(g2.status()).toMatchObject({ over: true, reason: 'checkmate', result: '1-0' });
  });

  it('insufficient material: K v K, KB v K, KN v K, KB v KB same colour; not KB v KB opposite', async () => {
    const ins = ['4k3/8/8/8/8/8/8/4K3 w - - 0 1', '4k3/8/8/8/8/8/8/2B1K3 w - - 0 1', '4k3/8/8/8/8/8/8/1N2K3 w - - 0 1',
      '2b1k3/8/8/8/8/8/8/2B1K3 w - - 0 1' /* c8 light, c1 dark → opposite! replaced below */];
    for (const f of ins.slice(0, 3)) expect((await board(f)).status()).toMatchObject({ over: true, reason: 'insufficient' });
    // same colour: c1 (dark) and f8 (dark)
    expect((await board('5b2/4k3/8/8/8/8/8/2B1K3 w - - 0 1')).status()).toMatchObject({ reason: 'insufficient' });
    // opposite colour bishops: c1 dark, c8 light → play on
    expect((await board(ins[3])).status().over).toBe(false);
    // capture into K v K during play
    const g = await board('4k3/8/8/8/8/8/3r4/4K3 w - - 0 1');
    await play(g, ['Kxd2']);
    expect(g.status()).toMatchObject({ over: true, reason: 'insufficient' });
  });

  it('a game that starts already over (checkmated FEN) does not let anyone move', async () => {
    const g = new GameController(new ScriptEngine(['e2e4']));
    await g.newGame({ fen: 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3', playerColor: 'b' });
    expect(g.status().reason).toBe('checkmate');
    expect(g.history()).toHaveLength(0);
  });
});

describe('perft (chess.js — the generator the app uses)', () => {
  function perft(c: Chess, d: number): number {
    if (d === 0) return 1;
    const ms = c.moves({ verbose: true });
    if (d === 1) return ms.length;
    let n = 0;
    for (const m of ms) {
      c.move(m);
      n += perft(c, d - 1);
      c.undo();
    }
    return n;
  }
  it('start position depth 1..4', () => {
    const c = new Chess();
    expect([1, 2, 3].map((d) => perft(c, d))).toEqual([20, 400, 8902]);
    expect(c.perft(4)).toBe(197281);
  }, 60000);
  it('Kiwipete depth 1..3', () => {
    const c = new Chess('r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1');
    expect([1, 2].map((d) => perft(c, d))).toEqual([48, 2039]);
    expect(c.perft(3)).toBe(97862);
  }, 60000);
  it('position 3 (ep/check pins) depth 1..4', () => {
    const c = new Chess('8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1');
    expect([1, 2, 3, 4].map((d) => c.perft(d))).toEqual([14, 191, 2812, 43238]);
  }, 60000);
  it('GameController.legalMoves matches perft 1 in Kiwipete', async () => {
    const g = await board('r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1');
    expect(g.legalMoves()).toHaveLength(48);
  });
});

describe('BUG-001: imported FEN with castling rights that do not match the pieces', () => {
  // Castling flag K/Q without a rook in the corner (or with the king off e1) must be rejected
  // or stripped by parseFen; otherwise the app lets the player "castle" without a rook.
  it('parseFen strips or rejects impossible castling rights', () => {
    for (const f of ['4k3/8/8/8/8/8/8/4K2R w KQ - 0 1', '4k3/8/8/8/8/8/8/3K3R w K - 0 1', 'r3k3/8/8/8/8/8/8/4K3 b kq - 0 1']) {
      const r = parseFen(f);
      if (r.ok) {
        const c = new Chess(r.value);
        expect(c.moves().filter((m) => m.startsWith('O-O'))).toEqual(
          f.startsWith('4k3/8/8/8/8/8/8/4K2R') ? ['O-O'] : f.startsWith('r3k3') ? ['O-O-O'] : [],
        );
      }
    }
  });
  it('game from such a FEN does not allow castling without a rook', async () => {
    const g = await board('4k3/8/8/8/8/8/8/4K2R w KQ - 0 1').catch(() => null);
    if (g) expect(sans(g)).not.toContain('O-O-O');
  });
});
