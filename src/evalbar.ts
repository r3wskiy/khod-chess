/**
 * Eval bar: vertical 14px beside the board (desktop), horizontal 8px above it (phone, CSS).
 * White share = win% (PRODUCT formula). Hidden via visibility so the board never shifts.
 */
import type { Score } from './core/engine.ts';
import { MATE_CP } from './core/engine.ts';
import { winPercent } from './core/review.ts';
import { h } from './ui/dom.ts';

export class EvalBar {
  readonly el: HTMLDivElement;
  private fill: HTMLDivElement;
  private label: HTMLSpanElement;

  constructor() {
    this.fill = h('div.eval-w');
    this.label = h('span.eval-n');
    this.el = h('div.evalbar', { role: 'meter', 'aria-label': 'Оценка позиции', 'aria-valuemin': 0, 'aria-valuemax': 100 }, this.fill, this.label);
    this.set(null);
  }

  /** null = unknown (bar at 50%, no number). */
  set(score: Score | null) {
    const pct = score ? winPercent(score) : 50;
    this.el.style.setProperty('--w', `${pct.toFixed(1)}%`);
    this.el.setAttribute('aria-valuenow', pct.toFixed(0));
    if (!score) {
      this.label.textContent = '';
      return;
    }
    const whiteBetter = score.mate !== undefined ? score.mate > 0 : (score.cp ?? 0) >= 0;
    this.label.textContent = short(score);
    this.label.dataset.side = whiteBetter ? 'w' : 'b';
  }

  setVisible(on: boolean) {
    this.el.classList.toggle('off', !on);
  }

  /** White at the bottom (orientation 'w') or at the top (flipped board). */
  setOrientation(c: 'w' | 'b') {
    this.el.dataset.flip = c === 'b' ? '1' : '';
  }
}

function short(s: Score): string {
  if (s.mate !== undefined && s.mate !== 0) return `M${Math.abs(s.mate)}`;
  const cp = s.cp ?? 0;
  if (Math.abs(cp) >= MATE_CP) return '#';
  const v = Math.abs(cp / 100);
  return v >= 10 ? v.toFixed(0) : v.toFixed(1);
}
