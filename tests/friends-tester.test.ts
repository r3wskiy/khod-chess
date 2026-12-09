/**
 * Tester, round 7: friends, mailbox security and invitations (core level, mock brokers).
 * Bug tests are named «BUG-0xx …» and fail until the bug is fixed; the rest are «checked and passing».
 */
import { describe, expect, it } from 'vitest';
import { formatFriendCode, friendLink } from '../design/social.ts';
import {
  b64url,
  codeInbox,
  loadIdentity,
  mailboxPrefix,
  openMine,
  openRequest,
  pairTag,
  parseFriendCode,
  requestTag,
  sealFor,
  sealRequest,
  unb64url,
} from '../src/core/friend-crypto.ts';
import { FRIENDS_KEY, FriendsService, MAX_IN_REQUESTS, type FriendsEvent } from '../src/core/friends.ts';
import { createMemoryStore } from '../src/core/storage.ts';
import { MockMqttNet } from './helpers/mock-mqtt.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 4000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await sleep(5);
  }
}
const ITER = 1000;
const enc = new TextEncoder();

type Opts = Partial<ConstructorParameters<typeof FriendsService>[0]>;
function page(net: MockMqttNet, tag: string, name: string, extra: Opts = {}) {
  const store = extra.store ?? createMemoryStore();
  const events: FriendsEvent[] = [];
  let nm = name;
  const svc = new FriendsService({ store, brokers: net.urls, connect: net.connector(tag), name: () => nm, kdfIterations: ITER, connectTimeoutMs: 500, reconnectMs: 100, ...extra });
  svc.on((e) => events.push(e));
  return { svc, store, events, tag, rename: (n: string) => (nm = n) };
}
type P = ReturnType<typeof page>;
async function befriend(a: P, b: P) {
  await Promise.all([a.svc.start(), b.svc.start()]);
  await until(() => a.svc.connected() && b.svc.connected());
  await a.svc.addByCode(formatFriendCode(b.svc.me.code));
  await until(() => b.svc.incomingRequests().length === 1);
  await b.svc.acceptRequest(a.svc.me.fp);
  await until(() => a.svc.isFriend(b.svc.me.fp));
  await until(() => a.svc.friend(b.svc.me.fp)?.presence === 'online' && b.svc.friend(a.svc.me.fp)?.presence === 'online');
}
const stopAll = (...ps: P[]) => ps.forEach((p) => p.svc.stop());

// ---------------------------------------------------------------- codes

describe('friend codes (tester)', () => {
  it('lenient parse: lowercase, spaces, dots, underscores, link with query, encoded hash', () => {
    expect(parseFriendCode('  khod-7f3k-q9zd  ')).toBe('7F3KQ9ZD');
    expect(parseFriendCode('KHOD 7F3K Q9ZD')).toBe('7F3KQ9ZD');
    expect(parseFriendCode('khod_7f3k.q9zd')).toBe('7F3KQ9ZD');
    expect(parseFriendCode('7f3kq9zd')).toBe('7F3KQ9ZD');
    expect(parseFriendCode('https://x.y/a/?v=1#friend=KHOD-7F3K-Q9ZD&x=1')).toBe('7F3KQ9ZD');
    expect(parseFriendCode('https://x.y/#friend=KHOD%2D7F3K%2DQ9ZD')).toBe('7F3KQ9ZD');
    expect(parseFriendCode(friendLink('https://x.y/a/b/?q#h', '7F3KQ9ZD'))).toBe('7F3KQ9ZD');
    // confusable / foreign letters are not silently accepted
    expect(parseFriendCode('KHOD-7F3K-Q9Z1')).toBeNull(); // 1 is not in the alphabet
    expect(parseFriendCode('KHOD-7F3K-Q9ZI')).toBeNull();
    expect(parseFriendCode('КНОD-7F3K-Q9ZD')).toBeNull(); // Cyrillic К Н О
    expect(parseFriendCode('KHOD-7F3K-Q9ZD-X')).toBeNull();
  });

  it('BUG-048: input with a stray «%» (or a broken link) returns null instead of throwing URIError', () => {
    expect(() => parseFriendCode('KHOD-7F3K-Q9Z%')).not.toThrow();
    expect(() => parseFriendCode('https://x.y/#friend=KHOD-7F3K-%E0%A4%A')).not.toThrow();
    expect(() => parseFriendCode('100%')).not.toThrow();
  });
});

// ---------------------------------------------------------------- envelopes / security

describe('mailbox security (tester)', () => {
  it('a message sealed for another key, a moved topic, junk and oversize are all dropped', async () => {
    const a = await loadIdentity(createMemoryStore());
    const b = await loadIdentity(createMemoryStore());
    const c = await loadIdentity(createMemoryStore());
    const topic = `${await mailboxPrefix(b.fp)}/e/${await pairTag(a.fp, b.fp)}`;
    const forC = await sealFor(a, c.dh, topic, { t: 'ping', to: b.fp });
    expect(await openMine(b, topic, forC)).toBeNull();
    const ok = await sealFor(a, b.dh, topic, { t: 'ping', to: b.fp });
    expect(await openMine(b, topic + 'x', ok)).toBeNull();
    for (const junk of ['', 'e1.', 'e1.a.b', 'e1..', 'r1.' + 'A'.repeat(100), '{"s":1}', 'e1.' + 'A'.repeat(7000), ok.slice(0, -4) + 'AAAA'])
      expect(await openMine(b, topic, junk)).toBeNull();
  });

  it('BUG-049: a friend request re-wrapped with another ECDH key (anyone who knows the code) is rejected', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const a = page(net, 'a', 'Аня');
    const bStore = createMemoryStore();
    const bId = await loadIdentity(bStore); // Борис is offline; only his code is known
    const mallory = await loadIdentity(createMemoryStore());
    await a.svc.start();
    await until(() => a.svc.connected());
    await a.svc.addByCode(formatFriendCode(bId.code));
    await until(() => net.broker(0).retained.size === 1);
    const [topic, payload] = [...net.broker(0).retained][0];
    // Mallory knows the code (it is in every shared link) → the inbox key; she swaps the unsigned `d`
    const box = await codeInbox(bId.code, ITER);
    const raw = unb64url(payload.slice(3))!;
    const inner = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: enc.encode(topic) }, box.key, raw.subarray(12))));
    expect(inner.s).toBe(a.svc.me.pub);
    inner.d = mallory.dh;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(topic) }, box.key, enc.encode(JSON.stringify(inner))));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv);
    out.set(ct, 12);
    const forged = 'r1.' + b64url(out);
    const opened = await openRequest(box.key, topic, forged);
    // either rejected, or at least it must not carry Mallory's key under Аня's identity
    expect(opened === null || opened.dh === a.svc.me.dh).toBe(true);
    // end to end: the forged copy replaces the retained one before Борис comes online
    net.broker(0).inject(topic, forged, true);
    const b = page(net, 'b', 'Борис', { store: bStore });
    await b.svc.start();
    await sleep(200);
    for (const r of b.svc.incomingRequests()) {
      expect(r.fp).toBe(a.svc.me.fp);
      expect(r.dh).toBe(a.svc.me.dh);
    }
    if (b.svc.incomingRequests().length) {
      await b.svc.acceptRequest(a.svc.me.fp);
      await sleep(100);
      // Борис's answer, sealed for «Аня», must not be readable by Mallory
      const sTopic = `${await mailboxPrefix(a.svc.me.fp)}/s/${await pairTag(a.svc.me.fp, b.svc.me.fp)}`;
      const acc = net.broker(0).log.filter((m) => m.topic === sTopic && m.payload).pop();
      if (acc) expect(await openMine(mallory, sTopic, acc.payload)).toBeNull();
    }
    stopAll(a, b);
  });

  it('BUG-050: requests from many throw-away keys do not grow the stored state without bound', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const b = page(net, 'b', 'Борис');
    await b.svc.start();
    await until(() => b.svc.connected());
    const box = await codeInbox(b.svc.me.code, ITER);
    const N = 70;
    for (let i = 0; i < N; i++) {
      const id = await loadIdentity(createMemoryStore());
      const topic = `${box.prefix}/r/${await requestTag(id.fp)}`;
      net.broker(0).inject(topic, await sealRequest(id, box.key, topic, { t: 'req', to: b.svc.me.code, n: Date.now(), ts: Date.now(), name: 'spam' + i }), true);
      if (i % 20 === 19) await sleep(1100); // stay under the per-second budget
    }
    await sleep(300);
    expect(b.svc.incomingRequests()).toHaveLength(MAX_IN_REQUESTS);
    await b.svc.declineRequest(b.svc.incomingRequests()[0].fp); // any save
    const data = JSON.parse(b.store.get(FRIENDS_KEY)!);
    // counters of senders that are neither friends nor pending requests should not be kept forever
    expect(Object.keys(data.lastN).length).toBeLessThanOrEqual(MAX_IN_REQUESTS + 5);
    stopAll(b);
  }, 20000);

  it('BUG-051: junk flooding the public code inbox does not starve a friend\'s invitation', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    await befriend(a, b);
    await sleep(1100);
    const box = await codeInbox(b.svc.me.code, ITER); // anyone with Борис's link can do this
    for (let i = 0; i < 150; i++) net.broker(0).inject(`${box.prefix}/r/${'0'.repeat(32)}`, 'r1.' + 'A'.repeat(60));
    const inv = await a.svc.invite(b.svc.me.fp, { kind: 'game', room: 'abc234', color: 'w', time: 'none' });
    expect(inv).not.toBeNull();
    await sleep(300);
    expect(b.svc.invites.in.has(inv!.id)).toBe(true);
    stopAll(a, b);
  });

  it('replay of an old retained `acc` / `rm` after re-adding is ignored; forged `rm` from a stranger ignored', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    const m = page(net, 'm', 'Мэллори');
    await befriend(a, b);
    await m.svc.start();
    await until(() => m.svc.connected());
    // stranger sends `rm` to b pretending… with her own key → not a friend, nothing happens
    const sTopic = `${await mailboxPrefix(b.svc.me.fp)}/s/${await pairTag(m.svc.me.fp, b.svc.me.fp)}`;
    net.broker(0).inject(sTopic, await sealFor(m.svc.me, b.svc.me.dh, sTopic, { t: 'rm', to: b.svc.me.fp, n: Date.now(), ts: Date.now() }));
    await sleep(80);
    expect(b.svc.isFriend(a.svc.me.fp)).toBe(true);
    // b removes a → `rm`; a re-adds; then the old `rm` is replayed → ignored
    await b.svc.remove(a.svc.me.fp);
    await until(() => !a.svc.isFriend(b.svc.me.fp));
    const aS = `${await mailboxPrefix(a.svc.me.fp)}/s/${await pairTag(a.svc.me.fp, b.svc.me.fp)}`;
    const oldRm = net.broker(0).log.filter((x) => x.topic === aS && x.payload).pop()!;
    await b.svc.addByCode(formatFriendCode(a.svc.me.code));
    await until(() => a.svc.incomingRequests().length === 1);
    await a.svc.acceptRequest(b.svc.me.fp);
    await until(() => b.svc.isFriend(a.svc.me.fp) && a.svc.isFriend(b.svc.me.fp));
    net.broker(0).inject(aS, oldRm.payload);
    await sleep(100);
    expect(a.svc.isFriend(b.svc.me.fp)).toBe(true);
    stopAll(a, b, m);
  });

  it('oversized and malformed invitations from a friend are dropped; huge names are cut', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    await befriend(a, b);
    const topic = `${await mailboxPrefix(b.svc.me.fp)}/e/${await pairTag(a.svc.me.fp, b.svc.me.fp)}`;
    const send = async (body: Record<string, unknown>) => net.broker(0).inject(topic, await sealFor(a.svc.me, b.svc.me.dh, topic, { to: b.svc.me.fp, ts: Date.now(), ...body }));
    let n = 0;
    const base = { t: 'inv', iid: 'iid-aaaaaaaa', kind: 'game', room: 'abc234', color: 'w', time: 'none', exp: Date.now() + 120_000 };
    await send({ ...base, id: 'id-0000001', room: 'ABC234' });
    await send({ ...base, id: 'id-0000002', room: 'abc234; drop' });
    await send({ ...base, id: 'id-0000003', kind: 'stream' });
    await send({ ...base, id: 'id-0000004', iid: 'x' });
    await send({ ...base, id: 'id-0000005', exp: 'soon' });
    await send({ ...base, id: 'short' });
    await send({ ...base, id: 'id-0000006', name: 'x'.repeat(2500) }); // body < 3000, name cut to 24
    await sleep(150);
    n = b.events.filter((e) => e.type === 'invite').length;
    expect(n).toBe(1);
    expect(b.svc.friend(a.svc.me.fp)!.name.length).toBeLessThanOrEqual(24);
    stopAll(a, b);
  });
});

// ---------------------------------------------------------------- requests

describe('friend requests (tester)', () => {
  it('duplicate request → one incoming request; sending again answers «pending»', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    await Promise.all([a.svc.start(), b.svc.start()]);
    await until(() => a.svc.connected() && b.svc.connected());
    expect(await a.svc.addByCode(formatFriendCode(b.svc.me.code))).toEqual({ ok: true, result: 'sent' });
    expect(await a.svc.addByCode('khod ' + b.svc.me.code.toLowerCase())).toEqual({ ok: true, result: 'pending' });
    await sleep(100);
    expect(b.svc.incomingRequests()).toHaveLength(1);
    expect(a.svc.outgoingRequests()).toHaveLength(1);
    stopAll(a, b);
  });

  it('requests both ways at the same moment → friends on both sides, nothing left pending or retained', async () => {
    const net = new MockMqttNet();
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    await Promise.all([a.svc.start(), b.svc.start()]);
    await until(() => a.svc.connected() && b.svc.connected());
    await Promise.all([a.svc.addByCode(formatFriendCode(b.svc.me.code)), b.svc.addByCode(formatFriendCode(a.svc.me.code))]);
    await until(() => a.svc.isFriend(b.svc.me.fp) && b.svc.isFriend(a.svc.me.fp));
    await sleep(300);
    expect(a.svc.outgoingRequests()).toEqual([]);
    expect(b.svc.outgoingRequests()).toEqual([]);
    expect(a.svc.incomingRequests()).toEqual([]);
    expect(b.svc.incomingRequests()).toEqual([]);
    expect(a.svc.friends()).toHaveLength(1);
    expect(b.svc.friends()).toHaveLength(1);
    for (const br of net.brokers.values()) expect([...br.retained.keys()]).toEqual([]);
    stopAll(a, b);
  });

  it('remove → the removed friend cannot invite (service refuses, forged invite dropped); rename propagates', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    await befriend(a, b);
    a.rename('Аня М.');
    a.svc.activityChanged();
    await until(() => b.svc.friend(a.svc.me.fp)?.name === 'Аня М.');
    await b.svc.remove(a.svc.me.fp);
    await until(() => !a.svc.isFriend(b.svc.me.fp));
    expect(await a.svc.invite(b.svc.me.fp, { kind: 'game', room: 'abc234', color: 'w', time: 'none' })).toBeNull();
    const topic = `${await mailboxPrefix(b.svc.me.fp)}/e/${await pairTag(a.svc.me.fp, b.svc.me.fp)}`;
    net.broker(0).inject(topic, await sealFor(a.svc.me, b.svc.me.dh, topic, { t: 'inv', to: b.svc.me.fp, id: 'blocked-0001', iid: 'blocked-iv-01', ts: Date.now(), exp: Date.now() + 60_000, kind: 'game', room: 'abc234', color: 'w', time: 'none' }));
    await sleep(100);
    expect(b.svc.invites.open()).toHaveLength(0);
    stopAll(a, b);
  });
});

// ---------------------------------------------------------------- invitations

describe('invitations (tester)', () => {
  it('double accept → one answer; several friends inviting at once stack newest first', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const b = page(net, 'b', 'Борис');
    const others = ['Аня', 'Вера', 'Гоша', 'Дина'].map((n, i) => page(net, 'o' + i, n));
    for (const o of others) await befriend(o, b);
    for (const [i, o] of others.entries()) {
      await o.svc.invite(b.svc.me.fp, { kind: 'game', room: `abc23${i + 2}`, color: 'w', time: 'none' });
      await sleep(30);
    }
    await until(() => b.svc.invites.open().length === 4);
    const open = b.svc.invites.open();
    expect(open.map((x) => x.room)).toEqual(['abc235', 'abc234', 'abc233', 'abc232']);
    const first = await b.svc.answerInvite(open[0].id, 'accept');
    const second = await b.svc.answerInvite(open[0].id, 'accept');
    expect(first?.state).toBe('accepting');
    expect(second).toBeNull();
    await until(() => others[3].svc.invites.out.get(b.svc.me.fp)?.state === 'accepted');
    stopAll(b, ...others);
  }, 20000);

  it('BUG-052: the inviter closes the app → the friend\'s invitation closes (the room is gone)', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    await befriend(a, b);
    await sleep(50);
    const inv = await a.svc.invite(b.svc.me.fp, { kind: 'game', room: 'abc234', color: 'w', time: 'none' });
    await until(() => b.svc.invites.in.has(inv!.id));
    a.svc.stop(); // pagehide: the «offline» goodbye goes out
    await until(() => b.svc.friend(a.svc.me.fp)?.presence === 'offline');
    expect(b.svc.invites.open()).toHaveLength(0);
    b.svc.stop();
  });

  it('BUG-053: «Принять» in the last second on the friend\'s countdown is not lost on the inviter\'s side', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    let t = Date.now();
    const now = () => t;
    const a = page(net, 'a', 'Аня', { now });
    const b = page(net, 'b', 'Борис', { now });
    await befriend(a, b);
    const inv = await a.svc.invite(b.svc.me.fp, { kind: 'game', room: 'abc234', color: 'w', time: 'none' });
    t += 150; // the invitation travels 150 ms
    await until(() => b.svc.invites.in.has(inv!.id));
    t += 119_800; // the friend's ring shows 0:01 — 50 ms before the inviter's 2 minutes are over
    const got = await b.svc.answerInvite(inv!.id, 'accept');
    expect(got?.state).toBe('accepting'); // the friend goes to the room…
    t += 150; // …and the answer travels 150 ms back
    await until(() => a.svc.invites.out.get(b.svc.me.fp)?.state !== 'waiting' || false, 500).catch(() => {});
    a.svc.invites.tick();
    expect(a.svc.invites.out.get(b.svc.me.fp)?.state).toBe('accepted'); // not «expired» → room dropped
    stopAll(a, b);
  });

  it('BUG-054: two tabs of one profile — closing one does not show the player offline to friends', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    await befriend(a, b);
    const a2 = page(net, 'a2', 'Аня', { store: a.store });
    await a2.svc.start();
    await until(() => a2.svc.connected());
    expect(a2.svc.me.fp).toBe(a.svc.me.fp);
    await sleep(100);
    a.svc.stop(); // tab 1 closed, tab 2 still open and connected
    await sleep(200);
    expect(a2.svc.connected()).toBe(true);
    expect(b.svc.friend(a.svc.me.fp)?.presence).not.toBe('offline');
    stopAll(a2, b);
  });

  it('two tabs: an invitation answered in one tab is settled in the other (no second answer)', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    await befriend(a, b);
    const b2 = page(net, 'b2', 'Борис', { store: b.store });
    await b2.svc.start();
    await until(() => b2.svc.connected());
    const inv = await a.svc.invite(b.svc.me.fp, { kind: 'game', room: 'abc234', color: 'w', time: 'none' });
    await until(() => b.svc.invites.in.has(inv!.id) && b2.svc.invites.in.has(inv!.id));
    await b.svc.answerInvite(inv!.id, 'decline');
    b2.svc.invites.settled(inv!.id, 'decline'); // what the BroadcastChannel does in the browser
    expect(await b2.svc.answerInvite(inv!.id, 'accept')).toBeNull();
    await until(() => a.svc.invites.out.get(b.svc.me.fp)?.state === 'declined');
    stopAll(a, b, b2);
  });
});
