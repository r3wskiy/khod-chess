/**
 * In-page toast stack (round 7): top right under the top bar, newest first, max 3 cards (phone: 1, CSS), the rest
 * as «Ещё N приглашений» (opens «Друзья»). Region + one assertive live region; focus is never taken — F6 moves
 * to the newest card, Esc on a card = «Позже».
 */
import { TOAST_COPY } from '../../design/social.ts';
import { InviteCard, srText, type CardActions, type CardData } from './invite-card.ts';

const MAX = 3;
const PHONE = '(max-width: 699px)';

export class ToastStack {
  readonly el: HTMLElement;
  private live: HTMLElement;
  private more: HTMLButtonElement;
  private cards = new Map<string, InviteCard>();
  private timer = 0;

  constructor(onMore: () => void) {
    this.el = document.createElement('div');
    this.el.className = 'invites';
    this.el.setAttribute('role', 'region');
    this.el.setAttribute('aria-label', 'Приглашения');
    this.live = document.createElement('div');
    this.live.className = 'sr-only';
    this.live.setAttribute('aria-live', 'assertive');
    this.more = document.createElement('button');
    this.more.type = 'button';
    this.more.className = 'iv-more';
    this.more.hidden = true;
    this.more.addEventListener('click', onMore);
    this.el.append(this.live, this.more);
  }

  has(id: string) {
    return this.cards.has(id);
  }

  show(d: CardData, actions: CardActions) {
    const old = this.cards.get(d.id);
    if (old) return old.update(d);
    const c = new InviteCard(d, actions);
    this.cards.set(d.id, c);
    this.live.after(c.el); // newest first (right after the live region)
    this.live.textContent = srText(d);
    this.layout();
    if (!this.timer) this.timer = window.setInterval(() => this.tick(), 1000);
  }
  update(d: CardData) {
    this.cards.get(d.id)?.update(d);
  }
  remove(id: string) {
    const c = this.cards.get(id);
    if (!c) return;
    this.cards.delete(id);
    const gone = () => {
      c.el.remove();
      this.layout();
    };
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) gone();
    else {
      c.el.classList.add('leaving');
      c.el.addEventListener('animationend', gone, { once: true });
      setTimeout(gone, 260);
    }
    if (!this.cards.size) {
      clearInterval(this.timer);
      this.timer = 0;
    }
  }
  /** F6: focus the newest card's first button; false when there is none */
  focusNewest(): boolean {
    const first = [...this.cards.values()].pop();
    if (!first) return false;
    // newest = the last added
    first.focusFirst();
    return true;
  }
  private tick() {
    const now = Date.now();
    for (const c of this.cards.values()) c.tick(now);
  }
  private layout() {
    const all = [...this.el.querySelectorAll<HTMLElement>(':scope > .invite:not(.leaving)')];
    const max = matchMedia(PHONE).matches ? 1 : MAX;
    all.forEach((e, i) => (e.hidden = i >= max));
    const rest = all.length - max;
    this.more.hidden = rest <= 0;
    if (rest > 0) this.more.textContent = TOAST_COPY.more(rest);
  }
}
