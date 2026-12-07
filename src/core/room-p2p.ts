/**
 * Online play without Claude: a `RoomTransport` over WebRTC data channels (PeerJS signalling).
 *
 * Topology — a star. The host's document registers the PeerJS id `khod-<code>` (the hub); guests and
 * spectators register a random id and open one data connection to the hub. The hub keeps every member's
 * presence and relays each update to everyone else, so all members see the same absolute presences as on
 * the platform room.
 *
 * Identity. A document creates an ECDSA P-256 key pair when the transport is created (= per page load).
 * Every data connection starts with a challenge–response handshake: both sides send their public key and a
 * random challenge, and both sign the other's challenge (bound to the room and the verifier's own key).
 * `peer` = fingerprint of the verified public key — stamped by the receiving side from the authenticated
 * connection, never read from presence data. It is stable for the document's life (also across
 * reconnects) and new after a reload, exactly like the platform's `peer`. `by` is always null (there are
 * no accounts), so OnlineGame uses the seat hash chain to recognise a reloaded opponent.
 * Relayed presences carry the hub's stamp (`rel.peer`); a client accepts it only for peers other than the
 * hub and itself — a relay can only vouch for third parties, as on any star.
 *
 * Failures are reported in Russian through `onIssue` (signalling unreachable, connections blocked by the
 * network); everything reconnects by itself with a capped backoff.
 */
import type { NamedRoom, RoomPeer, RoomTransport } from './online.ts';
import { sha256 } from './seat.ts';

// ------------------------------------------------------------------ PeerJS-like layer (injectable)

export interface ConnLike {
  readonly peer: string;
  readonly open: boolean;
  on(ev: 'open' | 'close', fn: () => void): unknown;
  on(ev: 'data', fn: (data: unknown) => void): unknown;
  on(ev: 'error', fn: (err: unknown) => void): unknown;
  send(data: unknown): unknown;
  close(): void;
}
export interface PeerLike {
  readonly id: string;
  readonly disconnected: boolean;
  readonly destroyed: boolean;
  on(ev: 'open', fn: (id: string) => void): unknown;
  on(ev: 'connection', fn: (c: ConnLike) => void): unknown;
  on(ev: 'error', fn: (err: { type?: string; message?: string }) => void): unknown;
  on(ev: 'disconnected' | 'close', fn: () => void): unknown;
  connect(id: string, opts?: Record<string, unknown>): ConnLike | undefined;
  reconnect(): void;
  destroy(): void;
}
export type PeerFactory = (id: string) => PeerLike | Promise<PeerLike>;

export interface SignalConfig {
  host: string;
  port: number;
  path: string;
  secure: boolean;
  key?: string;
}

/**
 * Several STUN providers, so blocking one of them does not matter (Chrome warns about 5+ entries: 4 here).
 * Override at build time with VITE_STUN (comma separated `stun:` URLs).
 */
export const DEFAULT_STUN = ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478', 'stun:global.stun.twilio.com:3478', 'stun:stun.nextcloud.com:443'];
export function stunServers(env: Record<string, string | undefined> = viteEnv()): { urls: string }[] {
  const v = env.VITE_STUN?.trim();
  const list = v ? v.split(/[\s,]+/).filter((u) => /^stuns?:/.test(u)) : DEFAULT_STUN;
  return list.slice(0, 4).map((urls) => ({ urls }));
}
export const STUN_SERVERS = stunServers();

/** Signalling server: the free PeerJS cloud unless overridden at build time (VITE_PEER_HOST/PORT/PATH/SECURE). */
export function signalConfig(env: Record<string, string | undefined> = viteEnv()): SignalConfig {
  const host = env.VITE_PEER_HOST || '0.peerjs.com';
  const secure = env.VITE_PEER_SECURE ? env.VITE_PEER_SECURE !== 'false' : host !== 'localhost' && host !== '127.0.0.1';
  const port = Number(env.VITE_PEER_PORT) || (secure ? 443 : 80);
  return { host, port, path: env.VITE_PEER_PATH || '/', secure, key: env.VITE_PEER_KEY || 'peerjs' };
}
function viteEnv(): Record<string, string | undefined> {
  try {
    return (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
  } catch {
    return {};
  }
}

/** The real PeerJS (loaded lazily so the artifact build never contains it). */
export function peerJsFactory(cfg: SignalConfig = signalConfig()): PeerFactory {
  let mod: Promise<typeof import('peerjs')> | null = null;
  return async (id: string) => {
    mod ??= import('peerjs');
    const { Peer } = await mod;
    return new Peer(id, { ...cfg, debug: 0, config: { iceServers: STUN_SERVERS } }) as unknown as PeerLike;
  };
}

// ------------------------------------------------------------------ identity

/** one step of the connection, for diagnostics */
export type StepState = 'ok' | 'fail' | 'pending' | 'off';

export interface Identity {
  /** public key, base64url (SPKI) */
  pub: string;
  /** fingerprint = the `peer` stamp */
  fp: string;
  sign(data: string): Promise<string>;
}
export interface IdentityProvider {
  create(): Promise<Identity>;
  verify(pub: string, sig: string, data: string): Promise<boolean>;
}

const enc = new TextEncoder();
function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(s: string): Uint8Array {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export const PEER_RE = /^k[A-Za-z0-9_-]{22}$/;
/** `peer` stamp of a public key */
export function fingerprint(pub: string): string {
  return 'k' + b64url(sha256(enc.encode(pub))).slice(0, 22);
}
function randomToken(bytes = 16): string {
  const a = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(a);
  return b64url(a);
}

/** WebCrypto ECDSA P-256 (browsers, Electron, Node ≥ 19). */
export const webCryptoIdentity: IdentityProvider = {
  async create() {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new Error('Браузер не поддерживает защищённые соединения (WebCrypto)');
    const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const pub = b64url(new Uint8Array(await subtle.exportKey('spki', kp.publicKey)));
    return {
      pub,
      fp: fingerprint(pub),
      async sign(data: string) {
        const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, enc.encode(data));
        return b64url(new Uint8Array(sig));
      },
    };
  },
  async verify(pub, sig, data) {
    try {
      const subtle = globalThis.crypto.subtle;
      const key = await subtle.importKey('spki', unb64url(pub) as BufferSource, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      return await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unb64url(sig) as BufferSource, enc.encode(data));
    } catch {
      return false;
    }
  },
};

// ------------------------------------------------------------------ messages

/** Messages on a data connection (JSON). */
type Wire =
  | { t: 'hi'; v: 1; room: string; pub: string; ch: string }
  | { t: 'proof'; sig: string }
  | { t: 'hb' }
  /** client → hub: own presence (absolute) */
  | { t: 'p'; presence: unknown; at: number }
  /** hub → client: the hub's own presence */
  | { t: 'own'; presence: unknown; at: number }
  /** hub → client: another member's presence, stamped by the hub */
  | { t: 'rel'; peer: string; presence: unknown; at: number }
  | { t: 'gone'; peer: string };

/**
 * Largest presence accepted or relayed, in UTF-8 bytes of its JSON. OnlineGame's worst case is ≤ 4096 bytes;
 * PeerJS's JSON channel refuses any message ≥ 16 300 bytes (`chunkedMTU`), so a relayed presence (+ the `rel`
 * envelope) always fits with a wide margin (BUG-027).
 */
export const MAX_PRESENCE_BYTES = 8192;
/** nothing larger is ever handed to a connection (PeerJS JSON limit 16 300 bytes) */
const MAX_SEND_BYTES = 16_000;
/** authenticated members (the hub's own document not counted) */
const MAX_MEMBERS = 32;
/** links still in the handshake: in total, and per remote PeerJS id (BUG-028) */
const MAX_PENDING = 8;
const MAX_PENDING_PER_PEER = 2;
/** per connection at most one presence per this interval is processed and relayed; newer ones replace older (BUG-029) */
export const PRESENCE_MIN_INTERVAL_MS = 50;
const utf8 = new TextEncoder();

export const P2P_MESSAGES = {
  blocked: 'Не удалось соединиться: возможно, сеть блокирует прямые соединения. Попробуйте другую сеть или мобильный интернет.',
  signal: 'Нет связи с сервером соединений. Проверьте интернет — переподключаемся…',
  signalFail: 'Не удалось связаться с сервером соединений. Проверьте интернет и попробуйте ещё раз.',
  hostWait: 'Адрес партии ещё занят прошлым подключением — ждём…',
  unsupported: 'Этот браузер не поддерживает прямые соединения (WebRTC). Откройте игру в Chrome, Firefox, Edge или Safari.',
} as const;

/** The code is taken by another live game — `create` picks a new code. */
export class RoomTakenError extends Error {
  constructor() {
    super('Код партии занят');
    this.name = 'RoomTakenError';
  }
}

export interface P2POptions {
  peerFactory?: PeerFactory;
  identity?: IdentityProvider;
  /** heartbeat on every connection (ms) */
  heartbeatMs?: number;
  /** a connection silent for this long is dropped */
  deadMs?: number;
  /** data connection must open (incl. handshake) within this time */
  connectTimeoutMs?: number;
  /** signalling must answer within this time on join */
  signalTimeoutMs?: number;
  /** backoff steps for reconnects (ms) */
  backoff?: number[];
  random?: () => number;
}

export interface JoinOptions {
  /** this document is the game's host → registers the hub id */
  hub?: boolean;
  /** a brand new game: a taken hub id is a code collision → reject with RoomTakenError */
  create?: boolean;
}

export const HUB_PREFIX = 'khod-';
/** PeerJS id of a room's hub: 'g-<code>' → 'khod-<code>' */
export function hubPeerId(room: string): string {
  const m = /^g-([a-z0-9]+)$/.exec(room);
  return HUB_PREFIX + (m ? m[1] : 'r-' + room.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
}

const ROOM_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/;

// ------------------------------------------------------------------ transport

export class P2PRoomTransport implements RoomTransport {
  readonly opts: Required<Omit<P2POptions, 'peerFactory' | 'identity'>> & { peerFactory: PeerFactory; identity: IdentityProvider };
  private ident: Promise<Identity> | null = null;

  constructor(opts: P2POptions = {}) {
    this.opts = {
      peerFactory: opts.peerFactory ?? peerJsFactory(),
      identity: opts.identity ?? webCryptoIdentity,
      heartbeatMs: opts.heartbeatMs ?? 2000,
      deadMs: opts.deadMs ?? 9000,
      connectTimeoutMs: opts.connectTimeoutMs ?? 15000,
      signalTimeoutMs: opts.signalTimeoutMs ?? 15000,
      backoff: opts.backoff ?? [1000, 2000, 4000, 8000],
      random: opts.random ?? Math.random,
    };
  }

  /** this document's identity (one key pair per transport = per page load) */
  identity(): Promise<Identity> {
    this.ident ??= this.opts.identity.create();
    return this.ident;
  }

  join(name: string): Promise<NamedRoom> {
    return this.joinAs(name, {});
  }

  async joinAs(name: string, jo: JoinOptions, onRoom?: (room: P2PRoom) => void): Promise<NamedRoom> {
    if (!ROOM_RE.test(name)) throw new Error('invalid room name');
    const me = await this.identity();
    const room = new P2PRoom(this, name, me, !!jo.hub);
    onRoom?.(room); // (multi-transport: status while signalling is still being reached)
    await room.start(!!jo.create);
    return room;
  }
}

interface Link {
  conn: ConnLike;
  /** verified remote identity */
  fp: string | null;
  pub: string | null;
  myCh: string;
  lastRx: number;
  /** creation time: the handshake deadline counts from here, whatever the link sends (BUG-028) */
  born: number;
  queue: Promise<void>;
  closed: boolean;
  /** hub: latest presence from this member waiting for its slot (latest wins) */
  nextP: Member | null;
  pTimer: ReturnType<typeof setTimeout> | null;
  lastPAt: number;
}

interface Member {
  presence: unknown;
  at: number;
}

export class P2PRoom implements NamedRoom {
  private t: P2PRoomTransport;
  readonly name: string;
  private me: Identity;
  readonly isHub: boolean;
  private hubId: string;

  private peer: PeerLike | null = null;
  private own: Record<string, unknown> | null = null;
  private ownAt = Date.now();
  /** others' presence by fingerprint */
  private view = new Map<string, Member>();
  private peerFns = new Set<(p: RoomPeer[]) => void>();
  private connFns = new Set<(c: boolean) => void>();
  private issueFns = new Set<(msg: string | null) => void>();
  private issue: string | null = null;
  private gone = false;
  private isConnected = false;

  // hub: authed client links by fingerprint; client: the link to the hub
  private links = new Map<string, Link>();
  private pending = new Set<Link>();
  private hubLink: Link | null = null;

  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private beat: ReturnType<typeof setInterval>;
  private signalOk = false;
  /** client: the signalling server answered that the hub is not registered (the host left / not there yet) */
  private hubAbsent = false;
  /** diagnostics: the signalling server could not be reached / the direct link failed to open */
  private signalFailed = false;
  private directFailed = false;
  private unload = () => this.leave();

  constructor(t: P2PRoomTransport, name: string, me: Identity, isHub: boolean) {
    this.t = t;
    this.name = name;
    this.me = me;
    this.isHub = isHub;
    this.hubId = hubPeerId(name);
    this.beat = setInterval(() => this.heartbeat(), t.opts.heartbeatMs);
    try {
      globalThis.addEventListener?.('pagehide', this.unload);
    } catch {
      /* not a browser */
    }
  }

  // ---------------------------------------------------------------- NamedRoom

  /** `at`: change time (the multi-transport passes one value to both paths, so copies compare equal) */
  presence(patch: Record<string, unknown>, at = Date.now()) {
    if (this.gone) return;
    this.own = { ...(this.own ?? {}), ...JSON.parse(JSON.stringify(patch)) };
    this.ownAt = at;
    if (this.isHub) for (const l of this.links.values()) this.send(l, { t: 'own', presence: this.own, at: this.ownAt });
    else if (this.hubLink?.fp) this.send(this.hubLink, { t: 'p', presence: this.own, at: this.ownAt });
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
  /** transport problems in Russian (null = resolved) */
  onIssue(fn: (msg: string | null) => void) {
    this.issueFns.add(fn);
    if (this.issue) fn(this.issue);
    return () => void this.issueFns.delete(fn);
  }
  currentIssue() {
    return this.issue;
  }
  /** client: the signalling server said the host is not there (false: linked, or no answer yet) */
  hostMissing() {
    return !this.isHub && this.hubAbsent && !this.hubLink?.fp;
  }
  /** diagnostics: signalling server and direct (WebRTC) link */
  netStatus(): { signal: StepState; direct: StepState } {
    const signal: StepState = this.signalOk ? 'ok' : this.signalFailed ? 'fail' : 'pending';
    let direct: StepState;
    if (this.isHub) direct = this.links.size ? 'ok' : 'pending';
    else direct = this.hubLink?.fp ? 'ok' : this.directFailed ? 'fail' : 'pending';
    return { signal, direct };
  }
  leave() {
    if (this.gone) return;
    this.gone = true;
    clearInterval(this.beat);
    this.clearTimers();
    try {
      globalThis.removeEventListener?.('pagehide', this.unload);
    } catch {
      /* ignore */
    }
    for (const l of [...this.links.values(), ...this.pending, ...(this.hubLink ? [this.hubLink] : [])]) this.closeLink(l, true);
    this.links.clear();
    this.pending.clear();
    this.hubLink = null;
    this.destroyPeer();
    this.view.clear();
    this.peerFns.clear();
    this.connFns.clear();
    this.issueFns.clear();
  }

  // ---------------------------------------------------------------- start / signalling

  /** Resolves once signalling answered (hub: the id is ours); rejects on a code collision (create) or no signalling. */
  start(create: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          this.leave();
          reject(err);
        } else resolve();
      };
      const timer = setTimeout(() => {
        this.signalFailed = true;
        done(new Error(P2P_MESSAGES.signalFail));
      }, this.t.opts.signalTimeoutMs);
      this.openPeer({
        onOpen: () => done(),
        onTaken: () => {
          if (create) done(new RoomTakenError());
          else {
            this.setIssue(P2P_MESSAGES.hostWait);
            done();
          }
        },
        onFatal: (msg) => done(new Error(msg)),
      });
    });
  }

  private async openPeer(cb?: { onOpen(): void; onTaken(): void; onFatal(msg: string): void }) {
    if (this.gone) return;
    this.destroyPeer();
    const id = this.isHub ? this.hubId : `${this.hubId}-${randomToken(9).replace(/[^A-Za-z0-9]/g, 'x')}`;
    let peer: PeerLike;
    try {
      peer = await this.t.opts.peerFactory(id);
    } catch (e) {
      cb?.onFatal(e instanceof Error ? e.message : P2P_MESSAGES.unsupported);
      return;
    }
    if (this.gone) {
      peer.destroy();
      return;
    }
    this.peer = peer;
    let opened = false;
    peer.on('open', () => {
      if (this.peer !== peer || this.gone) return;
      opened = true;
      this.signalOk = true;
      this.signalFailed = false;
      this.attempt = 0;
      if (this.issue === P2P_MESSAGES.signal || this.issue === P2P_MESSAGES.hostWait) this.setIssue(null);
      if (this.isHub) this.setConnected(true);
      cb?.onOpen();
      cb = undefined;
      if (!this.isHub) this.connectToHub();
    });
    peer.on('connection', (conn) => {
      if (this.peer !== peer || this.gone) return conn.close();
      if (!this.isHub || this.links.size >= MAX_MEMBERS) return conn.close();
      // handshakes in progress have their own small budget: per remote id and in total the oldest one gives way,
      // so a peer holding many half-open links cannot lock members out (BUG-028)
      const same = [...this.pending].filter((l) => l.conn.peer === conn.peer);
      if (same.length >= MAX_PENDING_PER_PEER) this.closeLink(same[0], true);
      if (this.pending.size >= MAX_PENDING) this.closeLink([...this.pending][0], true);
      this.adopt(conn);
    });
    peer.on('disconnected', () => {
      if (this.peer !== peer || this.gone) return;
      this.signalOk = false;
      this.hubAbsent = false;
      // signalling lost; open data connections keep working — re-register in the background
      this.schedule(() => {
        if (this.peer === peer && !peer.destroyed && peer.disconnected) {
          try {
            peer.reconnect();
          } catch {
            this.retryPeer();
          }
        }
      });
      this.refreshConnected();
    });
    peer.on('close', () => {
      if (this.peer !== peer || this.gone) return;
      this.peer = null;
      this.signalOk = false;
      this.hubAbsent = false;
      this.refreshConnected();
      this.retryPeer();
    });
    peer.on('error', (err) => {
      if (this.peer !== peer || this.gone) return;
      const type = err?.type ?? '';
      if (type === 'peer-unavailable') {
        // the hub is not registered (host left / reloading / wrong code). The signalling server answered, so our
        // own network is fine: the game sees «соперник отключился» (and may claim on time), not «нет связи» (BUG-026)
        if (!this.isHub) {
          this.signalOk = true;
          this.hubAbsent = true;
        }
        if (this.hubLink && !this.hubLink.fp) this.dropHubLink(false);
        else this.refreshConnected();
        return;
      }
      if (type === 'unavailable-id') {
        if (cb) cb.onTaken();
        cb = undefined;
        if (!this.gone) {
          if (this.isHub && opened) this.setIssue(P2P_MESSAGES.hostWait);
          this.retryPeer();
        }
        return;
      }
      if (type === 'browser-incompatible') {
        this.setIssue(P2P_MESSAGES.unsupported);
        cb?.onFatal(P2P_MESSAGES.unsupported);
        cb = undefined;
        return;
      }
      if (type === 'network' || type === 'server-error' || type === 'socket-error' || type === 'socket-closed' || type === 'disconnected') {
        this.signalOk = false;
        this.signalFailed = true;
        this.hubAbsent = false;
        if (!opened) {
          this.setIssue(P2P_MESSAGES.signal);
          this.retryPeer();
        } else {
          // keep the open data connections; re-register with the signalling server in the background
          if (!this.links.size && !this.hubLink?.fp) this.setIssue(P2P_MESSAGES.signal);
          this.schedule(() => {
            if (this.peer !== peer) return;
            if (peer.destroyed) this.retryPeer();
            else if (peer.disconnected) {
              try {
                peer.reconnect();
              } catch {
                this.retryPeer();
              }
            }
          });
          this.refreshConnected();
        }
        return;
      }
      if (type === 'webrtc') {
        if (this.hubLink && !this.hubLink.fp) this.dropHubLink(true);
        return;
      }
      // invalid-id / invalid-key / ssl-unavailable / unknown → retry later
      if (!opened) this.retryPeer();
    });
  }

  private destroyPeer() {
    const p = this.peer;
    this.peer = null;
    if (p && !p.destroyed) {
      try {
        p.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  private retryPeer() {
    if (this.gone) return;
    this.destroyPeer();
    this.schedule(() => void this.openPeer());
  }

  /** one pending retry at a time, capped exponential backoff with jitter */
  private schedule(fn: () => void) {
    if (this.gone || this.retryTimer) return;
    const steps = this.t.opts.backoff;
    const base = steps[Math.min(this.attempt, steps.length - 1)];
    this.attempt++;
    const delay = Math.round(base * (0.85 + 0.3 * this.t.opts.random()));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.gone) fn();
    }, delay);
  }

  private clearTimers() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.retryTimer = this.connectTimer = null;
  }

  // ---------------------------------------------------------------- client side

  private connectToHub() {
    if (this.gone || this.isHub || this.hubLink) return;
    const peer = this.peer;
    if (!peer || peer.destroyed) return this.retryPeer();
    if (peer.disconnected) return this.schedule(() => this.connectToHub());
    let conn: ConnLike | undefined;
    try {
      conn = peer.connect(this.hubId, { reliable: true, serialization: 'json' });
    } catch {
      conn = undefined;
    }
    if (!conn) return this.schedule(() => this.connectToHub());
    const link = this.adopt(conn);
    this.hubLink = link;
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.hubLink === link && !link.fp) this.dropHubLink(true);
    }, this.t.opts.connectTimeoutMs);
  }

  /** the link to the hub failed or closed → offline, reconnect with backoff */
  private dropHubLink(blocked: boolean) {
    const link = this.hubLink;
    if (!link) return;
    this.hubLink = null;
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    this.closeLink(link, true);
    if (blocked) this.directFailed = true;
    if (blocked && this.signalOk) this.setIssue(P2P_MESSAGES.blocked);
    if (this.view.size) {
      this.view.clear();
      this.firePeers();
    }
    this.refreshConnected();
    this.schedule(() => this.connectToHub());
  }

  // ---------------------------------------------------------------- links (both sides)

  private adopt(conn: ConnLike): Link {
    hardenConn(conn);
    const now = Date.now();
    const link: Link = { conn, fp: null, pub: null, myCh: randomToken(16), lastRx: now, born: now, queue: Promise.resolve(), closed: false, nextP: null, pTimer: null, lastPAt: 0 };
    if (this.isHub) this.pending.add(link);
    const hello = () => this.send(link, { t: 'hi', v: 1, room: this.name, pub: this.me.pub, ch: link.myCh });
    if (conn.open) hello();
    else conn.on('open', hello);
    conn.on('data', (d) => {
      if (link.closed) return;
      link.lastRx = Date.now();
      link.queue = link.queue.then(() => this.onData(link, d)).catch(() => this.onLinkClosed(link, false));
    });
    conn.on('close', () => this.onLinkClosed(link, false));
    conn.on('error', (e) => {
      const type = (e as { type?: string } | null)?.type;
      // a message we could not send is not a reason to drop the member (sends are size-checked anyway)
      if (type === 'message-too-big') return;
      this.onLinkClosed(link, type === 'negotiation-failed');
    });
    return link;
  }

  private async onData(link: Link, raw: unknown) {
    if (link.closed || this.gone) return;
    const m = parseWire(raw);
    if (!m) return;
    if (m.t === 'hb') return;
    if (m.t === 'hi') {
      if (link.pub || m.room !== this.name || m.pub === this.me.pub) return this.closeLink(link);
      link.pub = m.pub;
      const sig = await this.me.sign(proofData(this.name, m.ch, m.pub));
      if (link.closed) return;
      this.send(link, { t: 'proof', sig });
      return;
    }
    if (m.t === 'proof') {
      if (!link.pub || link.fp) return;
      const ok = await this.t.opts.identity.verify(link.pub, m.sig, proofData(this.name, link.myCh, this.me.pub));
      if (link.closed) return;
      if (!ok) return this.closeLink(link);
      this.authed(link, fingerprint(link.pub));
      return;
    }
    if (!link.fp) return; // nothing before the handshake
    if (this.isHub) {
      if (m.t !== 'p') return; // clients can only publish their own presence
      // latest wins: at most one presence per PRESENCE_MIN_INTERVAL_MS per member is applied and relayed
      link.nextP = { presence: m.presence, at: m.at };
      if (!link.pTimer) {
        const wait = link.lastPAt + PRESENCE_MIN_INTERVAL_MS - Date.now();
        if (wait <= 0) this.flushPresence(link);
        else link.pTimer = setTimeout(() => this.flushPresence(link), wait);
      }
      return;
    }
    if (link !== this.hubLink) return;
    if (m.t === 'own') {
      this.view.set(link.fp, { presence: m.presence, at: m.at });
      this.firePeers();
    } else if (m.t === 'rel') {
      // the hub vouches for third parties only — never for itself or for us
      if (m.peer === link.fp || m.peer === this.me.fp) return;
      this.view.set(m.peer, { presence: m.presence, at: m.at });
      this.firePeers();
    } else if (m.t === 'gone') {
      if (m.peer === link.fp || m.peer === this.me.fp) return;
      if (this.view.delete(m.peer)) this.firePeers();
    }
  }

  /** hub: apply and relay a member's latest presence (already validated and re-serialized by parseWire) */
  private flushPresence(link: Link) {
    link.pTimer = null;
    const m = link.nextP;
    link.nextP = null;
    if (!m || link.closed || this.gone || !link.fp || this.links.get(link.fp) !== link) return;
    link.lastPAt = Date.now();
    const prev = this.view.get(link.fp);
    if (prev && prev.at === m.at && JSON.stringify(prev.presence) === JSON.stringify(m.presence)) return;
    this.view.set(link.fp, m);
    this.firePeers();
    for (const [fp, l] of this.links) if (fp !== link.fp) this.send(l, { t: 'rel', peer: link.fp, presence: m.presence, at: m.at });
  }

  private authed(link: Link, fp: string) {
    link.fp = fp;
    if (this.isHub) {
      this.pending.delete(link);
      if (!this.links.has(fp) && this.links.size >= MAX_MEMBERS) return this.closeLink(link, true);
      const old = this.links.get(fp);
      if (old && old !== link) this.closeLink(old, true); // same document reconnected — keep the newest link
      this.links.set(fp, link);
      if (this.own) this.send(link, { t: 'own', presence: this.own, at: this.ownAt });
      for (const [p, mem] of this.view) if (p !== fp) this.send(link, { t: 'rel', peer: p, presence: mem.presence, at: mem.at });
      this.refreshConnected();
      return;
    }
    if (link !== this.hubLink) return this.closeLink(link);
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    this.attempt = 0;
    this.hubAbsent = false;
    this.directFailed = false;
    if (this.issue === P2P_MESSAGES.blocked) this.setIssue(null);
    if (this.own) this.send(link, { t: 'p', presence: this.own, at: this.ownAt });
    this.refreshConnected();
  }

  private onLinkClosed(link: Link, iceFailed: boolean) {
    if (link.closed) return;
    if (!this.isHub && link === this.hubLink && !link.fp) {
      // never got through: ICE failure = the network blocks direct connections
      this.closeLink(link, true);
      this.dropHubLink(iceFailed);
      return;
    }
    this.closeLink(link);
  }

  /** close a link and forget what it carried */
  private closeLink(link: Link, quiet = false) {
    if (link.pTimer) clearTimeout(link.pTimer);
    link.pTimer = null;
    link.nextP = null;
    if (!link.closed) {
      link.closed = true;
      try {
        link.conn.close();
      } catch {
        /* ignore */
      }
    }
    if (quiet || this.gone) {
      if (this.isHub && link.fp && this.links.get(link.fp) === link) this.links.delete(link.fp);
      this.pending.delete(link);
      return;
    }
    if (this.isHub) {
      this.pending.delete(link);
      if (link.fp && this.links.get(link.fp) === link) {
        this.links.delete(link.fp);
        const fp = link.fp;
        if (this.view.delete(fp)) this.firePeers();
        for (const l of this.links.values()) this.send(l, { t: 'gone', peer: fp });
        this.refreshConnected();
      }
    } else if (link === this.hubLink) this.dropHubLink(false);
  }

  private heartbeat() {
    if (this.gone) return;
    const now = Date.now();
    const all = [...this.links.values(), ...(this.hubLink?.fp ? [this.hubLink] : [])];
    for (const l of all) {
      if (now - l.lastRx > this.t.opts.deadMs) this.closeLink(l);
      else this.send(l, { t: 'hb' });
    }
    // unauthenticated incoming links that never finish the handshake
    // (deadline from the link's creation: `hb` or junk does not extend it — BUG-028)
    for (const l of [...this.pending]) if (now - l.born > this.t.opts.connectTimeoutMs) this.closeLink(l, true);
  }

  private send(link: Link, m: Wire) {
    if (link.closed || !link.conn.open) return;
    try {
      // never hand PeerJS a message it would refuse (its error would close the recipient's link — BUG-027)
      if (m.t !== 'hb' && utf8.encode(JSON.stringify(m)).byteLength > MAX_SEND_BYTES) return;
      link.conn.send(m);
    } catch {
      /* the close event follows */
    }
  }

  // ---------------------------------------------------------------- state fan-out

  private refreshConnected() {
    if (this.isHub) this.setConnected(this.signalOk || this.links.size > 0);
    // client: linked to the hub, or the signalling server (= our network works) says the host is not there
    else this.setConnected(!!this.hubLink?.fp || (this.signalOk && this.hubAbsent));
  }
  private setConnected(c: boolean) {
    if (this.gone || c === this.isConnected) return;
    this.isConnected = c;
    for (const fn of [...this.connFns]) fn(c);
  }
  private setIssue(msg: string | null) {
    if (this.gone || msg === this.issue) return;
    this.issue = msg;
    for (const fn of [...this.issueFns]) fn(msg);
  }
  private firePeers() {
    const list = this.peers();
    for (const fn of [...this.peerFns]) fn(list);
  }
}

function proofData(room: string, challenge: string, verifierPub: string) {
  return `khod-p2p/1|${room}|${challenge}|${verifierPub}`;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{1,400}$/;

/**
 * PeerJS parses a message before the app sees it (JSON / msgpack): a `null`, junk bytes or a bad chunk from any
 * peer would throw inside its data-channel listener → an uncaught error in the page (BUG-030). Such messages are
 * dropped here. Duck-typed: a no-op for connections that are not PeerJS DataConnections (tests).
 */
export function hardenConn(conn: ConnLike) {
  const c = conn as unknown as { _handleDataMessage?: (e: unknown) => unknown; __khodGuard?: boolean };
  if (c.__khodGuard || typeof c._handleDataMessage !== 'function') return;
  const orig = c._handleDataMessage;
  c._handleDataMessage = function (this: unknown, e: unknown) {
    try {
      return orig.call(this, e);
    } catch {
      return undefined; // malformed message from the remote side — ignored
    }
  };
  c.__khodGuard = true;
}

/**
 * Validate an incoming message; anything malformed or oversized → null. Presences come back as a fresh copy
 * parsed from their own serialization (plain JSON data, ≤ MAX_PRESENCE_BYTES UTF-8 bytes).
 */
export function parseWire(raw: unknown): Wire | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const okAt = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
  const presence = (x: unknown): { v: unknown } | null => {
    if (x !== null && (typeof x !== 'object' || Array.isArray(x))) return null;
    try {
      const s = JSON.stringify(x);
      // cheap pre-check (a UTF-16 unit is ≥ 1 UTF-8 byte), then the exact byte count
      if (s.length > MAX_PRESENCE_BYTES || utf8.encode(s).byteLength > MAX_PRESENCE_BYTES) return null;
      return { v: JSON.parse(s) };
    } catch {
      return null;
    }
  };
  switch (m.t) {
    case 'hb':
      return { t: 'hb' };
    case 'hi':
      return m.v === 1 && typeof m.room === 'string' && typeof m.pub === 'string' && TOKEN_RE.test(m.pub) && typeof m.ch === 'string' && TOKEN_RE.test(m.ch)
        ? { t: 'hi', v: 1, room: m.room, pub: m.pub, ch: m.ch }
        : null;
    case 'proof':
      return typeof m.sig === 'string' && TOKEN_RE.test(m.sig) ? { t: 'proof', sig: m.sig } : null;
    case 'p':
    case 'own': {
      const p = okAt(m.at) ? presence(m.presence) : null;
      return p ? { t: m.t, presence: p.v, at: m.at as number } : null;
    }
    case 'rel': {
      const p = typeof m.peer === 'string' && PEER_RE.test(m.peer) && okAt(m.at) ? presence(m.presence) : null;
      return p ? { t: 'rel', peer: m.peer as string, presence: p.v, at: m.at as number } : null;
    }
    case 'gone':
      return typeof m.peer === 'string' && PEER_RE.test(m.peer) ? { t: 'gone', peer: m.peer } : null;
    default:
      return null;
  }
}
