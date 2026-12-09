import { describe, expect, it } from 'vitest';
import { FRIEND_CODE_RE, formatFriendCode, friendLink } from '../design/social.ts';
import {
  codeInbox,
  codeOf,
  createIdentityRecord,
  displayCode,
  IDENTITY_KEY,
  loadIdentity,
  mailboxPrefix,
  openMine,
  openRequest,
  pairTag,
  parseFriendCode,
  requestTag,
  sealFor,
  sealRequest,
} from '../src/core/friend-crypto.ts';
import { cleanName, FRIENDS_KEY, FriendsService, MAX_IN_REQUESTS, type FriendsEvent } from '../src/core/friends.ts';
import { InviteBook, parseInviteGame } from '../src/core/invites.ts';
import { fingerprint } from '../src/core/room-p2p.ts';
import { createMemoryStore } from '../src/core/storage.ts';
import { MockMqttNet } from './helpers/mock-mqtt.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await sleep(5);
  }
}
const ITER = 1000;

describe('friend codes', () => {
  it('code from a fingerprint: format, alphabet, stable', async () => {
    const id = await loadIdentity(createMemoryStore());
    expect(id.code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/);
    expect(displayCode(id.fp)).toMatch(FRIEND_CODE_RE);
    expect(codeOf(id.fp)).toBe(id.code);
    expect(id.fp).toBe(fingerprint(id.pub));
  });
  it('parse is lenient: case, spaces, dashes, prefix, full link; rejects bad input', () => {
    expect(parseFriendCode('khod 7f3k q9zd')).toBe('7F3KQ9ZD');
    expect(parseFriendCode('7F3K-Q9ZD')).toBe('7F3KQ9ZD');
    expect(parseFriendCode('https://x.y/khod/#friend=KHOD-7F3K-Q9ZD')).toBe('7F3KQ9ZD');
    expect(parseFriendCode(friendLink('https://a.b/c/#old', '7F3KQ9ZD'))).toBe('7F3KQ9ZD');
    expect(parseFriendCode('KHOD-7F3K-Q9Z')).toBeNull();
    expect(parseFriendCode('KHOD-7F3K-Q9Z0')).toBeNull(); // 0 is not in the alphabet
    expect(parseFriendCode('KHOD-7F3K-Q9ZO')).toBeNull();
    expect(parseFriendCode('')).toBeNull();
    expect(formatFriendCode('7F3KQ9ZD')).toBe('KHOD-7F3K-Q9ZD');
  });
  it('identity persists in the store and is reloaded', async () => {
    const store = createMemoryStore();
    const a = await loadIdentity(store);
    const b = await loadIdentity(store);
    expect(b.fp).toBe(a.fp);
    expect(b.dh).toBe(a.dh);
    store.set(IDENTITY_KEY, '{"junk":1}');
    const c = await loadIdentity(store);
    expect(c.fp).not.toBe(a.fp);
  });
  it('names are cleaned', () => {
    expect(cleanName('  Аня‮\u0000 ')).toBe('Аня');
    expect(cleanName('x'.repeat(40))).toHaveLength(24);
    expect(cleanName(5)).toBe('');
  });
});

describe('crypto envelope', () => {
  it('sealed for the recipient: opens, carries keys, binds the topic', async () => {
    const a = await loadIdentity(createMemoryStore());
    const b = await loadIdentity(createMemoryStore());
    const c = await loadIdentity(createMemoryStore());
    const topic = `${await mailboxPrefix(b.fp)}/e/${await pairTag(a.fp, b.fp)}`;
    const p = await sealFor(a, b.dh, topic, { t: 'ping', to: b.fp, x: 1 });
    expect(p.startsWith('e1.')).toBe(true);
    expect(p).not.toContain('ping');
    const m = await openMine(b, topic, p);
    expect(m?.fp).toBe(a.fp);
    expect(m?.dh).toBe(a.dh);
    expect(m?.body).toEqual({ t: 'ping', to: b.fp, x: 1 });
    // another recipient cannot open it
    expect(await openMine(c, topic, p)).toBeNull();
    // moved to another topic → AAD + signature fail
    expect(await openMine(b, topic.replace('/e/', '/s/'), p)).toBeNull();
    // tampering
    const parts = p.split('.');
    const flipped = parts[2].slice(0, 20) + (parts[2][20] === 'A' ? 'B' : 'A') + parts[2].slice(21);
    expect(await openMine(b, topic, `${parts[0]}.${parts[1]}.${flipped}`)).toBeNull();
    expect(await openMine(b, topic, 'junk')).toBeNull();
    expect(await openMine(b, topic, 'e1.' + 'A'.repeat(7000))).toBeNull();
  });
  it('a valid envelope with a forged signer is rejected', async () => {
    const a = await loadIdentity(createMemoryStore());
    const b = await loadIdentity(createMemoryStore());
    const mallory = await loadIdentity(createMemoryStore());
    const topic = 'khod/f1/x/e/y';
    // mallory signs with its own key but claims a's public key
    const fake = { ...mallory, pub: a.pub };
    const p = await sealFor(fake, b.dh, topic, { t: 'ping' });
    expect(await openMine(b, topic, p)).toBeNull();
  });
  it('code inbox: request opens only with the code key', async () => {
    const a = await loadIdentity(createMemoryStore());
    const box = await codeInbox('7F3KQ9ZD', ITER);
    const other = await codeInbox('7F3KQ9ZE', ITER);
    expect(box.prefix).toMatch(/^khod\/f1\/[0-9a-f]{32}$/);
    expect(box.prefix).not.toBe(other.prefix);
    const topic = `${box.prefix}/r/${await requestTag(a.fp)}`;
    const p = await sealRequest(a, box.key, topic, { t: 'req', to: '7F3KQ9ZD', name: 'Аня' });
    expect(p).not.toContain('Аня');
    expect((await openRequest(box.key, topic, p))?.fp).toBe(a.fp);
    expect(await openRequest(other.key, topic, p)).toBeNull();
  });
  it('identity record round trip', async () => {
    const r = await createIdentityRecord();
    expect(r.v).toBe(1);
    expect(typeof r.sk).toBe('object');
  });
});

describe('invite state machine', () => {
  const game = { kind: 'game' as const, room: 'abc234', color: 'w' as const, time: '5+3' };
  it('sender: waiting → accepted / declined / expired / cancelled; one at a time', () => {
    let t = 1000;
    const book = new InviteBook(() => t, 120_000);
    const inv = book.send('id00000001', 'kfriend', game)!;
    expect(inv.state).toBe('waiting');
    expect(book.send('id00000002', 'kfriend', game)).toBeNull();
    expect(book.answered('kfriend', 'wrong-id-1', 'accept')).toBeNull();
    expect(book.answered('kother', 'id00000001', 'accept')).toBeNull();
    expect(book.answered('kfriend', 'id00000001', 'decline')?.state).toBe('declined');
    expect(book.answered('kfriend', 'id00000001', 'accept')).toBeNull(); // terminal
    const b = book.send('id00000003', 'kfriend', game)!;
    t += 119_999;
    book.tick();
    expect(b.state).toBe('waiting');
    t += 1;
    book.tick();
    expect(b.state).toBe('expired');
    t += 10_001;
    expect(book.answered('kfriend', 'id00000003', 'accept')).toBeNull(); // too late, even with the grace period
    // BUG-053: an acceptance right after the sender's expiry (the friend pressed in the last second) still counts
    const late = book.send('id00000005', 'kfriend', game)!;
    t += 120_000 + 300;
    book.tick();
    expect(late.state).toBe('expired');
    expect(book.answered('kfriend', 'id00000005', 'decline')).toBeNull();
    expect(book.answered('kfriend', 'id00000005', 'accept')?.state).toBe('accepted');
    const c = book.send('id00000004', 'kfriend', game)!;
    expect(book.cancel('kfriend')?.state).toBe('cancelled');
    expect(c.state).toBe('cancelled');
    expect(book.cancel('kfriend')).toBeNull();
  });
  it('receiver: dedupe, later, accept, decline, expiry, replacement, cancel', () => {
    let t = 0;
    const book = new InviteBook(() => t, 120_000);
    const a = book.received('inv0000001', 'kf', game, 120_000)!;
    expect(a.state).toBe('pending');
    expect(book.received('inv0000001', 'kf', game, 120_000)).toBeNull(); // repeat
    expect(book.answer('inv0000001', 'later')?.state).toBe('later');
    expect(book.answer('inv0000001', 'later')).toBeNull();
    expect(book.open()).toHaveLength(1);
    // a new one from the same friend replaces it
    const b = book.received('inv0000002', 'kf', game, 120_000)!;
    expect(a.state).toBe('replaced');
    expect(book.answer('inv0000001', 'accept')).toBeNull();
    expect(book.answer('inv0000002', 'accept')?.state).toBe('accepting');
    book.joined('inv0000002');
    expect(b.state).toBe('accepted');
    // ttl is capped and counted on our clock
    const c = book.received('inv0000003', 'kg', game, 10 * 60_000)!;
    expect(c.expiresAt - t).toBe(120_000);
    expect(book.received('inv0000004', 'kh', game, -5)).toBeNull();
    t += 120_000;
    book.tick();
    expect(c.state).toBe('expired');
    expect(book.answer('inv0000003', 'accept')).toBeNull();
    const d = book.received('inv0000005', 'kg', game, 60_000)!;
    expect(book.cancelled('kx', 'inv0000005')).toBeNull(); // only the sender cancels
    expect(book.cancelled('kg', 'inv0000005')?.state).toBe('cancelled');
    expect(d.state).toBe('cancelled');
    const e = book.received('inv0000006', 'kg', game, 60_000)!;
    expect(book.answer('inv0000006', 'decline')?.state).toBe('declined');
    expect(e.state).toBe('declined');
  });
  it('validates the game part', () => {
    expect(parseInviteGame({ kind: 'game', room: 'abc234', color: 'b', time: '3+2' })).toEqual({ kind: 'game', room: 'abc234', color: 'b', time: '3+2' });
    expect(parseInviteGame({ kind: 'fischer', room: 'abc234', color: 'random', time: '3+2' })?.time).toBe('none');
    expect(parseInviteGame({ kind: 'game', room: 'ABC234', color: 'b' })).toBeNull();
    expect(parseInviteGame({ kind: 'stream', room: 'abc234', color: 'b' })).toBeNull();
    expect(parseInviteGame({ kind: 'game', room: 'abc234', color: 'x' })).toBeNull();
    expect(parseInviteGame({ kind: 'game', room: 'abc234', color: 'w', time: '1+0' })?.time).toBe('none');
  });
});

// ---------------------------------------------------------------- mailbox over mock brokers

function page(net: MockMqttNet, tag: string, name: string, extra: Partial<ConstructorParameters<typeof FriendsService>[0]> = {}) {
  const store = createMemoryStore();
  const events: FriendsEvent[] = [];
  const svc = new FriendsService({ store, brokers: net.urls, connect: net.connector(tag), name: () => name, kdfIterations: ITER, connectTimeoutMs: 500, reconnectMs: 100, ...extra });
  svc.on((e) => events.push(e));
  return { svc, store, events, tag };
}
async function befriend(a: ReturnType<typeof page>, b: ReturnType<typeof page>) {
  await Promise.all([a.svc.start(), b.svc.start()]);
  await until(() => a.svc.connected() && b.svc.connected());
  const r = await a.svc.addByCode(formatFriendCode(b.svc.me.code));
  expect(r).toEqual({ ok: true, result: 'sent' });
  await until(() => b.svc.incomingRequests().length === 1);
  expect(b.svc.incomingRequests()[0].name).toBe(a.svc.myName);
  await b.svc.acceptRequest(a.svc.me.fp);
  await until(() => a.svc.isFriend(b.svc.me.fp));
}

describe('mailbox', () => {
  it('request → accept → friends on both sides; presence; brokers see no names', async () => {
    const net = new MockMqttNet();
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    await befriend(a, b);
    expect(b.svc.isFriend(a.svc.me.fp)).toBe(true);
    expect(a.svc.outgoingRequests()).toHaveLength(0);
    expect(a.svc.friend(b.svc.me.fp)?.name).toBe('Борис');
    await until(() => a.svc.friend(b.svc.me.fp)?.presence === 'online' && b.svc.friend(a.svc.me.fp)?.presence === 'online');
    expect(a.events.some((e) => e.type === 'friendAdded')).toBe(true);
    // retained state and requests are cleared after the handshake
    await sleep(100);
    for (const br of net.brokers.values()) expect([...br.retained.keys()]).toEqual([]);
    const log = [...net.brokers.values()].flatMap((x) => x.log);
    expect(log.length).toBeGreaterThan(4);
    for (const m of log) {
      expect(m.topic).toMatch(/^khod\/f1\/[0-9a-f]{32}\/(r|s|e)\/[0-9a-f]{32}$/);
      expect(m.payload).not.toMatch(/Аня|Борис|ping|req/);
    }
    a.svc.stop();
    await until(() => b.svc.friend(a.svc.me.fp)?.presence === 'offline');
    b.svc.stop();
  });

  it('request reaches a friend who comes online later (retained); mutual requests', async () => {
    const net = new MockMqttNet();
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    // b exists but is offline: only its code is known
    const bId = await loadIdentity(b.store);
    await a.svc.start();
    await until(() => a.svc.connected());
    await a.svc.addByCode(formatFriendCode(bId.code));
    await sleep(50);
    await b.svc.start();
    await until(() => b.svc.incomingRequests().length === 1);
    // b also types a's code → mutual → accepted at once
    const r = await b.svc.addByCode(formatFriendCode(a.svc.me.code));
    expect(r).toEqual({ ok: true, result: 'accepted' });
    await until(() => a.svc.isFriend(b.svc.me.fp) && b.svc.isFriend(a.svc.me.fp));
    expect(await a.svc.addByCode(formatFriendCode(b.svc.me.code))).toEqual({ ok: false, error: 'Уже в друзьях' });
    expect((await a.svc.addByCode(formatFriendCode(a.svc.me.code))).ok).toBe(false);
    expect((await a.svc.addByCode('KHOD-0000-0000')).ok).toBe(false);
    a.svc.stop();
    b.svc.stop();
  });

  it('dedup across brokers, replay protection, expiry, invite flow', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt', 'wss://b2.test/mqtt', 'wss://b3.test/mqtt']);
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    await befriend(a, b);
    const inv = await a.svc.invite(b.svc.me.fp, { kind: 'game', room: 'abc234', color: 'b', time: '5+3' });
    expect(inv?.state).toBe('waiting');
    await until(() => b.events.some((e) => e.type === 'invite'));
    await sleep(50);
    // three brokers, one toast
    expect(b.events.filter((e) => e.type === 'invite')).toHaveLength(1);
    const got = b.svc.invites.open()[0];
    expect(got).toMatchObject({ from: a.svc.me.fp, room: 'abc234', color: 'b', time: '5+3', kind: 'game' });
    // replay the raw invite later: ignored (same id)
    const raw = net.broker(0).log.filter((m) => m.topic.includes('/e/')).pop()!;
    const before = b.events.length;
    net.broker(0).inject(raw.topic, raw.payload);
    await sleep(50);
    expect(b.events.slice(before).some((e) => e.type === 'invite')).toBe(false);
    // second invite while waiting is refused
    expect(await a.svc.invite(b.svc.me.fp, { kind: 'game', room: 'abc235', color: 'b', time: 'none' })).toBeNull();
    // accept → sender sees accepted
    await b.svc.answerInvite(got.id, 'accept');
    await until(() => a.svc.invites.out.get(b.svc.me.fp)?.state === 'accepted');
    expect(b.svc.invites.in.get(got.id)?.state).toBe('accepting');
    // decline path
    const inv2 = await a.svc.invite(b.svc.me.fp, { kind: 'fischer', room: 'abc236', color: 'w', time: 'none' });
    await until(() => b.svc.invites.in.has(inv2!.id));
    await b.svc.answerInvite(inv2!.id, 'decline');
    await until(() => a.svc.invites.out.get(b.svc.me.fp)?.state === 'declined');
    // cancel path
    const inv3 = await a.svc.invite(b.svc.me.fp, { kind: 'game', room: 'abc237', color: 'random', time: 'none' });
    await until(() => b.svc.invites.in.has(inv3!.id));
    await a.svc.cancelInvite(b.svc.me.fp);
    await until(() => b.svc.invites.in.get(inv3!.id)?.state === 'cancelled');
    a.svc.stop();
    b.svc.stop();
  });

  it('expiry with a fake clock on both sides', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    let t = Date.now();
    const now = () => t;
    const a = page(net, 'a', 'Аня', { now });
    const b = page(net, 'b', 'Борис', { now });
    await befriend(a, b);
    const inv = await a.svc.invite(b.svc.me.fp, { kind: 'game', room: 'abc234', color: 'w', time: 'none' });
    await until(() => b.svc.invites.in.has(inv!.id));
    t += 120_001;
    a.svc.invites.tick();
    b.svc.invites.tick();
    expect(a.svc.invites.out.get(b.svc.me.fp)?.state).toBe('expired');
    expect(b.svc.invites.in.get(inv!.id)?.state).toBe('expired');
    expect(await b.svc.answerInvite(inv!.id, 'accept')).toBeNull();
    a.svc.stop();
    b.svc.stop();
  });

  it('events with an old timestamp are dropped (replay after the window)', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    let tA = Date.now();
    const a = page(net, 'a', 'Аня', { now: () => tA });
    const b = page(net, 'b', 'Борис');
    await befriend(a, b);
    tA -= 10 * 60_000; // a's clock 10 min behind → its events look stale
    await a.svc.invite(b.svc.me.fp, { kind: 'game', room: 'abc234', color: 'w', time: 'none' });
    await sleep(80);
    expect(b.svc.invites.open()).toHaveLength(0);
    a.svc.stop();
    b.svc.stop();
  });

  it('non-friends cannot invite; unsolicited accept is ignored; removal blocks', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    const m = page(net, 'm', 'Мэллори');
    await befriend(a, b);
    await m.svc.start();
    await until(() => m.svc.connected());
    // mallory forges an invite to b: she knows b's keys (from a request) but is not a friend
    const bRec = { fp: b.svc.me.fp, pub: b.svc.me.pub, dh: b.svc.me.dh };
    const topic = `${await mailboxPrefix(bRec.fp)}/e/${await pairTag(m.svc.me.fp, bRec.fp)}`;
    const forged = await sealFor(m.svc.me, bRec.dh, topic, { t: 'inv', to: bRec.fp, id: 'forged-id-0001', iid: 'forged-iid-001', ts: Date.now(), exp: Date.now() + 60_000, kind: 'game', room: 'abc234', color: 'w', time: 'none' });
    net.broker(0).inject(topic, forged);
    // and an unsolicited accept (would make her a friend of b)
    const sTopic = `${await mailboxPrefix(bRec.fp)}/s/${await pairTag(m.svc.me.fp, bRec.fp)}`;
    net.broker(0).inject(sTopic, await sealFor(m.svc.me, bRec.dh, sTopic, { t: 'acc', to: bRec.fp, n: Date.now(), ts: Date.now(), name: 'M' }));
    // a message re-addressed to b using a's tag
    const aTopic = `${await mailboxPrefix(bRec.fp)}/e/${await pairTag(a.svc.me.fp, bRec.fp)}`;
    net.broker(0).inject(aTopic, await sealFor(m.svc.me, bRec.dh, aTopic, { t: 'ping', to: bRec.fp, id: 'forged-id-0002', ts: Date.now() }));
    await sleep(100);
    expect(b.svc.invites.open()).toHaveLength(0);
    expect(b.svc.isFriend(m.svc.me.fp)).toBe(false);
    // b removes a: a gets dropped on both sides, a can no longer invite b
    await b.svc.remove(a.svc.me.fp);
    expect(b.svc.isBlocked(a.svc.me.fp)).toBe(true);
    await until(() => !a.svc.isFriend(b.svc.me.fp));
    // a asks again → blocked → nothing arrives
    await a.svc.addByCode(formatFriendCode(b.svc.me.code));
    await sleep(100);
    expect(b.svc.incomingRequests()).toHaveLength(0);
    // b adds a again by code → unblocked, request goes out
    await b.svc.addByCode(formatFriendCode(a.svc.me.code));
    await until(() => a.svc.isFriend(b.svc.me.fp) && b.svc.isFriend(a.svc.me.fp));
    a.svc.stop();
    b.svc.stop();
    m.svc.stop();
  });

  it('rate limit per friend: a flood of valid events is cut', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    await befriend(a, b);
    await sleep(100);
    const topic = `${await mailboxPrefix(b.svc.me.fp)}/e/${await pairTag(a.svc.me.fp, b.svc.me.fp)}`;
    let n = 0;
    b.svc.on((e) => {
      if (e.type === 'invite') n++;
    });
    for (let i = 0; i < 12; i++) {
      const p = await sealFor(a.svc.me, b.svc.me.dh, topic, { t: 'inv', to: b.svc.me.fp, id: `flood-id-${String(i).padStart(4, '0')}`, iid: `flood-iv-${String(i).padStart(4, '0')}`, ts: Date.now(), exp: Date.now() + 60_000, kind: 'game', room: 'abc234', color: 'w', time: 'none' });
      net.broker(0).inject(topic, p);
    }
    await sleep(200);
    expect(n).toBe(6); // INVITE_RATE_PER_MIN
    a.svc.stop();
    b.svc.stop();
  });

  it('decline: ignored silently, request cleared; request cap; revoke', async () => {
    const net = new MockMqttNet(['wss://b1.test/mqtt']);
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    await Promise.all([a.svc.start(), b.svc.start()]);
    await until(() => a.svc.connected() && b.svc.connected());
    await a.svc.addByCode(formatFriendCode(b.svc.me.code));
    await until(() => b.svc.incomingRequests().length === 1);
    await b.svc.declineRequest(a.svc.me.fp);
    expect(b.svc.incomingRequests()).toHaveLength(0);
    // a re-sends: ignored for 24 h
    await a.svc.revokeRequest(b.svc.me.code);
    await a.svc.addByCode(formatFriendCode(b.svc.me.code));
    await sleep(80);
    expect(b.svc.incomingRequests()).toHaveLength(0);
    // revoke from someone else removes the pending request
    const c = page(net, 'c', 'Вера');
    await c.svc.start();
    await until(() => c.svc.connected());
    await c.svc.addByCode(formatFriendCode(b.svc.me.code));
    await until(() => b.svc.incomingRequests().length === 1);
    await c.svc.revokeRequest(b.svc.me.code);
    await until(() => b.svc.incomingRequests().length === 0);
    expect(MAX_IN_REQUESTS).toBe(20);
    a.svc.stop();
    b.svc.stop();
    c.svc.stop();
  });

  it('persists friends across a restart; one broker down still works', async () => {
    const net = new MockMqttNet();
    const a = page(net, 'a', 'Аня');
    const b = page(net, 'b', 'Борис');
    await befriend(a, b);
    a.svc.stop();
    expect(JSON.parse(a.store.get(FRIENDS_KEY)!).friends).toHaveLength(1);
    net.block('a2', net.urls[0]);
    const a2 = new FriendsService({ store: a.store, brokers: net.urls, connect: net.connector('a2'), name: () => 'Аня', kdfIterations: ITER, connectTimeoutMs: 300, reconnectMs: 100 });
    await a2.start();
    expect(a2.me.fp).toBe(a.svc.me.fp);
    await until(() => a2.connected());
    await until(() => a2.friend(b.svc.me.fp)?.presence === 'online');
    const inv = await a2.invite(b.svc.me.fp, { kind: 'game', room: 'abc234', color: 'w', time: 'none' });
    await until(() => b.svc.invites.in.has(inv!.id));
    a2.stop();
    b.svc.stop();
  });
});
