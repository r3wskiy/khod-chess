/** Board column shared by screens: optional strips (phone player rows), eval bar + board. */
import { Board, type BoardOptions } from '../board.ts';
import { EvalBar } from '../evalbar.ts';
import { h } from './dom.ts';

export function boardColumn(opts: BoardOptions, withEval = true) {
  const board = new Board(opts);
  const evalBar = new EvalBar();
  const top = h('div.pstrip.pstrip-top');
  const bottom = h('div.pstrip.pstrip-bottom');
  const wrap = h('div.boardwrap', null, withEval ? evalBar.el : h('div.evalbar.off.none'), board.el);
  const el = h('div.boardcol', null, top, wrap, bottom);
  return { el, board, evalBar, top, bottom };
}

/** Labelled on/off switch (checkbox). */
export function toggle(label: string, checked: boolean, onChange: (on: boolean) => void): HTMLLabelElement {
  const input = h('input', { type: 'checkbox', role: 'switch' });
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  return h('label.toggle', null, h('span', { text: label }), input);
}

/** Segmented control. Returns the element and a setter for the selected value. */
export function segmented<T extends string | number>(
  label: string,
  options: { value: T; label: string; title?: string }[],
  value: T,
  onChange: (v: T) => void,
) {
  const seg = h('div.seg', { role: 'group', 'aria-label': label });
  const buttons = options.map((o) => {
    const b = h('button', { type: 'button', title: o.title ?? null, text: o.label, 'aria-pressed': String(o.value === value) });
    b.addEventListener('click', () => {
      set(o.value);
      onChange(o.value);
    });
    seg.append(b);
    return b;
  });
  const set = (v: T) => buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(options[i].value === v)));
  return { el: seg, set, buttons };
}
