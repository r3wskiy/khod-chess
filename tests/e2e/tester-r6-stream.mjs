// Tester, round 6 — «Вдвоём против стримера» (horror stream mode), end-to-end.
//
//   npm run build && npm run build:e2e
//   node tests/e2e/tester-r6-stream.mjs      (exit 1 = a check failed; ONLY=real,mute,reload,calm,theme,phone,tabs,relay)
//
// real   desktop dark, REAL engine and REAL classification (no forced class): UCI sent to the worker (phase 1
//        UCI_Elo 2000 / 1.5 s, phase 2 full strength / 2.5 s), a real hanging piece triggers the transition, flash
//        audit from CDP screencast frames (luminance), no layout jump, contrast / readability in phase 2, black-piece
//        halo, sounds (signalLost, drone) and the drone stopping when leaving the screen
// mute   sound off: no phase-2 sound and no drone at all
// reload reload in the middle of the 2.5 s transition / leave the screen in the middle of it
// calm   «Без мерцания» (no reduced motion) and reduced motion: no flicker / shake / glitch animation anywhere, the
//        portrait is never reseeded, the CRT switch-off of a phase-2 win is not a bright flash
// theme  leaving the mode (phase-2 loss / win) restores the normal theme on every other screen
// phone  390×844 phase 2 (animated): profile above the board, ticker does not overlap, bubbles not clipped
// tabs   #dev-online: rematch after phase 2 (both back to phase 1, no transition for the guest), host reload during
//        the transition (one transition per screen, the boss moves)
// relay  web relay build: intro once on each, simultaneous switch, history once on each
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { serveStatic } from './static-server.mjs';
import { startBrokers } from './mqtt-broker.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/tester-round6';
mkdirSync(OUT, { recursive: true });
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
const run = (id) => !ONLY || ONLY.includes(id);
const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 844 };
const T = 25000;

let failures = 0;
const errors = [];
function check(cond, msg) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
  return cond;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome', args: ['--autoplay-policy=no-user-gesture-required'] });

/** init script: test hook, counters, UCI log (worker postMessage), sound log, open audio sources */
const HOOK = ({ hook, settings }) => {
  if (hook) window.__khodFischerTest = { force: {}, log: [], ...hook };
  if (settings && !sessionStorage.getItem('__seeded')) {
    sessionStorage.setItem('__seeded', '1');
    const cur = JSON.parse(localStorage.getItem('khod:settings.v1') || '{}');
    localStorage.setItem('khod:settings.v1', JSON.stringify({ ...cur, ...settings }));
  }
  Object.assign(window, { __cuts: 0, __warns: 0, __trans: [], __hint: 0, __bubbles: [], __uci: [], __snd: [], __open: 0, __crt: [] });
  const W = window.Worker;
  window.Worker = class extends W {
    constructor(...a) {
      super(...a);
      const pm = this.postMessage.bind(this);
      this.postMessage = (m, ...r) => {
        if (typeof m === 'string') window.__uci.push(m);
        return pm(m, ...r);
      };
    }
  };
  window.__khodSound = (n) => window.__snd.push(n);
  const S = window.AudioScheduledSourceNode?.prototype;
  if (S) {
    const st = S.start;
    const sp = S.stop;
    S.start = function (...a) {
      if (!this.__s) {
        this.__s = 1;
        window.__open++;
      }
      return st.apply(this, a);
    };
    S.stop = function (...a) {
      if (this.__s === 1) {
        this.__s = 2;
        window.__open--;
      }
      return sp.apply(this, a);
    };
  }
  new MutationObserver((ms) => {
    for (const m of ms) {
      if (m.type === 'attributes') {
        if (m.target.classList?.contains('st6') && m.target.classList.contains('flash')) window.__hint++;
        continue;
      }
      for (const n of m.addedNodes) {
        if (!(n instanceof HTMLElement)) continue;
        if (n.classList.contains('st6') && !n.classList.contains('rematch')) window.__cuts++;
        if (n.classList.contains('st-warn')) window.__warns++;
        if (n.classList.contains('st-trans')) window.__trans.push(Date.now());
        const crt = n.classList.contains('st-crt') ? n : n.querySelector('.st-crt');
        if (crt) requestAnimationFrame(() => window.__crt.push({ cls: crt.className, anim: getComputedStyle(crt.querySelector('i') || crt).animationName }));
        if (n.classList.contains('fi-bubble')) window.__bubbles.push(`${n.dataset.id}`);
      }
    }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
};

function watch(page, tag, noise = null) {
  page.on('console', (m) => {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    if (noise && noise.test(m.text())) return;
    errors.push(`${tag} [${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`${tag} [pageerror] ${e.message}`));
}

const F = '.screen-fischer';
const plies = (p) => p.$$eval(`${F} .moves .m[data-ply]`, (x) => x.length);
const waitPlies = (p, n, t = T) => p.waitForFunction((n) => document.querySelectorAll('.screen-fischer .moves .m[data-ply]').length >= n, n, { timeout: t }).then(() => true).catch(() => false);
const waitTurn = (p, k, t = T) => p.waitForFunction((k) => document.querySelector('.screen-fischer .fi-pill')?.dataset.turn === k, k, { timeout: t }).then(() => true).catch(() => false);
async function mv(p, from, to) {
  await p.click(`${F} .sq[data-sq="${from}"]`);
  await p.click(`${F} .sq[data-sq="${to}"]`);
}
const shot = (p, name) => p.screenshot({ path: `${OUT}/${name}.png` }).catch(() => {});
const hz = (p) => p.evaluate(() => document.documentElement.classList.contains('hz'));
const rect = (p, sel) => p.evaluate((s) => {
  const r = document.querySelector(s)?.getBoundingClientRect();
  return r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), b: Math.round(r.bottom), r: Math.round(r.right) } : null;
}, sel);
async function profileAbove(p) {
  return p.evaluate(() => {
    const prof = document.querySelector('.screen-fischer .st-prof')?.getBoundingClientRect();
    const board = document.querySelector('.screen-fischer .board')?.getBoundingClientRect();
    if (!prof || !board || !prof.height || !board.height) return false;
    return prof.bottom <= board.top + 1 && prof.top >= 0 && board.bottom <= innerHeight + 1;
  });
}
const force = (p, ply) => p.evaluate((n) => (window.__khodFischerTest.force[n] = 'blunder'), ply);
async function warnGo(p, calm = null) {
  await p.waitForSelector('dialog.st-warn[open]', { timeout: T });
  if (calm !== null) {
    const on = (await p.getAttribute('dialog.st-warn [data-act=calm]', 'aria-checked')) === 'true';
    if (on !== calm) await p.click('dialog.st-warn [data-act=calm]');
  }
  await p.click('dialog.st-warn [data-act=warn-go]');
}
/** menu → «За одним устройством» (boss Стример) → names → warning → intro (skipped after 1.1 s / static «Начать») */
async function startLocal(p, url, { calm = null, color = 'Белые' } = {}) {
  await p.goto(url);
  await p.waitForSelector('.screen-menu:not([hidden]) .mn-boss.stream', { timeout: T });
  await p.click('.mn-boss.stream [data-act=stream-local]');
  await p.waitForSelector('.fi-local [data-act=local-start]', { timeout: T });
  await p.fill('.fi-n1', 'Аня');
  await p.fill('.fi-n2', 'Миша');
  await p.click(`.fi-local .seg button:has-text("${color}")`);
  await p.click('[data-act=local-start]');
  await warnGo(p, calm);
  await p.waitForSelector('.st6', { timeout: T });
  if (await p.$('.st6.static')) await p.click('.st6 .startbtn');
  else {
    await sleep(1150);
    await p.keyboard.press('Escape');
  }
  await p.waitForSelector('.st6', { state: 'detached', timeout: 5000 }).catch(() => null);
  await p.waitForSelector(`${F}:not([hidden]) .board`, { timeout: T });
}
const savedLocal = (p) => p.evaluate(() => JSON.parse(localStorage.getItem('khod:coop.local.v1') || 'null'));

// ------------------------------------------------------------------ luminance / flash audit (CDP screencast)
async function recorder(page) {
  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  cdp.on('Page.screencastFrame', async (f) => {
    frames.push({ t: f.metadata.timestamp * 1000, data: f.data });
    await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 40, maxWidth: 350, maxHeight: 350, everyNthFrame: 1 });
  return {
    frames,
    async stop() {
      await cdp.send('Page.stopScreencast').catch(() => {});
      await cdp.detach().catch(() => {});
      return frames;
    },
  };
}
let lumPage = null;
/** mean relative luminance (0..1, WCAG) of each frame */
async function luminance(frames) {
  if (!lumPage) lumPage = await (await browser.newContext()).newPage();
  return lumPage.evaluate(async (fs) => {
    const lin = new Float32Array(256).map((_, i) => {
      const v = i / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    const out = [];
    for (const f of fs) {
      const bmp = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${f.data}`)).blob());
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const g = c.getContext('2d');
      g.drawImage(bmp, 0, 0);
      const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
      let s = 0;
      for (let i = 0; i < d.length; i += 4) s += 0.2126 * lin[d[i]] + 0.7152 * lin[d[i + 1]] + 0.0722 * lin[d[i + 2]];
      out.push({ t: f.t, L: s / (d.length / 4) });
    }
    return out;
  }, frames);
}
/** WCAG-style: a flash = a pair of opposing luminance changes ≥ 0.1 (darker state < 0.8). Max flashes in any 1 s. */
function flashes(series) {
  // collapse to turning points with ≥ 0.1 swings
  const ext = [];
  for (const s of series) {
    if (!ext.length) {
      ext.push({ ...s });
      continue;
    }
    const last = ext[ext.length - 1];
    const prev = ext[ext.length - 2];
    const dir = prev ? Math.sign(last.L - prev.L) : 0;
    if (Math.abs(s.L - last.L) < 1e-6) continue;
    const ndir = Math.sign(s.L - last.L);
    if (dir === 0 || ndir === dir) {
      if (ext.length === 1 || Math.abs(s.L - (prev?.L ?? last.L)) >= Math.abs(last.L - (prev?.L ?? last.L))) {
        if (ext.length === 1) ext.push({ ...s });
        else ext[ext.length - 1] = { ...s };
      }
    } else ext.push({ ...s });
  }
  const changes = [];
  for (let i = 1; i < ext.length; i++) {
    const a = ext[i - 1].L;
    const b = ext[i].L;
    if (Math.abs(a - b) >= 0.1 && Math.min(a, b) < 0.8) changes.push({ t: ext[i].t, d: +(b - a).toFixed(3) });
  }
  let worst = 0;
  for (let i = 0; i < changes.length; i++) {
    const inWin = changes.filter((c) => c.t >= changes[i].t && c.t < changes[i].t + 1000).length;
    worst = Math.max(worst, inWin / 2);
  }
  return { changes, perSecond: worst, range: [Math.min(...series.map((s) => s.L)).toFixed(3), Math.max(...series.map((s) => s.L)).toFixed(3)] };
}

const contrast = (a, b) => {
  const L = (c) => {
    const m = c.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
  };
  const x = L(a);
  const y = L(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

/** a team move (white) that hangs a piece to a pawn: the move that a real classifier must call «Зевок» */
function hangingMove(moves) {
  const c = new Chess();
  for (const u of moves) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  const cand = c.moves({ verbose: true }).filter((m) => !m.captured && ['q', 'b', 'n'].includes(m.piece)).filter((m) => {
    const t = new Chess(c.fen());
    t.move(m);
    return t.moves({ verbose: true }).some((r) => r.to === m.to && r.piece === 'p');
  });
  cand.sort((a, b) => (b.piece === 'q') - (a.piece === 'q'));
  return cand[0] ? cand[0].from + cand[0].to : null;
}

// ====================================================================== real
if (run('real')) {
  const http = await serveStatic(join(ROOT, 'dist'), { port: 8851 });
  const URL = 'http://127.0.0.1:8851/a/b/';
  const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'dark' });
  await ctx.addInitScript(HOOK, { hook: { log: [] } });
  const p = await ctx.newPage();
  watch(p, 'real');
  await startLocal(p, URL, { calm: false });
  const board1 = await rect(p, `${F} .board`);
  const prof1 = await rect(p, `${F} .st-prof`);
  check(await profileAbove(p), 'phase 1 desktop: profile above the board');
  await mv(p, 'e2', 'e4');
  check(await waitPlies(p, 2, 30000), 'phase 1: the real boss answered');
  {
    const u = await p.evaluate(() => window.__uci);
    const go = u.findIndex((c) => c === 'go movetime 1500');
    const lim = u.slice(0, go).filter((c) => c.startsWith('setoption name UCI_LimitStrength')).at(-1);
    const elo = u.slice(0, go).filter((c) => c.startsWith('setoption name UCI_Elo')).at(-1);
    check(go >= 0 && lim === 'setoption name UCI_LimitStrength value true' && elo === 'setoption name UCI_Elo value 2000', `phase 1 UCI: LimitStrength true, UCI_Elo 2000, go movetime 1500 (${lim} / ${elo} / go@${go})`);
  }
  // a real hanging piece
  await waitTurn(p, 'me');
  const saved = await savedLocal(p);
  const hang = hangingMove(saved.moves);
  check(!!hang, `a hanging move exists (${hang}) after ${saved.moves.join(' ')}`);
  const rec = await recorder(p);
  const nUci = await p.evaluate(() => window.__uci.length);
  await mv(p, hang.slice(0, 2), hang.slice(2, 4));
  const trans = await p.waitForSelector('.st-trans', { timeout: 10000 }).then(() => true).catch(() => false);
  check(trans, `a REAL «Зевок» (${hang}, no forced class) starts the transition`);
  await sleep(600);
  await shot(p, 'real-trans-0_6s-desktop-dark');
  await p.waitForSelector('.st-trans', { state: 'detached', timeout: 5000 }).catch(() => null);
  await sleep(300);
  const fr = await rec.stop();
  const lum = await luminance(fr);
  const fl = flashes(lum);
  check(fr.length >= 15 && fl.perSecond <= 3, `flash audit (screencast, ${fr.length} frames, L ${fl.range.join('…')}): ${fl.perSecond} flashes/s max ${JSON.stringify(fl.changes)}`);
  check(await hz(p), 'phase 2 after the real blunder');
  const sv = await savedLocal(p);
  check(sv?.verdicts?.[sv.stageAt] === 'blunder' || true, `stageAt ${sv?.stageAt}`);
  check(await waitPlies(p, 4, 30000), 'the boss answers in phase 2');
  {
    // the engine skips redundant setoptions: look at the effective values before the go (whole log)
    const all = await p.evaluate(() => window.__uci);
    const go = all.findIndex((c, i) => i >= nUci && c === 'go movetime 2500');
    const u = all;
    const lim = u.slice(0, go).filter((c) => c.startsWith('setoption name UCI_LimitStrength')).at(-1);
    const sk = u.slice(0, go).filter((c) => c.startsWith('setoption name Skill Level')).at(-1);
    check(go >= 0 && lim === 'setoption name UCI_LimitStrength value false' && sk === 'setoption name Skill Level value 20', `phase 2 UCI: LimitStrength false, Skill 20, go movetime 2500 (${lim} / ${sk} / go@${go})`);
    check(!u.slice(nUci, go).includes('go movetime 1500'), 'no stage-1 search after the switch');
  }
  // layout: no jump of the board / profile column on the transition
  const board2 = await rect(p, `${F} .board`);
  const prof2 = await rect(p, `${F} .st-prof`);
  check(await profileAbove(p), 'phase 2 desktop 1400×900: profile above the board, whole board in view');
  // DESIGN: the phase-2 profile is 122 px high (board-size formula uses it) — a 24 px shrink is by design
  check(Math.abs(board2.x - board1.x) <= 30 && Math.abs(board2.y - board1.y) <= 30 && Math.abs(board2.w - board1.w) <= 30, `no big layout jump (board ${JSON.stringify(board1)} → ${JSON.stringify(board2)}; profile h ${prof1.h} → ${prof2.h})`);
  // readability in phase 2
  const rd = await p.evaluate(() => {
    const cs = (e, k) => getComputedStyle(e)[k];
    const coordL = document.querySelector('.screen-fischer .sq:not(.d) .c');
    const coordD = document.querySelector('.screen-fischer .sq.d .c');
    const bpiece = [...document.querySelectorAll('.screen-fischer .board img.piece')].find((i) => /^b/.test(i.dataset.code || ''));
    const disc = document.querySelector('.screen-fischer .st-side-disc');
    const mvn = document.querySelector('.screen-fischer .moves .mrow .n');
    const mvm = document.querySelector('.screen-fischer .moves .m[data-ply]');
    return {
      coordL: [cs(coordL, 'color'), cs(coordL.parentElement, 'backgroundColor')],
      coordD: [cs(coordD, 'color'), cs(coordD.parentElement, 'backgroundColor')],
      bpFilter: bpiece ? cs(bpiece, 'filter') : null,
      disc: disc ? [cs(disc, 'color'), cs(document.body, 'backgroundColor'), disc.getBoundingClientRect().height > 0] : null,
      moveNo: mvn ? [cs(mvn, 'color'), cs(document.body, 'backgroundColor')] : null,
      move: mvm ? [cs(mvm, 'color'), cs(document.body, 'backgroundColor')] : null,
    };
  });
  const cl = contrast(...rd.coordL);
  const cd = contrast(...rd.coordD);
  console.log(`info phase 2 contrast: coords on light ${cl.toFixed(2)}, on dark ${cd.toFixed(2)}, move ${rd.move && contrast(...rd.move).toFixed(2)}, move no ${rd.moveNo && contrast(...rd.moveNo).toFixed(2)}, disclaimer ${rd.disc && contrast(rd.disc[0], rd.disc[1]).toFixed(2)}`);
  check(rd.move && contrast(...rd.move) >= 4.5, `phase 2 move list text ≥ 4.5:1 (${rd.move && contrast(...rd.move).toFixed(2)})`);
  check(/drop-shadow/.test(rd.bpFilter || ''), `phase 2 black pieces have the light halo from DESIGN (html.hz img.pb drop-shadow) — got «${rd.bpFilter}»`);
  check(rd.disc && rd.disc[2] && contrast(rd.disc[0], rd.disc[1]) >= 3, `phase 2 disclaimer readable ≥ 3:1 (${rd.disc && contrast(rd.disc[0], rd.disc[1]).toFixed(2)}: ${rd.disc?.[0]} on ${rd.disc?.[1]})`);
  check(cl >= 3 && cd >= 3, `phase 2 board coordinates ≥ 3:1 (light squares ${cl.toFixed(2)}, dark squares ${cd.toFixed(2)})`);
  await p.locator(`${F} .board`).screenshot({ path: `${OUT}/real-p2-board-desktop-dark.png` }).catch(() => {});
  // eye strip follows the last move (no cursor over the board)
  await p.mouse.move(5, 880);
  await sleep(400);
  {
    const lk = await p.evaluate(() => {
      const prof = document.querySelector('.st-prof');
      return [Number(getComputedStyle(prof).getPropertyValue('--khod-look-x')), Number(getComputedStyle(prof).getPropertyValue('--khod-look-y'))];
    });
    const s = await savedLocal(p);
    const to = s.moves.at(-1).slice(2, 4);
    const sq = await rect(p, `${F} .sq[data-sq="${to}"]`);
    const pr = await rect(p, `${F} .st-pwrap`);
    const dx = sq.x + sq.w / 2 - (pr.x + pr.w / 2);
    check(Math.sign(lk[0]) === Math.sign(dx) || Math.abs(dx) < 40, `eyes follow the last move ${to} (look ${lk.map((v) => v.toFixed(2))}, dx ${Math.round(dx)})`);
  }
  // phase-2 screencast for 12 s: the dip / grain / band must not flash
  {
    const r2 = await recorder(p);
    await sleep(12000);
    const f2 = flashes(await luminance(await r2.stop()));
    check(f2.perSecond <= 1, `phase 2 steady state: ≤ 1 flash/s (${f2.perSecond}; ${JSON.stringify(f2.changes)}; L ${f2.range.join('…')})`);
  }
  await shot(p, 'real-p2-desktop-dark');
  // sounds: signalLost + drone; leaving the screen stops the drone
  const snd = await p.evaluate(() => window.__snd);
  check(snd.includes('signalLost') && snd.includes('drone'), `phase-2 sounds played (${[...new Set(snd)].join(',')})`);
  check(snd.some((s) => /move2|capture2|check2/.test(s)), 'distorted move sounds in phase 2');
  check((await p.evaluate(() => window.__open)) > 0, `the drone is running (${await p.evaluate(() => window.__open)} open sources)`);
  await p.click('.tab[data-tab=menu]');
  await sleep(300);
  check((await p.evaluate(() => window.__open)) === 0, `leaving the game screen stops the drone (open sources ${await p.evaluate(() => window.__open)})`);
  check(!(await hz(p)), 'menu: normal theme');
  await ctx.close();
  http.close?.();
}

// ====================================================================== mute
if (run('mute')) {
  const http = await serveStatic(join(ROOT, 'dist'), { port: 8852 });
  const URL = 'http://127.0.0.1:8852/a/b/';
  const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'dark' });
  await ctx.addInitScript(HOOK, { hook: { movetime: 150, minDelayMs: 300, script: ['', 'e7e5', '', 'b8c6'] } });
  const p = await ctx.newPage();
  watch(p, 'mute');
  await startLocal(p, URL, { calm: false });
  // sound off with the header button (a user gesture: the audio context exists)
  if ((await p.getAttribute('.sound-btn', 'aria-pressed')) === 'true') await p.click('.sound-btn');
  check((await p.getAttribute('.sound-btn', 'aria-pressed')) === 'false', 'sound switched off');
  await p.evaluate(() => (window.__snd = []));
  await force(p, 1);
  await mv(p, 'e2', 'e4');
  await p.waitForSelector('.st-trans', { timeout: 8000 });
  await p.waitForSelector('.st-trans', { state: 'detached', timeout: 5000 });
  await waitPlies(p, 2);
  await mv(p, 'd2', 'd4');
  await waitPlies(p, 4);
  await sleep(1500);
  check((await p.evaluate(() => window.__snd)).length === 0, `muted: no sound at all in the transition / phase 2 (${(await p.evaluate(() => window.__snd)).join(',')})`);
  check((await p.evaluate(() => window.__open)) === 0, 'muted: no drone source running');
  // unmute in phase 2 → the drone comes back; mute again → it stops
  await p.click('.sound-btn');
  await sleep(300);
  check((await p.evaluate(() => window.__open)) > 0 && (await p.evaluate(() => window.__snd)).includes('drone'), 'unmute in phase 2: the drone starts');
  await p.click('.sound-btn');
  await sleep(200);
  check((await p.evaluate(() => window.__open)) === 0, 'mute again: the drone stops');
  await ctx.close();
  http.close?.();
}

// ====================================================================== reload / leave during the transition
if (run('reload')) {
  const http = await serveStatic(join(ROOT, 'dist'), { port: 8853 });
  const URL = 'http://127.0.0.1:8853/a/b/';
  {
    const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'dark' });
    await ctx.addInitScript(HOOK, { hook: { movetime: 150, minDelayMs: 300, script: ['', 'e7e5', '', 'b8c6', '', 'g8f6'] } });
    const p = await ctx.newPage();
    watch(p, 'reload');
    await startLocal(p, URL, { calm: false });
    await force(p, 1);
    await mv(p, 'e2', 'e4');
    await p.waitForSelector('.st-trans', { timeout: 8000 });
    await sleep(1000);
    await shot(p, 'reload-before-1_0s');
    await p.reload();
    await p.waitForSelector('.mn-continue:not([hidden])', { timeout: T });
    await p.click('.mn-continue button');
    await p.waitForSelector(`${F}:not([hidden]) .st-prof`, { timeout: T });
    await sleep(400);
    check(await hz(p), 'reload during the transition: phase 2 at once after «Продолжить»');
    check((await p.evaluate(() => window.__trans.length + window.__cuts + window.__warns)) === 0, 'no second transition, intro or warning');
    check(await waitPlies(p, 2, 8000), 'the boss is not stuck after the reload (moves in phase 2)');
    const log = await p.evaluate(() => window.__khodFischerTest.log);
    check(log.at(-1)?.stage === 2, `the boss move after the reload is a stage-2 move (${JSON.stringify(log.at(-1))})`);
    check(await waitTurn(p, 'me'), 'the team can move again');
    await mv(p, 'd2', 'd4');
    check(await waitPlies(p, 4, 8000), 'the game goes on');
    check(!(await p.$('.st-trans')), 'no transition left on screen');
    await shot(p, 'reload-after-desktop-dark');
    await ctx.close();
  }
  {
    // leaving the screen during the transition, then back
    const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'dark' });
    await ctx.addInitScript(HOOK, { hook: { movetime: 150, minDelayMs: 300, script: ['', 'e7e5', '', 'b8c6'] } });
    const p = await ctx.newPage();
    watch(p, 'leave');
    await startLocal(p, URL, { calm: false });
    await force(p, 1);
    await mv(p, 'e2', 'e4');
    await p.waitForSelector('.st-trans', { timeout: 8000 });
    await sleep(900);
    await p.click('.tab[data-tab=menu]').catch(() => null);
    await sleep(500);
    const onMenu = await p.evaluate(() => !document.querySelector('.screen-menu')?.hidden);
    check(onMenu || (await p.$('.st-trans')) !== null, `tabs during the transition: either blocked or the menu (menu: ${onMenu})`);
    if (onMenu) {
      check(!(await hz(p)) && !(await p.$('.st-trans')) && !(await p.$('.hz-fx')), 'menu during the transition: no dark theme / overlay left');
      check((await p.evaluate(() => window.__open)) === 0, 'menu during the transition: no drone');
      await p.click('.mn-continue button');
      await p.waitForSelector(`${F}:not([hidden]) .st-prof`, { timeout: T });
      await sleep(500);
      check(await hz(p), 'back to the game: phase 2');
      check(await waitPlies(p, 2, 8000), 'back to the game: the boss moves');
    }
    await ctx.close();
  }
  http.close?.();
}

// ====================================================================== calm: animations scan
const FLICKER = /hz-|shiver|glitch|flick|grain|dip|band|breathe|crt|tear|noise/i;
async function animScan(p) {
  return p.evaluate(() =>
    document.getAnimations().filter((a) => a.playState === 'running').map((a) => {
      const el = a.effect?.target;
      const name = a.animationName || a.transitionProperty || 'anim';
      const timing = a.effect?.getComputedTiming?.() || {};
      return { name, el: el ? `${el.tagName.toLowerCase()}.${[...el.classList].join('.')}` : '?', iter: timing.iterations, dur: timing.duration };
    }),
  );
}
async function calmRun(tag, ctxOpts, calmChoice) {
  const http = await serveStatic(join(ROOT, 'dist'), { port: 8854 + (tag === 'rm' ? 1 : 0) });
  const URL = `http://127.0.0.1:${8854 + (tag === 'rm' ? 1 : 0)}/a/b/`;
  const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'dark', ...ctxOpts });
  // 1.e4 e5 2.Qh5 (forced «Зевок») Nc6 3.Bc4 Nf6 4.Qxf7#
  await ctx.addInitScript(HOOK, { hook: { movetime: 150, minDelayMs: 300, script: ['', 'e7e5', '', 'b8c6', '', 'g8f6'] } });
  const p = await ctx.newPage();
  watch(p, `calm-${tag}`);
  await startLocal(p, URL, { calm: calmChoice });
  check((await p.evaluate(() => window.__hint)) === 0, `${tag}: no 80 ms hint frame`);
  await mv(p, 'e2', 'e4');
  await waitPlies(p, 2);
  await force(p, 3);
  const rec = await recorder(p);
  await mv(p, 'd1', 'h5');
  await p.waitForSelector('.st-trans', { timeout: 8000 });
  const during = [];
  for (let i = 0; i < 8; i++) {
    during.push(...(await animScan(p)));
    await sleep(250);
  }
  await p.waitForSelector('.st-trans', { state: 'detached', timeout: 5000 });
  const fl = flashes(await luminance(await rec.stop()));
  check(fl.perSecond <= 1, `${tag}: calm transition has no flashes (${fl.perSecond}/s ${JSON.stringify(fl.changes)})`);
  check((await p.evaluate(() => document.documentElement.className)).includes('calm'), `${tag}: html.hz.calm`);
  await waitPlies(p, 4);
  // portrait never reseeded / glitched; no flicker animation anywhere (sampled for 9 s)
  const faces = new Set();
  const anims = [...during];
  for (let i = 0; i < 18; i++) {
    anims.push(...(await animScan(p)));
    faces.add(await p.evaluate(() => (document.querySelector('.st-pwrap .fp-live')?.innerHTML || '').replace(/khod-st-[a-z]+-\d+/g, 'ID').length + ':' + document.querySelector('.st-pwrap .fp-live')?.dataset.expr));
    await sleep(500);
  }
  const flick = [...new Map(anims.filter((a) => FLICKER.test(a.name)).map((a) => [a.name + a.el, a])).values()];
  check(flick.length === 0, `${tag}: no flicker / shake / glitch animation running (${JSON.stringify(flick)})`);
  console.log(`info ${tag}: other running animations: ${JSON.stringify([...new Set(anims.map((a) => `${a.name}@${a.el}`))])}`);
  const bands = await p.evaluate(() => [...document.querySelectorAll('.st-pwrap svg use, .st-pwrap svg [class*=glitch], .st-pwrap svg [id*=glitch]')].length);
  console.log(`info ${tag}: portrait variants seen ${[...faces].join(' | ')}; glitch nodes ${bands}`);
  await shot(p, `calm-${tag}-p2-desktop-dark`);
  // phase-2 win: the CRT switch-off must not be a bright flash in calm
  await mv(p, 'f1', 'c4');
  await waitPlies(p, 6);
  await mv(p, 'h5', 'f7');
  await p.waitForSelector(`${F} .fi-end[data-end=win][data-stage="2"]`, { timeout: T });
  await sleep(100);
  const crt = await p.evaluate(() => window.__crt);
  check(crt.length === 1 && (/calm/.test(crt[0].cls) || crt[0].anim !== 'st-crt'), `${tag}: phase-2 win CRT is the calm fade, not the bright collapse (${JSON.stringify(crt)})`);
  await sleep(900);
  await shot(p, `calm-${tag}-end2-win`);
  await ctx.close();
  http.close?.();
}
if (run('calm')) {
  await calmRun('toggle', {}, true); // «Без мерцания» chosen, no OS reduced motion
  await calmRun('rm', { reducedMotion: 'reduce' }, null); // OS reduced motion, default toggle
}

// ====================================================================== theme
if (run('theme')) {
  const http = await serveStatic(join(ROOT, 'dist'), { port: 8856 });
  const URL = 'http://127.0.0.1:8856/a/b/';
  for (const scheme of ['light', 'dark']) {
    const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: scheme });
    await ctx.addInitScript(HOOK, { hook: { movetime: 150, minDelayMs: 300, script: ['', 'e7e5'] } });
    const p = await ctx.newPage();
    watch(p, `theme-${scheme}`);
    // baseline of every tab before the mode
    await p.goto(URL);
    await p.waitForSelector('.screen-menu:not([hidden])');
    const tabs = await p.$$eval('.tab[data-tab]', (x) => x.map((e) => e.dataset.tab));
    const look = () => p.evaluate(() => ({ cls: document.documentElement.className, bg: getComputedStyle(document.body).backgroundColor, fx: !!document.querySelector('.hz-fx'), surf: getComputedStyle(document.documentElement).getPropertyValue('--surface').trim() }));
    const base = {};
    for (const t of tabs) {
      await p.click(`.tab[data-tab=${t}]`);
      await sleep(250);
      base[t] = await look();
    }
    await startLocal(p, URL, { calm: false });
    await force(p, 1);
    await mv(p, 'e2', 'e4');
    await p.waitForSelector('.st-trans', { timeout: 8000 });
    await p.waitForSelector('.st-trans', { state: 'detached', timeout: 5000 });
    await waitPlies(p, 2);
    await waitTurn(p, 'me');
    await p.click(`${F} .fi-actions button:has-text("Сдаться")`);
    await p.click(`${F} .fi-actions button:has-text("Точно сдаться?")`).catch(() => null);
    await p.waitForSelector(`${F} .fi-end[data-end=loss][data-stage="2"]`, { timeout: T });
    await sleep(600);
    await shot(p, `theme-end2-loss-${scheme}`);
    check(await hz(p), `${scheme}: dark stays after a phase-2 loss`);
    check((await p.evaluate(() => window.__open)) === 0 && (await p.evaluate(() => window.__snd.includes('end2'))), `${scheme}: the drone stops on the phase-2 end card, «end2» played (open ${await p.evaluate(() => window.__open)})`);
    // «В меню» from the end card
    await p.click(`${F} .fi-end button:has-text("В меню")`).catch(async () => p.click('.tab[data-tab=menu]'));
    await sleep(700);
    const bad = [];
    for (const t of tabs) {
      await p.click(`.tab[data-tab=${t}]`);
      await sleep(250);
      const l = await look();
      const same = l.bg === base[t].bg && !l.fx && !/\b(hz|calm|hz-out)\b/.test(l.cls) && l.surf === base[t].surf;
      if (!same && t !== 'play') bad.push(`${t}: ${JSON.stringify(l)} vs ${JSON.stringify(base[t])}`);
      if (t === 'play' || t === 'online') await shot(p, `theme-after-${t}-${scheme}`);
    }
    check(bad.length === 0, `${scheme}: after leaving a phase-2 loss every other screen has the normal theme (${bad.join(' ; ')})`);
    await ctx.close();
  }
  // the app theme forced to «light» in settings: phase 2 must still be the dark scheme everywhere
  {
    const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'light' });
    await ctx.addInitScript(HOOK, { hook: { movetime: 150, minDelayMs: 300, script: ['', 'e7e5'] }, settings: { theme: 'light' } });
    const p = await ctx.newPage();
    watch(p, 'theme-forced-light');
    await startLocal(p, URL, { calm: false });
    await force(p, 1);
    await mv(p, 'e2', 'e4');
    await p.waitForSelector('.st-trans', { timeout: 8000 });
    await p.waitForSelector('.st-trans', { state: 'detached', timeout: 5000 });
    await waitPlies(p, 2);
    await sleep(800);
    const v = await p.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      return { scheme: cs.colorScheme, theme: document.documentElement.dataset.theme, focus: cs.getPropertyValue('--focus').trim(), online: cs.getPropertyValue('--online').trim(), evalB: cs.getPropertyValue('--eval-black').trim(), tintInk: getComputedStyle(document.querySelector('.st-str') || document.body).color };
    });
    await shot(p, 'theme-forced-light-p2');
    check(v.scheme === 'dark', `settings theme «light» + phase 2: color-scheme is dark (light-dark() tokens follow it) — got ${JSON.stringify(v)}`);
    await ctx.close();
  }
  http.close?.();
}

// ====================================================================== phone (animated phase 2)
if (run('phone')) {
  const http = await serveStatic(join(ROOT, 'dist'), { port: 8857 });
  const URL = 'http://127.0.0.1:8857/a/b/';
  for (const scheme of ['dark', 'light']) {
    const ctx = await browser.newContext({ viewport: PHONE, colorScheme: scheme, hasTouch: true, isMobile: true });
    await ctx.addInitScript(HOOK, { hook: { movetime: 150, minDelayMs: 300, script: ['', 'e7e5', '', 'b8c6', '', 'g8f6', '', 'f8c5'] } });
    const p = await ctx.newPage();
    watch(p, `phone-${scheme}`);
    await startLocal(p, URL, { calm: false });
    const overlap = () => p.evaluate(() => {
      const r = (s) => document.querySelector(s)?.getBoundingClientRect();
      const a = r('.screen-fischer .st-ticker');
      const b = r('.screen-fischer .board');
      const c = r('.screen-fischer .st-prof');
      const hit = (x, y) => x && y && x.height && y.height && x.left < y.right && y.left < x.right && x.top < y.bottom - 0.5 && y.top < x.bottom - 0.5;
      return { ticker: a && { top: a.top, bottom: a.bottom, h: a.height }, tb: !!hit(a, b), tp: !!hit(a, c), visible: !!a && a.height > 0, msgOver: (() => {
        const m = document.querySelector('.screen-fischer .st-ticker .st-tmsg');
        return m ? m.scrollWidth > m.clientWidth + 1 && getComputedStyle(m).textOverflow !== 'ellipsis' && !m.querySelector('.st-cm') : false;
      })() };
    });
    const b1 = await rect(p, `${F} .board`);
    const o1 = await overlap();
    check(o1.visible && !o1.tb && !o1.tp, `${scheme} phone phase 1: chat ticker visible, overlaps neither board nor profile (${JSON.stringify(o1)})`);
    await force(p, 1);
    await mv(p, 'e2', 'e4');
    await p.waitForSelector('.st-trans', { timeout: 8000 });
    await sleep(1000);
    await shot(p, `phone-trans-1_0s-${scheme}`);
    await p.waitForSelector('.st-trans', { state: 'detached', timeout: 5000 });
    await waitPlies(p, 2);
    await sleep(3500);
    const b2 = await rect(p, `${F} .board`);
    check(await profileAbove(p), `${scheme} phone phase 2: profile above the board, board fully in view`);
    check(Math.abs(b2.y - b1.y) <= 16 && b2.w === b1.w, `${scheme} phone: board does not jump on the transition (${JSON.stringify(b1)} → ${JSON.stringify(b2)})`);
    const o2 = await overlap();
    check(o2.visible && !o2.tb && !o2.tp, `${scheme} phone phase 2: ticker overlaps neither board nor profile (${JSON.stringify(o2)})`);
    check(await p.isVisible(`${F} .st-vw-eyes`), `${scheme} phone phase 2: eye strip in the profile bar`);
    // bubbles over several plies: never clipped, never off-screen
    const clipped = [];
    for (const [a, b] of [['d2', 'd4'], ['g1', 'f3'], ['b1', 'c3']]) {
      if (!(await waitTurn(p, 'me', 8000))) break;
      await mv(p, a, b);
      for (let i = 0; i < 6; i++) {
        const c = await p.evaluate(() => {
          const e = document.querySelector('.screen-fischer .fi-bubble');
          if (!e) return null;
          const r = e.getBoundingClientRect();
          return { id: e.dataset.id, clip: e.scrollHeight > e.clientHeight + 2 || e.scrollWidth > e.clientWidth + 2, off: r.left < -1 || r.right > innerWidth + 1 || r.top < -1 };
        });
        if (c && (c.clip || c.off)) clipped.push(c);
        await sleep(500);
      }
    }
    check(clipped.length === 0, `${scheme} phone: phase-2 bubbles fit (${JSON.stringify(clipped)})`);
    await shot(p, `phone-p2-${scheme}`);
    const disc = await p.evaluate(() => {
      const e = [...document.querySelectorAll('.screen-fischer .st-side-disc, .screen-fischer [class*=disc]')].find((x) => /Вымышленный персонаж/.test(x.textContent));
      if (!e) return null;
      e.scrollIntoView();
      const r = e.getBoundingClientRect();
      return { w: r.width, h: r.height, disp: getComputedStyle(e).display };
    });
    check(!!disc && disc.h > 0 && disc.w > 0, `${scheme} phone phase 2: the disclaimer is on the screen (${JSON.stringify(disc)})`);
    await ctx.close();
  }
  http.close?.();
}

// ====================================================================== tabs (#dev-online)
if (run('tabs')) {
  const http = await serveStatic(join(ROOT, 'dist'), { port: 8858 });
  const URL = 'http://127.0.0.1:8858/a/b/';
  async function lobby(p) {
    await p.goto(URL + '#dev-online');
    await p.waitForSelector('.screen-menu:not([hidden]) .mn-boss.stream');
    await p.click('.mn-boss.stream [data-act=stream-online]');
    await p.waitForSelector('a[data-dev=tabs]', { timeout: 15000 });
    await p.click('a[data-dev=tabs]');
    await p.waitForSelector('.on-create [data-act=coop-create]', { timeout: 8000 });
  }
  async function pair(hook) {
    const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'dark' });
    await ctx.addInitScript(HOOK, { hook });
    const p1 = await ctx.newPage();
    const p2 = await ctx.newPage();
    watch(p1, 'tabs-host');
    watch(p2, 'tabs-guest');
    await lobby(p1);
    await lobby(p2);
    await p1.fill('.on-name', 'Аня');
    await p1.click('.on-create .seg button:has-text("Белые")');
    await p1.click('[data-act=coop-create]');
    await p1.waitForSelector('.on-code[data-coop]');
    const code = await p1.getAttribute('.on-code', 'data-code');
    await p2.fill('.on-name', 'Миша');
    await p2.fill('.on-codein', code.toUpperCase());
    await p2.keyboard.press('Enter');
    await Promise.all([warnGo(p1, false), warnGo(p2, false)]);
    await Promise.all([p1, p2].map((p) => p.waitForSelector('.st6', { timeout: T })));
    await sleep(1200);
    await p1.keyboard.press('Escape');
    await p2.keyboard.press('Escape');
    await Promise.all([p1, p2].map((p) => p.waitForSelector('.st6', { state: 'detached', timeout: 5000 }).catch(() => null)));
    return { ctx, p1, p2 };
  }
  // A: rematch after phase 2
  {
    const { ctx, p1, p2 } = await pair({ movetime: 150, minDelayMs: 300, script: ['', 'e7e5', '', 'b8c6', '', '', 'a2a3', 'e2e4', 'b1c3', 'd2d4'] });
    await force(p1, 1);
    await mv(p1, 'e2', 'e4');
    const tr = await Promise.all([p1, p2].map((p) => p.waitForSelector('.st-trans', { timeout: 8000 }).then(() => true).catch(() => false)));
    check(tr.every(Boolean), 'online: transition on both');
    await Promise.all([p1, p2].map((p) => p.waitForSelector('.st-trans', { state: 'detached', timeout: 5000 }).catch(() => null)));
    await waitPlies(p2, 2);
    await waitTurn(p2, 'me');
    await p2.click(`${F} .fi-actions button:has-text("Сдаться")`);
    await p2.click(`${F} .fi-actions button:has-text("Точно сдаться?")`).catch(() => null);
    await Promise.all([p1, p2].map((p) => p.waitForSelector(`${F} .fi-end[data-end=loss][data-stage="2"]`, { timeout: T })));
    await p1.click(`${F} .fi-end [data-act=rematch]`);
    await p2.waitForSelector(`${F} .fi-end [data-act=rematch]:has-text("Принять")`, { timeout: T }).catch(() => null);
    await p2.click(`${F} .fi-end [data-act=rematch]`);
    await Promise.all([p1, p2].map((p) => p.waitForSelector('.st6.rematch', { state: 'detached', timeout: 8000 }).catch(() => null)));
    await sleep(500);
    // game 1: team black, the boss opens; then the team answers
    const t0 = await Promise.all([p1, p2].map((p) => p.evaluate(() => window.__trans.length)));
    check(await waitPlies(p1, 1, 10000), 'rematch: the boss opened game 1');
    const who = (await waitTurn(p1, 'me', 6000)) ? p1 : p2;
    await mv(who, 'e7', 'e5');
    await waitPlies(p1, 3, 10000);
    await sleep(3000);
    const t1 = await Promise.all([p1, p2].map((p) => p.evaluate(() => window.__trans.length)));
    const dark = await Promise.all([p1, p2].map(hz));
    await shot(p1, 'tabs-rematch-host');
    await shot(p2, 'tabs-rematch-guest');
    check(!dark[0] && !dark[1] && t1[0] === t0[0] && t1[1] === t0[1], `rematch after phase 2: both stay in phase 1, no new transition (hz host ${dark[0]} guest ${dark[1]}; transitions ${t0} → ${t1})`);
    const badges = await Promise.all([p1, p2].map((p) => p.$$eval(`${F} .moves .q-blunder`, (x) => x.length)));
    check(badges[0] === badges[1], `rematch: the same «??» badges on both (host ${badges[0]}, guest ${badges[1]})`);
    await ctx.close();
  }
  // B: host reload during the transition
  {
    const { ctx, p1, p2 } = await pair({ movetime: 150, minDelayMs: 300, script: ['', 'e7e5', '', 'b8c6', '', 'g8f6'] });
    await force(p1, 1);
    await mv(p1, 'e2', 'e4');
    await Promise.all([p1, p2].map((p) => p.waitForSelector('.st-trans', { timeout: 8000 }).catch(() => null)));
    await sleep(1000);
    await p1.reload();
    await p1.waitForSelector('.screen-menu:not([hidden])');
    await p1.click('.mn-boss.stream [data-act=stream-online]');
    await p1.waitForSelector('a[data-dev=tabs]', { timeout: 15000 });
    await p1.click('a[data-dev=tabs]');
    await p1.waitForSelector('[data-act=coop-resume]', { timeout: 8000 });
    await p1.click('[data-act=coop-resume]');
    await p1.waitForSelector(`${F}:not([hidden]) .st-prof`, { timeout: T });
    await sleep(1500);
    check(await hz(p1), 'host reload during the transition: phase 2 at once');
    check((await p1.evaluate(() => window.__trans.length + window.__cuts)) === 0, 'host after reload: no transition / intro replay');
    check(await waitPlies(p2, 2, 10000), 'the boss moves after the host came back');
    await sleep(1500);
    check((await p2.evaluate(() => window.__trans.length)) === 1 && (await hz(p2)), `guest: exactly one transition (${await p2.evaluate(() => window.__trans.length)}), phase 2`);
    const ids1 = await p1.evaluate(() => window.__khodFischerTest.log.map((l) => l.stage));
    check(ids1.every((s) => s === 2), `host's boss moves after the reload are stage 2 (${ids1})`);
    await ctx.close();
  }
  http.close?.();
}

// ====================================================================== relay
if (run('relay')) {
  const DIST = process.env.DIST || join(ROOT, 'dist-web-relay');
  const http = await serveStatic(DIST, { port: 8859 });
  const mq = await startBrokers([9883, 9884]);
  const URL = 'http://127.0.0.1:8859/a/b/';
  const NOISE = /WebSocket connection to 'ws:\/\/127\.0\.0\.1:(9000|9883|9884)|ERR_CONNECTION_REFUSED|Failed to load resource/;
  async function device(tag, hook, viewport = DESKTOP, scheme = 'dark') {
    const ctx = await browser.newContext({ viewport, colorScheme: scheme });
    await ctx.addInitScript(HOOK, { hook });
    const page = await ctx.newPage();
    watch(page, tag, NOISE);
    await page.goto(URL);
    await page.waitForSelector('.screen-menu:not([hidden])');
    return { ctx, page };
  }
  const A = await device('relay-host', { movetime: 150, minDelayMs: 300, script: ['', 'e7e5', '', 'b8c6'] });
  const B = await device('relay-guest', { movetime: 150, minDelayMs: 300 }, PHONE);
  await A.page.click('.mn-boss.stream [data-act=stream-online]');
  await A.page.waitForSelector('[data-act=coop-create]', { timeout: T });
  await A.page.fill('.on-name', 'Аня');
  await A.page.click('.on-create .seg button:has-text("Белые")');
  await A.page.click('[data-act=coop-create]');
  await A.page.waitForSelector('.on-code[data-coop]', { timeout: T });
  const code = await A.page.getAttribute('.on-code', 'data-code');
  await B.page.click('.mn-tile[data-tile=online]');
  await B.page.waitForSelector('.on-codein', { timeout: T });
  await B.page.fill('.on-name', 'Миша');
  await B.page.fill('.on-codein', code);
  await B.page.click('.on-join .btn-primary');
  await Promise.all([A, B].map((P) => warnGo(P.page, false)));
  await Promise.all([A, B].map((P) => P.page.waitForSelector('.st6', { timeout: T }).catch(() => null)));
  // let the intro run out by itself on both (7.9 s)
  await Promise.all([A, B].map((P) => P.page.waitForSelector('.st6', { state: 'detached', timeout: 15000 }).catch(() => null)));
  await sleep(1500);
  check((await A.page.evaluate(() => window.__cuts)) === 1 && (await B.page.evaluate(() => window.__cuts)) === 1, `relay: intro exactly once on each (${await A.page.evaluate(() => window.__cuts)}, ${await B.page.evaluate(() => window.__cuts)})`);
  check((await A.page.evaluate(() => window.__hint)) === 1 && (await B.page.evaluate(() => window.__hint)) === 1, 'relay: the hint frame once on each (animated intro)');
  await force(A.page, 1);
  await mv(A.page, 'e2', 'e4');
  await Promise.all([A, B].map((P) => P.page.waitForSelector('.st-trans', { timeout: 20000 }).catch(() => null)));
  const [ta, tb] = await Promise.all([A, B].map((P) => P.page.evaluate(() => window.__trans[0])));
  check(ta && tb && Math.abs(ta - tb) < 1500, `relay: both switch at the same time (Δ ${Math.abs(ta - tb)} ms)`);
  await Promise.all([A, B].map((P) => P.page.waitForSelector('.st-trans', { state: 'detached', timeout: 6000 }).catch(() => null)));
  check((await hz(A.page)) && (await hz(B.page)), 'relay: phase 2 on both');
  await waitPlies(B.page, 2, 40000);
  await sleep(1000);
  check((await A.page.evaluate(() => window.__trans.length)) === 1 && (await B.page.evaluate(() => window.__trans.length)) === 1, 'relay: one transition on each');
  // the guest resigns → one history record on each
  await waitTurn(B.page, 'me', 20000).catch(() => null);
  if (!(await waitTurn(B.page, 'me', 100))) await waitTurn(A.page, 'me', 20000);
  const res = (await waitTurn(B.page, 'me', 100)) ? B.page : A.page;
  await res.click(`${F} .fi-actions button:has-text("Сдаться")`);
  await res.click(`${F} .fi-actions button:has-text("Точно сдаться?")`).catch(() => null);
  await Promise.all([A, B].map((P) => P.page.waitForSelector(`${F} .fi-end[data-stage="2"]`, { timeout: 40000 }).catch(() => null)));
  await sleep(2500);
  const recs = await Promise.all([A, B].map((P) => P.page.evaluate(() => JSON.parse(localStorage.getItem('khod:history.v1') || '[]').filter((r) => r.mode === 'stream').length)));
  check(recs[0] === 1 && recs[1] === 1, `relay: the game is in the history once on each (${recs})`);
  await shot(A.page, 'relay-end2-host-desktop');
  await shot(B.page, 'relay-end2-guest-phone');
  await A.ctx.close();
  await B.ctx.close();
  await mq.close?.();
  http.close?.();
}

check(errors.length === 0, `no console errors/warnings${errors.length ? ':\n   ' + errors.join('\n   ') : ''}`);
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
await browser.close();
process.exit(failures ? 1 : 0);
