/** Move list (grid 36px 1fr 1fr; horizontal strip on phones) with badges and a current ply. */
import type { MoveClass } from '../core/review.ts';
import { badge, h, sanRu } from './dom.ts';

export interface MoveItem {
  san: string;
  color: 'w' | 'b';
  moveNumber: number;
  cls?: MoveClass | null;
  /** badge computation in progress */
  pending?: boolean;
}

export class MoveList {
  readonly el: HTMLDivElement;
  private items: MoveItem[] = [];
  private current = 0;
  private cells: HTMLElement[] = [];
  onSelect: (ply: number) => void = () => {};

  private emptyText: string;

  constructor(emptyText = 'Ходов пока нет') {
    this.emptyText = emptyText;
    this.el = h('div.moves', { role: 'list', 'aria-label': 'Ходы партии' });
    this.el.addEventListener('click', (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>('[data-ply]');
      if (t) this.onSelect(Number(t.dataset.ply));
    });
    this.render();
  }

  set(items: MoveItem[], current: number) {
    this.items = items;
    this.current = current;
    this.render();
  }

  setCurrent(ply: number) {
    this.current = ply;
    for (const c of this.cells) c.classList.toggle('cur', Number(c.dataset.ply) === ply);
    this.scrollToCurrent();
  }

  private render() {
    const el = this.el;
    el.replaceChildren();
    this.cells = [];
    if (!this.items.length) {
      el.append(h('div.moves-empty', { text: this.emptyText }));
      return;
    }
    let i = 0;
    while (i < this.items.length) {
      const first = this.items[i];
      const row = h('div.mrow', { role: 'listitem' });
      row.append(h('span.n', { text: `${first.moveNumber}.` }));
      if (first.color === 'b') {
        row.append(h('span.m.empty', { text: '…' }));
        row.append(this.cell(first, i + 1));
        i += 1;
      } else {
        row.append(this.cell(first, i + 1));
        const second = this.items[i + 1];
        row.append(second ? this.cell(second, i + 2) : h('span.m.empty'));
        i += 2;
      }
      el.append(row);
    }
    this.scrollToCurrent();
  }

  private cell(item: MoveItem, ply: number): HTMLElement {
    const c = h('button.m', { type: 'button', 'data-ply': ply }, h('span.san', { text: sanRu(item.san) }));
    if (item.cls) c.append(badge(item.cls));
    else if (item.pending) c.append(h('span.q-pending', { 'aria-label': 'оценивается' }));
    if (ply === this.current) c.classList.add('cur');
    this.cells.push(c);
    return c;
  }

  private scrollToCurrent() {
    const cur = this.cells.find((c) => Number(c.dataset.ply) === this.current) ?? this.cells[this.cells.length - 1];
    if (!cur || !this.el.isConnected) return;
    // scroll only the list itself (never the page)
    const box = this.el;
    const cr = cur.getBoundingClientRect();
    const br = box.getBoundingClientRect();
    if (box.scrollHeight > box.clientHeight + 1) {
      if (cr.top < br.top) box.scrollTop += cr.top - br.top - 8;
      else if (cr.bottom > br.bottom) box.scrollTop += cr.bottom - br.bottom + 8;
    }
    if (box.scrollWidth > box.clientWidth + 1) {
      if (cr.left < br.left) box.scrollLeft += cr.left - br.left - 8;
      else if (cr.right > br.right) box.scrollLeft += cr.right - br.right + 8;
    }
  }
}
