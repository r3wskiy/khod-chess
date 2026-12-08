// «Ход» — sound design as data, rendered by a tiny Web Audio synth (no audio files).
// Character: soft wooden clicks for moves, a warmer thud for captures, gentle sine chimes for results.
// Nothing 8-bit: no square/saw waves, every layer has a smooth attack (≥1 ms) and an exponential tail.
//
// Layer semantics (all times in seconds):
//   start = delay; gain ramps linearly 0 → `gain` over `attack`, then exponentially to 0.0001 over `decay`
//   (so `decay` is the time to −80 dB; the audible tail is roughly the first half of it).
//   Oscillators glide exponentially freq → freqEnd over attack+decay (if freqEnd is set).
//   'noise' = white noise (seeded, same every time) — always give it a filter.
//   Optional biquad filter per layer: {type, freq, Q}.
// Levels: peaks stay ≤ ~0.5 at volume 1 (checked by synth-preview.mjs), so the user's volume slider
// (default 0.7) never clips. Play through one master GainNode = settings volume.

export type Wave = 'noise' | 'sine' | 'triangle';
export interface Layer {
  type: Wave;
  freq?: number;          // Hz, oscillators only
  freqEnd?: number;       // Hz, exponential glide target
  attack: number;
  decay: number;
  gain: number;
  delay?: number;
  filter?: { type: BiquadFilterType; freq: number; Q?: number };
}
export type SoundName =
  | 'move' | 'capture' | 'castle' | 'check' | 'promote' | 'illegal'
  | 'start' | 'win' | 'lose' | 'draw'
  | 'hint' | 'correct' | 'wrong' | 'opponentJoined';

// ---- building blocks ----
/** wooden "tock": resonant band-passed noise transient + short pitched body + low knock */
const wood = (delay = 0, pitch = 1, level = 1): Layer[] => [
  { type: 'noise', attack: 0.001, decay: 0.035, gain: 0.30 * level, delay, filter: { type: 'bandpass', freq: 1500 * pitch, Q: 2.5 } },
  { type: 'sine', freq: 820 * pitch, freqEnd: 640 * pitch, attack: 0.001, decay: 0.05, gain: 0.10 * level, delay },
  { type: 'sine', freq: 210 * pitch, freqEnd: 150 * pitch, attack: 0.002, decay: 0.08, gain: 0.22 * level, delay },
];
/** soft chime: sine + quiet octave partial */
const chime = (freq: number, delay = 0, decay = 0.5, gain = 0.12): Layer[] => [
  { type: 'sine', freq, attack: 0.004, decay, gain, delay },
  { type: 'sine', freq: freq * 2, attack: 0.003, decay: decay * 0.5, gain: gain * 0.22, delay },
];
/** muted, warm tone for "no" sounds (triangle through a low-pass) */
const muted = (freq: number, freqEnd: number, delay = 0, gain = 0.16): Layer[] => [
  { type: 'triangle', freq, freqEnd, attack: 0.006, decay: 0.16, gain, delay, filter: { type: 'lowpass', freq: 900, Q: 0.7 } },
];

export const SOUNDS: Record<SoundName, Layer[]> = {
  // board
  move: wood(),
  capture: [
    // heavier, lower, duller thud + the light click of the taken piece
    { type: 'noise', attack: 0.002, decay: 0.07, gain: 0.30, filter: { type: 'lowpass', freq: 1100, Q: 0.8 } },
    { type: 'sine', freq: 150, freqEnd: 85, attack: 0.002, decay: 0.15, gain: 0.28 },
    { type: 'sine', freq: 520, freqEnd: 400, attack: 0.001, decay: 0.05, gain: 0.08 },
    { type: 'noise', attack: 0.001, decay: 0.03, gain: 0.14, delay: 0.035, filter: { type: 'bandpass', freq: 2300, Q: 2 } },
  ],
  castle: [...wood(0, 1, 0.9), ...wood(0.085, 0.88, 0.75)],          // king, then rook, a touch lower
  check: [...wood(), ...chime(740, 0.02, 0.32, 0.075)],              // the move + a small alert ding
  promote: [...wood(), ...chime(659, 0.05, 0.35, 0.08), ...chime(988, 0.12, 0.4, 0.08)],
  illegal: [...muted(220, 170), ...muted(185, 150, 0.09, 0.12)],     // soft «бум-бум», not a buzzer

  // game flow (results are longer, still quiet)
  start: [...chime(392, 0, 0.45, 0.10), ...chime(587, 0.12, 0.6, 0.10)],
  win: [
    ...chime(523.3, 0, 0.6, 0.09), ...chime(659.3, 0.11, 0.6, 0.09),
    ...chime(784.0, 0.22, 0.7, 0.09), ...chime(1046.5, 0.33, 0.9, 0.09),
  ],
  lose: [
    { type: 'triangle', freq: 440, attack: 0.01, decay: 0.55, gain: 0.12, filter: { type: 'lowpass', freq: 1400, Q: 0.7 } },
    { type: 'triangle', freq: 349.2, attack: 0.01, decay: 0.55, gain: 0.12, delay: 0.17, filter: { type: 'lowpass', freq: 1200, Q: 0.7 } },
    { type: 'triangle', freq: 293.7, freqEnd: 287, attack: 0.012, decay: 0.9, gain: 0.13, delay: 0.34, filter: { type: 'lowpass', freq: 1000, Q: 0.7 } },
  ],
  draw: [...chime(392, 0, 0.55, 0.075), ...chime(587.3, 0, 0.55, 0.06), ...chime(392, 0.2, 0.7, 0.075), ...chime(587.3, 0.2, 0.7, 0.06)],

  // coaching
  hint: [{ type: 'sine', freq: 880, freqEnd: 988, attack: 0.006, decay: 0.32, gain: 0.10 }, { type: 'sine', freq: 1976, attack: 0.004, decay: 0.12, gain: 0.02 }],
  correct: [...chime(659.3, 0, 0.3, 0.10), ...chime(987.8, 0.09, 0.45, 0.10)],
  wrong: [...muted(330, 320, 0, 0.14), ...muted(262, 250, 0.11, 0.14)],

  // online
  opponentJoined: [...chime(784, 0, 0.35, 0.08), ...chime(987.8, 0.1, 0.35, 0.08), ...chime(1174.7, 0.2, 0.55, 0.08)],
};

/** Length of a sound in seconds (last layer end + 20 ms) — for OfflineAudioContext sizing. */
export const soundLength = (name: SoundName) =>
  Math.max(...SOUNDS[name].map(l => (l.delay ?? 0) + l.attack + l.decay)) + 0.02;

// ---------------- reference synth (≈40 lines; works with AudioContext and OfflineAudioContext) ----------------
const noiseCache = new WeakMap<BaseAudioContext, AudioBuffer>();
function noiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  let buf = noiseCache.get(ctx);
  if (!buf) {
    buf = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * 0.5), ctx.sampleRate);
    const d = buf.getChannelData(0);
    let seed = 0x2f6b1a3d;                                // deterministic xorshift → same click every time
    for (let i = 0; i < d.length; i++) {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      d[i] = ((seed >>> 0) / 0xffffffff) * 2 - 1;
    }
    noiseCache.set(ctx, buf);
  }
  return buf;
}

/** Schedule one sound on `out` (e.g. a master GainNode set to the user's volume). */
export function playSound(ctx: BaseAudioContext, name: SoundName, out: AudioNode = ctx.destination, when = ctx.currentTime) {
  playLayers(ctx, SOUNDS[name], out, when);
}

/** Schedule any layer list (used by social-sounds.ts, round 7). */
export function playLayers(ctx: BaseAudioContext, layers: Layer[], out: AudioNode = ctx.destination, when = ctx.currentTime) {
  for (const l of layers) {
    const t0 = when + (l.delay ?? 0);
    const t1 = t0 + l.attack;
    const t2 = t1 + l.decay;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, t0);
    env.gain.linearRampToValueAtTime(l.gain, t1);
    env.gain.exponentialRampToValueAtTime(0.0001, t2);
    let src: AudioScheduledSourceNode;
    if (l.type === 'noise') {
      const s = ctx.createBufferSource();
      s.buffer = noiseBuffer(ctx);
      src = s;
    } else {
      const o = ctx.createOscillator();
      o.type = l.type;
      o.frequency.setValueAtTime(l.freq ?? 440, t0);
      if (l.freqEnd) o.frequency.exponentialRampToValueAtTime(l.freqEnd, t2);
      src = o;
    }
    let node: AudioNode = src;
    if (l.filter) {
      const f = ctx.createBiquadFilter();
      f.type = l.filter.type;
      f.frequency.value = l.filter.freq;
      f.Q.value = l.filter.Q ?? 1;
      node.connect(f);
      node = f;
    }
    node.connect(env).connect(out);
    src.start(t0);
    src.stop(t2 + 0.01);
  }
}

/** Defaults for settings («Звук»): stored with the other settings in khod:settings.v1 */
export const SOUND_DEFAULTS = { sound: true, volume: 0.7 };
