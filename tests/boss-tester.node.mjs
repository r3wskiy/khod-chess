// Tester (round 5): «Фишер» with the real Stockfish WASM in Node.   node tests/boss-tester.node.mjs
// - effective UCI options at every boss `go` after weak bot jobs (UCI_Elo floor, Skill 0, review multipv 3)
// - movetime respected (not cut short, not much longer), theatrical minimum also with a long classification before
// - forced mates found and converted against best defence (mate distance from a deep reference search)
// - abort mid-search: rejects at once, the engine stays usable and at full strength
// - the bot is weak again after the boss (options are not left at full strength)
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';
import { Engine, EngineCancelledError } from '../src/core/engine.ts';
import { Boss } from '../src/core/boss.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const jsPath = join(root, 'public/engine/stockfish-18-lite-single.js');
const wasmPath = join(root, 'public/engine/stockfish-18-lite-single.wasm');

async function nodeTransport() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-'));
  const cjs = join(dir, 'stockfish.cjs');
  copyFileSync(jsPath, cjs);
  const require = createRequire(import.meta.url);
  const INIT = require(cjs);
  let listener = () => {};
  const mod = { locateFile: (p) => (p.includes('.wasm') ? wasmPath : cjs), listener: (line) => listener(line) };
  await INIT()(mod);
  while (mod._isReady && !mod._isReady()) await new Promise((r) => setTimeout(r, 10));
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
        if (cmd === 'stop') return exec(cmd);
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
  return cond;
};

const inner = await nodeTransport();
const sent = [];
const engine = new Engine({ post: (c) => (sent.push(c), inner.post(c)), onLine: (l) => inner.onLine(l) });
await engine.init();
await engine.newGame();

/** the value of an option in effect when the n-th command was sent */
const effective = (upto, name) => sent.slice(0, upto).filter((c) => c.startsWith(`setoption name ${name} value `)).at(-1)?.split(' value ')[1];
function optionsAtLastGo(from) {
  const i = sent.findLastIndex((c, k) => k >= from && c.startsWith('go '));
  return { go: sent[i], limit: effective(i, 'UCI_LimitStrength'), skill: effective(i, 'Skill Level'), multipv: effective(i, 'MultiPV') };
}
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const MID = 'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N1PN2/PP3PPP/R2QKB1R w KQ - 0 8';
const boss = new Boss(engine);

// 1. after different weak jobs the boss search runs at full strength
const weak = [
  ['bot at the UCI_Elo floor (1320)', () => engine.bestMove(START, { elo: 1320, movetime: 100 })],
  ['bot below the floor (Skill Level 0)', () => engine.bestMove(START, { elo: 800, movetime: 100 })],
  ['bot with an explicit skill 3', () => engine.bestMove(START, { skill: 3, movetime: 100 })],
  ['review analysis multipv 3', () => engine.analyse(START, { multipv: 3, movetime: 100, key: 'review' })],
];
for (const [label, job] of weak) {
  await job();
  const n = sent.length;
  const t = Date.now();
  const mv = await boss.move(MID);
  const ms = Date.now() - t;
  const o = optionsAtLastGo(n);
  check(o.go === 'go movetime 2500' && o.limit === 'false' && o.skill === '20' && o.multipv === '1', `after ${label}: boss go at full strength (${JSON.stringify(o)})`);
  check(ms >= 2400 && ms <= 4000, `after ${label}: movetime respected (${ms} ms, ${mv})`);
}

// 2. the bot is weak again after the boss
{
  const n = sent.length;
  await engine.bestMove(START, { elo: 1400, movetime: 100 });
  const o = optionsAtLastGo(n);
  check(o.limit === 'true' && effective(sent.length, 'UCI_Elo') === '1400', `bot after the boss: UCI_LimitStrength true, UCI_Elo 1400 (${JSON.stringify(o)})`);
}

// 3. the theatrical minimum counts from startedAt: a long classification before does not add a second wait
{
  const t = Date.now();
  await boss.move(MID, { startedAt: t - 2000 });
  const ms = Date.now() - t;
  check(ms >= 2400 && ms < 3800, `startedAt 2 s ago: only the search time (${ms} ms)`);
  const quick = new Boss(engine, { movetime: 100, minDelayMs: 1200 });
  const t2 = Date.now();
  await quick.move(MID, { startedAt: t2 - 1000 });
  const ms2 = Date.now() - t2;
  check(ms2 >= 150 && ms2 < 700, `startedAt 1 s ago, movetime 100: waits the remaining ~0.2 s (${ms2} ms)`);
}

// 4. forced mates: reference mate distance (deep search), then the boss converts against full-strength defence
async function mateIn(fen) {
  const r = await engine.analyse(fen, { depth: 22, movetime: 6000, key: 'ref' });
  return r.lines[0]?.mate ?? null;
}
const MATES = [
  ['mate in 1 (Qxf7#)', 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4'],
  ['smothered mate (Philidor)', 'r3r2k/6pp/8/6N1/2Q5/8/6PP/7K w - - 0 1'],
  ['Légal-type mate', 'r2qkb1r/pp2nppp/3p4/2pNN1B1/2BnP3/3P4/PPP2PPP/R2bK2R w KQkq - 1 1'],
  ['rook ladder', '6k1/8/8/8/8/8/R7/1R4K1 w - - 0 1'],
  ['K+Q vs K', '8/8/8/4k3/8/8/8/3QK3 w - - 0 1'],
  ['black to mate (Qh4#-type)', 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2'],
];
for (const [label, fen] of MATES) {
  const ref = await mateIn(fen);
  const side = fen.split(' ')[1];
  const want = ref === null ? null : Math.abs(ref);
  if (!check(want !== null && (side === 'w' ? ref > 0 : ref < 0), `${label}: reference says forced mate in ${ref}`)) continue;
  const c = new Chess(fen);
  let bossMoves = 0;
  const t = Date.now();
  let first = 0;
  while (!c.isGameOver() && bossMoves < want + 3) {
    const t0 = Date.now();
    const u = await boss.move(c.fen());
    if (!first) first = Date.now() - t0;
    c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    bossMoves++;
    if (c.isGameOver()) break;
    const d = await engine.bestMove(c.fen(), { skill: 20, movetime: 300 });
    c.move({ from: d.slice(0, 2), to: d.slice(2, 4), promotion: d[4] });
  }
  check(c.isCheckmate() && c.turn() !== side && bossMoves <= want, `${label}: boss mates in ${bossMoves} (≤ ${want}), ${Date.now() - t} ms`);
  check(first >= 1190, `${label}: first move held to the theatrical minimum (${first} ms)`);
}

// 5. abort mid-search → rejects quickly; the next boss move is a normal full-strength search
{
  const ac = new AbortController();
  const t = Date.now();
  const p = boss.move(MID, { signal: ac.signal });
  setTimeout(() => ac.abort(), 500);
  let err = null;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  const ms = Date.now() - t;
  check(err instanceof EngineCancelledError && ms < 1200, `abort at 0.5 s → EngineCancelledError after ${ms} ms`);
  const n = sent.length;
  const t2 = Date.now();
  const mv = await boss.move(MID);
  const ms2 = Date.now() - t2;
  const o = optionsAtLastGo(n);
  check(!!mv && ms2 >= 2400 && ms2 < 4000 && o.limit === 'false' && o.skill === '20', `after an abort: next boss move ${mv} in ${ms2} ms at full strength`);
}

// 6. the boss punishes a hanging queen (strength sanity)
{
  const fen = 'rnb1kbnr/pppp1ppp/8/4p1q1/4P3/3P4/PPP2PPP/RNBQKBNR w KQkq - 1 3'; // white to move: Bxg5 wins the queen
  const mv = await boss.move(fen);
  check(mv === 'c1g5', `takes the hanging queen (${mv})`);
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall boss-tester checks passed');
process.exit(failures ? 1 : 0);
