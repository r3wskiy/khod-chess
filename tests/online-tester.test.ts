/**
 * chess-tester, round 2 — adversarial / race / clock / persistence tests for the online core.
 * Tests named «BUG-0NN …» fail until the bug is fixed (see BUGS.md); the rest are regression checks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OnlineGame,
  cleanName,
  parsePresence,
  roomName,
  savedOnlineGames,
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
async function play(white: Player, black: Player, uci: string, maxWaitMs = 20000) {
  const ply = Math.max(white.g.getState().moves.length, black.g.getState().moves.length);
  const mover = ply % 2 === 0 ? white : black;
  let waited = 0;
  while (!mover.g.isMyTurn()) {
    if (waited > maxWaitMs) throw new Error(`not ${mover === white ? 'white' : 'black'}'s turn at ply ${ply}`);
    await settle(100);
    waited += 100;
  }
  const san = mover.g.move(uci);
  if (!san) throw new Error(`move ${uci} refused`);
  return san;
}
const cidOf = (p: Player) => (JSON.parse(p.store.get('online.v1')!) as { cid: string }).cid;
const ownPresence = (hub: FakeRoomHub, code: string, cid: string) =>
  hub.members(roomName(code)).map((m) => m.presence as Presence).find((p) => p && p.cid === cid)!;
const bytes = (x: unknown) => new TextEncoder().encode(JSON.stringify(x)).length;
const gameovers = (p: Player) => p.events.filter((e) => e.type === 'gameover').length;

// ---------------------------------------------------------------------------------------------

describe('BUG-012 · draw accepted while the offerer moves → the two sides disagree', () => {
  it('BUG-012 offer, then move; the opponent accepts the offer at the same moment', async () => {
    const { A, B } = await pair({ latency: 100 });
    await play(A, B, 'e2e4');
    await play(A, B, 'e7e5');
    await settle(500);
    // White offers a draw on its own move (n = 2) …
    A.g.offerDraw();
    await settle(500);
    expect(B.g.getState().drawOffer).toBe('opponent');
    // … Black clicks «Принять» while White's move g1f3 is on the way
    B.g.acceptDraw();
    A.g.move('g1f3');
    await settle(3000);
    const ra = A.g.getState().result;
    const rb = B.g.getState().result;
    // Both sides must end in the same state: either both drawn or both still playing
    expect({ result: ra, moves: A.g.getState().moves.length }).toEqual({ result: rb, moves: B.g.getState().moves.length });
  });
});

describe('BUG-013 · a third peer can impersonate a player who is away (cid is self-declared)', () => {
  it('BUG-013 forged resign in the name of the disconnected guest ends the host’s game', async () => {
    const { hub, A, B, code } = await pair();
    await play(A, B, 'e2e4');
    await settle();
    const guestCid = cidOf(B);
    const real = ownPresence(hub, code, guestCid);
    B.client.disconnect(); // guest's Wi-Fi drops
    await settle(1000);
    const evil = hub.client('evil');
    const room = await evil.join(roomName(code));
    // copy everything the guest published (it is public) and add «I resign»
    room.presence({ ...real, sid: 'evilsid01', seq: real.seq + 1, resign: 1 } as unknown as Record<string, unknown>);
    await settle();
    expect(A.g.getState().result).toBeNull();
  });
  it('BUG-013 forged move in the name of the disconnected guest is played on the host’s board', async () => {
    const { hub, A, B, code } = await pair();
    await play(A, B, 'e2e4');
    await settle();
    const guestCid = cidOf(B);
    const real = ownPresence(hub, code, guestCid);
    B.client.disconnect();
    await settle(1000);
    const evil = hub.client('evil');
    const room = await evil.join(roomName(code));
    room.presence({ ...real, sid: 'evilsid02', seq: real.seq + 1, moves: ['e2e4', 'f7f6'] } as unknown as Record<string, unknown>);
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4']);
  });
});

describe('BUG-014 · the result of a finished online game is not persisted', () => {
  it('BUG-014 opponent resigned → saved record must be «over»', async () => {
    const { A, B } = await pair();
    await play(A, B, 'e2e4');
    B.g.resign();
    await settle();
    expect(A.g.getState().result).toMatchObject({ reason: 'resign', winner: 'w' });
    const rec = savedOnlineGames(A.store)[0];
    expect(rec.over).toBe(true); // otherwise Меню offers «Продолжить партию» for a finished game
  });
  it('BUG-014 draw by agreement → saved record must be «over» on both sides', async () => {
    const { A, B } = await pair();
    await play(A, B, 'e2e4');
    A.g.offerDraw();
    await settle();
    B.g.acceptDraw();
    await settle();
    expect(A.g.getState().result).toMatchObject({ reason: 'agreement' });
    expect(savedOnlineGames(A.store)[0].over).toBe(true);
    expect(savedOnlineGames(B.store)[0].over).toBe(true);
  });
  it('BUG-014 winner reloads after the loser left: the game is still over', async () => {
    const { hub, A, B, code } = await pair();
    await play(A, B, 'e2e4');
    B.g.resign();
    await settle();
    B.g.leave(); // the loser closes the tab
    A.g.leave(); // the winner reloads
    await settle(500);
    const A2 = player(hub, 'a2', A.store);
    await A2.g.join(code, '');
    await settle(1000);
    expect(A2.g.getState().result).toMatchObject({ reason: 'resign', winner: 'w' });
    expect(A2.g.getState().status).toBe('over');
  });
});

describe('BUG-015 · after a reload the opponent’s running clock is frozen', () => {
  it('BUG-015 host reloads on the guest’s turn: the guest’s clock must keep running', async () => {
    const { hub, A, B, code } = await pair({}, { timeControl: { base: 60_000, inc: 0 } });
    await play(A, B, 'e2e4');
    await play(A, B, 'e7e5');
    await play(A, B, 'g1f3'); // now Black (guest) thinks
    await settle(200);
    A.g.leave();
    const A2 = player(hub, 'a2', A.store);
    await A2.g.join(code, '');
    await settle(1000);
    const c1 = A2.g.clocks()!;
    expect(c1.running).toBe('b');
    await settle(5000);
    const c2 = A2.g.clocks()!;
    expect(c1.b - c2.b).toBeGreaterThanOrEqual(4500); // Black's clock ran ~5 s
  });
});

describe('BUG-016 · an opponent who leaves with time running never loses on time', () => {
  it('BUG-016 guest closes the tab on its move; its clock runs out; the host must get the win', async () => {
    const { A, B } = await pair({}, { timeControl: { base: 10_000, inc: 0 } });
    await play(A, B, 'e2e4');
    await play(A, B, 'e7e5');
    await play(A, B, 'g1f3');
    await settle(200);
    B.g.leave(); // rage-quit on its own turn
    await settle(15_000); // Black's 10 s are long gone
    expect(A.g.clocks()!.b).toBeLessThan(0);
    // the remaining player must be able to win (automatically or with a «claim» action); now the game hangs forever
    expect(A.g.getState().result).toMatchObject({ result: '1-0', reason: 'timeout' });
  });
});

describe('BUG-017 · long games: presence exceeds 4 KiB well before the 600-move limit', () => {
  it('BUG-017 a legal 560-ply game keeps the presence < 4 KiB (or the game refuses to grow)', async () => {
    const { hub, A, B, code } = await pair({}, {});
    const line = longGame(560, 5);
    for (const m of line) {
      try {
        await play(A, B, m, 2000);
      } catch {
        break; // refusing further moves with a message would be an acceptable fix
      }
    }
    await settle();
    const sizes = hub.members(roomName(code)).map((m) => bytes(m.presence));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(4096);
    // whatever was played must have reached the other side
    expect(B.g.getState().moves).toEqual(A.g.getState().moves);
  }, 60_000);
});

describe('BUG-018 · cleanName leaves invisible / direction-changing characters', () => {
  it.each([
    ['U+2028 line separator', 'Ан\u2028я'],
    ['U+2029 paragraph separator', 'Ан\u2029я'],
    ['U+061C Arabic letter mark', 'Ан\u061Cя'],
    ['U+FEFF zero width no-break space', 'Ан\uFEFFя'],
    ['U+2060 word joiner', 'Ан\u2060я'],
  ])('BUG-018 strips %s', (_n, input) => {
    expect(cleanName(input)).toBe('Аня');
  });
  it('BUG-018 truncation must not split a surrogate pair (lone surrogate in the name)', () => {
    const name = 'a'.repeat(23) + '😈';
    const out = cleanName(name);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out)).toBe(false);
  });
});

// ------------------------------------------------------------------ passing regression checks

describe('online core — adversarial regression (passing)', () => {
  it('HTML in names is kept as text (core does not escape; UI must use textContent), RLO stripped', () => {
    expect(cleanName('<img src=x onerror=alert(1)>')).toBe('<img src=x onerror=alert(1)>'.slice(0, 24));
    expect(cleanName('\u202Eadmin')).toBe('admin');
  });
  it('wrong types everywhere do not throw', () => {
    const base = { v: 1, role: 'guest', cid: 'abcd1234', sid: 'sid12345', since: 1, seq: 1, game: 0, moves: [] };
    const junk: unknown[] = [
      { ...base, name: 42 },
      { ...base, name: { toString: () => 'x' } },
      { ...base, moves: [null] },
      { ...base, clock: { rem: Infinity, ply: 1 } },
      { ...base, clock: { rem: NaN, ply: 1 } },
      { ...base, tc: { base: '600000', inc: 0 } },
      { ...base, game: 1e12 },
      { ...base, seq: 1.5 },
      { ...base, rematch: -1 },
    ];
    for (const j of junk) expect(() => parsePresence(j)).not.toThrow();
    // a cyclic object
    const cyc: Record<string, unknown> = { ...base };
    cyc.self = cyc;
    expect(parsePresence(cyc)).toBeNull();
  });
  it('a 300-ply presence is < 4 KiB in UTF-8 bytes even with a 24-letter Cyrillic name', async () => {
    const { hub, A, B, code } = await pair({}, { name: 'Ж'.repeat(40) });
    const line = longGame(300, 11);
    for (const m of line) await play(A, B, m);
    await settle();
    for (const m of hub.members(roomName(code))) expect(bytes(m.presence)).toBeLessThan(4096);
  }, 30_000);
  it('both players reload at the same time and the game continues', async () => {
    const { hub, A, B, code } = await pair();
    await play(A, B, 'e2e4');
    await play(A, B, 'c7c5');
    await settle();
    A.g.leave();
    B.g.leave();
    await settle(8000);
    const A2 = player(hub, 'a2', A.store);
    const B2 = player(hub, 'b2', B.store);
    await Promise.all([A2.g.join(code, ''), B2.g.join(code, '')]);
    await settle(1000);
    expect(A2.g.getState()).toMatchObject({ role: 'host', myColor: 'w', moves: ['e2e4', 'c7c5'], status: 'playing' });
    expect(B2.g.getState()).toMatchObject({ role: 'guest', myColor: 'b', moves: ['e2e4', 'c7c5'], status: 'playing' });
    await play(A2, B2, 'g1f3');
    await settle();
    expect(B2.g.getState().moves).toHaveLength(3);
  });
  it('a spectator that publishes role «guest» with its own cid cannot take over', async () => {
    const { hub, A, B, code } = await pair();
    const S = player(hub, 's');
    await S.g.join(code, 'Зритель');
    await settle();
    expect(S.g.getState().role).toBe('spectator');
    await play(A, B, 'e2e4');
    await settle();
    const evil = hub.client('evil');
    const room = await evil.join(roomName(code));
    room.presence({ v: 1, role: 'guest', cid: 'evilcid1', sid: 'evilsid1', since: 0, seq: 5, game: 0, name: 'x', moves: ['e2e4', 'e7e5'], opp: cidOf(A) });
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4']);
    expect(S.g.getState().moves).toEqual(['e2e4']);
  });
  it('a second host with the same code does not steal the guest', async () => {
    const { hub, A, B, code } = await pair();
    await play(A, B, 'e2e4');
    const H2 = player(hub, 'h2');
    await H2.g.create({ name: 'Двойник', color: 'b', code });
    await settle(1000);
    expect(B.g.getState().myColor).toBe('b');
    await play(A, B, 'e7e5');
    await settle();
    expect(A.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    expect(H2.g.isMyTurn()).toBe(false);
  });
  it('both players try to move at once: only the side to move succeeds', async () => {
    const { A, B } = await pair({ latency: 50 });
    expect(B.g.move('e7e5')).toBeNull();
    expect(A.g.move('e2e4')).toBe('e4');
    expect(B.g.move('e7e5')).toBeNull(); // has not received e4 yet
    await settle();
    expect(B.g.move('e7e5')).toBe('e5');
  });
  it('rematch crossed with an immediate resign in the new game: same result on both sides, gameover once per game', async () => {
    const { A, B } = await pair({ latency: 80 });
    await play(A, B, 'e2e4');
    B.g.resign();
    await settle();
    A.g.requestRematch();
    await settle();
    B.g.requestRematch();
    B.g.resign(); // ignored: game 0 is over, and game 1 has not started on B's side yet
    await settle(1000);
    expect(A.g.getState().game).toBe(1);
    expect(B.g.getState().game).toBe(1);
    A.g.resign(); // A (now Black) resigns game 1
    await settle(1000);
    expect(A.g.getState().result).toMatchObject({ reason: 'resign', winner: 'w' });
    expect(B.g.getState().result).toEqual(A.g.getState().result);
    expect(gameovers(A)).toBe(2);
    expect(gameovers(B)).toBe(2);
  });
  it('gameover fires exactly once on both sides and on the spectator (checkmate)', async () => {
    const { hub, A, B, code } = await pair({ latency: 60 });
    const S = player(hub, 's');
    await S.g.join(code, 'S');
    await settle();
    for (const m of ['f2f3', 'e7e5', 'g2g4', 'd8h4']) await play(A, B, m);
    await settle(3000);
    expect(gameovers(A)).toBe(1);
    expect(gameovers(B)).toBe(1);
    expect(gameovers(S)).toBe(1);
    expect(S.g.getState().result).toMatchObject({ reason: 'checkmate', winner: 'b' });
  });
  it('clock: increment is added only to the mover; a flagged side is the owner', async () => {
    const { A, B } = await pair({}, { timeControl: { base: 30_000, inc: 2_000 } });
    await play(A, B, 'e2e4');
    await play(A, B, 'e7e5');
    await settle(1000);
    await play(A, B, 'g1f3');
    await settle(100);
    const c = B.g.clocks()!;
    expect(c.w).toBeGreaterThan(30_000); // 30 − ~1 + 2
    expect(c.b).toBeLessThanOrEqual(30_000);
  });
  it('move made while offline during the opponent’s disconnect is delivered once both are back', async () => {
    const { A, B } = await pair();
    await play(A, B, 'e2e4');
    await settle();
    A.client.disconnect();
    B.client.disconnect();
    expect(B.g.move('e7e5')).toBe('e5');
    await settle(3000);
    A.client.reconnect();
    await settle(300);
    B.client.reconnect();
    await settle(1000);
    expect(A.g.getState().moves).toEqual(['e2e4', 'e7e5']);
  });
});
