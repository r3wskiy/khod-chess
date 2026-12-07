/**
 * Picks the online transport for the build: the Claude artifact uses the platform `room` capability;
 * the standalone site and the desktop app use WebRTC (PeerJS) — see room-p2p.ts.
 */
import type { RoomTransport } from './online.ts';
import { getRoom } from './platform.ts';

let p2p: Promise<RoomTransport | null> | null = null;

export function onlineTransport(): Promise<RoomTransport | null> {
  if (__KHOD_STANDALONE__) {
    // one transport (= one identity) per page load
    p2p ??= typeof RTCPeerConnection === 'undefined' ? Promise.resolve(null) : import('./room-p2p.ts').then((m) => new m.P2PRoomTransport());
    return p2p;
  }
  return getRoom();
}

export const ONLINE_UNSUPPORTED_BROWSER = 'Этот браузер не поддерживает прямые соединения (WebRTC). Откройте игру в Chrome, Firefox, Edge или Safari.';
