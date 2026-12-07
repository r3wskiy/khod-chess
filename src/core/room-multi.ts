/**
 * Online transport of the standalone site / desktop app: WebRTC (room-p2p.ts) and the encrypted MQTT relay
 * (room-relay.ts) side by side, behind one `NamedRoom`.
 *
 * - Both start at once with the same page identity (key pair → the same `peer` fingerprint on both paths).
 * - `presence()` goes out on both; `peers()` is the union by fingerprint, each peer's newest presence (`updatedAt`,
 *   the sender's own change time) wins, ties go to the direct path. OnlineGame merges absolute state and ignores
 *   stale `seq`, so getting the same presence twice is harmless; identical updates are not even re-announced.
 * - join resolves as soon as either path is up (create waits up to `createWaitMs` for PeerJS, which detects code
 *   collisions); it rejects only when both fail, saying which steps failed.
 * - WebRTC is preferred (path «напрямую» whenever the other members are seen over the data channel); the relay
 *   stays connected as a hot standby, so a dropped data channel never interrupts the game. If PeerJS could not
 *   start at all, it is retried in the background (10 s … 60 s).
 */
import type { NamedRoom, RoomPeer, RoomTransport } from './online.ts';
import { P2PRoomTransport, P2P_MESSAGES, webCryptoIdentity, type Identity, type IdentityProvider, type P2POptions, type StepState } from './room-p2p.ts';
import { RelayRoom, relayBrokers, type BrokerStatus, type RelayOptions } from './room-relay.ts';

export type TransportPath = 'direct' | 'relay';

export interface NetStatus {
  /** PeerJS signalling server */
  signal: StepState;
  /** WebRTC data channel to the host (host: to at least one member) */
  direct: StepState;
  /** at least one broker subscribed */
  relay: StepState;
  brokers: BrokerStatus[];
  /** brokers that carried the other members' messages recently (host names) */
  activeBrokers: string[];
  path: TransportPath | null;
}

export const NET_MESSAGES = {
  signal: 'сервер соединений PeerJS недоступен',
  direct: 'прямое соединение (WebRTC) не устанавливается — сеть его блокирует',
  relay: 'ретрансляторы недоступны',
  prefix: 'Нет связи: ',
  suffix: '. Проверьте интернет или попробуйте другую сеть — переподключаемся…',
  joinFail: 'Не удалось подключиться к партии: ',
  joinSuffix: '. Проверьте интернет или попробуйте другую сеть.',
} as const;

export const PATH_LABELS: Record<TransportPath, string> = { direct: 'напрямую', relay: 'через ретранслятор' };

export interface MultiOptions {
  p2p?: P2POptions | null;
  /** null = no relay */
  relay?: RelayOptions | null;
  identity?: IdentityProvider;
  /** relay must be up within this time, or join fails when PeerJS failed too */
  relayTimeoutMs?: number;
  /** create: how long to wait for PeerJS (code collision check) once the relay is up */
  createWaitMs?: number;
  /** background retries of PeerJS after it failed to start */
  p2pRetryMs?: number[];
}

export class MultiRoomTransport implements RoomTransport {
  readonly opts: MultiOptions;
  private ident: Promise<Identity> | null = null;
  private provider: IdentityProvider;
  private baseProvider: IdentityProvider;
  readonly p2p: P2PRoomTransport | null;
  /** the last joined room (diagnostics panel) */
  current: MultiRoom | null = null;

  constructor(opts: MultiOptions = {}) {
    this.opts = opts;
    const base = opts.identity ?? webCryptoIdentity;
    this.baseProvider = base;
    // one identity per page for both paths
    this.provider = { create: () => this.identity(), verify: (p, s, d) => base.verify(p, s, d) };
    this.p2p = opts.p2p === null ? null : new P2PRoomTransport({ ...(opts.p2p ?? {}), identity: this.provider });
  }
  identity(): Promise<Identity> {
    this.ident ??= this.baseProvider.create();
    return this.ident;
  }

  join(name: string): Promise<NamedRoom> {
    return this.joinAs(name, {});
  }

  async joinAs(name: string, jo: { hub?: boolean; create?: boolean }): Promise<NamedRoom> {
    const me = await this.identity();
    const relayOpts = this.opts.relay === null ? null : { ...(this.opts.relay ?? {}), identity: this.provider };
    const useRelay = !!relayOpts && (relayOpts.brokers ?? relayBrokers()).length > 0;
    const room = new MultiRoom(this, name, me, !!jo.hub, useRelay ? relayOpts : null);
    await room.start(!!jo.create);
    this.current = room;
    return room;
  }
}

export class MultiRoom implements NamedRoom {
  readonly name: string;
  readonly isHub: boolean;
  private t: MultiRoomTransport;
  private me: Identity;
  private p2p: (NamedRoom & { netStatus(): { signal: StepState; direct: StepState }; hostMissing(): boolean }) | null = null;
  /** PeerJS start state (before/without a room) */
  private p2pState: StepState = 'pending';
  /** the P2P room while it is still starting (its live status) */
  private p2pStarting: { netStatus(): { signal: StepState; direct: StepState } } | null = null;
  private relay: RelayRoom | null;
  private own: Record<string, unknown> | null = null;
  private ownAt = Date.now();
  private peerFns = new Set<(p: RoomPeer[]) => void>();
  private connFns = new Set<(c: boolean) => void>();
  private issueFns = new Set<(msg: string | null) => void>();
  private p2pUnsubs: (() => void)[] = [];
  private issue: string | null = null;
  private isConnected = false;
  private peersKey = '';
  private gone = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retries = 0;
  private tick: ReturnType<typeof setInterval>;
  private started = Date.now();

  constructor(t: MultiRoomTransport, name: string, me: Identity, isHub: boolean, relayOpts: RelayOptions | null) {
    this.t = t;
    this.name = name;
    this.me = me;
    this.isHub = isHub;
    this.relay = relayOpts ? new RelayRoom(name, me, isHub, relayOpts) : null;
    if (!t.p2p) this.p2pState = 'off';
    if (this.relay) {
      this.relay.onPeers(() => this.onSub());
      this.relay.onConnection(() => this.onSub());
      this.relay.onStatus(() => this.onSub());
    }
    this.tick = setInterval(() => this.onSub(), 1000);
  }

  start(create: boolean): Promise<void> {
    void this.relay?.start();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let p2pFailed = !this.t.p2p;
      let p2pErr: Error | null = null;
      let relayUp = false;
      let relayFailed = !this.relay;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) {
          this.leave();
          reject(err);
        } else {
          this.onSub();
          resolve();
        }
      };
      const bothFailed = () => {
        if (!p2pFailed || !relayFailed) return;
        if (!this.relay && p2pErr) return finish(p2pErr);
        const parts: string[] = [];
        if (this.t.p2p) parts.push(p2pErr && p2pErr.message !== P2P_MESSAGES.signalFail ? p2pErr.message.replace(/\.$/, '') : NET_MESSAGES.signal);
        if (this.relay) parts.push(NET_MESSAGES.relay);
        finish(new Error(NET_MESSAGES.joinFail + parts.join('; ') + NET_MESSAGES.joinSuffix));
      };
      if (this.t.p2p) {
        this.startP2P(!!create).then((r) => {
          if (r === 'ok') return finish();
          if (r instanceof Error && r.name === 'RoomTakenError') {
            if (!settled) return finish(r);
            return; // collision noticed after the relay-only start: stay on the relay
          }
          p2pFailed = true;
          p2pErr = r instanceof Error ? r : null;
          if (relayUp) finish();
          else bothFailed();
          this.scheduleP2PRetry();
        });
      }
      if (this.relay) {
        this.relay.whenUp(this.t.opts.relayTimeoutMs ?? 10_000).then((up) => {
          if (up) {
            relayUp = true;
            if (!create || p2pFailed) finish();
            else setTimeout(() => finish(), this.t.opts.createWaitMs ?? 8000);
          } else {
            relayFailed = true;
            bothFailed();
          }
        });
      }
      if (!this.t.p2p && !this.relay) finish(new Error(NET_MESSAGES.joinFail + NET_MESSAGES.signal + NET_MESSAGES.joinSuffix));
    });
  }

  /** start (or restart) the WebRTC path; never rejects */
  private async startP2P(create: boolean): Promise<'ok' | Error> {
    this.p2pState = 'pending';
    try {
      const room = (await this.t.p2p!.joinAs(this.name, { hub: this.isHub, create }, (r) => (this.p2pStarting = r))) as MultiRoom['p2p'];
      this.p2pStarting = null;
      if (this.gone) {
        room!.leave();
        return 'ok';
      }
      this.attachP2P(room!);
      return 'ok';
    } catch (e) {
      this.p2pStarting = null;
      if (!this.gone) this.p2pState = 'fail';
      this.onSub();
      return e instanceof Error ? e : new Error(String(e));
    }
  }

  private scheduleP2PRetry() {
    if (this.gone || this.retryTimer || this.p2p || !this.t.p2p) return;
    const steps = this.t.opts.p2pRetryMs ?? [10_000, 20_000, 40_000, 60_000];
    const delay = steps[Math.min(this.retries++, steps.length - 1)];
    this.retryTimer = setTimeout(async () => {
      this.retryTimer = null;
      if (this.gone || this.p2p) return;
      const r = await this.startP2P(false);
      if (r !== 'ok') this.scheduleP2PRetry();
    }, delay);
  }

  private attachP2P(room: NonNullable<MultiRoom['p2p']>) {
    this.p2p = room;
    this.p2pState = 'ok';
    const u = [room.onPeers(() => this.onSub()), room.onConnection(() => this.onSub()), room.onIssue?.(() => this.onSub())];
    for (const f of u) if (typeof f === 'function') this.p2pUnsubs.push(f);
    if (this.own) (room as { presence(p: Record<string, unknown>, at?: number): void }).presence(this.own, this.ownAt);
    this.onSub();
  }

  // ---------------------------------------------------------------- NamedRoom

  presence(patch: Record<string, unknown>) {
    if (this.gone) return;
    const copy = JSON.parse(JSON.stringify(patch)) as Record<string, unknown>;
    this.own = { ...(this.own ?? {}), ...copy };
    this.ownAt = Date.now();
    (this.p2p as { presence(p: Record<string, unknown>, at?: number): void } | null)?.presence(copy, this.ownAt);
    this.relay?.presence(copy, this.ownAt);
  }

  peers(): RoomPeer[] {
    return [{ peer: this.me.fp, by: null, isMe: true, sameTab: true, presence: this.own, updatedAt: this.ownAt }, ...this.others().map((o) => o.peer)];
  }

  /** others, each with its newest presence and whether the direct path has it */
  private others(): { peer: RoomPeer; direct: boolean }[] {
    const map = new Map<string, { peer: RoomPeer; direct: boolean }>();
    const take = (list: RoomPeer[] | undefined, direct: boolean) => {
      for (const p of list ?? []) {
        if (!p || p.isMe || p.peer === this.me.fp) continue;
        const cur = map.get(p.peer);
        if (!cur) map.set(p.peer, { peer: { ...p, by: null }, direct });
        else {
          if (direct) cur.direct = true;
          if ((p.updatedAt ?? 0) > (cur.peer.updatedAt ?? 0)) cur.peer = { ...p, by: null };
        }
      }
    };
    take(this.p2p ? safe(() => this.p2p!.peers(), []) : [], true);
    take(this.relay ? this.relay.peers() : [], false);
    return [...map.values()];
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
  onIssue(fn: (msg: string | null) => void) {
    this.issueFns.add(fn);
    if (this.issue) fn(this.issue);
    return () => void this.issueFns.delete(fn);
  }
  currentIssue() {
    return this.issue;
  }

  hostMissing(): boolean {
    if (this.isHub) return false;
    if (this.p2p && this.p2p.netStatus().direct === 'ok') return false;
    if (this.relay?.hubSeen()) return false;
    return !!(this.p2p && safe(() => this.p2p!.hostMissing(), false)) || !!this.relay?.hostMissing();
  }

  /** the path the other members are seen on (null: nobody else yet) */
  path(): TransportPath | null {
    const o = this.others();
    if (!o.length) return null;
    return o.every((x) => x.direct) ? 'direct' : 'relay';
  }

  netStatus(): NetStatus {
    const ps = this.p2p ? this.p2p.netStatus() : this.p2pStarting ? this.p2pStarting.netStatus() : null;
    return {
      signal: ps ? ps.signal : this.p2pState === 'off' ? 'off' : this.p2pState,
      direct: ps ? ps.direct : this.p2pState === 'off' ? 'off' : this.p2pState === 'fail' ? 'fail' : 'pending',
      relay: this.relay ? this.relay.state() : 'off',
      brokers: this.relay ? this.relay.brokerStatus() : [],
      activeBrokers: this.relay ? this.relay.activeBrokers() : [],
      path: this.path(),
    };
  }

  leave() {
    if (this.gone) return;
    this.gone = true;
    clearInterval(this.tick);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const u of this.p2pUnsubs) u();
    safe(() => this.p2p?.leave(), undefined);
    safe(() => this.relay?.leave(), undefined);
    this.p2p = null;
    this.peerFns.clear();
    this.connFns.clear();
    this.issueFns.clear();
    if (this.t.current === this) this.t.current = null;
  }

  // ---------------------------------------------------------------- state fan-out

  /** something changed on a path: recompute connection, issue and peers; announce only real changes */
  private onSub() {
    if (this.gone) return;
    const c = !!(this.p2p && safe(() => this.p2p!.connected(), false)) || !!this.relay?.connected();
    if (c !== this.isConnected) {
      this.isConnected = c;
      for (const fn of [...this.connFns]) fn(c);
    }
    const issue = this.computeIssue();
    if (issue !== this.issue) {
      this.issue = issue;
      for (const fn of [...this.issueFns]) fn(issue);
    }
    const others = this.others();
    const path = this.path();
    const key = others.map((o) => `${o.peer.peer}:${o.peer.updatedAt ?? 0}`).sort().join('|') + '#' + path + '#' + this.hostMissing();
    if (key !== this.peersKey) {
      this.peersKey = key;
      const list = this.peers();
      for (const fn of [...this.peerFns]) fn(list);
    }
  }

  /** null while anything works; otherwise a specific Russian text naming the failed steps */
  private computeIssue(): string | null {
    // without a relay the WebRTC path's own messages are shown as they are
    if (!this.relay) return this.p2p ? safe(() => (this.p2p as unknown as { currentIssue?(): string | null }).currentIssue?.() ?? null, null) : null;
    if (this.isConnected) return null;
    const s = this.netStatus();
    const parts: string[] = [];
    if (s.signal === 'fail') parts.push(NET_MESSAGES.signal);
    else if (s.direct === 'fail') parts.push(NET_MESSAGES.direct);
    if (s.relay === 'fail') parts.push(NET_MESSAGES.relay);
    const p2pIssue = this.p2p ? safe(() => (this.p2p as unknown as { currentIssue?(): string | null }).currentIssue?.() ?? null, null) : null;
    // the whole path set has failed (or nothing answered for a while)
    const allFailed = (s.signal === 'fail' || s.signal === 'off' || s.direct === 'fail') && (s.relay === 'fail' || s.relay === 'off');
    if (allFailed && parts.length) return NET_MESSAGES.prefix + parts.join('; ') + NET_MESSAGES.suffix;
    if (p2pIssue === P2P_MESSAGES.unsupported || p2pIssue === P2P_MESSAGES.hostWait) return p2pIssue;
    if (Date.now() - this.started > 20_000 && parts.length) return NET_MESSAGES.prefix + parts.join('; ') + NET_MESSAGES.suffix;
    return null;
  }
}

function safe<T>(fn: () => T, dflt: T): T {
  try {
    return fn();
  } catch {
    return dflt;
  }
}
