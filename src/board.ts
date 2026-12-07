/**
 * Chess board view: squares, pieces with a 120 ms slide, highlights, arrows,
 * move-quality badge, promotion picker. Input: click-to-move and drag-and-drop
 * via pointer events (mouse, pen, touch). Knows nothing about the rules — the
 * owner passes `movesFrom(square)` and gets `onMove(from, to, promotion)`.
 *
 * Drag: the lifted piece follows the pointer (transform written in rAF), scales
 * up with a shadow, a ghost stays on the origin square, legal squares under the
 * pointer get an outline; legal drop → short settle, illegal drop → snap back.
 * Captured pieces fade out, the king in check pulses. All timings/sizes are CSS
 * custom properties with fallbacks (see styles.css «board motion»).
 *
 * Events (`board.on(type, fn)`, for sounds): 'move' (BoardMoveEvent, emitted by
 * setPosition when the new position is one move away from the old one),
 * 'illegal' (drop on a non-legal square / move refused by the owner), 'pickup'.
 */
import { pieceUrl } from '../design/pieces.ts';
import type { MoveClass } from './core/review.ts';
import { CLASS_CSS, CLASS_SYMBOL, h } from './ui/dom.ts';
import { CLASS_LABELS } from './core/review.ts';

export type Color = 'w' | 'b';
export interface MoveTarget {
  to: string;
  capture?: boolean;
  promotion?: boolean;
  /** Another square that also makes this move, without a dot (castling: clicking/dropping on the rook). */
  alias?: string;
}
export interface Arrow {
  from: string;
  to: string;
  kind: 'best' | 'bad' | 'hint';
}
export interface PositionOptions {
  lastMove?: { from: string; to: string } | null;
  /** square of a king in check */
  check?: string | null;
  /** slide changed pieces (default true) */
  animate?: boolean;
  /** do not emit a 'move' event for this change (default false) */
  silent?: boolean;
}

export type MoveKind = 'move' | 'capture' | 'castle' | 'promote' | 'check';
export interface BoardMoveEvent {
  from: string;
  to: string;
  /** the main kind, by priority check > promote > castle > capture > move */
  kind: MoveKind;
  capture: boolean;
  castle: boolean;
  promotion: boolean;
  check: boolean;
  /** 'user' = made on this board (drag/click/picker), 'external' = engine, opponent, navigation */
  by: 'user' | 'external';
  /** colour of the side that moved */
  color: Color;
}
export interface BoardEvents {
  move: BoardMoveEvent;
  illegal: { from: string; to: string | null };
  pickup: { square: string };
}
export interface BoardOptions {
  /** Legal targets from a square; [] = the square cannot be moved from now. */
  movesFrom?: (square: string) => MoveTarget[];
  onMove?: (from: string, to: string, promotion?: string) => void;
  coordinates?: boolean;
}

const FILES = 'abcdefgh';
const PROMO = ['q', 'r', 'b', 'n'];

export function parsePlacement(fen: string): Map<string, string> {
  const map = new Map<string, string>();
  const rows = fen.split(' ')[0].split('/');
  rows.forEach((row, i) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) f += Number(ch);
      else {
        map.set(FILES[f] + (8 - i), (ch === ch.toUpperCase() ? 'w' : 'b') + ch.toUpperCase());
        f++;
      }
    }
  });
  return map;
}

export class Board {
  readonly el: HTMLDivElement;
  private sqLayer: HTMLDivElement;
  private pieceLayer: HTMLDivElement;
  private arrowSvg: SVGSVGElement;
  private badgeEl: HTMLSpanElement | null = null;
  private promoEl: HTMLDivElement | null = null;
  /** origin square of the pawn whose promotion picker is open */
  private promoFrom: string | null = null;
  private squares = new Map<string, HTMLDivElement>();
  private pieces = new Map<string, HTMLImageElement>();
  private position = new Map<string, string>();
  private orientation: Color = 'w';
  private opts: BoardOptions;
  private interactive = true;

  private lastMove: { from: string; to: string } | null = null;
  private check: string | null = null;
  private hintSq: string | null = null;
  private arrows: Arrow[] = [];
  private badgeInfo: { square: string; cls: MoveClass } | null = null;

  private selected: string | null = null;
  private targets: MoveTarget[] = [];
  private drag: {
    from: string;
    el: HTMLImageElement;
    x0: number;
    touch?: boolean;
    y0: number;
    moved: boolean;
    wasSelected: boolean;
    pointerId: number;
  } | null = null;
  private dropped: { from: string; to: string } | null = null;
  /** true while onMove() of a user move runs (→ 'move' event by 'user') */
  private committing = false;
  private ghost: HTMLImageElement | null = null;
  private ptr = { x: 0, y: 0 };
  private liftScale = 1.12;
  /** touch drags: lift the piece above the finger (fraction of a square) */
  private liftY = 0;
  private raf = 0;
  private grabCache = new Map<string, boolean>();
  private listeners = new Map<keyof BoardEvents, Set<(e: never) => void>>();

  constructor(opts: BoardOptions = {}) {
    this.opts = opts;
    this.el = h('div.board', { role: 'img', 'aria-label': 'Шахматная доска' });
    this.sqLayer = h('div.sqs');
    this.pieceLayer = h('div.pieces');
    this.arrowSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.arrowSvg.setAttribute('viewBox', '0 0 8 8');
    this.arrowSvg.classList.add('arrows');
    this.arrowSvg.setAttribute('aria-hidden', 'true');
    this.el.append(this.sqLayer, this.pieceLayer, this.arrowSvg);
    this.buildSquares();
    this.el.addEventListener('pointerdown', (e) => this.onDown(e));
    this.el.addEventListener('pointermove', (e) => this.onMovePtr(e));
    this.el.addEventListener('pointerup', (e) => this.onUp(e));
    this.el.addEventListener('pointercancel', () => this.cancelDrag());
    this.el.addEventListener('pointerleave', () => this.el.classList.remove('can-grab'));
    this.el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // ------------------------------------------------------------ public API

  /** Subscribe to board events; returns an unsubscribe function. */
  on<K extends keyof BoardEvents>(type: K, fn: (e: BoardEvents[K]) => void): () => void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(fn as (e: never) => void);
    return () => void set.delete(fn as (e: never) => void);
  }
  private emit<K extends keyof BoardEvents>(type: K, e: BoardEvents[K]) {
    const set = this.listeners.get(type) as Set<(e: BoardEvents[K]) => void> | undefined;
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(e);
      } catch (err) {
        console.error(err);
      }
    }
  }

  setOrientation(c: Color) {
    if (c === this.orientation) return;
    this.orientation = c;
    this.el.dataset.orient = c;
    this.closePromo();
    this.buildSquares();
    this.withoutAnimation(() => {
      for (const [sq, el] of this.pieces) this.place(el, sq);
    });
    this.paintSquares();
    this.drawArrows();
    this.drawBadge();
  }
  getOrientation(): Color {
    return this.orientation;
  }
  flip() {
    this.setOrientation(this.orientation === 'w' ? 'b' : 'w');
  }

  setInteractive(on: boolean) {
    this.interactive = on;
    this.grabCache.clear();
    if (!on) {
      this.cancelDrag();
      this.deselect();
      this.closePromo();
    }
  }

  setPosition(fen: string, o: PositionOptions = {}) {
    const next = parsePlacement(fen);
    const animate = o.animate !== false && !reducedMotion();
    const prev = this.position;
    const prevCheck = this.check;
    this.lastMove = o.lastMove ?? null;
    this.check = o.check ?? null;
    this.grabCache.clear();
    this.closePromo();
    this.deselect();
    const dragged = this.drag;
    this.cancelDrag(false);

    // engine / opponent / navigation moves slide with --t-slide-opp (see styles.css .board.ext)
    this.el.classList.toggle('ext', !this.committing);
    const removed: string[] = [];
    const added: string[] = [];
    for (const [sq, p] of this.position) if (next.get(sq) !== p) removed.push(sq);
    for (const [sq, p] of next) if (this.position.get(sq) !== p) added.push(sq);
    const free = new Map<string, HTMLImageElement>();
    for (const sq of removed) {
      free.set(sq, this.pieces.get(sq)!);
      this.pieces.delete(sq);
    }
    const moves: { el: HTMLImageElement; to: string; instant: boolean; keep?: boolean }[] = [];
    for (const sq of added) {
      const code = next.get(sq)!;
      // same piece leaving some square → slide it (closest one)
      let best: string | null = null;
      let bestD = 99;
      for (const [from, el] of free) {
        if (el.dataset.code !== code) continue;
        const d = Math.abs(from.charCodeAt(0) - sq.charCodeAt(0)) + Math.abs(Number(from[1]) - Number(sq[1]));
        if (d < bestD) {
          bestD = d;
          best = from;
        }
      }
      // promotion: the pawn slides to the promotion square and becomes the new piece
      if (!best && this.lastMove && sq === this.lastMove.to && free.has(this.lastMove.from)) best = this.lastMove.from;
      if (best) {
        const el = free.get(best)!;
        free.delete(best);
        if (el.dataset.code !== code) this.setPieceImage(el, code);
        const settled = this.dropped?.from === best && this.dropped.to === sq; // already settling there
        moves.push({ el, to: sq, instant: !animate && !settled, keep: settled });
        this.pieces.set(sq, el);
      } else {
        const el = this.makePiece(code);
        this.withoutAnimation(() => this.place(el, sq), el);
        this.pieceLayer.append(el);
        this.pieces.set(sq, el);
      }
    }
    for (const [sq, el] of free) {
      if (animate) this.fadeOut(el, sq);
      else el.remove();
    }
    for (const m of moves) {
      if (m.keep) this.place(m.el, m.to);
      else if (m.instant) this.withoutAnimation(() => this.place(m.el, m.to), m.el);
      else {
        m.el.classList.remove('returning', 'settling');
        this.place(m.el, m.to);
      }
    }
    // a drag interrupted by a re-render: the piece goes back to its square instead of hanging mid-air
    if (dragged && this.pieces.get(dragged.from) === dragged.el) this.snapBack(dragged.el, dragged.from);
    this.dropped = null;
    this.position = next;
    if (this.check && this.check !== prevCheck) this.restartCheckPulse();
    this.paintSquares();
    if (!o.silent && (removed.length || added.length)) {
      const ev = describeMove(prev, next, this.lastMove, this.check);
      if (ev) {
        if (ev.promotion && animate) {
          const p = this.pieces.get(ev.to);
          if (p) {
            p.classList.remove('pop');
            void p.offsetWidth;
            p.classList.add('pop');
            p.addEventListener('animationend', () => p.classList.remove('pop'), { once: true });
          }
        }
        this.emit('move', { ...ev, by: this.committing ? 'user' : 'external' });
      }
    }
  }

  setArrows(arrows: Arrow[]) {
    this.arrows = arrows;
    this.drawArrows();
  }
  setHint(square: string | null) {
    this.hintSq = square;
    this.paintSquares();
  }
  setBadge(b: { square: string; cls: MoveClass } | null) {
    this.badgeInfo = b;
    this.drawBadge();
  }

  // ------------------------------------------------------------ geometry

  /** display column/row (0..7, top-left origin) for a square */
  private cell(sq: string): [number, number] {
    const f = sq.charCodeAt(0) - 97;
    const r = Number(sq[1]) - 1;
    return this.orientation === 'w' ? [f, 7 - r] : [7 - f, r];
  }
  private squareAt(col: number, row: number): string {
    const f = this.orientation === 'w' ? col : 7 - col;
    const r = this.orientation === 'w' ? 7 - row : row;
    return FILES[f] + (r + 1);
  }
  private squareFromPoint(x: number, y: number): string | null {
    const rect = this.el.getBoundingClientRect();
    const col = Math.floor(((x - rect.left) / rect.width) * 8);
    const row = Math.floor(((y - rect.top) / rect.height) * 8);
    if (col < 0 || col > 7 || row < 0 || row > 7) return null;
    return this.squareAt(col, row);
  }

  private buildSquares() {
    this.sqLayer.replaceChildren();
    this.squares.clear();
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const sq = this.squareAt(col, row);
        const dark = (sq.charCodeAt(0) - 97 + Number(sq[1])) % 2 === 1; // a1 is dark
        const el = h('div.sq', { 'data-sq': sq });
        if (dark) el.classList.add('d');
        if (this.opts.coordinates !== false) {
          if (col === 0) el.append(h('span.c.r', { text: sq[1] }));
          if (row === 7) el.append(h('span.c.f', { text: sq[0] }));
        }
        this.sqLayer.append(el);
        this.squares.set(sq, el);
      }
    }
  }

  private paintSquares() {
    const dots = new Map(this.targets.map((t) => [t.to, t]));
    for (const [sq, el] of this.squares) {
      el.classList.toggle('last', !!this.lastMove && (this.lastMove.from === sq || this.lastMove.to === sq));
      el.classList.toggle('sel', this.selected === sq);
      el.classList.toggle('chk', this.check === sq);
      el.classList.toggle('hint', this.hintSq === sq);
      const t = dots.get(sq);
      el.classList.toggle('dot', !!t && !t.capture);
      el.classList.toggle('cap', !!t && !!t.capture);
    }
  }

  private makePiece(code: string): HTMLImageElement {
    const el = h('img.piece', { alt: '', draggable: 'false' });
    this.setPieceImage(el, code);
    return el;
  }
  private setPieceImage(el: HTMLImageElement, code: string) {
    el.dataset.code = code;
    el.src = pieceUrl(code);
  }
  private place(el: HTMLElement, sq: string) {
    const [c, r] = this.cell(sq);
    el.style.transform = `translate(${c * 100}%, ${r * 100}%)`;
  }
  /** captured/removed piece: fades and shrinks, then leaves the DOM (no longer counted as a .piece) */
  private fadeOut(el: HTMLImageElement, sq: string) {
    el.classList.remove('piece', 'dragging', 'settling', 'returning');
    el.classList.add('captured');
    // position with the `translate` property so the keyframed `scale` shrinks it in place
    const [c, r] = this.cell(sq);
    el.style.transform = 'none';
    el.style.translate = `${c * 100}% ${r * 100}%`;
    const done = () => el.remove();
    el.addEventListener('animationend', done, { once: true });
    setTimeout(done, 600); // fallback (animation disabled / tab hidden)
  }
  private restartCheckPulse() {
    const el = this.check ? this.squares.get(this.check) : null;
    if (!el) return;
    el.classList.remove('chk');
    void el.offsetWidth;
  }
  private withoutAnimation(fn: () => void, el?: HTMLElement) {
    const target = el ?? this.pieceLayer;
    target.classList.add('instant');
    fn();
    void target.offsetWidth; // commit the style without transition
    target.classList.remove('instant');
  }

  private drawArrows() {
    const svg = this.arrowSvg;
    svg.replaceChildren();
    const NS = 'http://www.w3.org/2000/svg';
    for (const a of this.arrows) {
      const [c1, r1] = this.cell(a.from);
      const [c2, r2] = this.cell(a.to);
      const x1 = c1 + 0.5, y1 = r1 + 0.5, x2 = c2 + 0.5, y2 = r2 + 0.5;
      const len = Math.hypot(x2 - x1, y2 - y1);
      if (len === 0) continue;
      const ux = (x2 - x1) / len, uy = (y2 - y1) / len;
      const head = 0.42, half = 0.24;
      const bx = x2 - ux * head, by = y2 - uy * head;
      const color = a.kind === 'bad' ? 'var(--sq-arrow-alt)' : 'var(--sq-arrow)';
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('class', `arrow arrow-${a.kind}`);
      const line = document.createElementNS(NS, 'line');
      line.setAttribute('x1', String(x1 + ux * 0.18));
      line.setAttribute('y1', String(y1 + uy * 0.18));
      line.setAttribute('x2', String(bx));
      line.setAttribute('y2', String(by));
      line.setAttribute('stroke', color);
      line.setAttribute('stroke-width', '0.18');
      line.setAttribute('stroke-linecap', 'round');
      const tri = document.createElementNS(NS, 'path');
      tri.setAttribute(
        'd',
        `M${x2} ${y2} L${bx - uy * half} ${by + ux * half} L${bx + uy * half} ${by - ux * half}Z`,
      );
      tri.setAttribute('fill', color);
      g.append(line, tri);
      svg.append(g);
    }
  }

  private drawBadge() {
    this.badgeEl?.remove();
    this.badgeEl = null;
    if (!this.badgeInfo) return;
    const [c, r] = this.cell(this.badgeInfo.square);
    const cls = this.badgeInfo.cls;
    const el = h('span', {
      // rightmost column: phones (board = screen width) pull it inside so it can't overflow (BUG-010)
      class: `q board-badge ${CLASS_CSS[cls]}${c === 7 ? ' edge-r' : ''}`,
      title: CLASS_LABELS[cls],
      text: CLASS_SYMBOL[cls],
    });
    el.style.left = `${(c + 1) * 12.5}%`;
    el.style.top = `${r * 12.5}%`;
    this.el.append(el);
    this.badgeEl = el;
  }

  // ------------------------------------------------------------ input

  private movesFrom(sq: string): MoveTarget[] {
    return this.interactive && this.opts.movesFrom ? this.opts.movesFrom(sq) : [];
  }

  private select(sq: string) {
    this.selected = sq;
    this.targets = this.movesFrom(sq);
    this.paintSquares();
  }
  private deselect() {
    if (!this.selected && !this.targets.length) return;
    this.selected = null;
    this.targets = [];
    this.paintSquares();
  }

  private onDown(e: PointerEvent) {
    if (e.button !== 0 || !this.interactive) return;
    if (this.promoEl) return;
    // a second finger / pointer while a drag is active is ignored (the first drag keeps going)
    if (this.drag && e.pointerId !== this.drag.pointerId) return;
    const sq = this.squareFromPoint(e.clientX, e.clientY);
    if (!sq) return;
    if (this.drag) this.cancelDrag();
    const target = this.selected ? this.targetFor(sq) : null;
    if (this.selected && target) {
      e.preventDefault();
      this.tryMove(this.selected, target);
      return;
    }
    const piece = this.pieces.get(sq);
    if (piece && this.movesFrom(sq).length) {
      e.preventDefault();
      const wasSelected = this.selected === sq;
      this.select(sq);
      this.drag = { from: sq, el: piece, x0: e.clientX, y0: e.clientY, moved: false, wasSelected, pointerId: e.pointerId, touch: e.pointerType !== 'mouse' };
      this.el.classList.add('grabbing');
      try {
        this.el.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      return;
    }
    this.deselect();
  }

  private onMovePtr(e: PointerEvent) {
    const d = this.drag;
    if (!d) {
      if (e.pointerType === 'mouse') this.updateGrabCursor(e);
      return;
    }
    if (e.pointerId !== d.pointerId) return;
    this.ptr = { x: e.clientX, y: e.clientY };
    if (!d.moved) {
      // DESIGN: mouse ≥ 3 px, touch ≥ 6 px (shorter moves stay a click-move)
      if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < (d.touch ? 6 : 3)) return;
      d.moved = true;
      this.lift(d);
    }
    if (!this.raf) this.raf = requestAnimationFrame(() => this.frame());
  }

  /** start of a real drag: ghost on the origin square, piece lifted above the board */
  private lift(d: NonNullable<Board['drag']>) {
    d.el.classList.remove('returning', 'settling');
    d.el.classList.add('dragging');
    const v = parseFloat(getComputedStyle(this.el).getPropertyValue('--drag-scale'));
    this.liftScale = reducedMotion() ? 1 : Number.isFinite(v) && v > 0 ? v : 1.12;
    if (d.touch && !reducedMotion()) {
      const t = parseFloat(getComputedStyle(this.el).getPropertyValue('--lift-scale-touch'));
      if (Number.isFinite(t) && t > 0) this.liftScale = t;
    }
    this.liftY = d.touch && !reducedMotion() ? 0.38 : 0; // touch: the piece is lifted above the finger
    const g = h('img.ghost', { alt: '', draggable: 'false', src: d.el.src });
    this.place(g, d.from);
    this.pieceLayer.append(g);
    this.ghost = g;
    this.emit('pickup', { square: d.from });
    this.frame();
  }

  /** rAF: move the lifted piece to the pointer and outline a legal square under it */
  private frame() {
    this.raf = 0;
    const d = this.drag;
    if (!d || !d.moved) return;
    const rect = this.el.getBoundingClientRect();
    const size = rect.width / 8;
    d.el.style.transform = `translate(${this.ptr.x - rect.left - size / 2}px, ${this.ptr.y - rect.top - size / 2 - this.liftY * size}px) scale(${this.liftScale})`;
    const over = this.squareFromPoint(this.ptr.x, this.ptr.y);
    const legal = over && over !== d.from ? this.targetFor(over) : null;
    for (const [sq, el] of this.squares) el.classList.toggle('over', !!legal && sq === over);
  }

  private updateGrabCursor(e: PointerEvent) {
    if (!this.interactive || this.promoEl) {
      this.el.classList.remove('can-grab');
      return;
    }
    const sq = this.squareFromPoint(e.clientX, e.clientY);
    let can = false;
    if (sq && this.pieces.has(sq)) {
      let c = this.grabCache.get(sq);
      if (c === undefined) {
        c = this.movesFrom(sq).length > 0;
        this.grabCache.set(sq, c);
      }
      can = c;
    }
    this.el.classList.toggle('can-grab', can);
  }

  private endDragVisuals() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.ghost?.remove();
    this.ghost = null;
    this.el.classList.remove('grabbing');
    for (const el of this.squares.values()) el.classList.remove('over');
  }

  private onUp(e: PointerEvent) {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointerId) return;
    this.drag = null;
    this.endDragVisuals();
    if (d.moved) {
      const over = this.squareFromPoint(e.clientX, e.clientY);
      const to = over && over !== d.from ? this.targetFor(over) : null;
      if (to) {
        this.settle(d.el, to);
        this.dropped = { from: d.from, to };
        this.tryMove(d.from, to);
      } else {
        this.snapBack(d.el, d.from);
        if (over && over !== d.from) this.emit('illegal', { from: d.from, to: over });
      }
      return;
    }
    if (d.wasSelected) this.deselect();
  }

  /** lifted piece glides into the drop square and scales back down */
  private settle(el: HTMLElement, sq: string) {
    el.classList.remove('dragging', 'returning');
    el.classList.add('settling');
    this.place(el, sq);
    this.clearAfter(el, 'settling', '--t-settle', 120);
  }
  /** piece returns to its square (illegal drop, cancelled promotion, refused move) */
  private snapBack(el: HTMLElement, sq: string) {
    el.classList.remove('dragging', 'settling');
    el.classList.add('returning');
    this.place(el, sq);
    this.clearAfter(el, 'returning', '--t-return', 180);
  }
  private clearAfter(el: HTMLElement, cls: string, cssVar: string, fallbackMs: number) {
    const ms = reducedMotion() ? 0 : readMs(this.el, cssVar, fallbackMs);
    const token = String(Math.random());
    el.dataset.anim = token;
    setTimeout(() => {
      if (el.dataset.anim === token) {
        el.classList.remove(cls);
        delete el.dataset.anim;
      }
    }, ms + 40);
  }

  private cancelDrag(restore = true) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    this.endDragVisuals();
    d.el.classList.remove('dragging');
    if (restore) this.snapBack(d.el, d.from);
  }

  /** The real destination when `sq` is a target square or a target's alias, else null. */
  private targetFor(sq: string): string | null {
    const t = this.targets.find((x) => x.to === sq) ?? this.targets.find((x) => x.alias === sq);
    return t ? t.to : null;
  }

  private tryMove(from: string, to: string) {
    const t = this.targets.find((x) => x.to === to);
    if (!t) return;
    if (t.promotion) {
      this.showPromo(from, to);
      return;
    }
    this.commit(from, to);
  }

  private commit(from: string, to: string, promotion?: string) {
    const before = this.position;
    this.deselect();
    this.committing = true;
    try {
      this.opts.onMove?.(from, to, promotion);
    } finally {
      this.committing = false;
    }
    // owner did not accept the move (position unchanged) → put the piece back
    if (this.position === before) {
      const el = this.pieces.get(from);
      if (el) this.snapBack(el, from);
      this.dropped = null;
      this.emit('illegal', { from, to });
    }
  }

  private showPromo(from: string, to: string) {
    this.closePromo();
    const color = this.position.get(from)?.[0] ?? 'w';
    const [col, row] = this.cell(to);
    const fromTop = row === 0;
    const wrap = h('div.promo', { role: 'dialog', 'aria-label': 'Превращение пешки' });
    const shade = h('div.promo-shade', { onclick: () => this.closePromo() });
    const list = h('div.promo-list');
    list.style.left = `${col * 12.5}%`;
    list.style[fromTop ? 'top' : 'bottom'] = '0';
    if (!fromTop) list.style.flexDirection = 'column-reverse';
    const names: Record<string, string> = { q: 'Ферзь', r: 'Ладья', b: 'Слон', n: 'Конь' };
    for (const p of PROMO) {
      const btn = h(
        'button.promo-btn',
        {
          type: 'button',
          title: names[p],
          'aria-label': names[p],
          onclick: (ev: Event) => {
            ev.stopPropagation();
            this.closePromo(false);
            this.commit(from, to, p);
          },
        },
        h('img', { src: pieceUrl(color + p.toUpperCase()), alt: '', draggable: 'false' }),
      );
      list.append(btn);
    }
    wrap.append(shade, list);
    wrap.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    this.el.append(wrap);
    this.promoEl = wrap;
    this.promoFrom = from;
    (list.firstElementChild as HTMLButtonElement | null)?.focus();
  }

  /**
   * Close the promotion picker. Unless the move is being committed (`restore = false`), the pawn goes back
   * to its square — also when the picker is closed by a re-render or the game ending (BUG-021).
   */
  private closePromo(restore = true) {
    const from = this.promoFrom;
    const open = !!this.promoEl;
    this.promoEl?.remove();
    this.promoEl = null;
    this.promoFrom = null;
    if (open && restore && from) {
      const el = this.pieces.get(from);
      if (el) this.snapBack(el, from);
      this.dropped = null;
    }
  }
}

function reducedMotion(): boolean {
  try {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}
function readMs(el: Element, name: string, fallback: number): number {
  const v = getComputedStyle(el).getPropertyValue(name).trim();
  if (!v) return fallback;
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return fallback;
  return v.endsWith('ms') ? n : v.endsWith('s') ? n * 1000 : n;
}

/**
 * Classify the change between two placements as one move (for sounds), or null when it is not a
 * single move (new game, jump in history, undo of two plies…).
 */
export function describeMove(
  prev: Map<string, string>,
  next: Map<string, string>,
  last: { from: string; to: string } | null,
  check: string | null,
): Omit<BoardMoveEvent, 'by'> | null {
  if (!last) return null;
  const mover = prev.get(last.from);
  const landed = next.get(last.to);
  if (!mover || !landed || next.has(last.from) || mover[0] !== landed[0]) return null;
  const color = mover[0] as Color;
  const promotion = mover[1] === 'P' && landed[1] !== 'P';
  const castle = mover[1] === 'K' && Math.abs(last.from.charCodeAt(0) - last.to.charCodeAt(0)) === 2;
  // every changed square must be explained by this one move
  const allowed = new Set([last.from, last.to]);
  if (castle) {
    const rank = last.from[1];
    const short = last.to[0] === 'g';
    allowed.add((short ? 'h' : 'a') + rank).add((short ? 'f' : 'd') + rank);
  }
  if (mover[1] === 'P' && last.from[0] !== last.to[0] && !prev.has(last.to)) allowed.add(last.to[0] + last.from[1]); // en passant
  for (const k of new Set([...prev.keys(), ...next.keys()])) if (prev.get(k) !== next.get(k) && !allowed.has(k)) return null;
  const count = (m: Map<string, string>) => [...m.values()].filter((p) => p[0] !== color).length;
  const capture = count(next) < count(prev);
  const isCheck = !!check;
  const kind: MoveKind = isCheck ? 'check' : promotion ? 'promote' : castle ? 'castle' : capture ? 'capture' : 'move';
  return { from: last.from, to: last.to, kind, capture, castle, promotion, check: isCheck, color };
}

/** Square of the king of `color` in a FEN (for the check glow). */
export function kingSquare(fen: string, color: Color): string | null {
  for (const [sq, p] of parsePlacement(fen)) if (p === color + 'K') return sq;
  return null;
}

/** For a castling move (chess.js flags 'k'/'q'), the rook's square — used as a target alias so king→rook castles. */
export function castlingRookSquare(m: { flags: string; color: Color }): string | undefined {
  const rank = m.color === 'w' ? '1' : '8';
  if (m.flags.includes('k')) return 'h' + rank;
  if (m.flags.includes('q')) return 'a' + rank;
  return undefined;
}
