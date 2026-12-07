// Real-engine smoke test in Node: `node tests/engine.node.mjs`
// Loads public/engine/stockfish-18-lite-single.js (+ .wasm) through Emscripten's
// Node path and drives it with the same Engine class the app uses.
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, isCancelled } from '../src/core/engine.ts';
import { analyseGame, CLASS_LABELS } from '../src/core/review.ts';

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
const info = await engine.init();
console.log('engine:', info.name);
console.log('UCI_Elo range:', info.eloRange, '| Skill Level:', info.options['Skill Level']);
console.log('options:', Object.keys(info.options).join(', '));
await engine.newGame();

// 1. White mate in 1 (Ra8#)
let t = Date.now();
let r = await engine.analyse('6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1', { depth: 10, multipv: 2 });
console.log(`mate-in-1 (white) ${Date.now() - t}ms:`, r.bestmove, r.lines.map(fmt));
check(r.bestmove === 'a1a8' && r.lines[0].mate === 1, 'white mate in 1: a1a8, mate +1');

// 2. Black mate in 1 — score must be negative (White POV)
r = await engine.analyse('r5k1/8/8/8/8/8/5PPP/6K1 b - - 0 1', { depth: 10, multipv: 2 });
console.log('mate-in-1 (black):', r.bestmove, r.lines.map(fmt));
check(r.bestmove === 'a8a1' && r.lines[0].mate === -1, 'black mate in 1: a8a1, mate -1 (white POV)');

// 3. Start position
t = Date.now();
r = await engine.analyse('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { depth: 12, multipv: 2 });
console.log(`startpos d12 ${Date.now() - t}ms:`, r.bestmove, r.lines.map(fmt));
check(r.lines.length === 2 && Math.abs(r.lines[0].cp) < 100, 'start position ~equal, 2 lines');

// 4. Already mated position: no bestmove, score = -MATE_CP for white
r = await engine.analyse('R5k1/5ppp/8/8/8/8/5PPP/6K1 b - - 1 1', { depth: 5 });
console.log('checkmated:', r);
check(r.bestmove === null && r.lines[0]?.cp === 100000, 'black is mated → bestmove null, cp +100000');

// 5. Cancellation: second analysis with same key supersedes the first
const p1 = engine.analyse('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { depth: 30 });
const p2 = engine.analyse('6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1', { depth: 8 });
const [s1, s2] = await Promise.allSettled([p1, p2]);
check(s1.status === 'rejected' && isCancelled(s1.reason), 'first analysis cancelled');
check(s2.status === 'fulfilled' && s2.value.bestmove === 'a1a8', 'second analysis completes');

// 6. Limited strength move
for (const elo of [800, 1400, 2400]) {
  t = Date.now();
  const mv = await engine.bestMove('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', { elo, movetime: 300 });
  console.log(`bestMove elo ${elo}: ${mv} (${Date.now() - t}ms)`);
  check(typeof mv === 'string' && /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(mv), `elo ${elo} returns a move`);
}

// 7. Concurrency: interleaved calls are serialised
const results = await Promise.all([
  engine.bestMove('6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1', { depth: 6 }),
  engine.analyse('r5k1/8/8/8/8/8/5PPP/6K1 b - - 0 1', { depth: 6, key: 'other' }),
  engine.bestMove('r5k1/8/8/8/8/8/5PPP/6K1 b - - 0 1', { depth: 6 }),
]);
check(results[0] === 'a1a8' && results[1].bestmove === 'a8a1' && results[2] === 'a8a1', 'serial queue keeps jobs separate');

// 8. Full game review with the real engine (depth 12, multipv 2)
t = Date.now();
const pgn = '1. e4 e5 2. Nf3 Nc6 3. Bc4 Nd4 4. Nxe5 Qg5 5. Nxf7 Qxg2 6. Rf1 Qxe4+ 7. Be2 Nf3# 0-1';
const rev = await analyseGame(pgn, engine);
console.log(`review of ${rev.plies.length} plies in ${Date.now() - t}ms`);
for (const p of rev.plies) console.log(`  ${p.moveNumber}${p.color === 'w' ? '.' : '...'} ${p.san.padEnd(6)} ${CLASS_LABELS[p.class].padEnd(13)} best ${String(p.bestSan).padEnd(6)} acc ${p.accuracy.toFixed(0)}`);
console.log('accuracy white/black:', rev.white.accuracy?.toFixed(1), rev.black.accuracy?.toFixed(1), 'white counts', rev.white.counts);
check(rev.plies[8].class === 'blunder', '5. Nxf7?? is a blunder');
check(rev.plies[13].class === 'best' || rev.plies[13].class === 'only', '7...Nf3# is best/only');

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall engine checks passed');
process.exit(failures ? 1 : 0);
