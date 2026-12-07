// Tester: real-engine checks (levels, special positions, rapid concurrent calls). `node tests/engine-tester.node.mjs`
// Loads public/engine/stockfish-18-lite-single.js (+ .wasm) through Emscripten's
// Node path and drives it with the same Engine class the app uses.
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, isCancelled } from '../src/core/engine.ts';
import { analyseGame } from '../src/core/review.ts';
import { GameController, LEVELS } from '../src/core/game.ts';
import { Chess } from 'chess.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const jsPath = join(root, 'public/engine/stockfish-18-lite-single.js');
const wasmPath = join(root, 'public/engine/stockfish-18-lite-single.wasm');

async function nodeTransport() {
  // package.json has "type": "module", so the UMD engine must be loaded as .cjs
  const dir = mkdtempSync(join(tmpdir(), 'sf-'));
  const cjs = join(dir, 'stockfish.cjs');
  copyFileSync(jsPath, cjs);
  const require = createRequire(import.meta.url);
  const INIT = require(cjs);
  let listener = () => {};
  const mod = {
    locateFile: (p) => (p.includes('.wasm') ? wasmPath : cjs),
    listener: (line) => listener(line),
  };
  await INIT()(mod);
  while (mod._isReady && !mod._isReady()) await new Promise((r) => setTimeout(r, 10));
  // Mirror the worker's command handling: queue go/setoption while searching.
  const pending = [];
  const exec = (c) => mod.ccall('command', null, ['string'], [c], { async: /^go\b/.test(c) });
  const flush = () => {
    while (pending.length && !mod._isSearching()) exec(pending.shift());
  };
  mod.onDoneSearching = () => setTimeout(flush, 1);
  return {
    post(cmd) {
      setImmediate(() => {
        if (cmd === 'quit') return;
        if (cmd.startsWith('go') || cmd.startsWith('setoption')) {
          pending.push(cmd);
          flush();
        } else exec(cmd);
      });
    },
    onLine(l) {
      listener = l;
    },
  };
}

const fmt = (l) => `${l.mate !== undefined ? '#' + l.mate : (l.cp / 100).toFixed(2)} d${l.depth} ${l.pv.slice(0, 6).join(' ')}`;
let failures = 0;
const check = (cond, msg) => {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
};
const engine = new Engine(await nodeTransport());
await engine.init();
await engine.newGame();
const legal = (fen, uci) => {
  try { new Chess(fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }); return true; } catch { return false; }
};

// 1. Levels 1..6 through GameController produce legal moves (incl. promotion and a forced position)
const positions = [
  'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
  'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R b KQkq - 0 1',
  '8/1P4k1/8/8/8/8/6K1/8 w - - 0 1',
];
for (const lvl of LEVELS) {
  for (const fen of positions) {
    const g = new GameController(engine);
    const color = fen.split(' ')[1] === 'w' ? 'b' : 'w';
    await g.newGame({ fen, playerColor: color, level: lvl.level });
    const m = g.history()[0];
    check(!!m && g.history().length === 1, `level ${lvl.level} plays a legal move in ${fen.slice(0, 20)}…: ${m?.san}`);
  }
  // a short game: engine vs "player" random moves for 6 plies
  const g = new GameController(engine);
  await g.newGame({ playerColor: 'b', level: lvl.level });
  for (let i = 0; i < 3 && !g.status().over; i++) {
    const ms = g.legalMoves();
    await g.playerMove(ms[i % ms.length].san);
  }
  check(g.history().length >= 6, `level ${lvl.level}: engine answered every move (${g.history().map((m) => m.san).join(' ')})`);
}

// 2. Special positions
let r = await engine.analyse('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1', { depth: 8, multipv: 2 });
check(r.bestmove === null && r.lines.length <= 1 && (r.lines[0]?.cp ?? 0) === 0, `stalemate: bestmove null, cp 0 (${JSON.stringify(r)})`);
r = await engine.analyse('6k1/5ppp/8/8/8/8/5PPP/r5K1 w - - 0 1', { depth: 5 });
check(r.bestmove === null && r.lines[0]?.cp === -100000, 'white is mated → cp -100000');
r = await engine.analyse('7k/8/6K1/8/8/8/8/R7 b - - 0 1', { depth: 10, multipv: 3 });
check(r.bestmove === 'h8g8' && r.lines.length === 1, `only one legal move (Kg8): ${r.bestmove}, ${r.lines.length} line(s)`);
r = await engine.analyse('7k/8/6K1/8/8/8/8/R7 b - - 0 1', { depth: 10, multipv: 2 });
check(r.lines.length === 1, 'one legal move with multipv 2 → one line');
r = await engine.analyse('7k/8/8/8/8/8/1q6/K7 w - - 0 1', { depth: 10, multipv: 2 });
check(r.bestmove === 'a1b2', `one legal move Kxb2 (white to move) ${r.bestmove}`);
r = await engine.analyse('6k1/8/6K1/8/8/8/8/R7 w - - 0 1', { depth: 14 });
check(r.lines[0].mate > 0, `white mates (mate ${r.lines[0].mate})`);
r = await engine.analyse('6K1/8/6k1/8/8/8/8/r7 b - - 0 1', { depth: 14 });
check(r.lines[0].mate < 0, `black mates → negative mate in white POV (mate ${r.lines[0].mate})`);
r = await engine.analyse('6K1/8/6k1/8/8/8/8/r7 w - - 0 1', { depth: 14 });
check(r.lines[0].mate < 0, `white to move but being mated → negative (mate ${r.lines[0].mate})`);

// 3. Rapid concurrent calls like the Play screen: live + badge + engine reply + hint, then a new live supersedes
const f1 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const f2 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
const f3 = '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1';
for (let round = 0; round < 5; round++) {
  const live1 = engine.analyse(f2, { depth: 14, movetime: 700, multipv: 2, key: 'live' });
  const badge = engine.analyse(f1, { depth: 11, movetime: 350, key: 'badge' });
  const reply = engine.bestMove(f1, { elo: 1700, movetime: 200 });
  const hint = engine.bestMove(f3, { movetime: 200 });
  const live2 = engine.analyse(f3, { depth: 8, multipv: 2, key: 'live' });
  const [a, b, c, d, e] = await Promise.allSettled([live1, badge, reply, hint, live2]);
  check(a.status === 'rejected' && isCancelled(a.reason), `round ${round}: superseded live is cancelled`);
  check(b.status === 'fulfilled' && legal(f1, b.value.bestmove), `round ${round}: badge analysis legal in its own FEN (${b.value?.bestmove})`);
  check(c.status === 'fulfilled' && legal(f1, c.value), `round ${round}: engine reply legal (${c.value})`);
  check(d.status === 'fulfilled' && d.value === 'a1a8', `round ${round}: hint is the mate (${d.value})`);
  check(e.status === 'fulfilled' && e.value.bestmove === 'a1a8' && e.value.lines[0].mate === 1, `round ${round}: new live result belongs to its FEN`);
}

// 4. stop() during a long search, then everything works again; abort signal
const long = engine.analyse(f1, { depth: 40, key: 'x' });
const queued = engine.bestMove(f2, { movetime: 100 });
await new Promise((res) => setTimeout(res, 100));
engine.stop();
const [l, q] = await Promise.allSettled([long, queued]);
check(l.status === 'rejected' && q.status === 'rejected', 'stop() rejects running + queued jobs');
const after = await engine.bestMove(f3, { depth: 6 });
check(after === 'a1a8', `engine works after stop (${after})`);
const ac = new AbortController();
const ab = engine.bestMove(f1, { movetime: 3000, signal: ac.signal });
setTimeout(() => ac.abort(), 50);
const t0 = Date.now();
const abr = await Promise.allSettled([ab]);
check(abr[0].status === 'rejected' && Date.now() - t0 < 1500, 'abort signal rejects quickly');
const after2 = await engine.analyse(f3, { depth: 6 });
check(after2.bestmove === 'a1a8', 'no stale bestmove leaks into the next job after abort');

// 5. Many rapid live analyses (user scrolling through moves): only the last one resolves, and fast
const fens = [];
{ const c = new Chess(); for (const s of ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Be7']) { c.move(s); fens.push(c.fen()); } }
const t1 = Date.now();
const ps = fens.map((f) => engine.analyse(f, { depth: 18, key: 'nav' }));
const res = await Promise.allSettled(ps);
check(res.slice(0, -1).every((x) => x.status === 'rejected') && res.at(-1).status === 'fulfilled', 'only the last navigation analysis survives');
check(legal(fens.at(-1), res.at(-1).value.bestmove), 'last navigation result legal in its FEN');
console.log(`   rapid nav took ${Date.now() - t1}ms`);

// 6. Real review: player is Black, custom FEN, ends in mate
const rev = await analyseGame('[SetUp "1"]\n[FEN "r3k2r/ppp2ppp/8/8/8/8/PPP2PPP/R3K2R b KQkq - 0 10"]\n\n10... O-O-O 11. O-O Rd1 12. Rfxd1 a6 13. Rd8+ Rxd8 *', engine);
check(rev.plies[0].moveNumber === 10 && rev.plies[0].color === 'b', 'custom FEN review: move numbers');
check(rev.plies[1].class !== 'blunder', `11. O-O (natural) not a blunder: ${rev.plies[1].class}`);
check(['mistake', 'blunder'].includes(rev.plies[2].class), `11...Rd1?? hangs a rook: ${rev.plies[2].class}`);
const mate = await analyseGame('1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7#', engine);
check(['blunder', 'mistake'].includes(mate.plies[5].class), `3...Nf6?? allows mate: ${mate.plies[5].class}`);
check(['best', 'only'].includes(mate.plies[6].class), `4. Qxf7# best: ${mate.plies[6].class}`);
check(mate.black.accuracy < mate.white.accuracy, 'black accuracy lower');

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall tester engine checks passed');
process.exit(failures ? 1 : 0);
