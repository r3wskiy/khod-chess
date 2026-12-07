/**
 * Boss personas of the coop screen (round 6): «Вдвоём против Фишера» and «Вдвоём против стримера» share one game
 * screen (`screens/fischer.ts`) and one core (CoopGame / CoopLocal with `personas`). A persona supplies the
 * portrait, mini-profile, texts, intro, end card and — optionally — extra panels and live effects (stages).
 */
import { fischerPortrait } from '../../design/fischer.ts';
import type { Board } from '../board.ts';
import type { CoopMode, Taunt } from '../core/coop.ts';
import { resolveTaunt } from '../core/fischer-lines.ts';
import type { OnlineResult } from '../core/online.ts';
import { sfx } from '../sound.ts';
import { BossProfile, Cutscene, endOverlay, type EndCardOpts } from '../ui/fischer.ts';
import type { UState } from './coop-state.ts';

/** What the end card says. */
export interface EndInfo {
  kind: 'win' | 'loss' | 'draw';
  eyebrow: string;
  title: string;
  text: string;
}

/** A bubble as the profile shows it (persona-specific fields ride along). */
export interface PersonaBubble {
  id: string;
  q: number;
  text: string;
  [k: string]: unknown;
}

export interface PersonaProfile {
  readonly el: HTMLElement;
  readonly pwrap: HTMLElement;
  setStatus(text: string, thinking: boolean): void;
  say(b: never): void;
  currentText(): string | null;
  hideBubble(now?: boolean): void;
  reset(): void;
}

export interface IntroLike {
  readonly running: boolean;
  start(): void;
  skip(): void;
  setDare(text: string): void;
  destroy(): void;
}

export interface IntroOpts {
  game: number;
  team: { name: string; me: boolean }[];
  rematch: boolean;
  /** the challenge line (Fischer: the holder's published `start` taunt) */
  dare: string;
  awaitDare: boolean;
  bossColor: 'w' | 'b';
  target: () => HTMLElement | null;
  focusAfter: () => HTMLElement | null;
  onDone: (skipped: boolean) => void;
  /** the player backed out (stream warning «Назад») */
  onBack: () => void;
}

/** The view's services for a persona. */
export interface PersonaHost {
  readonly board: Board;
  readonly game: HTMLElement;
  state(): UState | null;
  render(): void;
}

export interface PersonaUI {
  readonly mode: CoopMode;
  /** short name in texts: «Фишер думает», «после Фишера» */
  readonly name: string;
  /** genitive for «после …» / «против …» */
  readonly gen: string;
  readonly profile: PersonaProfile;
  /** extra side-column panel above the move list (stream chat) */
  readonly sideTop: HTMLElement | null;
  /** under the side column (stream disclaimer) */
  readonly sideBottom: HTMLElement | null;
  /** under the profile (phone chat ticker) */
  readonly underProfile: HTMLElement | null;
  /** screen class (`st-mode`) */
  readonly cls: string;
  readonly infoLine: string;
  ring(): string;
  pillFace(): string;
  thinkingText(): string;
  turnText(): string;
  /** published taunt → bubble data (null = not shown) */
  resolve(t: Taunt, names: { a: string; b: string; p?: string }): PersonaBubble | null;
  /** the final line on the end card («…») */
  endSaid(t: Taunt, names: { a: string; b: string }): string | null;
  intro(o: IntroOpts): IntroLike;
  endInfo(st: UState, base: EndInfo): EndInfo;
  endOverlay(o: EndCardOpts, st: UState): HTMLElement;
  /** sounds for the end (default: win / lose / draw) */
  gameOverSound(r: OnlineResult, st: UState): void;
  /** live hooks */
  attach(host: PersonaHost): void;
  detach(): void;
  onState(st: UState): void;
  onMove(m: { uci: string; ply: number; by: string }): void;
  onStage(e: { stage: 1 | 2; at: number | null; game: number }): void;
  onTaunt(t: Taunt): void;
  /** input is blocked (stage transition) */
  blocking(): boolean;
  show(): void;
  hide(): void;
  /** the end card was dismissed / closed */
  onEndClosed(st: UState): void;
}

/** «Вдвоём против Фишера» (round 5, unchanged behaviour). */
export class FischerPersona implements PersonaUI {
  readonly mode = 'fischer' as const;
  readonly name = 'Фишер';
  readonly gen = 'Фишера';
  readonly profile = new BossProfile();
  readonly sideTop = null;
  readonly sideBottom = null;
  readonly underProfile = null;
  readonly cls = '';
  readonly infoLine = 'Ничьих Фишер не предлагает';
  ring() {
    return 'var(--gold)';
  }
  pillFace() {
    return fischerPortrait('neutral', { small: true });
  }
  thinkingText() {
    return 'Фишер думает';
  }
  turnText() {
    return 'Ход Фишера';
  }
  resolve(t: Taunt, names: { a: string; b: string; p?: string }) {
    const r = resolveTaunt(t, names);
    return r ? { ...r, id: t.id, q: t.q } : null;
  }
  endSaid(t: Taunt, names: { a: string; b: string }) {
    const r = resolveTaunt(t, names);
    return r ? `«${r.text}»` : null;
  }
  intro(o: IntroOpts): IntroLike {
    return new Cutscene({ dare: o.dare, team: o.team, rematch: o.rematch, awaitDare: o.awaitDare, bossColor: o.bossColor, target: o.target, focusAfter: o.focusAfter, onDone: o.onDone });
  }
  endInfo(_st: UState, base: EndInfo) {
    return base;
  }
  endOverlay(o: EndCardOpts) {
    return endOverlay(o);
  }
  gameOverSound(r: OnlineResult, st: UState) {
    if (st.role === 'spectator') return void sfx('draw', 150);
    if (!r.winner) sfx('draw', 150);
    else if (r.winner === st.teamColor) {
      sfx('win', 150);
      sfx('promote', 450);
    } else sfx('lose', 150);
  }
  attach() {}
  detach() {}
  onState() {}
  onMove() {}
  onStage() {}
  onTaunt() {}
  blocking() {
    return false;
  }
  show() {}
  hide() {}
  onEndClosed() {}
}
