/**
 * In-memory stand-in for the PeerJS layer used by room-p2p.ts: a signalling "server" that hands out ids
 * and brokers data connections. Deliveries are asynchronous (setTimeout, works with fake timers).
 */
import type { ConnLike, Identity, IdentityProvider, PeerFactory, PeerLike } from '../../src/core/room-p2p.ts';
import { fingerprint } from '../../src/core/room-p2p.ts';

type Fn = (...a: any[]) => void;

class Emitter {
  private fns = new Map<string, Fn[]>();
  on(ev: string, fn: Fn) {
    const l = this.fns.get(ev) ?? [];
    l.push(fn);
    this.fns.set(ev, l);
    return this;
  }
  emit(ev: string, ...a: unknown[]) {
    for (const fn of [...(this.fns.get(ev) ?? [])]) fn(...a);
  }
}

export class MockConn extends Emitter implements ConnLike {
  open = false;
  other!: MockConn;
  closed = false;
  readonly peer: string;
  readonly net: MockSignal;
  /** sent messages (tests) */
  sent: unknown[] = [];
  constructor(net: MockSignal, remoteId: string) {
    super();
    this.net = net;
    this.peer = remoteId;
  }
  send(data: unknown) {
    if (!this.open) throw new Error('not open');
    this.sent.push(data);
    const copy = JSON.parse(JSON.stringify(data));
    const to = this.other;
    setTimeout(() => {
      if (to.open && !to.closed) to.emit('data', copy);
    }, this.net.latency);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.emit('close');
    const o = this.other;
    setTimeout(() => o.close(), this.net.latency);
  }
  /** cut silently (no close event on either side), e.g. a frozen network path */
  blackhole() {
    this.open = this.other.open = false;
  }
}

export class MockPeer extends Emitter implements PeerLike {
  id: string;
  disconnected = true;
  destroyed = false;
  conns: MockConn[] = [];
  readonly net: MockSignal;
  constructor(net: MockSignal, id: string) {
    super();
    this.net = net;
    this.id = id;
    net.all.push(this);
    setTimeout(() => this.register(), net.latency);
  }
  private register() {
    if (this.destroyed) return;
    if (!this.net.up) {
      this.emit('error', { type: 'network', message: 'Lost connection to server.' });
      if (!this.everOpen) this.destroy();
      return;
    }
    const holder = this.net.ids.get(this.id);
    if (holder && holder !== this) {
      this.emit('error', { type: 'unavailable-id', message: `ID "${this.id}" is taken` });
      if (!this.everOpen) this.destroy();
      return;
    }
    this.net.ids.set(this.id, this);
    this.disconnected = false;
    this.everOpen = true;
    this.emit('open', this.id);
  }
  private everOpen = false;
  connect(id: string): ConnLike {
    const local = new MockConn(this.net, id);
    const remote = new MockConn(this.net, this.id);
    local.other = remote;
    remote.other = local;
    this.conns.push(local);
    setTimeout(() => {
      if (this.destroyed || local.closed) return;
      const target = this.net.ids.get(id);
      if (!target || target.destroyed || target.disconnected) {
        this.emit('error', { type: 'peer-unavailable', message: `Could not connect to peer ${id}` });
        return;
      }
      if (this.net.blocked) {
        setTimeout(() => {
          if (!local.closed) local.emit('error', { type: 'negotiation-failed' });
          local.close();
        }, this.net.iceFailMs);
        return;
      }
      target.conns.push(remote);
      target.emit('connection', remote);
      setTimeout(() => {
        if (local.closed || remote.closed || target.destroyed || this.destroyed) return;
        local.open = remote.open = true;
        remote.emit('open');
        local.emit('open');
      }, this.net.latency);
    }, this.net.latency);
    return local;
  }
  reconnect() {
    if (!this.disconnected || this.destroyed) return;
    setTimeout(() => this.register(), this.net.latency);
  }
  /** signalling socket lost (data connections survive) */
  dropSignal() {
    if (this.disconnected) return;
    if (this.net.ids.get(this.id) === this) this.net.ids.delete(this.id);
    this.emit('error', { type: 'network', message: 'Lost connection to server.' });
    this.disconnected = true;
    this.emit('disconnected', this.id);
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.net.ids.get(this.id) === this) this.net.ids.delete(this.id);
    if (!this.disconnected) {
      this.disconnected = true;
      this.emit('disconnected', this.id);
    }
    for (const c of this.conns) c.close();
    this.emit('close');
  }
  /** the page vanished without a goodbye: connections go silent, the id stays registered for `staleMs` */
  crash(staleMs: number) {
    this.destroyed = true;
    this.disconnected = true;
    for (const c of this.conns) c.blackhole();
    setTimeout(() => {
      if (this.net.ids.get(this.id) === this) this.net.ids.delete(this.id);
    }, staleMs);
  }
}

export class MockSignal {
  ids = new Map<string, MockPeer>();
  all: MockPeer[] = [];
  latency = 5;
  up = true;
  blocked = false;
  iceFailMs = 3000;
  factory: PeerFactory = (id) => new MockPeer(this, id);
  peer(id: string): MockPeer | undefined {
    return this.ids.get(id);
  }
}

/** Identity "PKI oracle": signatures can only be made through the identity object (stands in for a private key). */
export function mockIdentities(): IdentityProvider & { made: Identity[] } {
  const secrets = new Map<string, string>();
  let n = 0;
  const made: Identity[] = [];
  return {
    made,
    async create() {
      const pub = `pub${++n}x${Math.random().toString(36).slice(2, 10)}`;
      const secret = `s${Math.random().toString(36).slice(2)}`;
      secrets.set(pub, secret);
      const id: Identity = { pub, fp: fingerprint(pub), sign: async (data) => sigOf(secret, data) };
      made.push(id);
      return id;
    },
    async verify(pub, sig, data) {
      const s = secrets.get(pub);
      return !!s && sig === sigOf(s, data);
    },
  };
}
function sigOf(secret: string, data: string) {
  let h = 0;
  for (const ch of secret + '|' + data) h = (Math.imul(h, 31) + ch.charCodeAt(0)) | 0;
  return 'g' + (h >>> 0).toString(36) + secret.length;
}
