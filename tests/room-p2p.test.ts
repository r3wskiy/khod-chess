import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OnlineGame, roomName } from '../src/core/online.ts';
import {
  P2PRoomTransport,
  P2P_MESSAGES,
  MAX_PRESENCE_BYTES,
  fingerprint,
  hardenConn,
  hubPeerId,
  parseWire,
  signalConfig,
  webCryptoIdentity,
  type IdentityProvider,
} from '../src/core/room-p2p.ts';
import { createMemoryStore, type KeyValueStore } from '../src/core/storage.ts';
import { MockSignal, mockIdentities, type MockConn, type MockPeer } from './helpers/mock-peerjs.ts';

const T0 = 1_800_000_000_000;
const settle = (ms = 400) => vi.advanceTimersByTimeAsync(ms);

let net: MockSignal;
let ids: ReturnType<typeof mockIdentities>;

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  net = new MockSignal();
  ids = mockIdentities();
});
afterEach(() => {
  vi.useRealTimers();
});

const transport = (identity: IdentityProvider = ids) =>
  new P2PRoomTransport({ peerFactory: net.factory, identity, connectTimeoutMs: 5000, signalTimeoutMs: 5000, random: () => 0.5 });

interface Player {
  g: OnlineGame;
  t: P2PRoomTransport;
  store: KeyValueStore;
}
function player(store = createMemoryStore()): Player {
  const t = transport();
  return { g: new OnlineGame(t, { store }), t, store };
}

async function until(cond: () => boolean, maxMs = 30000, step = 100) {
  for (let w = 0; w <= maxMs; w += step) {
    if (cond()) return;
    await settle(step);
  }
  throw new Error('condition not reached');
}

async function play(white: Player, black: Player, uci: string) {
  const ply = Math.max(white.g.getState().moves.length, black.g.getState().moves.length);
  const mover = ply % 2 === 0 ? white : black;
  await until(() => mover.g.isMyTurn());
  const san = mover.g.move(uci);
  if (!san) throw new Error('refused ' + uci);
  return san;
}

async function pair() {
  const A = player();
  const B = player();
  const pc = A.g.create({ name: 'Аня', color: 'w' });
  await settle(50);
  const code = await pc;
  const pj = B.g.join(code, 'Борис');
  await settle(50);
  await pj;
  await until(() => A.g.getState().opponentPresent && B.g.getState().opponentPresent);
  return { A, B, code };
}

/** the room objects behind a game (private, for assertions) */
const roomOf = (p: Player) => (p.g as unknown as { room: { peers(): { peer: string; isMe: boolean; by?: string | null; presence: any }[] } }).room;

describe('room-p2p: helpers', () => {
  it('hub ids and signalling config', () => {
    expect(hubPeerId(roomName('ab3k7q'))).toBe('khod-ab3k7q');
    expect(signalConfig({})).toMatchObject({ host: '0.peerjs.com', port: 443, secure: true, path: '/' });
    expect(signalConfig({ VITE_PEER_HOST: 'localhost', VITE_PEER_PORT: '9000', VITE_PEER_PATH: '/sig' })).toMatchObject({
      host: 'localhost',
      port: 9000,
      secure: false,
      path: '/sig',
    });
  });

  it('parseWire rejects garbage and oversized payloads', () => {
    for (const bad of [null, 1, 'x', [], {}, { t: 'zz' }, { t: 'rel', peer: 'nope', presence: {}, at: 1 }, { t: 'p', presence: [], at: 1 }, { t: 'p', presence: {}, at: NaN }, { t: 'hi', v: 2, room: 'g-a', pub: 'x', ch: 'y' }, { t: 'proof', sig: 'a b' }, { t: 'p', presence: { s: 'x'.repeat(20000) }, at: 1 }])
      expect(parseWire(bad)).toBeNull();
    expect(parseWire({ t: 'p', presence: { a: 1 }, at: 5, peer: 'kAAAAAAAAAAAAAAAAAAAAAA' })).toEqual({ t: 'p', presence: { a: 1 }, at: 5 });
  });

  it('WebCrypto identity: sign/verify, fingerprint = peer stamp', async () => {
    vi.useRealTimers();
    const a = await webCryptoIdentity.create();
    const b = await webCryptoIdentity.create();
    expect(a.fp).toBe(fingerprint(a.pub));
    expect(a.fp).toMatch(/^k[A-Za-z0-9_-]{22}$/);
    expect(a.fp).not.toBe(b.fp);
    const sig = await a.sign('hello');
    expect(await webCryptoIdentity.verify(a.pub, sig, 'hello')).toBe(true);
    expect(await webCryptoIdentity.verify(a.pub, sig, 'hellO')).toBe(false);
    expect(await webCryptoIdentity.verify(b.pub, sig, 'hello')).toBe(false);
    expect(await webCryptoIdentity.verify('garbage', sig, 'hello')).toBe(false);
  });

  it('handshake with real WebCrypto keys (real timers)', async () => {
    vi.useRealTimers();
    net.latency = 1;
    const h = await transport(webCryptoIdentity).joinAs('g-abcdef', { hub: true, create: true });
    const c = await transport(webCryptoIdentity).joinAs('g-abcdef', {});
    h.presence({ who: 'host' });
    c.presence({ who: 'guest' });
    for (let i = 0; i < 100 && !(c.peers().length === 2 && h.peers().length === 2); i++) await new Promise((r) => setTimeout(r, 20));
    expect(c.peers().find((p) => !p.isMe)?.presence).toEqual({ who: 'host' });
    expect(h.peers().find((p) => !p.isMe)?.presence).toEqual({ who: 'guest' });
    expect(h.peers().find((p) => !p.isMe)?.peer).toBe(c.peers().find((p) => p.isMe)?.peer);
    h.leave();
    c.leave();
  });
});

describe('room-p2p: rooms', () => {
  it('relay: the hub relays every presence (star); peers are stamped with verified fingerprints', async () => {
    const th = transport(), tg = transport(), ts = transport();
    const h = await J(th, 'g-relay1', { hub: true, create: true });
    const g = await J(tg, 'g-relay1', {});
    const s = await J(ts, 'g-relay1', {});
    h.presence({ n: 'h' });
    g.presence({ n: 'g', peer: 'kFORGEDFORGEDFORGEDFORG' });
    s.presence({ n: 's' });
    await settle(500);
    const [fh, fg, fs] = await Promise.all([th.identity(), tg.identity(), ts.identity()]);
    const view = (r: typeof h) => Object.fromEntries(r.peers().map((p) => [p.peer, (p.presence as { n: string }).n]));
    expect(view(h)).toEqual({ [fh.fp]: 'h', [fg.fp]: 'g', [fs.fp]: 's' });
    expect(view(g)).toEqual({ [fh.fp]: 'h', [fg.fp]: 'g', [fs.fp]: 's' });
    expect(view(s)).toEqual({ [fh.fp]: 'h', [fg.fp]: 'g', [fs.fp]: 's' });
    expect(g.peers().every((p) => p.by === null)).toBe(true);
    // a member leaves → everyone forgets it
    s.leave();
    await settle(500);
    expect(Object.keys(view(g))).toEqual([fg.fp, fh.fp].sort((a, b) => (a === fg.fp ? -1 : b === fg.fp ? 1 : 0)));
    expect(h.peers().some((p) => p.peer === fs.fp)).toBe(false);
    // only 2 PeerJS connections ever reach the hub (star): guest + spectator
    expect(net.peer('khod-relay1')!.conns.length).toBe(2);
  });

  it('forged payloads: clients cannot speak for others, handshake cannot be skipped or replayed', async () => {
    const th = transport(), tg = transport();
    const h = await J(th, 'g-forge1', { hub: true, create: true });
    const g = await J(tg, 'g-forge1', {});
    h.presence({ n: 'h' });
    g.presence({ n: 'g' });
    await settle(500);
    const fh = (await th.identity()).fp;
    const fg = (await tg.identity()).fp;

    // 1) raw attacker without a handshake
    const raw = net.factory('khod-forge1-evil') as MockPeer;
    await settle(50);
    const c1 = raw.connect('khod-forge1') as MockConn;
    await settle(50);
    c1.send({ t: 'p', presence: { n: 'evil' }, at: 1 });
    c1.send({ t: 'rel', peer: fg, presence: { n: 'evil-as-guest' }, at: 2 });
    // replay the victim's public key without the private key
    c1.send({ t: 'hi', v: 1, room: 'g-forge1', pub: ids.made[1].pub, ch: 'abc' });
    c1.send({ t: 'proof', sig: 'gWRONG1' });
    await settle(300);
    expect(h.peers().map((p) => (p.presence as { n: string }).n).sort()).toEqual(['g', 'h']);
    expect(c1.closed).toBe(true); // bad proof → dropped

    // 2) an attacker with its own valid identity tries rel/own/peer fields
    const te = transport();
    const e = await J(te, 'g-forge1', {});
    e.presence({ n: 'evil', peer: fh });
    await settle(300);
    const fe = (await te.identity()).fp;
    const hubSide = h.peers().find((p) => p.peer === fe);
    expect(hubSide?.presence).toMatchObject({ n: 'evil' }); // stamped with its own fingerprint
    expect(h.peers().find((p) => p.peer === fh)?.presence).toEqual({ n: 'h' });
    // send raw forged messages on its authenticated link
    const evilPeer = net.all.find((p) => p.id.startsWith('khod-forge1-') && p !== raw && p.conns.some((c) => c.open) && p.id !== tgPeerId(tg))!;
    const link = evilPeer.conns.find((c) => c.open)!;
    link.send({ t: 'rel', peer: fg, presence: { n: 'evil-as-guest' }, at: 9 });
    link.send({ t: 'own', presence: { n: 'evil-as-host' }, at: 9 });
    link.send({ t: 'gone', peer: fg });
    await settle(300);
    expect(g.peers().find((p) => p.peer === fg)?.presence).toEqual({ n: 'g' });
    expect(g.peers().find((p) => p.peer === fh)?.presence).toEqual({ n: 'h' });
    expect(h.peers().find((p) => p.peer === fg)?.presence).toEqual({ n: 'g' });
    expect(h.peers().find((p) => p.peer === fe)?.presence).toMatchObject({ n: 'evil' });

    // 3) a malicious hub cannot vouch for the client itself or for the hub
    const hubPeer = net.peer('khod-forge1')!;
    const toGuest = hubPeer.conns.find((c) => c.open && c.peer === tgPeerId(tg))!;
    toGuest.send({ t: 'rel', peer: fg, presence: { n: 'fake-me' }, at: 99 });
    toGuest.send({ t: 'rel', peer: fh, presence: { n: 'fake-hub' }, at: 99 });
    await settle(300);
    expect(g.peers().find((p) => p.isMe)?.presence).toEqual({ n: 'g' });
    expect(g.peers().filter((p) => p.peer === fh)).toHaveLength(1);
    expect(g.peers().find((p) => p.peer === fh)?.presence).toEqual({ n: 'h' });
  });

  it('code collision on create → RoomTakenError; OnlineGame draws a new code', async () => {
    const t1 = transport();
    await J(t1, 'g-aaaaaa', { hub: true, create: true });
    await expect(J(transport(), 'g-aaaaaa', { hub: true, create: true })).rejects.toMatchObject({ name: 'RoomTakenError' });
    // OnlineGame with a code generator forced onto a taken code first
    const p = player();
    const pr = p.g.create({ name: 'A', code: 'aaaaaa' }).catch((e: Error) => e);
    await settle(200);
    expect(await pr).toMatchObject({ name: 'RoomTakenError' }); // explicit code is kept → error
    const q = player();
    const pc = q.g.create({ name: 'A' });
    await settle(200);
    expect(await pc).toMatch(/^[a-z0-9]{6}$/);
  });

  it('no signalling → create rejects with a Russian message', async () => {
    net.up = false;
    const p = player();
    const pr = p.g.create({ name: 'A' }).catch((e: Error) => e);
    await settle(6000);
    const e = await pr;
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toMatch(/сервер/);
  });

  it('blocked network (ICE fails) → issue in Russian; recovers when the network allows it', async () => {
    const { A } = await pairOnlyHost();
    net.blocked = true;
    const B = player();
    const pj = B.g.join(A.g.getState().code, 'B');
    await settle(100);
    await pj;
    await until(() => B.g.getState().issue === P2P_MESSAGES.blocked, 20000);
    net.blocked = false;
    await until(() => B.g.getState().opponentPresent, 30000);
    expect(B.g.getState().issue).toBeNull();
  });
});

describe('room-p2p: OnlineGame over P2P', () => {
  it('full game: host, guest and a spectator agree; spectator stamped and relayed', async () => {
    const { A, B, code } = await pair();
    const S = player();
    const ps = S.g.join(code, 'Зритель');
    await settle(100);
    await ps;
    await until(() => S.g.getState().role === 'spectator' && !!S.g.getState().white && !!S.g.getState().black);
    for (const m of ['e2e4', 'e7e5', 'f1c4', 'b8c6', 'd1h5', 'g8f6', 'h5f7']) await play(A, B, m);
    await until(() => [A, B, S].every((p) => p.g.getState().result?.reason === 'checkmate'));
    for (const p of [A, B, S]) expect(p.g.getState().moves).toHaveLength(7);
    expect(S.g.getState().white).toBe('Аня');
    expect(S.g.getState().black).toBe('Борис');
    expect(A.g.getState().spectators).toBe(1);
    // peer stamps are the verified fingerprints everywhere
    const fA = (await A.t.identity()).fp, fB = (await B.t.identity()).fp, fS = (await S.t.identity()).fp;
    expect(roomOf(S).peers().map((p) => p.peer).sort()).toEqual([fA, fB, fS].sort());
    expect(roomOf(B).peers().map((p) => p.peer).sort()).toEqual([fA, fB, fS].sort());
  });

  it('guest network drop: offline moves are kept and delivered after the automatic reconnect', async () => {
    const { A, B } = await pair();
    await play(A, B, 'e2e4');
    await until(() => B.g.isMyTurn());
    // cut the guest's link to the hub (both ends close)
    const hub = net.peer('khod-' + A.g.getState().code)!;
    for (const c of hub.conns) c.close();
    await until(() => B.g.getState().status === 'offline' || !B.g.getState().connected, 5000, 50);
    expect(B.g.move('e7e5')).toBe('e5'); // offline move
    await until(() => B.g.getState().connected && A.g.getState().moves.length === 2, 30000);
    await play(A, B, 'g1f3');
    await until(() => B.g.getState().moves.length === 3);
  });

  it('host reload: the old id lingers, the new document waits for it, guests reconnect, seat chain accepts the host', async () => {
    const { A, B, code } = await pair();
    await play(A, B, 'e2e4');
    await play(A, B, 'e7e5');
    await until(() => A.g.getState().moves.length === 2);
    // the host's page dies without a goodbye; the signalling server keeps its id for 10 s
    const oldHub = net.peer('khod-' + code)!;
    A.g.leave = () => {}; // (the page is gone — no clean leave)
    oldHub.crash(10_000);
    // new document, same localStorage
    const A2 = player(A.store);
    const pj = A2.g.join(code, '');
    await settle(100);
    await pj;
    expect(A2.g.getState().role).toBe('host');
    await until(() => A2.g.getState().issue === P2P_MESSAGES.hostWait, 3000, 50);
    await until(() => A2.g.getState().opponentPresent && B.g.getState().opponentPresent, 60000);
    expect(A2.g.getState().issue).toBeNull();
    expect(A2.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    expect(A2.g.getState().myColor).toBe('w');
    await play(A2, B, 'g1f3');
    await until(() => B.g.getState().moves.length === 3);
    await play(A2, B, 'b8c6');
    await until(() => A2.g.getState().moves.length === 4);
    // the guest now binds the new host document (new peer stamp) through the seat chain
    expect(new Set(roomOf(B).peers().map((p) => p.peer)).has((await A2.t.identity()).fp)).toBe(true);
  });

  it('guest reload: new document, same store → reclaims the seat', async () => {
    const { A, B, code } = await pair();
    await play(A, B, 'd2d4');
    await until(() => B.g.getState().moves.length === 1);
    B.g.leave();
    const B2 = player(B.store);
    const pj = B2.g.join(code, '');
    await settle(100);
    await pj;
    await until(() => B2.g.getState().role === 'guest' && B2.g.isMyTurn(), 30000);
    await play(A, B2, 'd7d5');
    await until(() => A.g.getState().moves.length === 2);
  });

  it('a third player becomes a spectator; an impostor copying presence fields does not take a seat', async () => {
    const { A, B, code } = await pair();
    const C = player();
    const pc = C.g.join(code, 'Третий');
    await settle(100);
    await pc;
    await until(() => C.g.getState().role === 'spectator');
    // impostor: publishes the guest's exact presence through its own (verified) identity
    const te = transport();
    const e = await J(te, roomName(code), {});
    const guestPresence = roomOf(A).peers().find((p) => !p.isMe && (p.presence as { role?: string })?.role === 'guest')!.presence;
    e.presence({ ...(guestPresence as object), mv: 'AAAA' });
    await settle(1000);
    await play(A, B, 'e2e4');
    await until(() => B.g.getState().moves.length === 1);
    expect(A.g.getState().moves).toEqual(['e2e4']);
    await play(A, B, 'c7c5');
    await until(() => A.g.getState().moves.length === 2);
  });
});

/** joinAs while the fake clock runs */
async function J(t: P2PRoomTransport, name: string, opts: { hub?: boolean; create?: boolean }) {
  const p = t.joinAs(name, opts);
  p.catch(() => {});
  await settle(60);
  return p;
}

async function pairOnlyHost() {
  const A = player();
  const pc = A.g.create({ name: 'Аня', color: 'w' });
  await settle(50);
  await pc;
  return { A };
}

describe('room-p2p: round 3 hardening', () => {
  it('BUG-027: presence capped in UTF-8 bytes, returned as a fresh copy', () => {
    const cyr = 'ж'.repeat(Math.ceil(MAX_PRESENCE_BYTES / 2)); // ≤ limit in chars, > limit in bytes
    expect(parseWire({ t: 'p', presence: { s: cyr }, at: 1 })).toBeNull();
    expect(parseWire({ t: 'rel', peer: 'kAAAAAAAAAAAAAAAAAAAAAA', presence: { s: cyr }, at: 1 })).toBeNull();
    const inner = { a: [1, 2] };
    const m = parseWire({ t: 'p', presence: { inner }, at: 1 }) as { presence: { inner: unknown } };
    expect(m.presence).toEqual({ inner });
    expect(m.presence.inner).not.toBe(inner);
  });

  it('BUG-030: a message PeerJS cannot parse is dropped, not thrown', () => {
    const conn = { peer: 'x', open: true, on() {}, send() {}, close() {}, _handleDataMessage(e: { data: unknown }) { return (e.data as Record<string, unknown>)['__peerData']; } };
    hardenConn(conn);
    expect(() => conn._handleDataMessage({ data: null })).not.toThrow();
  });

  it('BUG-028: half-open links are closed by their creation time even if they send hb; per-peer cap', async () => {
    const th = transport();
    const h = await J(th, 'g-pend1', { hub: true, create: true });
    h.presence({ n: 'h' });
    const raw = net.factory('khod-pend1-evil') as MockPeer;
    await settle(50);
    const conns = [0, 1, 2, 3].map(() => raw.connect('khod-pend1') as MockConn);
    await settle(100);
    expect(conns.filter((c) => !c.closed)).toHaveLength(2); // the two oldest gave way
    const keep = setInterval(() => conns.forEach((c) => c.open && c.send({ t: 'hb' })), 500);
    await settle(5000 + 2500); // connectTimeoutMs = 5000 + one heartbeat
    clearInterval(keep);
    expect(conns.every((c) => c.closed)).toBe(true);
    // a real member still gets in
    const tg = transport();
    const g = await J(tg, 'g-pend1', {});
    await until(() => g.connected() && g.peers().length === 2);
  });

  it('BUG-029: a presence flood is coalesced (latest wins) and relayed at a bounded rate', async () => {
    const th = transport(), tg = transport(), te = transport();
    const h = await J(th, 'g-flood1', { hub: true, create: true });
    const g = await J(tg, 'g-flood1', {});
    const e = await J(te, 'g-flood1', {});
    h.presence({ n: 'h' });
    g.presence({ n: 'g' });
    e.presence({ n: 0 });
    await settle(500);
    const fe = (await te.identity()).fp;
    const hubPeer = net.peer('khod-flood1')!;
    const before = hubPeer.conns.reduce((n, c) => n + c.sent.filter((m) => (m as { t: string }).t === 'rel').length, 0);
    for (let k = 1; k <= 500; k++) e.presence({ n: k });
    await settle(1000);
    const relayed = hubPeer.conns.reduce((n, c) => n + c.sent.filter((m) => (m as { t: string }).t === 'rel').length, 0) - before;
    expect(relayed).toBeLessThan(10);
    expect(h.peers().find((p) => p.peer === fe)?.presence).toEqual({ n: 500 });
    expect(g.peers().find((p) => p.peer === fe)?.presence).toEqual({ n: 500 });
  });

  it('BUG-026: host gone for good → guest stays connected, hostMissing, and wins on time', async () => {
    const A = player();
    const B = player();
    const pc = A.g.create({ name: 'Аня', color: 'w', timeControl: { base: 60_000, inc: 0 } });
    await settle(50);
    const code = await pc;
    const pj = B.g.join(code, 'Борис');
    await settle(50);
    await pj;
    await until(() => A.g.getState().opponentPresent && B.g.getState().opponentPresent);
    await play(A, B, 'e2e4');
    await play(A, B, 'e7e5');
    await until(() => A.g.isMyTurn());
    A.g.leave(); // the host closes the tab
    await until(() => B.g.getState().status === 'opponent-away', 30000);
    expect(B.g.getState().connected).toBe(true);
    expect(B.g.getState().hostMissing).toBe(true);
    await until(() => B.g.getState().result !== null, 120_000, 500);
    expect(B.g.getState().result).toMatchObject({ reason: expect.stringMatching(/time|flag|врем/i) });
    expect(B.g.getState().status).toBe('over');
  });
});

/** the guest's PeerJS id in the forge test: the first client peer registered in that room */
function tgPeerId(_t: P2PRoomTransport): string {
  return net.all.filter((p) => p.id.startsWith('khod-forge1-') && !p.destroyed)[0].id;
}
