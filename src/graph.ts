/**
 * Eval graph: White win% per position (0..100, centre 50). Area above the curve
 * --graph-black, below --graph-white. Marks for inaccuracies/mistakes/blunders,
 * a vertical line for the current position, hover cursor + label, click/tap to select.
 * Drawn in real pixels (ResizeObserver).
 */
import type { MoveClass } from './core/review.ts';
import { h, observeWidth } from './ui/dom.ts';

const NS = 'http://www.w3.org/2000/svg';
const MARK: Partial<Record<MoveClass, string>> = {
  inaccuracy: 'var(--q-inacc)',
  mistake: 'var(--q-mistake)',
  blunder: 'var(--q-blunder)',
};

export interface GraphData {
  /** White win% for positions 0..n */
  wins: number[];
  /** class of the move leading to position i (index i, 1..n) */
  classes: (MoveClass | null)[];
  /** label for position i (e.g. «12. Кf3») */
  labels: string[];
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

export class EvalGraph {
  readonly el: HTMLDivElement;
  private svg: SVGSVGElement;
  private tip: HTMLDivElement;
  private data: GraphData = { wins: [], classes: [], labels: [] };
  private current = 0;
  private width = 0;
  private height = 72;
  private hoverLine: SVGLineElement | null = null;
  onSelect: (index: number) => void = () => {};

  constructor() {
    this.svg = document.createElementNS(NS, 'svg');
    this.svg.classList.add('graph');
    this.tip = h('div.graph-tip', { 'aria-hidden': 'true' });
    this.el = h('div.graph-wrap', { role: 'slider', 'aria-label': 'График оценки', tabindex: '-1' });
    this.el.append(this.svg, this.tip);
    observeWidth(this.el, (w) => {
      this.width = w;
      this.height = window.matchMedia('(max-width: 699px)').matches ? 56 : 72;
      this.draw();
    });
    this.el.addEventListener('pointermove', (e) => this.hover(e));
    this.el.addEventListener('pointerleave', () => this.hover(null));
    this.el.addEventListener('click', (e) => {
      const i = this.indexAt(e.clientX);
      if (i !== null) this.onSelect(i);
    });
  }

  setData(d: GraphData) {
    this.data = d;
    this.draw();
  }
  setCurrent(i: number) {
    this.current = i;
    this.draw();
  }

  private x(i: number): number {
    const n = Math.max(1, this.data.wins.length - 1);
    return (i / n) * this.width;
  }
  private y(win: number): number {
    return (1 - win / 100) * this.height;
  }
  private indexAt(clientX: number): number | null {
    const n = this.data.wins.length;
    if (n < 1 || !this.width) return null;
    const rect = this.svg.getBoundingClientRect();
    const t = (clientX - rect.left) / rect.width;
    return Math.max(0, Math.min(n - 1, Math.round(t * (n - 1))));
  }

  private draw() {
    const { width: w, height: hgt } = this;
    const svg = this.svg;
    svg.replaceChildren();
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(hgt));
    svg.setAttribute('viewBox', `0 0 ${w} ${hgt}`);
    if (!w) return;
    const wins = this.data.wins;
    svg.append(svgEl('rect', { x: 0, y: 0, width: w, height: hgt, fill: 'var(--graph-black)' }));
    if (wins.length >= 1) {
      const pts = wins.map((v, i) => `${this.x(i).toFixed(1)},${this.y(v).toFixed(1)}`);
      if (wins.length === 1) pts.push(`${w},${this.y(wins[0]).toFixed(1)}`);
      svg.append(svgEl('path', { d: `M0,${hgt} L${pts.join(' L')} L${w},${hgt} Z`, fill: 'var(--graph-white)' }));
      svg.append(svgEl('line', { x1: 0, x2: w, y1: hgt / 2, y2: hgt / 2, stroke: 'var(--line)', 'stroke-width': 1 }));
      svg.append(svgEl('path', { d: `M${pts.join(' L')}`, fill: 'none', stroke: 'var(--eval-line)', 'stroke-width': 1 }));
      this.data.classes.forEach((c, i) => {
        const color = c ? MARK[c] : undefined;
        if (!color || i >= wins.length) return;
        svg.append(svgEl('circle', { cx: this.x(i), cy: this.y(wins[i]), r: 3, fill: color }));
      });
      const cx = Math.min(w - 0.5, Math.max(0.5, this.x(this.current)));
      svg.append(svgEl('line', { x1: cx, x2: cx, y1: 0, y2: hgt, stroke: 'var(--accent)', 'stroke-width': 1 }));
    } else {
      svg.append(svgEl('line', { x1: 0, x2: w, y1: hgt / 2, y2: hgt / 2, stroke: 'var(--line)', 'stroke-width': 1 }));
    }
    this.hoverLine = svgEl('line', { x1: 0, x2: 0, y1: 0, y2: hgt, stroke: 'var(--text-3)', 'stroke-width': 1, 'stroke-dasharray': '2 2', visibility: 'hidden' });
    svg.append(this.hoverLine);
  }

  private hover(e: PointerEvent | null) {
    const i = e ? this.indexAt(e.clientX) : null;
    if (i === null || !this.hoverLine) {
      this.hoverLine?.setAttribute('visibility', 'hidden');
      this.tip.classList.remove('show');
      return;
    }
    const x = this.x(i);
    this.hoverLine.setAttribute('x1', String(x));
    this.hoverLine.setAttribute('x2', String(x));
    this.hoverLine.setAttribute('visibility', 'visible');
    this.tip.textContent = this.data.labels[i] ?? '';
    this.tip.style.left = `${Math.min(Math.max(x, 40), this.width - 40)}px`;
    this.tip.classList.add('show');
  }
}
