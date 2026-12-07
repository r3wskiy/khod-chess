// Real-engine test of «Фишер» (src/core/boss.ts) in Node: `npm run test:boss`
// Full strength (Skill Level 20, no UCI_LimitStrength), ~2.5 s per move + theatrical minimum,
// classification of team moves with its own analysis keys, a short CoopLocal game with the real engine.
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';
import { Engine } from '../src/core/engine.ts';
import { Boss, BOSS_DEFAULTS } from '../src/core/boss.ts';
import { CoopLocal } from '../src/core/coop.ts';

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

// a weak bot move first (UCI_LimitStrength on) — the boss must switch back to full strength
await engine.bestMove('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { elo: 1400, movetime: 100 });

const boss = new Boss(engine); // defaults: 2500 ms + 1200 ms minimum
check(boss.movetime === 2500 && boss.minDelayMs === 1200, 'defaults 2500 ms / 1200 ms');
const positions = [
  ['opening', 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'],
  ['middlegame', 'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N1PN2/PP3PPP/R2QKB1R w KQ - 0 8'],
  ['mate', '6k1/5ppp/8/8/8/8/5PPP/RR4K1 w - - 0 1'],
];
for (const [label, fen] of positions) {
  const n = sent.length;
  const t = Date.now();
  const mv = await boss.move(fen);
  const ms = Date.now() - t;
  const legal = new Chess(fen).moves({ verbose: true }).some((m) => m.from + m.to + (m.promotion ?? '') === mv);
  console.log(`${label}: ${mv} in ${ms} ms`);
  check(legal, `${label}: legal move`);
  check(ms >= 1200 && ms <= BOSS_DEFAULTS.movetime + 1500, `${label}: within time (1.2 s … 4 s)`);
  const cmds = sent.slice(n);
  check(cmds.includes('go movetime 2500'), `${label}: go movetime 2500`);
  if (label === 'opening') {
    check(cmds.includes('setoption name UCI_LimitStrength value false'), 'UCI_LimitStrength switched off after the bot job');
    const skill = sent.filter((c) => c.startsWith('setoption name Skill Level')).at(-1);
    check(skill === 'setoption name Skill Level value 20', 'Skill Level 20');
  }
  if (label === 'mate') check(mv === 'b1b8' || mv === 'a1a8', 'finds the back-rank mate');
}

// short movetime: the theatrical minimum still holds
{
  const fast = new Boss(engine, { movetime: 200, minDelayMs: 1200 });
  const t = Date.now();
  await fast.move('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
  const ms = Date.now() - t;
  check(ms >= 1200 && ms < 2500, `movetime 200 → still ≥ 1.2 s (${ms} ms)`);
}

// classification: prefetch while the team thinks, then classify
{
  const fen = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
  boss.prefetch(fen);
  const t = Date.now();
  const queen = await boss.classify('rnbqkbnr/pppp1ppp/8/4p3/4P3/5Q2/PPPP1PPP/RNB1KBNR w KQkq - 0 2', 'f3f7');
  const good = await boss.classify(fen, 'f1b5');
  console.log(`classify: Qxf7+?? ${queen?.cls}, Bb5 ${good?.cls} (${Date.now() - t} ms)`);
  check(queen?.cls === 'blunder', 'Qxf7+?? (queen for a pawn) is a blunder');
  check(['best', 'only', 'excellent', 'good'].includes(good?.cls), 'Bb5 is fine');
}

// a short local coop game against the real engine (fast settings)
{
  const L = new CoopLocal({ boss: new Boss(engine, { movetime: 300, minDelayMs: 0 }), catalogue: (c) => [c.event + '.1', c.event + '.2'] });
  const taunts = [];
  L.on('taunt', (t) => taunts.push(t.event + ':' + (t.moveClass ?? '-')));
  L.start({ color: 'w' });
  const t = Date.now();
  const team = ['f2f3', 'g2g4']; // Fool's mate: the boss must find Qh4#
  for (const m of team) {
    while (!L.isHumanTurn() && !L.getState().result) await new Promise((r) => setTimeout(r, 20));
    L.move(m);
  }
  while (!L.getState().result && Date.now() - t < 20000) await new Promise((r) => setTimeout(r, 20));
  const st = L.getState();
  console.log('local game:', st.moves.join(' '), st.result, taunts.join(', '));
  check(st.result?.reason === 'checkmate' && st.result.winner === 'b', 'the boss mates the team (Qh4#)');
  check(taunts.at(-1)?.startsWith('loss'), 'loss taunt at the end');
  L.dispose();
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall boss checks passed');
process.exit(failures ? 1 : 0);
