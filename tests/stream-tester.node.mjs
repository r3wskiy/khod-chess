// Tester, round 6 — real Stockfish: is the phase-2 trigger («Зевок» of the team) accurate?
//   node tests/stream-tester.node.mjs        (exit 1 = a check failed)
// True blunders must classify as «blunder»; sound sacrifices, a winning exchange sac and an ordinary slip must NOT;
// the boss's own blunder never escalates; between a stage-1 (limited) boss move and the classification the engine is
// switched back to full strength (the classification must not run at UCI_Elo 2000).
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';
import { Engine } from '../src/core/engine.ts';
import { Boss } from '../src/core/boss.ts';
import { CoopLocal } from '../src/core/coop.ts';
import { STREAM_STAGES, streamPersonaConfig } from '../src/core/stream-lines.ts';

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

let failures = 0;
const check = (cond, msg) => {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
};

const inner = await nodeTransport();
const sent = [];
const engine = new Engine({ post: (c) => (sent.push(c), inner.post(c)), onLine: (l) => inner.onLine(l) });
await engine.init();
await engine.newGame();
const boss = new Boss(engine, { minDelayMs: 0, stages: STREAM_STAGES });

// [name, fenBefore, uci, expectBlunder]
const CASES = [
  // true blunders
  ['queen for a pawn: 3.Qxe5+?? Nxe5', 'r1bqkbnr/pppp1ppp/2n5/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR w KQkq - 2 3', 'h5e5', true],
  ['black hangs the queen: 2…Qg5?? Nxg5', 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2', 'd8g5', true],
  ['allows mate in 1: 2.g4?? Qh4#', 'rnbqkbnr/pppp1ppp/8/4p3/8/5P2/PPPPP1PP/RNBQKBNR w KQkq - 0 2', 'g2g4', true],
  // NOT blunders
  ['Philidor: queen sacrifice Qg8+!! (mate in 2)', '5r1k/pp4pp/7N/q2Q4/8/8/5PPP/6K1 w - - 0 1', 'd5g8', false],
  ['exchange sac when totally winning: Rxf7 (Q+R vs N)', '6k1/5ppp/8/4n3/8/8/6PP/R2Q1RK1 w - - 0 1', 'f1f7', false],
  ['ordinary opening move 1.e4', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'e2e4', false],
  ['a pawn slip (mistake at most): 3.d4?! early', 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 2', 'b2b4', false],
  ['still mating after a non-mating move (K+Q vs K)', '7k/8/6K1/8/8/8/8/1Q6 w - - 0 1', 'b1b2', false],
  ['already lost: another pawn goes (no win% to lose)', '4k3/8/8/8/8/2q5/3q4/K7 w - - 0 1', 'a1b1', null],
];

for (const [name, fen, uci, want] of CASES) {
  const legal = new Chess(fen).moves({ verbose: true }).some((m) => m.from + m.to + (m.promotion ?? '') === uci);
  if (!legal) {
    check(false, `${name}: ${uci} is legal in the position`);
    continue;
  }
  boss.prefetch(fen);
  const v = await boss.classify(fen, uci);
  const tag = `${name}: ${v?.cls} (before ${JSON.stringify(v?.evalBefore)} after ${JSON.stringify(v?.evalAfter)})`;
  if (want === null) console.log(`info ${tag}`);
  else check(!!v && (v.cls === 'blunder') === want, tag);
}

// the classification right after a limited stage-1 boss move runs at full strength
{
  const fen = 'r1bqkbnr/pppp1ppp/2n5/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR w KQkq - 2 3';
  await boss.move('r1bqkbnr/pppp1ppp/2n5/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 2 3', { stage: 1 });
  const n = sent.length;
  await boss.classify(fen, 'f1c4');
  const cmds = sent.slice(n);
  const firstGo = cmds.findIndex((c) => c.startsWith('go'));
  const before = cmds.slice(0, firstGo);
  const lim = [...sent.slice(0, n + firstGo)].reverse().find((c) => c.startsWith('setoption name UCI_LimitStrength'));
  check(lim === 'setoption name UCI_LimitStrength value false', `classification after a stage-1 move: UCI_LimitStrength false before its go (${before.join(' | ')})`);
}

// CoopLocal with the real engine: the boss's own blunder (scripted) never escalates
{
  const real = new Boss(engine, { minDelayMs: 0, stages: { 1: { elo: 2000, movetime: 300 }, 2: { elo: null, movetime: 300 } } });
  const script = ['', 'g8f6', '', 'f6g4']; // 1.e4 Nf6 2.d4 Ng4?? (hangs the knight) 3.Qxg4 — the boss's blunder
  const spy = {
    move: async (f, o) => {
      const ply = (Number(f.split(' ')[5]) - 1) * 2 + (f.split(' ')[1] === 'b' ? 1 : 0);
      const u = script[ply];
      if (u && new Chess(f).moves({ verbose: true }).some((m) => m.from + m.to === u)) return u;
      return real.move(f, o);
    },
    classify: (f, u, o) => real.classify(f, u, o),
    prefetch: (f) => real.prefetch(f),
    newGame: () => real.newGame(),
  };
  const L = new CoopLocal({ boss: spy, mode: 'stream', personas: { stream: streamPersonaConfig() } });
  const stages = [];
  L.on('stage', (e) => stages.push(e));
  L.start({ color: 'w', names: ['Аня', 'Миша'] });
  const wait = async (fn, ms = 20000) => {
    const t = Date.now();
    while (!fn() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 20));
  };
  for (const m of ['e2e4', 'd2d4', 'd1g4']) {
    await wait(() => L.isHumanTurn() || !!L.getState().result);
    if (!new Chess(L.fen()).moves({ verbose: true }).some((x) => x.from + x.to === m)) break;
    L.move(m);
  }
  await wait(() => L.getState().moves.length >= 6, 10000);
  await new Promise((r) => setTimeout(r, 1500));
  const st = L.getState();
  console.log('boss-blunder game:', st.moves.join(' '), JSON.stringify(st.verdicts));
  check(stages.length === 0 && st.stage === 1, `the boss's own blunder (…Ng4??) never escalates (stage ${st.stage})`);
  check(Object.values(st.verdicts).every((c) => c !== 'blunder'), 'none of the team moves classified «Зевок»');
  L.dispose();
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
