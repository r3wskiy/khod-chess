// Local MQTT brokers over WebSockets for e2e tests (npm `aedes` + `ws`): the public brokers are not reachable
// from the sandbox. `startBrokers([9883, 9884])` → { brokers: [{port, aedes, wss, log, stop()}], close() }.
// Each broker logs every PUBLISH (topic, payload as text) so tests can check that game data is encrypted.
//   node tests/e2e/mqtt-broker.mjs 9883 9884     (standalone, for manual testing)
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

export async function startBroker(port) {
  const { Aedes } = await import(join(ROOT, 'node_modules/aedes/aedes.js'));
  const { WebSocketServer, createWebSocketStream } = await import(join(ROOT, 'node_modules/ws/wrapper.mjs'));
  const aedes = await Aedes.createBroker();
  const log = [];
  aedes.on('publish', (packet, client) => {
    if (client) log.push({ topic: packet.topic, payload: packet.payload.toString(), retain: packet.retain });
  });
  const sockets = new Set();
  const wss = new WebSocketServer({ host: '127.0.0.1', port });
  wss.on('connection', (ws, req) => {
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    aedes.handle(createWebSocketStream(ws), req);
  });
  await new Promise((r) => wss.once('listening', r));
  return {
    port,
    aedes,
    wss,
    log,
    /** kill every connection (wills fire); the listener stays */
    dropAll() {
      for (const s of sockets) s.terminate();
    },
    async stop() {
      for (const s of sockets) s.terminate();
      await new Promise((r) => wss.close(() => r()));
      await new Promise((r) => aedes.close(() => r()));
    },
  };
}

export async function startBrokers(ports) {
  const brokers = [];
  for (const p of ports) brokers.push(await startBroker(p));
  return { brokers, close: () => Promise.all(brokers.map((b) => b.stop())) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const ports = process.argv.slice(2).map(Number).filter(Boolean);
  await startBrokers(ports.length ? ports : [9883]);
  console.log('MQTT over WebSocket on', ports.length ? ports : [9883]);
}
