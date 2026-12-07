// Tester (round 5): «Вдвоём против Фишера» coop protocol over FakeRoomHub — edge cases beyond tests/coop.test.ts.
// Special moves by either teammate, every draw ending, reloads at awkward moments, engine hand-over, rematch chain,
// spectators, taunt identity with the real persona catalogue, payload caps.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Chess } from 'chess.js';
import type { BossPlayer, MoveVerdict } from '../src/core/boss.ts';
import {
  authorOf,
  COOP_MAX_PRESENCE_BYTES,
  CoopGame,
  CoopLocal,
  isBossPly,
  parseCoopPresence,
  teamSeat,
  wireCoopPresence,
  type Color,
  type CoopEvents,
  type CoopPresence,
  type TauntCatalogue,
  type TauntContext,
} from '../src/core/coop.ts';
import { EngineCancelledError } from '../src/core/engine.ts';
import { fischerCatalogue, resolveTaunt, QUOTE_GAP_PLIES } from '../src/core/fischer-lines.ts';
import { GameHistory } from '../src/core/history.ts';
import { FakeRoomHub, type FakeRoomClient } from '../src/core/room-fake.ts';
import { createMemoryStore, type KeyValueStore } from '../src/core/storage.ts';
import { FIFTY_LINE, INSUFFICIENT_LINE, STALEMATE_LINE, THREEFOLD_LINE } from './helpers/coop-lines.ts';
import { longGame } from './helpers/longgame.ts';
import { FISCHER_LINES, FISCHER_PROFILE, FISCHER_QUOTE_HOOKS, FISCHER_QUOTES, FISCHER_CUTSCENE_QUOTE_ID, fillFischerLine } from '../design/fischer.ts';
import { coopPgn } from '../src/core/coop.ts';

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

type Verdict = (uci: string, ply: number) => MoveVerdict;
/** Boss stub: plays script[ply] when legal, else the first legal move; `delay` ms per move. */
function stubBoss(script: readonly string[] = [], delay = 100, verdict: Verdict = () => ({ cls: 'good', evalAfter: { cp: 0 }, teamWin: 50 })) {
  const b = {
    calls: 0,
    moved: [] as number[],
    classified: [] as string[],
    move(fen: string, opts: { signal?: AbortSignal } = {}) {
      b.calls++;
      return new Promise<string | null>((resolve, reject) => {
        const t = setTimeout(() => {
          const c = new Chess(fen);
          const want = script[plyOfFen(fen)];
          const legal = c.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? '')).sort();
          b.moved.push(plyOfFen(fen));
          resolve(want && legal.includes(want) ? want : (legal[0] ?? null));
        }, delay);
        opts.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new EngineCancelledError());
        });
      });
    },
    async classify(fen: string, uci: string): Promise<MoveVerdict> {
      b.classified.push(uci);
      return verdict(uci, plyOfFen(fen));
    },
    prefetch() {},
    newGame() {},
  };
  return b satisfies BossPlayer;
}

const testCatalogue: TauntCatalogue = (ctx: TauntContext) => [`${ctx.event}.a`, `${ctx.event}.b`, `${ctx.event}.c`];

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

interface MkOpts {
  store?: KeyValueStore;
  history?: GameHistory;
  script?: readonly string[];
  delay?: number;
  noBoss?: boolean;
  takeoverMs?: number;
  catalogue?: TauntCatalogue;
  verdict?: Verdict;
  seed?: number;
}
function mk(hub: FakeRoomHub, label: string, o: MkOpts = {}): P {
  const client = hub.client(label);
  const store = o.store ?? createMemoryStore();
  const history = o.history ?? new GameHistory(store);
  const boss = stubBoss(o.script, o.delay, o.verdict);
  const g = new CoopGame(client, {
    store,
    boss: o.noBoss ? null : boss,
    catalogue: o.catalogue ?? testCatalogue,
    history,
    random: seeded(o.seed ?? label.length + 3),
    takeoverMs: o.takeoverMs,
  });
  const ev: P['ev'] = [];
  for (const t of EVENTS) g.on(t, (payload) => ev.push({ type: t, payload }));
  return { g, client, store, history, ev, boss };
}
const of = (p: P, t: keyof CoopEvents) => p.ev.filter((e) => e.type === t).map((e) => e.payload);
const tauntsOf = (p: P) => of(p, 'taunt') as { q: number; ply: number; id: string; event: string }[];

async function team(color: Color = 'w', script: readonly string[] = [], extra: MkOpts = {}, guestExtra: MkOpts = {}) {
  const hub = new FakeRoomHub({ latency: 20 });
  const H = mk(hub, 'host', { script, ...extra });
  const G = mk(hub, 'guest', { script, ...extra, ...guestExtra });
  const code = await H.g.create({ name: 'Аня', color });
  await G.g.join(code, 'Борис');
  await settle();
  return { hub, H, G, code };
}

async function play(p: P, uci: string, max = 20000) {
  let w = 0;
  while (!p.g.isMyTurn()) {
    if (w > max) throw new Error(`${p.client.label}: not my turn at ${p.g.getState().moves.length}`);
    await settle(50);
    w += 50;
  }
  const san = p.g.move(uci);
  if (!san) throw new Error(`${uci} refused at ${p.g.getState().moves.length}`);
  return san;
}

/** Plays `line` to its end: team plies by the slot owner, boss plies by the (scripted) host engine. */
async function playLine(H: P, G: P, line: readonly string[], tc: Color, game = 0) {
  for (let i = 0; i < line.length; i++) {
    if (isBossPly(i, tc)) {
      let w = 0;
      while (H.g.getState().moves.length <= i && !H.g.getState().result) {
        if ((w += 20) > 20000) throw new Error(`boss did not move at ${i}`);
        await settle(20);
      }
      continue;
    }
    const seat = authorOf(i, tc, game, []);
    await play(seat === 'host' ? H : G, line[i]);
  }
  await settle(600);
}

// ====================================================================== special moves

describe('coop: special moves by either teammate', () => {
  // team white; slots: 0 H, 2 G, 4 H, 6 G, 8 H, 10 G, 12 H, 14 G
  const LINE = ['e2e4', 'a7a6', 'g1f3', 'a6a5', 'e4e5', 'd7d5', 'e5d6', 'a5a4', 'f1e2', 'a4a3', 'd6c7', 'a3b2', 'e1g1', 'b2a1q', 'c7d8q', 'e8d8'];
  it('fixture is legal and slots are as planned', () => {
    const c = new Chess();
    for (const u of LINE) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    expect([4, 6, 10, 12, 14].map((i) => teamSeat(i, 0))).toEqual(['host', 'guest', 'guest', 'host', 'guest']);
  });

  it('en passant (guest), castling (host), boss promotion, capture-promotion with check (guest) — identical on both, SAN events right', async () => {
    const { H, G } = await team('w', LINE);
    await playLine(H, G, LINE, 'w');
    for (const p of [H, G]) expect(p.g.getState().moves).toEqual(LINE);
    const sans = (of(G, 'move') as { san: string; by: string }[]).map((m) => `${m.by}:${m.san}`);
    expect(sans).toContain('guest:exd6');
    expect(sans).toContain('host:O-O');
    expect(sans).toContain('boss:bxa1=Q');
    expect(sans).toContain('guest:cxd8=Q+');
    // the host's move events for the guest's plies carry the same SAN
    expect((of(H, 'move') as { san: string; by: string }[]).map((m) => `${m.by}:${m.san}`)).toEqual(sans);
    // events: castle and check reacted to by the engine holder
    const evs = tauntsOf(G).map((t) => `${t.ply}:${t.event}`);
    expect(evs).toContain('13:castle');
    expect(evs).toContain('15:check');
    expect(tauntsOf(H).map((t) => t.id)).toEqual(tauntsOf(G).map((t) => t.id));
  });

  it('a promotion without a piece is refused (no silent auto-queen on one side only)', async () => {
    const { H, G } = await team('w', LINE);
    await playLine(H, G, LINE.slice(0, 10), 'w');
    // ply 10: guest's c7 pawn may promote by capture on b8 or d8
    while (!G.g.isMyTurn()) await settle(50);
    const san = G.g.move('d6c7');
    expect(san).toBe('dxc7');
    await settle(500);
    await play(H, 'e1g1');
    await settle(500);
    while (!G.g.isMyTurn()) await settle(50);
    const r = G.g.move({ from: 'c7', to: 'd8' });
    expect(r).toBeNull();
    expect(G.g.move({ from: 'c7', to: 'b8', promotion: 'n' })).toBe('cxb8=N');
    await settle(500);
    expect(H.g.getState().moves[14]).toBe('c7b8n');
  });
});

// ====================================================================== draws

describe('coop: every draw ending', () => {
  const cases: [string, readonly string[], string][] = [
    ['stalemate', STALEMATE_LINE, 'stalemate'],
    ['insufficient material', INSUFFICIENT_LINE, 'insufficient'],
    ['threefold', THREEFOLD_LINE, 'threefold'],
    ['fifty-move rule', FIFTY_LINE, 'fifty-moves'],
  ];
  for (const [label, line, reason] of cases) {
    for (const tc of ['w', 'b'] as Color[]) {
      const lastByTeam = !isBossPly(line.length - 1, tc);
      it(`${label} — team ${tc}, ended by ${lastByTeam ? 'a team move' : 'the boss'}: draw on both, gameover/history once, «draw» taunt`, async () => {
        const { H, G } = await team(tc, line, { delay: 5 });
        await playLine(H, G, line, tc);
        for (const p of [H, G]) {
          const st = p.g.getState();
          expect(st.moves).toEqual(line);
          expect(st.result).toEqual({ result: '1/2-1/2', reason });
          expect(st.status).toBe('over');
          expect(of(p, 'gameover')).toHaveLength(1);
          const h = p.history.list();
          expect(h).toHaveLength(1);
          expect(h[0]).toMatchObject({ result: '1/2-1/2', reason, mode: 'coop', plies: line.length, playerColor: tc });
          expect(p.g.isMyTurn()).toBe(false);
          expect(p.g.getState().turn).toBeNull();
        }
        expect(H.g.getState().taunt?.event).toBe('draw');
        expect(G.g.getState().taunt).toEqual(H.g.getState().taunt);
        // no move after the end
        expect(H.boss.moved.filter((x) => x >= line.length)).toEqual([]);
      }, 60_000);
    }
  }
});

// ====================================================================== resign by either

describe('coop: resign', () => {
  it('host resigns while the boss thinks: the boss job is aborted, both 0-1/1-0 at that ply, «resign» taunt, history once', async () => {
    const { H, G } = await team('w', ['', 'e7e5'], { delay: 3000 });
    await play(H, 'e2e4');
    await settle(200);
    expect(G.g.getState().bossThinking).toBe(true);
    H.g.resign();
    await settle(4000);
    for (const p of [H, G]) {
      expect(p.g.getState().result).toEqual({ result: '0-1', reason: 'resign', winner: 'b' });
      expect(p.g.getState().moves).toEqual(['e2e4']);
      expect(p.history.list()).toHaveLength(1);
      expect(of(p, 'gameover')).toHaveLength(1);
    }
    expect(H.g.getState().taunt?.event).toBe('resign');
    expect(G.g.getState().taunt?.event).toBe('resign');
  });

  it('guest resigns while the host is to move; a resign on the team\'s own turn by the non-mover counts', async () => {
    const { H, G } = await team('b', ['e2e4', '', 'd2d4']);
    await settle(500);
    expect(H.g.isMyTurn()).toBe(true);
    G.g.resign();
    await settle(500);
    expect(H.g.move('e7e5')).toBeNull();
    for (const p of [H, G]) expect(p.g.getState().result).toEqual({ result: '1-0', reason: 'resign', winner: 'w' });
  });
});

// ====================================================================== reloads at awkward moments

describe('coop: reloads at awkward moments', () => {
  it('host reloads while the boss is thinking (after the reaction): one boss move, one taunt for the team ply', async () => {
    const script = ['', 'e7e5', '', 'b8c6'];
    const { hub, H, G, code } = await team('w', script, { delay: 3000 });
    await play(H, 'e2e4');
    await settle(500); // reacted, boss move pending
    expect(H.g.getState().bossThinking).toBe(true);
    H.g.leave();
    await settle(300);
    const H2 = mk(hub, 'host2', { store: H.store, script, delay: 3000 });
    await H2.g.join(code, '');
    await settle(5000);
    expect(G.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    expect(H2.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    const forPly1 = tauntsOf(G).filter((t) => t.ply === 1);
    expect(forPly1).toHaveLength(1);
    expect(of(H2, 'bothConnected')).toHaveLength(0);
    expect(G.g.isMyTurn()).toBe(true);
  });

  it('guest reloads right after its own move (presence possibly not delivered): the move survives, the host accepts it', async () => {
    const script = ['', 'e7e5', '', 'b8c6'];
    const { hub, H, G, code } = await team('w', script);
    await play(H, 'e2e4');
    await settle(500);
    G.g.move('d2d4');
    G.g.leave(); // same tick
    await settle(50);
    const G2 = mk(hub, 'guest2', { store: G.store });
    await G2.g.join(code, '');
    await settle(1500);
    expect(H.g.getState().moves).toEqual(['e2e4', 'e7e5', 'd2d4', 'b8c6']);
    expect(G2.g.getState().moves).toEqual(H.g.getState().moves);
    expect(of(G2, 'bothConnected')).toHaveLength(0);
    expect(H.g.isMyTurn()).toBe(true);
  });

  it('both reload while the boss is to move; the guest comes back first: no duplicate taunt, no bothConnected, boss moves once', async () => {
    const script = ['', 'e7e5', '', 'b8c6'];
    const { hub, H, G, code } = await team('w', script, { delay: 2000 });
    await play(H, 'e2e4');
    await settle(2500);
    await play(G, 'd2d4');
    await settle(100);
    H.g.leave();
    G.g.leave();
    await settle(1000);
    const G2 = mk(hub, 'guest2', { store: G.store });
    await G2.g.join(code, '');
    await settle(6000);
    expect(G2.g.getState().status).toBe('boss-waiting');
    const H2 = mk(hub, 'host2', { store: H.store, script, delay: 2000 });
    await H2.g.join(code, '');
    await settle(3000);
    expect(G2.g.getState().moves).toEqual(['e2e4', 'e7e5', 'd2d4', 'b8c6']);
    const all = [...tauntsOf(G), ...tauntsOf(G2)].filter((t) => t.ply === 3);
    expect(all.length).toBeLessThanOrEqual(1);
    expect(of(G2, 'bothConnected')).toHaveLength(0);
    expect(of(H2, 'bothConnected')).toHaveLength(0);
    expect(H.boss.moved.filter((x) => x === 3).length + H2.boss.moved.filter((x) => x === 3).length).toBe(1);
  });

  it('host reloads during the intro cutscene (boss held, team black): after the reload the boss is not held forever', async () => {
    const hub = new FakeRoomHub({ latency: 20 });
    const H = mk(hub, 'host', { script: ['e2e4'] });
    const G = mk(hub, 'guest');
    H.g.on('bothConnected', () => H.g.holdBoss(true));
    const code = await H.g.create({ name: 'Аня', color: 'b' });
    await G.g.join(code, 'Борис');
    await settle(1000);
    expect(H.g.getState().moves).toEqual([]);
    H.g.leave(); // the cutscene never finished
    const H2 = mk(hub, 'host2', { store: H.store, script: ['e2e4'] });
    let both = 0;
    H2.g.on('bothConnected', () => both++);
    await H2.g.join(code, '');
    await settle(1500);
    expect(both).toBe(0); // no second cutscene → nobody holds the boss
    expect(G.g.getState().moves).toEqual(['e2e4']);
    expect(of(G, 'bothConnected')).toHaveLength(1);
  });

  it('host reloads while still waiting for the guest: bothConnected fires exactly once on each when the guest arrives', async () => {
    const hub = new FakeRoomHub({ latency: 20 });
    const H = mk(hub, 'host');
    const code = await H.g.create({ name: 'Аня', color: 'w' });
    await settle(500);
    H.g.leave();
    const H2 = mk(hub, 'host2', { store: H.store });
    await H2.g.join(code, '');
    await settle(500);
    expect(H2.g.getState().role).toBe('host');
    const G = mk(hub, 'guest');
    await G.g.join(code, 'Борис');
    await settle(1000);
    expect(of(H2, 'bothConnected')).toHaveLength(1);
    expect(of(G, 'bothConnected')).toHaveLength(1);
    expect(tauntsOf(G).filter((t) => t.event === 'start')).toHaveLength(1);
    expect(H2.g.isMyTurn()).toBe(true);
  });

  it('guest reloads during its cutscene: bothConnected is not replayed, the start taunt is not replayed', async () => {
    const { hub, H, G, code } = await team('w');
    expect(of(G, 'bothConnected')).toHaveLength(1);
    G.g.leave();
    const G2 = mk(hub, 'guest2', { store: G.store });
    await G2.g.join(code, '');
    await settle(1000);
    expect(of(G2, 'bothConnected')).toHaveLength(0);
    expect(of(G2, 'taunt')).toHaveLength(0);
    expect(G2.g.getState().taunt?.event).toBe('start'); // state carries it (for a late cutscene), no event
    expect(H.g.isMyTurn()).toBe(true);
  });
});

// ====================================================================== engine hand-over

describe('coop: takeover and hand-over', () => {
  it('host returns while the guest\'s engine is thinking for the boss: the team ply is taunted once, the boss plays once', async () => {
    const script = ['', 'e7e5', '', 'b8c6', '', 'g8f6'];
    const { hub, H, G, code } = await team('w', script, { takeoverMs: 10_000 }, { delay: 6000 });
    await play(H, 'e2e4');
    await settle(500);
    H.g.leave();
    await settle(12_000);
    expect(G.g.takeOver()).toBe(true);
    await settle(7000); // the guest's engine plays ply 1 (already pending) …
    await play(G, 'd2d4'); // ply 2 (guest slot)
    await settle(7000);
    await play(G, 'g1f3'); // ply 4 (host slot, guest plays solo)
    await settle(1000); // guest reacted to ply 4, its boss search (6 s) is running
    const before = tauntsOf(G).filter((t) => t.ply === 5);
    expect(before).toHaveLength(1);
    const H2 = mk(hub, 'host2', { store: H.store, script, delay: 100 });
    await H2.g.join(code, '');
    await settle(8000);
    expect(H2.g.getState().moves.slice(0, 6)).toEqual(['e2e4', 'e7e5', 'd2d4', 'b8c6', 'g1f3', 'g8f6']);
    expect(G.g.getState().moves).toEqual(H2.g.getState().moves);
    expect(G.g.getState()).toMatchObject({ engineHolder: 'host', solo: null });
    const after = [...tauntsOf(G)].filter((t) => t.ply === 5 && t.event !== 'slow');
    expect(after.map((t) => t.id)).toHaveLength(1);
  });

  it('a takeover is impossible while the partner is merely slow (present)', async () => {
    const { H, G } = await team('w', [], { takeoverMs: 1000 });
    await play(H, 'e2e4');
    await settle(60_000);
    expect(H.g.canTakeOver()).toBe(false);
    expect(G.g.canTakeOver()).toBe(false);
    expect(H.g.takeOver()).toBe(false);
  });
});

// ====================================================================== rematch chain

describe('coop: rematch chain', () => {
  it('three games: colour and opener alternate, bothConnected and start taunt once per game, history per game on both', async () => {
    const { H, G } = await team('w', [], { delay: 20 });
    const games: { tc: Color | null; opener: string; both: number }[] = [];
    for (let k = 0; k < 3; k++) {
      await settle(800);
      const st = H.g.getState();
      expect(st.game).toBe(k);
      // team's first ply
      const first = st.teamColor === 'w' ? 0 : 1;
      while (H.g.getState().moves.length < first) await settle(50);
      games.push({ tc: st.teamColor, opener: H.g.isMyTurn() ? 'host' : G.g.isMyTurn() ? 'guest' : '?', both: of(G, 'bothConnected').length });
      (k % 2 ? H : G).g.resign();
      await settle(500);
      expect(H.g.getState().result?.reason).toBe('resign');
      G.g.requestRematch();
      await settle(300);
      H.g.requestRematch();
    }
    await settle(800);
    expect(games.map((g) => g.tc)).toEqual(['w', 'b', 'w']);
    expect(games.map((g) => g.opener)).toEqual(['host', 'guest', 'host']);
    expect(games.map((g) => g.both)).toEqual([1, 2, 3]);
    expect(of(H, 'bothConnected')).toHaveLength(4); // game 3 started too
    for (const p of [H, G]) {
      const starts = tauntsOf(p).filter((t) => t.event === 'start');
      expect(starts.length).toBe(4);
    }
    // games with a team move only are kept; game 1 (team black) has the boss's first move → saved; resign at ply 0 → nothing to save
    expect(H.history.list().length).toBe(G.history.list().length);
  });
});

// ====================================================================== spectators

describe('coop: spectators', () => {
  it('a spectator joining after the end sees the result, gets no gameover/taunt replay, writes no history; follows the rematch', async () => {
    const { hub, H, G, code } = await team('w', ['', 'e7e5', '', 'd8h4']);
    await play(H, 'f2f3');
    await settle(500);
    await play(G, 'g2g4');
    await settle(800);
    const S = mk(hub, 'spec');
    await S.g.join(code, 'Зритель');
    await settle(800);
    const st = S.g.getState();
    expect(st.role).toBe('spectator');
    expect(st.result).toEqual({ result: '0-1', reason: 'checkmate', winner: 'b' });
    expect(st.moves).toHaveLength(4);
    expect(of(S, 'gameover')).toHaveLength(0);
    expect(of(S, 'taunt')).toHaveLength(0);
    expect(S.history.list()).toHaveLength(0);
    H.g.requestRematch();
    G.g.requestRematch();
    await settle(1500);
    expect(S.g.getState().game).toBe(1);
    expect(S.g.getState().teamColor).toBe('b');
    expect(S.g.getState().result).toBeNull();
    expect(S.g.getState().moves).toEqual(H.g.getState().moves);
    expect(S.g.isMyTurn()).toBe(false);
    S.g.resign();
    await settle(300);
    expect(H.g.getState().result).toBeNull();
  });
});

// ====================================================================== taunts with the real persona catalogue

describe('coop: taunts with fischerCatalogue', () => {
  it('300 plies: ids identical on both, never the same line twice in a row, every id resolvable, never q-war, quote gap ≥ 16 plies', async () => {
    const line = longGame(300, 5);
    const classes: MoveVerdict['cls'][] = ['best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder', 'only'];
    const verdict: Verdict = (_u, ply) => ({ cls: classes[ply % classes.length], evalAfter: { cp: 0 }, teamWin: [50, 80, 50, 10, 50][ply % 5] });
    const hub = new FakeRoomHub({ latency: 10 });
    const H = mk(hub, 'host', { script: line, delay: 5, catalogue: fischerCatalogue(seeded(9)), verdict });
    const G = mk(hub, 'guest', { catalogue: fischerCatalogue(seeded(10)) });
    const code = await H.g.create({ name: 'Анастасия-Длинное', color: 'w' });
    await G.g.join(code, 'Борис');
    await settle();
    await playLine(H, G, line.slice(0, 280), 'w');
    const h = tauntsOf(H);
    const g = tauntsOf(G);
    expect(h.length).toBeGreaterThan(60);
    expect(g.map((t) => t.id)).toEqual(h.map((t) => t.id));
    for (let i = 1; i < h.length; i++) expect(h[i].id, `taunt ${i}`).not.toBe(h[i - 1].id);
    for (const t of h) {
      expect(t.id).not.toBe('q-war');
      expect(resolveTaunt(t as never, { a: 'Анастасия-Длинное', b: 'Борис', p: 'Борис' }), t.id).not.toBeNull();
    }
    const quotes = h.filter((t) => t.id.startsWith('q-'));
    for (let i = 1; i < quotes.length; i++) expect(quotes[i].ply - quotes[i - 1].ply).toBeGreaterThanOrEqual(QUOTE_GAP_PLIES);
  }, 120_000);

  it('quote gap survives a host reload (the catalogue state is not persisted)', async () => {
    // a team that keeps finding «best» moves: the quote hook fires often
    const line = longGame(80, 3);
    const verdict: Verdict = () => ({ cls: 'best', evalAfter: { cp: 0 }, teamWin: 50 });
    const hub = new FakeRoomHub({ latency: 10 });
    const always = () => 0.01; // random < chance → quote whenever allowed
    const H = mk(hub, 'host', { script: line, delay: 5, catalogue: fischerCatalogue(always), verdict });
    const G = mk(hub, 'guest');
    const code = await H.g.create({ name: 'Аня', color: 'w' });
    await G.g.join(code, 'Борис');
    await settle();
    await playLine(H, G, line.slice(0, 2), 'w'); // ply 0 → quote at ply 1
    expect(tauntsOf(G).filter((t) => t.id.startsWith('q-')).map((t) => t.ply)).toEqual([1]);
    H.g.leave();
    const H2 = mk(hub, 'host2', { store: H.store, script: line, delay: 5, catalogue: fischerCatalogue(always), verdict });
    await H2.g.join(code, '');
    await settle(800);
    // ply 2 (guest), ply 4 (host) …
    for (let i = 2; i < 40; i++) {
      if (isBossPly(i, 'w')) {
        while (H2.g.getState().moves.length <= i) await settle(20);
        continue;
      }
      await play(authorOf(i, 'w', 0, []) === 'host' ? H2 : G, line[i]);
    }
    await settle(500);
    const qp = tauntsOf(G).filter((t) => t.id.startsWith('q-')).map((t) => t.ply);
    for (let i = 1; i < qp.length; i++) expect(qp[i] - qp[i - 1], `quotes at plies ${qp.join(', ')}`).toBeGreaterThanOrEqual(QUOTE_GAP_PLIES);
  });

  it('winning/losing swings are not taunted more often than once per 10 moves (DESIGN «не чаще раза в 10 ходов»)', async () => {
    const line = longGame(60, 4);
    // the evaluation swings every team move: 80 % → 50 % → 80 % …
    const verdict: Verdict = (_u, ply) => ({ cls: 'good', evalAfter: { cp: 0 }, teamWin: Math.floor(ply / 2) % 2 ? 50 : 80 });
    const hub = new FakeRoomHub({ latency: 10 });
    const H = mk(hub, 'host', { script: line, delay: 5, verdict });
    const G = mk(hub, 'guest');
    const code = await H.g.create({ name: 'Аня', color: 'w' });
    await G.g.join(code, 'Борис');
    await settle();
    await playLine(H, G, line.slice(0, 40), 'w');
    const sw = tauntsOf(G).filter((t) => t.event === 'winning' || t.event === 'losing').map((t) => t.ply);
    for (let i = 1; i < sw.length; i++) expect(sw[i] - sw[i - 1], `swing taunts at plies ${sw.join(', ')}`).toBeGreaterThanOrEqual(20);
  });
});

// ====================================================================== payload caps

describe('coop: payload caps', () => {
  it('names are capped; a max-length emoji name + 500 plies + 8 epochs + taunt still parse under 4 KiB', async () => {
    const hub = new FakeRoomHub({ latency: 10 });
    const H = mk(hub, 'host');
    const code = await H.g.create({ name: '🧑🏽‍🚀'.repeat(100), color: 'w' });
    expect(H.g.presenceSize()).toBeLessThan(COOP_MAX_PRESENCE_BYTES);
    const name = H.g.getState().myName;
    expect([...name].length).toBeLessThanOrEqual(24);
    void code;
    const p = wireCoopPresence({
      v: 'c1', role: 'guest', cid: 'a'.repeat(24), sid: 'b'.repeat(24), since: T0, name, game: 3, tc0: null,
      moves: longGame(500, 2), seq: 99, hb: 9, opp: 'c'.repeat(24), oid: 'p:' + 'x'.repeat(60), ki: 5, kv: 'f'.repeat(32), resign: null, rematch: null,
      ep: [], tn: { q: 999, ply: 500, id: 'down-6', event: 'losing', moveClass: 'blunder' }, th: null,
    } as CoopPresence);
    expect(new TextEncoder().encode(JSON.stringify(p)).length).toBeLessThanOrEqual(COOP_MAX_PRESENCE_BYTES);
    expect(parseCoopPresence(p)?.moves).toHaveLength(500);
    // one byte over the cap → rejected
    expect(parseCoopPresence({ ...p, pad: 'x'.repeat(COOP_MAX_PRESENCE_BYTES) })).toBeNull();
  });
});

// ====================================================================== local

describe('CoopLocal (tester)', () => {
  it('resume after reload keeps the taunt history: no immediate repeat of the last line across the reload', async () => {
    const store = createMemoryStore();
    const cat: TauntCatalogue = (ctx) => [`${ctx.event}.a`, `${ctx.event}.b`];
    const L = new CoopLocal({ boss: stubBoss(['', 'e7e5', '', 'b8c6', '', 'g8f6'], 10), catalogue: cat, store, random: () => 0 });
    L.start({ color: 'w' });
    L.move('e2e4');
    await settle(200);
    const last = L.getState().taunt!.id;
    L.dispose();
    const L2 = new CoopLocal({ boss: stubBoss(['', 'e7e5', '', 'b8c6', '', 'g8f6'], 10), catalogue: cat, store, random: () => 0 });
    const ids: string[] = [];
    L2.on('taunt', (t) => ids.push(t.id));
    expect(L2.resume()).toBe(true);
    L2.move('d2d4');
    await settle(200);
    expect(ids[0]).not.toBe(last);
    L2.dispose();
  });
});

describe('coop PGN', () => {
  it('the boss tag is the design\'s honest engine name (FISCHER_PROFILE.pgnName)', () => {
    const pgn = coopPgn({ moves: ['e2e4'], teamColor: 'w', team: ['Аня', 'Миша'], result: null });
    expect(pgn).toContain('[White "Аня и Миша"]');
    expect(pgn).toContain(`[Black "${FISCHER_PROFILE.pgnName}"]`);
  });
});

describe('persona content (ethics)', () => {
  const lines = Object.values(FISCHER_LINES).flat();
  const shown = FISCHER_QUOTES.filter((q) => q.confidence === 'primary');
  it('no identity / nationality / religion / politics vocabulary in any line or shown quote', () => {
    const bad = /евре|иуде|жид|русск|советск|америк|коммун|капитал|бог|религ|церк|молит|политик|нац|расс?[аы]|негр|чёрнокож|женщ|девч|баб[аыу]|гей|инвалид|дебил|идиот|тупиц|урод|страна|родин|войн|убь/i;
    for (const t of [...lines.map((l) => l.text), ...shown.map((q) => q.ru)]) expect(t).not.toMatch(bad);
  });
  it('every line ≤ 90 chars with 12-char names; ids unique', () => {
    const N = { a: 'Александрина', b: 'Константинов', p: 'Александрина' };
    for (const l of lines) expect(fillFischerLine(l.text, N).length, l.id).toBeLessThanOrEqual(90);
    expect(new Set(lines.map((l) => l.id)).size).toBe(lines.length);
  });
  it('the cutscene quote and every quote hook are genuine and primary-sourced; the attributed one is never hooked', () => {
    const q = FISCHER_QUOTES.find((x) => x.id === FISCHER_CUTSCENE_QUOTE_ID)!;
    expect(q).toMatchObject({ genuine: true, confidence: 'primary' });
    for (const h of Object.values(FISCHER_QUOTE_HOOKS)) expect(FISCHER_QUOTES.find((x) => x.id === h!.quoteId)).toMatchObject({ genuine: true, confidence: 'primary' });
    expect(resolveTaunt({ id: 'q-war', event: 'move', moveClass: 'best' }, { a: 'А', b: 'Б' })).toBeNull();
    expect(FISCHER_PROFILE.disclaimer).toBe('Персонаж по мотивам. Реплики, кроме цитат, придуманы для игры.');
  });
});
