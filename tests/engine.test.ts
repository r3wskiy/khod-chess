import { describe, expect, it } from 'vitest';
import { Engine, isCancelled, MATE_CP, parseInfo, toWhitePov, type EngineTransport } from '../src/core/engine.ts';

const OPTIONS = [
  'id name FakeFish',
  'option name MultiPV type spin default 1 min 1 max 256',
  'option name Skill Level type spin default 20 min 0 max 20',
  'option name UCI_LimitStrength type check default false',
  'option name UCI_Elo type spin default 1320 min 1320 max 3190',
  'uciok',
];

/**
 * Fake UCI engine. `go` searches finish when `finish()` is called (or immediately in auto mode).
 * Search output is produced by `script(fen)`.
 */
class FakeTransport implements EngineTransport {
  sent: string[] = [];
  auto = true;
  private listener: (l: string) => void = () => {};
  private fen = '';
  private searching: { fen: string } | null = null;
  private script: (fen: string) => string[];
  constructor(script: (fen: string) => string[]) {
    this.script = script;
  }
  onLine(l: (line: string) => void) {
    this.listener = l;
  }
  post(cmd: string) {
    this.sent.push(cmd);
    queueMicrotask(() => this.handle(cmd));
  }
  private emit(...lines: string[]) {
    for (const l of lines) this.listener(l);
  }
  private handle(cmd: string) {
    if (cmd === 'uci') this.emit(...OPTIONS);
    else if (cmd === 'isready') this.emit('readyok');
    else if (cmd.startsWith('position fen ')) this.fen = cmd.slice(13);
    else if (cmd.startsWith('go')) {
      if (this.searching) throw new Error('go while searching: ' + cmd);
      this.searching = { fen: this.fen };
      if (this.auto) this.finish();
    } else if (cmd === 'stop') this.finish();
  }
  finish() {
    if (!this.searching) return;
    const out = this.script(this.searching.fen);
    this.searching = null;
    this.emit(...out);
  }
}

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const BLACK = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const tick = () => new Promise((r) => setTimeout(r, 0));

function standardScript(fen: string): string[] {
  if (fen === BLACK) return ['info depth 10 multipv 1 score cp 40 pv e7e5 g1f3', 'info depth 10 multipv 2 score mate 3 pv d7d5', 'bestmove e7e5'];
  if (fen.startsWith('mated')) return ['info depth 0 score mate 0', 'bestmove (none)'];
  return [
    'info depth 9 multipv 1 score cp 20 pv d2d4',
    'info depth 10 multipv 1 score cp 30 lowerbound pv e2e4',
    'info depth 10 multipv 1 score cp 25 pv e2e4 e7e5',
    'info depth 10 multipv 2 score cp 10 pv d2d4 d7d5',
    'bestmove e2e4 ponder e7e5',
  ];
}

describe('parseInfo / toWhitePov', () => {
  it('parses scores, bounds and pv', () => {
    expect(parseInfo('info depth 12 seldepth 15 multipv 2 score cp -31 nodes 5 nps 1 time 3 pv e7e5 g1f3')).toEqual({
      depth: 12, multipv: 2, cp: -31, mate: undefined, pv: ['e7e5', 'g1f3'], bound: undefined,
    });
    expect(parseInfo('info depth 3 score mate -2 upperbound pv a1a2')).toMatchObject({ mate: -2, bound: 'upper' });
    expect(parseInfo('info depth 0 score mate 0')).toMatchObject({ mate: 0, pv: [] });
    expect(parseInfo('info string NNUE evaluation')).toBeNull();
    expect(parseInfo('info depth 5 currmove e2e4 currmovenumber 1')).toBeNull();
  });
  it('normalises to White POV', () => {
    expect(toWhitePov({ cp: 50 }, true)).toEqual({ cp: 50 });
    expect(toWhitePov({ cp: 50 }, false)).toEqual({ cp: -50 });
    expect(toWhitePov({ mate: 2 }, false)).toEqual({ mate: -2 });
    expect(toWhitePov({ mate: 0 }, true)).toEqual({ cp: -MATE_CP });
    expect(toWhitePov({ mate: 0 }, false)).toEqual({ cp: MATE_CP });
  });
});

describe('Engine (fake transport)', () => {
  it('init parses options and Elo range', async () => {
    const t = new FakeTransport(standardScript);
    const e = new Engine(t);
    const info = await e.init();
    expect(info.name).toBe('FakeFish');
    expect(info.eloRange).toEqual({ min: 1320, max: 3190 });
    expect(info.options['Skill Level']).toMatchObject({ min: 0, max: 20, default: '20' });
    await e.init();
    expect(t.sent.filter((c) => c === 'uci')).toHaveLength(1);
  });

  it('init rejects when the engine never answers', async () => {
    const silent: EngineTransport = { post: () => {}, onLine: () => {} };
    await expect(new Engine(silent).init(20)).rejects.toThrow('Движок не запустился');
  });

  it('analyse returns sorted lines, ignores bound lines, white POV', async () => {
    const t = new FakeTransport(standardScript);
    const e = new Engine(t);
    const r = await e.analyse(START, { depth: 10, multipv: 2 });
    expect(r.bestmove).toBe('e2e4');
    expect(r.lines).toEqual([
      { pv: ['e2e4', 'e7e5'], depth: 10, multipv: 1, cp: 25 },
      { pv: ['d2d4', 'd7d5'], depth: 10, multipv: 2, cp: 10 },
    ]);
    expect(t.sent).toContain('setoption name MultiPV value 2');
    expect(t.sent).toContain(`position fen ${START}`);
    expect(t.sent).toContain('go depth 10');

    const b = await e.analyse(BLACK, { movetime: 100, multipv: 2 });
    expect(b.lines[0].cp).toBe(-40);
    expect(b.lines[1].mate).toBe(-3);
    expect(t.sent.at(-1)).toBe('go movetime 100');
    // MultiPV unchanged → not resent
    expect(t.sent.filter((c) => c === 'setoption name MultiPV value 2')).toHaveLength(1);
  });

  it('mated position → bestmove null, ±MATE_CP', async () => {
    const e = new Engine(new FakeTransport(standardScript));
    const r = await e.analyse('mated w - - 0 1');
    expect(r).toEqual({ bestmove: null, lines: [{ pv: [], depth: 0, multipv: 1, cp: -MATE_CP }] });
  });

  it('onInfo streams updates', async () => {
    const e = new Engine(new FakeTransport(standardScript));
    const seen: number[] = [];
    await e.analyse(START, { onInfo: (ls) => seen.push(ls.length) });
    expect(seen.length).toBeGreaterThan(1);
  });

  it('a new analysis cancels the running one with the same key (sends stop)', async () => {
    const t = new FakeTransport(standardScript);
    t.auto = false;
    const e = new Engine(t);
    await e.init();
    const p1 = e.analyse(START, { depth: 30 });
    await tick();
    const p2 = e.analyse(BLACK, { depth: 5 });
    await expect(p1).rejects.toSatisfy(isCancelled);
    expect(t.sent).toContain('stop');
    await tick();
    t.finish();
    const r2 = await p2;
    expect(r2.bestmove).toBe('e7e5');
  });

  it('different keys do not cancel each other and never interleave', async () => {
    const t = new FakeTransport(standardScript);
    const e = new Engine(t);
    const [a, b, c] = await Promise.all([
      e.analyse(START, { key: 'review' }),
      e.analyse(BLACK, { key: 'live' }),
      e.bestMove(BLACK, { elo: 1500, movetime: 50 }),
    ]);
    expect(a.bestmove).toBe('e2e4');
    expect(b.bestmove).toBe('e7e5');
    expect(c).toBe('e7e5');
    // every `go` is followed by its own position before the next go
    const gos = t.sent.map((s, i) => (s.startsWith('go') ? i : -1)).filter((i) => i >= 0);
    expect(gos).toHaveLength(3);
  });

  it('bestMove strength options: UCI_Elo when ≥ 1320, Skill Level 0 below, full strength otherwise', async () => {
    const t = new FakeTransport(standardScript);
    const e = new Engine(t);
    await e.bestMove(START, { elo: 2000, movetime: 10 });
    expect(t.sent).toEqual(expect.arrayContaining(['setoption name UCI_LimitStrength value true', 'setoption name UCI_Elo value 2000']));
    await e.bestMove(START, { elo: 800 });
    expect(t.sent).toEqual(expect.arrayContaining(['setoption name UCI_LimitStrength value false', 'setoption name Skill Level value 0']));
    await e.bestMove(START, { elo: 5000 });
    expect(t.sent).toContain('setoption name UCI_Elo value 3190');
    await e.bestMove(START, { skill: 7, depth: 3 });
    expect(t.sent).toContain('setoption name Skill Level value 7');
    expect(t.sent.at(-1)).toBe('go depth 3');
    await e.analyse(START);
    expect(t.sent).toContain('setoption name Skill Level value 20');
  });

  it('AbortSignal cancels a queued or running bestMove; stop() cancels all', async () => {
    const t = new FakeTransport(standardScript);
    t.auto = false;
    const e = new Engine(t);
    await e.init();
    const ac = new AbortController();
    const p1 = e.bestMove(START, { signal: ac.signal });
    const p2 = e.bestMove(START);
    await tick();
    ac.abort();
    await expect(p1).rejects.toSatisfy(isCancelled);
    await tick(); // 'stop' ended the first search; the second job is now searching
    expect(t.sent.filter((c) => c.startsWith('go'))).toHaveLength(2);
    e.stop();
    await expect(p2).rejects.toSatisfy(isCancelled);
    // engine still usable
    t.auto = true;
    await tick();
    expect(await e.bestMove(BLACK)).toBe('e7e5');
  });
});
