/**
 * «Вдвоём против стримера» (round 6) — UI parts (DESIGN.md «Раунд 6 — Режим: Стрим (хоррор)»): the streamer's
 * live / corrupt portrait, the mini-profile with LIVE, viewers, bubble and (phase 2) the eye strip that follows
 * the last move / cursor, the chat panel + phone ticker, the warning dialog, the 2.5 s «Сигнал потерян»
 * transition, the phase-2 overlay (`html.hz`, `.calm`), the 7.9 s intro and the end cards.
 *
 * Flashes: every brightness change of ≥ 10 % of the screen is ≤ 3 per second (transition: 0.35 / 0.55 / 1.15 s),
 * phase 2 has one 120 ms dip per 11 s. «Без мерцания» (settings.horrorCalm) / prefers-reduced-motion: no tear, no
 * noise, no shiver, no dip, no hint frame, no reseeding — a static dark version.
 */
import {
  BOSS_NAME,
  CORRUPT_CHAT_USER,
  ROOK_SHOUT,
  STREAM_CHAT,
  STREAM_TEXT,
  STREAMER_PROFILE,
  fillStreamLine,
  streamerLookAt,
  streamerPortrait,
  viewersLabel,
  viewersShort,
  type ChatMsg,
  type CorruptExpression,
  type LiveExpression,
  type StreamerExpression,
  type StreamerState,
} from '../../design/streamer.ts';
import { pieceUrl } from '../../design/pieces.ts';
import { corruptChat, nickColor } from '../core/stream-lines.ts';
import { hsfx, setDrone, sfx } from '../sound.ts';
import { h } from './dom.ts';
import { confetti, reducedMotion, teamAvatar, type EndCardOpts } from './fischer.ts';
import './stream.css';

const NOISE =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter><rect width="100%" height="100%" filter="url(#n)"/></svg>',
  );

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const prog = (t: number, a: number, b: number) => clamp01((t - a) / (b - a));
const easeOut = (x: number) => 1 - Math.pow(1 - x, 3);
const isDark = () => {
  const root = document.documentElement;
  if (root.classList.contains('hz')) return true;
  const t = root.dataset.theme;
  if (t === 'dark') return true;
  if (t === 'light') return false;
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    return false;
  }
};

/** A static streamer portrait (fresh SVG, unique ids). */
export function streamFace(state: StreamerState, expr?: StreamerExpression, opts: Parameters<typeof streamerPortrait>[2] = {}, cls = ''): HTMLSpanElement {
  return h('span', { class: `fp${cls ? ' ' + cls : ''}`, 'aria-hidden': 'true', html: streamerPortrait(state, expr, opts) });
}
/** The eye strip (corrupt, crop 'eyes'). */
export function eyeStrip(expr: CorruptExpression = 'stare', cls = 'st-ey'): HTMLSpanElement {
  return h('span', { class: cls, 'aria-hidden': 'true', html: streamerPortrait('corrupt', expr, { crop: 'eyes' }) });
}

/** Live portrait: 120 ms cross-fade between expressions (phase 1); phase 2 — a hard cut, glitch bands reseeded. */
export class StreamFace {
  readonly el: HTMLSpanElement;
  state: StreamerState = 'live';
  expr: StreamerExpression = 'hype';
  private seed = 1;
  private small: boolean;
  constructor(small = false) {
    this.small = small;
    this.el = h('span.fp-live', { role: 'img', 'aria-label': `${BOSS_NAME} (иллюстрация)` }, this.make());
    this.sync();
  }
  private make() {
    return streamFace(this.state, this.expr, { small: this.small, badges: false, seed: this.seed, glitch: this.state === 'corrupt' });
  }
  private sync() {
    this.el.dataset.state = this.state;
    this.el.dataset.expr = this.expr;
  }
  set(expr: StreamerExpression, state: StreamerState = this.state) {
    if (expr === this.expr && state === this.state) return;
    const cut = state === 'corrupt' || state !== this.state || reducedMotion();
    this.state = state;
    this.expr = expr;
    this.sync();
    const next = this.make();
    if (cut) {
      this.el.replaceChildren(next);
      return;
    }
    const old = [...this.el.children] as HTMLElement[];
    next.classList.add('out');
    this.el.append(next);
    requestAnimationFrame(() => {
      next.classList.remove('out');
      for (const o of old) o.classList.add('out');
      setTimeout(() => old.forEach((o) => o.remove()), 160);
    });
  }
  /** Phase 2: redraw with new glitch bands. */
  reseed() {
    if (this.state !== 'corrupt') return;
    this.seed = (this.seed % 97) + 1 + Math.floor(Math.random() * 5);
    this.el.replaceChildren(this.make());
  }
}

// ---------------------------------------------------------------- profile

export interface StreamBubble {
  id: string;
  q: number;
  text: string;
  expr: StreamerExpression;
  corrupt: boolean;
}

/**
 * Mini-profile ABOVE the board: portrait (72 → 96 in phase 2) + thinking ring · name + LIVE · title · strength pill ·
 * bubble slot (phase 2: the eye strip when there is no bubble). Phone: 52 px strip with a viewers pill / eye strip.
 * `--khod-look-x/y` on the profile steer both the portrait's and the strip's irises.
 */
export class StreamProfile {
  readonly el: HTMLElement;
  readonly face = new StreamFace();
  readonly pwrap: HTMLButtonElement;
  stage: 1 | 2 = 1;
  private slot: HTMLElement;
  private statusEl = h('div.fi-idle.st-idle');
  private strip = h('div.st-strip');
  private stripLabel = h('span.st-strip-l');
  private stripEyes: HTMLSpanElement;
  private live = h('span.sr-only');
  private title = h('span.fi-title.st-title', { text: STREAMER_PROFILE.title });
  private str = h('span.fi-str.st-str');
  private vw = h('span.st-vw.st-vw-m');
  private vwEyes: HTMLSpanElement;
  private frz = h('span.st-frz', { hidden: true, text: '▮▮ 00:13:07' });
  private bubble: HTMLElement | null = null;
  private timers: number[] = [];
  private statusText = '';
  private thinking = false;
  private dlg: HTMLDialogElement | null = null;
  private frozen = false;

  constructor() {
    this.pwrap = h('button.fi-pwrap.st-pwrap', { type: 'button', title: 'О персонаже', 'aria-label': `${BOSS_NAME} — о персонаже` }, this.face.el, h('span.fi-ring', { 'aria-hidden': 'true' }), this.frz);
    this.pwrap.addEventListener('click', () => this.openInfo());
    this.stripEyes = eyeStrip('stare');
    this.strip.append(this.stripEyes, this.stripLabel);
    this.slot = h('div.fi-slot.st-slot', null, this.statusEl, this.strip);
    this.vwEyes = eyeStrip('stare', 'st-ey st-vw-eyes');
    this.el = h(
      'section.fi-prof.st-prof',
      { 'aria-label': `Соперник: ${BOSS_NAME}` },
      this.pwrap,
      h('div.fi-pname.st-pname', null, h('div.st-pn', null, h('b', { text: BOSS_NAME }), h('span.st-live', { text: 'LIVE' })), this.title, this.str),
      this.slot,
      this.vw,
      this.vwEyes,
      h('div.sr-only', { 'aria-live': 'polite' }, this.live),
    );
    this.setStage(1);
    this.setViewers(STREAMER_PROFILE.viewers.start);
  }

  setStage(stage: 1 | 2) {
    this.stage = stage;
    this.el.classList.toggle('st-p2', stage === 2);
    this.title.textContent = stage === 2 ? STREAMER_PROFILE.titleCorrupt : STREAMER_PROFILE.title;
    this.str.replaceChildren(h('i'), stage === 2 ? STREAMER_PROFILE.strengthCorrupt : STREAMER_PROFILE.strength);
    this.str.title = stage === 2 ? 'Stockfish без ограничений силы' : 'Stockfish, UCI_Elo 2000';
    if (stage === 2) {
      if (this.face.state !== 'corrupt') this.face.set('stare', 'corrupt');
      this.setViewers(STREAMER_PROFILE.viewersCorrupt);
    } else if (this.face.state !== 'live') this.face.set('hype', 'live');
    this.renderStrip();
  }

  setViewers(n: number) {
    this.vw.replaceChildren(h('i'), viewersShort(n));
    this.vw.title = viewersLabel(n);
  }

  /** Steer the irises to screen point (px, py). */
  lookAt(px: number, py: number) {
    if (this.frozen) return;
    const r = this.pwrap.getBoundingClientRect();
    if (!r.width) return;
    const v = streamerLookAt(r, px, py);
    this.el.style.setProperty('--khod-look-x', v.x.toFixed(3));
    this.el.style.setProperty('--khod-look-y', v.y.toFixed(3));
  }

  /** «Кадр замер» (1.2 s): the gaze and shiver stop, a timecode badge; then `wide` for one frame (not in calm). */
  freeze(calm: boolean) {
    if (this.stage !== 2 || this.frozen) return;
    this.frozen = true;
    this.el.classList.add('st-frozen');
    if (!calm) this.frz.hidden = false;
    this.timers.push(
      window.setTimeout(() => {
        this.frozen = false;
        this.el.classList.remove('st-frozen');
        this.frz.hidden = true;
        if (!calm && this.face.state === 'corrupt' && !this.bubble) {
          const back = this.face.expr;
          this.face.set('wide');
          this.timers.push(window.setTimeout(() => this.face.state === 'corrupt' && this.face.set(back === 'wide' ? 'stare' : back), 90));
        }
      }, 1200),
    );
  }

  setStatus(text: string, thinking: boolean) {
    this.el.classList.toggle('thinking', thinking);
    if (text === this.statusText && thinking === this.thinking) return;
    this.statusText = text;
    this.thinking = thinking;
    this.statusEl.replaceChildren(thinking ? h('span.fi-dots', { 'aria-hidden': 'true' }, h('i'), h('i'), h('i')) : '', h('span', { text }));
    this.renderStrip();
  }

  private renderStrip() {
    const label = this.thinking ? STREAM_TEXT.phase2.statusThink : STREAM_TEXT.phase2.statusIdle;
    this.stripLabel.replaceChildren(label, this.thinking ? h('span.fi-dots', { 'aria-hidden': 'true' }, h('i'), h('i'), h('i')) : '');
    this.slot.classList.toggle('st-eyes-on', this.stage === 2);
  }

  /** Phase 1: typing 28 ms/char, held 2.2 s + 45 ms/char, caret. Phase 2: 70 ms/char, no caret, 3 s + 40 ms/char, gone at once. */
  say(b: StreamBubble) {
    this.clearTimers();
    this.bubble?.remove();
    const rm = reducedMotion();
    const corrupt = b.corrupt || this.stage === 2;
    const text = b.text;
    const typed = h('span.fi-typed', { 'aria-hidden': 'true' });
    const caret = h('span.fi-caret', { 'aria-hidden': 'true' });
    const el = h('div', { class: `fi-bubble st-bubble${corrupt ? ' st-b2' : ''}`, 'data-id': b.id, 'data-q': String(b.q), 'data-text': text, title: 'Скрыть' }, typed);
    el.addEventListener('click', () => this.hideBubble(true));
    this.bubble = el;
    this.slot.classList.add('has-bubble');
    this.slot.append(el);
    this.face.set(b.expr, corrupt ? 'corrupt' : 'live');
    const hold = corrupt ? 3000 + 40 * text.length : 2200 + 45 * text.length;
    const done = () => {
      typed.textContent = text;
      caret.remove();
      this.live.textContent = text;
      this.timers.push(window.setTimeout(() => this.hideBubble(corrupt), hold));
    };
    if (rm) {
      el.classList.add('still');
      done();
      return;
    }
    if (!corrupt) el.append(caret);
    const per = corrupt ? 70 : Math.min(28, 1400 / Math.max(1, text.length));
    const t0 = performance.now();
    const tick = () => {
      if (this.bubble !== el) return;
      const n = Math.min(text.length, Math.floor((performance.now() - t0) / per) + 1);
      typed.textContent = text.slice(0, n);
      if (n >= text.length) done();
      else this.timers.push(window.setTimeout(tick, per));
    };
    tick();
  }

  /** The escalating blunder: the line breaks off at «—» (the transition takes over). */
  cutOff() {
    const el = this.bubble;
    if (!el) return;
    this.clearTimers();
    el.dataset.cut = '1';
    const typed = el.querySelector('.fi-typed');
    el.querySelector('.fi-caret')?.remove();
    const full = el.dataset.text ?? '';
    const shown = typed?.textContent ?? '';
    if (typed && shown.length < full.length && !/—$/.test(shown)) typed.textContent = shown.replace(/\s+$/, '') + '—';
  }

  /** the line being said (a line cut off by the switch no longer counts) */
  currentText(): string | null {
    return this.bubble && !this.bubble.dataset.cut ? (this.bubble.dataset.text ?? null) : null;
  }

  hideBubble(now = false) {
    const el = this.bubble;
    if (!el) return;
    this.bubble = null;
    this.clearTimers();
    const finish = () => {
      el.remove();
      if (!this.bubble) this.slot.classList.remove('has-bubble');
    };
    if (now || reducedMotion() || this.stage === 2) finish();
    else {
      el.classList.add('leaving');
      this.timers.push(window.setTimeout(finish, 200));
    }
    this.timers.push(window.setTimeout(() => !this.bubble && this.face.set(this.stage === 2 ? 'stare' : 'hype', this.stage === 2 ? 'corrupt' : 'live'), now ? 600 : 800));
  }

  private clearTimers() {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    if (this.frozen) {
      this.frozen = false;
      this.el.classList.remove('st-frozen');
      this.frz.hidden = true;
    }
  }

  reset() {
    this.hideBubble(true);
    this.clearTimers();
    this.face.set(this.stage === 2 ? 'stare' : 'hype', this.stage === 2 ? 'corrupt' : 'live');
  }

  private openInfo() {
    this.dlg?.remove();
    const d = h('dialog.dlg.fi-info', { 'aria-label': BOSS_NAME });
    const close = h('button.btn-ghost.btn-icon', { type: 'button', 'aria-label': 'Закрыть', title: 'Закрыть', text: '✕', onclick: () => d.close() });
    d.addEventListener('click', (e) => e.target === d && d.close());
    const p2 = this.stage === 2;
    d.append(
      h('div.dlg-head', null, h('h2', { text: BOSS_NAME }), close),
      h(
        'div.dlg-body.fi-info-body',
        null,
        streamFace(p2 ? 'corrupt' : 'live', p2 ? 'stare' : 'hype', { badges: false }, 'fi-info-fp'),
        h('p.fi-title', { text: p2 ? STREAMER_PROFILE.titleCorrupt : STREAMER_PROFILE.title }),
        h('span.fi-str.st-str', null, h('i'), p2 ? STREAMER_PROFILE.strengthCorrupt : STREAMER_PROFILE.strength),
        h('p', { text: p2 ? STREAMER_PROFILE.lineCorrupt : STREAMER_PROFILE.line }),
        h('p', { text: 'Пока команда не зевает — Stockfish с силой около 2000. После первого зевка — полная сила. Ходы команды — строго по очереди.' }),
        h('p.fi-disc', { text: STREAMER_PROFILE.disclaimer }),
      ),
    );
    document.body.append(d);
    this.dlg = d;
    d.showModal();
  }
}

// ---------------------------------------------------------------- chat

/** Chat panel (desktop, first in the side column) + ticker (phone, under the profile). */
export class StreamChat {
  readonly panel: HTMLElement;
  readonly ticker: HTMLElement;
  private list = h('div.st-clist', { role: 'log', 'aria-label': 'Сообщения чата' });
  private sub = h('span.st-csub', { text: '· эфир' });
  private vw = h('span.st-vw');
  private tickMsg = h('span.st-tmsg');
  private stage: 1 | 2 = 1;
  constructor() {
    this.panel = h('section.panel.st-chat', { 'aria-label': 'Чат эфира' }, h('div.st-chead', null, h('b', { text: STREAM_TEXT.phase2.chatTitle }), this.sub, this.vw), this.list);
    this.ticker = h('div.st-ticker', { 'aria-hidden': 'true' }, h('span.st-ct', { text: 'Чат' }), this.tickMsg);
    this.setViewers(STREAMER_PROFILE.viewers.start);
  }
  setStage(stage: 1 | 2) {
    this.stage = stage;
    this.sub.textContent = stage === 2 ? '· тишина' : '· эфир';
    if (stage === 2) this.setViewers(1);
  }
  setViewers(n: number) {
    this.vw.replaceChildren(h('i'), viewersLabel(n));
  }
  private row(m: ChatMsg, fresh: boolean) {
    const corrupt = this.stage === 2 || m.user === CORRUPT_CHAT_USER;
    const nick = h('b', { text: m.user });
    if (!corrupt) nick.style.color = nickColor(m.user, isDark());
    return h('div', { class: `st-cm${fresh && !reducedMotion() ? ' new' : ''}${corrupt ? ' z' : ''}`, 'data-id': m.id }, nick, h('span', { text: m.text }));
  }
  push(m: ChatMsg) {
    this.list.append(this.row(m, true));
    while (this.list.childElementCount > 7) this.list.firstElementChild!.remove();
    this.tickMsg.replaceChildren(this.row(m, true));
  }
  clear() {
    this.list.replaceChildren();
    this.tickMsg.replaceChildren();
  }
  lastId(): string | null {
    return (this.list.lastElementChild as HTMLElement | null)?.dataset.id ?? null;
  }
}

// ---------------------------------------------------------------- phase-2 overlay

let fxEl: HTMLElement | null = null;
/** Phase 2 look: `html.hz` (+ `.calm`), the fixed vignette / grain / scanlines / band / dip overlay. */
export function setHorror(on: boolean, calm: boolean) {
  const root = document.documentElement;
  root.classList.toggle('hz', on);
  root.classList.toggle('calm', on && calm);
  if (on && !fxEl) {
    fxEl = h('div.hz-fx', { 'aria-hidden': 'true' }, h('div.hz-vig'), h('div.hz-band'), h('div.hz-grain'), h('div.hz-scan'), h('div.hz-dip'));
    fxEl.style.setProperty('--noise', `url("${NOISE}")`);
    document.body.append(fxEl);
  } else if (!on && fxEl) {
    fxEl.remove();
    fxEl = null;
  }
}
/** The relief after a phase-2 win: the dark theme fades out over 600 ms. */
export function releaseHorror() {
  const root = document.documentElement;
  if (!root.classList.contains('hz')) return;
  root.classList.add('hz-out');
  window.setTimeout(() => {
    root.classList.remove('hz-out');
    setHorror(false, false);
  }, reducedMotion() ? 0 : 600);
}

// ---------------------------------------------------------------- warning

/** «Перед эфиром»: resolves 'go' (with the calm choice) or 'back'. The toggle defaults to prefers-reduced-motion. */
export function streamWarning(calm0: boolean): Promise<{ go: boolean; calm: boolean }> {
  return new Promise((resolve) => {
    const W = STREAM_TEXT.warning;
    let calm = calm0;
    const sw = h('button.st-switch', { type: 'button', role: 'switch', 'aria-checked': String(calm), 'aria-label': W.toggle, 'data-act': 'calm' });
    const flip = () => {
      calm = !calm;
      sw.setAttribute('aria-checked', String(calm));
    };
    sw.addEventListener('click', flip);
    const d = h('dialog.dlg.st-warn', { 'aria-labelledby': 'st-warn-t', 'data-dialog': 'stream-warning' });
    let done = false;
    const finish = (go: boolean) => {
      if (done) return;
      done = true;
      d.close();
      d.remove();
      resolve({ go, calm });
    };
    const back = h('button.btn-ghost', { type: 'button', 'data-act': 'warn-back', text: W.back, onclick: () => finish(false) });
    const go = h('button.btn-primary.st-btn', { type: 'button', 'data-act': 'warn-go', text: W.go, onclick: () => finish(true) });
    d.addEventListener('cancel', (e) => {
      e.preventDefault();
      finish(false);
    });
    d.append(
      h('div.st-wtop', null, streamFace('live', 'shocked', { small: true }), h('h2', { id: 'st-warn-t', text: W.title })),
      h('p.st-lead', { text: W.body }),
      h('p', { text: W.detail }),
      h('label.st-tgl', null, h('b', { text: W.toggle }), sw, h('small', { text: W.toggleHint })),
      h('div.st-wacts', null, back, go),
    );
    document.body.append(d);
    d.showModal();
    go.focus();
  });
}

// ---------------------------------------------------------------- transition (2.5 s)

export const TRANS_MS = 2500;

/**
 * «Сигнал потерян»: tear (0.35–0.55, bands change every 100 ms), static + «СИГНАЛ ПОТЕРЯН» (0.55–1.15), black
 * «СТРИМ ПРЕРВАН» / «ЗРИТЕЛЕЙ: 0 → 1» (1.15–1.75), the eyes rise (1.75–2.15) and dissolve into the dark game
 * (2.15–2.5, `onDark` at 2.15). Calm: a smooth fade to black with static text, eyes by opacity only. Input is
 * blocked (the overlay takes pointer events) for the whole 2.5 s.
 */
export class Transition {
  readonly el: HTMLElement;
  private raf = 0;
  private t0 = 0;
  private done = false;
  private fired = new Set<string>();
  private $: Record<string, HTMLElement> = {};
  private o: { calm: boolean; game: HTMLElement; profile: StreamProfile; onDark: () => void; onDone: () => void; startAt?: number };
  constructor(o: { calm: boolean; game: HTMLElement; profile: StreamProfile; onDark: () => void; onDone: () => void; startAt?: number }) {
    this.o = o;
    const $ = this.$;
    $.tear = h('div.tr-tear');
    $.nz = h('div.nz');
    $.trk = h('div.trk');
    $.static = h('div.tr-static', null, $.nz, $.trk, h('div.vhs', null, h('span.tc', { text: STREAM_TEXT.transition.timecode }), h('span.ch', { text: 'КАНАЛ 00' }), h('div', null, h('b', { text: STREAM_TEXT.transition.cut }), h('span', { text: STREAM_TEXT.transition.reconnect }))));
    $.v = h('span', { text: STREAM_TEXT.transition.viewers0 });
    $.msg = h('div.msg', null, h('b', { text: STREAM_TEXT.transition.interrupted }), $.v);
    $.black = h('div.tr-black', null, $.msg);
    $.ey = eyeStrip('stare', 'ey');
    $.ey.style.setProperty('--khod-look-x', '0');
    $.ey.style.setProperty('--khod-look-y', '0.05');
    $.eyes = h('div.tr-eyes', null, $.ey);
    this.el = h('div', { class: `st-trans${o.calm ? ' calm' : ''}`, 'data-trans': '1', 'aria-hidden': 'true' }, $.tear, $.static, $.black, $.eyes);
    this.el.style.setProperty('--noise', `url("${NOISE}")`);
  }
  get running() {
    return !this.done;
  }
  start() {
    document.body.append(this.el);
    document.body.classList.add('st-trans-on');
    this.t0 = performance.now() - (this.o.startAt ?? 0);
    const loop = () => {
      if (this.done) return;
      const t = (performance.now() - this.t0) / 1000;
      this.render(Math.min(t, 2.5));
      if (t >= 2.5) return this.finish();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }
  private once(k: string, fn: () => void) {
    if (this.fired.has(k)) return;
    this.fired.add(k);
    fn();
  }
  private render(t: number) {
    const { calm, game, profile } = this.o;
    const $ = this.$;
    // 0.35: the phase-1 sound breaks off, glitch
    if (t >= 0.35) this.once('glitch', () => !calm && hsfx('glitch'));
    if (t >= 0.55) this.once('lost', () => hsfx('signalLost'));
    if (t >= 1.75) this.once('drone', () => setDrone(true, 2.5));
    if (t >= 2.15) this.once('dark', () => this.o.onDark());
    // tear 0.35–0.55
    const tearOn = !calm && t >= 0.35 && t < 0.55;
    $.tear.style.opacity = tearOn ? '1' : '0';
    if (tearOn) {
      const k = Math.floor((t - 0.35) / 0.1) * 2;
      if ($.tear.dataset.k !== String(k)) {
        $.tear.dataset.k = String(k);
        $.tear.replaceChildren(
          ...[[12 + k * 9, 6], [41 - k * 3, 2], [63 + k * 4, 9], [88 - k * 6, 3]].map(([y, hh], i) => {
            const b = h('i');
            b.style.cssText = `top:${y}%;height:${hh}%;transform:translateX(${(i % 2 ? -1 : 1) * (12 + k * 7)}px)`;
            return b;
          }),
        );
        game.style.filter = `saturate(${0.5 - k * 0.1}) contrast(1.25)`;
        game.style.transform = `translateX(${(k % 2 ? -1 : 1) * 3}px)`;
        if (k >= 2) this.once('wide', () => profile.face.set('wide', 'corrupt'));
      }
    } else if (game.style.filter) {
      game.style.filter = '';
      game.style.transform = '';
    }
    // static 0.55–1.15 (calm: fade to black 0.40–0.80 with the static text)
    const st = $.static;
    if (calm) {
      st.classList.add('calm');
      st.style.opacity = t >= 0.4 && t < 1.2 ? String(easeOut(prog(t, 0.4, 0.8))) : '0';
    } else {
      st.style.opacity = t >= 0.55 && t < 1.15 ? '1' : '0';
      $.trk.style.top = -25 + ((t - 0.55) / 0.6) * 130 + '%';
      $.nz.style.transform = `translate(${(Math.floor(t * 12) % 4) * -13}px, ${(Math.floor(t * 12) % 3) * 9}px)`;
    }
    // black 1.15–2.5
    const eOut = prog(t, 2.15, 2.5);
    const blackOn = t >= (calm ? 1.2 : 1.15);
    $.black.style.opacity = blackOn ? String(t >= 2.15 ? 1 - eOut : 1) : '0';
    $.msg.style.opacity = String(t < 1.75 ? 1 : 1 - easeOut(prog(t, 1.75, 1.95)));
    $.v.textContent = t < 1.55 ? STREAM_TEXT.transition.viewers0 : STREAM_TEXT.transition.viewers1;
    // eyes 1.75–2.15 in, 2.15–2.5 out
    const eIn = easeOut(prog(t, 1.75, 2.15));
    $.eyes.style.opacity = t < 1.75 ? '0' : String(eIn * (1 - eOut) * 0.92);
    $.ey.style.transform = calm ? '' : `scale(${1.05 - 0.05 * eIn})`;
  }
  private finish() {
    if (this.done) return;
    this.destroy();
    this.o.onDone();
  }
  /** Jump to the end (navigation away / game over during the transition). */
  destroy() {
    if (this.done) return;
    this.done = true;
    cancelAnimationFrame(this.raf);
    this.o.game.style.filter = '';
    this.o.game.style.transform = '';
    if (!this.fired.has('dark')) {
      this.fired.add('dark');
      this.o.onDark();
    }
    document.body.classList.remove('st-trans-on');
    this.el.remove();
  }
}

// ---------------------------------------------------------------- cutscene (7.9 s)

export const ST_CUT = { fadeIn: [0, 0.4], onair: 0.4, soon: [0.4, 1.2], count: [1.2, 2.1], burst: [2.1, 2.7], third: [2.6, 3.0], greet: [3.0, 4.9], laugh: 4.2, guests: [4.6, 5.1], dare: [5.4, 6.4], hint: 6.6, flash: [7.2, 7.28], out: [7.3, 7.9], END: 7.9 } as const;
const CHAT_TIMES = [1.25, 1.55, 1.85, 2.15, 2.9, 3.4, 5.0, 5.25, 5.5, 5.75, 6.0];
const FOCUSABLE = 'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

export interface StreamCutsceneOpts {
  team: { name: string; me: boolean }[];
  rematch?: boolean;
  /** «Без мерцания» / reduced motion: the static card */
  calm: boolean;
  target?: () => HTMLElement | null;
  focusAfter?: () => HTMLElement | null;
  onDone: (skipped: boolean) => void;
}

/** «ИДЁТ ЭФИР»: the stream frame + chat column; the streamer bursts in, greets the guests by name; one 80 ms hint frame. */
export class StreamCutscene {
  readonly el: HTMLElement;
  private o: StreamCutsceneOpts;
  private t0 = 0;
  private raf = 0;
  private finished = false;
  private skipped = false;
  private outAt: number | null = null;
  private outDur = 600;
  private static_: boolean;
  private countdown = 6;
  private greet: string;
  private dare = STREAM_TEXT.cutscene.dare;
  private chat: ChatMsg[];
  private $: Record<string, HTMLElement> = {};
  private flashSeen = false;
  private shownChat = -1;
  private onKey = (e: KeyboardEvent) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      const list = [...this.el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.isConnected && x.getClientRects().length > 0);
      if (!list.length) return this.el.focus({ preventScroll: true });
      const i = list.indexOf(document.activeElement as HTMLElement);
      const next = i < 0 ? list[e.shiftKey ? list.length - 1 : 0] : list[(i + (e.shiftKey ? -1 : 1) + list.length) % list.length];
      next.focus({ preventScroll: true });
      return;
    }
    if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      e.stopPropagation();
      this.skip();
    }
  };

  constructor(o: StreamCutsceneOpts) {
    this.o = o;
    this.static_ = o.calm || reducedMotion();
    const names = { a: o.team[0]?.name ?? 'Игрок 1', b: o.team[1]?.name ?? 'Игрок 2' };
    this.greet = fillStreamLine(STREAM_TEXT.cutscene.greeting, names);
    const cut = (s: string) => (s.length > 12 ? s.slice(0, 11) + '…' : s);
    const u = (i: number) => STREAM_CHAT.start[i] ?? STREAM_CHAT.start[0];
    const mk = (user: string, text: string, id: string): ChatMsg => ({ id, user, text });
    this.chat = [
      u(0), u(1), u(2), u(3), u(4), u(5),
      mk('kotik_e4', `${cut(names.a).toUpperCase()} ВПЕРЁД`, 'cut-1'),
      mk('mat_v_dva', `${cut(names.b)}, не зевай`, 'cut-2'),
      mk('ферзь_в_тапках', 'GG заранее', 'cut-3'),
      mk('cheburek_c5', 'ставлю на гостей', 'cut-4'),
      mk('zugzwang_99', `ставлю на ${BOSS_NAME}`, 'cut-5'),
    ];
    const $ = this.$;
    $.onair = h('div.onair', null, h('i'), STREAM_TEXT.cutscene.onAir);
    $.camA = streamFace('live', 'hype', { bare: true });
    $.camB = streamFace('live', 'laugh', { bare: true });
    $.camS = streamFace('live', 'smug', { bare: true });
    $.camZ = streamFace('corrupt', 'stare', { bare: true, glitch: false });
    for (const k of ['camB', 'camS', 'camZ']) $[k].style.opacity = '0';
    $.cam = h('div.cam', null, $.camA, $.camB, $.camS, $.camZ);
    $.count = h('span', { text: '0' });
    $.sbar = h('i');
    $.soon = h('div.soon', null, h('b', { text: STREAM_TEXT.cutscene.soon }), h('div.bar', null, $.sbar), h('small', { text: 'Подключаем гостей…' }));
    $.say = h('div.say', { 'data-greet': this.greet });
    $.guests = h('div.guests');
    o.team.forEach((m) => $.guests.append(h('span.guest', null, teamAvatar(m.name, m.me), m.me ? 'Вы' : m.name, h('small', { text: STREAM_TEXT.cutscene.guest }))));
    $.third = h('div.third', null, h('b', { text: BOSS_NAME }), h('span', { text: 'шахматный стример' }));
    const shelf = h('div.shelf', null, ...['bN', 'wQ', 'bR'].map((c, i) => {
      const img = h('img', { src: pieceUrl(c), alt: '' });
      img.style.left = `${6 + i * 32}%`;
      return img;
    }));
    $.video = h(
      'div.video',
      null,
      h('div.room', null, h('div.led2'), h('div.led'), h('div.ring'), shelf, h('div.poster')),
      $.cam,
      h('div.vb.lv', null, h('i'), 'LIVE'),
      h('div.vb.cnt', { html: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 10Q10 2 18 10Q10 18 2 10z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="10" cy="10" r="2.6" fill="currentColor"/></svg>' }, $.count),
      $.third,
      $.say,
      $.guests,
      $.soon,
      h('div.vscan'),
    );
    $.cvw = h('span');
    $.clist = h('div.st-clist');
    $.chatcol = h('div.chatcol', null, h('div.st-chead', null, h('b', { text: 'Чат' }), $.cvw), $.clist);
    $.inner = h('div.st6-in', null, $.video, $.chatcol);
    $.skip = h('button.skip', { type: 'button', 'aria-label': 'Пропустить вступление' }, STREAM_TEXT.cutscene.skip, h('kbd', { text: 'Esc' }));
    $.skip.addEventListener('click', (e) => {
      e.stopPropagation();
      this.skip();
    });
    $.start = h('button.btn-primary.btn-big.startbtn.st-btn', { type: 'button', onclick: (e: Event) => (e.stopPropagation(), this.skip()) });
    $.disc = h('div.sdisc', { text: STREAMER_PROFILE.disclaimer });
    $.fade = h('div.fade');
    $.rcard = h('div.st-rcard', null, streamFace('live', 'hype', { badges: false }), h('b', { text: 'Реванш? Чат, второй раунд!' }));
    this.el = h(
      'div',
      { class: `st6${this.static_ ? ' static' : ''}${o.rematch ? ' rematch' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': o.rematch ? `Реванш: ${BOSS_NAME}` : `Вступление: ${BOSS_NAME}`, tabindex: '-1', 'data-cut': 'stream' },
      $.onair,
      o.rematch ? $.rcard : $.inner,
      o.rematch || this.static_ ? null : $.skip,
      this.static_ && !o.rematch ? $.start : null,
      this.static_ && !o.rematch ? $.disc : null,
      $.fade,
    );
    this.el.addEventListener('click', () => {
      if (performance.now() - this.t0 > 1000) this.skip();
    });
    this.el.addEventListener('focusout', (e) => {
      if (this.finished) return;
      const to = e.relatedTarget as Node | null;
      if (!to || !this.el.contains(to)) queueMicrotask(() => !this.finished && !this.el.contains(document.activeElement) && this.focusInside());
    });
  }

  private focusInside() {
    const t = this.o.rematch ? this.el : this.static_ ? this.$.start : this.$.skip;
    t.focus({ preventScroll: true });
  }

  get running() {
    return !this.finished;
  }
  /** Fischer API compatibility: the stream intro's lines are fixed. */
  setDare(_text: string) {}
  /** The hint frame was shown (tests). */
  get hinted() {
    return this.flashSeen;
  }

  start() {
    document.body.append(this.el);
    document.body.classList.add('fi-cut-on');
    window.addEventListener('keydown', this.onKey, true);
    this.t0 = performance.now();
    this.focusInside();
    if (this.o.rematch) {
      this.el.style.opacity = '1';
      this.raf = window.setTimeout(() => this.finish(true), 1500) as unknown as number;
      return;
    }
    if (this.static_) {
      this.render(5.2, true);
      const tick = () => {
        if (this.finished) return;
        this.$.start.textContent = `${STREAM_TEXT.cutscene.start} · ${this.countdown}`;
        if (this.countdown <= 0) return this.finish();
        this.countdown--;
        this.raf = window.setTimeout(tick, 1000) as unknown as number;
      };
      tick();
      return;
    }
    const loop = () => {
      if (this.finished) return;
      const now = performance.now();
      const t = (now - this.t0) / 1000;
      if (this.outAt === null && t >= ST_CUT.out[0]) this.beginOut(now, 600, false);
      this.render(Math.min(t, ST_CUT.out[0]), false);
      if (this.outAt !== null) {
        const o = easeOut(clamp01((now - this.outAt) / this.outDur));
        this.renderOut(o);
        if (o >= 1) return this.finish();
      }
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  skip() {
    if (this.finished) return;
    if (this.static_ || this.o.rematch) return this.finish(true);
    this.skipped = true;
    if (this.outAt === null) {
      // no hint frame on a skip
      this.render(Math.min((performance.now() - this.t0) / 1000, ST_CUT.flash[0] - 0.01), false);
      this.beginOut(performance.now(), 300, true);
    }
  }

  private beginOut(now: number, dur: number, skipped: boolean) {
    this.outAt = now;
    this.outDur = dur;
    if (!skipped) sfx('start');
  }

  private renderOut(o: number) {
    const $ = this.$;
    $.inner.style.opacity = String(1 - o);
    $.inner.style.transform = `scale(${1 - o * 0.04})`;
    $.onair.style.opacity = String(1 - o);
    $.skip.style.opacity = String(Math.min(Number($.skip.style.opacity || 1), 1 - o));
    $.fade.style.opacity = String(o * 0.4);
    this.el.style.backgroundColor = `rgba(7, 6, 13, ${1 - o})`;
  }

  private render(t: number, stat: boolean) {
    const $ = this.$;
    this.el.style.opacity = stat ? '1' : String(easeOut(prog(t, ST_CUT.fadeIn[0], ST_CUT.fadeIn[1])));
    const oa = t >= ST_CUT.onair;
    $.onair.style.opacity = oa ? '1' : '0';
    $.onair.style.setProperty('--s', String(oa ? 0.9 + 0.1 * easeOut(prog(t, 0.4, 0.6)) : 0.9));
    ($.onair.firstChild as HTMLElement).style.opacity = stat ? '1' : String(0.45 + 0.55 * (0.5 + 0.5 * Math.cos(t * Math.PI * 2)));
    $.sbar.style.width = easeOut(prog(t, 0.4, 2.0)) * 100 + '%';
    $.soon.style.clipPath = `inset(0 0 0 ${easeOut(prog(t, 2.1, 2.3)) * 100}%)`;
    if (stat) $.soon.style.display = 'none';
    const flash = !stat && !this.skipped && t >= ST_CUT.flash[0] && t < ST_CUT.flash[1];
    if (flash) this.flashSeen = true;
    const cnt = stat ? 12431 : t < 1.2 ? Math.round(easeOut(prog(t, 0.4, 1.2)) * 148) : Math.round(148 + easeOut(prog(t, ST_CUT.count[0], ST_CUT.count[1])) * (12431 - 148));
    $.count.textContent = flash ? '1' : cnt.toLocaleString('ru-RU');
    $.cvw.textContent = '· ' + (flash ? '1' : cnt.toLocaleString('ru-RU'));
    // the streamer bursts in from below with an overshoot
    const b = stat ? 1 : prog(t, ST_CUT.burst[0], ST_CUT.burst[1]);
    const y = b === 0 ? 70 : b < 0.55 ? 70 - 74 * easeOut(b / 0.55) : -4 + 4 * easeOut((b - 0.55) / 0.45);
    const rot = b === 0 ? -8 : b < 0.55 ? -8 + 10 * easeOut(b / 0.55) : 2 - 2 * easeOut((b - 0.55) / 0.45);
    $.cam.style.transform = `translateX(-50%) translateY(${y}%) rotate(${rot}deg)`;
    $.cam.style.opacity = b > 0 ? '1' : '0';
    const laugh = stat || (t >= ST_CUT.laugh && t < ST_CUT.dare[0]);
    const smug = !stat && t >= ST_CUT.dare[0];
    $.camA.style.opacity = !laugh && !smug && !flash ? '1' : '0';
    $.camB.style.opacity = laugh && !flash ? '1' : '0';
    $.camS.style.opacity = smug && !flash ? '1' : '0';
    $.camZ.style.opacity = flash ? '1' : '0';
    this.el.classList.toggle('flash', flash);
    const th = stat ? 1 : easeOut(prog(t, ST_CUT.third[0], ST_CUT.third[1]));
    $.third.style.transform = `translateX(${(th - 1) * 110}%)`;
    $.third.style.opacity = th > 0 ? '1' : '0';
    // the bubble: greeting → dare
    const g = prog(t, ST_CUT.greet[0], ST_CUT.greet[1]);
    const d = prog(t, ST_CUT.dare[0], ST_CUT.dare[1]);
    let text = '';
    let on = 0;
    let full = true;
    if (stat) {
      text = this.greet;
      on = 1;
    } else if (t >= ST_CUT.dare[0]) {
      const n = Math.round(clamp01(d / 0.8) * this.dare.length);
      text = this.dare.slice(0, n);
      on = clamp01(d * 8);
      full = n >= this.dare.length;
    } else if (t >= ST_CUT.greet[0]) {
      const n = Math.round(clamp01(g / 0.9) * this.greet.length);
      text = this.greet.slice(0, n);
      on = clamp01(g * 10);
      full = n >= this.greet.length;
    }
    $.say.style.opacity = String(on);
    $.say.style.transform = `scale(${0.92 + 0.08 * easeOut(on)})`;
    if ($.say.dataset.shown !== text + full) {
      $.say.dataset.shown = text + full;
      $.say.replaceChildren(text || ' ', full ? '' : h('span.caret'));
    }
    const gu = stat ? 1 : easeOut(prog(t, ST_CUT.guests[0], ST_CUT.guests[1]));
    $.guests.style.opacity = String(gu);
    $.guests.style.transform = `translateY(${(1 - gu) * 8}px)`;
    // chat
    const shown = stat ? 6 : CHAT_TIMES.filter((x) => t >= x).length;
    const hint = !stat && t >= ST_CUT.hint && t < ST_CUT.flash[0];
    const key = `${shown}|${hint}|${flash}`;
    if ($.clist.dataset.k !== key) {
      $.clist.dataset.k = key;
      const rows = this.chat.slice(0, shown).map((m, i) => {
        const r = h('div', { class: `st-cm${!stat && i === shown - 1 && i > this.shownChat ? ' new' : ''}${flash ? ' z' : ''}` }, h('b', { text: flash ? CORRUPT_CHAT_USER : m.user }), h('span', { text: flash ? 'он смотрит' : m.text }));
        if (!flash) (r.firstChild as HTMLElement).style.color = nickColor(m.user, true);
        return r;
      });
      if (hint) rows.push(h('div.st-cm.hint', null, h('b', { text: CORRUPT_CHAT_USER }), h('span', { text: '.' })));
      this.shownChat = shown - 1;
      $.clist.replaceChildren(...rows);
    }
    $.skip.style.opacity = String(clamp01((t - 0.4) / 0.2));
  }

  destroy() {
    if (this.finished) return;
    this.finished = true;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.raf);
    window.removeEventListener('keydown', this.onKey, true);
    document.body.classList.remove('fi-cut-on');
    const hadFocus = this.el.contains(document.activeElement);
    this.el.remove();
    if (hadFocus || document.activeElement === document.body) this.o.focusAfter?.()?.focus({ preventScroll: true });
  }

  private finish(skipped = this.skipped) {
    if (this.finished) return;
    this.destroy();
    this.o.onDone(skipped);
  }
}

// ---------------------------------------------------------------- end cards

export interface StreamEndOpts extends EndCardOpts {
  stage: 1 | 2;
  /** phase 1 win: three chat chips */
  chips?: ChatMsg[];
  /** phase 2 loss: the corrupt chat lines instead of a quote */
  zchat?: boolean;
}

export function streamConfetti(): HTMLElement {
  const el = confetti();
  const cols = ['#ff3d6e', '#3df0b0', '#6a4cff', '#ff8a2a', '#ffd34d'];
  [...el.children].forEach((c, i) => ((c as HTMLElement).style.background = cols[i % cols.length]));
  return el;
}

export function streamEndOverlay(o: StreamEndOpts): HTMLElement {
  const p2 = o.stage === 2;
  const face = p2
    ? o.kind === 'win'
      ? streamFace('live', 'hype', { badges: false }, 'fi-end-fp st-restored')
      : streamFace('corrupt', o.kind === 'loss' ? 'wide' : 'stare', { badges: false, glitch: false }, `fi-end-fp${o.kind === 'loss' ? ' st-big2' : ''}`)
    : streamFace('live', o.kind === 'win' ? 'shocked' : 'laugh', { badges: false }, 'fi-end-fp');
  if (p2 && o.kind === 'loss') {
    face.style.setProperty('--khod-look-x', '0');
    face.style.setProperty('--khod-look-y', '0');
  }
  const btns: HTMLElement[] = [];
  if (o.rematch) {
    const r = h('button', { type: 'button', class: p2 ? 'st-calm-btn' : 'st-btn', 'data-act': 'rematch', text: o.rematch.label });
    (r as HTMLButtonElement).disabled = o.rematch.disabled;
    r.addEventListener('click', o.rematch.onClick);
    btns.push(r);
  }
  btns.push(h('button', { type: 'button', 'data-act': 'review', text: 'Разобрать партию', onclick: o.onReview }));
  btns.push(h('button', { type: 'button', 'data-act': 'menu', text: 'В меню', onclick: o.onMenu }));
  const card = h(
    'div',
    { class: `fi-end-card st-end-card ${p2 ? 'e2' : 'e1'}`, role: 'dialog', 'aria-label': o.title },
    face,
    h('div.eyebrow', { text: o.eyebrow }),
    h('h2', { text: o.title }),
    h('p', { text: o.text }),
    !p2 && o.kind === 'win' && o.chips?.length ? h('div.st-gg', null, ...o.chips.map((c) => h('span', null, h('b', { text: c.user }), c.text))) : null,
    o.zchat
      ? h('div.st-zchat', null, ...[0, 1, 2].flatMap((i) => [h('b', { text: CORRUPT_CHAT_USER }), ` ${i < 2 ? 'спасибо что остались' : '.'}`, i < 2 ? h('br') : '']))
      : o.said
        ? h('div.fi-said', { text: o.said })
        : null,
    o.rematch?.note ? h('p.fi-note', { text: o.rematch.note }) : null,
    h('div.fi-acts', null, ...btns),
    p2 && o.kind !== 'draw' ? h('p.st-note', { text: STREAM_TEXT.end.restoredNote }) : null,
  );
  card.addEventListener('click', (e) => e.stopPropagation());
  const over = h(
    'div',
    { class: `fi-end fi-end-${o.kind} st-end st-end${o.stage}`, 'data-end': o.kind, 'data-stage': String(o.stage), title: 'Посмотреть доску' },
    !p2 && o.kind === 'win' && !reducedMotion() ? streamConfetti() : null,
    card,
  );
  over.addEventListener('click', () => o.onLook());
  return over;
}

/** Phase-2 win: the CRT switch-off (450 ms: collapse to a line, then a dot) before the card; «Без мерцания» (`calm`)
 * or reduced motion — the calm fade. */
export function crtOff(host: HTMLElement, calm = false): Promise<void> {
  return new Promise((resolve) => {
    const el = h('div.st-crt', { 'aria-hidden': 'true' }, h('i'));
    if (calm || reducedMotion()) el.classList.add('calm');
    host.append(el);
    window.setTimeout(() => {
      el.remove();
      resolve();
    }, 460);
  });
}

/** Phase-2 corrupt chat line `n` (in order). */
export { corruptChat, ROOK_SHOUT };
export type { LiveExpression };
