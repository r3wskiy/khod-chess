// Renders streamer-sounds.ts (phase-2 sounds + 6 s of the drone) to WAV in headless Chromium and checks levels.
// Run: node --no-warnings design/streamer-synth-preview.mjs → design/sounds/horror-*.wav + a table; exit 1 on failure.
// Checks: one-shots peak < 0.4 (quieter than the main set's 0.6), drone peak < 0.1 and steady (no clicks:
// max sample-to-sample jump < 0.02), no NaN, board sounds < 0.8 s audible, others < 1.8 s, tails silent.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';

const dir = new URL('.', import.meta.url).pathname;
const js = stripTypeScriptTypes(readFileSync(dir + 'streamer-sounds.ts', 'utf8')).replace(/^export /gm, '') +
  '\nwindow.KHOD = { HORROR_SOUNDS, playHorrorSound, horrorSoundLength, startDrone };';
const SR = 44100;
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' }).catch(() => chromium.launch());
const page = await browser.newPage();
await page.setContent('<!doctype html><title>synth</title>');
await page.addScriptTag({ content: js });
const results = await page.evaluate(async (SR) => {
  const { HORROR_SOUNDS, playHorrorSound, horrorSoundLength, startDrone } = window.KHOD;
  const stats = (name, d) => {
    let peak = 0, sum = 0, nan = false, last = 0, jump = 0;
    for (let i = 0; i < d.length; i++) {
      const a = Math.abs(d[i]); if (Number.isNaN(d[i])) nan = true; if (a > peak) peak = a; sum += d[i] * d[i]; if (a > 0.001) last = i;
      if (i) jump = Math.max(jump, Math.abs(d[i] - d[i - 1]));
    }
    let tail = 0; for (let i = d.length - Math.round(0.01 * SR); i < d.length; i++) tail = Math.max(tail, Math.abs(d[i]));
    return { name, peak, rms: Math.sqrt(sum / d.length), audible: last / SR, tail, nan, jump, samples: Array.from(d) };
  };
  const out = [];
  for (const name of Object.keys(HORROR_SOUNDS)) {
    const ctx = new OfflineAudioContext(1, Math.ceil((horrorSoundLength(name) + 0.05) * SR), SR);
    playHorrorSound(ctx, name, ctx.destination, 0);
    out.push(stats(name, (await ctx.startRendering()).getChannelData(0)));
  }
  // drone: 2.5 s fade-in, hold, stop(1.2) at 4.6 s → silent by 6 s
  const ctx = new OfflineAudioContext(1, 6 * SR, SR);
  const d = startDrone(ctx, ctx.destination, 0, 2.5); d.stop(1.2, 4.6);
  out.push({ ...stats('drone', (await ctx.startRendering()).getChannelData(0)), drone: true });
  return out;
}, SR);
await browser.close();

const wav = (samples) => {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + samples.length * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((s, i) => b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), 44 + i * 2));
  return b;
};
mkdirSync(dir + 'sounds', { recursive: true });
const BOARD = ['move2', 'capture2', 'check2'];
let fail = 0;
console.log('sound            peak    dBFS   rms    audible  check');
for (const r of results) {
  writeFileSync(`${dir}sounds/horror-${r.name}.wav`, wav(r.samples));
  const problems = [];
  if (r.nan) problems.push('NaN');
  if (r.drone) {
    if (r.peak >= 0.1) problems.push('drone too loud');
    if (r.peak < 0.02) problems.push('drone too quiet');
    if (r.jump > 0.02) problems.push('click (jump ' + r.jump.toFixed(3) + ')');
  } else {
    if (r.peak >= 0.4) problems.push('too loud');
    if (r.peak < 0.04) problems.push('too quiet');
    const maxLen = BOARD.includes(r.name) ? 0.8 : 1.8;
    if (r.audible >= maxLen) problems.push(`longer than ${maxLen}s`);
  }
  if (r.tail > 0.003) problems.push('tail not silent');
  if (problems.length) fail++;
  console.log(r.name.padEnd(16), r.peak.toFixed(3).padStart(6), (20 * Math.log10(r.peak)).toFixed(1).padStart(6), r.rms.toFixed(3).padStart(6),
    (r.audible.toFixed(3) + 's').padStart(8), ' ', problems.length ? 'FAIL ' + problems.join(', ') : 'ok');
}
console.log(fail ? `\n${fail} sound(s) failed` : '\nall horror sounds ok');
process.exit(fail ? 1 : 0);
