/**
 * In-memory MQTT brokers for room-relay.ts tests: topic filters (+ / #), retained messages, wills, per-page
 * reachability, broker outages, message log (for replay tests) and raw injection (forgeries).
 * Deliveries are asynchronous (setTimeout, works with fake timers).
 */
import type { MqttClientLike, MqttConnect, MqttConnectOptions } from '../../src/core/room-relay.ts';

type Fn = (...a: any[]) => void;

export function topicMatches(filter: string, topic: string): boolean {
  const f = filter.split('/');
  const t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

export class MockBroker {
  readonly url: string;
  readonly net: MockMqttNet;
  up = true;
  retained = new Map<string, string>();
  clients = new Set<MockMqttClient>();
  /** every PUBLISH received: [topic, payload, retain] */
  log: { topic: string; payload: string; retain: boolean }[] = [];
  constructor(net: MockMqttNet, url: string) {
    this.net = net;
    this.url = url;
  }
  /** broker outage: every connection drops (wills are published), reconnects fail until `start()` */
  stop() {
    this.up = false;
    for (const c of [...this.clients]) c.lose();
  }
  start() {
    this.up = true;
  }
  publish(topic: string, payload: string, retain: boolean, from: MockMqttClient | null) {
    if (!this.up) return;
    this.log.push({ topic, payload, retain });
    if (retain) {
      if (payload === '') this.retained.delete(topic);
      else this.retained.set(topic, payload);
    }
    for (const c of this.clients) if (c.matches(topic)) c.deliver(topic, payload, false);
    void from;
  }
  /** raw message from an outsider */
  inject(topic: string, payload: string, retain = false) {
    this.publish(topic, payload, retain, null);
  }
}

export class MockMqttClient implements MqttClientLike {
  private fns = new Map<string, Fn[]>();
  private subs: string[] = [];
  readonly broker: MockBroker;
  readonly opts: MqttConnectOptions;
  readonly tag: string;
  connected = false;
  ended = false;
  private retry: ReturnType<typeof setTimeout> | null = null;
  constructor(broker: MockBroker, opts: MqttConnectOptions, tag: string) {
    this.broker = broker;
    this.opts = opts;
    this.tag = tag;
    setTimeout(() => this.tryConnect(), broker.net.latency);
  }
  on(ev: string, fn: Fn) {
    const l = this.fns.get(ev) ?? [];
    l.push(fn);
    this.fns.set(ev, l);
    return this;
  }
  private emit(ev: string, ...a: unknown[]) {
    for (const fn of [...(this.fns.get(ev) ?? [])]) fn(...a);
  }
  private reachable() {
    return this.broker.up && !this.broker.net.blocked.has(`${this.tag}|${this.broker.url}`) && !this.broker.net.blocked.has(`*|${this.broker.url}`);
  }
  private tryConnect() {
    if (this.ended || this.connected) return;
    if (!this.reachable()) {
      this.emit('error', new Error('connack timeout'));
      this.emit('close');
      if (this.opts.reconnectPeriod > 0) this.retry = setTimeout(() => this.tryConnect(), this.opts.reconnectPeriod);
      return;
    }
    this.connected = true;
    this.subs = [];
    this.broker.clients.add(this);
    this.emit('connect');
  }
  /** connection lost without DISCONNECT: the broker publishes the will */
  lose() {
    if (!this.connected) return;
    this.connected = false;
    this.broker.clients.delete(this);
    const w = this.opts.will;
    if (w) this.broker.publish(w.topic, w.payload, w.retain, null);
    this.emit('offline');
    this.emit('close');
    if (!this.ended && this.opts.reconnectPeriod > 0) this.retry = setTimeout(() => this.tryConnect(), this.opts.reconnectPeriod);
  }
  /** page vanished: the socket dies, no reconnect */
  crash() {
    this.ended = true;
    if (this.retry) clearTimeout(this.retry);
    const was = this.connected;
    this.connected = false;
    this.broker.clients.delete(this);
    if (was && this.opts.will) this.broker.publish(this.opts.will.topic, this.opts.will.payload, this.opts.will.retain, null);
  }
  matches(topic: string) {
    return this.subs.some((f) => topicMatches(f, topic));
  }
  deliver(topic: string, payload: string, retain: boolean) {
    setTimeout(() => {
      if (this.connected && this.matches(topic)) this.emit('message', topic, new TextEncoder().encode(payload), { retain });
    }, this.broker.net.latency);
  }
  subscribe(topic: string, _o: { qos: 0 }, cb?: (err?: unknown) => void) {
    setTimeout(() => {
      if (!this.connected) return cb?.(new Error('not connected'));
      this.subs.push(topic);
      cb?.();
      for (const [t, p] of this.broker.retained) if (topicMatches(topic, t)) this.deliver(t, p, true);
    }, this.broker.net.latency);
    return this;
  }
  publish(topic: string, payload: string, o: { qos: 0; retain: boolean }) {
    if (!this.connected) return this;
    this.broker.net.published++;
    setTimeout(() => this.broker.publish(topic, payload, o.retain, this), this.broker.net.latency);
    return this;
  }
  end(force?: boolean) {
    void force;
    this.ended = true;
    if (this.retry) clearTimeout(this.retry);
    // clean DISCONNECT: no will
    setTimeout(() => {
      this.connected = false;
      this.broker.clients.delete(this);
      this.emit('close');
    }, this.broker.net.latency);
    return this;
  }
}

export class MockMqttNet {
  latency = 5;
  brokers = new Map<string, MockBroker>();
  /** `${tag}|${url}` or `*|${url}` */
  blocked = new Set<string>();
  clients: MockMqttClient[] = [];
  published = 0;
  constructor(urls: string[] = ['wss://b1.test/mqtt', 'wss://b2.test/mqtt']) {
    for (const u of urls) this.brokers.set(u, new MockBroker(this, u));
  }
  get urls() {
    return [...this.brokers.keys()];
  }
  broker(i: number) {
    return [...this.brokers.values()][i];
  }
  /** connect function for one page (`tag` is used for per-page blocking) */
  connector(tag = 'page'): MqttConnect {
    return (url, opts) => {
      const b = this.brokers.get(url);
      if (!b) throw new Error('unknown broker ' + url);
      const c = new MockMqttClient(b, opts, tag);
      this.clients.push(c);
      return c;
    };
  }
  block(tag: string, url: string) {
    this.blocked.add(`${tag}|${url}`);
  }
  /** a page's sockets die without goodbye (wills fire) */
  crash(tag: string) {
    for (const c of this.clients) if (c.tag === tag) c.crash();
  }
}
