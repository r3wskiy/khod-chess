// «Ход» — friends & invitations (round 7): avatars, friend code, icons, copy.
// Spec: DESIGN.md → «Раунд 7». Styles: social.css. Sounds: social-sounds.ts.
// Everything here is pure (no DOM), deterministic and safe to run in Node (preview builder) and in the app.

// ================================================================= avatar «Ромб»
// A friend's avatar is drawn from their public-key fingerprint, not from their name: two friends called «Аня»
// still look different, and a stranger cannot copy someone's picture by copying their name.
// Picture: a soft round tile in one of 8 calm colours, with the brand rhombus on it — a 4×4 fragment of a
// chessboard turned 45°. Some squares are «lit» (like a highlighted move), mirrored around the vertical axis,
// plus one small «legal-move dot» on the axis. ≈ 3 + 10 + 2 = 15 bits of visual difference.

/** 8 mid-tone colours, readable with white details, distinct from the move-quality palette, no gold (Fischer). */
export const AVATAR_COLORS = ['#5f7d9c', '#8a6fb0', '#b0705f', '#4f9a80', '#9c8a5f', '#6f86b0', '#7f9a5a', '#a0668a'] as const;

/** FNV-1a 32-bit over a string, with a seed — enough mixing for a picture. */
function fnv(s: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // final avalanche (murmur3 fmix)
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0; h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0; h ^= h >>> 16;
  return h >>> 0;
}

export interface AvatarSpec {
  color: string;
  /** 4×4, row-major, true = lit square (symmetric: lit[r][c] === lit[c][r]) */
  lit: boolean[][];
  /** index 0..3 on the main diagonal (= vertical axis after the 45° turn) */
  dot: number;
}

/** Deterministic avatar parameters from any key string (fingerprint `k…`, public key, or friend code). */
export function avatarSpec(key: string): AvatarSpec {
  const a = fnv(key), b = fnv(key, 0x9e3779b9);
  const color = AVATAR_COLORS[a & 7];
  // 10 unique cells of a symmetric 4×4: (r,c) with c ≥ r
  const cells: [number, number][] = [];
  for (let r = 0; r < 4; r++) for (let c = r; c < 4; c++) cells.push([r, c]);
  let bits = (a >>> 3) & 0x3ff;
  // balance: 3…5 lit unique cells looks like a pattern, not noise / not a blob
  const count = (x: number) => { let n = 0; while (x) { n += x & 1; x >>>= 1; } return n; };
  if (count(bits) > 5) bits = ~bits & 0x3ff;
  for (let j = b % 10; count(bits) < 3; j = (j + 3) % 10) bits |= 1 << j;
  const lit = [0, 1, 2, 3].map(() => [false, false, false, false]);
  cells.forEach(([r, c], i) => { if (bits & (1 << i)) { lit[r][c] = true; lit[c][r] = true; } });
  return { color, lit, dot: (b >>> 4) & 3 };
}

let avatarSeq = 0;
/**
 * Avatar SVG string (viewBox 40). Sizes: 28 (inline), 40 (list), 48 (toast), 72 (profile / «мой код»).
 * `title` adds an accessible name; without it the SVG is aria-hidden (the name is printed next to it anyway).
 */
export function avatarSvg(key: string, opts: { size?: number; title?: string } = {}): string {
  const { color, lit, dot } = avatarSpec(key);
  const size = opts.size ?? 40;
  const id = `khav${(++avatarSeq).toString(36)}`;
  const cell = 5, o = 10; // 4×4 cells of 5 → 20×20 square centred in 40, turned 45°
  let sq = '';
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      const dark = (r + c) % 2 === 1;
      const fill = lit[r][c] ? '#ffffff' : dark ? 'rgba(0,0,0,.16)' : 'rgba(255,255,255,.26)';
      const op = lit[r][c] ? ' fill-opacity=".92"' : '';
      sq += `<rect x="${o + c * cell}" y="${o + r * cell}" width="${cell}" height="${cell}" fill="${fill}"${op}/>`;
    }
  }
  const d = o + dot * cell + cell / 2;
  const dotFill = lit[dot][dot] ? color : '#ffffff';
  const a11y = opts.title ? `role="img" aria-label="${escapeAttr(opts.title)}"` : 'aria-hidden="true"';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" width="${size}" height="${size}" ${a11y}>` +
    `<defs><clipPath id="${id}"><rect x="${o}" y="${o}" width="20" height="20" rx="2.6"/></clipPath></defs>` +
    `<circle cx="20" cy="20" r="20" fill="${color}"/>` +
    `<g transform="translate(20 20) rotate(45) scale(1.08) translate(-20 -20)"><g clip-path="url(#${id})">${sq}` +
    `<circle cx="${d}" cy="${d}" r="1.35" fill="${dotFill}"/></g>` +
    `<rect x="${o}" y="${o}" width="20" height="20" rx="2.6" fill="none" stroke="rgba(255,255,255,.55)" stroke-width=".8"/></g>` +
    `</svg>`
  );
}
export const avatarUrl = (key: string, size = 40) => 'data:image/svg+xml;utf8,' + encodeURIComponent(avatarSvg(key, { size }));

function escapeAttr(s: string) {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

// ================================================================= friend code
// Shown as KHOD-7F3K-Q9ZD: fixed prefix + 8 characters in two groups of 4, JetBrains Mono 600, upper case.
// Alphabet = the room-code alphabet in upper case (no 0/O, 1/I/L): 31^8 ≈ 8.5·10^11 (≈ 40 bits).
// The code only finds the friend's mailbox; the friend request carries the full public key and is verified,
// and both sides see the same «Ромб» avatar — that is the visual check that the right person was added.
export const FRIEND_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const FRIEND_CODE_PREFIX = 'KHOD';
export const FRIEND_CODE_RE = /^KHOD-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/;

/** 8-char code body from a fingerprint `k` + 22 base64url chars (first 40 bits). */
export function friendCodeFromFingerprint(fp: string): string {
  const b64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let n = 0n;
  for (const ch of fp.replace(/^k/, '').slice(0, 7)) n = (n << 6n) | BigInt(Math.max(0, b64.indexOf(ch))); // 42 bits
  n >>= 2n;
  let out = '';
  for (let i = 0; i < 8; i++) { out = FRIEND_CODE_ALPHABET[Number(n % 31n)] + out; n /= 31n; }
  return out;
}
/** KHOD-XXXX-XXXX for display / copying. */
export const formatFriendCode = (body8: string) => `${FRIEND_CODE_PREFIX}-${body8.slice(0, 4)}-${body8.slice(4, 8)}`;
/**
 * Lenient input: «khod 7f3k q9zd», «7F3K-Q9ZD», a pasted link «…#friend=KHOD-7F3K-Q9ZD». Returns the 8-char body
 * or null. Looks-alike are forgiven: O→… is NOT guessed (would be ambiguous) — the field shows the error instead.
 */
/** decodeURIComponent that never throws (a stray «%» or a link cut by a messenger → the raw text) */
export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
export function parseFriendCode(input: string): string | null {
  if (typeof input !== 'string') return null;
  const hash = /#friend=([^&\s]+)/.exec(input);
  let s = safeDecode(hash ? hash[1] : input).toUpperCase().replace(/[\s\-_.·]/g, '');
  if (s.startsWith(FRIEND_CODE_PREFIX)) s = s.slice(FRIEND_CODE_PREFIX.length);
  return s.length === 8 && [...s].every((ch) => FRIEND_CODE_ALPHABET.includes(ch)) ? s : null;
}
/** Invite link: the page URL without hash + `#friend=KHOD-XXXX-XXXX`. */
export const friendLink = (baseUrl: string, body8: string) => `${baseUrl.replace(/#.*$/, '')}#friend=${formatFriendCode(body8)}`;

// ================================================================= icons (24×24, stroke 1.8, round — same as the app's icon set)
const ic = (d: string) =>
  `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const SOCIAL_ICON_PATHS = {
  friends: `<circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 19c.6-3.4 2.8-5.2 5.5-5.2s4.9 1.8 5.5 5.2"/><path d="M15.2 5.6a3.2 3.2 0 0 1 0 5.8M17.3 13.9c1.7.6 2.8 2.3 3.2 5.1"/>`,
  addFriend: `<circle cx="10" cy="8.5" r="3.2"/><path d="M4.5 19c.6-3.4 2.8-5.2 5.5-5.2 1.4 0 2.6.5 3.6 1.3"/><path d="M18 13v6M15 16h6"/>`,
  invite: `<path d="M20 4 3.5 10.6l6.4 2.6 2.6 6.4z"/><path d="m20 4-10.1 9.2"/>`,
  accept: `<path d="m5 12.5 4.5 4.5L19 7.5"/>`,
  decline: `<path d="m6.5 6.5 11 11M17.5 6.5l-11 11"/>`,
  later: `<circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/>`,
  link: `<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>`,
  bell: `<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>`,
  remove: `<path d="M5 7h14M10 7V5h4v2M7 7l.8 12h8.4L17 7"/>`,
  more: `<circle cx="6" cy="12" r=".9" fill="currentColor"/><circle cx="12" cy="12" r=".9" fill="currentColor"/><circle cx="18" cy="12" r=".9" fill="currentColor"/>`,
  /** brand mark for the toast's corner badge (filled, not stroked) */
  mark: `<path d="M12 2.8 21.2 12 12 21.2 2.8 12z" fill="currentColor" stroke="none"/>`,
} as const;
export type SocialIcon = keyof typeof SOCIAL_ICON_PATHS;
export const socialIcon = (name: SocialIcon) => ic(SOCIAL_ICON_PATHS[name]);

/**
 * Tray icon (draw to PNG 16/32 for Windows/Linux; macOS: `template: true` → black on transparent, set
 * `image.setTemplateImage(true)`). The rhombus mark as an outline with a small solid rhombus inside (a knight
 * does not read at 16 px); `badge` adds a malachite dot (pending invite).
 */
export function trayIconSvg(opts: { template?: boolean; badge?: boolean; dark?: boolean } = {}): string {
  const ink = opts.template ? '#000000' : opts.dark ? '#e8eae6' : '#16191b';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16">` +
    `<path d="M8 1.6 14.4 8 8 14.4 1.6 8z" fill="none" stroke="${ink}" stroke-width="1.6" stroke-linejoin="round"/>` +
    `<path d="M8 5.2 10.8 8 8 10.8 5.2 8z" fill="${ink}"/>` +
    (opts.badge ? `<circle cx="13" cy="3" r="2.6" fill="${opts.template ? '#000' : '#3fbf8a'}" stroke="${opts.template ? 'none' : '#141617'}" stroke-width="1"/>` : '') +
    `</svg>`
  );
}

// ================================================================= copy (Russian UI)
export type GameKind = 'game' | 'fischer';
export interface InviteInfo {
  kind: GameKind;
  /** time control id as in settings: 'none' | '10+0' | '5+3' | '3+2' (ignored for fischer) */
  time?: string;
  /** colour the RECEIVER will play: 'w' | 'b' | 'random' (sender's choice inverted) */
  color?: 'w' | 'b' | 'random';
}
const colorLine = (c?: string) => (c === 'w' ? 'вы белыми' : c === 'b' ? 'вы чёрными' : 'цвет случайный');
const timeLine = (t?: string) => (!t || t === 'none' ? 'без часов' : t);

/** «партия 5+3 · вы белыми» / «вдвоём против Фишера · за белых» */
export function inviteGameLine(i: InviteInfo): string {
  if (i.kind === 'fischer') return 'вдвоём против Фишера' + (i.color === 'w' ? ' · за белых' : i.color === 'b' ? ' · за чёрных' : '');
  return `партия ${timeLine(i.time)} · ${colorLine(i.color)}`;
}

/** Status line under a friend's name in the list. `name` is used only for gendered-free wording. */
export type FriendPresence = { state: 'online' } | { state: 'ingame'; moves?: number } | { state: 'offline'; lastSeen?: number };
export function presenceLine(p: FriendPresence, now = Date.now()): string {
  if (p.state === 'online') return 'в сети';
  if (p.state === 'ingame') return p.moves ? `в партии · ${p.moves}-й ход` : 'в партии';
  if (!p.lastSeen) return 'не в сети';
  const m = Math.round((now - p.lastSeen) / 60000);
  if (m < 2) return 'не в сети · только что';
  if (m < 60) return `не в сети · ${m} мин назад`;
  const h = Math.round(m / 60);
  if (h < 24) return `не в сети · ${h} ч назад`;
  const d = Math.round(h / 24);
  return d < 7 ? `не в сети · ${d} ${plural(d, 'день', 'дня', 'дней')} назад` : 'не в сети · давно';
}
function plural(n: number, one: string, few: string, many: string) {
  const a = n % 100, b = n % 10;
  return a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many;
}
/** m:ss for the countdown */
export const mmss = (ms: number) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

export const INVITE_TTL_MS = 120_000;

/** Toast copy. Names are inserted with textContent only, trimmed to 24 characters. */
export const TOAST_COPY = {
  eyebrow: 'Ход · приглашение',
  eyebrowRequest: 'Ход · запрос в друзья',
  invites: 'приглашает сыграть',
  request: 'хочет добавить вас в друзья',
  accept: 'Принять',
  later: 'Позже',
  add: 'Добавить',
  accepting: 'Подключаемся…',
  expired: 'Приглашение истекло',
  more: (n: number) => `Ещё ${n} ${plural(n, 'приглашение', 'приглашения', 'приглашений')}`,
  /** visually hidden text for screen readers (read once, when the card appears) */
  sr: (name: string, line: string, ms: number) => `${name} приглашает сыграть: ${line}. Ответить можно ${Math.ceil(ms / 60000)} мин. Перейти к приглашению — F6.`,
} as const;

/** Sender-side states shown in the friend's row */
export const SENT_COPY = {
  waiting: (left: string) => `Ждём ответа · ${left}`,
  cancel: 'Отменить',
  declined: (name: string) => `${name} пока не может играть`,
  expired: 'Нет ответа — приглашение истекло',
  again: 'Пригласить ещё раз',
  accepted: (name: string) => `${name} принимает приглашение…`,
} as const;

/** Web: system notification via the service worker (only when the tab is hidden and permission is granted). */
export function webNotification(name: string, i: InviteInfo, inviteId: string, iconUrl = './icons/icon-192.png') {
  return {
    title: `${name} приглашает сыграть`,
    options: {
      body: `${capitalize(inviteGameLine(i))}. Ответить можно в течение 2 минут.`,
      tag: `khod-invite-${inviteId}`,      // same invite never shows twice
      renotify: true,
      requireInteraction: true,            // stays until answered (Chromium); it is closed by the app on expiry
      icon: iconUrl,                       // the app icon (the friend's avatar is not a URL the SW can fetch)
      badge: iconUrl,
      timestamp: Date.now(),
      data: { inviteId },
      actions: [
        { action: 'accept', title: 'Принять' },
        { action: 'decline', title: 'Отклонить' },
      ],
    },
    /** fallback body where `actions` are not supported (Safari, Firefox): a click opens the tab with the toast */
    bodyNoActions: `${capitalize(inviteGameLine(i))}. Нажмите, чтобы ответить.`,
  };
}
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Electron tray menu (labels; `checked` items are checkboxes). Order and separators as listed. */
export const TRAY_MENU = [
  { id: 'open', label: 'Открыть «Ход»' },
  { id: 'friends', label: 'Друзья', sublabel: (online: number) => (online ? `${online} в сети` : '') },
  { id: 'invites', label: (n: number) => `Приглашения · ${n}`, hiddenWhenZero: true },
  { type: 'separator' },
  { id: 'background', label: 'Получать приглашения в фоне', type: 'checkbox', default: true },
  { id: 'dnd', label: 'Не беспокоить 1 час', type: 'checkbox', default: false },
  { type: 'separator' },
  { id: 'quit', label: 'Выйти' },
] as const;
export const TRAY_TOOLTIP = (pending: number) => (pending ? `Ход — ${pending} ${plural(pending, 'приглашение', 'приглашения', 'приглашений')}` : 'Ход');
