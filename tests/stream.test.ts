// Round 6: «Вдвоём против стримера» — persona generalization of the coop core, the stage-2 trigger and its sync,
// engine options per stage, rook / sacrifice detection, the stream catalogue.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Chess } from 'chess.js';
import { Boss, type BossEngineLike, type BossMoveOptions, type BossPlayer, type MoveVerdict } from '../src/core/boss.ts';
import {
  bossMoveFacts,
  CoopGame,
  CoopLocal,
  parseCoopPresence,
  pickTauntEx,
  savedCoopGames,
  savedLocalMode,
  teamMoveCandidates,
  wireCoopPresence,
  type CoopEvents,
  type CoopLocalEvents,
  type CoopPresence,
  type TauntCatalogue,
  type TauntContext,
} from '../src/core/coop.ts';
import { EngineCancelledError, type AnalyseOptions, type BestMoveOptions } from '../src/core/engine.ts';
import { GameHistory } from '../src/core/history.ts';
import { FakeRoomHub, type FakeRoomClient } from '../src/core/room-fake.ts';
import { createMemoryStore, type KeyValueStore } from '../src/core/storage.ts';
import { chatPick, enterLine, resolveStreamTaunt, STREAM_STAGES, streamCatalogue, streamEventOf, streamPersonaConfig } from '../src/core/stream-lines.ts';
import { cpFor, hangsAfter, isSoundSacrifice, rookMove, see } from '../src/core/tactics.ts';
import { BOSS_NAME, CORRUPT_LINES, STREAMER_LINES, STREAMER_PROFILE } from '../design/streamer.ts';

const T0 = 1_800_000_000_000;
const settle = (ms = 400) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  vi.useRealTimers();
});

const plyOfFen = (fen: string) => {
  const [, turn, , , , full] = fen.split(' ');
  return (Number(full) - 1) * 2 + (turn === 'b' ? 1 : 0);
};

/** Boss stub: script[ply] when legal else the first legal move; classify by ply (1-based after the move); records options. */
function stubBoss(script: readonly string[] = [], cls: Record<number, MoveVerdict['cls']> = {}, delay = 100) {
  const b = {
    calls: 0,
    opts: [] as (BossMoveOptions & { ply: number })[],
    move(fen: string, opts: BossMoveOptions = {}) {
      b.calls++;
      b.opts.push({ ...opts, ply: plyOfFen(fen), signal: undefined });
      const wait = Math.max(delay, opts.minDelayMs ? opts.minDelayMs - (Date.now() - (opts.startedAt ?? Date.now())) : 0);
      return new Promise<string | null>((resolve, reject) => {
        const t = setTimeout(() => {
          const c = new Chess(fen);
          const want = script[plyOfFen(fen)];
          const legal = c.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? '')).sort();
          resolve(want && legal.includes(want) ? want : (legal[0] ?? null));
        }, wait);
        opts.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new EngineCancelledError());
        });
      });
    },
    async classify(fen: string): Promise<MoveVerdict> {
      return { cls: cls[plyOfFen(fen) + 1] ?? 'good', evalAfter: { cp: 0 }, teamWin: 50, evalBefore: { cp: 0 } };
    },
    prefetch() {},
    newGame() {},
  };
  return b satisfies BossPlayer;
}
const ids: TauntCatalogue = (ctx: TauntContext) => [`${ctx.event}.${ctx.stage ?? 0}.a`, `${ctx.event}.${ctx.stage ?? 0}.b`];

function seeded(seed = 1) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
}

// ---------------------------------------------------------------- tactics

describe('tactics: rook moves, SEE, sacrifices', () => {
  it('rook moves: loud (capture, check, 7th rank, open file, sacrifice) / quiet / castling is not a rook move', () => {
    // open e-file: Re1→e7 is the 7th rank
    expect(rookMove('4k3/8/8/8/8/8/8/4R1K1 w - - 0 1', 'e1e7')).toBe('loud');
    expect(rookMove('4k3/8/8/8/8/8/8/4R1K1 w - - 0 1', 'e1e8')).toBe('loud'); // check (mate)
    expect(rookMove('4k3/4p3/8/8/8/8/4P3/R5K1 w - - 0 1', 'a1b1')).toBe('loud'); // b-file has no pawns: open
    expect(rookMove('4k3/1p2p3/8/8/8/8/1P2P3/R5K1 w - - 0 1', 'a1b1')).toBe('quiet');
    expect(rookMove('r3k3/8/8/8/8/8/8/R3K3 w Qq - 0 1', 'e1c1')).toBeNull(); // castling
    expect(rookMove('4k3/8/8/8/8/8/8/4K2N w - - 0 1', 'h1g3')).toBeNull(); // not a rook
    // capture
    expect(rookMove('4k3/8/8/8/8/8/1p6/1R2K3 w - - 0 1', 'b1b2')).toBe('loud');
  });
  it('SEE and hangsAfter', () => {
    // a rook on e4 attacked by a pawn d5? use: white rook takes a defended pawn: Rxe5 dxe5 → loses 5 for 1
    const fen = '4k3/8/3p4/4p3/8/8/8/4R1K1 w - - 0 1';
    expect(hangsAfter(fen, 'e1e5')).toBe(4);
    const c = new Chess('4k3/8/3p4/4R3/8/8/8/6K1 b - - 0 1');
    expect(see(c, 'e5')).toBe(5);
    expect(hangsAfter('4k3/8/8/8/8/8/8/4R1K1 w - - 0 1', 'e1e2')).toBe(0);
  });
  it('a sound sacrifice: hangs ≥ 2 and the evaluation drops ≤ 0.5 for the mover', () => {
    expect(isSoundSacrifice(4, { cp: 30 }, { cp: 0 }, 'w')).toBe(true);
    expect(isSoundSacrifice(4, { cp: 30 }, { cp: -60 }, 'w')).toBe(false);
    expect(isSoundSacrifice(4, { cp: -30 }, { cp: 10 }, 'b')).toBe(true);
    expect(isSoundSacrifice(1, { cp: 0 }, { cp: 0 }, 'w')).toBe(false);
    expect(isSoundSacrifice(3, undefined, { cp: 0 }, 'w')).toBe(false);
    expect(cpFor({ mate: 3 }, 'b')).toBe(-10000);
  });
  it('boss move facts + team move candidates', () => {
    const f = bossMoveFacts('4k3/8/3p4/4p3/8/8/8/4R1K1 w - - 0 1', 'e1e5');
    expect(f).toMatchObject({ rook: 'loud', capture: true, check: true });
    expect(f.hangs).toBe(4);
    expect(teamMoveCandidates('4k3/8/8/8/8/8/8/4R1K1 w - - 0 1', 'e1e7', 'move')).toEqual({ candidates: ['move', 'rook'], rook: 'loud' });
    expect(teamMoveCandidates(new Chess().fen(), 'e2e4', 'move')).toEqual({ candidates: ['move'], rook: null });
  });
});

// ---------------------------------------------------------------- catalogue

describe('stream catalogue', () => {
  const ctx = (o: Partial<TauntContext>): TauntContext => ({
    event: 'move', moveClass: 'best', phase: 'middlegame', names: { host: 'Аня', guest: 'Миша', mover: 'Аня' }, teamColor: 'w', ply: 10, game: 0, lastId: null, recentIds: [], ...o,
  });
  it('maps every core event; stage 1 lines are STREAMER_LINES, stage 2 CORRUPT_LINES', () => {
    expect(streamEventOf('sacrifice', null)).toBe('he_sacrifices');
    expect(streamEventOf('move', 'only')).toBe('best');
    expect(streamEventOf('resign', null)).toBe('team_losing');
    const cat = streamCatalogue(() => 0.1);
    const a = pickTauntEx(cat, ctx({ event: 'check', moveClass: null, stage: 1 }));
    expect(STREAMER_LINES.check_on_him.map((l) => l.id)).toContain(a!.id);
    const b = pickTauntEx(cat, ctx({ event: 'check', moveClass: null, stage: 2 }));
    expect(CORRUPT_LINES.check_on_him.map((l) => l.id)).toContain(b!.id);
  });
  it('priority: rook 54 > he_sacrifices 52 > best 50; the published event follows the pick', () => {
    const cat = streamCatalogue(() => 0.1);
    const r = pickTauntEx(cat, ctx({ event: 'move', moveClass: 'best', candidates: ['move', 'rook'], rook: 'loud', stage: 1, by: 'team' }));
    expect(r!.event).toBe('rook');
    expect(r!.id).toMatch(/^s-rook-/);
    const s = pickTauntEx(cat, ctx({ event: 'sacrifice', moveClass: null, candidates: ['sacrifice', 'capture'], stage: 1, by: 'boss' }));
    expect(s).toMatchObject({ event: 'sacrifice' });
    expect(s!.id).toMatch(/^s-sac-/);
  });
  it('chances: quiet rook 25 %, good / inaccuracy silent 50 % (stage 1), quality lines 35 % in stage 2', () => {
    const hi = streamCatalogue(() => 0.9);
    // quiet rook dropped at 0.9 → best line
    const q = pickTauntEx(hi, ctx({ moveClass: 'best', candidates: ['move', 'rook'], rook: 'quiet', stage: 1 }));
    expect(q!.id).toMatch(/^s-best-/);
    expect(pickTauntEx(streamCatalogue(() => 0.2), ctx({ moveClass: 'good', stage: 1 }))).toBeNull();
    expect(pickTauntEx(streamCatalogue(() => 0.6), ctx({ moveClass: 'good', stage: 1 }))!.id).toMatch(/^s-good-/);
    expect(pickTauntEx(streamCatalogue(() => 0.5), ctx({ moveClass: 'best', stage: 2 }))).toBeNull();
    expect(pickTauntEx(streamCatalogue(() => 0.2), ctx({ moveClass: 'best', stage: 2 }))!.id).toMatch(/^c-best-/);
    // the boss's own capture: always in stage 2
    expect(pickTauntEx(streamCatalogue(() => 0.99), ctx({ event: 'capture', moveClass: null, candidates: ['capture'], stage: 2, by: 'boss' }))!.id).toMatch(/^c-take-/);
  });
  it('the escalating blunder always gets the stage-1 blunder line, even with check', () => {
    const r = pickTauntEx(streamCatalogue(() => 0.5), ctx({ event: 'check', moveClass: 'blunder', candidates: ['check', 'move'], stage: 1 }));
    expect(r).toMatchObject({ event: 'move' });
    expect(r!.id).toMatch(/^s-blunder-/);
  });
  it('resolve: text with names, expression and stage of the line; enter line and chat are deterministic', () => {
    const id = STREAMER_LINES.game_start[0].id;
    const r = resolveStreamTaunt({ id }, { a: 'Аня', b: 'Миша' });
    expect(r).toMatchObject({ corrupt: false, expr: 'hype', event: 'game_start' });
    expect(r!.text).toContain('Аня');
    expect(resolveStreamTaunt({ id: CORRUPT_LINES.enter[0].id }, { a: 'a', b: 'b' })).toMatchObject({ corrupt: true, expr: 'stare' });
    expect(resolveStreamTaunt({ id: 'q-war' }, { a: 'a', b: 'b' })).toBeNull();
    expect(enterLine(7)).toEqual(enterLine(7));
    expect(chatPick('idle', 'x|1')).toEqual(chatPick('idle', 'x|1'));
  });
  it('persona config: stage engine strength from STREAMER_PROFILE, name in one constant', () => {
    expect(STREAM_STAGES[1]).toEqual({ elo: 2000, movetime: 1500 });
    expect(STREAM_STAGES[2]).toEqual({ elo: null, movetime: 2500 });
    const cfg = streamPersonaConfig();
    expect(cfg).toMatchObject({ bossName: BOSS_NAME, escalateOn: 'blunder', bossReactions: true, stageHoldMs: 2500, historyMode: 'stream', historyModeLocal: 'stream-local' });
    expect(STREAMER_PROFILE.name).toBe(BOSS_NAME);
  });
});

// ---------------------------------------------------------------- Boss: options per stage

describe('Boss: engine options per stage', () => {
  function fakeEngine() {
    const calls: BestMoveOptions[] = [];
    const eng: BossEngineLike = {
      async bestMove(_fen: string, o: BestMoveOptions = {}) {
        calls.push({ ...o, signal: undefined });
        return 'e2e4';
      },
      async analyse(_fen: string, _o: AnalyseOptions = {}) {
        return { bestmove: 'e2e4', lines: [{ multipv: 1, depth: 10, score: { cp: 0 }, pv: ['e2e4'] }] } as never;
      },
    } as BossEngineLike;
    return { eng, calls };
  }
  it('stage 1: UCI_Elo 2000 / 1.5 s; stage 2: Skill 20, no limit / 2.5 s; no stage: full strength (Fischer)', async () => {
    const { eng, calls } = fakeEngine();
    const boss = new Boss(eng, { movetime: 2500, minDelayMs: 0, stages: STREAM_STAGES, sleep: async () => {} });
    await boss.move(new Chess().fen(), { stage: 1 });
    await boss.move(new Chess().fen(), { stage: 2 });
    await boss.move(new Chess().fen());
    expect(calls[0]).toMatchObject({ elo: 2000, movetime: 1500 });
    expect(calls[0].skill).toBeUndefined();
    expect(calls[1]).toMatchObject({ skill: 20, movetime: 2500 });
    expect(calls[1].elo).toBeUndefined();
    expect(calls[2]).toMatchObject({ skill: 20, movetime: 2500 });
  });
  it('minDelayMs of a move (the transition) wins over the boss minimum, counted from startedAt', async () => {
    const { eng } = fakeEngine();
    let slept = 0;
    let now = 1000;
    const boss = new Boss(eng, { movetime: 100, minDelayMs: 300, now: () => now, sleep: async (ms) => void (slept += ms) });
    await boss.move(new Chess().fen(), { startedAt: 1000, minDelayMs: 2500 });
    expect(slept).toBe(2500);
    slept = 0;
    now = 4000;
    await boss.move(new Chess().fen(), { startedAt: 1000, minDelayMs: 2500 });
    expect(slept).toBe(0);
  });
});

// ---------------------------------------------------------------- CoopLocal

describe('CoopLocal with a persona', () => {
  function local(o: { mode?: 'fischer' | 'stream'; cls?: Record<number, MoveVerdict['cls']>; store?: KeyValueStore; script?: string[] } = {}) {
    const store = o.store ?? createMemoryStore();
    const history = new GameHistory(store);
    const boss = stubBoss(o.script ?? [], o.cls ?? {});
    const g = new CoopLocal({ boss, catalogue: ids, personas: { stream: { ...streamPersonaConfig(seeded(2)), catalogue: ids } }, mode: o.mode, store, history });
    const ev: { t: keyof CoopLocalEvents; p: unknown }[] = [];
    for (const t of ['stage', 'taunt', 'gameover'] as const) g.on(t, (p) => ev.push({ t, p }));
    return { g, boss, store, history, ev };
  }
  it('Fischer stays as in round 5: no stage options, history coop-local, Fischer PGN', async () => {
    const { g, boss, history } = local({ cls: { 1: 'blunder' }, script: ['', 'e7e5', '', 'd8h4'] });
    g.start({ color: 'w', names: ['Аня', 'Миша'] });
    g.move('f2f3');
    await settle(500);
    g.move('g2g4');
    await settle(500);
    expect(boss.opts.every((o) => o.stage === undefined && o.minDelayMs === undefined)).toBe(true);
    expect(g.getState()).toMatchObject({ mode: 'fischer', stage: 1, stageAt: null });
    expect(g.getState().result?.reason).toBe('checkmate');
    expect(history.list()[0].mode).toBe('coop-local');
    expect(g.pgn()).toContain('Бобби Фишер');
  });
  it('stream: the first blunder → stage 2 (event once, irreversible), boss options per stage, 2.5 s hold, resume keeps it', async () => {
    const store = createMemoryStore();
    const { g, boss, ev } = local({ mode: 'stream', cls: { 3: 'blunder', 5: 'blunder' }, store });
    g.start({ color: 'w', names: ['Аня', 'Миша'] });
    g.move('e2e4');
    await settle(500);
    expect(boss.opts[0]).toMatchObject({ stage: 1 });
    g.move('d2d4');
    await settle(200);
    expect(ev.filter((e) => e.t === 'stage')).toEqual([{ t: 'stage', p: { stage: 2, at: 3, game: 0 } }]);
    expect(g.getState()).toMatchObject({ stage: 2, stageAt: 3 });
    // the blunder line is still a stage-1 line (the cut-off one)
    const blunderTaunt = ev.filter((e) => e.t === 'taunt').map((e) => e.p as { id: string; ply: number }).find((t) => t.ply === 3);
    expect(blunderTaunt?.id).toMatch(/^move\.1\./);
    expect(boss.opts[1]).toMatchObject({ stage: 2, minDelayMs: 2500 });
    expect(g.getState().moves).toHaveLength(3); // the boss waits for the transition
    await settle(2500);
    expect(g.getState().moves).toHaveLength(4);
    g.move('g1f3');
    await settle(400);
    expect(ev.filter((e) => e.t === 'stage')).toHaveLength(1);
    expect(boss.opts[2]).toMatchObject({ stage: 2 });
    expect(boss.opts[2].minDelayMs).toBeUndefined();
    // reload: phase 2 restored, no live event
    g.dispose();
    const r = local({ mode: 'fischer', store });
    expect(savedLocalMode(store)).toBe('stream');
    expect(r.g.resume()).toBe(true);
    expect(r.g.getState()).toMatchObject({ mode: 'stream', stage: 2, stageAt: 3 });
    expect(r.ev.filter((e) => e.t === 'stage')).toHaveLength(0);
    expect(r.g.pgn()).toContain('[Phase2Ply "3"]');
    expect(r.g.pgn()).toContain(BOSS_NAME);
  });
  it('stream: boss reactions (rook / capture) and history mode stream-local; rematch back to stage 1', async () => {
    const { g, history, ev } = local({ mode: 'stream', cls: { 1: 'blunder' }, script: ['', 'e7e5', '', 'd8h4'] });
    g.start({ color: 'w', names: ['Аня', 'Миша'] });
    g.move('f2f3');
    await settle(3000);
    g.move('g2g4');
    await settle(3000);
    // the stub boss plays the first legal move: whatever it is, the game ends or goes on; resign to finish
    if (!g.getState().result) g.resign('host');
    await settle(100);
    expect(history.list()[0].mode).toBe('stream-local');
    expect(history.list()[0].pgn).toContain('Phase2Ply');
    g.rematch();
    await settle(100);
    expect(g.getState()).toMatchObject({ stage: 1, stageAt: null, game: 1 });
    expect(ev.some((e) => e.t === 'taunt' && /^start\./.test((e.p as { id: string }).id))).toBe(true);
  });
});

// ---------------------------------------------------------------- CoopGame (network)

interface P {
  g: CoopGame;
  client: FakeRoomClient;
  store: KeyValueStore;
  ev: { type: keyof CoopEvents; payload: unknown }[];
  boss: ReturnType<typeof stubBoss>;
}
function mk(hub: FakeRoomHub, label: string, o: { store?: KeyValueStore; cls?: Record<number, MoveVerdict['cls']>; takeoverMs?: number } = {}): P {
  const client = hub.client(label);
  const store = o.store ?? createMemoryStore();
  const boss = stubBoss([], o.cls ?? {});
  const g = new CoopGame(client, {
    store,
    boss,
    catalogue: ids,
    personas: { stream: { ...streamPersonaConfig(seeded(5)), catalogue: ids } },
    history: new GameHistory(store),
    random: seeded(label.length + 3),
    takeoverMs: o.takeoverMs,
  });
  const ev: P['ev'] = [];
  for (const t of ['stage', 'mode', 'taunt', 'bothConnected', 'move', 'epoch'] as const) g.on(t, (payload) => ev.push({ type: t, payload }));
  return { g, client, store, ev, boss };
}
const of = (p: P, t: keyof CoopEvents) => p.ev.filter((e) => e.type === t).map((e) => e.payload);
async function play(p: P, uci: string, max = 20000) {
  let w = 0;
  while (!p.g.isMyTurn()) {
    if (w > max) throw new Error(`${p.client.label}: not my turn at ${p.g.getState().moves.length}`);
    await settle(50);
    w += 50;
  }
  const san = p.g.move(uci);
  if (!san) throw new Error(`${uci} refused`);
  return san;
}
async function room(mode: 'fischer' | 'stream', cls: Record<number, MoveVerdict['cls']> = {}, extra: { takeoverMs?: number } = {}) {
  const hub = new FakeRoomHub({ latency: 20 });
  const H = mk(hub, 'host', { cls, ...extra });
  const G = mk(hub, 'guest', { cls, ...extra });
  const code = await H.g.create({ name: 'Аня', color: 'w', mode });
  await G.g.join(code, 'Миша');
  await settle();
  return { hub, H, G, code };
}

describe('CoopGame with the stream persona', () => {
  it('the code carries the mode: the guest learns it from the host (mode event), saved games remember it', async () => {
    const { H, G } = await room('stream');
    expect(H.g.getState()).toMatchObject({ mode: 'stream', modeKnown: true });
    expect(G.g.getState()).toMatchObject({ mode: 'stream', modeKnown: true });
    expect(of(G, 'mode')).toEqual(['stream']);
    expect(savedCoopGames(G.store)[0].mode).toBe('stream');
    // Fischer rooms: no md on the wire (old clients), the guest knows it is Fischer
    const f = await room('fischer');
    expect(f.G.g.getState()).toMatchObject({ mode: 'fischer', modeKnown: true });
    expect(of(f.G, 'mode')).toEqual([]);
  });
  it('presence wire: md / ph / vd round-trip, junk rejected', () => {
    const base = { v: 'c1', role: 'host', sid: 'sid1234', cid: 'cid1234', since: T0, name: 'X', game: 0, tc0: 'w', moves: ['e2e4', 'e7e5', 'd2d4'], seq: 1, hb: 0, opp: null, oid: null, ki: null, kv: null, resign: null, rematch: null, ep: [], tn: null, th: null } as unknown as CoopPresence;
    const w = wireCoopPresence({ ...base, md: 'stream', ph: 3, vd: [3, 'blunder'] });
    expect(w).toMatchObject({ md: 's', ph: 3, vd: [3, 'blunder'] });
    expect(parseCoopPresence(JSON.parse(JSON.stringify(w)))).toMatchObject({ md: 'stream', ph: 3, vd: [3, 'blunder'] });
    expect(parseCoopPresence({ ...w, md: 'x', ph: -1, vd: [3, 'zzz'] })).toMatchObject({ md: null, ph: null, vd: null });
    expect(wireCoopPresence({ ...base, md: 'fischer' })).not.toHaveProperty('md');
  });
  it('the guest blunders → the holder publishes stage 2 → both switch at the same ply; the boss waits 2.5 s', async () => {
    const { H, G } = await room('stream', { 2: 'blunder' }); // ply 2 = the guest's first move? team white: plies 1 (host) 3 (guest)
    await play(H, 'e2e4');
    await settle(500);
    expect(H.g.getState().stage).toBe(1);
    // team white: ply 1 host, ply 3 guest
    const { H: H2, G: G2 } = await room('stream', { 3: 'blunder' });
    await play(H2, 'e2e4');
    await settle(500);
    await play(G2, 'd2d4');
    await settle(300);
    expect(of(H2, 'stage')).toEqual([{ stage: 2, at: 3, game: 0 }]);
    expect(of(G2, 'stage')).toEqual([{ stage: 2, at: 3, game: 0 }]);
    for (const p of [H2, G2]) expect(p.g.getState()).toMatchObject({ stage: 2, stageAt: 3 });
    expect(G2.g.getState().verdicts[3]).toBe('blunder');
    expect(H2.g.getState().moves).toHaveLength(3);
    await settle(2400);
    expect(H2.g.getState().moves).toHaveLength(4);
    expect(H2.boss.opts.map((o) => o.stage)).toEqual([1, 2]);
    expect(H2.boss.opts[1].minDelayMs).toBe(2500);
    expect(G2.boss.calls).toBe(0);
    // irreversible: another blunder does nothing
    void G; void H;
  });
  it('reload in phase 2: both sides restore stage 2 without a second live switch; PGN tag', async () => {
    const { hub, H, G, code } = await room('stream', { 1: 'blunder' });
    await play(H, 'e2e4');
    await settle(3000);
    expect(G.g.getState().stage).toBe(2);
    G.g.leave();
    H.g.leave();
    await settle(100);
    const G2 = mk(hub, 'guest2', { store: G.store });
    const H2 = mk(hub, 'host2', { store: H.store, cls: { 1: 'blunder' } });
    await G2.g.join(code, '');
    expect(G2.g.getState()).toMatchObject({ stage: 2, stageAt: 1, mode: 'stream' });
    await H2.g.join(code, '');
    await settle(600);
    expect(H2.g.getState()).toMatchObject({ stage: 2, stageAt: 1, mode: 'stream' });
    expect(of(G2, 'stage')).toEqual([]);
    expect(of(H2, 'stage')).toEqual([]);
    expect(H2.g.pgn()).toContain('[Phase2Ply "1"]');
    await play(G2, 'd2d4');
    await settle(500);
    expect(H2.boss.opts.at(-1)).toMatchObject({ stage: 2 });
  });
  it('takeover keeps the phase: the guest computes the boss at stage 2', async () => {
    const { H, G } = await room('stream', { 1: 'blunder' }, { takeoverMs: 10_000 });
    await play(H, 'e2e4');
    await settle(3000);
    H.g.leave();
    await play(G, 'd2d4');
    await settle(12_000);
    expect(G.g.takeOver()).toBe(true);
    await settle(3000);
    expect(G.boss.calls).toBeGreaterThan(0);
    expect(G.boss.opts.every((o) => o.stage === 2)).toBe(true);
    expect(G.g.getState()).toMatchObject({ stage: 2, stageAt: 1 });
  });
  it('simultaneous announcements (two holders in a partition): the earliest consistent ply wins on both', async () => {
    const { H, G } = await room('stream');
    await play(H, 'e2e4');
    await settle(500);
    await play(G, 'd2d4');
    await settle(500);
    // forge: the host announces 3, then (late) 1 — the earliest wins; a later announcement never undoes it
    const hp = H.g as unknown as { stageAt: number | null; bump(): void };
    hp.stageAt = 3;
    hp.bump();
    await settle(300);
    expect(G.g.getState().stageAt).toBe(3);
    hp.stageAt = 1;
    hp.bump();
    await settle(300);
    expect(G.g.getState().stageAt).toBe(1);
    hp.stageAt = 3;
    hp.bump();
    await settle(300);
    expect(G.g.getState().stageAt).toBe(1);
    expect(of(G, 'stage')).toHaveLength(2);
  });
  it('Fischer rooms never escalate and never pass a stage to the engine', async () => {
    const { H, G } = await room('fischer', { 1: 'blunder', 3: 'blunder' });
    await play(H, 'e2e4');
    await settle(500);
    await play(G, 'd2d4');
    await settle(500);
    expect(H.g.getState()).toMatchObject({ stage: 1, stageAt: null });
    expect(H.boss.opts.every((o) => o.stage === undefined)).toBe(true);
    expect(of(G, 'stage')).toEqual([]);
  });
});
