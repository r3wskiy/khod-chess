/**
 * Tester: FEN / PGN import & export (chess-tester; see BUGS.md for the failing ones).
 */
import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { detectImport, GameController, parseFen, parsePgn } from '../src/core/game.ts';
import { loadGameInput } from '../src/core/review.ts';

const human = async (fen?: string) => {
  const g = new GameController({ bestMove: async () => null });
  await g.newGame({ fen, opponent: 'human' });
  return g;
};

describe('PGN import', () => {
  it('headers, comments, variations, NAGs, result, CRLF line endings', () => {
    const text =
      '[Event "Тест"]\r\n[White "Иванов"]\r\n[Black "Петров"]\r\n[Result "1-0"]\r\n\r\n' +
      '1. e4 {лучший ход} e5 (1... c5 2. Nf3 (2. c3) d6) 2. Nf3 $1 Nc6 3. Bb5!? a6?! $6\r\n4. Ba4 ; комментарий до конца строки\r\nNf6 1-0\r\n';
    const r = parsePgn(text);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.history()).toEqual(['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6']);
    expect(r.value.getHeaders()).toMatchObject({ Event: 'Тест', White: 'Иванов', Result: '1-0' });
  });

  it('results 1-0 / 0-1 / 1/2-1/2 / * and move numbers without spaces', () => {
    for (const res of ['1-0', '0-1', '1/2-1/2', '*']) {
      const r = parsePgn(`1.e4 e5 2.Nf3 ${res}`);
      expect(r.ok && r.value.history().length).toBe(3);
    }
  });

  it('BOM / leading whitespace / tabs are tolerated', () => {
    const r = parsePgn('﻿  \t1. d4 d5\n');
    expect(r.ok && r.value.history()).toEqual(['d4', 'd5']);
  });

  it('Russian errors on bad input', () => {
    expect(parsePgn('')).toEqual({ ok: false, error: 'Вставьте PGN' });
    expect(parsePgn('1. e4 e5 2. Ke3')).toEqual({ ok: false, error: 'Недопустимый ход в PGN: Ke3' });
    expect(parsePgn('[Event "x"]\n\n*')).toEqual({ ok: false, error: 'В PGN нет ни одного хода' });
    const bad = parsePgn('[SetUp "1"]\n[FEN "bad fen"]\n\n1. e4');
    expect(!bad.ok && bad.error).toMatch(/^Некорректный FEN в PGN/);
    const garbage = parsePgn('1. e4 e5 {не закрытый комментарий');
    expect(!garbage.ok && garbage.error).toMatch(/[А-Яа-я]/);
    expect(detectImport('   ')).toEqual({ ok: false, error: 'Вставьте PGN или FEN' });
  });

  it('custom start: SetUp/FEN headers, Black to move first, move numbers from FEN', () => {
    const r = parsePgn('[SetUp "1"]\n[FEN "r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 3 20"]\n\n20... O-O 21. O-O-O *');
    expect(r.ok && r.value.history()).toEqual(['O-O', 'O-O-O']);
    const g = loadGameInput('[SetUp "1"]\n[FEN "r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 3 20"]\n\n20... O-O 21. O-O-O *');
    expect(g.startFen).toBe('r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 3 20');
  });
});

describe('PGN export → import round trip', () => {
  it('normal game with promotion, castling, ep, check and mate', async () => {
    const g = await human();
    const moves = ['e4', 'd5', 'e5', 'f5', 'exf6', 'Nc6', 'fxg7', 'Be6', 'gxh8=N', 'Qd6', 'Bb5', 'O-O-O', 'Nf3', 'a6', 'O-O', 'a5'];
    for (const m of moves) expect(await g.playerMove(m)).not.toBeNull();
    const pgn = g.pgn();
    const r = parsePgn(pgn);
    expect(r.ok && r.value.history()).toEqual(moves);
    expect(r.ok && r.value.getHeaders()).toMatchObject({ Site: 'Ход', Result: '*' });
  });

  it('custom FEN game (Black starts) with resignation keeps SetUp/FEN/Termination', async () => {
    const g = await human('r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 3 20');
    await g.playerMove('O-O');
    await g.playerMove('O-O-O');
    g.resign();
    const r = parsePgn(g.pgn());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.history()).toEqual(['O-O', 'O-O-O']);
    expect(r.value.getHeaders()).toMatchObject({ SetUp: '1', FEN: 'r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 3 20', Termination: 'Сдача', Result: '1-0' });
  });

  it('round trip with the engine as opponent (player Black) and checkmate result', async () => {
    const replies = ['f2f3', 'g2g4'];
    const g = new GameController({ bestMove: async () => replies.shift() ?? null }, { rng: () => 0.99 });
    await g.newGame({ playerColor: 'b', level: 4 });
    await g.playerMove('e5');
    await g.playerMove('Qh4#');
    const pgn = g.pgn();
    expect(pgn).toContain('[White "Stockfish 18 (уровень 4, ~1700)"]');
    expect(pgn).toContain('[Black "Игрок"]');
    expect(pgn).toContain('[Result "0-1"]');
    expect(pgn).toContain('[Termination "Мат"]');
    expect(pgn.trim().endsWith('0-1')).toBe(true);
    const r = parsePgn(pgn);
    expect(r.ok && r.value.isCheckmate()).toBe(true);
  });
});

describe('FEN', () => {
  it('valid FEN with en-passant square is preserved', () => {
    const fen = 'rnbqkbnr/ppp1pppp/8/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3';
    const r = parseFen(fen);
    expect(r).toEqual({ ok: true, value: fen });
    expect(new Chess(fen).moves()).toContain('exd6');
  });

  it('Russian errors', () => {
    expect(parseFen('')).toEqual({ ok: false, error: 'Вставьте FEN' });
    expect(parseFen('8/8/8/8/8/8/8/8 w - - 0 1')).toEqual({ ok: false, error: 'На доске нет белого короля' });
    expect(parseFen('4k3/8/8/8/8/8/8/4KK2 w - - 0 1').ok).toBe(false);
    expect(parseFen('4k3/8/8/8/8/8/8/4K2P w - - 0 1')).toEqual({ ok: false, error: 'Пешки не могут стоять на первой или последней горизонтали' });
    expect(parseFen('4k3/8/8/8/8/8/8/4K2R x - - 0 1')).toEqual({ ok: false, error: 'Очередь хода должна быть «w» или «b»' });
    expect(parseFen('4k3/4R3/8/8/8/8/8/4K3 w - - 0 1')).toEqual({
      ok: false,
      error: 'Невозможная позиция: король стороны, которая не ходит, под шахом',
    });
    expect(parseFen('4k3/8/8/8/8/8/8/4K3 w - e3 0 1').ok).toBe(false);
  });

  it('detectImport recognises FEN vs PGN, Windows line endings / surrounding whitespace', () => {
    const f = detectImport('\r\n  4k3/8/8/8/8/8/8/4K3 w - - 0 1 \r\n');
    expect(f.ok && f.value.kind).toBe('fen');
    const p = detectImport('[Event "x"]\r\n\r\n1. e4 e5\r\n');
    expect(p.ok && p.value.kind).toBe('pgn');
  });

  it('game can start from a custom FEN and the engine moves first if needed', async () => {
    const calls: string[] = [];
    const g = new GameController({ bestMove: async (fen) => (calls.push(fen), 'e8d8') }, { rng: () => 0.99 });
    await g.newGame({ fen: '4k3/8/8/8/8/8/4P3/4K3 b - - 0 1', playerColor: 'w' });
    expect(calls).toEqual(['4k3/8/8/8/8/8/4P3/4K3 b - - 0 1']);
    expect(g.history().map((m) => m.san)).toEqual(['Kd8']);
  });

  it('newGame with an invalid FEN throws a Russian error and keeps nothing half-done', async () => {
    const g = new GameController({ bestMove: async () => null });
    await expect(g.newGame({ fen: '8/8/8/8/8/8/8/8 w - - 0 1' })).rejects.toThrow('На доске нет белого короля');
  });
});

describe('BUG-002: malformed FEN is reported as a PGN error', () => {
  it('FEN with 7 ranks gets a FEN message, not «Не удалось разобрать PGN»', () => {
    const r = detectImport('rnbqkbnr/pppppppp/8/8/8/8/RNBQKBNR w KQkq - 0 1');
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).not.toMatch(/PGN/);
    const r2 = detectImport('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNX w KQkq - 0 1');
    expect(!r2.ok && r2.error).not.toMatch(/PGN/);
  });
});

describe('BUG-003: short FEN forms (4 fields / placement only) are rejected', () => {
  it('4-field FEN (EPD-style, as produced by many sites) is accepted', () => {
    const r = detectImport('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3');
    expect(r.ok).toBe(true);
  });
  it('placement-only FEN is accepted with White to move', () => {
    const r = detectImport('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR');
    expect(r.ok).toBe(true);
  });
});

describe('BUG-004: PGN file with several games', () => {
  it('pasting a multi-game PGN loads the first game (or explains it in Russian)', () => {
    const r = detectImport('[Event "1"]\n\n1. e4 e5 2. Nf3 Nc6 1-0\n\n[Event "2"]\n\n1. d4 d5 0-1\n');
    if (r.ok) expect(r.value.kind === 'pgn' && r.value.chess.history()).toEqual(['e4', 'e5', 'Nf3', 'Nc6']);
    else expect(r.error).not.toMatch(/строка \d+, символ/);
  });
});
