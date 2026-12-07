/**
 * Picks the online transport for the build: the Claude artifact uses the platform `room` capability;
 * the standalone site and the desktop app use WebRTC (PeerJS) with an encrypted MQTT relay as a fallback and
 * hot standby — see room-multi.ts.
 */
import type { RoomTransport } from './online.ts';
import { getRoom } from './platform.ts';

let multi: Promise<RoomTransport | null> | null = null;

export function onlineTransport(): Promise<RoomTransport | null> {
  if (__KHOD_STANDALONE__) {
    // one transport (= one identity) per page load
    multi ??= import('./room-multi.ts').then((m) => {
      const webrtc = typeof RTCPeerConnection !== 'undefined';
      // without WebRTC the relay alone still works (WebSockets)
      return new m.MultiRoomTransport({ p2p: webrtc ? {} : null });
    });
    return multi;
  }
  return getRoom();
}

/** the standalone transport if it was created (diagnostics panel) */
export async function standaloneTransport(): Promise<import('./room-multi.ts').MultiRoomTransport | null> {
  if (!__KHOD_STANDALONE__ || !multi) return null;
  return (await multi) as import('./room-multi.ts').MultiRoomTransport | null;
}

export const ONLINE_UNSUPPORTED_BROWSER = 'Этот браузер не поддерживает прямые соединения (WebRTC). Откройте игру в Chrome, Firefox, Edge или Safari.';
