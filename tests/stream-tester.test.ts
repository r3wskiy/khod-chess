// Tester, round 6: «Вдвоём против стримера» — phase logic edge cases (takeover, double blunder, the boss's own blunder,
// a blunder that ends the game, rematch after phase 2) and the content / ethics audit of every line catalogue.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Chess } from 'chess.js';
import { type BossMoveOptions, type BossPlayer, type MoveVerdict } from '../src/core/boss.ts';
import { CoopGame, CoopLocal, type CoopEvents, type CoopLocalEvents, type TauntCatalogue, type TauntContext } from '../src/core/coop.ts';
import { EngineCancelledError } from '../src/core/engine.ts';
import { GameHistory } from '../src/core/history.ts';
import { FakeRoomHub, type FakeRoomClient } from '../src/core/room-fake.ts';
import { createMemoryStore, type KeyValueStore } from '../src/core/storage.ts';
import { streamPersonaConfig } from '../src/core/stream-lines.ts';
import { BOSS_NAME, CORRUPT_CHAT, CORRUPT_LINES, ROOK_SHOUT, STREAM_CHAT, STREAM_TEXT, STREAMER_LINES, STREAMER_PROFILE, fillStreamLine } from '../design/streamer.ts';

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

/**
 * Boss stub: script[ply] when legal else the first legal move. classify: `cls[ply after the move]` for ANY mover
 * (team or boss) — so a boss move can be «classified» as a blunder too. Records every classify call and move option.
 */
function stubBoss(script: readonly string[] = [], cls: Record<number, MoveVerdict['cls']> = {}, delay = 100) {
  const b = {
    calls: 0,
    classified: [] as number[],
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
      const ply = plyOfFen(fen) + 1;
      b.classified.push(ply);
      // a «sacrifice-looking» boss move: the eval stays (sound) unless the class says blunder
      const bad = cls[ply] === 'blunder';
      return { cls: cls[ply] ?? 'good', evalAfter: { cp: bad ? 600 : 0 }, teamWin: 50, evalBefore: { cp: 0 } };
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

// ---------------------------------------------------------------- CoopLocal

function local(o: { cls?: Record<number, MoveVerdict['cls']>; script?: string[]; store?: KeyValueStore; fen?: string } = {}) {
  const store = o.store ?? createMemoryStore();
  const history = new GameHistory(store);
  const boss = stubBoss(o.script ?? [], o.cls ?? {});
  const g = new CoopLocal({ boss, catalogue: ids, personas: { stream: { ...streamPersonaConfig(seeded(2)), catalogue: ids } }, mode: 'stream', store, history });
  const ev: { t: keyof CoopLocalEvents; p: unknown }[] = [];
  for (const t of ['stage', 'taunt', 'gameover'] as const) g.on(t, (p) => ev.push({ t, p }));
  return { g, boss, store, history, ev };
}

describe('tester r6 — CoopLocal phase logic', () => {
  it('both players blunder in a row: one switch, at the first blunder; the second blunder does not re-hold the boss', async () => {
    const { g, boss, ev } = local({ cls: { 1: 'blunder', 3: 'blunder' } });
    g.start({ color: 'w', names: ['Аня', 'Миша'] });
    g.move('e2e4'); // Аня, blunder → stage 2
    await settle(3000);
    expect(g.getState().moves).toHaveLength(2);
    g.move('d2d4'); // Миша, blunder again
    await settle(300);
    expect(ev.filter((e) => e.t === 'stage')).toEqual([{ t: 'stage', p: { stage: 2, at: 1, game: 0 } }]);
    expect(g.getState()).toMatchObject({ stage: 2, stageAt: 1 });
    expect(boss.opts[1]).toMatchObject({ stage: 2 });
    expect(boss.opts[1].minDelayMs).toBeUndefined();
    await settle(500);
    expect(g.getState().moves).toHaveLength(4);
  });

  it("the boss's own blunder never escalates (even when the classifier calls it «Зевок»)", async () => {
    // 1.e4 Nf6 2.d4 Ng4?? (hangs the knight to Qxg4: the boss reaction classifies it); boss plies 2 and 4 = «blunder»
    const { g, boss, ev } = local({ cls: { 2: 'blunder', 4: 'blunder' }, script: ['', 'g8f6', '', 'f6g4'] });
    g.start({ color: 'w', names: ['Аня', 'Миша'] });
    g.move('e2e4');
    await settle(800);
    g.move('d2d4');
    await settle(1500);
    expect(g.getState().moves.slice(0, 4)).toEqual(['e2e4', 'g8f6', 'd2d4', 'f6g4']);
    expect(boss.classified).toContain(4); // the boss's own move went through the classifier (sacrifice check)…
    expect(ev.filter((e) => e.t === 'stage')).toEqual([]); // …but never escalated
    expect(g.getState()).toMatchObject({ stage: 1, stageAt: null });
  });

  it('a team move that ends the game (stalemate from a won position) never starts phase 2 after the result', async () => {
    // team white: 1.e3 … the stub boss plays the first legal move; instead use a scripted stalemate line:
    // Sam Loyd's 10-move stalemate (team white): 1.e3 a5 2.Qh5 Ra6 3.Qxa5 h5 4.h4 Rah6 5.Qxc7 f6 6.Qxd7+ Kf7 7.Qxb7 Qd3
    // 8.Qxb8 Qh7 9.Qxc8 Kg6 10.Qe6 = stalemate (the team was +20: a «Зевок» by win%)
    const team = ['e2e3', 'd1h5', 'h5a5', 'h2h4', 'a5c7', 'c7d7', 'd7b7', 'b7b8', 'b8c8', 'c8e6'];
    const bossMoves = ['a7a5', 'a8a6', 'h7h5', 'a6h6', 'f7f6', 'e8f7', 'd8d3', 'd3h7', 'f7g6'];
    const script: string[] = [];
    bossMoves.forEach((m, i) => (script[2 * i + 1] = m));
    const { g, ev } = local({ cls: { 19: 'blunder' }, script });
    g.start({ color: 'w', names: ['Аня', 'Миша'] });
    for (const m of team) {
      for (let w = 0; w < 100 && g.getState().turn?.kind !== 'team'; w++) await settle(100);
      if (g.getState().result) break;
      expect(g.move(m)).toBeTruthy();
    }
    await settle(3000);
    expect(g.getState().result).toMatchObject({ result: '1/2-1/2', reason: 'stalemate' });
    expect(ev.filter((e) => e.t === 'stage')).toEqual([]);
    expect(g.getState().stage).toBe(1);
    expect(ev.filter((e) => e.t === 'gameover')).toHaveLength(1);
  });

  it('a blunder into mate-in-1: the transition hold still applies, then the boss mates; end card data = phase 2 loss', async () => {
    // 1.f3 e5 2.g4?? Qh4# — team white blunders on ply 3
    const { g, boss, ev } = local({ cls: { 3: 'blunder' }, script: ['', 'e7e5', '', 'd8h4'] });
    g.start({ color: 'w', names: ['Аня', 'Миша'] });
    g.move('f2f3');
    await settle(800);
    g.move('g2g4');
    await settle(1000);
    expect(g.getState().moves).toHaveLength(3); // held for the 2.5 s transition
    await settle(2000);
    expect(g.getState().result).toMatchObject({ result: '0-1', reason: 'checkmate' });
    expect(g.getState()).toMatchObject({ stage: 2, stageAt: 3 });
    expect(boss.opts[1]).toMatchObject({ stage: 2, minDelayMs: 2500 });
    expect(ev.filter((e) => e.t === 'stage')).toHaveLength(1);
  });

  it('rematch after phase 2 starts at phase 1 with stage-1 engine options', async () => {
    const { g, boss } = local({ cls: { 1: 'blunder' } });
    g.start({ color: 'w', names: ['Аня', 'Миша'] });
    g.move('e2e4');
    await settle(3000);
    g.resign('host');
    await settle(200);
    g.rematch();
    await settle(3000);
    expect(g.getState()).toMatchObject({ stage: 1, stageAt: null, game: 1 });
    // game 1: the team is black, the boss opens — at stage 1, without the transition hold
    const last = boss.opts.at(-1)!;
    expect(last).toMatchObject({ stage: 1 });
    expect(last.minDelayMs).toBeUndefined();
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
  for (const t of ['stage', 'mode', 'taunt', 'bothConnected', 'move', 'epoch', 'gameover'] as const) g.on(t, (payload) => ev.push({ type: t, payload }));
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
async function room(cls: Record<number, MoveVerdict['cls']> = {}, extra: { takeoverMs?: number; guestCls?: Record<number, MoveVerdict['cls']> } = {}) {
  const hub = new FakeRoomHub({ latency: 20 });
  const H = mk(hub, 'host', { cls, takeoverMs: extra.takeoverMs });
  const G = mk(hub, 'guest', { cls: extra.guestCls ?? cls, takeoverMs: extra.takeoverMs });
  const code = await H.g.create({ name: 'Аня', color: 'w', mode: 'stream' });
  await G.g.join(code, 'Миша');
  await settle();
  return { hub, H, G, code };
}

describe('tester r6 — CoopGame phase sync', () => {
  it('takeover in phase 1: the guest (now the engine holder) classifies its own blunder → stage 2; the returning host adopts it', async () => {
    const { hub, H, G, code } = await room({ 3: 'blunder' }, { takeoverMs: 10_000 });
    await play(H, 'e2e4');
    await settle(800);
    expect(G.g.getState().stage).toBe(1);
    H.g.leave();
    await play(G, 'd2d4'); // ply 3 — a blunder, nobody classifies it yet (no holder)
    await settle(12_000);
    expect(G.g.takeOver()).toBe(true);
    await settle(400);
    expect(of(G, 'stage')).toEqual([{ stage: 2, at: 3, game: 0 }]);
    expect(G.g.getState()).toMatchObject({ stage: 2, stageAt: 3 });
    expect(G.boss.opts[0]).toMatchObject({ stage: 2, minDelayMs: 2500 });
    await settle(3000);
    expect(G.g.getState().moves).toHaveLength(4);
    // the host comes back: phase 2 adopted, its engine (if it computes again) at stage 2
    const H2 = mk(hub, 'host2', { store: H.store, takeoverMs: 10_000 });
    await H2.g.join(code, '');
    await settle(1500);
    expect(H2.g.getState()).toMatchObject({ stage: 2, stageAt: 3 });
    expect(H2.g.pgn()).toContain('[Phase2Ply "3"]');
    expect([...H2.boss.opts, ...G.boss.opts.slice(1)].every((o) => o.stage === 2)).toBe(true);
  });

  it('both players blunder in a row (host ply 1, guest ply 3): one stage event on each screen, at ply 1', async () => {
    const { H, G } = await room({ 1: 'blunder', 3: 'blunder' });
    await play(H, 'e2e4');
    await settle(3000);
    await play(G, 'd2d4');
    await settle(3000);
    for (const p of [H, G]) {
      expect(of(p, 'stage')).toEqual([{ stage: 2, at: 1, game: 0 }]);
      expect(p.g.getState()).toMatchObject({ stage: 2, stageAt: 1 });
    }
    expect(H.boss.opts.map((o) => [o.stage, o.minDelayMs ?? 0])).toEqual([
      [2, 2500],
      [2, 0],
    ]);
  });

  it("the boss's blunder never escalates online", async () => {
    // every ply «blunder» for the boss plies only (2, 4, 6)
    const { H, G } = await room({ 2: 'blunder', 4: 'blunder', 6: 'blunder' });
    await play(H, 'e2e4');
    await settle(800);
    await play(G, 'd2d4');
    await settle(800);
    await play(H, 'g1f3');
    await settle(800);
    for (const p of [H, G]) {
      expect(of(p, 'stage')).toEqual([]);
      expect(p.g.getState().stage).toBe(1);
    }
  });

  it('rematch after phase 2: both back to phase 1 — no stale phase / verdict from game 0 on the wire (BUG-042)', async () => {
    const { H, G } = await room({ 1: 'blunder' });
    await play(H, 'e2e4');
    await settle(3000);
    expect(G.g.getState().stage).toBe(2);
    H.g.resign();
    await settle(500);
    H.g.requestRematch();
    await settle(300);
    G.g.requestRematch();
    // game 1: the team is black, the boss (host's engine) opens; then the guest… whoever is to move plays
    await settle(3000);
    for (const p of [H, G]) expect(p.g.getState().game).toBe(1);
    expect(H.g.getState().moves.length).toBeGreaterThanOrEqual(1);
    expect(H.boss.opts.at(-1)).toMatchObject({ stage: 1 });
    // presence patches are MERGED by every transport: a key omitted from the wire keeps its old value
    for (const p of [H, G]) expect(p.g.getState(), p.client.label).toMatchObject({ stage: 1, stageAt: null });
    expect(of(G, 'stage')).toEqual([{ stage: 2, at: 1, game: 0 }]); // no second (game 1) switch on the guest
    expect(G.g.getState().verdicts).toEqual(H.g.getState().verdicts); // no stale «Зевок» badge from game 0
  });
});

// ---------------------------------------------------------------- content / ethics

const ALL_LINES = [...Object.values(STREAMER_LINES).flat(), ...Object.values(CORRUPT_LINES).flat()];
const ALL_CHAT = [...Object.values(STREAM_CHAT).flat(), ...CORRUPT_CHAT];
const flatText = (o: unknown): string[] => (typeof o === 'string' ? [o] : o && typeof o === 'object' ? Object.values(o).flatMap(flatText) : []);
const ALL_TEXT = [...ALL_LINES.map((l) => l.text), ...ALL_CHAT.map((m) => m.text), ...ALL_CHAT.map((m) => m.user), ...flatText(STREAM_TEXT), ...flatText(STREAMER_PROFILE), BOSS_NAME];

describe('tester r6 — content and ethics', () => {
  it('no real streamer names / brands / catchphrases (only the generic «THE ROOOOOK!»)', () => {
    const banned = [
      /gotham/i, /levy/i, /rozman/i, /леви\b/i, /розман/i, /готэм/i, /hikaru/i, /накамур/i, /хикару/i, /nakamura/i, /carlsen/i, /карлсен/i,
      /magnus/i, /botez/i, /ботез/i, /chessbrah/i, /xqc/i, /eric\s*rosen/i, /розен/i, /naroditsky/i, /нар[оа]дицк/i, /anna\s*cramling/i,
      /ladies and gentlemen/i, /дамы и господа/i, /bongcloud/i, /бонгклауд/i, /\bbozo\b/i, /chess\.com/i, /lichess/i, /youtube/i, /twitch/i,
      /ютуб/i, /твич/i, /mandela/i, /мандела/i,
    ];
    for (const t of ALL_TEXT) for (const re of banned) expect(t, `«${t}» matches ${re}`).not.toMatch(re);
    // the shout is the generic one, with the non-breaking space; ROOK words only in rook / boss_good / dare contexts
    expect(ROOK_SHOUT).toBe('THE ROOOOOK!');
    for (const t of ALL_TEXT) if (/ROOO/i.test(t)) expect(t, t).not.toMatch(/THE ROOO/); // never a breakable space
  });

  it('no gore / violence / hate vocabulary in any line, chat message or screen text', () => {
    // Cyrillic-aware word start: JS \b does not work with Cyrillic
    const W = '(?<![а-яёa-z])';
    const bad = [
      'кров', 'ран[аыуеой]?(?![а-яё])', 'ранен', 'нож', 'убь[юёе]', 'убью', 'убит', 'убийств', 'смерт', 'мертв', 'мёртв', 'труп', 'резат', 'режу',
      'кишк', 'череп', 'кост[ьи](?![а-яё])', 'выкол', 'боль(?![а-яё])', 'больн[оа]', 'умр', 'умер', 'похорон', 'могил', 'демон', 'дьявол', 'ад(?![а-яё])',
      'самоуб', 'suicide', 'blood', 'kill', 'dead', 'gore',
      'нацист', 'жид', 'чурк', 'хач', 'пидор', 'даун', 'дебил', 'идиот', 'retard',
    ].map((x) => new RegExp(W + x, 'i'));
    const hits: string[] = [];
    for (const t of ALL_TEXT) for (const re of bad) if (re.test(t)) hits.push(`${t} ~ ${re}`);
    // allowed explicitly: «больно смотреть» (team_bad chat — ordinary chess-chat slang) and the warning's own
    // reassurance «Крови и жестокости нет.»
    expect(hits.filter((h) => !/^больно смотреть/.test(h) && !/Крови и жестокости нет/.test(h))).toEqual([]);
  });

  it('every line ≤ 90 chars with 12-character names; chat ≤ 40; ids unique; disclaimer text', () => {
    const names = { a: 'Александра12', b: 'Константин12', p: 'Владислава12' };
    for (const l of ALL_LINES) expect(fillStreamLine(l.text, names).length, l.id).toBeLessThanOrEqual(90);
    expect(fillStreamLine(STREAM_TEXT.cutscene.greeting, names).length).toBeLessThanOrEqual(90);
    for (const m of ALL_CHAT) expect(m.text.length, m.id).toBeLessThanOrEqual(40);
    const allIds = [...ALL_LINES.map((l) => l.id), ...ALL_CHAT.map((m) => m.id)];
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(STREAMER_PROFILE.disclaimer).toMatch(/Вымышленный персонаж/);
  });
});

describe('tester r6 — stale presence keys after a rematch (same root as BUG-042)', () => {
  it('BUG-042: a takeover epoch of game 0 does not leak into game 1 (seat order of the rematch)', async () => {
    const { hub, H, G, code } = await room({}, { takeoverMs: 10_000 });
    await play(H, 'e2e4');
    await settle(800);
    H.g.leave();
    await play(G, 'd2d4');
    await settle(12_000);
    expect(G.g.takeOver()).toBe(true);
    await settle(3000);
    const H2 = mk(hub, 'host2', { store: H.store, takeoverMs: 10_000 });
    await H2.g.join(code, '');
    await settle(2000);
    G.g.resign();
    await settle(500);
    H2.g.requestRematch();
    await settle(300);
    G.g.requestRematch();
    await settle(4000);
    for (const p of [H2, G]) expect(p.g.getState().game).toBe(1);
    // play a few plies of game 1 so that the stale epoch's ply is reached
    for (let i = 0; i < 4; i++) {
      const p = H2.g.isMyTurn() ? H2 : G.g.isMyTurn() ? G : null;
      if (!p) {
        await settle(500);
        continue;
      }
      const c = p.g.chess();
      const m = c.moves({ verbose: true })[0];
      p.g.move(m.from + m.to + (m.promotion ?? ''));
      await settle(800);
    }
    const ep = (p: P) => (p.g as unknown as { epochs: unknown[] }).epochs;
    const authors = (p: P) => Array.from({ length: p.g.getState().moves.length }, (_, i) => JSON.stringify(p.g.authorAt(i)));
    expect(authors(H2).join(' '), 'who made which move in game 1').toBe(authors(G).join(' '));
    expect(ep(H2), 'host epochs in game 1').toEqual([]);
    expect(ep(G), 'guest epochs in game 1').toEqual([]);
  });
});
