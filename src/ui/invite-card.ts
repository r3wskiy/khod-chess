/**
 * The invitation toast card (round 7, DESIGN «Тост приглашения»): one markup for the page and for the Electron
 * toast window (src/toast-window.ts). Plain DOM, names only via textContent.
 */
import { avatarSvg, inviteGameLine, mmss, socialIcon, TOAST_COPY, type InviteInfo } from '../../design/social.ts';

export interface CardData {
  id: string;
  /** invite = game invitation, request = friend request */
  type: 'invite' | 'request';
  fp: string;
  name: string;
  game?: InviteInfo;
  /** local ms */
  expiresAt?: number;
  ttl?: number;
  /**
   * busy = my own online game is live: the card cannot throw it away (BUG-058) — its main button answers «я в
   * партии»; when the game is over the card turns back to «Принять»
   */
  state: 'open' | 'accepting' | 'expired' | 'busy';
  /** busy state: why «Принять» is not offered */
  note?: string;
}
export interface CardActions {
  accept(): void;
  later(): void;
}

const C = 2 * Math.PI * 22;
export const BUSY_NOTE = 'Вы сейчас в партии по сети — принять можно после неё';
const LOW_MS = 20_000;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function svgEl(html: string): Element {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild!;
}
const spinner = '<svg class="spin" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 4a8 8 0 1 0 8 8"/></svg>';

export function favatar(fp: string, size: number, pres?: 'on' | 'ingame' | 'off' | null): HTMLSpanElement {
  const s = el('span', 'fav');
  s.style.setProperty('--s', `${size}px`);
  s.append(svgEl(avatarSvg(fp, { size })));
  if (pres) s.append(el('i', `pres ${pres}`));
  return s;
}

let seq = 0;
export class InviteCard {
  readonly el: HTMLElement;
  data: CardData;
  private ring: SVGCircleElement | null = null;
  private time: HTMLElement | null = null;
  private acts: HTMLElement;
  private lineEl: HTMLElement;
  private nameId = `ivn-${++seq}`;
  private actions: CardActions;

  constructor(d: CardData, actions: CardActions) {
    this.data = d;
    this.actions = actions;
    const req = d.type === 'request';
    const fis = d.game?.kind === 'fischer';
    this.el = el('article', `invite${req ? ' request' : ''}${fis ? ' fischer' : ''}`);
    this.el.setAttribute('aria-labelledby', this.nameId);
    this.el.dataset.id = d.id;
    const av = el('div', 'iv-av');
    if (!req) {
      const ring = svgEl(`<svg class="iv-ring" viewBox="0 0 52 52" aria-hidden="true"><circle class="tr" cx="26" cy="26" r="22"/><circle class="pr" cx="26" cy="26" r="22" stroke-dasharray="${C.toFixed(2)}" stroke-dashoffset="0"/></svg>`);
      av.append(ring);
      this.ring = ring.querySelector('.pr');
    }
    av.append(favatar(d.fp, req ? 48 : 40));
    const badge = el('span', 'iv-badge');
    badge.append(el('i'));
    av.append(badge);
    const body = el('div', 'iv-body');
    const top = el('div', 'iv-top');
    top.append(el('span', 'iv-eyebrow', req ? TOAST_COPY.eyebrowRequest : TOAST_COPY.eyebrow));
    if (fis) top.append(el('span', 'iv-pill', '2 на 1'));
    if (!req) {
      this.time = el('span', 'iv-time');
      this.time.setAttribute('aria-hidden', 'true');
      top.append(this.time);
    }
    const name = el('div', 'iv-name', d.name.slice(0, 24));
    name.id = this.nameId;
    this.lineEl = el('div', 'iv-line');
    this.acts = el('div', 'iv-acts');
    body.append(top, name, this.lineEl, this.acts);
    this.el.append(av, body);
    this.el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.actions.later();
      }
    });
    this.render();
  }

  update(d: CardData) {
    const changed = d.state !== this.data.state || d.note !== this.data.note;
    this.data = d;
    if (changed) this.render();
    else this.tick();
  }

  private button(cls: string, label: string, ic: string | null, fn: () => void) {
    const b = el('button', cls);
    b.type = 'button';
    if (ic) b.append(svgEl(ic));
    b.append(label);
    b.addEventListener('click', fn);
    return b;
  }

  private render() {
    const d = this.data;
    const req = d.type === 'request';
    this.el.classList.toggle('accepting', d.state === 'accepting');
    this.el.classList.toggle('expired', d.state === 'expired');
    this.el.classList.toggle('busy', d.state === 'busy');
    // keyboard users keep their place when the buttons are rebuilt
    const hadFocus = this.el.contains(document.activeElement) && document.activeElement !== this.el;
    this.acts.replaceChildren();
    if (d.state === 'busy') {
      this.lineEl.textContent = d.note || BUSY_NOTE;
      const busy = this.button('btn-primary iv-accept iv-busy', 'Я в партии', null, () => this.actions.accept());
      busy.setAttribute('aria-label', `Ответить ${d.name}: я сейчас в партии`);
      busy.title = 'Друг узнает, что вы в партии, и сможет пригласить вас позже';
      this.acts.append(
        busy,
        this.button('btn-later iv-later', TOAST_COPY.later, null, () => this.actions.later()),
      );
    } else if (d.state === 'expired') {
      this.lineEl.textContent = TOAST_COPY.expired;
      if (this.time) this.time.hidden = true;
      this.acts.append(this.button('btn-later', 'Закрыть', null, () => this.actions.later()));
    } else if (d.state === 'accepting') {
      this.lineEl.textContent = d.game ? inviteGameLine(d.game) : '';
      const b = this.button('btn-primary', TOAST_COPY.accepting, spinner, () => {});
      b.setAttribute('aria-disabled', 'true');
      this.acts.append(b, this.button('btn-later', TOAST_COPY.later, null, () => {}));
    } else if (req) {
      this.lineEl.textContent = TOAST_COPY.request;
      this.acts.append(
        this.button('btn-primary iv-accept', TOAST_COPY.add, socialIcon('addFriend'), () => this.actions.accept()),
        this.button('btn-later iv-later', TOAST_COPY.later, null, () => this.actions.later()),
      );
    } else {
      this.lineEl.textContent = d.game ? inviteGameLine(d.game) : '';
      this.acts.append(
        this.button('btn-primary iv-accept', TOAST_COPY.accept, socialIcon('accept'), () => this.actions.accept()),
        this.button('btn-later iv-later', TOAST_COPY.later, null, () => this.actions.later()),
      );
    }
    if (hadFocus) this.focusFirst();
    this.tick();
  }

  /** countdown: ring + m:ss, yellow in the last 20 s */
  tick(now = Date.now()) {
    const d = this.data;
    if (d.type === 'request' || !d.expiresAt) return;
    const left = Math.max(0, d.expiresAt - now);
    const ttl = d.ttl || 120_000;
    if (this.time) this.time.textContent = mmss(left);
    if (this.ring && d.state !== 'accepting') this.ring.style.strokeDashoffset = (C * (1 - Math.min(1, left / ttl))).toFixed(2);
    this.el.classList.toggle('low', d.state === 'open' && left <= LOW_MS);
  }

  focusFirst() {
    this.el.querySelector<HTMLButtonElement>('button')?.focus();
  }
}

/** visually hidden announcement for screen readers */
export function srText(d: CardData, now = Date.now()): string {
  if (d.type === 'request') return `${d.name} ${TOAST_COPY.request}. Перейти к запросу — F6.`;
  return TOAST_COPY.sr(d.name, d.game ? inviteGameLine(d.game) : '', Math.max(0, (d.expiresAt ?? now) - now));
}
