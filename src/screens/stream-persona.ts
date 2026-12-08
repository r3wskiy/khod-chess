/**
 * «Вдвоём против стримера» — the persona of the coop screen (round 6, DESIGN.md «Раунд 6»): profile with LIVE and
 * viewers, chat panel / phone ticker, warning → «ИДЁТ ЭФИР» intro, the live stage switch (2.5 s «Сигнал потерян»
 * on both screens), the phase-2 look (`html.hz`, eyes following the cursor / last move, corrupt chat, drone and
 * distorted sounds), end cards of both phases.
 */
import { BOSS_NAME, STREAM_CHAT, STREAM_TEXT, STREAMER_PROFILE, streamerPortrait } from '../../design/streamer.ts';
import { settings, updateSettings } from '../app.ts';
import type { BoardMoveEvent } from '../board.ts';
import type { Taunt } from '../core/coop.ts';
import { bossMoveFacts } from '../core/coop.ts';
import type { OnlineResult } from '../core/online.ts';
import { chatPick, corruptChat, enterLine, resolveStreamTaunt, teamChatMood } from '../core/stream-lines.ts';
import { Chess } from 'chess.js';
import { hsfx, setDrone, setMoveSoundOverride, sfx } from '../sound.ts';
import { h } from '../ui/dom.ts';
import { reducedMotion, type EndCardOpts } from '../ui/fischer.ts';
import { crtOff, releaseHorror, setHorror, StreamChat, StreamCutscene, streamEndOverlay, streamWarning, StreamProfile, Transition } from '../ui/stream.ts';
import type { UState } from './coop-state.ts';
import type { EndInfo, IntroLike, IntroOpts, PersonaBubble, PersonaHost, PersonaUI } from './persona.ts';

const rand = (a: number, b: number) => a + Math.random() * (b - a);

/** «Без мерцания» chosen in the warning (or prefers-reduced-motion until the player chose). */
export const horrorCalm = () => (typeof settings.horrorCalm === 'boolean' ? settings.horrorCalm : reducedMotion()) || reducedMotion();

/** The warning, then the intro (or the rematch card). «Назад» → `onBack`. */
class StreamIntro implements IntroLike {
  private cut: StreamCutscene | null = null;
  private alive = true;
  private warned: boolean;
  private o: IntroOpts;
  constructor(o: IntroOpts, warned: boolean) {
    this.o = o;
    this.warned = warned;
  }
  get running() {
    return this.alive;
  }
  start() {
    if (this.warned || this.o.rematch) return this.play();
    void streamWarning(typeof settings.horrorCalm === 'boolean' ? settings.horrorCalm : reducedMotion()).then((r) => {
      if (!this.alive) return;
      updateSettings({ horrorCalm: r.calm });
      if (!r.go) {
        this.alive = false;
        this.o.onBack();
        return;
      }
      this.play();
    });
  }
  private play() {
    if (!this.alive) return;
    this.cut = new StreamCutscene({
      team: this.o.team,
      rematch: this.o.rematch,
      calm: horrorCalm(),
      target: this.o.target,
      focusAfter: this.o.focusAfter,
      onDone: (skipped) => {
        this.alive = false;
        this.o.onDone(skipped);
      },
    });
    this.cut.start();
  }
  skip() {
    if (this.cut) this.cut.skip();
  }
  setDare() {}
  destroy() {
    this.alive = false;
    this.cut?.destroy();
    document.querySelector('dialog[data-dialog=stream-warning]')?.remove();
  }
}

export class StreamPersona implements PersonaUI {
  readonly mode = 'stream' as const;
  readonly name = BOSS_NAME;
  /** no line break inside the name (DESIGN) */
  readonly gen = BOSS_NAME.replace(/ /g, '\u00a0');
  readonly profile = new StreamProfile();
  readonly chat = new StreamChat();
  readonly sideTop: HTMLElement;
  readonly sideBottom = h('p.st-side-disc', { text: STREAMER_PROFILE.disclaimer });
  readonly underProfile: HTMLElement;
  readonly cls = 'st-mode';
  readonly infoLine = 'Ничьих стример не предлагает';
  private host: PersonaHost | null = null;
  private timers: number[] = [];
  private stage: 1 | 2 = 1;
  private applied: 1 | 2 | null = null;
  private trans: Transition | null = null;
  private game = -1;
  private key = '';
  private seenPly = -1;
  private chattedVerdict = -1;
  private viewers: number = STREAMER_PROFILE.viewers.start;
  private corruptN = 0;
  private idleK = 0;
  private pointer: { x: number; y: number } | null = null;
  private visible = true;
  /** games (by room code + game) whose warning was accepted in this session */
  private warned = new Set<string>();
  private lastGlitchSound = 0;
  private overTo: string | null = null;
  /** a phase-2 win's card was closed: the normal theme is back */
  private released = false;
  private onPointer = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    this.pointer = { x: e.clientX, y: e.clientY };
    this.aim();
  };
  private onLeave = () => {
    this.pointer = null;
    this.aim();
  };
  private onDown = (e: PointerEvent) => {
    if (e.pointerType === 'mouse') return;
    this.pointer = { x: e.clientX, y: e.clientY };
    this.aim();
    window.setTimeout(() => {
      this.pointer = null;
    }, 1500);
  };

  constructor() {
    this.sideTop = this.chat.panel;
    this.underProfile = this.chat.ticker;
  }

  // ------------------------------------------------------------ texts

  ring() {
    return 'var(--st-tint)';
  }
  pillFace() {
    return streamerPortrait(this.stage === 2 ? 'corrupt' : 'live', this.stage === 2 ? 'stare' : 'hype', { small: true, badges: false, glitch: false });
  }
  thinkingText() {
    return this.stage === 2 ? STREAM_TEXT.phase2.statusThink : `${BOSS_NAME} думает`;
  }
  turnText() {
    return this.stage === 2 ? STREAM_TEXT.phase2.statusIdle : `Ход ${BOSS_NAME}`;
  }
  resolve(t: Taunt, names: { a: string; b: string; p?: string }): PersonaBubble | null {
    const r = resolveStreamTaunt(t, names);
    return r ? { ...r, id: t.id, q: t.q } : null;
  }
  endSaid(t: Taunt, names: { a: string; b: string }) {
    const r = resolveStreamTaunt(t, names);
    return r ? `«${r.text}»` : null;
  }

  intro(o: IntroOpts): IntroLike {
    const k = `${this.key}`;
    const warned = this.warned.has(k);
    this.warned.add(k);
    return new StreamIntro(o, warned);
  }

  endInfo(st: UState, base: EndInfo): EndInfo {
    const r = st.result!;
    const n = st.moves.length;
    const moveNo = Math.floor((n - 1) / 2) + 1;
    const E = STREAM_TEXT.end;
    const p2 = st.stage === 2;
    const blunders = Object.values(st.verdicts).filter((c) => c === 'blunder').length;
    if (!r.winner) {
      const d = p2 ? E.draw2 : E.draw1;
      return { kind: 'draw', eyebrow: base.eyebrow.toUpperCase(), title: d.title, text: d.sub };
    }
    if (r.winner === st.teamColor) {
      const w = p2 ? E.win2 : E.win1;
      return { kind: 'win', eyebrow: w.eyebrow, title: w.title, text: `${r.reason === 'checkmate' ? `Мат на ${moveNo}-м ходу. ` : ''}${w.sub}` };
    }
    const l = p2 ? E.lose2 : E.lose1;
    const eyebrow = r.reason === 'checkmate' ? l.eyebrow.replace('{n}', String(moveNo)) : base.eyebrow.toUpperCase();
    return { kind: 'loss', eyebrow, title: l.title, text: p2 ? l.sub : `Зевков: ${blunders}. ${l.sub}` };
  }

  endOverlay(o: EndCardOpts, st: UState): HTMLElement {
    const p2 = st.stage === 2;
    const chips = [0, 1, 2].map((i) => chatPick('team_good', `${this.key}|end|${i}`)).filter((m, i, a) => a.findIndex((x) => x.id === m.id) === i);
    const over = streamEndOverlay({ ...o, stage: p2 ? 2 : 1, chips: chips.length >= 2 ? chips : STREAM_CHAT.team_good.slice(0, 3), zchat: p2 && o.kind === 'loss', said: p2 && o.kind === 'loss' ? null : o.said });
    if (p2 && o.kind === 'win' && o.fresh) {
      // the CRT switch-off before the card
      const card = over.querySelector<HTMLElement>('.fi-end-card');
      if (card) card.style.visibility = 'hidden';
      void crtOff(over, horrorCalm()).then(() => card && (card.style.visibility = ''));
    }
    return over;
  }

  gameOverSound(r: OnlineResult, st: UState) {
    if (st.stage === 2) {
      setDrone(false);
      hsfx('end2');
      return;
    }
    if (st.role === 'spectator' || !r.winner) return void sfx('draw', 150);
    sfx(r.winner === st.teamColor ? 'win' : 'lose', 150);
  }

  // ------------------------------------------------------------ live

  attach(host: PersonaHost) {
    this.host = host;
    host.board.el.addEventListener('pointermove', this.onPointer);
    host.board.el.addEventListener('pointerleave', this.onLeave);
    host.board.el.addEventListener('pointerdown', this.onDown);
    this.schedule();
  }
  detach() {
    const host = this.host;
    if (host) {
      host.board.el.removeEventListener('pointermove', this.onPointer);
      host.board.el.removeEventListener('pointerleave', this.onLeave);
      host.board.el.removeEventListener('pointerdown', this.onDown);
    }
    this.host = null;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.trans?.destroy();
    this.trans = null;
    this.applyStage(1, false);
    this.applied = null;
  }

  private schedule() {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    const loop = (fn: () => void, min: number, max: number) => {
      const step = () => {
        fn();
        this.timers.push(window.setTimeout(step, rand(min, max)));
      };
      this.timers.push(window.setTimeout(step, rand(min, max)));
    };
    // chat: phase 1 one message every 3–6 s; phase 2 every 5–9 s, sometimes (20 %) three in a row
    const chatTick = () => {
      if (!this.live()) return;
      if (this.stage === 2) {
        const burst = Math.random() < 0.2 ? 3 : 1;
        for (let i = 0; i < burst; i++) this.timers.push(window.setTimeout(() => this.live() && this.chat.push(corruptChat(this.corruptN++)), i * 400));
      } else this.chat.push(chatPick('idle', `${this.key}|${this.seenPly}|idle${this.idleK++}`));
      this.timers.push(window.setTimeout(chatTick, this.stage === 2 ? rand(5000, 9000) : rand(3000, 6000)));
    };
    this.timers.push(window.setTimeout(chatTick, rand(1500, 3000)));
    // viewers ± 60 every 4–7 s (phase 1)
    loop(() => {
      if (this.stage !== 1) return;
      this.viewers = Math.max(9000, this.viewers + Math.round((Math.random() * 2 - 1) * STREAMER_PROFILE.viewers.jitter));
      this.profile.setViewers(this.viewers);
      this.chat.setViewers(this.viewers);
    }, 4000, 7000);
    // phase 2: glitch bands reseeded every 2–4 s (never in calm), «кадр замер» every 20–35 s
    loop(() => {
      if (this.stage !== 2 || horrorCalm() || !this.live() || this.profile.currentText()) return;
      this.profile.face.reseed();
      const now = Date.now();
      if (now - this.lastGlitchSound > 6000 && Math.random() < 0.3) {
        this.lastGlitchSound = now;
        hsfx('glitch', 0.6);
      }
    }, 2000, 4000);
    loop(() => {
      if (this.stage === 2 && this.live() && !this.profile.currentText()) this.profile.freeze(horrorCalm());
    }, 20000, 35000);
  }

  private live() {
    const st = this.host?.state();
    return !!st && this.visible && !st.result;
  }

  /** Eyes: the cursor over the board (desktop), else the last move's target square. */
  private aim() {
    if (this.stage !== 2 || !this.host) return;
    if (this.pointer) return this.profile.lookAt(this.pointer.x, this.pointer.y);
    const sq = this.overTo && this.host.board.el.querySelector<HTMLElement>(`[data-sq="${this.overTo}"]`);
    if (sq) {
      const r = sq.getBoundingClientRect();
      this.profile.lookAt(r.left + r.width / 2, r.top + r.height / 2);
    }
  }

  private applyStage(stage: 1 | 2, visible = this.visible) {
    // «Чат ушёл»: the phase-1 chat is gone with the signal
    if (stage === 2 && this.applied !== 2) this.chat.clear();
    this.stage = stage;
    this.profile.setStage(stage);
    this.chat.setStage(stage);
    const on = stage === 2 && visible;
    setHorror(on, horrorCalm());
    setDrone(on);
    setMoveSoundOverride(on ? phase2MoveSound : null);
    this.applied = stage;
  }

  onState(st: UState) {
    const key = `${st.code || 'local'}|${st.game}`;
    if (key !== this.key) {
      this.key = key;
      this.seenPly = st.moves.length;
      this.chattedVerdict = st.moves.length;
      this.corruptN = 0;
      this.released = false;
      this.chat.clear();
      this.viewers = STREAMER_PROFILE.viewers.start;
      this.profile.setViewers(this.viewers);
      this.chat.setViewers(this.viewers);
      if (this.game !== -1 && this.applied === 2 && st.stage === 1) this.applyStage(1);
      this.game = st.game;
    }
    // a reload / resume in phase 2, a rematch back to phase 1: no transition
    if (!this.trans && this.applied !== st.stage && !this.released) this.applyStage(st.stage);
    // last move for the eyes
    const n = st.moves.length;
    this.overTo = n ? st.moves[n - 1].slice(2, 4) : null;
    if (n !== this.seenPly) {
      if (n > this.seenPly && this.seenPly >= 0) for (let p = this.seenPly + 1; p <= n; p++) this.chatAfterPly(st, p);
      this.seenPly = n;
      requestAnimationFrame(() => this.aim());
    }
    // the team's classification arrives later than its move (the holder publishes it)
    for (let p = this.chattedVerdict + 1; p <= n; p++) {
      const cls = st.verdicts[p];
      if (!cls) continue;
      this.chattedVerdict = p;
      if (this.stage !== 1 || p !== n || st.result) continue;
      const mood = teamChatMood(cls);
      if (!mood) continue;
      const count = 1 + (Number(this.hashOf(`${this.key}|${p}|n`)) % 2);
      for (let i = 0; i < count; i++) this.timers.push(window.setTimeout(() => this.stage === 1 && this.chat.push(chatPick(mood, `${this.key}|${p}|${i}`)), 600 + i * 450));
    }
  }

  private hashOf(s: string) {
    let x = 0;
    for (const c of s) x = (x * 31 + c.charCodeAt(0)) >>> 0;
    return x;
  }

  /** Phase 1 chat after the boss's move: capture / rook → boss_good, check → check. */
  private chatAfterPly(st: UState, ply: number) {
    if (this.stage !== 1 || st.result) return;
    const i = ply - 1;
    const uci = st.moves[i];
    if (!uci) return;
    const isBoss = (i % 2 === 0 ? 'w' : 'b') !== st.teamColor;
    if (!isBoss) return;
    let fen: string;
    try {
      const c = new Chess();
      for (const u of st.moves.slice(0, i)) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      fen = c.fen();
    } catch {
      return;
    }
    const f = bossMoveFacts(fen, uci);
    const mood = f.check ? 'check' : f.capture || f.rook ? 'boss_good' : null;
    if (mood) this.timers.push(window.setTimeout(() => this.stage === 1 && this.chat.push(chatPick(mood, `${this.key}|${ply}|b`)), 600));
  }

  onMove() {}

  onTaunt(t: Taunt) {
    if (t.event === 'sacrifice' && this.stage === 1) this.chat.push(chatPick('boss_good', `${this.key}|${t.ply}|sac`));
  }

  /** The live switch to phase 2 (both screens): the 2.5 s transition. */
  onStage(e: { stage: 1 | 2; at: number | null; game: number }) {
    const host = this.host;
    if (!host || e.stage !== 2 || this.applied === 2 || this.trans) return;
    const st = host.state();
    if (!st || st.game !== e.game) return;
    if (!this.visible) return this.applyStage(2);
    const calm = horrorCalm();
    this.timers.push(window.setTimeout(() => this.profile.cutOff(), calm ? 0 : 350));
    const tr = new Transition({
      calm,
      game: host.game,
      profile: this.profile,
      onDark: () => this.applyStage(2),
      onDone: () => {
        this.trans = null;
        host.render();
        // 2.9 s: the first phase-2 line (the same on both screens: chosen by the escalation ply)
        const at = e.at ?? 0;
        this.timers.push(
          window.setTimeout(() => {
            const s = host.state();
            if (!s || s.game !== e.game || this.profile.currentText()) return;
            const l = enterLine(at);
            this.profile.say({ id: l.id, q: -1, text: l.text, expr: 'stare', corrupt: true });
          }, 400),
        );
      },
    });
    this.trans = tr;
    tr.start();
    host.render();
  }

  blocking() {
    return !!this.trans;
  }

  show() {
    this.visible = true;
    if (this.applied === 2 && !this.released) this.applyStage(2);
  }
  hide() {
    this.visible = false;
    this.trans?.destroy();
    this.trans = null;
    setHorror(false, false);
    setDrone(false);
    setMoveSoundOverride(null);
  }
  onEndClosed(st: UState) {
    // a phase-2 win: relief — the normal theme returns (600 ms)
    if (st.stage === 2 && st.result?.winner === st.teamColor && !this.released) {
      this.released = true;
      releaseHorror();
      setDrone(false);
      setMoveSoundOverride(null);
    }
  }
}

/** Phase 2: move / capture / check sounds are the distorted ones. */
function phase2MoveSound(e: BoardMoveEvent): boolean {
  hsfx(e.kind === 'check' ? 'check2' : e.kind === 'capture' ? 'capture2' : 'move2');
  return true;
}
