import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fingerprint, MAX_PRESENCE_BYTES, webCryptoIdentity, type Identity, type IdentityProvider } from '../src/core/room-p2p.ts';
import { deriveRoomKeys, parseRelayMessage, relayBrokers, RelayRoom, seal, unseal, type RelayOptions } from '../src/core/room-relay.ts';
import { mockIdentities } from './helpers/mock-peerjs.ts';
import { MockMqttNet, topicMatches } from './helpers/mock-mqtt.ts';

const T0 = 1_800_000_000_000;
const realImmediate = globalThis.setImmediate;
const realTimeout = globalThis.setTimeout;
/** fake time + real event-loop turns (WebCrypto completes on the thread pool, not on fake timers) */
async function settle(ms = 200) {
  const step = Math.min(ms, 25);
  for (let t = 0; t < ms; t += step) {
    await vi.advanceTimersByTimeAsync(step);
    for (let i = 0; i < 3; i++) await new Promise((r) => realImmediate(r));
    await new Promise((r) => realTimeout(r, 1));
  }
}
const ITER = 1000;
const ROOM = 'g-abc234';

let net: MockMqttNet;
let ids: ReturnType<typeof mockIdentities>;
const rooms: RelayRoom[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  net = new MockMqttNet(['wss://b1.test/mqtt', 'wss://b2.test/mqtt', 'wss://b3.test/mqtt']);
  ids = mockIdentities();
});
afterEach(() => {
  for (const r of rooms.splice(0)) r.leave();
  vi.useRealTimers();
});

async function until(cond: () => boolean, maxMs = 20000, step = 50) {
  for (let w = 0; w <= maxMs; w += step) {
    if (cond()) return;
    await settle(step);
  }
  throw new Error('condition not reached');
}

async function member(tag: string, opts: Partial<RelayOptions> & { hub?: boolean; identity?: IdentityProvider; room?: string } = {}) {
  const idp = opts.identity ?? ids;
  const me = await idp.create();
  const r = new RelayRoom(opts.room ?? ROOM, me, !!opts.hub, { brokers: net.urls, connect: net.connector(tag), identity: idp, kdfIterations: ITER, ...opts });
  rooms.push(r);
  void r.start();
  return { r, me, tag };
}
const others = (r: RelayRoom) => r.peers().filter((p) => !p.isMe);
const memberTopic = async (fp: string, room = ROOM) => `${(await deriveRoomKeys(room, ITER)).topic}/m/${fp}`;

/** a message as a member would send it (for forgeries) */
async function craft(me: Identity, body: Record<string, unknown>, opts: { room?: string; topicFp?: string; signer?: Identity; keyRoom?: string } = {}) {
  const room = opts.room ?? ROOM;
  const b = JSON.stringify({ v: 1, room, n: Date.now(), ts: Date.now(), at: Date.now(), hub: false, ...body });
  const sig = await (opts.signer ?? me).sign('khod-relay/1|' + b);
  const topic = await memberTopic(opts.topicFp ?? me.fp, room);
  const { key } = await deriveRoomKeys(opts.keyRoom ?? room, ITER);
  return { topic, payload: await seal(key, topic, JSON.stringify({ pub: me.pub, b, sig })) };
}

describe('room-relay: keys, sealing, parsing', () => {
  it('broker list from the build env', () => {
    expect(relayBrokers({}).length).toBe(3);
    expect(relayBrokers({}).every((u) => u.startsWith('wss://'))).toBe(true);
    expect(relayBrokers({ VITE_RELAY_BROKERS: 'ws://127.0.0.1:9883, ws://127.0.0.1:9884 junk' })).toEqual(['ws://127.0.0.1:9883', 'ws://127.0.0.1:9884']);
    expect(relayBrokers({ VITE_RELAY_BROKERS: 'off' })).toEqual([]);
    expect(topicMatches('a/+/m/+', 'a/x/m/y')).toBe(true);
    expect(topicMatches('a/+/m/+', 'a/x/m/y/z')).toBe(false);
  });

  it('topic and key are derived from the code; the topic does not contain it', async () => {
    vi.useRealTimers();
    const a = await deriveRoomKeys('g-abc234', ITER);
    const b = await deriveRoomKeys('g-abc234', ITER);
    const c = await deriveRoomKeys('g-abc235', ITER);
    expect(a.topic).toMatch(/^khod\/v1\/[0-9a-f]{32}$/);
    expect(a.topic).toBe(b.topic);
    expect(a.topic).not.toBe(c.topic);
    expect(a.topic).not.toContain('abc234');
    const s = await seal(a.key, 't/1', 'привет');
    expect(s).not.toContain('привет');
    expect(await unseal(b.key, 't/1', s)).toBe('привет');
    expect(await unseal(c.key, 't/1', s)).toBeNull(); // another code
    expect(await unseal(a.key, 't/2', s)).toBeNull(); // moved to another topic
    expect(await unseal(a.key, 't/1', s.slice(0, -2) + 'AA')).toBeNull(); // tampered
    expect(await unseal(a.key, 't/1', 'junk')).toBeNull();
  });

  it('parseRelayMessage validates shape, room and presence size', () => {
    const ok = (body: object) => JSON.stringify({ pub: 'abc', sig: 'def', b: JSON.stringify(body) });
    const base = { v: 1, room: ROOM, n: 1, ts: 1, at: 1, hub: false, p: { a: 1 } };
    expect(parseRelayMessage(ok(base), ROOM)?.body.p).toEqual({ a: 1 });
    expect(parseRelayMessage(ok(base), 'g-other1')).toBeNull();
    expect(parseRelayMessage(ok({ ...base, v: 2 }), ROOM)).toBeNull();
    expect(parseRelayMessage(ok({ ...base, n: -1 }), ROOM)).toBeNull();
    expect(parseRelayMessage(ok({ ...base, p: [1] }), ROOM)).toBeNull();
    expect(parseRelayMessage(ok({ ...base, p: { x: 'я'.repeat(MAX_PRESENCE_BYTES / 2) } }), ROOM)).toBeNull();
    expect(parseRelayMessage('null', ROOM)).toBeNull();
    expect(parseRelayMessage('{"pub":"a b","sig":"x","b":"{}"}', ROOM)).toBeNull();
  });
});

describe('room-relay: members over mocked brokers', () => {
  it('two members see each other; peer = fingerprint of the verified key (real WebCrypto)', async () => {
    const A = await member('a', { identity: webCryptoIdentity, hub: true });
    const B = await member('b', { identity: webCryptoIdentity });
    A.r.presence({ role: 'host', name: 'Аня' });
    B.r.presence({ role: 'guest', name: 'Борис' });
    await until(() => others(A.r).length === 1 && others(B.r).length === 1 && !!others(A.r)[0].presence && !!others(B.r)[0].presence);
    expect(others(A.r)[0].peer).toBe(B.me.fp);
    expect(others(B.r)[0].peer).toBe(A.me.fp);
    expect(others(B.r)[0].presence).toEqual({ role: 'host', name: 'Аня' });
    expect(B.r.hubSeen()).toBe(true);
    expect(B.r.hostMissing()).toBe(false);
    expect(A.r.connected() && B.r.connected()).toBe(true);
    // everything on the wire is encrypted
    for (const m of net.broker(0).log) expect(m.payload).not.toMatch(/Аня|Борис|host/);
  });

  it('late joiner gets retained state at once; leave clears it; a crash is cleaned up by the will', async () => {
    const A = await member('a', { hub: true });
    A.r.presence({ role: 'host' });
    await until(() => A.r.connected());
    await settle(200);
    const topicA = await memberTopic(A.me.fp);
    expect(net.broker(0).retained.has(topicA)).toBe(true);
    const B = await member('b');
    await until(() => others(B.r).length === 1 && !!others(B.r)[0].presence);
    B.r.presence({ role: 'guest' });
    await until(() => others(A.r).length === 1);
    // B leaves cleanly: A drops it at once, retained cleared
    const topicB = await memberTopic(B.me.fp);
    expect(net.broker(1).retained.has(topicB)).toBe(true);
    B.r.leave();
    await until(() => others(A.r).length === 0, 2000);
    expect(net.broker(1).retained.has(topicB)).toBe(false);
    // A crashes: the will clears its retained presence on every broker
    net.crash('a');
    await settle(100);
    for (const b of net.brokers.values()) expect(b.retained.has(topicA)).toBe(false);
    const C = await member('c');
    await until(() => C.r.connected());
    await settle(4000);
    expect(others(C.r).length).toBe(0);
    expect(C.r.hostMissing()).toBe(true);
  });

  it('a silent member expires after deadMs; heartbeats keep members alive', async () => {
    const A = await member('a', { hub: true });
    const B = await member('b');
    A.r.presence({ x: 1 });
    B.r.presence({ y: 1 });
    await until(() => others(A.r).length === 1 && others(B.r).length === 1);
    await settle(20_000);
    expect(others(A.r).length).toBe(1); // heartbeats
    // B freezes (no will, no goodbye): its brokers stop delivering
    for (const c of net.clients) if (c.tag === 'b') (c as unknown as { connected: boolean }).connected = false;
    await settle(10_000);
    expect(others(A.r).length).toBe(0);
  });

  it('forgeries: wrong key, wrong signer, topic of another member, no code, stale and replayed messages', async () => {
    const A = await member('a', { hub: true });
    const B = await member('b');
    A.r.presence({ v: 'real-1' });
    await until(() => others(B.r).length === 1 && (others(B.r)[0].presence as { v: string } | undefined)?.v === 'real-1');
    const b0 = net.broker(0);
    const evil = await ids.create();
    const fires = { n: 0 };
    B.r.onPeers(() => fires.n++);

    // 1) signed by an outsider but posted on A's topic (impersonation)
    let m = await craft(evil, { p: { v: 'forged' } }, { topicFp: A.me.fp });
    b0.inject(m.topic, m.payload);
    // 2) A's public key, signature by someone else
    m = await craft(A.me, { p: { v: 'forged' } }, { signer: evil });
    b0.inject(m.topic, m.payload);
    // 3) encrypted with the key of another code (attacker without the code)
    m = await craft(A.me, { p: { v: 'forged' } }, { keyRoom: 'g-zzz999' });
    b0.inject(m.topic, m.payload);
    // 4) garbage and an oversized payload
    b0.inject(m.topic, 'junk');
    b0.inject(m.topic, '1.' + 'A'.repeat(20_000));
    // 5) stale timestamp (far in the past), properly signed by A
    m = await craft(A.me, { p: { v: 'forged' }, ts: Date.now() - 3_600_000, n: Date.now() + 10 });
    b0.inject(m.topic, m.payload);
    // 6) oversized presence, properly signed
    m = await craft(A.me, { p: { v: 'x'.repeat(MAX_PRESENCE_BYTES + 10) }, n: Date.now() + 20 });
    b0.inject(m.topic, m.payload);
    await settle(500);
    expect((others(B.r)[0].presence as { v: string }).v).toBe('real-1');
    expect(fires.n).toBe(0);

    // 7) replay: an older genuine message of A comes back after a newer one
    const before = b0.log.filter((x) => x.topic === m.topic && x.payload).map((x) => x.payload);
    A.r.presence({ v: 'real-2' });
    await until(() => (others(B.r)[0].presence as { v: string }).v === 'real-2');
    for (const p of before) b0.inject(m.topic, p);
    await settle(500);
    expect((others(B.r)[0].presence as { v: string }).v).toBe('real-2');

    // 8) a signed outsider on its own topic is a normal (third) member — stamped with its own fingerprint
    m = await craft(evil, { p: { v: 'spectator' } });
    b0.inject(m.topic, m.payload);
    await until(() => others(B.r).length === 2);
    expect(others(B.r).find((p) => p.peer === fingerprint(evil.pub))?.presence).toEqual({ v: 'spectator' });
    expect(others(B.r).find((p) => p.peer === A.me.fp)?.presence).toEqual({ v: 'real-2' });
  });

  it('two of three brokers blocked differently: members still meet on the shared one; copies are deduplicated', async () => {
    const [u1, u2, u3] = net.urls;
    net.block('a', u1);
    net.block('b', u3);
    const A = await member('a', { hub: true });
    const B = await member('b');
    A.r.presence({ v: 1 });
    B.r.presence({ v: 1 });
    await until(() => others(A.r).length === 1 && others(B.r).length === 1);
    const st = B.r.brokerStatus().map((b) => b.state);
    expect(st.slice(0, 2)).toEqual(['ok', 'ok']);
    expect(st[2]).not.toBe('ok');
    expect(B.r.activeBrokers()).toEqual(['b2.test']);
    void u2;
    // without blocks, every message arrives three times but is applied once
    net.blocked.clear();
    const C = await member('c', { room: 'g-xyz789' });
    const D = await member('d', { room: 'g-xyz789' });
    C.r.presence({ v: 0 });
    await until(() => others(D.r).some((p) => p.peer === C.me.fp && p.presence));
    await settle(4000); // past the «host missing» settle time (one extra announcement)
    let fires = 0;
    D.r.onPeers(() => fires++);
    C.r.presence({ v: 1 });
    await until(() => (others(D.r).find((p) => p.peer === C.me.fp)?.presence as { v: number }).v === 1);
    await settle(3000); // heartbeats on all brokers in between
    expect(fires).toBe(1);
    expect(D.r.activeBrokers().length).toBe(3);
  });

  it('rate limit: a presence flood is coalesced (latest wins)', async () => {
    const A = await member('a', { hub: true });
    const B = await member('b');
    A.r.presence({ i: 0 });
    await until(() => others(B.r).length === 1 && !!others(B.r)[0].presence);
    let fires = 0;
    B.r.onPeers(() => fires++);
    const pubBefore = net.published;
    for (let i = 1; i <= 200; i++) A.r.presence({ i });
    await settle(2000);
    expect((others(B.r)[0].presence as { i: number }).i).toBe(200);
    expect(fires).toBeLessThan(5);
    expect(net.published - pubBefore).toBeLessThan(20);
  });

  it('member cap and outsider without the code: junk never reaches the view', async () => {
    const B = await member('b');
    await until(() => B.r.connected());
    const topic = await memberTopic('k' + 'A'.repeat(22));
    for (let i = 0; i < 50; i++) net.broker(0).inject(topic, '1.' + 'B'.repeat(100));
    await settle(500);
    expect(others(B.r).length).toBe(0);
  });

  it('all brokers unreachable → whenUp false, state fail; recovers when one comes back', async () => {
    for (const b of net.brokers.values()) b.stop();
    const A = await member('a', { connectTimeoutMs: 3000, reconnectMs: 1000 });
    const p = A.r.whenUp(5000);
    await settle(5100);
    expect(await p).toBe(false);
    expect(A.r.state()).toBe('fail');
    net.broker(1).start();
    await until(() => A.r.connected(), 5000);
    expect(A.r.state()).toBe('ok');
  });
});
