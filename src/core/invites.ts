/**
 * Invitation state machine (round 7), pure: no network, no DOM, injectable clock.
 *
 * Outgoing (one per friend): waiting → accepted | declined | expired | cancelled. A new invitation to the same
 * friend replaces a finished one; while one is waiting the UI disables «Пригласить».
 * Incoming (by id): pending → later (toast closed, still answerable) → accepting → accepted, or declined /
 * expired / cancelled (the sender cancelled). Repeats of the same id are ignored; a new invitation from the same
 * friend replaces the previous one (that one becomes `replaced`).
 * Expiry is measured on the receiver's own clock: `ttl` = the sender's (exp − ts), capped to INVITE_TTL_MS, counted
 * from the moment the invitation arrived — clocks of two devices may disagree by minutes.
 */
import { INVITE_TTL_MS, type GameKind } from '../../design/social.ts';

export { INVITE_TTL_MS };
export type { GameKind };

export interface InviteGame {
  kind: GameKind;
  /** room code (OnlineGame / CoopGame) */
  room: string;
  /** colour of the RECEIVER: w | b | random */
  color: 'w' | 'b' | 'random';
  /** time control id ('none' | '10+0' | '5+3' | '3+2'), ordinary games only */
  time: string;
}

export type OutState = 'waiting' | 'accepted' | 'declined' | 'expired' | 'cancelled';
export interface OutInvite extends InviteGame {
  id: string;
  to: string;
  state: OutState;
  sentAt: number;
  expiresAt: number;
  /** when the state last changed */
  changedAt: number;
  /** declined because the friend is in a live online game right now (BUG-058) */
  busy?: boolean;
}

export type InState = 'pending' | 'later' | 'accepting' | 'accepted' | 'declined' | 'expired' | 'cancelled' | 'replaced';
export interface InInvite extends InviteGame {
  id: string;
  from: string;
  state: InState;
  receivedAt: number;
  expiresAt: number;
  changedAt: number;
}

/**
 * Late answers (BUG-053): the receiver's 2 minutes start when the invitation arrives, the sender's when it is sent,
 * so «Принять» in the friend's last second reaches the sender a little after its own expiry. An acceptance up to
 * this long after expiry still counts (the room is dropped only after it — see social.ts).
 */
export const LATE_ANSWER_MS = 10_000;

export const ID_RE = /^[A-Za-z0-9_-]{8,32}$/;
const KINDS = ['game', 'fischer'];
const COLORS = ['w', 'b', 'random'];
const TIMES = ['none', '10+0', '5+3', '3+2'];
const ROOM_RE = /^[a-z0-9]{6}$/;

/** validate the game part of a received invitation */
export function parseInviteGame(o: Record<string, unknown>): InviteGame | null {
  const { kind, room, color, time } = o;
  if (typeof kind !== 'string' || !KINDS.includes(kind)) return null;
  if (typeof room !== 'string' || !ROOM_RE.test(room)) return null;
  if (typeof color !== 'string' || !COLORS.includes(color)) return null;
  const t = typeof time === 'string' && TIMES.includes(time) ? time : 'none';
  return { kind: kind as GameKind, room, color: color as InviteGame['color'], time: kind === 'fischer' ? 'none' : t };
}

export type InviteEvent =
  | { type: 'out'; invite: OutInvite }
  | { type: 'in'; invite: InInvite; fresh: boolean };

export class InviteBook {
  readonly out = new Map<string, OutInvite>();
  readonly in = new Map<string, InInvite>();
  private fns = new Set<(e: InviteEvent) => void>();
  private now: () => number;
  private ttl: number;
  constructor(now: () => number = Date.now, ttl = INVITE_TTL_MS) {
    this.now = now;
    this.ttl = ttl;
  }

  on(fn: (e: InviteEvent) => void) {
    this.fns.add(fn);
    return () => void this.fns.delete(fn);
  }
  private emit(e: InviteEvent) {
    for (const fn of this.fns) fn(e);
  }

  // ---------------------------------------------------------------- sender

  /** a waiting invitation to this friend blocks a new one */
  canInvite(to: string): boolean {
    this.tick();
    return this.out.get(to)?.state !== 'waiting';
  }
  send(id: string, to: string, game: InviteGame): OutInvite | null {
    if (!this.canInvite(to)) return null;
    const t = this.now();
    const inv: OutInvite = { ...game, id, to, state: 'waiting', sentAt: t, expiresAt: t + this.ttl, changedAt: t };
    this.out.set(to, inv);
    this.emit({ type: 'out', invite: inv });
    return inv;
  }
  private setOut(inv: OutInvite, state: OutState) {
    inv.state = state;
    inv.changedAt = this.now();
    this.emit({ type: 'out', invite: inv });
  }
  /** the friend answered; ignored unless it matches the waiting invitation from us to them */
  answered(from: string, id: string, answer: 'accept' | 'decline', busy = false): OutInvite | null {
    this.tick();
    const inv = this.out.get(from);
    if (!inv || inv.id !== id) return null;
    if (inv.state === 'expired' && answer === 'accept' && this.now() - inv.expiresAt <= LATE_ANSWER_MS) {
      this.setOut(inv, 'accepted');
      return inv;
    }
    if (inv.state !== 'waiting') return null;
    if (answer === 'decline' && busy) inv.busy = true;
    this.setOut(inv, answer === 'accept' ? 'accepted' : 'declined');
    return inv;
  }
  cancel(to: string): OutInvite | null {
    const inv = this.out.get(to);
    if (!inv || inv.state !== 'waiting') return null;
    this.setOut(inv, 'cancelled');
    return inv;
  }
  /** forget a finished outgoing invitation (the strip under the row is gone) */
  clearOut(to: string) {
    const inv = this.out.get(to);
    if (inv && inv.state !== 'waiting') this.out.delete(to);
  }

  // ---------------------------------------------------------------- receiver

  /**
   * An invitation arrived. `ttl` = the sender's exp − ts. Returns the record when it is new (show a toast), null for
   * a repeat, a stale or an already answered one.
   */
  received(id: string, from: string, game: InviteGame, ttl: number): InInvite | null {
    this.tick();
    if (this.in.has(id)) return null;
    const life = Math.min(this.ttl, Math.max(0, ttl));
    if (life <= 0) return null;
    const t = this.now();
    for (const old of this.in.values()) {
      if (old.from === from && (old.state === 'pending' || old.state === 'later')) this.setIn(old, 'replaced');
    }
    const inv: InInvite = { ...game, id, from, state: 'pending', receivedAt: t, expiresAt: t + life, changedAt: t };
    this.in.set(id, inv);
    this.emit({ type: 'in', invite: inv, fresh: true });
    return inv;
  }
  private setIn(inv: InInvite, state: InState) {
    inv.state = state;
    inv.changedAt = this.now();
    this.emit({ type: 'in', invite: inv, fresh: false });
  }
  /** open = still answerable */
  isOpen(inv: InInvite | undefined): inv is InInvite {
    return !!inv && (inv.state === 'pending' || inv.state === 'later') && inv.expiresAt > this.now();
  }
  /** the user answered: accept → accepting (the caller joins and then calls joined()), decline, later */
  answer(id: string, a: 'accept' | 'decline' | 'later'): InInvite | null {
    this.tick();
    const inv = this.in.get(id);
    if (!this.isOpen(inv)) return null;
    if (a === 'later') {
      if (inv.state === 'later') return null;
      this.setIn(inv, 'later');
    } else this.setIn(inv, a === 'accept' ? 'accepting' : 'declined');
    return inv;
  }
  joined(id: string) {
    const inv = this.in.get(id);
    if (inv?.state === 'accepting') this.setIn(inv, 'accepted');
  }
  /** answered in another tab of this profile: close it here without answering again */
  settled(id: string, a: 'accept' | 'decline') {
    const inv = this.in.get(id);
    if (this.isOpen(inv)) this.setIn(inv, a === 'accept' ? 'accepted' : 'declined');
  }
  /** the sender cancelled */
  cancelled(from: string, id: string): InInvite | null {
    const inv = this.in.get(id);
    if (!inv || inv.from !== from || !(inv.state === 'pending' || inv.state === 'later')) return null;
    this.setIn(inv, 'cancelled');
    return inv;
  }
  /** answerable invitations, newest first */
  open(): InInvite[] {
    this.tick();
    return [...this.in.values()].filter((i) => this.isOpen(i)).sort((a, b) => b.receivedAt - a.receivedAt);
  }

  /** expire what is due (both directions); old finished records are pruned */
  tick() {
    const t = this.now();
    for (const inv of this.out.values()) if (inv.state === 'waiting' && t >= inv.expiresAt) this.setOut(inv, 'expired');
    for (const [id, inv] of this.in) {
      if ((inv.state === 'pending' || inv.state === 'later') && t >= inv.expiresAt) this.setIn(inv, 'expired');
      else if (t - inv.changedAt > 15 * 60_000 && inv.state !== 'pending' && inv.state !== 'later') this.in.delete(id);
    }
  }
}
