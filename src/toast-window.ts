/**
 * Electron invitation toast window (round 7): a transparent, frameless, always-on-top window in the screen corner
 * (desktop/main.cjs). The main window's renderer owns the invitations and sends the cards to show; buttons go back
 * through the main process (desktop/toast-preload.cjs → IPC) to the main window, which restores itself and joins.
 */
import '../design/tokens.css';
import './styles.css';
import '../design/social.css';
import './social.css';
import { InviteCard, type CardData } from './ui/invite-card.ts';

interface ToastBridge {
  onCards(fn: (cards: CardData[], o: { bottom: boolean; theme: string | null }) => void): void;
  act(id: string, action: 'accept' | 'later'): void;
  hover(inside: boolean): void;
  height(px: number): void;
}
const bridge = (globalThis as { khodToast?: ToastBridge }).khodToast;
const stack = document.querySelector<HTMLElement>('.invites')!;
const cards = new Map<string, InviteCard>();

function sync(list: CardData[], o: { bottom: boolean; theme: string | null }) {
  stack.classList.toggle('bottom', o.bottom);
  if (o.theme === 'light' || o.theme === 'dark') document.documentElement.dataset.theme = o.theme;
  else delete document.documentElement.dataset.theme;
  const ids = new Set(list.map((c) => c.id));
  for (const [id, c] of cards) {
    if (!ids.has(id)) {
      cards.delete(id);
      c.el.classList.add('leaving');
      setTimeout(() => {
        c.el.remove();
        report();
      }, 200);
    }
  }
  for (const d of list) {
    const c = cards.get(d.id);
    if (c) c.update(d);
    else {
      const card = new InviteCard(d, {
        accept: () => bridge?.act(d.id, 'accept'),
        later: () => bridge?.act(d.id, 'later'),
      });
      cards.set(d.id, card);
      stack.prepend(card.el);
    }
  }
  report();
}
/**
 * The window is sized to the cards: on Linux it is not click-through (BUG-060), so an empty transparent part would
 * swallow clicks meant for what is below. `body.scrollHeight` never goes below the window height — measure the stack.
 */
function report() {
  const cs = getComputedStyle(document.body);
  const h = stack.getBoundingClientRect().height + (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  if (h > 0) bridge?.height(Math.ceil(h));
}
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => report()).observe(stack);
setInterval(() => {
  const now = Date.now();
  for (const c of cards.values()) c.tick(now);
}, 1000);

// clicks pass through the transparent parts of the window
document.addEventListener('mousemove', (e) => {
  const over = !!(e.target as Element | null)?.closest?.('.invite');
  bridge?.hover(over);
});
document.addEventListener('mouseleave', () => bridge?.hover(false));
bridge?.onCards(sync);
