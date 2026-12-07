/**
 * chess-programmer, round 2 fixes — identity model (platform-stamped `by` / `peer` + seat hash chain),
 * compact move encoding, result precedence (BUG-012), persistence / live-only gameover (BUG-014/020),
 * time claims (BUG-016), names (BUG-018).
 */
import { Chess } from 'chess.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanName,
  computeResult,
  decodeMoves,
  encodeMoves,
  graphemesFallback,
  MAX_PLIES,
  OnlineGame,
  parsePresence,
  roomName,
  savedOnlineGames,
  utf8Bytes,
  wirePresence,
  type OnlineEvents,
  type Presence,
} from '../src/core/online.ts';
import { FakeRoomHub, type FakeHubOptions, type FakeRoomClient } from '../src/core/room-fake.ts';
import { CHAIN_LEN, chainLink, isLaterLink, newSecret, sha256 } from '../src/core/seat.ts';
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
function player(hub: FakeRoomHub, label: string, store = createMemoryStore(), user: string | null = null): Player {
  const client = hub.client(label, { user });
  const g = new OnlineGame(client, { store });
  const events: Player['events'] = [];
  for (const t of ['move', 'gameover', 'resultChanged', 'superseded', 'role'] as const) g.on(t, (payload) => events.push({ type: t, payload }));
  return { g, client, store, events };
}
async function pair(hubOpts: FakeHubOptions = {}, createOpts: Partial<Parameters<OnlineGame['create']>[0]> = {}, users: [string | null, string | null] = [null, null]) {
  const hub = new FakeRoomHub(hubOpts);
  const A = player(hub, 'a', createMemoryStore(), users[0]);
  const B = player(hub, 'b', createMemoryStore(), users[1]);
  const code = await A.g.create({ name: 'Аня', color: 'w', ...createOpts });
  await B.g.join(code, 'Борис');
  await settle();
  return { hub, A, B, code };
}
async function play(white: Player, black: Player, uci: string) {
  const ply = Math.max(white.g.getState().moves.length, black.g.getState().moves.length);
  const mover = ply % 2 === 0 ? white : black;
  for (let waited = 0; !mover.g.isMyTurn(); waited += 100) {
    if (waited > 20000) throw new Error(`not the mover's turn at ply ${ply}`);
    await settle(100);
  }
  const san = mover.g.move(uci);
  if (!san) throw new Error(`move ${uci} refused`);
  return san;
}
/** what a peer published (wire form), as every room member can see it */
const published = (hub: FakeRoomHub, code: string, client: FakeRoomClient) =>
  hub.members(roomName(code)).find((m) => m.peer === client.peerId)!.presence as Record<string, unknown>;
const count = (p: Player, t: keyof OnlineEvents) => p.events.filter((e) => e.type === t).length;

// ---------------------------------------------------------------------------------------------

describe('seat chain (seat.ts)', () => {
  it('sha256 matches WebCrypto', async () => {
    const hex = (b: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
    for (const len of [0, 1, 16, 55, 56, 63, 64, 65, 200]) {
      const msg = new Uint8Array(len).map((_, i) => (i * 37 + len) & 255);
      expect(hex(sha256(msg))).toBe(hex(await globalThis.crypto.subtle.digest('SHA-256', msg)));
    }
  });
  it('only later links verify; copies and forgeries do not', () => {
    const s = newSecret();
    const l0 = chainLink(s, 0);
    const l3 = chainLink(s, 3);
    expect(isLaterLink(0, l0, 3, l3)).toBe(true);
    expect(isLaterLink(0, l0, 1, chainLink(s, 1))).toBe(true);
    expect(isLaterLink(0, l0, 0, l0)).toBe(false); // a copy proves nothing
    expect(isLaterLink(3, l3, 3, l3)).toBe(false);
    expect(isLaterLink(3, l3, 1, chainLink(s, 1))).toBe(false); // older link
    expect(isLaterLink(0, l0, 3, chainLink(newSecret(), 3))).toBe(false); // other secret
    expect(isLaterLink(0, l0, CHAIN_LEN, l3)).toBe(false);
    expect(isLaterLink(0, l0, 2, 'zz')).toBe(false);
  });
});

describe('compact moves (BUG-017)', () => {
  it('round-trips moves and promotions; rejects garbage', () => {
    const line = [...longGame(41, 3), 'e7e8q', 'a2a1n', 'h7h8r', 'b2b1b'];
    for (let n = 0; n <= line.length; n++) expect(decodeMoves(encodeMoves(line.slice(0, n)))).toEqual(line.slice(0, n));
    for (const bad of ['A', 'AAAAA', '!!!', 'AA==', 'ЖЖ']) expect(decodeMoves(bad)).toBeNull();
    expect(decodeMoves('AAA')).toBeNull(); // a1a1
    expect(decodeMoves('_wA')).toBeNull(); // promotion code > 4
  });
  it.each([600, 1000])('worst-case presence at %i plies is ≤ 4 KiB in UTF-8 and parses back', (plies) => {
    const moves = Array.from({ length: plies }, (_, i) => (i % 3 === 0 ? 'g7g8q' : i % 2 ? 'e2e4' : 'h1a8'));
    const p: Presence = {
      v: 1,
      role: 'guest',
      cid: 'z'.repeat(24),
      sid: 'y'.repeat(24),
      since: T0 * 10,
      name: cleanName('😈'.repeat(40)),
      game: 99999,
      c0: 'w',
      color: 'b',
      moves,
      seq: 9_999_999,
      hb: 9_999_999,
      tc: { base: 6 * 3600_000, inc: 600_000 },
      opp: 'x'.repeat(24),
      oid: 'p:' + 'q'.repeat(40),
      ki: CHAIN_LEN - 1,
      kv: 'f'.repeat(32),
      resign: plies,
      flag: plies,
      claim: plies,
      drawOffer: plies,
      drawAccept: plies,
      drawDecline: plies,
      rematch: 99999,
      clock: { rem: -999_999_999, ply: plies },
    };
    expect(p.name).toBe('😈'.repeat(24));
    const wire = wirePresence(p);
    const bytes = utf8Bytes(JSON.stringify(wire));
    expect(bytes).toBeLessThanOrEqual(4096);
    expect(parsePresence(wire)?.moves).toEqual(moves);
  });
  it('a real 600-ply game: presence < 4 KiB, both sides agree', async () => {
    const { hub, A, B, code } = await pair();
    const line = longGame(600, 3);
    for (const m of line) await play(A, B, m);
    await settle();
    expect(B.g.getState().moves).toEqual(line);
    expect(A.g.getState().moves).toEqual(line);
    for (const m of hub.members(roomName(code))) expect(utf8Bytes(JSON.stringify(m.presence))).toBeLessThan(4096);
    expect(A.g.presenceSize()).toBeLessThan(2400);
  }, 120_000);
  it('the protocol ends the game as a draw at MAX_PLIES', () => {
    expect(MAX_PLIES).toBe(1000);
    expect(parsePresence({ v: 1, role: 'guest', cid: 'abcd', sid: 'abcd', since: 1, seq: 1, game: 0, mv: encodeMoves(Array(MAX_PLIES + 1).fill('e2e4')) })).toBeNull();
  });
});

describe('identity: platform user id (`by`)', () => {
  it('a reloaded player with the same user id is accepted even without its seat secret', async () => {
    const { hub, A, B, code } = await pair({}, {}, ['ua', 'ub']);
    await play(A, B, 'e2e4');
    await settle();
    B.g.leave();
    // the seat secret is lost (e.g. storage cleared by the browser for this key) — by alone is enough
    const all = JSON.parse(B.store.get('online.v1')!);
    all.games[0].secret = undefined;
    B.store.set('online.v1', JSON.stringify(all));
    const B2 = player(hub, 'b2', B.store, 'ub');
    await B2.g.join(code, '');
    await settle(1000);
    await play(A, B2, 'e7e5');
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4', 'e7e5']);
  });
  it('another user copying the whole presence (including the chain link) is ignored', async () => {
    const { hub, A, B, code } = await pair({}, {}, ['ua', 'ub']);
    await play(A, B, 'e2e4');
    await settle();
    const real = published(hub, code, B.client);
    B.client.disconnect();
    await settle(1000);
    const evil = hub.client('evil', { user: 'ue' });
    const room = await evil.join(roomName(code));
    room.presence({ ...real, seq: Number(real.seq) + 1, resign: 1 });
    await settle();
    room.presence({ ...real, seq: Number(real.seq) + 2, moves: ['e2e4', 'f7f6'] });
    await settle();
    expect(A.g.getState().result).toBeNull();
    expect(A.g.getState().moves).toEqual(['e2e4']);
    B.client.reconnect();
    await settle(1000);
    await play(A, B, 'e7e5');
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4', 'e7e5']);
  });
});

describe('identity: document (`peer`) + seat chain when `by` is null', () => {
  it('a reload reclaims the seat; a copy of the new link right after it does not', async () => {
    const { hub, A, B, code } = await pair();
    await play(A, B, 'e2e4');
    await settle();
    B.g.leave();
    const B2 = player(hub, 'b2', B.store);
    await B2.g.join(code, '');
    await settle(1000);
    const real = published(hub, code, B2.client);
    expect(real.ki).toBe(1);
    const evil = hub.client('evil');
    const room = await evil.join(roomName(code));
    room.presence({ ...real, sid: 'evilsid9', resign: 1, moves: ['e2e4', 'a7a6'] });
    await settle(2000);
    expect(A.g.getState().result).toBeNull();
    expect(A.g.getState().moves).toEqual(['e2e4']);
    await play(A, B2, 'e7e5');
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4', 'e7e5']);
  });
  it('host offline while the guest reloads and an attacker copies the new link: the real guest wins the tie', async () => {
    const { hub, A, B, code } = await pair();
    await play(A, B, 'e2e4');
    await settle();
    A.client.disconnect();
    B.g.leave();
    const B2 = player(hub, 'b2', B.store);
    await B2.g.join(code, '');
    await settle(500);
    const real = published(hub, code, B2.client);
    const evil = hub.client('evil');
    const room = await evil.join(roomName(code));
    room.presence({ ...real, sid: 'evilsid8', moves: ['e2e4', 'a7a6'] });
    await settle(500);
    A.client.reconnect();
    await settle(4000); // B2 sees its link copied → publishes the next one → A binds B2
    expect(Number(published(hub, code, B2.client).ki)).toBeGreaterThan(Number(real.ki));
    expect(A.g.getState().moves).toEqual(['e2e4']);
    await play(A, B2, 'e7e5');
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4', 'e7e5']);
  });
  it('the same player opening the game in a second tab: the older tab stops (superseded)', async () => {
    const { hub, A, B, code } = await pair();
    await play(A, B, 'e2e4');
    await settle();
    const B2 = player(hub, 'b2', B.store);
    await B2.g.join(code, '');
    await settle(1000);
    expect(count(B, 'superseded')).toBe(1);
    expect(B.g.getState().status).toBe('left');
    expect(B.g.move('e7e5')).toBeNull();
    await play(A, B2, 'e7e5');
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4', 'e7e5']);
  });
  it('both players reload while the other is away; both reclaim', async () => {
    const { hub, A, B, code } = await pair();
    await play(A, B, 'd2d4');
    await settle();
    B.g.leave();
    await settle(500);
    A.g.leave();
    await settle(500);
    const B2 = player(hub, 'b2', B.store);
    await B2.g.join(code, '');
    await settle(3000);
    B2.g.leave();
    const A2 = player(hub, 'a2', A.store);
    await A2.g.join(code, '');
    await settle(500);
    const B3 = player(hub, 'b3', B.store);
    await B3.g.join(code, '');
    await settle(1000);
    await play(A2, B3, 'd7d5');
    await settle();
    expect(A2.g.getState().moves).toEqual(['d2d4', 'd7d5']);
  });
});

describe('result precedence (BUG-012)', () => {
  it('computeResult: earliest ply wins; agreement only while the offerer alone moved; claims', () => {
    const none = { resign: null, flag: null, drawOffer: null, drawAccept: null };
    // offer at 2 (white to move), accept at 2, white's move 3 in flight → draw at 2
    expect(computeResult(['e2e4', 'e7e5', 'g1f3'], { ...none, drawOffer: 2 }, { ...none, drawAccept: 2 })).toMatchObject({ reason: 'agreement', ply: 2 });
    // … but if black (the acceptor) has moved after 2 the agreement is void
    expect(computeResult(['e2e4', 'e7e5', 'g1f3', 'b8c6'], { ...none, drawOffer: 2 }, { ...none, drawAccept: 2 })).toBeNull();
    // time claim by white at 3 (black to move) → 1-0; a claim on one's own move is ignored
    expect(computeResult(['e2e4', 'e7e5', 'g1f3'], { ...none, claim: 3 })).toMatchObject({ result: '1-0', reason: 'timeout', ply: 3 });
    expect(computeResult(['e2e4', 'e7e5'], { ...none, claim: 2 })).toBeNull();
  });
  it('a time claim by a side that has only its king is a draw', () => {
    const none = { resign: null, flag: null, drawOffer: null, drawAccept: null };
    const pos = new Chess('4k3/8/8/8/8/8/r7/4K3 b - - 0 2'); // White (the claimant) has a lone king
    expect(computeResult(['e2e4', 'e7e5', 'g1f3'], { ...none, claim: 3 }, none, pos)).toMatchObject({ result: '1/2-1/2', reason: 'timeout' });
  });
  it('draw accepted while the offerer delivers mate: both end drawn at the offer ply', async () => {
    const { A, B } = await pair({ latency: 100 });
    for (const m of ['e2e4', 'e7e5', 'f1c4', 'b8c6', 'd1h5', 'g8f6']) await play(A, B, m);
    await settle(500);
    A.g.offerDraw();
    await settle(500);
    B.g.acceptDraw();
    expect(A.g.move('h5f7')).toBe('Qxf7#');
    expect(A.g.getState().result).toMatchObject({ reason: 'checkmate' });
    await settle(2000);
    expect(A.g.getState().result).toEqual({ result: '1/2-1/2', reason: 'agreement' });
    expect(B.g.getState().result).toEqual({ result: '1/2-1/2', reason: 'agreement' });
    expect(A.g.getState().moves).toHaveLength(6);
    expect(B.g.getState().moves).toHaveLength(6);
    expect(count(A, 'gameover')).toBe(1);
    expect(count(A, 'resultChanged')).toBe(1);
    expect(count(B, 'gameover')).toBe(1);
  });
});

describe('persistence and live-only gameover (BUG-014/015/020)', () => {
  it('a finished game re-opened from storage is over and emits no gameover', async () => {
    const { hub, A, B, code } = await pair();
    for (const m of ['f2f3', 'e7e5', 'g2g4', 'd8h4']) await play(A, B, m);
    await settle();
    expect(count(A, 'gameover')).toBe(1);
    A.g.leave();
    B.g.leave();
    const A2 = player(hub, 'a2', A.store);
    await A2.g.join(code, '');
    await settle(1000);
    expect(A2.g.getState()).toMatchObject({ status: 'over', result: { reason: 'checkmate', winner: 'b' } });
    expect(count(A2, 'gameover')).toBe(0);
    expect(savedOnlineGames(A2.store)[0].over).toBe(true);
  });
  it('a spectator who arrives after the end hears nothing', async () => {
    const { hub, A, B, code } = await pair();
    await play(A, B, 'e2e4');
    B.g.resign();
    await settle();
    const S = player(hub, 's');
    await S.g.join(code, 'S');
    await settle(1000);
    expect(S.g.getState().result).toMatchObject({ reason: 'resign', winner: 'w' });
    expect(count(S, 'gameover')).toBe(0);
  });
  it('the opponent’s clock keeps running after a reload while the opponent is away; then the win on time', async () => {
    const { hub, A, B, code } = await pair({}, { timeControl: { base: 20_000, inc: 0 } });
    await play(A, B, 'e2e4');
    await play(A, B, 'e7e5');
    await settle(1000);
    await play(A, B, 'g1f3');
    await settle(3000); // Black thinks 3 s and publishes nothing
    B.g.leave();
    A.g.leave();
    const A2 = player(hub, 'a2', A.store);
    await A2.g.join(code, '');
    await settle(1000);
    const c1 = A2.g.clocks()!;
    expect(c1.running).toBe('b');
    expect(c1.b).toBeLessThan(17_000);
    expect(c1.b).toBeGreaterThan(15_000);
    await settle(20_000);
    expect(A2.g.getState().result).toMatchObject({ result: '1-0', reason: 'timeout' });
    expect(count(A2, 'gameover')).toBe(1);
    expect(A2.g.clocks()!.b).toBeLessThanOrEqual(-1000); // frozen at the claim
  });
});

describe('cleanName (BUG-018)', () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  it.each([
    ['Intl.Segmenter', undefined],
    ['fallback', graphemesFallback],
  ] as const)('%s: emoji, ZWJ families, combining marks are never split; format chars stripped', (_n, split) => {
    expect(lone.test(cleanName('a'.repeat(23) + '😈😈', split))).toBe(false);
    expect(cleanName('a'.repeat(23) + '😈😈', split)).toBe('a'.repeat(23) + '😈');
    expect(cleanName('Ан\u2028я\u200B\u2066\uFEFF', split)).toBe('Аня');
    expect(cleanName('  Ан   я\u00A0\u3000 ', split)).toBe('Ан я');
    const zalgo = 'e' + '́'.repeat(200);
    const z = cleanName(zalgo + 'x', split);
    expect(z.length).toBeLessThanOrEqual(48);
    expect(cleanName('👍🏽'.repeat(30), split)).toBe('👍🏽'.repeat(12)); // 4 units each → 48 units
  });
});
