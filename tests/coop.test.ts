import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Chess } from 'chess.js';
import { Boss, BOSS_KEYS, type BossEngineLike, type BossPlayer, type MoveVerdict } from '../src/core/boss.ts';
import {
  authorOf,
  COOP_MAX_PRESENCE_BYTES,
  CoopGame,
  CoopLocal,
  coopRoomName,
  epochAt,
  parseCoopPresence,
  pickTaunt,
  teamSeat,
  validEpochs,
  wireCoopPresence,
  type CoopEvents,
  type CoopPresence,
  type Epoch,
  type TauntCatalogue,
  type TauntContext,
} from '../src/core/coop.ts';
import { EngineCancelledError, type AnalyseOptions, type BestMoveOptions } from '../src/core/engine.ts';
import { GameHistory } from '../src/core/history.ts';
import { FakeRoomHub, type FakeRoomClient } from '../src/core/room-fake.ts';
import { createMemoryStore, type KeyValueStore } from '../src/core/storage.ts';
import { longGame } from './helpers/longgame.ts';

const T0 = 1_800_000_000_000;
const settle = (ms = 400) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------- helpers

const plyOfFen = (fen: string) => {
  const [, turn, , , , full] = fen.split(' ');
  return (Number(full) - 1) * 2 + (turn === 'b' ? 1 : 0);
};

/** Boss stub: plays script[ply] when legal, else the first legal move (sorted); `delay` ms per move. */
function stubBoss(script: readonly string[] = [], delay = 100, cls: (uci: string) => MoveVerdict['cls'] = () => 'good'): BossPlayer & { calls: number; classified: string[] } {
  const b = {
    calls: 0,
    classified: [] as string[],
    move(fen: string, opts: { signal?: AbortSignal } = {}) {
      b.calls++;
      return new Promise<string | null>((resolve, reject) => {
        const t = setTimeout(() => {
          const c = new Chess(fen);
          const want = script[plyOfFen(fen)];
          const legal = c.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? '')).sort();
          resolve(want && legal.includes(want) ? want : (legal[0] ?? null));
        }, delay);
        opts.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new EngineCancelledError());
        });
      });
    },
    async classify(_fen: string, uci: string): Promise<MoveVerdict> {
      b.classified.push(uci);
      return { cls: cls(uci), evalAfter: { cp: 0 }, teamWin: 50 };
    },
    prefetch() {},
    newGame() {},
  };
  return b;
}

const catalogue: TauntCatalogue = (ctx: TauntContext) => [`${ctx.event}.a`, `${ctx.event}.b`, `${ctx.event}.c`];

function seeded(seed = 1) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
}

interface P {
  g: CoopGame;
  client: FakeRoomClient;
  store: KeyValueStore;
  history: GameHistory;
  ev: { type: keyof CoopEvents; payload: unknown }[];
  boss: ReturnType<typeof stubBoss>;
}
const EVENTS: (keyof CoopEvents)[] = ['move', 'turn', 'bossThinking', 'taunt', 'bothConnected', 'gameover', 'rematch', 'newGame', 'status', 'partnerLeft', 'partnerReturned', 'rollback', 'epoch', 'role', 'superseded', 'resultChanged'];

function mk(hub: FakeRoomHub, label: string, o: { store?: KeyValueStore; script?: string[]; delay?: number; noBoss?: boolean; takeoverMs?: number; autoTakeover?: boolean } = {}): P {
  const client = hub.client(label);
  const store = o.store ?? createMemoryStore();
  const history = new GameHistory(store);
  const boss = stubBoss(o.script, o.delay);
  const g = new CoopGame(client, {
    store,
    boss: o.noBoss ? null : boss,
    catalogue,
    history,
    random: seeded(label.length + 3),
    takeoverMs: o.takeoverMs,
    autoTakeover: o.autoTakeover,
  });
  const ev: P['ev'] = [];
  for (const t of EVENTS) g.on(t, (payload) => ev.push({ type: t, payload }));
  return { g, client, store, history, ev, boss };
}
const of = (p: P, t: keyof CoopEvents) => p.ev.filter((e) => e.type === t).map((e) => e.payload);

async function team(color: 'w' | 'b' = 'w', script: string[] = [], extra: Parameters<typeof mk>[2] = {}) {
  const hub = new FakeRoomHub({ latency: 20 });
  const H = mk(hub, 'host', { script, ...extra });
  const G = mk(hub, 'guest', { script, ...extra });
  const code = await H.g.create({ name: 'Аня', color });
  await G.g.join(code, 'Борис');
  await settle();
  return { hub, H, G, code };
}

/** wait until `p` may move, then move */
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

async function rawRoom(hub: FakeRoomHub, code: string, label = 'evil') {
  const c = hub.client(label);
  const room = await c.join(coopRoomName(code));
  return { c, room };
}
function presence(p: Partial<CoopPresence> & { cid: string }): Record<string, unknown> {
  return wireCoopPresence({
    v: 'c1', role: 'guest', sid: 'sid' + p.cid, since: T0, name: 'X', game: 0, tc0: null, moves: [], seq: 1, hb: 0,
    opp: null, oid: null, ki: null, kv: null, resign: null, rematch: null, ep: [], tn: null, th: null, ...p,
  } as CoopPresence);
}

// ---------------------------------------------------------------- rules

describe('coop rules', () => {
  it('slots alternate host, guest…; odd games start with the guest; boss plies by colour', () => {
    expect([0, 2, 4, 6].map((i) => teamSeat(i, 0))).toEqual(['host', 'guest', 'host', 'guest']);
    expect([1, 3, 5].map((i) => teamSeat(i, 0))).toEqual(['host', 'guest', 'host']);
    expect([0, 2, 4].map((i) => teamSeat(i, 1))).toEqual(['guest', 'host', 'guest']);
    expect([0, 1, 2, 3].map((i) => authorOf(i, 'w', 0, []))).toEqual(['host', 'host', 'guest', 'host']);
    expect([0, 1, 2, 3].map((i) => authorOf(i, 'b', 0, []))).toEqual(['host', 'host', 'host', 'guest']);
  });
  it('epochs: claims, resumes, authorship, validation', () => {
    const ep: Epoch[] = [{ at: 4, eng: 'guest', solo: 'guest' }, { at: 9, eng: 'host', solo: null }];
    expect(validEpochs(ep)).toBe(true);
    expect(epochAt(ep, 3).eng).toBe('host');
    expect(authorOf(4, 'w', 0, ep)).toBe('guest'); // host's slot → guest (solo)
    expect(authorOf(5, 'w', 0, ep)).toBe('guest'); // boss by the guest's engine
    expect(authorOf(9, 'w', 0, ep)).toBe('host');
    expect(authorOf(10, 'w', 0, ep)).toBe(teamSeat(10, 0));
    expect(validEpochs([{ at: 4, eng: 'host', solo: 'guest' }])).toBe(false);
    expect(validEpochs([{ at: 4, eng: 'host', solo: null }])).toBe(false);
    expect(validEpochs([{ at: 4, eng: 'guest', solo: 'guest' }, { at: 3, eng: 'host', solo: null }])).toBe(false);
    expect(validEpochs([{ at: 4, eng: 'guest', solo: 'guest' }, { at: 5, eng: 'host', solo: 'host' }])).toBe(false);
  });
  it('pickTaunt never repeats the last id and tolerates bad catalogues', () => {
    const ctx = { event: 'move', moveClass: 'good', phase: 'opening', names: { host: 'А', guest: 'Б', mover: 'А' }, teamColor: 'w', ply: 1, game: 0, lastId: 'x', recentIds: ['x'] } as TauntContext;
    expect(pickTaunt(() => ['x'], ctx)).toBeNull();
    expect(pickTaunt(() => ['x', 'y'], ctx)).toBe('y');
    expect(pickTaunt(() => 'y', ctx)).toBe('y');
    expect(pickTaunt(() => ['bad id!', 5 as never, 'ok'], ctx)).toBe('ok');
    expect(pickTaunt(() => { throw new Error('boom'); }, ctx)).toBeNull();
    expect(pickTaunt(undefined, ctx)).toBeNull();
  });
  it('parseCoopPresence rejects garbage and ordinary online presences', () => {
    expect(parseCoopPresence(null)).toBeNull();
    expect(parseCoopPresence({ v: 1, role: 'guest', cid: 'abcd', sid: 'abcd', since: 1, seq: 1, game: 0 })).toBeNull();
    expect(parseCoopPresence(presence({ cid: 'abcd' }))).not.toBeNull();
    expect(parseCoopPresence({ ...presence({ cid: 'abcd' }), mv: '!!' })).toBeNull();
    expect(parseCoopPresence({ ...presence({ cid: 'abcd' }), ep: [[1, 5, 0]] })).toBeNull();
    expect(parseCoopPresence({ ...presence({ cid: 'abcd' }), ep: [[1, 0, 2]] })!.ep).toEqual([]); // structurally invalid → ignored
    expect(parseCoopPresence({ ...presence({ cid: 'abcd' }), tn: { q: 1, p: 0, id: '<script>', e: 'move' } })!.tn).toBeNull();
    expect(parseCoopPresence({ ...presence({ cid: 'abcd' }), name: 'x'.repeat(5000) })).toBeNull();
  });
});

// ---------------------------------------------------------------- network game

describe('CoopGame', () => {
  it('full game to mate: team (black) mates the boss; both converge, one gameover each, taunts identical', async () => {
    const { H, G } = await team('b', ['f2f3', '', 'g2g4']);
    expect(of(H, 'bothConnected')).toHaveLength(1);
    expect(of(G, 'bothConnected')).toEqual([{ game: 0, host: 'Аня', guest: 'Борис', teamColor: 'b' }]);
    await play(H, 'e7e5');
    await play(G, 'd8h4');
    await settle(500);
    for (const p of [H, G]) {
      const st = p.g.getState();
      expect(st.moves).toEqual(['f2f3', 'e7e5', 'g2g4', 'd8h4']);
      expect(st.result).toEqual({ result: '0-1', reason: 'checkmate', winner: 'b' });
      expect(of(p, 'gameover')).toHaveLength(1);
      expect(st.status).toBe('over');
    }
    const by = of(G, 'move').map((m) => (m as { by: string }).by);
    expect(by).toEqual(['boss', 'host', 'boss', 'guest']);
    const hostTaunts = of(H, 'taunt').map((t) => (t as { id: string }).id);
    const guestTaunts = of(G, 'taunt').map((t) => (t as { id: string }).id);
    expect(hostTaunts.length).toBeGreaterThanOrEqual(3); // start, move reaction, win
    expect(guestTaunts).toEqual(hostTaunts);
    expect(hostTaunts.at(-1)).toMatch(/^win\./);
    expect(H.g.getState().taunt).toEqual(G.g.getState().taunt);
    // classification shared with the taunt
    expect(G.g.getState().verdicts[2]).toBe('good');
    expect(H.boss.calls).toBe(2);
    expect(G.boss.calls).toBe(0);
  });

  it('boss mates the team (white); loss taunt; history saved once on both, also after reloads', async () => {
    const { hub, H, G, code } = await team('w', ['', 'e7e5', '', 'd8h4']);
    await play(H, 'f2f3');
    await play(G, 'g2g4');
    await settle(500);
    for (const p of [H, G]) {
      expect(p.g.getState().result).toEqual({ result: '0-1', reason: 'checkmate', winner: 'b' });
      const list = p.history.list();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ result: '0-1', playerColor: 'w', mode: 'coop', plies: 4 });
      expect(list[0].pgn).toContain('[White "Аня и Борис"]');
      expect(list[0].pgn).toContain('[Black "Stockfish 18 («Бобби Фишер», полная сила)"]');
    }
    expect(H.g.getState().taunt?.id).toMatch(/^loss\./);
    // both reload: nothing is saved again, no gameover / bothConnected replay
    H.g.leave();
    G.g.leave();
    const H2 = mk(hub, 'host2', { store: H.store });
    const G2 = mk(hub, 'guest2', { store: G.store });
    await H2.g.join(code, '');
    await G2.g.join(code, '');
    await settle(1000);
    for (const p of [H2, G2]) {
      expect(p.g.getState().result?.result).toBe('0-1');
      expect(p.history.list()).toHaveLength(1);
      expect(of(p, 'gameover')).toHaveLength(0);
      expect(of(p, 'bothConnected')).toHaveLength(0);
      expect(of(p, 'taunt')).toHaveLength(0);
    }
  });

  it('turn slots: wrong-turn moves are refused by the API', async () => {
    const { H, G } = await team('w', ['', 'e7e5', '', 'b8c6']);
    expect(G.g.isMyTurn()).toBe(false);
    expect(G.g.move('e2e4')).toBeNull(); // host's slot
    expect(H.g.getState().turn).toMatchObject({ ply: 0, kind: 'team', seat: 'host', name: 'Аня', mine: true });
    expect(G.g.getState().turn).toMatchObject({ seat: 'host', name: 'Аня', mine: false });
    expect(H.g.move('e2e4')).toBe('e4');
    expect(H.g.move('d2d4')).toBeNull(); // boss's ply
    expect(G.g.move('e7e5')).toBeNull();
    await settle(50);
    expect(G.g.getState().bossThinking).toBe(true);
    expect(G.g.getState().turn).toMatchObject({ kind: 'boss', name: 'Фишер' });
    await settle(500);
    expect(H.g.move('d2d4')).toBeNull(); // guest's slot now
    expect(G.g.move('d2d4')).toBe('d4');
    await settle(500);
    expect(G.g.move('g1f3')).toBeNull(); // host's slot again
    expect(H.g.move('g1f3')).toBe('Nf3');
    await settle(500);
    expect(H.g.getState().moves.slice(0, 5)).toEqual(['e2e4', 'e7e5', 'd2d4', 'b8c6', 'g1f3']);
    expect(H.g.getState().moves).toHaveLength(6);
    expect(G.g.getState().moves).toEqual(H.g.getState().moves);
    expect(of(G, 'bossThinking')).toEqual([true, false, true, false, true, false]);
  });

  it('forged lists: a bound guest cannot make boss moves or play the host slot; a third document cannot play the boss', async () => {
    const hub = new FakeRoomHub({ latency: 10 });
    const H = mk(hub, 'host', { script: ['', 'e7e5'] });
    const code = await H.g.create({ name: 'Аня', color: 'w' });
    // the evil document joins first → bound as the guest (trust on first use)
    const { room } = await rawRoom(hub, code);
    room.presence(presence({ cid: 'evil1', name: 'Злой' }));
    await settle();
    expect(H.g.getState().partnerName).toBe('Злой');
    await play(H, 'e2e4');
    await settle(500);
    expect(H.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    // guest slot ply 2 + forged boss ply 3
    room.presence(presence({ cid: 'evil1', name: 'Злой', seq: 2, moves: ['e2e4', 'e7e5', 'd2d4', 'a7a6'] }));
    await settle();
    expect(H.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    // host slot instead of the guest's own
    room.presence(presence({ cid: 'evil1', name: 'Злой', seq: 3, moves: ['e2e4', 'e7e5', 'd2d4', 'a7a6', 'g1f3'] }));
    await settle();
    expect(H.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    // a rewritten history
    room.presence(presence({ cid: 'evil1', name: 'Злой', seq: 4, moves: ['d2d4'] }));
    await settle();
    expect(H.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    // a forged taunt from the guest is ignored
    room.presence(presence({ cid: 'evil1', name: 'Злой', seq: 5, moves: ['e2e4', 'e7e5'], tn: { q: 99, ply: 2, id: 'fake', event: 'move', moveClass: null } }));
    await settle();
    expect(H.g.getState().taunt?.id).not.toBe('fake');
    // its own slot is fine
    room.presence(presence({ cid: 'evil1', name: 'Злой', seq: 6, moves: ['e2e4', 'e7e5', 'd2d4'] }));
    await settle(500);
    expect(H.g.getState().moves.slice(0, 3)).toEqual(['e2e4', 'e7e5', 'd2d4']);

    // guest side: a third document claiming to be the host cannot inject boss moves
    const hub2 = new FakeRoomHub({ latency: 10 });
    const H2 = mk(hub2, 'host', { script: ['', 'e7e5'] });
    const G2 = mk(hub2, 'guest');
    const code2 = await H2.g.create({ name: 'Аня', color: 'w' });
    await G2.g.join(code2, 'Борис');
    await settle();
    await play(H2, 'e2e4');
    const { room: fake } = await rawRoom(hub2, code2, 'fakehost');
    fake.presence(presence({ cid: 'fakehost1', role: 'host', tc0: 'w', since: T0 - 1000, moves: ['e2e4', 'a7a6'], opp: G2.g['cid' as never] }));
    await settle(30);
    expect(G2.g.getState().moves).toEqual(['e2e4']);
    await settle(500);
    expect(G2.g.getState().moves).toEqual(['e2e4', 'e7e5']);
  });

  it('spectators follow the game, cannot move, and their presences are ignored', async () => {
    const { hub, H, G, code } = await team('w', ['', 'e7e5']);
    const S = mk(hub, 'spec');
    await S.g.join(code, 'Зритель');
    await settle();
    expect(S.g.getState().role).toBe('spectator');
    expect(S.g.move('e2e4')).toBeNull();
    expect(H.g.getState().spectators).toBe(1);
    // a spectator presence with moves is ignored by the players
    const { room } = await rawRoom(hub, code, 'sp');
    room.presence(presence({ cid: 'spec1', role: 'spectator', moves: ['e2e4'] }));
    await settle();
    expect(H.g.getState().moves).toEqual([]);
    await play(H, 'e2e4');
    await settle(500);
    await play(G, 'd2d4');
    await settle(500);
    const s = S.g.getState();
    expect(s.moves).toEqual(['e2e4', 'e7e5', 'd2d4', H.g.getState().moves[3]]);
    expect(s.hostName).toBe('Аня');
    expect(s.guestName).toBe('Борис');
    expect(s.teamColor).toBe('w');
    expect(s.taunt).toEqual(H.g.getState().taunt);
    expect(of(S, 'move').map((m) => (m as { by: string }).by)).toEqual(['host', 'boss', 'guest', 'boss']);
  });

  it('a second guest becomes a spectator', async () => {
    const { hub, code } = await team('w');
    const X = mk(hub, 'x');
    await X.g.join(code, 'Третий');
    await settle();
    expect(X.g.getState().role).toBe('spectator');
    expect(of(X, 'role')).toEqual(['spectator']);
  });

  it('both reload mid-game: seats reclaimed by the hash chain, bothConnected not repeated, game goes on', async () => {
    const { hub, H, G, code } = await team('w', ['', 'e7e5', '', 'd8h4']);
    await play(H, 'f2f3');
    await settle(500);
    H.g.leave();
    G.g.leave();
    await settle(100);
    const H2 = mk(hub, 'host2', { store: H.store, script: ['', 'e7e5', '', 'd8h4'] });
    const G2 = mk(hub, 'guest2', { store: G.store });
    await G2.g.join(code, '');
    await H2.g.join(code, '');
    await settle(500);
    expect(H2.g.getState().role).toBe('host');
    expect(G2.g.getState().role).toBe('guest');
    expect(G2.g.getState().moves).toEqual(['f2f3', 'e7e5']);
    expect(of(H2, 'bothConnected')).toHaveLength(0);
    expect(of(G2, 'bothConnected')).toHaveLength(0);
    await play(G2, 'g2g4');
    await settle(500);
    expect(H2.g.getState().result?.reason).toBe('checkmate');
    expect(G2.g.getState().result?.reason).toBe('checkmate');
    expect(of(G2, 'gameover')).toHaveLength(1);
    // the reaction to ply 3 happened once (no duplicate taunt after reload)
    expect(H.boss.calls + H2.boss.calls).toBe(2);
  });

  it('host away → «Фишер ждёт хозяина партии» → host returns → the boss moves', async () => {
    const { hub, H, G, code } = await team('w', ['', 'e7e5', '', 'b8c6']);
    await play(H, 'e2e4');
    await settle(500);
    H.g.leave();
    await play(G, 'd2d4');
    await settle(6000);
    expect(G.g.getState().status).toBe('boss-waiting');
    expect(G.g.getState().moves).toHaveLength(3);
    expect(of(G, 'partnerLeft')).toHaveLength(1);
    const H2 = mk(hub, 'host2', { store: H.store, script: ['', 'e7e5', '', 'b8c6'] });
    await H2.g.join(code, '');
    await settle(800);
    expect(G.g.getState().moves).toEqual(['e2e4', 'e7e5', 'd2d4', 'b8c6']);
    expect(G.g.getState().status).toBe('playing');
    expect(of(G, 'partnerReturned')).toHaveLength(1);
    expect(G.g.isMyTurn()).toBe(false);
    expect(H2.g.isMyTurn()).toBe(true);
  });

  it('host disconnects (network) during its own boss computation: the move is delivered on reconnect', async () => {
    const { H, G } = await team('w', ['', 'e7e5']);
    await play(H, 'e2e4');
    await settle(50); // the guest has the move, the host's engine is still thinking
    H.client.disconnect();
    await settle(6000);
    expect(G.g.getState().status).toBe('boss-waiting');
    expect(H.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    H.client.reconnect();
    await settle(500);
    expect(G.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    expect(G.g.isMyTurn()).toBe(true);
  });

  it('seat migration: host gone for good → guest takes over (engine + all team moves) → host returns → duo again', async () => {
    const { hub, H, G, code } = await team('w', [], { takeoverMs: 60_000 });
    await play(H, 'e2e4');
    await settle(500);
    H.g.leave();
    await play(G, 'd2d4');
    await settle(30_000);
    expect(G.g.getState().status).toBe('boss-waiting');
    expect(G.g.canTakeOver()).toBe(false);
    await settle(31_000);
    expect(G.g.getState().canTakeOver).toBe(true);
    expect(G.g.takeOver()).toBe(true);
    expect(G.g.getState()).toMatchObject({ engineHolder: 'guest', solo: 'guest' });
    await settle(500);
    expect(G.g.getState().moves).toHaveLength(4); // the guest's engine played the boss
    expect(G.boss.calls).toBe(1);
    await play(G, 'g1f3'); // the host's slot, played by the guest alone
    await settle(500);
    expect(G.g.getState().moves).toHaveLength(6);
    // the host comes back: adopts the claim, the guest hands back, engine returns to the host
    const H2 = mk(hub, 'host2', { store: H.store });
    await H2.g.join(code, '');
    await settle(1000);
    expect(H2.g.getState().moves).toEqual(G.g.getState().moves);
    for (const p of [H2, G]) expect(p.g.getState()).toMatchObject({ engineHolder: 'host', solo: null });
    const n = G.g.getState().moves.length; // 6 → team ply 6 = teamSeat(6,0) = guest
    expect(teamSeat(n, 0)).toBe('guest');
    await play(G, 'b1c3');
    await settle(500);
    expect(H2.boss.calls).toBe(1);
    expect(H2.g.getState().moves).toHaveLength(8);
    expect(G.g.getState().moves).toEqual(H2.g.getState().moves);
    expect(H2.g.isMyTurn()).toBe(true);
    expect(of(G, 'epoch')).toHaveLength(2);
  });

  it('auto takeover by the host when the guest never returns', async () => {
    const { H, G } = await team('w', [], { takeoverMs: 10_000, autoTakeover: true });
    await play(H, 'e2e4');
    await settle(500);
    G.g.leave();
    await settle(11_000);
    expect(H.g.getState().solo).toBe('host');
    await play(H, 'd2d4'); // the guest's slot
    await settle(500);
    expect(H.g.getState().moves).toHaveLength(4);
  });

  it('partition: both claim the game alone → the host claim wins, the guest rolls back and converges', async () => {
    const { H, G } = await team('w', [], { takeoverMs: 10_000 });
    await play(H, 'e2e4');
    await settle(500); // boss: first legal move
    H.client.disconnect();
    G.client.disconnect();
    await settle(11_000);
    expect(H.g.takeOver()).toBe(true);
    expect(G.g.takeOver()).toBe(true);
    await play(H, 'd2d4'); // host plays the guest's slot
    await play(G, 'c2c4'); // the guest plays its slot
    await settle(500);
    expect(H.g.getState().moves).toHaveLength(4);
    expect(G.g.getState().moves).toHaveLength(4);
    expect(H.g.getState().moves[2]).toBe('d2d4');
    H.client.reconnect();
    G.client.reconnect();
    await settle(2000);
    expect(of(G, 'rollback')).toEqual([{ ply: 2 }]);
    expect(G.g.getState().moves.slice(0, 4)).toEqual(H.g.getState().moves.slice(0, 4));
    expect(G.g.getState().moves[2]).toBe('d2d4');
    // and the host handed back after the guest adopted its claim
    expect(H.g.getState().solo).toBeNull();
    expect(G.g.getState().solo).toBeNull();
    expect(G.g.getState().moves).toEqual(H.g.getState().moves);
  });

  it('guest without an engine cannot take over; resign ends the game for both; rematch swaps colour and opener', async () => {
    const hub = new FakeRoomHub({ latency: 10 });
    const H = mk(hub, 'host');
    const G = mk(hub, 'guest', { noBoss: true, takeoverMs: 1000 });
    const code = await H.g.create({ name: 'Аня', color: 'w' });
    await G.g.join(code, 'Борис');
    await settle();
    await play(H, 'e2e4');
    await settle(300);
    G.g.resign();
    await settle(300);
    for (const p of [H, G]) expect(p.g.getState().result).toEqual({ result: '0-1', reason: 'resign', winner: 'b' });
    expect(H.g.getState().taunt?.id).toMatch(/^resign\./);
    H.g.requestRematch();
    await settle(300);
    expect(of(G, 'rematch')).toHaveLength(1);
    G.g.requestRematch();
    await settle(500);
    for (const p of [H, G]) {
      const st = p.g.getState();
      expect(st.game).toBe(1);
      expect(st.teamColor).toBe('b');
      expect(st.result).toBeNull();
      expect(of(p, 'bothConnected')).toHaveLength(2);
    }
    await settle(500); // boss (white) opens
    expect(G.g.getState().moves).toHaveLength(1);
    expect(G.g.isMyTurn()).toBe(true); // odd game: the guest opens for the team
    expect(H.g.isMyTurn()).toBe(false);
    H.g.leave();
    await settle(5000);
    expect(G.g.canTakeOver()).toBe(false); // no engine on this device
  });

  it('holdBoss: the boss waits for the intro cutscene', async () => {
    const hub = new FakeRoomHub({ latency: 10 });
    const H = mk(hub, 'host');
    const G = mk(hub, 'guest');
    H.g.on('bothConnected', () => H.g.holdBoss(true));
    const code = await H.g.create({ name: 'Аня', color: 'b' });
    await G.g.join(code, 'Борис');
    await settle(3000);
    expect(H.g.getState().moves).toHaveLength(0);
    H.g.holdBoss(false);
    await settle(500);
    expect(G.g.getState().moves).toHaveLength(1);
  });

  it('presence stays < 4 KiB: real 300-ply game and a 1000-ply worst case', async () => {
    const line = longGame(300, 11);
    const { H, G } = await team('w', line, { delay: 5 });
    for (let i = 0; i < line.length; i++) {
      const author = authorOf(i, 'w', 0, []);
      if (author === 'host' && i % 2 === 0) await play(H, line[i]);
      else if (i % 2 === 0) await play(G, line[i]);
      else await settle(20);
    }
    await settle(300);
    expect(G.g.getState().moves).toEqual(line);
    expect(H.g.presenceSize()).toBeLessThan(COOP_MAX_PRESENCE_BYTES);
    expect(G.g.presenceSize()).toBeLessThan(COOP_MAX_PRESENCE_BYTES);
    const worst = wireCoopPresence({
      v: 'c1', role: 'host', cid: 'a'.repeat(24), sid: 'b'.repeat(24), since: T0, name: '👩🏽‍🚀'.repeat(24).slice(0, 48), game: 100000, tc0: 'w',
      moves: Array.from({ length: 1000 }, (_, i) => (i % 2 ? 'a2a1q' : 'h7h8q')), seq: 1e9, hb: 1e9, opp: 'c'.repeat(24), oid: 'u:' + 'x'.repeat(120), ki: 1023, kv: 'f'.repeat(32),
      resign: 1000, rematch: 100000,
      ep: Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? { at: 990 + i, eng: 'guest', solo: 'guest' } : { at: 990 + i, eng: 'host', solo: null })) as Epoch[],
      tn: { q: 1_000_000, ply: 1000, id: 'x'.repeat(32), event: 'winning', moveClass: 'inaccuracy' }, th: 1000,
    });
    const bytes = new TextEncoder().encode(JSON.stringify(worst)).length;
    expect(bytes).toBeLessThanOrEqual(COOP_MAX_PRESENCE_BYTES);
    expect(parseCoopPresence(worst)?.moves).toHaveLength(1000);
  }, 60_000);

  it('slow taunt after 30 s of thinking (once per ply)', async () => {
    const { H, G } = await team('w', ['', 'e7e5']);
    await play(H, 'e2e4');
    await settle(500);
    await settle(31_000);
    const slow = of(G, 'taunt').filter((t) => (t as { event: string }).event === 'slow');
    expect(slow).toHaveLength(1);
    await settle(31_000);
    expect(of(G, 'taunt').filter((t) => (t as { event: string }).event === 'slow')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- local

describe('CoopLocal', () => {
  it('alternates «Игрок 1» / «Игрок 2», boss moves itself, mate, history once, resume', async () => {
    const store = createMemoryStore();
    const history = new GameHistory(store);
    const boss = stubBoss(['f2f3', '', 'g2g4']);
    const L = new CoopLocal({ boss, catalogue, store, history, random: seeded(5) });
    const turns: string[] = [];
    const taunts: string[] = [];
    L.on('turn', (t) => turns.push(`${t.kind}:${t.name}`));
    L.on('taunt', (t) => taunts.push(t.id));
    let both = 0;
    L.on('bothConnected', () => both++);
    L.start({ color: 'b' });
    expect(both).toBe(1);
    expect(L.move('e7e5')).toBeNull(); // boss to move
    await settle(200);
    expect(L.getState().turn).toMatchObject({ kind: 'team', name: 'Игрок 1' });
    expect(L.move('e7e5')).toBe('e5');
    await settle(200);
    expect(L.getState().turn).toMatchObject({ kind: 'team', name: 'Игрок 2' });
    // resume from storage in the middle (reload)
    const L2 = new CoopLocal({ boss: stubBoss(['f2f3', '', 'g2g4']), catalogue, store, history });
    expect(L2.resume()).toBe(true);
    L.dispose();
    expect(L2.getState().moves).toEqual(['f2f3', 'e7e5', 'g2g4']);
    expect(L2.move('d8h4')).toBe('Qh4#');
    expect(L2.getState().result).toEqual({ result: '0-1', reason: 'checkmate', winner: 'b' });
    expect(history.list()).toHaveLength(1);
    expect(history.list()[0]).toMatchObject({ mode: 'coop-local', playerColor: 'b' });
    expect(turns).toEqual(['boss:Фишер', 'team:Игрок 1', 'boss:Фишер', 'team:Игрок 2']);
    for (let i = 1; i < taunts.length; i++) expect(taunts[i]).not.toBe(taunts[i - 1]);
    L2.rematch();
    expect(L2.getState()).toMatchObject({ game: 1, teamColor: 'w', turn: { kind: 'team', name: 'Игрок 2' } });
    L2.dispose();
  });

  it('holdBoss (intro cutscene): held from bothConnected, the boss moves only after release', async () => {
    const boss = stubBoss(['e2e4']);
    const L = new CoopLocal({ boss, catalogue, store: createMemoryStore() });
    L.on('bothConnected', () => L.holdBoss(true));
    L.start({ color: 'b', names: ['Аня', 'Миша'] });
    await settle(500);
    expect(L.getState().moves).toEqual([]);
    expect(L.getState().bossThinking).toBe(false);
    expect(boss.calls).toBe(0);
    L.holdBoss(false);
    await settle(500);
    expect(L.getState().moves).toEqual(['e2e4']);
    expect(L.getState().turn).toMatchObject({ kind: 'team', name: 'Аня' });
    // held while thinking: the job is dropped, release restarts it
    expect(L.move('e7e5')).toBe('e5');
    L.holdBoss(true);
    await settle(500);
    expect(L.getState().moves).toHaveLength(2);
    L.holdBoss(false);
    await settle(500);
    expect(L.getState().moves).toHaveLength(3);
    L.dispose();
  });
});

// ---------------------------------------------------------------- boss.ts

describe('Boss', () => {
  function fakeEngine() {
    const calls: { kind: string; fen: string; opts: AnalyseOptions | BestMoveOptions }[] = [];
    const eng: BossEngineLike = {
      async analyse(fen, opts = {}) {
        calls.push({ kind: 'analyse', fen, opts });
        await new Promise((r) => setTimeout(r, opts.movetime ?? 10));
        const white = fen.split(' ')[1] === 'w';
        if (fen.startsWith('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP'))
          return { bestmove: 'e2e4', lines: [{ pv: ['e2e4'], cp: 30, depth: 14, multipv: 1 }, { pv: ['d2d4'], cp: 25, depth: 14, multipv: 2 }] };
        void white;
        return { bestmove: null, lines: [{ pv: [], cp: -400, depth: 11, multipv: 1 }] };
      },
      async bestMove(fen, opts = {}) {
        calls.push({ kind: 'bestMove', fen, opts });
        await new Promise((r) => setTimeout(r, opts.movetime ?? 10));
        return 'e7e5';
      },
    };
    return { eng, calls };
  }
  const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

  it('full strength, configurable movetime, theatrical minimum', async () => {
    const { eng, calls } = fakeEngine();
    const b = new Boss(eng, { movetime: 300, minDelayMs: 1200 });
    let got: string | null = null;
    const t = Date.now();
    void b.move('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1').then((m) => (got = m));
    await settle(1100);
    expect(got).toBeNull();
    await settle(200);
    expect(got).toBe('e7e5');
    expect(Date.now() - t).toBeGreaterThanOrEqual(1200);
    expect(calls[0].opts).toMatchObject({ skill: 20, movetime: 300 });
    expect((calls[0].opts as BestMoveOptions).elo).toBeUndefined();
    // the default is ~2.5 s
    expect(new Boss(eng).movetime).toBe(2500);
  });

  it('abort rejects with EngineCancelledError', async () => {
    const { eng } = fakeEngine();
    const b = new Boss(eng, { movetime: 100, minDelayMs: 1000 });
    const ac = new AbortController();
    const p = b.move(START, { signal: ac.signal });
    const err = p.catch((e) => e);
    await settle(200);
    ac.abort();
    await settle(10);
    expect(await err).toBeInstanceOf(EngineCancelledError);
  });

  it('classifies a team move with its own analysis keys (prefetched before position)', async () => {
    const { eng, calls } = fakeEngine();
    const b = new Boss(eng);
    b.prefetch(START);
    const v = b.classify(START, 'a2a3');
    await settle(2000);
    const r = await v;
    expect(r?.cls).toBe('blunder');
    const keys = calls.filter((c) => c.kind === 'analyse').map((c) => (c.opts as AnalyseOptions).key);
    expect(keys).toEqual([BOSS_KEYS.pre, BOSS_KEYS.post]); // the prefetch was reused
    expect(r!.teamWin).toBeLessThan(20);
    const best = b.classify(START, 'e2e4');
    await settle(2000);
    expect((await best)?.cls).toBe('best');
  });

  it('real Engine class: the boss job sends full-strength options and does not cancel a live analysis', async () => {
    const { Engine } = await import('../src/core/engine.ts');
    const sent: string[] = [];
    let listener: (l: string) => void = () => {};
    let pos = '';
    const transport = {
      onLine(l: (s: string) => void) {
        listener = l;
      },
      post(cmd: string) {
        sent.push(cmd);
        queueMicrotask(() => {
          if (cmd === 'uci') ['option name MultiPV type spin default 1 min 1 max 256', 'option name Skill Level type spin default 20 min 0 max 20', 'option name UCI_LimitStrength type check default false', 'option name UCI_Elo type spin default 1320 min 1320 max 3190', 'uciok'].forEach((l) => listener(l));
          else if (cmd === 'isready') listener('readyok');
          else if (cmd.startsWith('position fen ')) pos = cmd.slice(13);
          else if (cmd.startsWith('go')) setTimeout(() => {
            listener('info depth 10 multipv 1 score cp 20 pv ' + (pos.includes(' w ') ? 'e2e4' : 'e7e5'));
            listener('bestmove ' + (pos.includes(' w ') ? 'e2e4' : 'e7e5'));
          }, 50);
        });
      },
    };
    const engine = new Engine(transport);
    // a lower-strength bot job ran before
    await engine.init();
    void engine.bestMove(START, { elo: 1500, movetime: 100 });
    const live = engine.analyse(START, { key: 'live', movetime: 100 });
    const b = new Boss(engine, { movetime: 2500, minDelayMs: 0 });
    const m = b.move('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
    await settle(1000);
    expect(await m).toBe('e7e5');
    expect((await live).bestmove).toBe('e2e4');
    // effective options when the boss search starts
    const go = sent.indexOf('go movetime 2500');
    expect(go).toBeGreaterThan(0);
    const last = (name: string) => sent.slice(0, go).filter((c) => c.startsWith(`setoption name ${name} value`)).at(-1);
    expect(last('UCI_LimitStrength')).toBe('setoption name UCI_LimitStrength value false');
    expect(last('Skill Level')).toBe('setoption name Skill Level value 20');
    expect(last('MultiPV')).toBe('setoption name MultiPV value 1');
    expect(sent.slice(0, go).includes('setoption name UCI_LimitStrength value true')).toBe(true); // the bot job before
  });
});
