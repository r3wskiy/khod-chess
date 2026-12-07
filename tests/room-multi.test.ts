import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OnlineGame } from '../src/core/online.ts';
import { MultiRoomTransport, NET_MESSAGES, type MultiRoom } from '../src/core/room-multi.ts';
import { checkConnection, probeBroker } from '../src/core/netcheck.ts';
import { createMemoryStore, type KeyValueStore } from '../src/core/storage.ts';
import { MockSignal, mockIdentities } from './helpers/mock-peerjs.ts';
import { MockMqttNet } from './helpers/mock-mqtt.ts';

const T0 = 1_800_000_000_000;
const realImmediate = globalThis.setImmediate;
const realTimeout = globalThis.setTimeout;
async function settle(ms = 200) {
  const step = Math.min(ms, 50);
  for (let t = 0; t < ms; t += step) {
    await vi.advanceTimersByTimeAsync(step);
    for (let i = 0; i < 2; i++) await new Promise((r) => realImmediate(r));
    await new Promise((r) => realTimeout(r, 1));
  }
}
async function until(cond: () => boolean, maxMs = 30000, step = 100) {
  for (let w = 0; w <= maxMs; w += step) {
    if (cond()) return;
    await settle(step);
  }
  throw new Error('condition not reached');
}

let sig: MockSignal;
let mq: MockMqttNet;
let ids: ReturnType<typeof mockIdentities>;
const games: OnlineGame[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  sig = new MockSignal();
  mq = new MockMqttNet(['wss://b1.test/mqtt', 'wss://b2.test/mqtt']);
  ids = mockIdentities();
});
afterEach(() => {
  for (const g of games.splice(0)) g.leave();
  vi.useRealTimers();
});

interface Player {
  g: OnlineGame;
  t: MultiRoomTransport;
  store: KeyValueStore;
  tag: string;
}
let nextTag = 0;
function player(store = createMemoryStore(), tag = `p${++nextTag}`): Player {
  const t = new MultiRoomTransport({
    identity: ids,
    p2p: { peerFactory: sig.factory, connectTimeoutMs: 5000, signalTimeoutMs: 5000, random: () => 0.5 },
    relay: { brokers: mq.urls, connect: mq.connector(tag), kdfIterations: 1000, connectTimeoutMs: 4000, reconnectMs: 1000 },
    relayTimeoutMs: 6000,
    createWaitMs: 3000,
    p2pRetryMs: [3000, 5000],
  });
  const g = new OnlineGame(t, { store });
  games.push(g);
  return { g, t, store, tag };
}
const roomOf = (p: Player) => (p.g as unknown as { room: MultiRoom }).room;

async function pair(A = player(), B = player()) {
  const pc = A.g.create({ name: 'Аня', color: 'w' });
  await settle(50);
  let code = '';
  void pc.then((c) => (code = c));
  await until(() => !!code, 20000);
  const pj = B.g.join(code, 'Борис');
  let joined = false;
  void pj.then(() => (joined = true));
  await until(() => joined, 20000);
  await until(() => A.g.getState().opponentPresent && B.g.getState().opponentPresent, 30000);
  return { A, B, code };
}
async function play(white: Player, black: Player, uci: string) {
  const ply = Math.max(white.g.getState().moves.length, black.g.getState().moves.length);
  const mover = ply % 2 === 0 ? white : black;
  await until(() => mover.g.isMyTurn());
  const san = mover.g.move(uci);
  if (!san) throw new Error('refused ' + uci);
  return san;
}
const MATE = ['e2e4', 'e7e5', 'f1c4', 'b8c6', 'd1h5', 'g8f6', 'h5f7'];

describe('multi-transport: WebRTC + relay', () => {
  it('both paths work → path «direct»; relay is connected as a hot standby; the same presence via both paths is merged', async () => {
    const { A, B } = await pair();
    await until(() => B.g.getState().path === 'direct' && A.g.getState().path === 'direct');
    const st = roomOf(B).netStatus();
    expect(st).toMatchObject({ signal: 'ok', direct: 'ok', relay: 'ok', path: 'direct' });
    expect(st.brokers.map((b) => b.state)).toEqual(['ok', 'ok']);
    // dedupe: every presence arrives over WebRTC and over two brokers, but each version is announced once
    const seen: string[] = [];
    roomOf(B).onPeers((l) => seen.push(l.filter((p) => !p.isMe).map((p) => `${p.peer}:${p.updatedAt}`).join()));
    await play(A, B, 'e2e4');
    await until(() => B.g.getState().moves.length === 1);
    await settle(5000); // heartbeats on all paths
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen).size).toBe(seen.length);
    expect(roomOf(B).peers().filter((p) => !p.isMe)).toHaveLength(1);
  });

  it('relay-only game (signalling server down): create, join, mate, result on both sides', async () => {
    sig.up = false;
    const { A, B } = await pair();
    expect(A.g.getState().path).toBe('relay');
    expect(B.g.getState().path).toBe('relay');
    const ns = roomOf(B).netStatus();
    expect(ns.signal).toBe('fail');
    expect(ns.relay).toBe('ok');
    expect(B.g.getState().issue).toBeNull();
    for (const m of MATE) await play(A, B, m);
    await until(() => [A, B].every((p) => p.g.getState().result?.reason === 'checkmate'));
    expect(A.g.getState().result?.winner).toBe('w');
  });

  it('WebRTC blocked (ICE fails) → automatic fallback to the relay, no error shown', async () => {
    sig.blocked = true;
    const { A, B } = await pair();
    expect(B.g.getState().path).toBe('relay');
    await settle(8000);
    const ns = roomOf(B).netStatus();
    expect(ns.signal).toBe('ok');
    expect(ns.direct).toBe('fail');
    expect(B.g.getState().issue).toBeNull();
    await play(A, B, 'd2d4');
    await play(A, B, 'd7d5');
    await until(() => A.g.getState().moves.length === 2);
    // the network starts allowing direct connections → the game switches to «напрямую» by itself
    sig.blocked = false;
    await until(() => B.g.getState().path === 'direct', 60000);
  });

  it('failover mid-game: the data channel dies → the game continues over the relay without «соперник отключился»', async () => {
    const { A, B, code } = await pair();
    await until(() => B.g.getState().path === 'direct');
    await play(A, B, 'e2e4');
    await play(A, B, 'e7e5');
    await until(() => A.g.getState().moves.length === 2);
    const statuses = new Set<string>();
    A.g.on('change', (s) => statuses.add(s.status));
    B.g.on('change', (s) => statuses.add(s.status));
    // the direct path freezes silently and stays blocked
    sig.blocked = true;
    for (const p of sig.all) for (const c of p.conns) c.blackhole();
    void code;
    await play(A, B, 'g1f3');
    await until(() => B.g.getState().moves.length === 3, 5000);
    await until(() => B.g.getState().path === 'relay', 20000);
    await play(A, B, 'b8c6');
    await until(() => A.g.getState().moves.length === 4);
    expect(statuses.has('opponent-away')).toBe(false);
    expect(statuses.has('offline')).toBe(false);
    expect(A.g.getState().opponentPresent && B.g.getState().opponentPresent).toBe(true);
  });

  it('host reload over the relay only: new document, same store → guest sees the host back, game continues', async () => {
    sig.up = false;
    const { A, B, code } = await pair();
    await play(A, B, 'e2e4');
    await play(A, B, 'e7e5');
    await until(() => A.g.getState().moves.length === 2);
    // the host's page dies without a goodbye (will clears its retained presence)
    A.g.leave = () => {};
    mq.crash(A.tag);
    roomOf(A).leave = () => {};
    const A2 = player(A.store);
    const pj = A2.g.join(code, '');
    let joined = false;
    void pj.then(() => (joined = true));
    await until(() => joined, 20000);
    expect(A2.g.getState().role).toBe('host');
    await until(() => A2.g.getState().opponentPresent && B.g.getState().opponentPresent, 30000);
    expect(A2.g.getState().moves).toEqual(['e2e4', 'e7e5']);
    await play(A2, B, 'g1f3');
    await until(() => B.g.getState().moves.length === 3);
    await play(A2, B, 'b8c6');
    await until(() => A2.g.getState().moves.length === 4);
  });

  it('guest over the relay: unknown code → hostMissing (no host anywhere)', async () => {
    sig.up = false;
    const B = player();
    const pj = B.g.join('zzz999', 'Борис');
    let joined = false;
    void pj.then(() => (joined = true));
    await until(() => joined, 20000);
    await until(() => B.g.getState().hostMissing === true, 10000);
  });

  it('nothing works → join fails naming both steps; status says which step failed', async () => {
    sig.up = false;
    for (const b of mq.brokers.values()) b.stop();
    const B = player();
    let err: Error | null = null;
    B.g.join('abc234', 'Б').catch((e) => (err = e));
    await until(() => !!err, 20000);
    expect(err!.message).toContain(NET_MESSAGES.signal);
    expect(err!.message).toContain(NET_MESSAGES.relay);
  });

  it('PeerJS unreachable at the start but comes back → retried in the background, path becomes «direct»', async () => {
    sig.up = false;
    const { A, B } = await pair();
    expect(B.g.getState().path).toBe('relay');
    sig.up = true;
    await until(() => A.g.getState().path === 'direct' && B.g.getState().path === 'direct', 60000);
    await play(A, B, 'c2c4');
    await until(() => B.g.getState().moves.length === 1);
  });

  it('a relay forgery from someone who knows the code cannot move for the opponent', async () => {
    sig.up = false;
    const { A, B } = await pair();
    await play(A, B, 'e2e4');
    await until(() => B.g.getState().moves.length === 1);
    // B's page key is not available to the attacker: a copy of B's presence with extra moves, on B's topic,
    // re-signed by the attacker's own key, is rejected; the game is unchanged
    const room = roomOf(A);
    const fromB = room.peers().find((p) => !p.isMe)!;
    expect(fromB.peer).toBe((await B.t.identity()).fp);
    const msgsBefore = A.g.getState().moves.length;
    const b0 = mq.broker(0);
    const topics = [...b0.retained.keys()];
    for (const t of topics) b0.inject(t, b0.retained.get(t)!.slice(0, -4) + 'AAAA');
    await settle(1000);
    expect(A.g.getState().moves.length).toBe(msgsBefore);
    await play(A, B, 'e7e5');
    await until(() => A.g.getState().moves.length === 2);
  });
});

describe('connection check', () => {
  it('reports each step', async () => {
    sig.up = false;
    mq.block('probe', mq.urls[1]);
    const updates: string[] = [];
    const p = checkConnection((r) => updates.push(`${r.signal}/${r.stun}/${r.brokers.map((b) => b.state).join(',')}`), {
      peerFactory: sig.factory,
      connect: mq.connector('probe'),
      brokers: mq.urls,
      timeoutMs: 3000,
      rtc: null,
    });
    let res: Awaited<typeof p> | null = null;
    void p.then((r) => (res = r));
    await until(() => !!res, 10000);
    expect(res!.signal).toBe('fail');
    expect(res!.stun).toBe('fail');
    expect(res!.brokers.map((b) => b.state)).toEqual(['ok', 'fail']);
    expect(updates[0]).toBe('pending/pending/pending,pending');
    sig.up = true;
    let s2: string | null = null;
    void checkConnection(() => {}, { peerFactory: sig.factory, connect: mq.connector('x'), brokers: [], timeoutMs: 3000, rtc: null }).then((r) => (s2 = r.signal));
    await until(() => !!s2, 10000);
    expect(s2).toBe('ok');
    let one: string | null = null;
    void probeBroker(mq.connector('y'), mq.urls[1], 2000).then((r) => (one = r));
    await until(() => !!one, 5000);
    expect(one).toBe('ok');
  });
});
