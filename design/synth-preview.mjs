// Renders every sound from sounds.ts to WAV with OfflineAudioContext in headless Chromium and checks levels.
// Run: node design/synth-preview.mjs   → design/sounds/*.wav (sounds.ts + social-sounds.ts) + a table; exit 1 if a check fails.
// Checks: peak < 0.6 (no clipping at full volume), no NaN, move-type sounds < 0.6 s, results < 1.6 s,
// tail decays to silence (last 10 ms below −50 dB).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';

const dir = new URL('.', import.meta.url).pathname;
const strip = (f) => stripTypeScriptTypes(readFileSync(dir + f, 'utf8')).replace(/^import .*$/gm, '').replace(/^export /gm, '');
// round 7: social-sounds.ts is rendered with the same synth (names merged into one table)
const js = strip('sounds.ts') + '\n' + strip('social-sounds.ts') +
  '\nconst ALL = { ...SOUNDS, ...SOCIAL_SOUNDS };' +
  '\nwindow.KHOD = { SOUNDS: ALL, playSound: (c, n, o, w) => playLayers(c, ALL[n], o, w), soundLength: (n) => Math.max(...ALL[n].map((l) => (l.delay ?? 0) + l.attack + l.decay)) + 0.02 };';

const SR = 44100;
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' }).catch(() => chromium.launch());
const page = await browser.newPage();
await page.setContent('<!doctype html><title>synth</title>');
await page.addScriptTag({ content: js });
const results = await page.evaluate(async (SR) => {
  const { SOUNDS, playSound, soundLength } = window.KHOD;
  const out = [];
  for (const name of Object.keys(SOUNDS)) {
    const len = soundLength(name) + 0.05;
    const ctx = new OfflineAudioContext(1, Math.ceil(len * SR), SR);
    playSound(ctx, name, ctx.destination, 0);
    const buf = await ctx.startRendering();
    const d = buf.getChannelData(0);
    let peak = 0, sum = 0, nan = false, last = 0;
    for (let i = 0; i < d.length; i++) {
      const a = Math.abs(d[i]);
      if (Number.isNaN(d[i])) nan = true;
      if (a > peak) peak = a;
      sum += d[i] * d[i];
      if (a > 0.001) last = i;                 // −60 dBFS
    }
    let tail = 0;
    for (let i = d.length - Math.round(0.01 * SR); i < d.length; i++) tail = Math.max(tail, Math.abs(d[i]));
    out.push({ name, peak, rms: Math.sqrt(sum / d.length), audible: last / SR, tail, nan, samples: Array.from(d) });
  }
  return out;
}, SR);
await browser.close();

const wav = (samples) => {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + samples.length * 2, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((s, i) => b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), 44 + i * 2));
  return b;
};
mkdirSync(dir + 'sounds', { recursive: true });
const SHORT = ['move', 'capture', 'castle', 'check', 'promote', 'illegal'];
let fail = 0;
console.log('sound            peak    dBFS   rms    audible  check');
for (const r of results) {
  writeFileSync(`${dir}sounds/${r.name}.wav`, wav(r.samples));
  const maxLen = SHORT.includes(r.name) ? 0.6 : 1.6;
  const problems = [];
  if (r.nan) problems.push('NaN');
  if (r.peak >= 0.6) problems.push('too loud');
  if (r.peak < 0.05) problems.push('too quiet');
  if (r.audible >= maxLen) problems.push(`longer than ${maxLen}s`);
  if (r.tail > 0.003) problems.push('tail not silent');
  if (problems.length) fail++;
  console.log(
    r.name.padEnd(16), r.peak.toFixed(3).padStart(6), (20 * Math.log10(r.peak)).toFixed(1).padStart(6),
    r.rms.toFixed(3).padStart(6), (r.audible.toFixed(3) + 's').padStart(8), ' ', problems.length ? 'FAIL ' + problems.join(', ') : 'ok',
  );
}
console.log(fail ? `\n${fail} sound(s) failed` : '\nall sounds ok');
process.exit(fail ? 1 : 0);
