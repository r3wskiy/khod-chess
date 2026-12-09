/**
 * Friends & invitations (round 7) — no server and no accounts: a mailbox on the public MQTT relay brokers
 * (the same brokers as the relay of online play, room-relay.ts). See friend-crypto.ts for the identity, the
 * topics and the envelopes, invites.ts for the invitation state machine.
 *
 * Flow
 * - add: A opens B's link / types B's code → A publishes a *retained*, signed request into B's code inbox
 *   (and re-publishes it on every reconnect until answered). B sees it whenever B is online.
 * - B accepts → a retained, signed `acc` (sealed for A's ECDH key) on A's mailbox `s/<pair>`; B clears A's request.
 *   A, having asked for exactly that code, adds B; A's first message tells B to clear its retained `acc`.
 *   Two people adding each other at the same time become friends at once (mutual requests).
 *   Declined requests are dropped silently and the sender is ignored for 24 h.
 * - remove: the friend is removed and *blocked* (requests and messages from that key are ignored until we add them
 *   again by code); they get a retained `rm` and drop us from their list too.
 * - presence: a ping to every friend on start, on every activity change and every 30 s (`want` asks for an
 *   immediate answer, so a newcomer sees who is online at once); a friend silent for 75 s is offline.
 * - invitations: events (never retained), only from friends, 2 min, answered with `inv-a`, cancelled with `inv-x`.
 *
 * Protection: everything sealed + signed (friend-crypto.ts); copies from several brokers and replays are dropped
 * (event ids within a ±5 min window, counters for retained state and requests); global budget of messages per second
 * before decryption, per-friend rate limit, caps on requests and sizes; non-friends can only send `acc` for a request
 * we made; blocked keys are ignored.
 */
import { INVITE_TTL_MS } from '../../design/social.ts';
import {
  codeInbox,
  codeOf,
  CODE_KDF_ITERATIONS,
  loadIdentity,
  mailboxPrefix,
  MAX_FRIEND_PAYLOAD,
  openMine,
  openRequest,
  pairTag,
  parseFriendCode,
  requestTag,
  sealFor,
  sealRequest,
  type FriendIdentity,
  type Opened,
} from './friend-crypto.ts';
import { ID_RE, InviteBook, parseInviteGame, type InInvite, type InviteEvent, type InviteGame, type OutInvite } from './invites.ts';
import { PEER_RE } from './room-p2p.ts';
import type { MqttClientLike, MqttConnect } from './room-relay.ts';
import type { KeyValueStore } from './storage.ts';

export type PresenceState = 'online' | 'ingame' | 'offline';
export interface Activity {
  state: 'online' | 'ingame';
  /** move number in the current game */
  moves?: number;
}

export interface FriendRecord {
  fp: string;
  pub: string;
  dh: string;
  name: string;
  addedAt: number;
  /** last message from them (local clock) */
  lastSeen: number;
}
export interface Friend extends FriendRecord {
  code: string;
  presence: PresenceState;
  moves?: number;
}
export interface IncomingRequest {
  fp: string;
  pub: string;
  dh: string;
  name: string;
  at: number;
}
export interface OutgoingRequest {
  code: string;
  sentAt: number;
}

interface Persisted {
  v: 1;
  friends: FriendRecord[];
  inReq: IncomingRequest[];
  outReq: OutgoingRequest[];
  /** fp → ignore requests until (ms) */
  declined: Record<string, number>;
  blocked: string[];
  /** fp → last counter of retained state / requests */
  lastN: Record<string, number>;
  /** event id → time seen (replay window) */
  seen: Record<string, number>;
}
export const FRIENDS_KEY = 'friends.v1';

export interface FriendsOptions {
  store: KeyValueStore;
  brokers: string[];
  connect: MqttConnect;
  /** player's name (settings.onlineName) */
  name: () => string;
  activity?: () => Activity;
  now?: () => number;
  kdfIterations?: number;
  pingMs?: number;
  offlineMs?: number;
  connectTimeoutMs?: number;
  reconnectMs?: number;
  budgetPerSec?: number;
  identity?: FriendIdentity;
  /** cross-tab sync (browser only) */
  sync?: boolean;
}

export type FriendsStatus = 'connecting' | 'online' | 'offline' | 'off';

export type FriendsEvent =
  | { type: 'change' }
  | { type: 'request'; request: IncomingRequest }
  | { type: 'friendAdded'; friend: FriendRecord }
  | { type: 'friendRemoved'; fp: string }
  | { type: 'invite'; invite: InInvite }
  | { type: 'inviteIn'; invite: InInvite }
  | { type: 'inviteOut'; invite: OutInvite }
  | { type: 'status'; status: FriendsStatus };

export const MAX_FRIENDS = 200;
export const MAX_IN_REQUESTS = 20;
const MAX_OUT_REQUESTS = 30;
const EVENT_WINDOW_MS = 5 * 60_000;
const DECLINE_MS = 24 * 3600_000;
const FRIEND_RATE_PER_MIN = 40;
const INVITE_RATE_PER_MIN = 6;
const PING_REPLY_MIN_MS = 5000;

export const FRIEND_MESSAGES = {
  self: 'Это ваш собственный код',
  bad: 'Такого кода не бывает — проверьте 8 знаков после KHOD',
  already: 'Уже в друзьях',
  offline: 'Нет связи с ретрансляторами — попробуйте позже',
  full: 'Слишком много друзей',
} as const;

export function cleanName(x: unknown): string {
  if (typeof x !== 'string') return '';
  return x.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').trim().slice(0, 24);
}
function randomId(bytes = 12) {
  const a = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(a);
  let s = '';
  for (const x of a) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
/** tab id from a message: a short token, '' for none */
function tabOf(x: unknown): string {
  return typeof x === 'string' && /^[A-Za-z0-9_-]{1,16}$/.test(x) ? x : '';
}
function safe(fn: () => unknown) {
  try {
    fn();
  } catch {
    /* ignore */
  }
}

interface Broker {
  url: string;
  client: MqttClientLike | null;
  up: boolean;
  failed: boolean;
}

export class FriendsService {
  me!: FriendIdentity;
  readonly invites: InviteBook;
  private o: Required<Omit<FriendsOptions, 'identity' | 'activity'>> & { activity: () => Activity };
  private data: Persisted = { v: 1, friends: [], inReq: [], outReq: [], declined: {}, blocked: [], lastN: {}, seen: {} };
  private mailbox = '';
  private inbox: { prefix: string; key: CryptoKey } | null = null;
  private brokers: Broker[];
  private fns = new Set<(e: FriendsEvent) => void>();
  /**
   * fp → tab id → { presence state, moves, last ping time }. One profile may be open in several tabs / windows
   * (BUG-054): the friend is offline only when no tab of theirs is alive.
   */
  private pres = new Map<string, Map<string, { st: PresenceState; mv?: number; at: number }>>();
  /** incoming invitation id → the sender's tab (the tab that hosts the room; BUG-052) */
  private inviteTab = new Map<string, string>();
  /** this page / window: random per service instance */
  readonly tab = randomId(6);
  private lastReply = new Map<string, number>();
  private rate = new Map<string, { at: number; n: number; inv: number }>();
  /** topic → payload re-published on every (re)connect */
  private retainedOut = new Map<string, string>();
  /** fps whose retained `acc` from us still sits on their mailbox */
  private clearOnHello = new Set<string>();
  /** separate budgets: junk on the public code inbox must not starve the mailbox (BUG-051) */
  private budget = { inbox: { at: 0, left: 0 }, mail: { at: 0, left: 0 } };
  private timers: ReturnType<typeof setInterval>[] = [];
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private lastActivity = '';
  private started: Promise<void> | null = null;
  private stopped = false;
  private lastN = 0;
  private bc: BroadcastChannel | null = null;
  private onStorage = (e: StorageEvent) => {
    if (e.key && e.key.endsWith(FRIENDS_KEY)) {
      this.load();
      this.emit({ type: 'change' });
    }
  };
  private onHide = () => this.goodbye();
  private providedIdentity?: FriendIdentity;

  constructor(opts: FriendsOptions) {
    this.o = {
      store: opts.store,
      brokers: opts.brokers,
      connect: opts.connect,
      name: opts.name,
      activity: opts.activity ?? (() => ({ state: 'online' })),
      now: opts.now ?? Date.now,
      kdfIterations: opts.kdfIterations ?? CODE_KDF_ITERATIONS,
      pingMs: opts.pingMs ?? 30_000,
      offlineMs: opts.offlineMs ?? 75_000,
      connectTimeoutMs: opts.connectTimeoutMs ?? 7000,
      reconnectMs: opts.reconnectMs ?? 4000,
      budgetPerSec: opts.budgetPerSec ?? 100,
      sync: opts.sync ?? false,
    };
    this.providedIdentity = opts.identity;
    this.invites = new InviteBook(this.o.now);
    this.invites.on((e: InviteEvent) => {
      if (e.type === 'in') this.emit({ type: 'inviteIn', invite: e.invite });
      else this.emit({ type: 'inviteOut', invite: e.invite });
      this.emit({ type: 'change' });
    });
    this.brokers = this.o.brokers.map((url) => ({ url, client: null, up: false, failed: false }));
    this.load();
  }

  on(fn: (e: FriendsEvent) => void) {
    this.fns.add(fn);
    return () => void this.fns.delete(fn);
  }
  private emit(e: FriendsEvent) {
    for (const fn of [...this.fns]) safe(() => fn(e));
  }

  // ---------------------------------------------------------------- persistence

  private load() {
    try {
      const raw = JSON.parse(this.o.store.get(FRIENDS_KEY) ?? 'null') as Partial<Persisted> | null;
      if (!raw || raw.v !== 1) return;
      const arr = <T>(x: unknown, ok: (y: T) => boolean): T[] => (Array.isArray(x) ? (x as T[]).filter((y) => !!y && typeof y === 'object' && ok(y)) : []);
      const obj = (x: unknown): Record<string, number> => {
        const out: Record<string, number> = {};
        if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) if (typeof v === 'number') out[k] = v;
        return out;
      };
      this.data = {
        v: 1,
        friends: arr<FriendRecord>(raw.friends, (f) => PEER_RE.test(f.fp) && typeof f.pub === 'string' && typeof f.dh === 'string').map((f) => ({ ...f, name: cleanName(f.name), lastSeen: Number(f.lastSeen) || 0, addedAt: Number(f.addedAt) || 0 })),
        inReq: arr<IncomingRequest>(raw.inReq, (r) => PEER_RE.test(r.fp) && typeof r.pub === 'string' && typeof r.dh === 'string').map((r) => ({ ...r, name: cleanName(r.name) })),
        outReq: arr<OutgoingRequest>(raw.outReq, (r) => typeof r.code === 'string' && parseFriendCode(r.code) === r.code),
        declined: obj(raw.declined),
        blocked: Array.isArray(raw.blocked) ? raw.blocked.filter((x) => typeof x === 'string' && PEER_RE.test(x)) : [],
        lastN: obj(raw.lastN),
        seen: obj(raw.seen),
      };
    } catch {
      /* keep defaults */
    }
  }
  private save() {
    const t = this.o.now();
    for (const [id, at] of Object.entries(this.data.seen)) if (t - at > EVENT_WINDOW_MS * 2) delete this.data.seen[id];
    for (const [fp, until] of Object.entries(this.data.declined)) if (until < t) delete this.data.declined[fp];
    // replay counters only for people we know about (BUG-050): friends, pending requests, declined / blocked keys,
    // codes we asked
    const keep = new Set<string>([...this.data.friends.map((f) => f.fp), ...this.data.inReq.map((r) => r.fp), ...Object.keys(this.data.declined), ...this.data.blocked]);
    const asked = new Set(this.data.outReq.map((r) => r.code));
    for (const fp of Object.keys(this.data.lastN)) if (!keep.has(fp) && !asked.has(codeOf(fp))) delete this.data.lastN[fp];
    safe(() => this.o.store.set(FRIENDS_KEY, JSON.stringify(this.data)));
  }

  // ---------------------------------------------------------------- lifecycle

  start(): Promise<void> {
    this.started ??= this.run();
    return this.started;
  }
  private async run() {
    this.me = this.providedIdentity ?? (await loadIdentity(this.o.store));
    this.mailbox = await mailboxPrefix(this.me.fp);
    this.inbox = await codeInbox(this.me.code, this.o.kdfIterations);
    if (this.stopped) return;
    for (const r of this.data.outReq) void this.publishRequest(r.code);
    this.timers.push(setInterval(() => this.pingAll(false), this.o.pingMs));
    this.timers.push(setInterval(() => this.invites.tick(), 1000));
    this.timers.push(setInterval(() => this.presenceSweep(), 5000));
    if (this.o.sync) {
      safe(() => globalThis.addEventListener?.('storage', this.onStorage));
      safe(() => globalThis.addEventListener?.('pagehide', this.onHide));
      safe(() => {
        if (typeof BroadcastChannel !== 'undefined') {
          this.bc = new BroadcastChannel('khod-friends');
          this.bc.onmessage = (e) => {
            const m = e.data as { t?: string; id?: string; a?: string } | null;
            if (m?.t === 'inv' && typeof m.id === 'string' && (m.a === 'accept' || m.a === 'decline')) this.invites.settled(m.id, m.a);
          };
        }
      });
    }
    this.emit({ type: 'status', status: this.status() });
    for (const b of this.brokers) void this.open(b);
  }

  stop() {
    this.goodbye();
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.pingTimer) clearTimeout(this.pingTimer);
    for (const b of this.brokers) {
      const c = b.client;
      b.client = null;
      b.up = false;
      if (c) safe(() => c.end(true));
    }
    safe(() => globalThis.removeEventListener?.('storage', this.onStorage));
    safe(() => globalThis.removeEventListener?.('pagehide', this.onHide));
    safe(() => this.bc?.close());
  }

  /**
   * «I am leaving»: friends see us offline at once instead of after 75 s. Sealing is async, a page that is going
   * away has no time for it — so the goodbyes are sealed in advance with every ping round and sent synchronously.
   */
  private goodbye() {
    if (this.stopped || !this.me) return;
    for (const [fp, g] of this.goodbyes) if (this.isFriend(fp)) this.publish(g.topic, g.payload, false);
    this.goodbyes.clear();
  }
  private goodbyes = new Map<string, { topic: string; payload: string }>();
  private async prepareGoodbye(f: FriendRecord) {
    const topic = await this.topicFor(f, 'e');
    const payload = await sealFor(this.me, f.dh, topic, { t: 'ping', st: 'offline', tab: this.tab, to: f.fp, id: randomId(), ts: this.o.now() });
    this.goodbyes.set(f.fp, { topic, payload });
  }

  status(): FriendsStatus {
    if (!this.brokers.length) return 'off';
    if (this.brokers.some((b) => b.up)) return 'online';
    if (this.brokers.every((b) => b.failed)) return 'offline';
    return 'connecting';
  }
  connected() {
    return this.brokers.some((b) => b.up);
  }

  private async open(b: Broker) {
    const timer = setTimeout(() => {
      if (!b.up) {
        b.failed = true;
        this.emit({ type: 'status', status: this.status() });
      }
    }, this.o.connectTimeoutMs);
    let client: MqttClientLike;
    try {
      client = await this.o.connect(b.url, {
        clientId: 'khodf_' + randomId(9).replace(/[^A-Za-z0-9]/g, 'x'),
        connectTimeout: Math.min(this.o.connectTimeoutMs, 10_000),
        keepalive: 30,
        reconnectPeriod: this.o.reconnectMs,
      });
    } catch {
      clearTimeout(timer);
      b.failed = true;
      this.emit({ type: 'status', status: this.status() });
      return;
    }
    if (this.stopped) {
      safe(() => client.end(true));
      return;
    }
    b.client = client;
    client.on('connect', () => {
      if (this.stopped || b.client !== client) return;
      let pending = 2;
      const done = (err?: unknown) => {
        if (this.stopped || b.client !== client) return;
        if (err) {
          b.failed = true;
          this.emit({ type: 'status', status: this.status() });
          return;
        }
        if (--pending > 0) return;
        clearTimeout(timer);
        const first = !this.brokers.some((x) => x.up);
        b.up = true;
        b.failed = false;
        for (const [topic, payload] of this.retainedOut) safe(() => client.publish(topic, payload, { qos: 0, retain: true }));
        this.emit({ type: 'status', status: this.status() });
        this.emit({ type: 'change' });
        if (first) this.pingAll(true);
      };
      client.subscribe(`${this.mailbox}/#`, { qos: 0 }, done);
      client.subscribe(`${this.inbox!.prefix}/r/+`, { qos: 0 }, done);
    });
    const down = () => {
      if (this.stopped || b.client !== client || !b.up) return;
      b.up = false;
      b.failed = true;
      this.emit({ type: 'status', status: this.status() });
      this.emit({ type: 'change' });
    };
    client.on('close', down);
    client.on('offline', down);
    client.on('error', () => {
      if (!b.up && b.client === client) {
        b.failed = true;
        this.emit({ type: 'status', status: this.status() });
      }
    });
    client.on('message', (topic, payload) => void this.onMessage(topic, payload));
  }

  private publish(topic: string, payload: string, retain: boolean): boolean {
    let sent = false;
    for (const b of this.brokers) {
      if (!b.up || !b.client) continue;
      const c = b.client;
      safe(() => c.publish(topic, payload, { qos: 0, retain }));
      sent = true;
    }
    return sent;
  }
  private publishRetained(topic: string, payload: string) {
    if (payload) this.retainedOut.set(topic, payload);
    else this.retainedOut.delete(topic);
    this.publish(topic, payload, true);
  }

  private nextN() {
    this.lastN = Math.max(this.o.now(), this.lastN + 1);
    return this.lastN;
  }

  // ---------------------------------------------------------------- view

  get myName() {
    return cleanName(this.o.name()) || 'Игрок';
  }
  friends(): Friend[] {
    const t = this.o.now();
    return this.data.friends
      .map((f) => {
        const p = this.livePresence(f.fp, t);
        return { ...f, code: codeOf(f.fp), presence: p ? p.st : 'offline', moves: p ? p.mv : undefined } as Friend;
      })
      .sort((a, b) => {
        const rank = (x: Friend) => (x.presence === 'online' ? 0 : x.presence === 'ingame' ? 1 : 2);
        return rank(a) - rank(b) || b.lastSeen - a.lastSeen || a.name.localeCompare(b.name);
      });
  }
  /** the «best» live tab of a friend: in a game > online; null = offline */
  private livePresence(fp: string, t = this.o.now()): { st: PresenceState; mv?: number } | null {
    let best: { st: PresenceState; mv?: number } | null = null;
    for (const p of this.pres.get(fp)?.values() ?? []) {
      if (p.st === 'offline' || t - p.at >= this.o.offlineMs) continue;
      if (!best || (p.st === 'ingame' && best.st !== 'ingame')) best = { st: p.st, mv: p.mv };
    }
    return best;
  }
  private setPresence(fp: string, tab: string, st: PresenceState, mv: number | undefined, at: number) {
    let m = this.pres.get(fp);
    if (!m) this.pres.set(fp, (m = new Map()));
    if (st === 'offline') {
      m.delete(tab);
      m.delete(''); // the placeholder set when the friendship began
    } else {
      m.set(tab, { st, mv, at });
      // a misbehaving sender must not grow this without bound
      if (m.size > 8) m.delete(m.keys().next().value!);
    }
  }
  friend(fp: string): Friend | null {
    return this.friends().find((f) => f.fp === fp) ?? null;
  }
  incomingRequests(): IncomingRequest[] {
    return [...this.data.inReq];
  }
  outgoingRequests(): OutgoingRequest[] {
    return [...this.data.outReq];
  }
  isFriend(fp: string) {
    return this.data.friends.some((f) => f.fp === fp);
  }
  isBlocked(fp: string) {
    return this.data.blocked.includes(fp);
  }

  // ---------------------------------------------------------------- friend requests

  /** add by code / link; `sent` = request published (or queued until a broker is up) */
  async addByCode(input: string): Promise<{ ok: true; result: 'sent' | 'accepted' | 'pending' } | { ok: false; error: string }> {
    await this.start();
    const code = parseFriendCode(input);
    if (!code) return { ok: false, error: FRIEND_MESSAGES.bad };
    if (code === this.me.code) return { ok: false, error: FRIEND_MESSAGES.self };
    if (this.data.friends.some((f) => codeOf(f.fp) === code)) return { ok: false, error: FRIEND_MESSAGES.already };
    if (this.data.friends.length >= MAX_FRIENDS) return { ok: false, error: FRIEND_MESSAGES.full };
    const theirs = this.data.inReq.find((r) => codeOf(r.fp) === code);
    if (theirs) {
      await this.acceptRequest(theirs.fp);
      return { ok: true, result: 'accepted' };
    }
    // adding someone again lifts the block
    this.data.blocked = this.data.blocked.filter((fp) => codeOf(fp) !== code);
    if (this.data.outReq.some((r) => r.code === code)) {
      await this.publishRequest(code);
      return { ok: true, result: 'pending' };
    }
    this.data.outReq.unshift({ code, sentAt: this.o.now() });
    this.data.outReq = this.data.outReq.slice(0, MAX_OUT_REQUESTS);
    this.save();
    await this.publishRequest(code);
    this.emit({ type: 'change' });
    return { ok: true, result: 'sent' };
  }
  private async requestTopic(code: string) {
    const box = await codeInbox(code, this.o.kdfIterations);
    return { topic: `${box.prefix}/r/${await requestTag(this.me.fp)}`, key: box.key };
  }
  private async publishRequest(code: string) {
    const { topic, key } = await this.requestTopic(code);
    const payload = await sealRequest(this.me, key, topic, { t: 'req', to: code, n: this.nextN(), ts: this.o.now(), name: this.myName });
    if (!this.data.outReq.some((r) => r.code === code)) return; // revoked meanwhile
    this.publishRetained(topic, payload);
  }
  async revokeRequest(code: string) {
    await this.start();
    if (!this.data.outReq.some((r) => r.code === code)) return;
    this.data.outReq = this.data.outReq.filter((r) => r.code !== code);
    this.save();
    this.emit({ type: 'change' });
    const { topic, key } = await this.requestTopic(code);
    this.publish(topic, await sealRequest(this.me, key, topic, { t: 'unreq', to: code, n: this.nextN(), ts: this.o.now() }), false);
    this.publishRetained(topic, '');
  }

  async acceptRequest(fp: string) {
    await this.start();
    const r = this.data.inReq.find((x) => x.fp === fp);
    if (!r) return;
    this.data.inReq = this.data.inReq.filter((x) => x.fp !== fp);
    const rec = this.addFriend({ fp: r.fp, pub: r.pub, dh: r.dh, name: r.name });
    this.save();
    this.publishRetained(`${this.inbox!.prefix}/r/${await requestTag(fp)}`, '');
    await this.sendState(rec, { t: 'acc', name: this.myName });
    this.clearOnHello.add(fp);
    this.emit({ type: 'friendAdded', friend: rec });
    this.emit({ type: 'change' });
    void this.sendEvent(rec, this.pingBody(true));
    void this.prepareGoodbye(rec);
  }
  async declineRequest(fp: string) {
    await this.start();
    if (!this.data.inReq.some((x) => x.fp === fp)) return;
    this.data.inReq = this.data.inReq.filter((x) => x.fp !== fp);
    this.data.declined[fp] = this.o.now() + DECLINE_MS;
    this.save();
    this.publishRetained(`${this.inbox!.prefix}/r/${await requestTag(fp)}`, '');
    this.emit({ type: 'change' });
  }

  /** remove + block */
  async remove(fp: string) {
    await this.start();
    const f = this.data.friends.find((x) => x.fp === fp);
    if (!f) return;
    this.invites.cancel(fp);
    for (const inv of this.invites.in.values()) if (inv.from === fp) this.invites.cancelled(fp, inv.id);
    this.data.friends = this.data.friends.filter((x) => x.fp !== fp);
    if (!this.data.blocked.includes(fp)) this.data.blocked.push(fp);
    this.pres.delete(fp);
    this.save();
    this.emit({ type: 'friendRemoved', fp });
    this.emit({ type: 'change' });
    await this.sendState(f, { t: 'rm' });
  }

  private addFriend(x: { fp: string; pub: string; dh: string; name: string }): FriendRecord {
    let rec = this.data.friends.find((f) => f.fp === x.fp);
    const t = this.o.now();
    if (!rec) {
      rec = { fp: x.fp, pub: x.pub, dh: x.dh, name: cleanName(x.name) || codeOf(x.fp), addedAt: t, lastSeen: t };
      this.data.friends.push(rec);
    }
    this.data.blocked = this.data.blocked.filter((b) => b !== x.fp);
    delete this.data.declined[x.fp];
    return rec;
  }

  // ---------------------------------------------------------------- sending to a friend

  private async topicFor(f: { fp: string }, kind: 's' | 'e') {
    return `${await mailboxPrefix(f.fp)}/${kind}/${await pairTag(this.me.fp, f.fp)}`;
  }
  private async sendState(f: FriendRecord, body: Record<string, unknown>) {
    const topic = await this.topicFor(f, 's');
    this.publishRetained(topic, await sealFor(this.me, f.dh, topic, { ...body, to: f.fp, n: this.nextN(), ts: this.o.now() }));
  }
  private async sendEvent(f: FriendRecord, body: Record<string, unknown>): Promise<boolean> {
    if (!this.connected()) return false;
    const topic = await this.topicFor(f, 'e');
    const payload = await sealFor(this.me, f.dh, topic, { ...body, to: f.fp, id: randomId(), ts: this.o.now() });
    return this.publish(topic, payload, false);
  }

  private pingBody(want: boolean) {
    const a = this.o.activity();
    const body: Record<string, unknown> = { t: 'ping', st: a.state, name: this.myName, tab: this.tab };
    if (a.state === 'ingame' && a.moves) body.mv = a.moves;
    if (want) body.want = true;
    return body;
  }
  private pingAll(want: boolean) {
    if (this.stopped || !this.me) return;
    this.lastActivity = JSON.stringify([this.o.activity(), this.myName]);
    for (const f of this.data.friends) {
      void this.sendEvent(f, this.pingBody(want));
      void this.prepareGoodbye(f);
    }
  }
  /** call when the player's activity or name changed: friends learn it within a second */
  activityChanged() {
    if (this.pingTimer) return;
    this.pingTimer = setTimeout(() => {
      this.pingTimer = null;
      if (JSON.stringify([this.o.activity(), this.myName]) !== this.lastActivity) this.pingAll(false);
    }, 800);
  }
  private presenceSweep() {
    // re-render when someone crossed the offline threshold
    const t = this.o.now();
    let changed = false;
    for (const tabs of this.pres.values()) {
      for (const [tab, p] of tabs) {
        if (t - p.at >= this.o.offlineMs) {
          tabs.delete(tab);
          changed = true;
        }
      }
    }
    if (changed) this.emit({ type: 'change' });
  }

  // ---------------------------------------------------------------- invitations

  canInvite(fp: string) {
    return this.isFriend(fp) && this.invites.canInvite(fp);
  }
  /** send an invitation for a room that the caller has created; null when not possible right now */
  async invite(fp: string, game: InviteGame): Promise<OutInvite | null> {
    await this.start();
    const f = this.data.friends.find((x) => x.fp === fp);
    if (!f || !this.connected()) return null;
    const id = randomId();
    const inv = this.invites.send(id, fp, game);
    if (!inv) return null;
    const ok = await this.sendEvent(f, { t: 'inv', iid: id, kind: game.kind, room: game.room, color: game.color, time: game.time, exp: this.o.now() + INVITE_TTL_MS, name: this.myName, tab: this.tab });
    if (!ok) {
      this.invites.cancel(fp);
      return null;
    }
    return inv;
  }
  async cancelInvite(fp: string) {
    const inv = this.invites.cancel(fp);
    const f = this.data.friends.find((x) => x.fp === fp);
    if (inv && f) await this.sendEvent(f, { t: 'inv-x', iid: inv.id });
    return inv;
  }
  /** the user's answer; accept → state `accepting` (call `joined(id)` once in the room) */
  async answerInvite(id: string, a: 'accept' | 'decline' | 'later' | 'busy'): Promise<InInvite | null> {
    const inv = this.invites.answer(id, a === 'busy' ? 'decline' : a);
    if (!inv) return null;
    if (a !== 'later') {
      const f = this.data.friends.find((x) => x.fp === inv.from);
      // «busy»: a decline that tells the friend why (I am in a live online game)
      if (f) await this.sendEvent(f, a === 'busy' ? { t: 'inv-a', iid: id, a: 'decline', why: 'busy' } : { t: 'inv-a', iid: id, a });
      safe(() => this.bc?.postMessage({ t: 'inv', id, a: a === 'busy' ? 'decline' : a }));
    }
    return inv;
  }

  // ---------------------------------------------------------------- receiving

  private takeBudget(which: 'inbox' | 'mail') {
    const t = this.o.now();
    const b = this.budget[which];
    if (t - b.at >= 1000) {
      b.at = t;
      b.left = this.o.budgetPerSec;
    }
    return b.left-- > 0;
  }
  private rateOk(fp: string, invite: boolean) {
    const t = this.o.now();
    let r = this.rate.get(fp);
    if (!r || t - r.at >= 60_000) {
      r = { at: t, n: 0, inv: 0 };
      this.rate.set(fp, r);
    }
    r.n++;
    if (invite) r.inv++;
    return r.n <= FRIEND_RATE_PER_MIN && (!invite || r.inv <= INVITE_RATE_PER_MIN);
  }

  /** exported for tests: process one raw MQTT message */
  async onMessage(topic: string, raw: unknown): Promise<void> {
    if (this.stopped || !this.inbox || typeof topic !== 'string') return;
    const payload = typeof raw === 'string' ? raw : raw instanceof Uint8Array ? new TextDecoder().decode(raw) : null;
    if (!payload || payload.length > MAX_FRIEND_PAYLOAD) return; // empty retained clears carry nothing
    if (topic.startsWith(this.inbox.prefix + '/r/')) {
      // the sender tag is a hash (32 hex) — anything else is junk, dropped before it costs budget
      if (!/^[0-9a-f]{32}$/.test(topic.slice(this.inbox.prefix.length + 3)) || !payload.startsWith('r1.')) return;
      if (!this.takeBudget('inbox')) return;
      return this.onRequest(topic, payload);
    }
    if (!topic.startsWith(this.mailbox + '/')) return;
    const [kind, tag, ...rest] = topic.slice(this.mailbox.length + 1).split('/');
    if (rest.length || (kind !== 's' && kind !== 'e') || !/^[0-9a-f]{32}$/.test(tag ?? '') || !payload.startsWith('e1.')) return;
    if (!this.takeBudget('mail')) return;
    const m = await openMine(this.me, topic, payload);
    if (!m || this.stopped || m.fp === this.me.fp) return;
    if (m.body.to !== this.me.fp || (await pairTag(this.me.fp, m.fp)) !== tag) return;
    if (this.isBlocked(m.fp)) return;
    if (kind === 's') this.onState(m);
    else this.onEvent(m);
  }

  private fresh(fp: string, n: unknown): boolean {
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= (this.data.lastN[fp] ?? 0)) return false;
    this.data.lastN[fp] = n;
    return true;
  }

  private async onRequest(topic: string, payload: string) {
    const m = await openRequest(this.inbox!.key, topic, payload);
    if (!m || this.stopped || m.fp === this.me.fp) return;
    if (m.body.to !== this.me.code || topic.slice(this.inbox!.prefix.length + 3) !== (await requestTag(m.fp))) return;
    if (this.isBlocked(m.fp) || (this.data.declined[m.fp] ?? 0) > this.o.now()) return;
    // a stranger beyond the cap costs nothing, not even a replay counter (BUG-050)
    const known = this.isFriend(m.fp) || this.data.inReq.some((r) => r.fp === m.fp) || this.data.outReq.some((r) => r.code === codeOf(m.fp));
    if (!known && (m.body.t !== 'req' || this.data.inReq.length >= MAX_IN_REQUESTS)) return;
    if (!this.fresh(m.fp, m.body.n)) return;
    const name = cleanName(m.body.name);
    if (m.body.t === 'unreq') {
      const before = this.data.inReq.length;
      this.data.inReq = this.data.inReq.filter((r) => r.fp !== m.fp);
      this.save();
      if (before !== this.data.inReq.length) this.emit({ type: 'change' });
      return;
    }
    if (m.body.t !== 'req') return;
    const friend = this.data.friends.find((f) => f.fp === m.fp);
    if (friend) {
      // they lost our answer: confirm again
      if (name) friend.name = name;
      this.save();
      await this.sendState(friend, { t: 'acc', name: this.myName });
      this.clearOnHello.add(friend.fp);
      return;
    }
    // mutual: we asked them too
    if (this.data.outReq.some((r) => r.code === codeOf(m.fp))) {
      this.data.outReq = this.data.outReq.filter((r) => r.code !== codeOf(m.fp));
      const { topic: mine } = await this.requestTopic(codeOf(m.fp));
      this.publishRetained(mine, '');
      this.data.inReq.push({ fp: m.fp, pub: m.pub, dh: m.dh, name, at: this.o.now() });
      await this.acceptRequest(m.fp);
      return;
    }
    const existing = this.data.inReq.find((r) => r.fp === m.fp);
    if (existing) {
      if (name && name !== existing.name) {
        existing.name = name;
        this.save();
        this.emit({ type: 'change' });
      }
      return;
    }
    if (this.data.inReq.length >= MAX_IN_REQUESTS) return;
    const req: IncomingRequest = { fp: m.fp, pub: m.pub, dh: m.dh, name: name || codeOf(m.fp), at: this.o.now() };
    this.data.inReq.push(req);
    this.save();
    this.emit({ type: 'request', request: req });
    this.emit({ type: 'change' });
  }

  private async onState(m: Opened) {
    if (!this.isFriend(m.fp) && !(m.body.t === 'acc' && this.data.outReq.some((r) => r.code === codeOf(m.fp)))) return;
    if (!this.fresh(m.fp, m.body.n)) return;
    const friend = this.data.friends.find((f) => f.fp === m.fp);
    if (m.body.t === 'acc') {
      const name = cleanName(m.body.name);
      if (friend) {
        if (name) friend.name = name;
        this.save();
        this.emit({ type: 'change' });
        return;
      }
      const code = codeOf(m.fp);
      if (!this.data.outReq.some((r) => r.code === code)) return; // we never asked: ignore
      this.data.outReq = this.data.outReq.filter((r) => r.code !== code);
      const rec = this.addFriend({ fp: m.fp, pub: m.pub, dh: m.dh, name });
      this.save();
      const { topic } = await this.requestTopic(code);
      this.publishRetained(topic, '');
      this.setPresence(m.fp, '', 'online', undefined, this.o.now());
      this.emit({ type: 'friendAdded', friend: rec });
      this.emit({ type: 'change' });
      void this.sendEvent(rec, this.pingBody(true));
    void this.prepareGoodbye(rec);
    } else if (m.body.t === 'rm') {
      if (!friend) {
        this.save();
        return;
      }
      this.invites.cancel(m.fp);
      for (const inv of this.invites.in.values()) if (inv.from === m.fp) this.invites.cancelled(m.fp, inv.id);
      this.data.friends = this.data.friends.filter((f) => f.fp !== m.fp);
      this.pres.delete(m.fp);
      this.save();
      this.emit({ type: 'friendRemoved', fp: m.fp });
      this.emit({ type: 'change' });
    } else this.save();
  }

  private async onEvent(m: Opened) {
    const friend = this.data.friends.find((f) => f.fp === m.fp);
    if (!friend) return; // only friends talk to us
    const b = m.body;
    const t = this.o.now();
    if (typeof b.id !== 'string' || !ID_RE.test(b.id) || typeof b.ts !== 'number' || Math.abs(t - b.ts) > EVENT_WINDOW_MS) return;
    if (this.data.seen[b.id]) return; // a copy from another broker or a replay
    if (!this.rateOk(m.fp, b.t === 'inv')) return;
    this.data.seen[b.id] = t;
    // the dh key may have been learnt from a request; the signature key is fixed by the fingerprint
    friend.lastSeen = t;
    const name = cleanName(b.name);
    if (name) friend.name = name;
    if (this.clearOnHello.delete(m.fp)) {
      this.publishRetained(await this.topicFor(friend, 's'), '');
    }
    switch (b.t) {
      case 'ping': {
        const st: PresenceState = b.st === 'ingame' ? 'ingame' : b.st === 'offline' ? 'offline' : 'online';
        const mv = typeof b.mv === 'number' && b.mv > 0 && b.mv < 1000 ? Math.floor(b.mv) : undefined;
        const tab = tabOf(b.tab);
        this.setPresence(m.fp, tab, st, mv, t);
        // the friend closed the tab that hosts the room of an invitation: the room is gone with it (BUG-052)
        if (st === 'offline') {
          const alive = !!this.livePresence(m.fp, t);
          for (const inv of [...this.invites.in.values()]) {
            if (inv.from !== m.fp) continue;
            const it = this.inviteTab.get(inv.id);
            if (it === tab || !alive) this.invites.cancelled(m.fp, inv.id);
          }
        }
        if (b.want === true && t - (this.lastReply.get(m.fp) ?? 0) >= PING_REPLY_MIN_MS) {
          this.lastReply.set(m.fp, t);
          void this.sendEvent(friend, this.pingBody(false));
        }
        break;
      }
      case 'inv': {
        const game = parseInviteGame(b);
        if (!game || typeof b.iid !== 'string' || !ID_RE.test(b.iid) || typeof b.exp !== 'number') break;
        const tab = tabOf(b.tab);
        const p = this.pres.get(m.fp)?.get(tab);
        if (p) p.at = t;
        else this.setPresence(m.fp, tab, 'online', undefined, t);
        const inv = this.invites.received(b.iid, m.fp, game, b.exp - b.ts);
        if (inv) {
          this.inviteTab.set(inv.id, tab);
          if (this.inviteTab.size > 200) this.inviteTab.delete(this.inviteTab.keys().next().value!);
          this.emit({ type: 'invite', invite: inv });
        }
        break;
      }
      case 'inv-x':
        if (typeof b.iid === 'string') this.invites.cancelled(m.fp, b.iid);
        break;
      case 'inv-a':
        if (typeof b.iid === 'string' && (b.a === 'accept' || b.a === 'decline')) this.invites.answered(m.fp, b.iid, b.a, b.why === 'busy');
        break;
    }
    this.save();
    this.emit({ type: 'change' });
  }
}
