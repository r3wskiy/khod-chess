/**
 * Sounds: the designer's synth (design/sounds.ts) through one master GainNode = settings.volume.
 * The AudioContext is created / resumed only inside a user gesture (pointerdown / keydown),
 * so the browser never logs an autoplay warning. Before the first gesture sounds are skipped.
 */
import { playSound, type SoundName } from '../design/sounds.ts';
import { playSocial, type SocialSoundName } from '../design/social-sounds.ts';
import { onSettings, settings } from './app.ts';
import type { Board, BoardMoveEvent } from './board.ts';

export type { SoundName };

let ctx: AudioContext | null = null;
let master: GainNode | null = null;

type Hook = (name: SoundName | SocialSoundName) => void;
/** test hook: window.__khodSound = (name) => … is called for every sound actually played */
const hook = () => (globalThis as { __khodSound?: Hook }).__khodSound;

/** Call from a user gesture. Creates the context lazily, resumes a suspended one. */
export function unlockAudio() {
  try {
    if (!ctx) {
      const Ctor = (globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ??
        (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      ctx = new Ctor();
      master = ctx.createGain();
      master.gain.value = settings.volume;
      master.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
  } catch {
    ctx = null;
    master = null;
  }
}

/** Play a sound now (or after `delayMs`). Silent when muted, volume 0 or before the first gesture. */
export function sfx(name: SoundName, delayMs = 0) {
  if (!settings.sound || settings.volume <= 0) return;
  if (delayMs > 0) {
    setTimeout(() => sfx(name), delayMs);
    return;
  }
  if (!ctx || !master || ctx.state === 'closed') return;
  try {
    playSound(ctx, name, master);
    hook()?.(name);
  } catch {
    /* audio must never break the app */
  }
}

/** Friends & invitations (round 7): same master volume and «Звуки» switch. */
export function sfxSocial(name: SocialSoundName) {
  if (!settings.sound || settings.volume <= 0) return;
  if (!ctx || !master || ctx.state === 'closed') return;
  try {
    playSocial(ctx, name, master);
    hook()?.(name);
  } catch {
    /* audio must never break the app */
  }
}

/** Sound for a board move event (kind already follows the priority check > promote > castle > capture > move). */
export function moveSound(e: BoardMoveEvent) {
  sfx(e.kind === 'promote' ? 'promote' : e.kind);
}

/**
 * Board → sounds. `quiet()` returning true suppresses move sounds (e.g. browsing the history).
 * Returns an unsubscribe function.
 */
export function wireBoardSounds(board: Board, quiet: () => boolean = () => false): () => void {
  const a = board.on('move', (e) => {
    if (!quiet()) moveSound(e);
  });
  const b = board.on('illegal', (e) => {
    if (e.to) sfx('illegal');
  });
  return () => {
    a();
    b();
  };
}

/** win / lose / draw from the player's point of view (spectators: draw). */
export function resultSound(winner: 'w' | 'b' | undefined | null, me: 'w' | 'b' | null, delayMs = 150) {
  sfx(!winner || !me ? 'draw' : winner === me ? 'win' : 'lose', delayMs);
}

export function initSound() {
  const gesture = () => unlockAudio();
  window.addEventListener('pointerdown', gesture, { capture: true, passive: true });
  window.addEventListener('keydown', gesture, { capture: true });
  onSettings(() => {
    if (master && ctx) master.gain.setValueAtTime(settings.volume, ctx.currentTime);
  });
}
