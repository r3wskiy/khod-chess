/**
 * «Вдвоём против Фишера» — UI parts (DESIGN.md «Раунд 5»): live portrait with expression cross-fade, the
 * mini-profile (always above the board) with the speech bubble, team card, turn pill, end card + confetti and the
 * intro cutscene. Every portrait is a fresh `fischerPortrait()` call (unique clipPath ids).
 */
import { FISCHER_CUTSCENE_QUOTE_ID, FISCHER_PROFILE, fischerPortrait, type FischerExpression } from '../../design/fischer.ts';
import { pieceUrl } from '../../design/pieces.ts';
import { quoteById, quoteCite, type ResolvedTaunt } from '../core/fischer-lines.ts';
import { h } from './dom.ts';
import { avatar } from './widgets.ts';
import './fischer.css';

export const reducedMotion = () => {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
};

/** A static portrait (new SVG, unique ids). */
export function portrait(expr: FischerExpression = 'neutral', small = false, cls = ''): HTMLSpanElement {
  return h('span', { class: `fp${cls ? ' ' + cls : ''}`, 'aria-hidden': 'true', html: fischerPortrait(expr, { small }) });
}

/** Portrait whose expression changes with a 120 ms cross-fade of two layers (the silhouette never moves). */
export class LivePortrait {
  readonly el: HTMLSpanElement;
  expr: FischerExpression;
  private small: boolean;
  constructor(expr: FischerExpression = 'neutral', small = false) {
    this.expr = expr;
    this.small = small;
    this.el = h('span.fp-live', { 'data-expr': expr, role: 'img', 'aria-label': 'Бобби Фишер (иллюстрация)' }, portrait(expr, small));
  }
  set(expr: FischerExpression) {
    if (expr === this.expr) return;
    this.expr = expr;
    this.el.dataset.expr = expr;
    const next = portrait(expr, this.small);
    const old = [...this.el.children] as HTMLElement[];
    if (reducedMotion()) {
      this.el.replaceChildren(next);
      return;
    }
    next.classList.add('out');
    this.el.append(next);
    requestAnimationFrame(() => {
      next.classList.remove('out');
      for (const o of old) o.classList.add('out');
      setTimeout(() => old.forEach((o) => o.remove()), 160);
    });
  }
}

// ---------------------------------------------------------------- mini-profile + bubble

export interface BubbleData extends ResolvedTaunt {
  id: string;
  q: number;
}

/**
 * The boss mini-profile: desktop — a bar above the board (portrait 64 · name/title/strength · bubble slot ·
 * disclaimer); phone — a 60px strip above the board, the bubble overlays the board's top edge.
 */
export class BossProfile {
  readonly el: HTMLElement;
  readonly face = new LivePortrait('neutral');
  readonly pwrap: HTMLButtonElement;
  private slot: HTMLElement;
  private statusEl = h('div.fi-idle');
  private live = h('span.sr-only');
  private bubble: HTMLElement | null = null;
  private timers: number[] = [];
  private statusText = '';
  private thinking = false;
  private dlg: HTMLDialogElement | null = null;

  constructor() {
    this.pwrap = h('button.fi-pwrap', { type: 'button', title: 'О персонаже', 'aria-label': 'Бобби Фишер — о персонаже' }, this.face.el, h('span.fi-ring', { 'aria-hidden': 'true' }));
    this.pwrap.addEventListener('click', () => this.openInfo());
    this.slot = h('div.fi-slot', null, this.statusEl);
    const live = h('div.sr-only', { 'aria-live': 'polite' }, this.live);
    this.el = h(
      'section.fi-prof',
      { 'aria-label': 'Соперник: Бобби Фишер' },
      this.pwrap,
      h(
        'div.fi-pname',
        null,
        h('b', { text: FISCHER_PROFILE.name }),
        h('span.fi-title', { text: FISCHER_PROFILE.title }),
        h('span.fi-str', { title: 'Stockfish без ограничений силы' }, h('i'), FISCHER_PROFILE.strength),
      ),
      this.slot,
      h('span.fi-str.fi-str-m', { title: 'Stockfish без ограничений силы' }, h('i'), 'Сила: макс.'),
      h('p.fi-disc', { text: FISCHER_PROFILE.disclaimer }),
      live,
    );
  }

  /** Status line shown while there is no bubble («Ждёт хода Ани», «Фишер думает» …). */
  setStatus(text: string, thinking: boolean) {
    this.el.classList.toggle('thinking', thinking);
    if (text === this.statusText && thinking === this.thinking) return;
    this.statusText = text;
    this.thinking = thinking;
    this.statusEl.replaceChildren(thinking ? h('span.fi-dots', { 'aria-hidden': 'true' }, h('i'), h('i'), h('i')) : '', h('span', { text }));
  }

  /** Show a line: expression changes as the bubble appears, typing 28 ms/char (≤ 1.4 s), held 2.2 s + 45 ms/char. */
  say(b: BubbleData) {
    this.clearTimers();
    this.bubble?.remove();
    const rm = reducedMotion();
    const text = b.quote ? `«${b.text}»` : b.text;
    const typed = h('span.fi-typed', { 'aria-hidden': 'true' });
    const caret = h('span.fi-caret', { 'aria-hidden': 'true' });
    const el = h('div', { class: `fi-bubble${b.quote ? ' quote' : ''}`, 'data-id': b.id, 'data-q': String(b.q), 'data-text': text, title: 'Скрыть' }, typed);
    el.addEventListener('click', () => this.hideBubble(true));
    this.bubble = el;
    this.slot.classList.add('has-bubble');
    this.slot.append(el);
    this.face.set(b.expr);
    const done = () => {
      typed.textContent = text;
      caret.remove();
      if (b.quote) el.append(h('span.src', { text: b.cite }));
      this.live.textContent = b.quote ? `${text} ${b.cite}` : text;
      this.timers.push(window.setTimeout(() => this.hideBubble(), 2200 + 45 * text.length));
    };
    if (rm) {
      el.classList.add('still');
      done();
      return;
    }
    el.append(caret);
    const per = Math.min(28, 1400 / Math.max(1, text.length));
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

  /** The current bubble (tests / end card). */
  currentText(): string | null {
    return this.bubble?.dataset.text ?? null;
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
    if (now || reducedMotion()) finish();
    else {
      el.classList.add('leaving');
      this.timers.push(window.setTimeout(finish, 200));
    }
    this.timers.push(window.setTimeout(() => !this.bubble && this.face.set('neutral'), now ? 600 : 800));
  }

  private clearTimers() {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  reset() {
    this.hideBubble(true);
    this.clearTimers();
    this.face.set('neutral');
  }

  /** «ⓘ» sheet: portrait 120, title, strength, the persona line, disclaimer. */
  private openInfo() {
    if (!this.dlg) {
      const d = h('dialog.dlg.fi-info', { 'aria-label': FISCHER_PROFILE.name });
      const close = h('button.btn-ghost.btn-icon', { type: 'button', 'aria-label': 'Закрыть', title: 'Закрыть', text: '✕', onclick: () => d.close() });
      d.addEventListener('click', (e) => e.target === d && d.close());
      d.append(
        h('div.dlg-head', null, h('h2', { text: FISCHER_PROFILE.name }), close),
        h(
          'div.dlg-body.fi-info-body',
          null,
          portrait('neutral', false, 'fi-info-fp'),
          h('p.fi-title', { text: FISCHER_PROFILE.title }),
          h('span.fi-str', null, h('i'), FISCHER_PROFILE.strength),
          h('p', { text: FISCHER_PROFILE.line }),
          h('p', { text: 'Играет Stockfish на полной силе. Ходы команды — строго по очереди, подсказок и отмены нет.' }),
          h('p.fi-disc', { text: FISCHER_PROFILE.disclaimer }),
        ),
      );
      document.body.append(d);
      this.dlg = d;
    }
    this.dlg.showModal();
  }
}

// ---------------------------------------------------------------- team

export interface Mate {
  key: string;
  name: string;
  me: boolean;
  /** avatar colour (partner) */
  sub: string;
  on: boolean;
  /** active, but not this client's own tile (partner) */
  other: boolean;
  dot?: 'online' | 'waiting' | 'offline' | null;
}

export function teamAvatar(name: string, me: boolean, dot?: 'online' | 'waiting' | 'offline' | null) {
  return me ? avatar('', { me: true, dot }) : avatar(name || '?', { dot });
}

/** The team card: «Команда · белые» + order, two tiles. */
export function teamCard(colorWord: string, order: { name: string; me: boolean }[], mates: Mate[]): HTMLElement {
  const ord = h('span.fi-order');
  order.forEach((o, i) => {
    const dot = teamAvatar(o.name, o.me);
    ord.append(h('i', { style: `background:${dot.style.background || 'var(--accent)'}` }), o.me ? 'Вы' : o.name, i < order.length - 1 ? ' → ' : ' → …');
  });
  return h(
    'section.panel.fi-team',
    { 'aria-label': 'Команда' },
    h('div.fi-team-top', null, h('span', { text: `Команда · ${colorWord}` }), ord),
    h(
      'div.fi-mates',
      null,
      ...mates.map((m) => {
        const av = teamAvatar(m.name, m.me, m.dot);
        const tile = h('div', { class: `fi-mate${m.on ? ' on' : ''}${m.other ? ' other' : ''}`, 'data-mate': m.key }, av, h('div.fi-nm', null, h('b', { text: m.me ? 'Вы' : m.name }), h('span', { text: m.sub })));
        if (!m.me) tile.style.setProperty('--mate-c', av.style.background);
        return tile;
      }),
    ),
  );
}

// ---------------------------------------------------------------- end card

export function confetti(): HTMLElement {
  const cols = ['#c9a24a', '#e8d29a', '#3fbf8a', '#ece8df', '#a8434a'];
  const el = h('div.fi-confetti', { 'aria-hidden': 'true' });
  for (let i = 0; i < 28; i++) {
    const c = h('i');
    c.style.cssText = `left:${(i * 37) % 100}%;background:${cols[i % 5]};animation-delay:${(i % 7) * 90}ms;--fall:${380 + ((i * 53) % 260)}px;--rot:${i % 2 ? '' : '-'}${200 + i * 17}deg;width:${6 + (i % 3) * 2}px;height:${8 + (i % 4) * 2}px`;
    el.append(c);
  }
  return el;
}

export interface EndCardOpts {
  kind: 'win' | 'loss' | 'draw';
  eyebrow: string;
  title: string;
  text: string;
  said: string | null;
  rematch: { label: string; disabled: boolean; note?: string | null; onClick: () => void } | null;
  onReview: () => void;
  onMenu: () => void;
  onLook: () => void;
  /** the first build of this game's card (not a rebuild): entry effects may play */
  fresh?: boolean;
}

export function endOverlay(o: EndCardOpts): HTMLElement {
  const expr: FischerExpression = o.kind === 'win' ? 'stunned' : o.kind === 'loss' ? 'smug' : 'annoyed';
  const btns: HTMLElement[] = [];
  if (o.rematch) {
    const r = h('button', { type: 'button', class: o.kind === 'win' ? 'fi-gold' : 'btn-primary', 'data-act': 'rematch', text: o.rematch.label });
    r.disabled = o.rematch.disabled;
    r.addEventListener('click', o.rematch.onClick);
    btns.push(r);
  }
  btns.push(h('button', { type: 'button', 'data-act': 'review', text: 'Разобрать партию', onclick: o.onReview }));
  btns.push(h('button', { type: 'button', 'data-act': 'menu', text: 'В меню', onclick: o.onMenu }));
  const card = h(
    'div.fi-end-card',
    { role: 'dialog', 'aria-label': o.title },
    portrait(expr, false, 'fi-end-fp'),
    o.kind === 'win' ? h('span.fi-trophy', { text: '★ Победа над чемпионом' }) : h('div.eyebrow', { text: o.eyebrow }),
    h('h2', { text: o.title }),
    h('p', { text: o.text }),
    o.said ? h('div.fi-said', { text: o.said }) : null,
    o.rematch?.note ? h('p.fi-note', { text: o.rematch.note }) : null,
    h('div.fi-acts', null, ...btns),
  );
  card.addEventListener('click', (e) => e.stopPropagation());
  const over = h('div', { class: `fi-end fi-end-${o.kind}`, 'data-end': o.kind, title: 'Посмотреть доску' }, o.kind === 'win' && !reducedMotion() ? confetti() : null, card);
  over.addEventListener('click', () => o.onLook());
  return over;
}

// ---------------------------------------------------------------- cutscene

/** DESIGN.md «Кат-сцена» timeline, seconds. */
export const CUT_T = {
  fadeIn: [0, 0.4],
  spot: [0.4, 0.9],
  rise: [0.9, 1.7],
  line: [1.7, 2.0],
  name: [1.85, 2.3],
  quote: [2.4, 4.15],
  src: [4.2, 4.5],
  smug: 4.6,
  dare: [4.7, 6.2],
  names: 5.2,
  board: [6.4, 7.4],
  pieces: [6.9, 7.6],
  out: [7.7, 8.4],
  END: 8.4,
} as const;

export interface CutsceneOpts {
  /** the challenge line (game_start, names filled) */
  dare: string;
  team: { name: string; me: boolean }[];
  /** rematch: a 1.5 s name card instead of the whole scene */
  rematch?: boolean;
  /** element the portrait flies into at the end (the profile's portrait) */
  target?: () => HTMLElement | null;
  /** team colour: Fischer's corner is where the board assembles from */
  bossColor?: 'w' | 'b';
  /** rematch card: the challenge line is still to arrive (non-holder) — keep the card up until it does (≤ 4 s) */
  awaitDare?: boolean;
  /** where keyboard focus goes when the scene ends (aria-modal dialog: focus is inside while it plays) */
  focusAfter?: () => HTMLElement | null;
  onDone: (skipped: boolean) => void;
}

const FOCUSABLE = 'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
/** Rematch card: shown 1.5 s; a late challenge line keeps it up 1.2 s more, at most until 4 s. */
const REMATCH_MS = 1500;
const REMATCH_DARE_MS = 1200;
const REMATCH_MAX_MS = 4000;

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const prog = (t: number, [a, b]: readonly [number, number]) => clamp01((t - a) / (b - a));
const easeOut = (x: number) => 1 - Math.pow(1 - x, 3);

/** Full-screen intro (8.4 s): spotlight, portrait, genuine quote typed, challenge, board assembles, portrait → profile. */
export class Cutscene {
  readonly el: HTMLElement;
  private o: CutsceneOpts;
  private t0 = 0;
  private raf = 0;
  private outAt: number | null = null;
  private outDur = 700;
  private flyFrom: DOMRect | null = null;
  private finished = false;
  private skipped = false;
  private countdown = 0;
  private onKey = (e: KeyboardEvent) => {
    if (e.key === 'Tab') {
      // focus trap (role=dialog, aria-modal): Tab / Shift+Tab cycle inside the scene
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
  private quote: string;
  private cite: string;
  private $: Record<string, HTMLElement> = {};
  private static_: boolean;

  constructor(o: CutsceneOpts) {
    this.o = o;
    const q = quoteById(FISCHER_CUTSCENE_QUOTE_ID)!;
    this.quote = q.ru;
    this.cite = quoteCite(q);
    this.static_ = reducedMotion();
    const $ = this.$;
    $.cone = h('div.cone');
    $.pool = h('div.pool');
    $.fpN = portrait('neutral', false, 'fi-cfp');
    $.fpS = portrait('smug', false, 'fi-cfp');
    $.fpS.style.opacity = '0';
    $.big = h('div.big-fp', null, $.fpN, $.fpS);
    $.rule = h('div.rule-line');
    $.eyb = h('div.eyb', { text: o.rematch ? 'Реванш' : '11-й чемпион мира · 1972–1975' });
    $.nm = h('div.nm', { text: FISCHER_PROFILE.name });
    $.qtext = h('span.qtext');
    $.qsrc = h('span.src', { text: this.cite });
    $.cq = h('div.cq', null, $.qtext, $.qsrc);
    $.dare = h('div.dare', { 'data-dare': o.dare });
    $.names = h('div.names');
    o.team.forEach((m, i) => {
      if (i) $.names.append(h('span.and', { text: 'и' }));
      $.names.append(teamAvatar(m.name, m.me), h('span', { text: m.me ? 'Вы' : m.name }));
    });
    $.start = h('button.btn-primary.btn-big.startbtn', { type: 'button', onclick: () => this.skip() });
    $.col = h('div.col', null, $.big, $.rule, $.eyb, $.nm, o.rematch ? null : $.cq, $.dare, $.names, this.static_ && !o.rematch ? $.start : null);
    $.sboard = h('div.sboard', { 'aria-hidden': 'true' });
    this.buildBoard(o.bossColor ?? 'b');
    $.skip = h('button.skip', { type: 'button', 'aria-label': 'Пропустить вступление' }, 'Пропустить', h('kbd', { text: 'Esc' }));
    $.skip.addEventListener('click', (e) => {
      e.stopPropagation();
      this.skip();
    });
    $.disc = h('div.disc', { text: FISCHER_PROFILE.disclaimer });
    this.el = h(
      'div',
      { class: `fi-stage${this.static_ ? ' static' : ''}${o.rematch ? ' rematch' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': o.rematch ? 'Реванш: Бобби Фишер' : 'Вступление: Бобби Фишер', tabindex: '-1' },
      $.cone,
      $.pool,
      $.col,
      this.static_ || o.rematch ? null : $.sboard,
      h('div.vign'),
      this.static_ ? null : $.skip,
      this.static_ ? $.disc : null,
    );
    this.el.addEventListener('click', () => {
      if (performance.now() - this.t0 > 1000) this.skip();
    });
    // focus must not leave the dialog (e.g. a click on a non-focusable part)
    this.el.addEventListener('focusout', (e) => {
      if (this.finished) return;
      const to = e.relatedTarget as Node | null;
      if (!to || !this.el.contains(to)) queueMicrotask(() => !this.finished && !this.el.contains(document.activeElement) && this.focusInside());
    });
  }

  private focusInside() {
    const t = this.static_ && !this.o.rematch ? this.$.start : !this.static_ && !this.o.rematch ? this.$.skip : this.el;
    t.focus({ preventScroll: true });
  }

  private buildBoard(bossColor: 'w' | 'b') {
    const rows = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR'.split('/');
    rows.forEach((row, r) => {
      let f = 0;
      for (const ch of row) {
        if (/\d/.test(ch)) for (let k = 0; k < +ch; k++) this.cell(r, f++, null, bossColor);
        else this.cell(r, f++, (ch === ch.toUpperCase() ? 'w' : 'b') + ch.toUpperCase(), bossColor);
      }
    });
  }
  private cell(r: number, f: number, pc: string | null, bossColor: 'w' | 'b') {
    // Fischer's corner first: his pieces are at the top (rows 0–1) when he plays black
    const fromTop = bossColor === 'b';
    const k = (fromTop ? r : 7 - r) + f;
    const rank = fromTop ? (r < 2 ? r : 7 - r + 2) : r > 5 ? 7 - r : r + 2;
    const d = h('div', { class: `s${(r + f) % 2 ? ' d' : ''}`, 'data-k': String(k), 'data-rank': String(rank) });
    if (pc) d.append(h('img', { src: pieceUrl(pc), alt: '' }));
    this.$.sboard.append(d);
  }

  start() {
    document.body.append(this.el);
    document.body.classList.add('fi-cut-on');
    window.addEventListener('keydown', this.onKey, true);
    this.t0 = performance.now();
    this.focusInside();
    if (this.o.rematch) {
      this.render(6.3);
      this.$.dare.textContent = this.o.dare;
      this.el.style.opacity = '1';
      this.raf = window.setTimeout(() => this.rematchTimeout(), REMATCH_MS) as unknown as number;
      return;
    }
    if (this.static_) {
      this.render(6.3);
      this.$.cone.style.opacity = this.$.pool.style.opacity = '1';
      this.$.dare.textContent = this.o.dare;
      this.countdown = 6;
      const tick = () => {
        if (this.finished) return;
        this.$.start.textContent = `Начать · ${this.countdown}`;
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
      if (this.outAt === null && t >= CUT_T.out[0]) this.beginOut(now, 700);
      this.render(Math.min(t, CUT_T.out[0]));
      if (this.outAt !== null) {
        const o = easeOut(clamp01((now - this.outAt) / this.outDur));
        this.renderOut(o);
        if (o >= 1) return this.finish();
      }
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  /** Skip (button / Esc / Enter / Space / tap after 1 s / a team move arrived): straight to the 300 ms exit. */
  skip() {
    if (this.finished) return;
    if (this.static_ || this.o.rematch) return this.finish(true);
    this.skipped = true;
    if (this.outAt === null) {
      this.render(CUT_T.out[0]);
      this.beginOut(performance.now(), 300);
    }
  }

  /** The challenge line arrived later (guest: the host's published `start` taunt). */
  setDare(text: string) {
    this.o.dare = text;
    this.o.awaitDare = false;
    this.dareAt = performance.now();
    this.$.dare.dataset.dare = text;
    if (this.static_ || this.o.rematch) this.$.dare.textContent = text;
    if (this.o.rematch && !this.finished) {
      // the line arrived late: give it time to be read (the 1.5 s timer may already have been extended)
      clearTimeout(this.raf);
      const left = Math.min(REMATCH_MAX_MS - (this.dareAt - this.t0), Math.max(REMATCH_MS - (this.dareAt - this.t0), REMATCH_DARE_MS));
      this.raf = window.setTimeout(() => this.skip(), Math.max(0, left)) as unknown as number;
    }
  }
  private dareAt = 0;

  private rematchTimeout() {
    if (this.o.awaitDare) {
      // still waiting for the host's challenge line (it is the same text on both screens)
      this.raf = window.setTimeout(() => this.skip(), REMATCH_MAX_MS - REMATCH_MS) as unknown as number;
      return;
    }
    this.skip();
  }

  get running() {
    return !this.finished;
  }

  private beginOut(now: number, dur: number) {
    this.outAt = now;
    this.outDur = dur;
    this.flyFrom = this.$.big.getBoundingClientRect();
    // the portrait leaves the column (which fades up) and flies on its own
    const fly = this.$.big;
    fly.classList.add('flying');
    fly.style.left = this.flyFrom.left + 'px';
    fly.style.top = this.flyFrom.top + 'px';
    fly.style.width = this.flyFrom.width + 'px';
    fly.style.height = this.flyFrom.height + 'px';
    fly.style.transform = 'none';
    fly.style.opacity = '1';
    this.el.append(fly);
  }

  private renderOut(o: number) {
    const $ = this.$;
    $.col.style.transform = `translateY(${-o * 40}px)`;
    $.col.style.opacity = String(1 - o);
    $.sboard.style.transform = `translateX(-50%) scale(${1 + o * 0.25})`;
    $.sboard.style.opacity = String(1 - o);
    this.el.style.backgroundColor = `rgba(11, 15, 18, ${1 - o})`;
    $.cone.style.opacity = $.pool.style.opacity = String(1 - o);
    (this.el.querySelector('.vign') as HTMLElement).style.opacity = String(1 - o);
    $.skip.style.opacity = String(Math.min(Number($.skip.style.opacity || 1), 1 - o));
    // FLIP into the profile portrait
    const target = this.o.target?.();
    const from = this.flyFrom;
    if (target && from) {
      const to = target.getBoundingClientRect();
      if (to.width > 0) {
        const s = to.width / from.width;
        const dx = to.left - from.left;
        const dy = to.top - from.top;
        $.big.style.transformOrigin = '0 0';
        $.big.style.transform = `translate(${dx * o}px, ${dy * o}px) scale(${1 + (s - 1) * o})`;
        return;
      }
    }
    $.big.style.opacity = String(1 - o);
  }

  private render(t: number) {
    const $ = this.$;
    this.el.style.opacity = String(easeOut(prog(t, CUT_T.fadeIn)));
    const sp = prog(t, CUT_T.spot);
    const flick = sp === 0 ? 0 : sp < 0.3 ? 0.7 : sp < 0.45 ? 0.25 : 1;
    $.cone.style.opacity = $.pool.style.opacity = String(flick);
    const r = easeOut(prog(t, CUT_T.rise));
    $.big.style.opacity = String(r);
    $.big.style.transform = `translateY(${(1 - r) * 28}px) scale(${0.96 + 0.04 * r})`;
    $.rule.style.width = easeOut(prog(t, CUT_T.line)) * 160 + 'px';
    const n = easeOut(prog(t, CUT_T.name));
    for (const s of [$.eyb, $.nm]) {
      s.style.opacity = String(n);
      s.style.transform = `translateY(${(1 - n) * 8}px)`;
    }
    const qn = Math.round(prog(t, CUT_T.quote) * this.quote.length);
    const full = qn >= this.quote.length;
    $.qtext.textContent = qn ? '«' + this.quote.slice(0, qn) + (full ? '»' : '') : '';
    if (qn && !full) $.qtext.append(h('span.fi-caret'));
    $.qsrc.style.opacity = String(prog(t, CUT_T.src));
    const sm = clamp01((t - CUT_T.smug) / 0.12);
    $.fpS.style.opacity = String(sm);
    $.fpN.style.opacity = String(1 - sm);
    const d = prog(t, CUT_T.dare);
    const din = clamp01(d * 6);
    $.dare.style.opacity = String(din);
    $.dare.style.transform = `scale(${0.92 + 0.08 * easeOut(din)})`;
    const dn = Math.round(clamp01((d - 0.1) / 0.75) * this.o.dare.length);
    $.dare.textContent = d > 0 ? this.o.dare.slice(0, dn) || ' ' : '';
    $.names.style.opacity = String(clamp01((t - CUT_T.names) / 0.3));
    for (const el of $.sboard.children as HTMLCollectionOf<HTMLElement>) {
      const a = CUT_T.board[0] + Number(el.dataset.k) * 0.045;
      const v = easeOut(clamp01((t - a) / 0.22));
      el.style.opacity = String(v);
      el.style.transform = `scale(${0.6 + 0.4 * v})`;
      const img = el.firstElementChild as HTMLElement | null;
      if (img) {
        const pa = CUT_T.pieces[0] + Number(el.dataset.rank) * 0.06;
        const pv = easeOut(clamp01((t - pa) / 0.18));
        img.style.opacity = String(pv);
        img.style.transform = `translateY(${(1 - pv) * -10}px)`;
      }
    }
    $.skip.style.opacity = String(clamp01((t - 0.4) / 0.2));
  }

  /** Remove at once (navigation away). */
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
