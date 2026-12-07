/**
 * «Проверить соединение»: active probes of every step of online play (standalone build only).
 * - signalling: register a throw-away PeerJS id on the signalling server;
 * - direct: does any STUN server answer (a server-reflexive ICE candidate)? Without it a direct connection
 *   across NATs is unlikely;
 * - relay: connect to each MQTT broker, subscribe to a random topic and get our own message back.
 */
import { peerJsFactory, signalConfig, STUN_SERVERS, type PeerFactory, type StepState } from './room-p2p.ts';
import { brokerHost, mqttJsConnect, relayBrokers, type MqttConnect } from './room-relay.ts';

export interface CheckReport {
  signal: StepState;
  stun: StepState;
  brokers: { url: string; host: string; state: StepState }[];
}

export interface CheckDeps {
  peerFactory?: PeerFactory;
  connect?: MqttConnect;
  brokers?: string[];
  timeoutMs?: number;
  /** null: no RTCPeerConnection */
  rtc?: (typeof RTCPeerConnection) | null;
}

export async function checkConnection(onUpdate: (r: CheckReport) => void, deps: CheckDeps = {}): Promise<CheckReport> {
  const timeout = deps.timeoutMs ?? 8000;
  const brokers = deps.brokers ?? relayBrokers();
  const r: CheckReport = { signal: 'pending', stun: 'pending', brokers: brokers.map((url) => ({ url, host: brokerHost(url), state: 'pending' })) };
  const emit = () => onUpdate({ ...r, brokers: r.brokers.map((b) => ({ ...b })) });
  emit();
  const jobs: Promise<void>[] = [];
  jobs.push(
    probeSignal(deps.peerFactory ?? peerJsFactory(signalConfig()), timeout).then((s) => {
      r.signal = s;
      emit();
    }),
  );
  const rtc = deps.rtc === undefined ? (typeof RTCPeerConnection === 'undefined' ? null : RTCPeerConnection) : deps.rtc;
  jobs.push(
    probeStun(rtc, timeout).then((s) => {
      r.stun = s;
      emit();
    }),
  );
  const connect = deps.connect ?? mqttJsConnect();
  r.brokers.forEach((b) =>
    jobs.push(
      probeBroker(connect, b.url, timeout).then((s) => {
        b.state = s;
        emit();
      }),
    ),
  );
  await Promise.all(jobs);
  return r;
}

function randomPart() {
  const a = new Uint8Array(8);
  globalThis.crypto.getRandomValues(a);
  return [...a].map((x) => x.toString(36)).join('').replace(/[^a-z0-9]/g, '').slice(0, 12);
}

export async function probeSignal(factory: PeerFactory, timeout: number): Promise<StepState> {
  return new Promise<StepState>((resolve) => {
    let peer: Awaited<ReturnType<PeerFactory>> | null = null;
    let done = false;
    const finish = (s: StepState) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      try {
        peer?.destroy();
      } catch {
        /* ignore */
      }
      resolve(s);
    };
    const t = setTimeout(() => finish('fail'), timeout);
    Promise.resolve()
      .then(() => factory('khod-check-' + randomPart()))
      .then((p) => {
        peer = p;
        if (done) return finish('fail');
        p.on('open', () => finish('ok'));
        p.on('error', (e) => {
          if (e?.type !== 'peer-unavailable') finish('fail');
        });
      })
      .catch(() => finish('fail'));
  });
}

export async function probeStun(rtc: (typeof RTCPeerConnection) | null, timeout: number): Promise<StepState> {
  if (!rtc) return 'fail';
  let pc: RTCPeerConnection;
  try {
    pc = new rtc({ iceServers: STUN_SERVERS });
  } catch {
    return 'fail';
  }
  return new Promise<StepState>((resolve) => {
    let done = false;
    const finish = (s: StepState) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      try {
        pc.close();
      } catch {
        /* ignore */
      }
      resolve(s);
    };
    const t = setTimeout(() => finish('fail'), timeout);
    pc.onicecandidate = (e) => {
      const c = e.candidate;
      if (!c) return finish('fail'); // gathering finished without a reflexive candidate
      if (c.type === 'srflx' || / typ srflx /.test(c.candidate)) finish('ok');
    };
    try {
      pc.createDataChannel('probe');
      pc.createOffer()
        .then((o) => pc.setLocalDescription(o))
        .catch(() => finish('fail'));
    } catch {
      finish('fail');
    }
  });
}

export async function probeBroker(connect: MqttConnect, url: string, timeout: number): Promise<StepState> {
  const topic = `khod/v1/probe/${randomPart()}`;
  const token = randomPart();
  return new Promise<StepState>((resolve) => {
    let client: Awaited<ReturnType<MqttConnect>> | null = null;
    let done = false;
    const finish = (s: StepState) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      try {
        client?.end(true);
      } catch {
        /* ignore */
      }
      resolve(s);
    };
    const t = setTimeout(() => finish('fail'), timeout);
    Promise.resolve()
      .then(() => connect(url, { clientId: 'khod_probe_' + randomPart(), connectTimeout: timeout, keepalive: 10, reconnectPeriod: 0 }))
      .then((c) => {
        client = c;
        if (done) return finish('fail');
        c.on('message', (tp, payload) => {
          const s = typeof payload === 'string' ? payload : payload instanceof Uint8Array ? new TextDecoder().decode(payload) : '';
          if (tp === topic && s === token) finish('ok');
        });
        c.on('connect', () => {
          c.subscribe(topic, { qos: 0 }, (err) => {
            if (err) return finish('fail');
            c.publish(topic, token, { qos: 0, retain: false });
          });
        });
        c.on('error', () => finish('fail'));
      })
      .catch(() => finish('fail'));
  });
}
