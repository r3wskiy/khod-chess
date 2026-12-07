/**
 * Dev transport: a `room` over BroadcastChannel — tabs of the same browser profile see each other.
 * Used only by the #dev-online mode (two tabs / two Playwright pages) when the real platform room
 * is not available. Same contract as the platform: absolute presence, peers(), onPeers().
 */
import type { NamedRoom, RoomPeer, RoomTransport } from './online.ts';

const ROOM_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/;
const STALE_MS = 6000;
const BEAT_MS = 1000;

type Msg =
  | { t: 'state'; peer: string; presence: unknown; at: number }
  | { t: 'hello'; peer: string }
  | { t: 'bye'; peer: string };

export class BroadcastRoomTransport implements RoomTransport {
  join(name: string): Promise<NamedRoom> {
    if (!ROOM_RE.test(name)) return Promise.reject(new Error('invalid room name'));
    if (typeof BroadcastChannel === 'undefined') return Promise.reject(new Error('BroadcastChannel unavailable'));
    return Promise.resolve(new BroadcastRoom(name));
  }
}

class BroadcastRoom implements NamedRoom {
  private ch: BroadcastChannel;
  private me = 'p' + Math.random().toString(36).slice(2, 10);
  private own: Record<string, unknown> | null = null;
  private ownAt = Date.now();
  private view = new Map<string, { presence: unknown; at: number; seen: number }>();
  private fns = new Set<(p: RoomPeer[]) => void>();
  private timer: ReturnType<typeof setInterval>;
  private gone = false;

  constructor(name: string) {
    this.ch = new BroadcastChannel('khod-room:' + name);
    this.ch.onmessage = (e) => this.onMsg(e.data as Msg);
    this.ch.postMessage({ t: 'hello', peer: this.me } satisfies Msg);
    this.timer = setInterval(() => {
      this.send();
      const now = Date.now();
      let changed = false;
      for (const [p, v] of this.view) {
        if (now - v.seen > STALE_MS) {
          this.view.delete(p);
          changed = true;
        }
      }
      if (changed) this.fire();
    }, BEAT_MS);
  }

  private send() {
    if (this.gone || !this.own) return;
    this.ch.postMessage({ t: 'state', peer: this.me, presence: this.own, at: this.ownAt } satisfies Msg);
  }
  private onMsg(m: Msg) {
    if (this.gone || !m || typeof m !== 'object' || typeof m.peer !== 'string' || m.peer === this.me) return;
    if (m.t === 'hello') this.send();
    else if (m.t === 'bye') {
      if (this.view.delete(m.peer)) this.fire();
    } else if (m.t === 'state') {
      const prev = this.view.get(m.peer);
      const same = prev && prev.at === m.at;
      this.view.set(m.peer, { presence: m.presence, at: m.at, seen: Date.now() });
      if (!same) this.fire();
    }
  }
  private fire() {
    const list = this.peers();
    for (const fn of [...this.fns]) fn(list);
  }

  presence(patch: Record<string, unknown>) {
    if (this.gone) return;
    this.own = { ...(this.own ?? {}), ...JSON.parse(JSON.stringify(patch)) };
    this.ownAt = Date.now();
    this.send();
  }
  peers(): RoomPeer[] {
    const list: RoomPeer[] = [{ peer: this.me, isMe: true, sameTab: true, presence: this.own, updatedAt: this.ownAt }];
    for (const [peer, v] of this.view) list.push({ peer, isMe: false, sameTab: false, presence: v.presence, updatedAt: v.at });
    return list;
  }
  onPeers(fn: (p: RoomPeer[]) => void) {
    this.fns.add(fn);
    return () => void this.fns.delete(fn);
  }
  connected() {
    return !this.gone;
  }
  onConnection() {
    return () => {};
  }
  leave() {
    if (this.gone) return;
    this.ch.postMessage({ t: 'bye', peer: this.me } satisfies Msg);
    this.gone = true;
    clearInterval(this.timer);
    this.ch.close();
  }
}
