/** Round-2 widgets: clocks, avatars, bot icons, mini board, colour/time pickers. */
import { BOTS, type Bot } from '../../design/bots.ts';
import { pieceUrl } from '../../design/pieces.ts';
import { parsePlacement } from '../board.ts';
import { TIME_CONTROLS, type TimeId } from '../app.ts';
import { segmented } from './boardview.ts';
import { h } from './dom.ts';

export function botFor(level: number): Bot {
  return BOTS.find((b) => b.level === level) ?? BOTS[2];
}

/** Inline bot icon (sized by CSS: .bi { width; height }). Ids inside are unique per level. */
export function botIcon(level: number, size?: number): HTMLSpanElement {
  const el = h('span.bi', { 'aria-hidden': 'true', html: botFor(level).icon });
  if (size) el.style.cssText = `width:${size}px;height:${size}px`;
  return el;
}

// ---------------------------------------------------------------- clocks

/** «4:51», under 20 s «19.4», never negative. */
export function fmtClock(ms: number): string {
  const t = Math.max(0, ms);
  if (t < 20_000) return (Math.floor(t / 100) / 10).toFixed(1);
  const s = Math.ceil(t / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export class ClockView {
  readonly el = h('div.clock', { role: 'timer', 'aria-live': 'off' });
  private last = '';
  set(ms: number, running: boolean) {
    const text = fmtClock(ms);
    if (text !== this.last) {
      this.el.textContent = text;
      this.last = text;
    }
    this.el.classList.toggle('run', running);
    this.el.classList.toggle('low', running && ms < 20_000);
  }
}

// ---------------------------------------------------------------- avatars

const AV_COLORS = ['#5f7d9c', '#8a6fb0', '#b0705f', '#5f9c86', '#9c8a5f', '#6f86b0'];
function hash(s: string): number {
  let x = 0;
  for (const ch of s) x = (x * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return x;
}

/** Circle with the first letter of the name; `dot` = connection state. */
export function avatar(name: string, opts: { me?: boolean; dot?: 'online' | 'waiting' | 'offline' | null } = {}): HTMLSpanElement {
  const letter = opts.me ? 'Я' : ([...name.trim()][0] ?? '?').toUpperCase();
  const el = h('span.av', { 'aria-hidden': 'true', text: letter });
  if (opts.me) el.classList.add('me');
  else el.style.background = AV_COLORS[hash(name) % AV_COLORS.length];
  if (opts.dot) el.append(h('span', { class: `cdot ${opts.dot}` }));
  return el;
}

// ---------------------------------------------------------------- mini board

/** Static board (no coordinates, not interactive). */
export function miniBoard(fen: string, opts: { lastMove?: { from: string; to: string } | null; orientation?: 'w' | 'b' } = {}): HTMLDivElement {
  const pos = parsePlacement(fen);
  const el = h('div.mini', { 'aria-hidden': 'true' });
  const flip = opts.orientation === 'b';
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const f = flip ? 7 - col : col;
      const r = flip ? row : 7 - row;
      const sq = 'abcdefgh'[f] + (r + 1);
      const cell = h('div.msq');
      if ((f + r) % 2 === 0) cell.classList.add('d');
      if (opts.lastMove && (opts.lastMove.from === sq || opts.lastMove.to === sq)) cell.classList.add('last');
      const p = pos.get(sq);
      if (p) cell.append(h('img', { src: pieceUrl(p), alt: '' }));
      el.append(cell);
    }
  }
  return el;
}

// ---------------------------------------------------------------- pickers

/** «Белые / Случайно / Чёрные» with a king on a light disc at the ends. */
export function colorPicker(value: 'w' | 'b' | 'random', onChange: (v: 'w' | 'b' | 'random') => void) {
  const seg = segmented<'w' | 'b' | 'random'>(
    'Цвет',
    [
      { value: 'w', label: 'Белые' },
      { value: 'random', label: 'Случайно' },
      { value: 'b', label: 'Чёрные' },
    ],
    value,
    onChange,
  );
  seg.buttons[0].prepend(h('img.pc', { src: pieceUrl('wK'), alt: '' }));
  seg.buttons[2].prepend(h('img.pc', { src: pieceUrl('bK'), alt: '' }));
  seg.el.classList.add('seg-wide');
  return seg;
}

export function timePicker(value: TimeId, onChange: (v: TimeId) => void) {
  const seg = segmented<TimeId>(
    'Контроль времени',
    TIME_CONTROLS.map((t) => ({ value: t.id, label: t.label })),
    value,
    onChange,
  );
  seg.el.classList.add('seg-wide');
  return seg;
}

/** «‹ Меню» + page title (+ optional subtitle). */
export function pageHead(title: string, onBack: () => void, sub?: string): HTMLDivElement {
  const back = h('button.back.btn-ghost', { type: 'button', 'aria-label': 'Назад в меню', onclick: onBack });
  back.append(h('span.back-ic', { html: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 6 8.5 12l6 6"/></svg>' }), h('span.back-l', { text: 'Меню' }));
  return h('div.phead', null, back, h('h1', { text: title }), sub ? h('p', { text: sub }) : null);
}
