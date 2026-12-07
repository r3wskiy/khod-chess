/**
 * Relay fallback for online play: the same absolute presences as room-p2p.ts, carried over public MQTT brokers
 * (secure WebSockets) when a direct WebRTC connection is impossible (signalling blocked, no TURN, symmetric NAT…).
 *
 * Brokers are public and untrusted, so everything is end-to-end protected:
 * - the game code is the secret. PBKDF2-SHA-256 (100 000 iterations) of the room name → HKDF → a topic id and an
 *   AES-256-GCM key. Topic `khod/v1/<32 hex>/m/<fingerprint>`: the code cannot be read back from the topic (the
 *   slow KDF makes trying all 31⁶ codes expensive), and without the code nobody can read or forge a message;
 * - every message is signed with the page's ECDSA key (the same identity as the P2P handshake): `peer` is the
 *   fingerprint of the verified key — never taken from the payload — and must match the topic's last level;
 * - replays: a per-sender counter `n` (strictly increasing, also across rejoins) and a timestamp window;
 * - limits as on the P2P hub: presence ≤ MAX_PRESENCE_BYTES, latest-wins rate limit per member, ≤ 32 members,
 *   raw message size cap and a global budget of messages per second (junk is dropped before decryption).
 *
 * Brokers: the page connects to *all* configured brokers at once, publishes on every connected one and listens
 * on all of them (duplicates are dropped by `n`). Two players therefore meet as long as they share at least one
 * reachable broker — no negotiation, nothing to converge on.
 *
 * Presence is published *retained* on the member's own topic, so a late joiner or a reloaded page gets every
 * member's state at once. A clean leave publishes a signed `gone` and clears the retained message; a crash is
 * cleaned up by the MQTT will (empty retained payload, sent by the broker when the connection dies). Every
 * member re-publishes at least every 2 s (heartbeat); one silent for 9 s is dropped.
 */
import type { NamedRoom, RoomPeer } from './online.ts';
import { fingerprint, MAX_PRESENCE_BYTES, PEER_RE, PRESENCE_MIN_INTERVAL_MS, webCryptoIdentity, type Identity, type IdentityProvider, type StepState } from './room-p2p.ts';
export type { StepState };

// ------------------------------------------------------------------ MQTT layer (injectable)

export interface MqttClientLike {
  on(ev: 'connect' | 'close' | 'offline' | 'reconnect', fn: () => void): unknown;
  on(ev: 'message', fn: (topic: string, payload: unknown) => void): unknown;
  on(ev: 'error', fn: (err: unknown) => void): unknown;
  subscribe(topic: string, opts: { qos: 0 }, cb?: (err?: unknown) => void): unknown;
  publish(topic: string, payload: string, opts: { qos: 0; retain: boolean }, cb?: (err?: unknown) => void): unknown;
  end(force?: boolean): unknown;
}
export interface MqttConnectOptions {
  clientId: string;
  /** published by the broker when the connection dies: an empty retained payload clears our presence */
  will?: { topic: string; payload: string; retain: boolean; qos: 0 };
  connectTimeout: number;
  keepalive: number;
  reconnectPeriod: number;
}
export type MqttConnect = (url: string, opts: MqttConnectOptions) => MqttClientLike | Promise<MqttClientLike>;

/**
 * Public brokers with secure WebSocket listeners (checked December 2026). Order does not matter: all are used.
 * Override at build time with VITE_RELAY_BROKERS (comma separated URLs, or `off`).
 */
export const DEFAULT_BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081/mqtt'];

export function relayBrokers(env: Record<string, string | undefined> = viteEnv()): string[] {
  const v = env.VITE_RELAY_BROKERS?.trim();
  if (v === 'off' || v === 'none') return [];
  if (!v) return [...DEFAULT_BROKERS];
  return v
    .split(/[\s,]+/)
    .filter((u) => /^wss?:\/\//.test(u))
    .slice(0, 6);
}
function viteEnv(): Record<string, string | undefined> {
  try {
    return (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
  } catch {
    return {};
  }
}

/** The real MQTT.js browser build (loaded lazily, never in the artifact build). */
export function mqttJsConnect(): MqttConnect {
  let mod: Promise<typeof import('mqtt')> | null = null;
  return async (url, o) => {
    mod ??= import('mqtt');
    const m = (await mod) as unknown as { connect?: Function; default?: { connect: Function } };
    const connect = (m.connect ?? m.default?.connect) as (url: string, opts: object) => MqttClientLike;
    return connect(url, { ...o, clean: true, protocolVersion: 4, resubscribe: true, queueQoSZero: false });
  };
}

export function brokerHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

// ------------------------------------------------------------------ keys and sealing

const enc = new TextEncoder();
const dec = new TextDecoder();
export const KDF_ITERATIONS = 100_000;
const KDF_SALT = 'khod-relay/v1 salt';

export interface RoomKeys {
  /** topic prefix of the room: khod/v1/<32 hex> */
  topic: string;
  key: CryptoKey;
}

const keyCache = new Map<string, Promise<RoomKeys>>();

/** Topic and AES-GCM key of a room (memoized: the KDF is deliberately slow). */
export function deriveRoomKeys(room: string, iterations = KDF_ITERATIONS): Promise<RoomKeys> {
  const k = `${iterations}|${room}`;
  let p = keyCache.get(k);
  if (!p) {
    p = derive(room, iterations);
    keyCache.set(k, p);
    p.catch(() => keyCache.delete(k));
  }
  return p;
}
async function derive(room: string, iterations: number): Promise<RoomKeys> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Браузер не поддерживает защищённые соединения (WebCrypto)');
  const pw = await subtle.importKey('raw', enc.encode(room) as BufferSource, 'PBKDF2', false, ['deriveBits']);
  const base = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(KDF_SALT) as BufferSource, iterations }, pw, 256);
  const hk = await subtle.importKey('raw', base, 'HKDF', false, ['deriveBits', 'deriveKey']);
  const salt = new Uint8Array(0);
  const tid = await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('khod-relay/v1 topic') as BufferSource }, hk, 128);
  const key = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('khod-relay/v1 aes-gcm') as BufferSource },
    hk,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  return { topic: 'khod/v1/' + hex(new Uint8Array(tid)), key };
}
function hex(b: Uint8Array) {
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function b64url(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const t = s.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** AES-GCM with the topic as additional data: a message cannot be moved to another member's topic. */
export async function seal(key: CryptoKey, topic: string, plain: string): Promise<string> {
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(topic) as BufferSource }, key, enc.encode(plain) as BufferSource));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return '1.' + b64url(out);
}
export async function unseal(key: CryptoKey, topic: string, payload: string): Promise<string | null> {
  if (!payload.startsWith('1.')) return null;
  const raw = unb64url(payload.slice(2));
  if (!raw || raw.length < 12 + 16) return null;
  try {
    const pt = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12) as BufferSource, additionalData: enc.encode(topic) as BufferSource }, key, raw.subarray(12) as BufferSource);
    return dec.decode(pt);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ messages

/** signed body */
export interface RelayBody {
  v: 1;
  room: string;
  /** per-sender counter, strictly increasing */
  n: number;
  /** sender's wall clock when sent */
  ts: number;
  /** sender's wall clock when the presence changed (= RoomPeer.updatedAt, same as P2P `at`) */
  at: number;
  /** the sender is the game's host (hub) */
  hub: boolean;
  p?: unknown;
  gone?: true;
}
/** largest raw MQTT payload looked at (base64 of the encrypted {pub, b, sig}); anything bigger is dropped unread */
export const MAX_RELAY_PAYLOAD = 14_000;
const MAX_MEMBERS = 32;
const TOKEN_RE = /^[A-Za-z0-9_-]{1,400}$/;
const sigData = (b: string) => 'khod-relay/1|' + b;

/** validate a decrypted message (shape only — the signature is checked by the caller) */
export function parseRelayMessage(text: string, room: string): { pub: string; sig: string; body: RelayBody; b: string } | null {
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const { pub, b, sig } = m as Record<string, unknown>;
  if (typeof pub !== 'string' || !TOKEN_RE.test(pub) || typeof sig !== 'string' || !TOKEN_RE.test(sig) || typeof b !== 'string') return null;
  if (b.length > MAX_PRESENCE_BYTES + 400) return null;
  let body: unknown;
  try {
    body = JSON.parse(b);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const o = body as Record<string, unknown>;
  const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  if (o.v !== 1 || o.room !== room || !num(o.n) || !num(o.ts) || !num(o.at) || typeof o.hub !== 'boolean') return null;
  const out: RelayBody = { v: 1, room, n: o.n as number, ts: o.ts as number, at: o.at as number, hub: o.hub };
  if (o.gone === true) out.gone = true;
  else {
    const p = o.p;
    if (p !== null && (typeof p !== 'object' || Array.isArray(p))) return null;
    try {
      const s = JSON.stringify(p);
      if (s.length > MAX_PRESENCE_BYTES || enc.encode(s).byteLength > MAX_PRESENCE_BYTES) return null;
      out.p = JSON.parse(s);
    } catch {
      return null;
    }
  }
  return { pub, sig, body: out, b };
}

// ------------------------------------------------------------------ transport

export interface BrokerStatus {
  url: string;
  host: string;
  state: StepState;
}

export interface RelayOptions {
  brokers?: string[];
  connect?: MqttConnect;
  identity?: IdentityProvider;
  heartbeatMs?: number;
  deadMs?: number;
  /** a guest decides «the host is not here» after being subscribed this long (retained messages have arrived) */
  settleMs?: number;
  /** accepted difference between the sender's clock and ours */
  maxSkewMs?: number;
  /** a broker that has not answered in this time is shown as failed (it keeps retrying) */
  connectTimeoutMs?: number;
  reconnectMs?: number;
  kdfIterations?: number;
  /** incoming messages processed per second (the rest is dropped before decryption) */
  budgetPerSec?: number;
}

export const RELAY_MESSAGES = {
  down: 'Ретрансляторы недоступны',
} as const;

interface Broker {
  url: string;
  client: MqttClientLike | null;
  subscribed: boolean;
  failed: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}
interface Member {
  presence: unknown;
  at: number;
  hub: boolean;
  lastRx: number;
  /** broker url → last message time */
  via: Map<string, number>;
}
interface Pending {
  body: RelayBody;
}

let lastN = 0;
/** strictly increasing per page (a rejoined room keeps counting up) */
function nextN() {
  lastN = Math.max(Date.now(), lastN + 1);
  return lastN;
}

export class RelayRoom implements NamedRoom {
  readonly name: string;
  readonly isHub: boolean;
  private me: Identity;
  private o: Required<RelayOptions>;
  private keys: RoomKeys | null = null;
  private brokers: Broker[];
  private own: Record<string, unknown> | null = null;
  private ownAt = Date.now();
  private view = new Map<string, Member>();
  private lastSeen = new Map<string, number>();
  private pend = new Map<string, Pending>();
  private pTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastApplied = new Map<string, number>();
  private peerFns = new Set<(p: RoomPeer[]) => void>();
  private connFns = new Set<(c: boolean) => void>();
  private statusFns = new Set<() => void>();
  private isConnected = false;
  private firstSubAt: number | null = null;
  private gone = false;
  private beat: ReturnType<typeof setInterval> | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private pubTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPub = 0;
  private budget = { at: 0, left: 0 };
  private upWaiters: ((up: boolean) => void)[] = [];
  private unload = () => this.leave();

  constructor(name: string, me: Identity, isHub: boolean, opts: RelayOptions = {}) {
    this.name = name;
    this.me = me;
    this.isHub = isHub;
    this.o = {
      brokers: opts.brokers ?? relayBrokers(),
      connect: opts.connect ?? mqttJsConnect(),
      identity: opts.identity ?? webCryptoIdentity,
      heartbeatMs: opts.heartbeatMs ?? 2000,
      deadMs: opts.deadMs ?? 9000,
      settleMs: opts.settleMs ?? 3000,
      maxSkewMs: opts.maxSkewMs ?? 5 * 60_000,
      connectTimeoutMs: opts.connectTimeoutMs ?? 7000,
      reconnectMs: opts.reconnectMs ?? 4000,
      kdfIterations: opts.kdfIterations ?? KDF_ITERATIONS,
      budgetPerSec: opts.budgetPerSec ?? 200,
    };
    this.brokers = this.o.brokers.map((url) => ({ url, client: null, subscribed: false, failed: false, timer: null }));
    try {
      globalThis.addEventListener?.('pagehide', this.unload);
    } catch {
      /* not a browser */
    }
  }

  /** derive the keys and connect to every broker (in the background); never throws */
  async start(): Promise<void> {
    try {
      this.keys = await deriveRoomKeys(this.name, this.o.kdfIterations);
    } catch {
      for (const b of this.brokers) b.failed = true;
      this.fireStatus();
      this.resolveUp(false);
      return;
    }
    if (this.gone) return;
    this.beat = setInterval(() => this.heartbeat(), this.o.heartbeatMs);
    if (!this.brokers.length) this.resolveUp(false);
    for (const b of this.brokers) void this.open(b);
  }

  /** true as soon as one broker is subscribed; false if none is within `ms` (keeps trying in the background) */
  whenUp(ms: number): Promise<boolean> {
    if (this.isConnected) return Promise.resolve(true);
    if (this.gone || (this.keys && this.brokers.every((b) => b.failed) && !this.brokers.some((b) => b.client))) return Promise.resolve(false);
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.upWaiters = this.upWaiters.filter((w) => w !== done);
        resolve(false);
      }, ms);
      const done = (up: boolean) => {
        clearTimeout(t);
        resolve(up);
      };
      this.upWaiters.push(done);
    });
  }
  private resolveUp(up: boolean) {
    const w = this.upWaiters;
    this.upWaiters = [];
    for (const fn of w) fn(up);
  }

  private memberTopic(fp: string) {
    return `${this.keys!.topic}/m/${fp}`;
  }

  private async open(b: Broker) {
    const keys = this.keys!;
    b.timer = setTimeout(() => {
      b.timer = null;
      if (!b.subscribed) {
        b.failed = true;
        this.fireStatus();
        if (this.brokers.every((x) => x.failed)) this.resolveUp(false);
      }
    }, this.o.connectTimeoutMs);
    let client: MqttClientLike;
    try {
      client = await this.o.connect(b.url, {
        clientId: 'khod_' + randomId(),
        will: { topic: this.memberTopic(this.me.fp), payload: '', retain: true, qos: 0 },
        connectTimeout: Math.min(this.o.connectTimeoutMs, 10_000),
        keepalive: 20,
        reconnectPeriod: this.o.reconnectMs,
      });
    } catch {
      b.failed = true;
      this.fireStatus();
      return;
    }
    if (this.gone) {
      safe(() => client.end(true));
      return;
    }
    b.client = client;
    const sub = `${keys.topic}/m/+`;
    client.on('connect', () => {
      if (this.gone || b.client !== client) return;
      client.subscribe(sub, { qos: 0 }, (err) => {
        if (this.gone || b.client !== client) return;
        if (err) {
          b.failed = true;
          this.fireStatus();
          return;
        }
        b.subscribed = true;
        b.failed = false;
        if (b.timer) clearTimeout(b.timer);
        b.timer = null;
        if (this.firstSubAt === null) {
          this.firstSubAt = Date.now();
          // a guest learns «no host here» only after retained messages had time to arrive
          this.settleTimer = setTimeout(() => this.firePeers(), this.o.settleMs + 10);
        }
        this.publishTo(b);
        this.refreshConnected();
        this.fireStatus();
        this.resolveUp(true);
      });
    });
    const down = () => {
      if (this.gone || b.client !== client) return;
      if (b.subscribed) {
        b.subscribed = false;
        b.failed = true;
        this.refreshConnected();
        this.fireStatus();
      }
    };
    client.on('close', down);
    client.on('offline', down);
    client.on('error', () => {
      if (this.gone || b.client !== client) return;
      if (!b.subscribed) {
        b.failed = true;
        this.fireStatus();
      }
    });
    client.on('message', (topic, payload) => void this.onMessage(b, topic, payload));
  }

  // ---------------------------------------------------------------- NamedRoom

  /** `at`: change time (the multi-transport passes one value to both paths, so copies compare equal) */
  presence(patch: Record<string, unknown>, at = Date.now()) {
    if (this.gone) return;
    this.own = { ...(this.own ?? {}), ...JSON.parse(JSON.stringify(patch)) };
    this.ownAt = at;
    this.schedulePublish();
  }
  peers(): RoomPeer[] {
    const list: RoomPeer[] = [{ peer: this.me.fp, by: null, isMe: true, sameTab: true, presence: this.own, updatedAt: this.ownAt }];
    for (const [peer, m] of this.view) list.push({ peer, by: null, isMe: false, sameTab: false, presence: m.presence, updatedAt: m.at });
    return list;
  }
  onPeers(fn: (p: RoomPeer[]) => void) {
    this.peerFns.add(fn);
    return () => void this.peerFns.delete(fn);
  }
  connected() {
    return this.isConnected;
  }
  onConnection(fn: (c: boolean) => void) {
    this.connFns.add(fn);
    return () => void this.connFns.delete(fn);
  }
  /** broker states changed */
  onStatus(fn: () => void) {
    this.statusFns.add(fn);
    return () => void this.statusFns.delete(fn);
  }
  /** a live member says it is the host */
  hubSeen(): boolean {
    for (const m of this.view.values()) if (m.hub) return true;
    return false;
  }
  /** guest: subscribed long enough for retained presences to arrive, and no host among the members */
  hostMissing(): boolean {
    if (this.isHub || !this.isConnected || this.firstSubAt === null) return false;
    return Date.now() - this.firstSubAt >= this.o.settleMs && !this.hubSeen();
  }
  /** members whose last message came through this relay within `deadMs` */
  has(fp: string) {
    return this.view.has(fp);
  }
  brokerStatus(): BrokerStatus[] {
    return this.brokers.map((b) => ({ url: b.url, host: brokerHost(b.url), state: b.subscribed ? 'ok' : b.failed ? 'fail' : 'pending' }));
  }
  /** brokers that carried a message from another member recently */
  activeBrokers(): string[] {
    const now = Date.now();
    const out = new Set<string>();
    for (const m of this.view.values()) for (const [u, t] of m.via) if (now - t <= this.o.deadMs) out.add(u);
    return [...new Set(this.brokers.filter((b) => out.has(b.url)).map((b) => brokerHost(b.url)))];
  }
  state(): StepState {
    if (!this.brokers.length) return 'off';
    if (this.isConnected) return 'ok';
    return this.brokers.every((b) => b.failed) ? 'fail' : 'pending';
  }

  leave() {
    if (this.gone) return;
    // goodbye (signed) + clear our retained message, then close
    if (this.keys && this.own) void this.sendGoodbye();
    this.gone = true;
    if (this.beat) clearInterval(this.beat);
    if (this.settleTimer) clearTimeout(this.settleTimer);
    if (this.pubTimer) clearTimeout(this.pubTimer);
    for (const t of this.pTimers.values()) clearTimeout(t);
    this.pTimers.clear();
    this.pend.clear();
    try {
      globalThis.removeEventListener?.('pagehide', this.unload);
    } catch {
      /* ignore */
    }
    this.resolveUp(false);
    this.view.clear();
    this.peerFns.clear();
    this.connFns.clear();
    this.statusFns.clear();
  }

  private async sendGoodbye() {
    const brokers = this.brokers.filter((b) => b.client);
    const topic = this.memberTopic(this.me.fp);
    let payload: string | null = null;
    try {
      payload = await this.encode({ v: 1, room: this.name, n: nextN(), ts: Date.now(), at: this.ownAt, hub: this.isHub, gone: true });
    } catch {
      payload = null;
    }
    for (const b of brokers) {
      const c = b.client!;
      if (b.subscribed) {
        safe(() => {
          if (payload) c.publish(topic, payload, { qos: 0, retain: false });
          c.publish(topic, '', { qos: 0, retain: true });
        });
      }
      // let the packets go out before closing
      setTimeout(() => safe(() => c.end(false)), 50);
    }
  }

  // ---------------------------------------------------------------- publishing

  private schedulePublish() {
    if (this.pubTimer || this.gone) return;
    const wait = this.lastPub + PRESENCE_MIN_INTERVAL_MS - Date.now();
    if (wait <= 0) void this.publishAll();
    else
      this.pubTimer = setTimeout(() => {
        this.pubTimer = null;
        void this.publishAll();
      }, wait);
  }

  private async encode(body: RelayBody): Promise<string> {
    const b = JSON.stringify(body);
    const sig = await this.me.sign(sigData(b));
    return seal(this.keys!.key, this.memberTopic(this.me.fp), JSON.stringify({ pub: this.me.pub, b, sig }));
  }

  private async ownPayload(): Promise<string | null> {
    if (!this.own || !this.keys) return null;
    const p = this.own;
    const s = JSON.stringify(p);
    if (enc.encode(s).byteLength > MAX_PRESENCE_BYTES) return null;
    return this.encode({ v: 1, room: this.name, n: nextN(), ts: Date.now(), at: this.ownAt, hub: this.isHub, p });
  }

  private async publishAll() {
    if (this.gone || !this.own || !this.keys) return;
    this.lastPub = Date.now();
    const up = this.brokers.filter((b) => b.subscribed && b.client);
    if (!up.length) return;
    let payload: string | null;
    try {
      payload = await this.ownPayload();
    } catch {
      return;
    }
    if (!payload || this.gone) return;
    const topic = this.memberTopic(this.me.fp);
    for (const b of up) if (b.subscribed && b.client) safe(() => b.client!.publish(topic, payload!, { qos: 0, retain: true }));
  }

  private async publishTo(b: Broker) {
    if (this.gone || !this.own) return;
    let payload: string | null;
    try {
      payload = await this.ownPayload();
    } catch {
      return;
    }
    if (payload && !this.gone && b.subscribed && b.client) safe(() => b.client!.publish(this.memberTopic(this.me.fp), payload!, { qos: 0, retain: true }));
  }

  private heartbeat() {
    if (this.gone) return;
    const now = Date.now();
    if (now - this.lastPub >= this.o.heartbeatMs - 50) void this.publishAll();
    let changed = false;
    for (const [fp, m] of this.view) {
      if (now - m.lastRx > this.o.deadMs) {
        this.view.delete(fp);
        changed = true;
      }
    }
    if (changed) this.firePeers();
  }

  // ---------------------------------------------------------------- receiving

  private takeBudget(): boolean {
    const now = Date.now();
    if (now - this.budget.at >= 1000) this.budget = { at: now, left: this.o.budgetPerSec };
    if (this.budget.left <= 0) return false;
    this.budget.left--;
    return true;
  }

  private async onMessage(b: Broker, topic: string, raw: unknown) {
    if (this.gone || !this.keys) return;
    const prefix = this.keys.topic + '/m/';
    if (typeof topic !== 'string' || !topic.startsWith(prefix)) return;
    const fp = topic.slice(prefix.length);
    if (!PEER_RE.test(fp) || fp === this.me.fp) return; // own echo / junk topic
    const payload = typeof raw === 'string' ? raw : raw instanceof Uint8Array ? dec.decode(raw) : null;
    // empty retained payloads (clears, wills) carry no authority: members expire by silence or a signed goodbye
    if (!payload || payload.length > MAX_RELAY_PAYLOAD) return;
    if (!this.takeBudget()) return;
    const text = await unseal(this.keys.key, topic, payload);
    if (!text || this.gone) return;
    const m = parseRelayMessage(text, this.name);
    if (!m || fingerprint(m.pub) !== fp) return;
    const body = m.body;
    // copies from other brokers and replays: drop before the (costly) signature check
    if (body.n <= (this.lastSeen.get(fp) ?? 0)) {
      const mem = this.view.get(fp);
      if (mem && body.n === this.lastSeen.get(fp)) mem.via.set(b.url, Date.now());
      return;
    }
    if (Math.abs(Date.now() - body.ts) > this.o.maxSkewMs) return;
    if (!(await this.o.identity.verify(m.pub, m.sig, sigData(m.b)))) return;
    if (this.gone || body.n <= (this.lastSeen.get(fp) ?? 0)) return;
    this.lastSeen.set(fp, body.n);
    if (body.gone) {
      this.pend.delete(fp);
      if (this.view.delete(fp)) this.firePeers();
      return;
    }
    const now = Date.now();
    let mem = this.view.get(fp);
    if (!mem) {
      if (this.view.size >= MAX_MEMBERS) return;
      mem = { presence: undefined, at: -1, hub: body.hub, lastRx: now, via: new Map() };
      this.view.set(fp, mem);
    }
    mem.lastRx = now;
    mem.via.set(b.url, now);
    // latest wins: at most one presence per PRESENCE_MIN_INTERVAL_MS per member is applied
    this.pend.set(fp, { body });
    if (!this.pTimers.has(fp)) {
      const wait = (this.lastApplied.get(fp) ?? 0) + PRESENCE_MIN_INTERVAL_MS - now;
      if (wait <= 0) this.apply(fp);
      else this.pTimers.set(fp, setTimeout(() => this.apply(fp), wait));
    }
  }

  private apply(fp: string) {
    this.pTimers.delete(fp);
    const p = this.pend.get(fp);
    this.pend.delete(fp);
    const mem = this.view.get(fp);
    if (!p || !mem || this.gone) return;
    this.lastApplied.set(fp, Date.now());
    const fresh = mem.at < 0;
    mem.hub = p.body.hub;
    if (!fresh && mem.at === p.body.at && JSON.stringify(mem.presence) === JSON.stringify(p.body.p)) return; // heartbeat
    mem.presence = p.body.p;
    mem.at = p.body.at;
    this.firePeers();
  }

  // ---------------------------------------------------------------- fan-out

  private refreshConnected() {
    const c = this.brokers.some((b) => b.subscribed);
    if (c === this.isConnected || this.gone) return;
    this.isConnected = c;
    for (const fn of [...this.connFns]) fn(c);
  }
  private fireStatus() {
    if (this.gone) return;
    for (const fn of [...this.statusFns]) fn();
  }
  private firePeers() {
    if (this.gone) return;
    const list = this.peers();
    for (const fn of [...this.peerFns]) fn(list);
  }
}

function randomId() {
  const a = new Uint8Array(9);
  globalThis.crypto.getRandomValues(a);
  return b64url(a).replace(/[^A-Za-z0-9]/g, 'x');
}
function safe(fn: () => unknown) {
  try {
    fn();
  } catch {
    /* ignore */
  }
}
