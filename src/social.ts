/**
 * Friends & invitations — app glue (round 7): the FriendsService (core/friends.ts) for the standalone builds, the
 * in-page toast stack, sounds, the site's system notifications (service worker) and the desktop toast window /
 * tray (Electron preload API). The Claude artifact has no access to the relay brokers: `social.available` is false
 * there and the «Друзья» screen explains where friends work.
 */
import { webNotification, type InviteInfo } from '../design/social.ts';
import type { SocialSoundName } from '../design/social-sounds.ts';
import { go, settings, store } from './app.ts';
import type { Friend, FriendsService, FriendsStatus, IncomingRequest } from './core/friends.ts';
import { LATE_ANSWER_MS, type InInvite, type OutInvite } from './core/invites.ts';
import { inviteRooms } from './screens/online.ts';
import { sfxSocial, unlockAudio } from './sound.ts';
import { STANDALONE } from './target.ts';
import type { CardData } from './ui/invite-card.ts';
import { ToastStack } from './ui/toasts.ts';

export type { Friend, IncomingRequest, InInvite, OutInvite, FriendsStatus };

/** Electron preload API (desktop/preload.cjs), round 7 part */
export interface DesktopBridge {
  platform: string;
  version: string;
  showToasts?(cards: CardData[]): void;
  onToastAction?(fn: (a: { id: string; action: 'accept' | 'later' | 'decline' }) => void): void;
  onNavigate?(fn: (screen: string) => void): void;
  setTray?(info: { online: number; invites: number }): void;
  prefs?(): Promise<{ background: boolean; inviteSound: boolean; dndUntil: number }>;
  setPref?(key: 'background' | 'inviteSound', value: boolean): void;
  onPrefs?(fn: (p: { background: boolean; inviteSound: boolean; dndUntil: number }) => void): void;
  setTheme?(theme: string): void;
  windowFocused?(): boolean;
}
export function desktopBridge(): DesktopBridge | null {
  if (!STANDALONE) return null;
  const d = (globalThis as { khodDesktop?: DesktopBridge }).khodDesktop;
  return d && typeof d === 'object' ? d : null;
}

const listeners = new Set<() => void>();
function changed() {
  for (const fn of listeners) fn();
}

export const SITE_URL = 'https://r3wskiy.github.io/khod-chess/';
export const RELEASES_URL = 'https://github.com/r3wskiy/khod-chess/releases/latest';

let svc: FriendsService | null = null;
let svcReady: Promise<FriendsService | null> | null = null;
let toasts: ToastStack | null = null;
let deskPrefs = { background: true, inviteSound: true, dndUntil: 0 };
/** invites shown in the desktop toast window */
const inWindow = new Set<string>();
const requestToasts = new Set<string>();
/**
 * The room that my waiting invitations point to, with the composer's choice. One room at a time: a second friend
 * invited while the first one has not answered gets the same room (BUG-057) — whoever accepts first plays, the
 * other invitation is cancelled.
 */
const hosted = new Map<string, { kind: 'game' | 'fischer'; color: 'w' | 'b' | 'random'; time: string }>();

export const social = {
  available: STANDALONE,
  service: () => svc,
  ready: () => svcReady ?? Promise.resolve(null),
  onChange(fn: () => void) {
    listeners.add(fn);
    return () => void listeners.delete(fn);
  },
  status(): FriendsStatus {
    return svc ? svc.status() : STANDALONE ? 'connecting' : 'off';
  },
  /** badge: incoming friend requests + unanswered invitations */
  badge(): number {
    if (!svc) return 0;
    return svc.incomingRequests().length + svc.invites.open().length;
  },
  desktop: () => desktopBridge(),
  desktopPrefs: () => deskPrefs,
  setDesktopPref(key: 'background' | 'inviteSound', value: boolean) {
    deskPrefs = { ...deskPrefs, [key]: value };
    desktopBridge()?.setPref?.(key, value);
    changed();
  },
  /** my own online game is live (invitations cannot be accepted right now) */
  busy: () => inviteRooms.busy(),
  acceptInvite,
  declineInvite,
  laterInvite,
  sendInvite,
  cancelInvite,
  notificationState,
  requestNotifications,
};

// ---------------------------------------------------------------- start

export function initSocial() {
  if (!__KHOD_STANDALONE__) return;
  toasts = new ToastStack(() => go('friends'));
  document.body.append(toasts.el);
  svcReady = (async () => {
    const [{ FriendsService }, relay] = await Promise.all([import('./core/friends.ts'), import('./core/room-relay.ts')]);
    const s = new FriendsService({
      store,
      brokers: relay.relayBrokers(),
      connect: relay.mqttJsConnect(),
      name: () => settings.onlineName,
      activity,
      sync: true,
    });
    svc = s;
    s.on((e) => {
      switch (e.type) {
        case 'invite':
          onNewInvite(e.invite);
          break;
        case 'inviteIn':
          onInviteChange(e.invite);
          break;
        case 'inviteOut':
          onOutChange(e.invite);
          break;
        case 'request':
          sound('friendRequest');
          showRequestToast(e.request);
          break;
        case 'friendAdded':
          sound('friendAdded');
          break;
      }
      if (e.type === 'change' || e.type === 'status') {
        syncRequestToasts();
        changed();
        updateDesktop();
      }
    });
    await s.start().catch(() => {});
    changed();
    return s;
  })();
  // a room left by hand / replaced: the invitations into it are cancelled (the friend would find no game)
  inviteRooms.onGone((code) => {
    hosted.delete(code);
    for (const inv of [...(svc?.invites.out.values() ?? [])]) if (inv.room === code && inv.state === 'waiting') void svc?.cancelInvite(inv.to);
  });
  // activity → presence (friends see «в партии»)
  setInterval(() => svc?.activityChanged(), 10_000);
  // my game started / ended: open cards switch between «Принять» and «я в партии»
  let wasBusy = false;
  setInterval(() => {
    const b = inviteRooms.busy();
    if (b === wasBusy || !svc) return;
    wasBusy = b;
    for (const inv of svc.invites.open()) toasts?.update(cardOf(inv));
    updateDesktop();
    changed();
  }, 500);
  // site: answers from the system notification (service worker)
  navigator.serviceWorker?.addEventListener?.('message', (e: MessageEvent) => {
    const m = e.data as { type?: string; id?: string } | null;
    if (!m || typeof m.id !== 'string') return;
    if (m.type === 'invite-accept') void acceptInvite(m.id);
    else if (m.type === 'invite-decline') void declineInvite(m.id);
  });
  const desk = desktopBridge();
  if (desk) {
    // the toast window may ring before any click in the main window
    unlockAudio();
    void desk.prefs?.().then((p) => {
      if (p) deskPrefs = p;
      changed();
    });
    desk.onPrefs?.((p) => {
      deskPrefs = p;
      changed();
    });
    desk.onToastAction?.(({ id, action }) => {
      if (action === 'accept') void acceptInvite(id);
      else if (action === 'decline') void declineInvite(id);
      else laterInvite(id);
    });
    desk.onNavigate?.((screen) => {
      if (screen === 'friends') go('friends');
    });
  }
  // F6: to the newest toast (the toast never takes focus by itself)
  window.addEventListener('keydown', (e) => {
    if (e.key === 'F6' && toasts?.focusNewest()) e.preventDefault();
  });
}

/** call on navigation: presence follows the player into / out of a game */
export function socialActivityChanged() {
  svc?.activityChanged();
}

function activity(): { state: 'online' | 'ingame'; moves?: number } {
  const screen = document.documentElement.dataset.screen;
  const online = inviteRooms.activity();
  if (online && screen === 'online') return { state: 'ingame', moves: online.moves };
  if (screen === 'fischer' || screen === 'play') return { state: 'ingame' };
  return { state: 'online' };
}

function dnd() {
  return deskPrefs.dndUntil > Date.now();
}
function sound(name: SocialSoundName) {
  if (dnd()) return;
  if (desktopBridge() && !deskPrefs.inviteSound && (name === 'inviteReceived' || name === 'friendRequest')) return;
  sfxSocial(name);
}

// ---------------------------------------------------------------- cards

function friendName(fp: string): string {
  return svc?.friend(fp)?.name ?? 'Друг';
}
export function inviteInfo(inv: { kind: 'game' | 'fischer'; color: 'w' | 'b' | 'random'; time: string }): InviteInfo {
  return { kind: inv.kind, color: inv.color, time: inv.time };
}
function cardOf(inv: InInvite): CardData {
  // my own online game is live: «Принять» would throw it away — the card offers «я в партии» instead (BUG-058)
  const state = inv.state === 'accepting' || inv.state === 'accepted' ? 'accepting' : inv.state === 'expired' ? 'expired' : inviteRooms.busy() ? 'busy' : 'open';
  return { id: inv.id, type: 'invite', fp: inv.from, name: friendName(inv.from), game: inviteInfo(inv), expiresAt: inv.expiresAt, ttl: inv.expiresAt - inv.receivedAt, state };
}
function cardActions(id: string) {
  return { accept: () => void acceptInvite(id), later: () => laterInvite(id) };
}

function onNewInvite(inv: InInvite) {
  const card = cardOf(inv);
  const desk = desktopBridge();
  const focused = desk?.windowFocused ? desk.windowFocused() : document.hasFocus();
  const windowToast = !!desk?.showToasts && !focused && !dnd();
  if (windowToast) {
    inWindow.add(inv.id);
    updateDesktop();
  } else toasts?.show(card, cardActions(inv.id));
  // in my own game on the clock: the toast only, no sound
  if (!inviteRooms.busy()) sound('inviteReceived');
  if (!desk && document.visibilityState === 'hidden') void systemNotification(inv);
}

function onInviteChange(inv: InInvite) {
  const card = cardOf(inv);
  if (inv.state === 'expired') {
    toasts?.update(card);
    setTimeout(() => toasts?.remove(inv.id), 1500);
    void closeSystemNotification(inv.id);
  } else if (inv.state === 'accepting') {
    toasts?.update(card);
  } else if (inv.state === 'accepted') {
    toasts?.update(card);
    setTimeout(() => toasts?.remove(inv.id), 900);
    void closeSystemNotification(inv.id);
  } else if (inv.state === 'later') {
    toasts?.remove(inv.id);
  } else if (inv.state !== 'pending') {
    // declined, cancelled by the sender, replaced by a newer one
    toasts?.remove(inv.id);
    void closeSystemNotification(inv.id);
  }
  if (inv.state !== 'pending') {
    const keep = inv.state === 'accepting';
    if (!keep && inWindow.delete(inv.id)) updateDesktop();
    else if (keep) updateDesktop();
  }
  changed();
}

/** other invitations into the same room that may still be answered */
function othersFor(room: string, except: string): OutInvite[] {
  const t = Date.now();
  return [...(svc?.invites.out.values() ?? [])].filter((o) => o.room === room && o.id !== except && (o.state === 'waiting' || (o.state === 'expired' && t - o.expiresAt <= LATE_ANSWER_MS)));
}
/** nobody is coming into the room any more: drop it (only if nobody came) */
function maybeDrop(inv: OutInvite) {
  if (othersFor(inv.room, inv.id).length) return;
  // another friend accepted this very room: it is the game now
  if ([...(svc?.invites.out.values() ?? [])].some((o) => o.room === inv.room && o.state === 'accepted')) return;
  hosted.delete(inv.room);
  inviteRooms.drop(inv.room);
}

function onOutChange(inv: OutInvite) {
  if (inv.state === 'accepted') {
    sound('inviteAccepted');
    // the seat is taken: other friends invited into the same room are told the invitation is off
    hosted.delete(inv.room);
    for (const o of othersFor(inv.room, inv.id)) if (o.state === 'waiting') void svc?.cancelInvite(o.to);
    // the room is ours and waits: show it (a coop room moves on to «Фишер» by itself when the friend arrives)
    if (inv.kind === 'game') setTimeout(() => go('online'), 600);
  } else if (inv.state === 'declined') {
    sound('inviteDeclined');
    maybeDrop(inv);
  } else if (inv.state === 'expired') {
    sound('inviteDeclined');
    // a «Принять» from the friend's last second may still be on its way (BUG-053): keep the room a little longer
    setTimeout(() => {
      if (inv.state === 'expired') maybeDrop(inv);
    }, LATE_ANSWER_MS + 500);
  } else if (inv.state === 'cancelled') maybeDrop(inv);
  changed();
}

function showRequestToast(r: IncomingRequest) {
  if (document.documentElement.dataset.screen === 'friends') return; // visible in the list already
  requestToasts.add(r.fp);
  toasts?.show(
    { id: 'req-' + r.fp, type: 'request', fp: r.fp, name: r.name, state: 'open' },
    {
      accept: () => {
        toasts?.remove('req-' + r.fp);
        void svc?.acceptRequest(r.fp);
      },
      later: () => toasts?.remove('req-' + r.fp),
    },
  );
}
/** a request answered elsewhere (list, other tab): its toast goes */
function syncRequestToasts() {
  if (!svc) return;
  const open = new Set(svc.incomingRequests().map((r) => r.fp));
  for (const fp of [...requestToasts]) {
    if (!open.has(fp)) {
      requestToasts.delete(fp);
      toasts?.remove('req-' + fp);
    }
  }
}

function updateDesktop() {
  const desk = desktopBridge();
  if (!desk || !svc) return;
  const cards: CardData[] = [];
  for (const id of inWindow) {
    const inv = svc.invites.in.get(id);
    if (!inv) {
      inWindow.delete(id);
      continue;
    }
    cards.push(cardOf(inv));
  }
  desk.showToasts?.(cards.slice(0, 3));
  desk.setTray?.({ online: svc.friends().filter((f) => f.presence !== 'offline').length, invites: svc.invites.open().length });
}

// ---------------------------------------------------------------- answers

async function acceptInvite(id: string) {
  const s = svc;
  if (!s) return;
  // my own online game is live: a press on the card / strip never throws it away (BUG-058) — the friend is told
  // «в партии» (the card said so before the press) and can invite again after the game
  if (inviteRooms.busy()) {
    await s.answerInvite(id, 'busy');
    return;
  }
  const inv = await s.answerInvite(id, 'accept');
  if (!inv) return;
  toasts?.update(cardOf(inv));
  sound('inviteAccepted');
  // join at once: the online screen picks ordinary vs «Фишер» room by the code
  go('online', { online: { join: inv.room } });
  setTimeout(() => {
    s.invites.joined(id);
    if (inWindow.delete(id)) updateDesktop();
  }, 1200);
}
async function declineInvite(id: string) {
  await svc?.answerInvite(id, 'decline');
}
function laterInvite(id: string) {
  const inv = svc?.invites.in.get(id);
  if (inv && (inv.state === 'expired' || inv.state === 'cancelled')) {
    toasts?.remove(id);
    if (inWindow.delete(id)) updateDesktop();
    return;
  }
  void svc?.answerInvite(id, 'later');
  toasts?.remove(id);
  if (inWindow.delete(id)) updateDesktop();
}

/** create a room and invite a friend into it; an error text or null */
async function sendInvite(fp: string, o: { kind: 'game' | 'fischer'; color: 'w' | 'b' | 'random'; time: string }): Promise<string | null> {
  const s = svc;
  if (!s) return 'Друзья недоступны';
  if (!s.connected()) return 'Нет связи с ретрансляторами — попробуйте позже';
  if (inviteRooms.busy()) return 'Сначала закончите текущую партию по сети';
  if (!s.canInvite(fp)) return null;
  const want = { kind: o.kind, color: o.color, time: o.kind === 'fischer' ? 'none' : o.time };
  // one room at a time (BUG-057): another friend's invitation is still open → the same room, same settings
  let room: string | null = null;
  for (const [code, h] of hosted) {
    if (!othersFor(code, '').length) {
      hosted.delete(code);
      continue;
    }
    if (h.kind !== want.kind || h.color !== want.color || h.time !== want.time) {
      const first = [...s.invites.out.values()].find((x) => x.room === code && x.state === 'waiting');
      const who = first ? friendName(first.to).split(' ')[0] : '';
      return `Сначала дождитесь ответа${who ? ` от ${who}` : ''} или отмените то приглашение — пока ждёт одна партия`;
    }
    room = code;
  }
  let fresh = false;
  if (!room) {
    const r = await inviteRooms.host(o.kind, o.color, o.time as never);
    if (r && typeof r === 'object') return r.error;
    if (!r) return 'Не удалось создать партию. Проверьте связь и попробуйте ещё раз';
    room = r;
    fresh = true;
    hosted.set(room, want);
  }
  // the friend plays the other colour; in «Вдвоём против Фишера» both are one team — the same colour (BUG-056)
  const theirs = o.kind === 'fischer' ? o.color : o.color === 'w' ? 'b' : o.color === 'b' ? 'w' : 'random';
  const inv = await s.invite(fp, { kind: o.kind, room, color: theirs, time: want.time });
  if (!inv) {
    if (fresh && !othersFor(room, '').length) {
      hosted.delete(room);
      inviteRooms.drop(room);
    }
    return 'Не удалось отправить приглашение — попробуйте ещё раз';
  }
  return null;
}
async function cancelInvite(fp: string) {
  await svc?.cancelInvite(fp);
}

// ---------------------------------------------------------------- site: system notifications

export type NotifState = 'unsupported' | 'default' | 'granted' | 'denied';
function notificationState(): NotifState {
  if (!STANDALONE || desktopBridge() || typeof Notification === 'undefined' || !('serviceWorker' in navigator)) return 'unsupported';
  return Notification.permission as NotifState;
}
/** only from the button on the «Друзья» screen */
async function requestNotifications(): Promise<NotifState> {
  if (notificationState() === 'unsupported') return 'unsupported';
  try {
    await Notification.requestPermission();
  } catch {
    /* old Safari: callback form — ignore */
  }
  changed();
  return notificationState();
}
async function systemNotification(inv: InInvite) {
  if (notificationState() !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return;
    const icon = new URL('icons/icon-192.png', document.baseURI).href;
    const n = webNotification(friendName(inv.from), inviteInfo(inv), inv.id, icon);
    const maxActions = (Notification as unknown as { maxActions?: number }).maxActions ?? 0;
    const options = { ...n.options, body: maxActions >= 2 ? n.options.body : n.bodyNoActions, timestamp: Date.now() };
    await reg.showNotification(n.title, options as NotificationOptions);
  } catch {
    /* the toast in the page is there anyway */
  }
}
async function closeSystemNotification(id: string) {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    for (const n of (await reg?.getNotifications({ tag: `khod-invite-${id}` })) ?? []) n.close();
  } catch {
    /* ignore */
  }
}
