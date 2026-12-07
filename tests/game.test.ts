import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import type { BestMoveOptions } from '../src/core/engine.ts';
import { EngineCancelledError } from '../src/core/engine.ts';
import { detectImport, GameController, LEVELS, levelSpec, parseFen, parsePgn, type MoveProvider } from '../src/core/game.ts';

/** Scripted engine: replies with queued UCI moves; can be put in "manual" mode to resolve later. */
class FakeEngine implements MoveProvider {
  replies: (string | null)[] = [];
  calls: { fen: string; opts?: BestMoveOptions }[] = [];
  manual = false;
  private pending: { resolve: (m: string | null) => void; reject: (e: unknown) => void }[] = [];
  newGames = 0;

  constructor(replies: (string | null)[] = []) {
    this.replies = replies;
  }
  async newGame() {
    this.newGames++;
  }
  bestMove(fen: string, opts?: BestMoveOptions): Promise<string | null> {
    this.calls.push({ fen, opts });
    if (!this.manual) return Promise.resolve(this.replies.length ? this.replies.shift()! : null);
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      opts?.signal?.addEventListener('abort', () => reject(new EngineCancelledError()));
    });
  }
  release(move: string | null) {
    this.pending.shift()?.resolve(move);
  }
}

const noRandom = () => 0.99;

async function setup(replies: (string | null)[] = [], color: 'w' | 'b' = 'w', fen?: string, level = 3) {
  const engine = new FakeEngine(replies);
  const game = new GameController(engine, { rng: noRandom });
  const events: string[] = [];
  game.on('move', (e) => events.push(`${e.by}:${e.move.san}`));
  game.on('gameover', (s) => events.push(`over:${s.result}:${s.reason}`));
  game.on('thinking', (t) => events.push(`thinking:${t}`));
  game.on('undo', (u) => events.push(`undo:${u.plies}`));
  await game.newGame({ playerColor: color, level, fen });
  return { engine, game, events };
}

describe('levels', () => {
  it('six levels 800..2400', () => {
    expect(LEVELS.map((l) => l.elo)).toEqual([800, 1100, 1400, 1700, 2000, 2400]);
    expect(levelSpec(0).level).toBe(1);
    expect(levelSpec(9).level).toBe(6);
  });

  it('passes the level strength to the engine', async () => {
    const { engine, game } = await setup(['e7e5'], 'w', undefined, 5);
    await game.playerMove('e4');
    expect(engine.calls[0].opts).toMatchObject({ elo: 2000, movetime: 600 });
    expect(engine.calls[0].fen).toBe(new Chess().move('e4') && 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
  });

  it('weak levels sometimes play a random legal move without asking the engine', async () => {
    const engine = new FakeEngine(['e7e5']);
    const game = new GameController(engine, { rng: () => 0.01 });
    await game.newGame({ playerColor: 'w', level: 1 });
    await game.playerMove('e4');
    expect(engine.calls).toHaveLength(0);
    expect(game.history()).toHaveLength(2);
  });
});

describe('GameController', () => {
  it('player move, then engine reply, with events', async () => {
    const { game, events, engine } = await setup(['e7e5']);
    expect(engine.newGames).toBe(1);
    const m = await game.playerMove('e4');
    expect(m?.san).toBe('e4');
    expect(game.history().map((x) => x.san)).toEqual(['e4', 'e5']);
    expect(events).toEqual(['player:e4', 'thinking:true', 'thinking:false', 'engine:e5']);
    expect(game.isPlayerTurn()).toBe(true);
  });

  it('accepts SAN, UCI and {from,to}', async () => {
    const { game } = await setup(['e7e5', 'b8c6', 'g8f6']);
    expect(await game.playerMove('e2e4')).not.toBeNull();
    expect(await game.playerMove({ from: 'g1', to: 'f3' })).not.toBeNull();
    expect(await game.playerMove('Bc4')).not.toBeNull();
    expect(game.uciMoves()).toEqual(['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'g8f6']);
  });

  it('rejects illegal moves and moves out of turn', async () => {
    const { game, engine } = await setup(['e7e5'], 'w');
    expect(await game.playerMove('e5')).toBeNull();
    expect(await game.playerMove('zz')).toBeNull();
    expect(engine.calls).toHaveLength(0);
    engine.manual = true;
    const p = game.playerMove('e4');
    expect(game.isThinking()).toBe(true);
    expect(await game.playerMove('d4')).toBeNull(); // engine to move
    engine.release('e7e5');
    await p;
    expect(game.history()).toHaveLength(2);
  });

  it('engine moves first when the player is Black', async () => {
    const { game, events } = await setup(['e2e4'], 'b');
    expect(game.history().map((m) => m.san)).toEqual(['e4']);
    expect(events).toContain('engine:e4');
    expect(game.isPlayerTurn()).toBe(true);
  });

  it('falls back to a legal move if the engine returns nothing/illegal', async () => {
    const { game } = await setup([null, 'a1a8']);
    await game.playerMove('e4');
    await game.playerMove('d4');
    expect(game.history()).toHaveLength(4);
  });

  it('isPromotion helper and promotion moves', async () => {
    const { game } = await setup([], 'w', '7k/P7/8/8/8/8/8/K7 w - - 0 1');
    expect(game.isPromotion('a7', 'a8')).toBe(true);
    expect(game.isPromotion('a1', 'a2')).toBe(false);
    const m = await game.playerMove({ from: 'a7', to: 'a8', promotion: 'n' });
    expect(m?.san).toBe('a8=N');
  });

  describe('undo', () => {
    it('takes back both plies', async () => {
      const { game, events } = await setup(['e7e5', 'b8c6']);
      await game.playerMove('e4');
      await game.playerMove('Nf3');
      expect(game.undo()).toBe(true);
      expect(game.history().map((m) => m.san)).toEqual(['e4', 'e5']);
      expect(events.at(-1)).toBe('undo:2');
      expect(game.undo()).toBe(true);
      expect(game.history()).toEqual([]);
      expect(game.undo()).toBe(false);
    });

    it('as Black, never takes back the engine\'s first move alone', async () => {
      const { game } = await setup(['e2e4', 'g1f3'], 'b');
      expect(game.undo()).toBe(false);
      await game.playerMove('e5');
      expect(game.undo()).toBe(true);
      expect(game.history().map((m) => m.san)).toEqual(['e4']);
      expect(game.isPlayerTurn()).toBe(true);
    });

    it('while the engine is thinking: takes back only the player move and drops the stale reply', async () => {
      const { game, engine, events } = await setup();
      engine.manual = true;
      const p = game.playerMove('e4');
      expect(game.isThinking()).toBe(true);
      expect(game.undo()).toBe(true);
      expect(game.isThinking()).toBe(false);
      engine.release('e7e5'); // too late — aborted
      await p;
      expect(game.history()).toEqual([]);
      expect(events).toEqual(['player:e4', 'thinking:true', 'thinking:false', 'undo:1']);
    });

    it('after a mate by the player, undoes one ply', async () => {
      const { game } = await setup(['f2f3', 'g2g4'], 'b');
      await game.playerMove('e5');
      await game.playerMove('Qh4#');
      expect(game.status().reason).toBe('checkmate');
      expect(game.undo()).toBe(true);
      expect(game.history().map((m) => m.san)).toEqual(['f3', 'e5', 'g4']);
      expect(game.status().over).toBe(false);
    });
  });

  it('resign', async () => {
    const { game, events } = await setup(['e7e5']);
    await game.playerMove('e4');
    game.resign();
    expect(game.status()).toEqual({ over: true, result: '0-1', reason: 'resign', winner: 'b' });
    expect(events.at(-1)).toBe('over:0-1:resign');
    expect(game.undo()).toBe(false);
    expect(await game.playerMove('d4')).toBeNull();
    game.resign(); // idempotent
    expect(events.filter((e) => e.startsWith('over')).length).toBe(1);
  });

  it('flag: loss on time, draw vs a lone king, engine stops', async () => {
    const { game, events, engine } = await setup(['e7e5']);
    await game.playerMove('e4');
    engine.manual = true;
    void game.playerMove('Nf3');
    expect(game.isThinking()).toBe(true);
    game.flag('b');
    expect(game.isThinking()).toBe(false);
    expect(game.status()).toEqual({ over: true, result: '1-0', reason: 'timeout', winner: 'w' });
    expect(events.at(-1)).toBe('over:1-0:timeout');
    expect(game.undo()).toBe(false);
    game.flag('w'); // idempotent
    expect(events.filter((e) => e.startsWith('over')).length).toBe(1);

    const lone = await setup([], 'w', '4k3/8/8/8/8/8/8/R3K3 w - - 0 1');
    lone.game.flag('w'); // Black has only a king
    expect(lone.game.status()).toEqual({ over: true, result: '1/2-1/2', reason: 'timeout' });
    await lone.game.newGame({ playerColor: 'w' });
    expect(lone.game.status().over).toBe(false);
  });

  describe('results', () => {
    it('checkmate by the player (fool\'s mate as Black)', async () => {
      const { game, events, engine } = await setup(['f2f3', 'g2g4'], 'b');
      await game.playerMove('e5');
      await game.playerMove('Qh4#');
      expect(game.status()).toEqual({ over: true, result: '0-1', reason: 'checkmate', winner: 'b' });
      expect(events.at(-1)).toBe('over:0-1:checkmate');
      expect(engine.calls).toHaveLength(2); // no engine call after mate
    });

    it('checkmate by the engine', async () => {
      const { game, events } = await setup(['e7e5', 'd8h4'], 'w');
      await game.playerMove('f3');
      await game.playerMove('g4');
      expect(game.status()).toMatchObject({ result: '0-1', reason: 'checkmate', winner: 'b' });
      expect(events.at(-1)).toBe('over:0-1:checkmate');
    });

    it('stalemate', async () => {
      const { game } = await setup([], 'w', 'k7/8/1Q6/8/8/8/8/K7 w - - 0 1');
      await game.playerMove('Qc7');
      expect(game.status()).toEqual({ over: true, result: '1/2-1/2', reason: 'stalemate' });
    });

    it('insufficient material', async () => {
      const { game } = await setup([], 'w', '8/8/8/4k3/8/8/3nK3/8 w - - 0 1');
      await game.playerMove('Kxd2');
      expect(game.status()).toEqual({ over: true, result: '1/2-1/2', reason: 'insufficient' });
    });

    it('fifty-move rule', async () => {
      const { game } = await setup([], 'w', '8/8/8/4k3/8/8/4K3/R7 w - - 99 80');
      await game.playerMove('Ra2');
      expect(game.status()).toEqual({ over: true, result: '1/2-1/2', reason: 'fifty-moves' });
    });

    it('threefold repetition', async () => {
      const { game, events } = await setup(['g8f6', 'f6g8', 'g8f6', 'f6g8']);
      for (const m of ['Nf3', 'Ng1', 'Nf3', 'Ng1']) await game.playerMove(m);
      expect(game.status()).toEqual({ over: true, result: '1/2-1/2', reason: 'threefold' });
      expect(events.at(-1)).toBe('over:1/2-1/2:threefold');
    });

    it('a game starting from a finished position is over immediately (engine not asked)', async () => {
      const { game, engine } = await setup(['a8b8'], 'w', 'k7/2Q5/8/8/8/8/8/K7 b - - 0 1');
      expect(engine.calls).toHaveLength(0);
      expect(game.status()).toEqual({ over: true, result: '1/2-1/2', reason: 'stalemate' });
    });
  });

  it('hint counts and requires the player\'s turn', async () => {
    const { game, engine } = await setup(['e2e4', 'e7e5']);
    expect(await game.hint()).toBe('e2e4');
    expect(game.hintsUsed).toBe(1);
    expect(engine.calls[0].opts?.elo).toBeUndefined();
    engine.manual = true;
    const p = game.playerMove('e4');
    expect(await game.hint()).toBeNull(); // engine thinking
    engine.release('e7e5');
    await p;
    expect(game.hintsUsed).toBe(1);
  });

  describe('PGN / FEN', () => {
    it('exports PGN with headers and result', async () => {
      const { game } = await setup(['e7e5', 'd8h4'], 'w');
      await game.playerMove('f3');
      await game.playerMove('g4');
      const pgn = game.pgn();
      expect(pgn).toContain('[White "Игрок"]');
      expect(pgn).toContain('[Black "Stockfish 18 (уровень 3, ~1400)"]');
      expect(pgn).toContain('[Result "0-1"]');
      expect(pgn).toContain('[Termination "Мат"]');
      expect(pgn).toMatch(/\[Date "\d{4}\.\d{2}\.\d{2}"\]/);
      expect(pgn).toContain('1. f3 e5 2. g4 Qh4# 0-1');
      const back = parsePgn(pgn);
      expect(back.ok && back.value.history()).toEqual(['f3', 'e5', 'g4', 'Qh4#']);
    });

    it('exports SetUp/FEN for custom start and "*" for unfinished', async () => {
      const fen = '7k/P7/8/8/8/8/8/K7 w - - 0 1';
      const { game } = await setup(['h8g7'], 'w', fen);
      await game.playerMove('a8=Q');
      const pgn = game.pgn();
      expect(pgn).toContain('[SetUp "1"]');
      expect(pgn).toContain(`[FEN "${fen}"]`);
      expect(pgn).toContain('[Result "*"]');
      const back = parsePgn(pgn);
      expect(back.ok && back.value.fen()).toBe(game.fen());
    });

    it('newGame with an invalid FEN throws a Russian error', async () => {
      const game = new GameController(new FakeEngine());
      await expect(game.newGame({ fen: '8/8/8/8/8/8/8/8 w - - 0 1' })).rejects.toThrow('нет белого короля');
    });

    it('parseFen messages', () => {
      expect(parseFen('')).toEqual({ ok: false, error: 'Вставьте FEN' });
      // short forms are completed (BUG-003); too many fields is still an error
      expect(parseFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -')).toEqual({ ok: true, value: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1' });
      expect(parseFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1 x')).toMatchObject({ ok: false, error: expect.stringContaining('6 полей') });
      expect(parseFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR x KQkq - 0 1')).toMatchObject({ ok: false, error: expect.stringContaining('Очередь хода') });
      expect(parseFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBN w KQkq - 0 1').ok).toBe(false);
      expect(parseFen('4k3/8/8/8/8/8/8/4K3 w - - 0 1'.replace('4k3', '4kk2'))).toMatchObject({ error: expect.stringContaining('больше одного чёрного') });
      expect(parseFen('P3k3/8/8/8/8/8/8/4K3 w - - 0 1')).toMatchObject({ error: expect.stringContaining('Пешки') });
      // Black king in check with White to move — impossible
      expect(parseFen('4k3/8/8/8/8/8/8/4KR2 w - - 0 1'.replace('4KR2', '4K2R').replace('4k3', '7k'))).toMatchObject({
        ok: false,
        error: expect.stringContaining('под шахом'),
      });
      expect(parseFen('  rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR   w KQkq - 0 1 ')).toEqual({
        ok: true,
        value: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      });
    });

    it('parsePgn messages', () => {
      expect(parsePgn('')).toEqual({ ok: false, error: 'Вставьте PGN' });
      expect(parsePgn('1. e4 e5 2. Ke3')).toEqual({ ok: false, error: 'Недопустимый ход в PGN: Ke3' });
      const garbage = parsePgn('[Event "x"\n1. e4');
      expect(garbage.ok).toBe(false);
      expect(!garbage.ok && garbage.error).toMatch(/PGN/);
      expect(parsePgn('[Event "x"]\n\n*')).toEqual({ ok: false, error: 'В PGN нет ни одного хода' });
      const good = parsePgn('[Event "x"]\n\n1. e4 e5 2. Nf3 *');
      expect(good.ok && good.value.history()).toEqual(['e4', 'e5', 'Nf3']);
    });

    it('detectImport tells FEN from PGN', () => {
      const f = detectImport('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
      expect(f.ok && f.value.kind).toBe('fen');
      const p = detectImport('1. d4 d5');
      expect(p.ok && p.value.kind).toBe('pgn');
      expect(detectImport('   ')).toEqual({ ok: false, error: 'Вставьте PGN или FEN' });
    });
  });
});

describe('two-player mode and snapshots', () => {
  it('human opponent: both sides move, engine never called, undo takes one ply', async () => {
    const engine = new FakeEngine();
    const game = new GameController(engine, { rng: noRandom });
    await game.newGame({ opponent: 'human' });
    expect(await game.playerMove('e4')).not.toBeNull();
    expect(await game.playerMove('e5')).not.toBeNull();
    expect(engine.calls.length).toBe(0);
    expect(game.undo()).toBe(true);
    expect(game.history().map((m) => m.san)).toEqual(['e4']);
    game.resign();
    expect(game.status()).toMatchObject({ result: '1-0', reason: 'resign' });
  });

  it('snapshot → restore round-trips and lets the engine move if it is its turn', async () => {
    const { game } = await setup(['e7e5'], 'w');
    await game.playerMove('e4');
    game.hintsUsed = 2;
    const snap = game.snapshot();
    expect(snap.moves).toEqual(['e4', 'e5']);
    const engine2 = new FakeEngine(['g8f6']);
    const g2 = new GameController(engine2, { rng: noRandom });
    await g2.restore({ ...snap, moves: ['e4'] });
    expect(g2.history().map((m) => m.san)).toEqual(['e4', 'Nf6']);
    await g2.restore(snap);
    expect(g2.hintsUsed).toBe(2);
    expect(g2.fen()).toBe(game.fen());
    await expect(g2.restore({ ...snap, moves: ['e4', 'e4'] })).rejects.toThrow('Недопустимый ход');
  });
});

describe('newGame race', () => {
  it('a player move during a slow engine.newGame() does not start a second engine turn', async () => {
    let releaseNewGame!: () => void;
    const engine = new FakeEngine(['e7e5', 'b8c6']);
    engine.newGame = () => new Promise<void>((r) => (releaseNewGame = r));
    engine.manual = true;
    const game = new GameController(engine, { rng: noRandom });
    const started = game.newGame({ playerColor: 'w' });
    const replied = game.playerMove('e4'); // engine now thinking (manual)
    releaseNewGame();
    await started;
    engine.release('e7e5');
    await replied;
    await game.whenIdle();
    expect(engine.calls.length).toBe(1);
    expect(game.history().map((m) => m.san)).toEqual(['e4', 'e5']);
  });
});
