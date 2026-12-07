/** Small DOM helpers shared by all screens. */
import type { MoveClass } from '../core/review.ts';
import { CLASS_LABELS } from '../core/review.ts';

type Attrs = Record<string, string | number | boolean | null | undefined | EventListener>;
type Child = Node | string | number | null | undefined | false;

/** h('button.btn-primary', { onclick }, 'Текст') — tag with optional .classes and #id. */
export function h<K extends keyof HTMLElementTagNameMap>(
  spec: K | `${K}.${string}` | `${K}#${string}`,
  attrs: Attrs | null = null,
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const m = /^([a-z0-9]+)((?:[.#][\w-]+)*)$/.exec(spec)!;
  const el = document.createElement(m[1] as K);
  for (const part of m[2].match(/[.#][\w-]+/g) ?? []) {
    if (part[0] === '.') el.classList.add(part.slice(1));
    else el.id = part.slice(1);
  }
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
      else if (k === 'text') el.textContent = String(v);
      else if (k === 'html') el.innerHTML = String(v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el: Element, children: (Child | Child[])[]) {
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
}

export function clear(el: Element, ...children: (Child | Child[])[]) {
  el.replaceChildren();
  append(el, children);
}

// ---------------------------------------------------------------- chess text

const RU_PIECE: Record<string, string> = { K: 'Кр', Q: 'Ф', R: 'Л', B: 'С', N: 'К' };

/** SAN with Russian piece letters (Кр Ф Л С К) for display. PGN export stays English. */
export function sanRu(san: string): string {
  return san.replace(/^[KQRBN]/, (p) => RU_PIECE[p]).replace(/=([QRBN])/, (_, p) => '=' + RU_PIECE[p]);
}

export const CLASS_CSS: Record<MoveClass, string> = {
  best: 'q-best',
  excellent: 'q-excellent',
  good: 'q-good',
  inaccuracy: 'q-inacc',
  mistake: 'q-mistake',
  blunder: 'q-blunder',
  only: 'q-only',
};

export const CLASS_SYMBOL: Record<MoveClass, string> = {
  best: '★',
  excellent: '✓',
  good: '•',
  inaccuracy: '?!',
  mistake: '?',
  blunder: '??',
  only: '!',
};

/** Order in which badges are listed (counts row, legend). */
export const CLASS_ORDER: MoveClass[] = ['best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder', 'only'];

export function badge(cls: MoveClass): HTMLSpanElement {
  return h('span', {
    class: `q ${CLASS_CSS[cls]}`,
    title: CLASS_LABELS[cls],
    'aria-label': CLASS_LABELS[cls],
    text: CLASS_SYMBOL[cls],
  });
}

export function colorName(c: 'w' | 'b', form: 'gen' | 'nom' = 'nom'): string {
  if (form === 'gen') return c === 'w' ? 'белых' : 'чёрных';
  return c === 'w' ? 'Белые' : 'Чёрные';
}

export function fmtAcc(x: number | null | undefined): string {
  return x == null ? '—' : x.toFixed(1);
}

export function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }) +
    ' ' + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

export function resultText(result: string): string {
  return result === '1-0' ? '1–0' : result === '0-1' ? '0–1' : result === '1/2-1/2' ? '½–½' : '*';
}

// ---------------------------------------------------------------- clipboard

/**
 * Copy text inside a click handler. navigator.clipboard first, then the
 * execCommand fallback (sandboxed iframes may deny the async API). Returns success.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = h('textarea', { 'aria-hidden': 'true', readonly: true });
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** Button that copies `get()` and shows «Скопировано» for a moment. */
export function copyButton(label: string, get: () => string, cls = ''): HTMLButtonElement {
  const btn = h('button', { type: 'button', class: cls || null, text: label });
  let timer = 0;
  btn.addEventListener('click', async () => {
    const ok = await copyText(get());
    btn.textContent = ok ? 'Скопировано' : 'Не удалось скопировать';
    clearTimeout(timer);
    timer = window.setTimeout(() => (btn.textContent = label), 1600);
  });
  return btn;
}

/** A button that needs a second click within 3 s (replacement for confirm()). */
export function confirmButton(label: string, confirmLabel: string, cls: string, action: () => void): HTMLButtonElement {
  const btn = h('button', { type: 'button', class: cls, text: label });
  let armed = false;
  let timer = 0;
  const reset = () => {
    armed = false;
    btn.textContent = label;
    btn.classList.remove('armed');
  };
  btn.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      btn.textContent = confirmLabel;
      btn.classList.add('armed');
      timer = window.setTimeout(reset, 3000);
      return;
    }
    clearTimeout(timer);
    reset();
    action();
  });
  return btn;
}

export function isTypingTarget(t: EventTarget | null): boolean {
  return t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
}

/** Observe an element's content width (rounded px); calls back immediately when known. */
export function observeWidth(el: Element, cb: (w: number) => void): ResizeObserver {
  let last = -1;
  const ro = new ResizeObserver((entries) => {
    const w = Math.round(entries[0].contentRect.width);
    if (w !== last && w > 0) {
      last = w;
      cb(w);
    }
  });
  ro.observe(el);
  return ro;
}

const ICONS: Record<string, string> = {
  menu: '<path d="M4 10.5 12 4l8 6.5V20H4z"/><path d="M10 20v-5h4v5"/>',
  play: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 12h16M12 4v16"/><path d="M4 4h8v8H4zM12 12h8v8h-8z" fill="currentColor" stroke="none" opacity=".35"/>',
  review: '<circle cx="10.5" cy="10.5" r="6"/><path d="m15 15 5 5M7.5 11.5l2 2 3.5-4"/>',
  train: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r=".8" fill="currentColor"/>',
  progress: '<path d="M4 19h16"/><path d="M5 15l4.5-4.5 3.5 3L19 7"/><path d="M15 7h4v4"/>',
  bot: '<rect x="5" y="7" width="14" height="11" rx="3"/><path d="M12 7V4M9.5 12h.01M14.5 12h.01M9.5 15h5"/>',
  net: '<circle cx="7" cy="8" r="3"/><circle cx="17" cy="16" r="3"/><path d="M9.5 9.8 14.5 14.2"/><path d="M3.5 19c.5-2.5 2-4 3.5-4M20.5 5c-.5 2.5-2 4-3.5 4"/>',
  theme: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor" stroke="none"/>',
  gear: '<path d="M10.3 3.5h3.4l.5 2.4 1.6.9 2.3-.8 1.7 2.9-1.8 1.6v1.9l1.8 1.6-1.7 2.9-2.3-.8-1.6.9-.5 2.4h-3.4l-.5-2.4-1.6-.9-2.3.8-1.7-2.9 1.8-1.6v-1.9L4.2 8.9l1.7-2.9 2.3.8 1.6-.9z"/><circle cx="12" cy="12" r="2.8"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5"/><circle cx="12" cy="7.8" r=".6" fill="currentColor"/>',
  soundOn: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4.5 4.5 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11"/>',
  soundOff: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>',
  download: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19h14"/>',
  open: '<path d="M14 5h5v5M19 5l-8 8"/><path d="M17 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4"/>',
  back: '<path d="M14.5 6 8.5 12l6 6"/>',
  copy: '<rect x="8" y="8" width="11" height="11" rx="2"/><path d="M5 15V6a1 1 0 0 1 1-1h9"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  playSound: '<path d="M8 5.5v13l10-6.5z"/>',
};

/** Inline stroke icon (24×24 grid, currentColor). */
export function icon(name: keyof typeof ICONS | string): SVGSVGElement {
  const wrap = document.createElement('span');
  wrap.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ''}</svg>`;
  return wrap.firstElementChild as SVGSVGElement;
}

/** Russian plural: plural(5, 'партия', 'партии', 'партий') → 'партий'. */
export function plural(n: number, one: string, few: string, many: string): string {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
}
