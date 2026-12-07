// «Ход» — звуки режима «Стрим (хоррор)», фаза 2. Тот же формат слоёв, что в sounds.ts (+ два поля), тот же
// принцип: только Web Audio синтез, без файлов. Фаза 1 использует обычные SOUNDS из sounds.ts.
//
// Новое в слое:
//   distort  — мягкое насыщение WaveShaper (k: 2…20), после фильтра: «плёночная» грязь, а не скрежет
//   detune   — центы (лёгкая «неправильная» расстройка)
// Уровни консервативнее основных: пик ≤ 0.35 при громкости 1 (проверяет streamer-synth-preview.mjs),
// дрон — ≤ 0.08, он звучит под всей фазой 2. Всё идёт через тот же master GainNode = громкость из настроек,
// «звук выкл.» глушит и дрон.
//
// Что где играет (фаза 2):
//   ход команды / босса       → 'move2'      (вместо 'move')
//   взятие                    → 'capture2'   (вместо 'capture')
//   шах                       → 'check2'
//   глитч-полоса на портрете  → 'glitch'     (не чаще раза в 6 с; громкость ×0.6)
//   переход (0.35 с)          → 'signalLost' (весь звук фазы 1 перед ним обрывается за 40 мс)
//   мат / победа / ничья      → 'end2'
//   фон всей фазы 2           → startDrone() — вход 2.5 с (начинается в конце перехода), выход 1.2 с

export type Wave = 'noise' | 'sine' | 'triangle';
export interface Layer {
  type: Wave;
  freq?: number;
  freqEnd?: number;
  attack: number;
  decay: number;
  gain: number;
  delay?: number;
  detune?: number;
  filter?: { type: BiquadFilterType; freq: number; Q?: number; freqEnd?: number };
  distort?: number;
}
export type HorrorSoundName = 'move2' | 'capture2' | 'check2' | 'glitch' | 'signalLost' | 'end2';

/** «деревянный» стук, но ниже, глуше и с запаздывающим эхом — как будто комната больше, чем должна быть */
const dullWood = (delay = 0, pitch = 1, level = 1): Layer[] => [
  { type: 'noise', attack: 0.001, decay: 0.04, gain: 0.2 * level, delay, filter: { type: 'bandpass', freq: 900 * pitch, Q: 2 }, distort: 6 },
  { type: 'sine', freq: 150 * pitch, freqEnd: 92 * pitch, attack: 0.002, decay: 0.16, gain: 0.2 * level, delay },
  { type: 'sine', freq: 560 * pitch, freqEnd: 410 * pitch, attack: 0.001, decay: 0.05, gain: 0.05 * level, delay, detune: -35 },
];
/** короткий «срез» помех: полосовой шум с фильтром, который прыгает вниз */
const slice = (delay: number, f: number, g: number, len = 0.03): Layer =>
  ({ type: 'noise', attack: 0.002, decay: len, gain: g, delay, filter: { type: 'bandpass', freq: f, Q: 1.4, freqEnd: f * 0.5 }, distort: 4 });

export const HORROR_SOUNDS: Record<HorrorSoundName, Layer[]> = {
  move2: [...dullWood(), ...dullWood(0.13, 0.94, 0.28), ...dullWood(0.27, 0.9, 0.1)],
  capture2: [
    // «обратный» вдох шума перед ударом, затем низкий глухой удар
    { type: 'noise', attack: 0.14, decay: 0.02, gain: 0.08, filter: { type: 'lowpass', freq: 700, Q: 0.7 } },
    { type: 'sine', freq: 110, freqEnd: 52, attack: 0.002, decay: 0.32, gain: 0.26, delay: 0.15 },
    { type: 'noise', attack: 0.002, decay: 0.08, gain: 0.16, delay: 0.15, filter: { type: 'lowpass', freq: 900, Q: 0.8 }, distort: 8 },
    ...dullWood(0.36, 0.85, 0.18),
  ],
  check2: [
    ...dullWood(),
    // не «динь», а тихий фальшивый интервал (тритон), медленно гаснет
    { type: 'sine', freq: 311, attack: 0.03, decay: 0.7, gain: 0.05, delay: 0.03 },
    { type: 'sine', freq: 440, attack: 0.03, decay: 0.7, gain: 0.04, delay: 0.03, detune: -18 },
  ],
  glitch: [
    slice(0, 2600, 0.12), slice(0.035, 700, 0.14), slice(0.07, 3800, 0.08, 0.02), slice(0.095, 1200, 0.13),
    slice(0.15, 5200, 0.06, 0.015), slice(0.17, 900, 0.12, 0.05),
    { type: 'triangle', freq: 120, freqEnd: 60, attack: 0.002, decay: 0.12, gain: 0.07, delay: 0.035, distort: 12 },
  ],
  signalLost: [
    // помехи → «остановка ленты» (тон падает) → тишина. Длина ≈ 1.1 с; дальше переход идёт без звука
    slice(0, 3000, 0.14, 0.05), slice(0.05, 800, 0.16, 0.06), slice(0.11, 1800, 0.12, 0.04),
    { type: 'noise', attack: 0.01, decay: 0.55, gain: 0.12, delay: 0.12, filter: { type: 'bandpass', freq: 2200, Q: 0.6, freqEnd: 300 } },
    { type: 'triangle', freq: 660, freqEnd: 40, attack: 0.005, decay: 0.75, gain: 0.08, delay: 0.14, filter: { type: 'lowpass', freq: 1400, Q: 0.7 } },
    { type: 'sine', freq: 330, freqEnd: 28, attack: 0.005, decay: 0.8, gain: 0.07, delay: 0.14 },
  ],
  end2: [
    // низкий аккорд из двух расстроенных синусов, очень медленное затухание (≈ 1.4 с слышно)
    { type: 'sine', freq: 73.4, attack: 0.25, decay: 1.5, gain: 0.16 },
    { type: 'sine', freq: 77.8, attack: 0.25, decay: 1.5, gain: 0.1 },
    { type: 'triangle', freq: 146.8, attack: 0.3, decay: 1.2, gain: 0.05, filter: { type: 'lowpass', freq: 500, Q: 0.7 } },
  ],
};

export const horrorSoundLength = (name: HorrorSoundName) =>
  Math.max(...HORROR_SOUNDS[name].map((l) => (l.delay ?? 0) + l.attack + l.decay)) + 0.02;

// ---------------- synth ----------------
const noiseCache = new WeakMap<BaseAudioContext, AudioBuffer>();
function noiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  let buf = noiseCache.get(ctx);
  if (!buf) {
    buf = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * 2), ctx.sampleRate);
    const d = buf.getChannelData(0);
    let seed = 0x5eed1e55;
    for (let i = 0; i < d.length; i++) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; d[i] = ((seed >>> 0) / 0xffffffff) * 2 - 1; }
    noiseCache.set(ctx, buf);
  }
  return buf;
}
const curveCache = new Map<number, Float32Array<ArrayBuffer>>();
function softClip(k: number): Float32Array<ArrayBuffer> {
  let c = curveCache.get(k);
  if (!c) {
    c = new Float32Array(1024);
    // (1+k)·x / (1+k·|x|): пик кривой = 1, тихие сигналы почти не меняются, громкие — мягко «сплющиваются»
    for (let i = 0; i < c.length; i++) { const x = (i / (c.length - 1)) * 2 - 1; c[i] = ((1 + k) * x) / (1 + k * Math.abs(x)); }
    curveCache.set(k, c);
  }
  return c;
}

export function playHorrorSound(ctx: BaseAudioContext, name: HorrorSoundName, out: AudioNode = ctx.destination, when = ctx.currentTime, level = 1) {
  for (const l of HORROR_SOUNDS[name]) {
    const t0 = when + (l.delay ?? 0), t1 = t0 + l.attack, t2 = t1 + l.decay;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, t0);
    env.gain.linearRampToValueAtTime(l.gain * level, t1);
    env.gain.exponentialRampToValueAtTime(0.0001, t2);
    let src: AudioScheduledSourceNode;
    if (l.type === 'noise') {
      const s = ctx.createBufferSource(); s.buffer = noiseBuffer(ctx);
      // разные участки шума для разных слоёв — срезы не звучат одинаково
      s.loop = true; src = s;
    } else {
      const o = ctx.createOscillator(); o.type = l.type;
      o.frequency.setValueAtTime(l.freq ?? 440, t0);
      if (l.freqEnd) o.frequency.exponentialRampToValueAtTime(l.freqEnd, t2);
      if (l.detune) o.detune.value = l.detune;
      src = o;
    }
    let node: AudioNode = src;
    if (l.filter) {
      const f = ctx.createBiquadFilter(); f.type = l.filter.type; f.Q.value = l.filter.Q ?? 1;
      f.frequency.setValueAtTime(l.filter.freq, t0);
      if (l.filter.freqEnd) f.frequency.exponentialRampToValueAtTime(l.filter.freqEnd, t2);
      node.connect(f); node = f;
    }
    if (l.distort) { const ws = ctx.createWaveShaper(); ws.curve = softClip(l.distort); ws.oversample = '2x'; node.connect(ws); node = ws; }
    node.connect(env).connect(out);
    if (l.type === 'noise') (src as AudioBufferSourceNode).start(t0, ((l.delay ?? 0) * 7.3) % 1.5); else src.start(t0);
    src.stop(t2 + 0.01);
  }
}

/**
 * Фоновый дрон фазы 2: сетевой гул 50 Гц с гармониками (слышно и на ноутбуке — за счёт 100/150/200 Гц),
 * медленные биения (50 / 50.6 Гц), «шипение ленты» и очень медленная волна громкости (0.11 Гц).
 * Возвращает stop(fadeSec). Пиковый уровень ≤ 0.08 (при громкости 1).
 */
export function startDrone(ctx: BaseAudioContext, out: AudioNode = ctx.destination, when = ctx.currentTime, fadeIn = 2.5) {
  const bus = ctx.createGain();
  bus.gain.setValueAtTime(0.0001, when);
  bus.gain.exponentialRampToValueAtTime(1, when + fadeIn);
  const lfo = ctx.createOscillator(); lfo.frequency.value = 0.11;
  const lfoGain = ctx.createGain(); lfoGain.gain.value = 0.28;              // ±28 % громкости
  const swell = ctx.createGain(); swell.gain.value = 0.72;
  lfo.connect(lfoGain).connect(swell.gain);
  swell.connect(bus).connect(out);
  const nodes: AudioScheduledSourceNode[] = [lfo];
  const tone = (f: number, type: OscillatorType, g: number, detune = 0) => {
    const o = ctx.createOscillator(); o.type = type; o.frequency.value = f; o.detune.value = detune;
    const gn = ctx.createGain(); gn.gain.value = g;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 420; lp.Q.value = 0.5;
    o.connect(lp).connect(gn).connect(swell); nodes.push(o);
  };
  tone(50, 'sine', 0.03); tone(50.6, 'sine', 0.022); tone(100, 'sine', 0.014); tone(150, 'triangle', 0.009, -12); tone(200, 'sine', 0.004, 9);
  const n = ctx.createBufferSource(); n.buffer = noiseBuffer(ctx); n.loop = true;
  const hp = ctx.createBiquadFilter(); hp.type = 'bandpass'; hp.frequency.value = 3400; hp.Q.value = 0.5;
  const ng = ctx.createGain(); ng.gain.value = 0.006;
  n.connect(hp).connect(ng).connect(swell); nodes.push(n);
  for (const s of nodes) s.start(when);
  return {
    stop(fade = 1.2, at = ctx.currentTime) {
      bus.gain.cancelScheduledValues(at);
      bus.gain.setValueAtTime(Math.max(bus.gain.value, 0.0001), at);
      bus.gain.exponentialRampToValueAtTime(0.0001, at + fade);
      for (const s of nodes) s.stop(at + fade + 0.05);
    },
  };
}
