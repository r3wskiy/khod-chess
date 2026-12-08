// «Ход» — round 7 sounds for friends & invitations. Same synth and layer format as sounds.ts
// (play with `playSocial(ctx, name, master)`; same master volume, same «Звуки» switch).
// Character: an invitation is a «knock on the board» — two soft wooden knocks, then a warm open chime
// (a sixth, not the ascending triad of `opponentJoined`, so the two are never confused).
// Checked with `node --no-warnings design/synth-preview.mjs` (renders sounds.ts + this file → design/sounds/*.wav).
import { playLayers, type Layer } from './sounds.ts';

export type SocialSoundName = 'inviteReceived' | 'inviteAccepted' | 'inviteDeclined' | 'friendRequest' | 'friendAdded';

const knock = (delay = 0, level = 1): Layer[] => [
  { type: 'noise', attack: 0.002, decay: 0.05, gain: 0.20 * level, delay, filter: { type: 'bandpass', freq: 900, Q: 1.6 } },
  { type: 'sine', freq: 300, freqEnd: 210, attack: 0.002, decay: 0.10, gain: 0.22 * level, delay },
];
const bell = (freq: number, delay = 0, decay = 0.6, gain = 0.09): Layer[] => [
  { type: 'sine', freq, attack: 0.005, decay, gain, delay },
  { type: 'sine', freq: freq * 2.01, attack: 0.004, decay: decay * 0.45, gain: gain * 0.25, delay },   // slight detune = warmth
  { type: 'triangle', freq: freq / 2, attack: 0.01, decay: decay * 0.6, gain: gain * 0.35, delay, filter: { type: 'lowpass', freq: 700, Q: 0.7 } },
];

export const SOCIAL_SOUNDS: Record<SocialSoundName, Layer[]> = {
  // «тук-тук» + open sixth G5 → E6 (≈0.95 s). Played once per toast; repeats of the same invite are silent.
  inviteReceived: [...knock(0), ...knock(0.13, 0.8), ...bell(784, 0.27, 0.55, 0.085), ...bell(1318.5, 0.39, 0.6, 0.07)],
  // a piece put down + rising fifth D5 → A5: «садимся играть»
  inviteAccepted: [
    { type: 'noise', attack: 0.001, decay: 0.035, gain: 0.22, filter: { type: 'bandpass', freq: 1500, Q: 2.5 } },
    { type: 'sine', freq: 210, freqEnd: 150, attack: 0.002, decay: 0.08, gain: 0.18 },
    ...bell(587.3, 0.06, 0.4, 0.09), ...bell(880, 0.16, 0.55, 0.09),
  ],
  // sender side, declined or expired: one quiet low tone, no «failure» drama
  inviteDeclined: [{ type: 'triangle', freq: 392, freqEnd: 370, attack: 0.01, decay: 0.38, gain: 0.11, filter: { type: 'lowpass', freq: 1000, Q: 0.7 } }],
  // friend request arrived: a single soft bell
  friendRequest: [...bell(659.3, 0, 0.5, 0.09)],
  // friendship confirmed: dyad F5 + C6 struck together, then the C6 again quieter
  friendAdded: [...bell(698.5, 0, 0.5, 0.075), ...bell(1046.5, 0, 0.5, 0.06), ...bell(1046.5, 0.14, 0.5, 0.045)],
};

export const socialSoundLength = (name: SocialSoundName) =>
  Math.max(...SOCIAL_SOUNDS[name].map((l) => (l.delay ?? 0) + l.attack + l.decay)) + 0.02;

export function playSocial(ctx: BaseAudioContext, name: SocialSoundName, out: AudioNode = ctx.destination, when = ctx.currentTime) {
  playLayers(ctx, SOCIAL_SOUNDS[name], out, when);
}
