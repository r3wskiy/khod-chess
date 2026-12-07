/**
 * In-memory stand-in for the platform `room` capability: a hub that links several fake clients.
 * Used by the tests and usable in the browser (two boards on one page / dev mode).
 *
 * Presence semantics follow the platform: `presence(patch)` merges into the client's own presence
 * and is delivered to every other member of the room. Options simulate a bad network:
 * `latency` (ms or a function → random per delivery, so updates can arrive out of order),
 * `dropRate` (0..1 — presence updates lost on the way), and per-client `disconnect()` / `reconnect()`
 * (the server forgets the client's presence; peers see it leave and come back).
 *
 * Identity is stamped like the platform does, outside the presence data, so it cannot be forged:
 * - `peer` — one client = one open document: stable across disconnect/reconnect of that client, a new
 *   client (= a reload / another tab / another device) gets a new peer id;
 * - `by` — the viewer's durable user id: `hub.client(label, { user: 'u1' })`; `null` by default, as on
 *   the platform when the artifact does not declare the `user` capability.
 */
import type { NamedRoom, RoomPeer, RoomTransport } from './online.ts';

export interface FakeHubOptions {
  latency?: number | (() => number);
  dropRate?: number;
  random?: () => number;
}

const ROOM_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/;

interface Member {
  peer: string;
  by: string | null;
  client: FakeRoomClient;
  room: FakeNamedRoom;
  presence: Record<string, unknown> | null;
  updatedAt: number;
}

export class FakeRoomHub {
  latency: number | (() => number);
  dropRate: number;
  random: () => number;
  private rooms = new Map<string, Map<string, Member>>();
  private nextPeer = 1;
  /** total presence deliveries dropped (tests) */
  dropped = 0;

  constructor(opts: FakeHubOptions = {}) {
    this.latency = opts.latency ?? 0;
    this.dropRate = opts.dropRate ?? 0;
    this.random = opts.random ?? Math.random;
  }

  /** A new document. `user` = platform user id stamped as `by` on its presence (default null). */
  client(label = 'c', opts: { user?: string | null } = {}): FakeRoomClient {
    return new FakeRoomClient(this, label, opts.user ?? null);
  }

  /** members of a room (server view) */
  members(name: string): { peer: string; by: string | null; presence: unknown }[] {
    return [...(this.rooms.get(name)?.values() ?? [])].map((m) => ({ peer: m.peer, by: m.by, presence: m.presence }));
  }

  /** @internal */
  newPeerId(label: string) {
    return `${label}-${this.nextPeer++}`;
  }
  /** @internal */
  delay(): number {
    return typeof this.latency === 'function' ? this.latency() : this.latency;
  }

  /** @internal */
  add(m: Member) {
    const name = m.room.name;
    let room = this.rooms.get(name);
    if (!room) this.rooms.set(name, (room = new Map()));
    room.set(m.peer, m);
    // the joiner learns everyone, everyone learns the joiner (joins are never dropped)
    for (const other of room.values()) {
      if (other === m || !other.client.isConnected()) continue;
      this.send(other, m, false);
      this.send(m, other, false);
    }
  }
  /** @internal */
  remove(m: Member) {
    const room = this.rooms.get(m.room.name);
    if (!room || room.get(m.peer) !== m) return;
    room.delete(m.peer);
    for (const other of room.values()) {
      if (!other.client.isConnected()) continue;
      const viewer = other;
      setTimeout(() => {
        if (this.rooms.get(m.room.name)?.has(m.peer)) return; // the same document is back already
        if (viewer.room.view.delete(m.peer)) viewer.room.fire();
      }, this.delay());
    }
  }
  /** @internal broadcast `from`'s presence to the room */
  broadcast(from: Member) {
    const room = this.rooms.get(from.room.name);
    if (!room) return;
    for (const other of room.values()) {
      if (other === from || !other.client.isConnected()) continue;
      this.send(other, from, true);
    }
  }
  private send(to: Member, from: Member, droppable: boolean) {
    const rate = to.client.dropRate ?? this.dropRate;
    if (droppable && rate > 0 && this.random() < rate) {
      this.dropped++;
      return;
    }
    const snapshot = from.presence === null ? null : JSON.parse(JSON.stringify(from.presence));
    const updatedAt = from.updatedAt;
    setTimeout(() => {
      // the sender may have left meanwhile
      const room = this.rooms.get(from.room.name);
      if (!room || room.get(from.peer) !== from || !to.client.isConnected() || room.get(to.peer) !== to) return;
      to.room.view.set(from.peer, { presence: snapshot, updatedAt, by: from.by });
      to.room.fire();
    }, this.delay());
  }
}

export class FakeRoomClient implements RoomTransport {
  /** per-client override of the hub's drop rate for incoming updates */
  dropRate: number | undefined;
  private connectedFlag = true;
  private rooms = new Set<FakeNamedRoom>();
  /** if true, join() rejects (capability error) */
  failJoin = false;

  readonly hub: FakeRoomHub;
  readonly label: string;
  /** platform-stamped user id (null: no `user` capability) */
  readonly user: string | null;
  /** platform-stamped document id: stable for this client's life, also across reconnects */
  readonly peerId: string;

  constructor(hub: FakeRoomHub, label: string, user: string | null = null) {
    this.hub = hub;
    this.label = label;
    this.user = user;
    this.peerId = hub.newPeerId(label);
  }

  join(name: string): Promise<NamedRoom> {
    if (!ROOM_RE.test(name)) return Promise.reject(new Error('invalid room name'));
    if (this.failJoin) return Promise.reject(new Error('join failed'));
    const room = new FakeNamedRoom(this, name);
    this.rooms.add(room);
    if (this.connectedFlag) room.attach();
    return Promise.resolve(room);
  }

  isConnected() {
    return this.connectedFlag;
  }

  /** network down: peers see us leave; our presence is forgotten by the server */
  disconnect() {
    if (!this.connectedFlag) return;
    this.connectedFlag = false;
    for (const r of this.rooms) {
      r.detach();
      r.view.clear();
      r.fireConnection(false);
      r.fire();
    }
  }
  /** network back: rejoin all rooms (same peer id — same document) with no presence (the client must re-publish) */
  reconnect() {
    if (this.connectedFlag) return;
    this.connectedFlag = true;
    for (const r of this.rooms) {
      r.attach();
      r.fireConnection(true);
    }
  }

  /** @internal */
  forget(r: FakeNamedRoom) {
    this.rooms.delete(r);
  }
}

class FakeNamedRoom implements NamedRoom {
  view = new Map<string, { presence: unknown; updatedAt: number; by: string | null }>();
  private own: Record<string, unknown> | null = null;
  private peerFns = new Set<(p: RoomPeer[]) => void>();
  private connFns = new Set<(c: boolean) => void>();
  private memberRef: Member | null = null;
  private gone = false;
  private client: FakeRoomClient;
  readonly name: string;

  constructor(client: FakeRoomClient, name: string) {
    this.client = client;
    this.name = name;
  }

  attach() {
    if (this.gone) return;
    const m: Member = {
      peer: this.client.peerId,
      by: this.client.user,
      client: this.client,
      room: this,
      presence: null,
      updatedAt: Date.now(),
    };
    this.memberRef = m;
    this.own = null; // server forgot us
    this.client.hub.add(m);
  }
  detach() {
    if (this.memberRef) this.client.hub.remove(this.memberRef);
    this.memberRef = null;
  }

  presence(patch: Record<string, unknown>) {
    if (this.gone) return;
    this.own = { ...(this.own ?? {}), ...JSON.parse(JSON.stringify(patch)) };
    if (!this.memberRef || !this.client.isConnected()) return; // offline: lost
    this.memberRef.presence = this.own;
    this.memberRef.updatedAt = Date.now();
    this.client.hub.broadcast(this.memberRef);
  }
  peers(): RoomPeer[] {
    const list: RoomPeer[] = [];
    if (this.memberRef) list.push({ peer: this.memberRef.peer, by: this.memberRef.by, isMe: true, sameTab: true, presence: this.own, updatedAt: this.memberRef.updatedAt });
    for (const [peer, v] of this.view) list.push({ peer, by: v.by, isMe: false, sameTab: false, presence: v.presence, updatedAt: v.updatedAt });
    return list;
  }
  onPeers(fn: (p: RoomPeer[]) => void) {
    this.peerFns.add(fn);
    return () => void this.peerFns.delete(fn);
  }
  connected() {
    return this.client.isConnected() && !this.gone;
  }
  onConnection(fn: (c: boolean) => void) {
    this.connFns.add(fn);
    return () => void this.connFns.delete(fn);
  }
  leave() {
    if (this.gone) return;
    this.detach();
    this.gone = true;
    this.view.clear();
    this.client.forget(this);
  }

  fire() {
    if (this.gone) return;
    const peers = this.peers();
    for (const fn of [...this.peerFns]) fn(peers);
  }
  fireConnection(c: boolean) {
    for (const fn of [...this.connFns]) fn(c);
  }
}
