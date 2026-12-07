import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Chess } from 'chess.js';
import {
  CODE_ALPHABET,
  MAX_PRESENCE_BYTES,
  OnlineGame,
  computeResult,
  generateCode,
  normalizeCode,
  parsePresence,
  roomName,
  type OnlineEvents,
  type Presence,
} from '../src/core/online.ts';
import { FakeRoomHub, type FakeHubOptions, type FakeRoomClient } from '../src/core/room-fake.ts';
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

interface Player {
  g: OnlineGame;
  client: FakeRoomClient;
  store: KeyValueStore;
  events: { type: keyof OnlineEvents; payload: unknown }[];
}

function player(hub: FakeRoomHub, label: string, store = createMemoryStore()): Player {
  const client = hub.client(label);
  const g = new OnlineGame(client, { store });
  const events: Player['events'] = [];
  for (const t of ['move', 'status', 'opponentJoined', 'opponentLeft', 'opponentReturned', 'drawOffered', 'drawDeclined', 'rematchOffered', 'newGame', 'gameover', 'role'] as const)
    g.on(t, (payload) => events.push({ type: t, payload }));
  return { g, client, store, events };
}

async function pair(hubOpts: FakeHubOptions = {}, createOpts: Partial<Parameters<OnlineGame['create']>[0]> = {}) {
  const hub = new FakeRoomHub(hubOpts);
  const A = player(hub, 'a');
  const B = player(hub, 'b');
  const code = await A.g.create({ name: 'Аня', color: 'w', ...createOpts });
  await B.g.join(code, 'Борис');
  await settle();
  return { hub, A, B, code };
}

/** Play `uci` by whichever player is to move, waiting for it to be their turn (lossy networks). */
async function play(white: Player, black: Player, uci: string, maxWaitMs = 20000) {
  const ply = Math.max(white.g.getState().moves.length, black.g.getState().moves.length);
  const mover = ply % 2 === 0 ? white : black;
  let waited = 0;
  while (!mover.g.isMyTurn()) {
    if (waited > maxWaitMs) throw new Error(`not ${mover === white ? 'white' : 'black'}'s turn at ply ${ply}: ${mover.g.getState().moves.length}`);
    await settle(100);
    waited += 100;
  }
  const san = mover.g.move(uci);
  if (!san) throw new Error(`move ${uci} refused`);
  return san;
}

function raw(p: Partial<Presence> & { cid: string }): Record<string, unknown> {
  return { v: 1, role: 'guest', sid: 'sid' + p.cid, since: T0, name: 'X', game: 0, moves: [], seq: 1, hb: 0, ...p };
}

// ---------------------------------------------------------------------------------------------

describe('codes', () => {
  it('6 chars from the unambiguous alphabet; room name g-<code>', () => {
    for (let i = 0; i < 200; i++) {
      const c = generateCode();
      expect(c).toMatch(/^[a-z0-9]{6}$/);
      for (const ch of c) expect(CODE_ALPHABET).toContain(ch);
      expect(roomName(c)).toMatch(/^[a-z0-9][a-z0-9_.-]{0,47}$/);
    }
    expect(CODE_ALPHABET).not.toMatch(/[01oil]/);
  });
  it('normalizeCode', () => {
    expect(normalizeCode(' AB3-K7Q ')).toBe('ab3k7q');
    expect(normalizeCode('ab3k7')).toBeNull();
    expect(normalizeCode('ab3k70')).toBeNull(); // 0 not in alphabet
    expect(normalizeCode('<script>')).toBeNull();
  });
});

describe('parsePresence (untrusted)', () => {
  const ok = raw({ cid: 'abcd1234', moves: ['e2e4'] });
  it('accepts a valid presence and cleans the name', () => {
    const p = parsePresence({ ...ok, name: 'Ив\u0000ан‮  ' + 'x'.repeat(50) })!;
    expect(p).not.toBeNull();
    expect(p.name.length).toBeLessThanOrEqual(24);
    expect(p.name).not.toMatch(/[\u0000‮]/);
  });
  it.each([
    ['null', null],
    ['string', 'hello'],
    ['array', [1, 2]],
    ['wrong version', { ...ok, v: 2 }],
    ['bad role', { ...ok, role: 'admin' }],
    ['bad cid', { ...ok, cid: '../x' }],
    ['moves not array', { ...ok, moves: 'e2e4' }],
    ['bad uci', { ...ok, moves: ['e2e4', 'e7e9'] }],
    ['object move', { ...ok, moves: [{ toString: 'x' }] }],
    ['too many moves', { ...ok, moves: Array(601).fill('e2e4') }],
    ['oversized', { ...ok, junk: 'x'.repeat(MAX_PRESENCE_BYTES) }],
    ['negative seq', { ...ok, seq: -1 }],
    ['float game', { ...ok, game: 1.5 }],
  ])('rejects %s', (_n, value) => {
    expect(parsePresence(value)).toBeNull();
  });
  it('drops bad optional fields instead of failing', () => {
    const p = parsePresence({ ...ok, resign: 'yes', tc: { base: -5, inc: 0 }, clock: { rem: 'x' }, opp: 'Ä', __proto__: { role: 'host' } })!;
    expect(p.resign).toBeNull();
    expect(p.tc).toBeNull();
    expect(p.clock).toBeNull();
    expect(p.opp).toBeNull();
    expect(p.role).toBe('guest');
  });
});

describe('computeResult', () => {
  const none = { resign: null, flag: null, drawOffer: null, drawAccept: null };
  it('checkmate, resign, flag, agreement, ongoing', () => {
    expect(computeResult(['f2f3', 'e7e5', 'g2g4', 'd8h4'])).toMatchObject({ result: '0-1', reason: 'checkmate', winner: 'b' });
    expect(computeResult(['e2e4'], { ...none, resign: 1 })).toMatchObject({ result: '0-1', reason: 'resign' });
    expect(computeResult(['e2e4', 'e7e5'], none, { ...none, flag: 2 })).toMatchObject({ result: '1-0', reason: 'timeout' });
    expect(computeResult(['e2e4'], { ...none, drawOffer: 1 }, { ...none, drawAccept: 1 })).toMatchObject({ result: '1/2-1/2', reason: 'agreement' });
    expect(computeResult(['e2e4'], { ...none, drawOffer: 1 }, { ...none, drawOffer: 1 })).toMatchObject({ reason: 'agreement' });
    expect(computeResult(['e2e4', 'e7e5'], { ...none, drawOffer: 1 }, { ...none, drawAccept: 1 })).toBeNull(); // stale offer
    expect(computeResult(['e2e4'])).toBeNull();
    expect(computeResult(['e2e5'])).toBeNull();
  });
  it('timeout; earliest end wins', () => {
    expect(computeResult([], { ...none }, { ...none, flag: 0 })).toMatchObject({ result: '1-0', reason: 'timeout' });
    expect(computeResult(['e2e4'], { ...none, resign: 1 }, { ...none, resign: 1 })).toMatchObject({ result: '0-1' }); // tie → white first
    expect(computeResult(['e2e4', 'e7e5'], { ...none, flag: 2 }, { ...none, resign: 1 })).toMatchObject({ result: '1-0', reason: 'resign' });
  });
});

describe('OnlineGame — two clients over the fake hub', () => {
  it('roles, colours, names, statuses and «соперник подключился»', async () => {
    const { A, B, code } = await pair();
    expect(code).toMatch(/^[a-z0-9]{6}$/);
    const a = A.g.getState();
    const b = B.g.getState();
    expect([a.role, b.role]).toEqual(['host', 'guest']);
    expect([a.myColor, b.myColor]).toEqual(['w', 'b']);
    expect([a.status, b.status]).toEqual(['playing', 'playing']);
    expect(a.white).toBe('Аня');
    expect(a.black).toBe('Борис');
    expect(b.opponentName).toBe('Аня');
    expect(A.events.some((e) => e.type === 'opponentJoined' && (e.payload as { name: string }).name === 'Борис')).toBe(true);
    expect(A.events.filter((e) => e.type === 'status').map((e) => e.payload)).toEqual(['waiting', 'playing']);
  });

  it('host waits alone; random colour gives the guest the other one', async () => {
    const hub = new FakeRoomHub();
    const A = player(hub, 'a');
    const code = await A.g.create({ name: 'A', color: 'random' });
    await settle();
    expect(A.g.getState().status).toBe('waiting');
    expect(A.g.move('e2e4')).toBeNull(); // no opponent yet
    const B = player(hub, 'b');
    await B.g.join(code, 'B');
    await settle();
    expect(A.g.getState().myColor).not.toBe(B.g.getState().myColor);
    expect(B.g.getState().myColor).toMatch(/^[wb]$/);
  });

  it('full game to checkmate: both sides and a spectator agree', async () => {
    const { hub, A, B, code } = await pair({ latency: 30 });
    const S = player(hub, 's');
    await S.g.join(code, 'Зритель');
    await settle();
    expect(S.g.getState().role).toBe('spectator');
    expect(S.events.some((e) => e.type === 'role')).toBe(true);
    // spectator cannot move
    expect(S.g.move('e2e4')).toBeNull();
    expect(S.g.isMyTurn()).toBe(false);

    for (const m of ['e2e4', 'e7e5', 'f1c4', 'b8c6', 'd1h5', 'g8f6', 'h5f7']) await play(A, B, m);
    await settle();
    for (const p of [A, B, S]) {
      const st = p.g.getState();
      expect(st.moves).toEqual(['e2e4', 'e7e5', 'f1c4', 'b8c6', 'd1h5', 'g8f6', 'h5f7']);
      expect(st.result).toMatchObject({ result: '1-0', reason: 'checkmate' });
      expect(st.status).toBe('over');
      expect(p.events.filter((e) => e.type === 'gameover')).toHaveLength(1);
    }
    expect(S.g.getState().white).toBe('Аня');
    expect(S.g.getState().black).toBe('Борис');
    expect(A.g.getState().spectators).toBe(1);
    // move events: opponent's moves are reported with SAN
    const bMoves = B.events.filter((e) => e.type === 'move').map((e) => e.payload as { san: string; by: string });
    expect(bMoves.at(-1)).toMatchObject({ san: 'Qxf7#', by: 'opponent' });
    expect(A.g.move('a2a3')).toBeNull(); // over
  });

  it('not your turn / illegal moves are refused locally', async () => {
    const { A, B } = await pair();
    expect(B.g.move('e7e5')).toBeNull();
    expect(A.g.move('e2e5')).toBeNull();
    expect(A.g.move('zz')).toBeNull();
    expect(A.g.move({ from: 'e2', to: 'e4' })).toBe('e4');
    expect(A.g.move('d2d4')).toBeNull();
  });

  it('promotion is carried in UCI', async () => {
    const { A, B } = await pair();
    for (const m of ['h2h4', 'g7g5', 'h4g5', 'f8g7', 'g5g6', 'g8f6', 'g6h7', 'f6g8']) await play(A, B, m);
    await play(A, B, 'h7g8q');
    await settle();
    expect(B.g.getState().moves.at(-1)).toBe('h7g8q');
    expect(B.g.chess().get('g8')).toMatchObject({ type: 'q', color: 'w' });
  });

  it('forged and garbage presence is ignored', async () => {
    const { hub, A, B, code } = await pair();
    await play(A, B, 'e2e4');
    await settle();
    const guestCid = (JSON.parse(B.store.get('online.v1')!) as { cid: string }).cid;
    const evil = hub.client('evil');
    const room = await evil.join(roomName(code));
    // 1. impersonate the guest and play a white move for the host
    room.presence(raw({ cid: guestCid, sid: 'evilsid1', seq: 999, moves: ['e2e4', 'e7e5', 'g1f3'] }));
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4']);
    // 2. impersonated guest with an illegal move
    room.presence(raw({ cid: guestCid, sid: 'evilsid1', seq: 1000, moves: ['e2e4', 'e7e4'] }));
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4']);
    // 3. a diverging list (rewriting the host's move)
    room.presence(raw({ cid: guestCid, sid: 'evilsid1', seq: 1001, moves: ['d2d4', 'd7d5'] }));
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4']);
    // 4. a fake second host tries to feed the guest
    room.presence(raw({ cid: 'fakehost1', sid: 'fakehostsid', role: 'host', c0: 'b', opp: guestCid, moves: ['e2e4', 'e7e5', 'd2d4'] }));
    await settle();
    expect(B.g.getState().moves).toEqual(['e2e4']);
    expect(B.g.getState().myColor).toBe('b');
    // 5. garbage of every kind
    for (const junk of [null, 42, 'x', [], { v: 1 }, { v: 1, role: 'host', cid: 'q'.repeat(30) }, { v: 1, moves: Array(5000).fill('e2e4') }])
      room.presence(junk as unknown as Record<string, unknown>);
    await settle();
    // the real game is unaffected and continues
    await play(A, B, 'e7e5');
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    expect(B.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    expect(A.g.getState().result).toBeNull();
  });

  it('a forged resign from a stranger does not end the game', async () => {
    const { hub, A, code } = await pair();
    const evil = hub.client('evil');
    const room = await evil.join(roomName(code));
    room.presence(raw({ cid: 'stranger1', resign: 0, role: 'guest' }));
    await settle();
    expect(A.g.getState().result).toBeNull();
  });

  it('a third player becomes a spectator even if the guest is away', async () => {
    const { hub, A, B, code } = await pair();
    B.client.disconnect();
    await settle(6000);
    const C = player(hub, 'c');
    await C.g.join(code, 'Третий');
    await settle();
    expect(C.g.getState().role).toBe('spectator');
    expect(C.g.move('e7e5')).toBeNull();
    B.client.reconnect();
    await settle();
    await play(A, B, 'e2e4');
    await settle();
    expect(C.g.getState().moves).toEqual(['e2e4']);
  });

  it('two guests joining at the same moment: exactly one plays', async () => {
    const hub = new FakeRoomHub({ latency: 50 });
    const A = player(hub, 'a');
    const code = await A.g.create({ name: 'A', color: 'w' });
    await settle();
    const B = player(hub, 'b');
    const C = player(hub, 'c');
    await Promise.all([B.g.join(code, 'B'), C.g.join(code, 'C')]);
    await settle(1000);
    const roles = [B.g.getState().role, C.g.getState().role].sort();
    expect(roles).toEqual(['guest', 'spectator']);
    const guest = B.g.getState().role === 'guest' ? B : C;
    await play(A, guest, 'e2e4');
    await play(A, guest, 'c7c5');
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4', 'c7c5']);
  });

  it('simultaneous updates: move and resign at the same time end identically on both sides', async () => {
    const { A, B } = await pair({ latency: 100 });
    A.g.move('e2e4');
    B.g.resign();
    await settle(1000);
    const ra = A.g.getState().result;
    const rb = B.g.getState().result;
    expect(ra).toMatchObject({ result: '1-0', reason: 'resign' });
    expect(rb).toEqual(ra);
  });

  it('simultaneous draw offers are an agreement', async () => {
    const { A, B } = await pair({ latency: 100 });
    A.g.offerDraw();
    B.g.offerDraw();
    await settle(1000);
    expect(A.g.getState().result).toMatchObject({ reason: 'agreement', result: '1/2-1/2' });
    expect(B.g.getState().result).toMatchObject({ reason: 'agreement' });
  });

  it('dropped and reordered updates recover (absolute state + heartbeat)', async () => {
    let s = 1;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    const { hub, A, B } = await pair({ latency: () => Math.floor(rnd() * 400), dropRate: 0.5, random: rnd });
    const line = longGame(40, 3);
    for (const m of line) await play(A, B, m);
    await settle(8000);
    expect(hub.dropped).toBeGreaterThan(10);
    expect(A.g.getState().moves).toEqual(line);
    expect(B.g.getState().moves).toEqual(line);
  });

  it('disconnect → «соперник отключился» after ~5 s; reconnect continues the game', async () => {
    const { A, B } = await pair();
    await play(A, B, 'e2e4');
    await settle();
    B.client.disconnect();
    await settle(1000);
    expect(B.g.getState().status).toBe('offline');
    expect(A.g.getState().status).toBe('playing'); // grace period
    await settle(5000);
    expect(A.g.getState().status).toBe('opponent-away');
    expect(A.events.some((e) => e.type === 'opponentLeft')).toBe(true);
    // B moves while offline: kept locally, delivered after reconnect
    expect(B.g.move('e7e5')).toBe('e5');
    await settle(1000);
    expect(A.g.getState().moves).toEqual(['e2e4']);
    B.client.reconnect();
    await settle(1000);
    expect(A.g.getState().status).toBe('playing');
    expect(A.events.some((e) => e.type === 'opponentReturned')).toBe(true);
    expect(A.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    await play(A, B, 'g1f3');
    await settle();
    expect(B.g.getState().moves).toEqual(['e2e4', 'e7e5', 'g1f3']);
  });

  it('reload: rejoining with the same code restores role, colour and moves from localStorage', async () => {
    const { hub, A, B, code } = await pair({}, { color: 'b' });
    await play(B, A, 'e2e4'); // B is white now
    await play(B, A, 'e7e5');
    await settle();
    // the host reloads the page
    A.g.leave();
    await settle(6000);
    expect(B.g.getState().status).toBe('opponent-away');
    // B moves while the host is gone
    expect(B.g.move('g1f3')).toBe('Nf3');
    const A2 = player(hub, 'a2', A.store);
    await A2.g.join(code, '');
    await settle(1000);
    const st = A2.g.getState();
    expect(st.role).toBe('host');
    expect(st.myColor).toBe('b');
    expect(st.myName).toBe('Аня');
    expect(st.moves).toEqual(['e2e4', 'e7e5', 'g1f3']);
    expect(B.g.getState().status).toBe('playing');
    await play(B, A2, 'b8c6');
    await settle();
    expect(B.g.getState().moves).toHaveLength(4);
  });

  it('guest reload after losing nothing but the tab', async () => {
    const { hub, A, B, code } = await pair();
    await play(A, B, 'd2d4');
    await settle();
    B.g.leave();
    const B2 = player(hub, 'b2', B.store);
    await B2.g.join(code, 'Борис');
    await settle(1000);
    expect(B2.g.getState()).toMatchObject({ role: 'guest', myColor: 'b', moves: ['d2d4'] });
    await play(A, B2, 'd7d5');
    await settle();
    expect(A.g.getState().moves).toEqual(['d2d4', 'd7d5']);
  });

  it('resign', async () => {
    const { A, B } = await pair();
    await play(A, B, 'e2e4');
    A.g.resign();
    await settle();
    expect(A.g.getState().result).toMatchObject({ result: '0-1', reason: 'resign', winner: 'b' });
    expect(B.g.getState().result).toMatchObject({ result: '0-1', reason: 'resign' });
    expect(B.g.move('e7e5')).toBeNull();
  });

  it('draw offer: decline, then accept', async () => {
    const { A, B } = await pair();
    await play(A, B, 'e2e4');
    await settle();
    B.g.offerDraw();
    await settle();
    expect(A.events.filter((e) => e.type === 'drawOffered')).toHaveLength(1);
    expect(A.g.getState().drawOffer).toBe('opponent');
    expect(B.g.getState().drawOffer).toBe('me');
    A.g.declineDraw();
    await settle();
    expect(B.events.some((e) => e.type === 'drawDeclined')).toBe(true);
    expect(B.g.getState().drawOffer).toBeNull();
    expect(A.g.getState().drawOffer).toBeNull();
    expect(A.g.getState().result).toBeNull();
    // offer goes stale after a move
    await play(A, B, 'e7e5');
    A.g.offerDraw();
    await settle();
    await play(A, B, 'g1f3'); // A moves on: B can no longer accept the old offer
    await settle();
    B.g.acceptDraw();
    await settle();
    expect(B.g.getState().result).toBeNull();
    // a fresh offer accepted
    B.g.offerDraw();
    await settle();
    A.g.acceptDraw();
    await settle();
    expect(A.g.getState().result).toMatchObject({ result: '1/2-1/2', reason: 'agreement' });
    expect(B.g.getState().result).toMatchObject({ result: '1/2-1/2', reason: 'agreement' });
  });

  it('rematch swaps colours and starts from scratch (spectator follows)', async () => {
    const { hub, A, B, code } = await pair();
    const S = player(hub, 's');
    await S.g.join(code, 'S');
    await settle();
    await play(A, B, 'e2e4');
    B.g.resign();
    await settle();
    expect(A.g.getState().result).not.toBeNull();
    A.g.requestRematch();
    await settle();
    expect(B.events.some((e) => e.type === 'rematchOffered')).toBe(true);
    expect(B.g.getState().rematch).toEqual({ me: false, opponent: true });
    B.g.requestRematch();
    await settle();
    for (const p of [A, B]) {
      const st = p.g.getState();
      expect(st.game).toBe(1);
      expect(st.moves).toEqual([]);
      expect(st.result).toBeNull();
      expect(st.status).toBe('playing');
    }
    expect(A.g.getState().myColor).toBe('b');
    expect(B.g.getState().myColor).toBe('w');
    expect(A.g.move('e2e4')).toBeNull();
    await play(B, A, 'e2e4');
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4']);
    expect(S.g.getState().moves).toEqual(['e2e4']);
    expect(S.g.getState().white).toBe('Борис');
    expect(S.g.getState().result).toBeNull();
    // the finished first game's resign does not leak into game 2
    expect(A.g.getState().result).toBeNull();
  });

  it('simultaneous rematch requests', async () => {
    const { A, B } = await pair({ latency: 80 });
    A.g.resign();
    await settle();
    A.g.requestRematch();
    B.g.requestRematch();
    await settle(1000);
    expect(A.g.getState()).toMatchObject({ game: 1, myColor: 'b', result: null });
    expect(B.g.getState()).toMatchObject({ game: 1, myColor: 'w', result: null });
  });

  it('clocks: increment, opponent sees published time, flag on own clock only', async () => {
    const { A, B } = await pair({}, { timeControl: { base: 10_000, inc: 1_000 } });
    expect(B.g.getState().clock?.tc).toEqual({ base: 10_000, inc: 1_000 });
    await play(A, B, 'e2e4');
    await play(A, B, 'e7e5');
    await settle(100);
    // clocks start after both first moves
    let c = A.g.clocks()!;
    expect(c.running).toBe('w');
    await settle(3000);
    expect(A.g.clocks()!.w).toBeLessThanOrEqual(10_000 - 2900);
    expect(B.g.clocks()!.w).toBeLessThanOrEqual(10_000 - 2900); // estimated on the other side too
    await play(A, B, 'g1f3');
    await settle(100);
    c = B.g.clocks()!;
    expect(c.running).toBe('b');
    expect(c.w).toBeGreaterThan(7_000); // 10 − ~3 + 1 inc
    expect(c.w).toBeLessThan(9_000);
    // black thinks too long → black's own client flags
    await settle(12_000);
    expect(B.g.getState().result).toMatchObject({ result: '1-0', reason: 'timeout' });
    await settle();
    expect(A.g.getState().result).toMatchObject({ result: '1-0', reason: 'timeout' });
    expect(B.g.move('b8c6')).toBeNull();
  });

  it('a player that is out of time cannot move (flags instead)', async () => {
    const { A, B } = await pair({}, { timeControl: { base: 5_000, inc: 0 } });
    await play(A, B, 'e2e4');
    await play(A, B, 'e7e5');
    // A's tick flags at 5 s
    await settle(6_000);
    expect(A.g.getState().result).toMatchObject({ reason: 'timeout', result: '0-1' });
    expect(A.g.move('g1f3')).toBeNull();
  });

  it('presence stays < 4 KiB for a 300-ply game; the whole game syncs', async () => {
    const { hub, A, B, code } = await pair();
    const line = longGame(300, 11);
    for (const m of line) await play(A, B, m);
    await settle();
    expect(A.g.getState().moves).toEqual(line);
    expect(B.g.getState().moves).toEqual(line);
    expect(A.g.presenceSize()).toBeLessThan(4096);
    expect(B.g.presenceSize()).toBeLessThan(4096);
    for (const m of hub.members(roomName(code))) expect(JSON.stringify(m.presence).length).toBeLessThan(4096);
    // a legal game is still a legal game
    const c = new Chess();
    for (const m of line) c.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
    expect(c.fen()).toBe(A.g.fen());
  }, 30_000);

  it('join with an invalid code throws a Russian error; transport errors propagate', async () => {
    const hub = new FakeRoomHub();
    const g = new OnlineGame(hub.client('x'));
    await expect(g.join('ab', 'x')).rejects.toThrow('Неверный код партии');
    const bad = hub.client('y');
    bad.failJoin = true;
    const g2 = new OnlineGame(bad);
    await expect(g2.create({ name: 'x' })).rejects.toThrow();
    expect(g2.getState().status).toBe('offline');
  });

  it('leave stops timers and publishing', async () => {
    const { hub, A, code } = await pair();
    A.g.leave();
    await settle(3000);
    expect(hub.members(roomName(code))).toHaveLength(1);
    expect(A.g.getState().status).toBe('left');
    expect(vi.getTimerCount()).toBeGreaterThan(0); // B still running
  });
});

describe('FakeRoomHub', () => {
  it('validates room names, delivers presence, forgets on leave and disconnect', async () => {
    const hub = new FakeRoomHub({ latency: 10 });
    const a = hub.client('a');
    const b = hub.client('b');
    await expect(a.join('Bad Name')).rejects.toThrow();
    const ra = await a.join('g-test01');
    const rb = await b.join('g-test01');
    let fired = 0;
    rb.onPeers(() => fired++);
    ra.presence({ x: 1 });
    ra.presence({ y: 2 }); // patch merges
    await settle(50);
    expect(rb.peers().find((p) => !p.isMe)?.presence).toEqual({ x: 1, y: 2 });
    expect(fired).toBeGreaterThan(0);
    a.disconnect();
    expect(ra.connected()).toBe(false);
    await settle(50);
    expect(rb.peers().filter((p) => !p.isMe)).toHaveLength(0);
    a.reconnect();
    await settle(50);
    expect(rb.peers().find((p) => !p.isMe)?.presence).toBeNull(); // server forgot the presence
    ra.leave();
    await settle(50);
    expect(rb.peers()).toHaveLength(1);
  });
});
