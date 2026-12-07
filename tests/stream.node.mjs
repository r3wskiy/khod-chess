// Real-engine test of «Вдвоём против стримера» (round 6) in Node: `npm run test:stream`
// Phase 1: UCI_LimitStrength + UCI_Elo 2000, go movetime 1500. Phase 2: no limit, Skill Level 20, movetime 2500.
// A CoopLocal stream game against the real engine: a real «Зевок» (Qxf7+?? style queen hang) switches to phase 2,
// the boss's first phase-2 move waits for the 2.5 s transition, later moves use full strength.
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
const fen = 'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N1PN2/PP3PPP/R2QKB1R w KQ - 0 8';
const legal = (f, m) => new Chess(f).moves({ verbose: true }).some((x) => x.from + x.to + (x.promotion ?? '') === m);

// phase 1
{
  const n = sent.length;
  const t = Date.now();
  const mv = await boss.move(fen, { stage: 1 });
  const ms = Date.now() - t;
  const cmds = sent.slice(n);
  console.log(`phase 1: ${mv} in ${ms} ms; ${cmds.filter((c) => c.startsWith('setoption') || c.startsWith('go')).join(' | ')}`);
  check(legal(fen, mv), 'phase 1: legal move');
  check(cmds.includes('setoption name UCI_LimitStrength value true'), 'phase 1: UCI_LimitStrength true');
  check(cmds.includes('setoption name UCI_Elo value 2000'), 'phase 1: UCI_Elo 2000');
  check(cmds.includes('go movetime 1500'), 'phase 1: go movetime 1500');
  check(ms >= 1300 && ms < 3000, `phase 1: ~1.5 s (${ms} ms)`);
}
// phase 2
{
  const n = sent.length;
  const t = Date.now();
  const mv = await boss.move(fen, { stage: 2 });
  const ms = Date.now() - t;
  const cmds = sent.slice(n);
  console.log(`phase 2: ${mv} in ${ms} ms; ${cmds.filter((c) => c.startsWith('setoption') || c.startsWith('go')).join(' | ')}`);
  check(legal(fen, mv), 'phase 2: legal move');
  check(cmds.includes('setoption name UCI_LimitStrength value false'), 'phase 2: UCI_LimitStrength false (no limit)');
  const skill = sent.filter((c) => c.startsWith('setoption name Skill Level')).at(-1);
  check(skill === 'setoption name Skill Level value 20', 'phase 2: Skill Level 20');
  check(cmds.includes('go movetime 2500'), 'phase 2: go movetime 2500');
  check(ms >= 2300 && ms < 4500, `phase 2: ~2.5 s (${ms} ms)`);
}
// phase 2 finds a mate in 1 that phase 1 may miss; at least phase 2 must find it
{
  const mate = '6k1/5ppp/8/8/8/8/5PPP/RR4K1 w - - 0 1';
  const mv = await boss.move(mate, { stage: 2 });
  check(mv === 'b1b8' || mv === 'a1a8', `phase 2 finds the back-rank mate (${mv})`);
}

// a stream game on one device against the real engine: a real blunder switches the stage
{
  const log = [];
  const real = new Boss(engine, { minDelayMs: 0, stages: { 1: { elo: 2000, movetime: 300 }, 2: { elo: null, movetime: 400 } } });
  const spy = {
    move: (f, o) => (log.push({ stage: o?.stage, minDelayMs: o?.minDelayMs, at: Date.now() }), real.move(f, o)),
    classify: (f, u, o) => real.classify(f, u, o),
    prefetch: (f) => real.prefetch(f),
    newGame: () => real.newGame(),
  };
  const L = new CoopLocal({ boss: spy, mode: 'stream', personas: { stream: streamPersonaConfig() } });
  const stages = [];
  const verdicts = [];
  L.on('stage', (e) => stages.push({ ...e, t: Date.now() }));
  L.start({ color: 'w', names: ['Аня', 'Миша'] });
  const wait = async (fn, ms = 20000) => {
    const t = Date.now();
    while (!fn() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 20));
  };
  // play solid moves until a queen move can be hung: e4, Qh5 (if legal), then Qxh7 / Qxf7 / a queen move into a pawn
  let played = 0;
  while (!stages.length && played < 12 && !L.getState().result) {
    await wait(() => L.isHumanTurn() || !!L.getState().result);
    if (L.getState().result) break;
    const c = new Chess(L.fen());
    // a blunder: move the queen to a square attacked by a pawn (or give it for a pawn), else develop
    const qHang = c.moves({ verbose: true }).filter((m) => m.piece === 'q').find((m) => {
      const t = new Chess(c.fen());
      t.move(m);
      return t.moves({ verbose: true }).some((r) => r.to === m.to && r.piece === 'p');
    });
    const dev = ['e2e4', 'd1h5', 'd1f3', 'g1f3', 'b1c3', 'd2d3'].find((u) => c.moves({ verbose: true }).some((m) => m.from + m.to === u));
    const mv = qHang ? qHang.from + qHang.to : dev ?? c.moves({ verbose: true })[0].lan;
    L.move(mv);
    played++;
    if (qHang) verdicts.push(mv);
    await wait(() => !!stages.length || L.isHumanTurn() || !!L.getState().result, 8000);
  }
  const st = L.getState();
  console.log('stream game:', st.moves.join(' '), 'stage', st.stage, 'at', st.stageAt, 'verdicts', JSON.stringify(st.verdicts));
  check(stages.length === 1 && st.stage === 2, 'a real «Зевок» switched to phase 2 (once)');
  check(st.verdicts[st.stageAt] === 'blunder', 'the escalating ply is classified «Зевок»');
  await wait(() => log.length && log.at(-1).stage === 2, 8000);
  const first2 = log.find((l) => l.stage === 2);
  check(!!first2 && first2.minDelayMs === 2500, 'the first phase-2 boss move waits for the 2.5 s transition');
  check(log.filter((l) => l.stage === 1).length >= 1 && log.filter((l) => l.stage === 1).every((l, i, a) => a.indexOf(l) === i), 'phase-1 moves before it');
  const tMove = Date.now();
  await wait(() => L.getState().moves.length > st.moves.length || !!L.getState().result, 8000);
  const dt = Date.now() - stages[0].t;
  check(L.getState().moves.length > st.moves.length && dt >= 2400, `boss move shown ≥ 2.5 s after the switch (${dt} ms)`);
  void tMove;
  L.dispose();
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall stream engine checks passed');
process.exit(failures ? 1 : 0);
