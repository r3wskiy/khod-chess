/**
 * «Вдвоём против Фишера» — the game screen for both variants: online (CoopGame, created/joined in the
 * «Игра по сети» lobby) and one device (CoopLocal). The Fischer mini-profile sits ABOVE the board (desktop and
 * phone); the team card, move list with the team's badges, resign, code and banners are in the side column.
 * No hints, undo or evaluation. The engine holder holds the boss while the intro cutscene plays.
 */
import { Chess } from 'chess.js';
import { fischerPortrait } from '../../design/fischer.ts';
import { engine, engineState, go, history, settings, store, type FischerRequest, type NavParams, type Screen } from '../app.ts';
import { kingSquare, Board, castlingRookSquare } from '../board.ts';
import { createBoss, type BossPlayer } from '../core/boss.ts';
import {
  CoopGame,
  CoopLocal,
  COOP_STATUS_LABELS,
  isBossPly,
  savedCoopGames,
  teamSeat,
  type Color,
  type CoopRole,
  type CoopStatus,
  type CoopTurn,
  type Seat,
  type Taunt,
} from '../core/coop.ts';
import { fischerCatalogue, resolveTaunt } from '../core/fischer-lines.ts';
import { REASON_LABELS } from '../core/game.ts';
import type { OnlineResult, RoomTransport } from '../core/online.ts';
import type { MoveClass } from '../core/review.ts';
import { readJson, type KeyValueStore } from '../core/storage.ts';
import { onlineTransport } from '../core/transport.ts';
import { sfx, wireBoardSounds } from '../sound.ts';
import { clear, confirmButton, copyText, h, sanRu } from '../ui/dom.ts';
import { BossProfile, Cutscene, endOverlay, teamAvatar, teamCard, type Mate } from '../ui/fischer.ts';
import { MoveList } from '../ui/movelist.ts';
import { avatar } from '../ui/widgets.ts';

// ---------------------------------------------------------------- environment, boss, test hook

/**
 * Test hook (e2e): `window.__khodFischerTest = { movetime, minDelayMs, script: ['f7f6', …], takeoverMs, slowMs }`
 * before the game starts — a fast boss, scripted boss moves (played while legal, then the engine), short takeover.
 */
interface FischerTestHook {
  movetime?: number;
  minDelayMs?: number;
  script?: string[];
  takeoverMs?: number;
  slowMs?: number;
}
const testHook = (): FischerTestHook => {
  const t = (globalThis as { __khodFischerTest?: FischerTestHook }).__khodFischerTest;
  return t && typeof t === 'object' ? t : {};
};

function makeBoss(): BossPlayer | null {
  if (engineState === 'failed') return null;
  const t = testHook();
  const boss = createBoss(engine, { movetime: t.movetime ?? 2500, minDelayMs: t.minDelayMs ?? 1200 });
  const script = Array.isArray(t.script) ? [...t.script] : null;
  if (!script) return boss;
  // scripted boss: next scripted move while it is legal in the position, else the engine
  return {
    async move(fen, opts) {
      const c = new Chess(fen);
      while (script.length) {
        const u = script.shift()!;
        try {
          c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
          await new Promise((r) => setTimeout(r, t.minDelayMs ?? 300));
          return u;
        } catch {
          /* not legal here: try the next */
        }
      }
      return boss.move(fen, opts);
    },
    classify: (f, u, o) => boss.classify(f, u, o),
    prefetch: (f) => boss.prefetch(f),
    newGame: () => boss.newGame(),
  };
}

export interface CoopEnv {
  transport: RoomTransport | null;
  store: KeyValueStore;
}
let envProvider: () => Promise<CoopEnv> = async () => ({ transport: await onlineTransport(), store });
/** The online screen registers its transport/store (dev «две вкладки» mode uses its own). */
export function setCoopEnv(fn: () => Promise<CoopEnv>) {
  envProvider = fn;
}

export function newCoopGame(transport: RoomTransport, st: KeyValueStore): CoopGame {
  const t = testHook();
  return new CoopGame(transport, {
    store: st,
    boss: makeBoss(),
    catalogue: fischerCatalogue(),
    history,
    takeoverMs: t.takeoverMs,
    slowMs: t.slowMs,
  });
}

// ---------------------------------------------------------------- unified state

type Src = { kind: 'online'; g: CoopGame } | { kind: 'local'; g: CoopLocal };

interface UState {
  online: boolean;
  code: string;
  role: CoopRole | 'local';
  status: CoopStatus;
  game: number;
  teamColor: Color;
  hostName: string;
  guestName: string;
  moves: string[];
  turn: CoopTurn | null;
  result: OnlineResult | null;
  taunt: Taunt | null;
  bossThinking: boolean;
  verdicts: Record<number, MoveClass>;
  resignedBy: Seat | null;
  rematch: { me: boolean; partner: boolean };
  canTakeOver: boolean;
  partnerAwayMs: number;
  partnerPresent: boolean;
  solo: Seat | null;
  engineHolder: Seat;
  spectators: number;
  issue: string | null;
  path: 'direct' | 'relay' | null;
}

function stateOf(src: Src): UState {
  if (src.kind === 'local') {
    const s = src.g.getState();
    return {
      online: false,
      code: '',
      role: 'local',
      status: s.result ? 'over' : 'playing',
      game: s.game,
      teamColor: s.teamColor,
      hostName: s.names[0],
      guestName: s.names[1],
      moves: s.moves,
      turn: s.turn,
      result: s.result,
      taunt: s.taunt,
      bossThinking: s.bossThinking,
      verdicts: s.verdicts,
      resignedBy: s.resignedBy,
      rematch: { me: false, partner: false },
      canTakeOver: false,
      partnerAwayMs: 0,
      partnerPresent: true,
      solo: null,
      engineHolder: 'host',
      spectators: 0,
      issue: null,
      path: null,
    };
  }
  const s = src.g.getState();
  return {
    online: true,
    code: s.code,
    role: s.role,
    status: s.status,
    game: s.game,
    teamColor: s.teamColor ?? 'w',
    hostName: s.hostName || 'Игрок',
    guestName: s.guestName || (s.role === 'host' ? 'Напарник' : 'Игрок'),
    moves: s.moves,
    turn: s.turn,
    result: s.result,
    taunt: s.taunt,
    bossThinking: s.bossThinking,
    verdicts: s.verdicts,
    resignedBy: s.resignedBy,
    rematch: s.rematch,
    canTakeOver: s.canTakeOver,
    partnerAwayMs: s.partnerAwayMs,
    partnerPresent: s.partnerPresent,
    solo: s.solo,
    engineHolder: s.engineHolder,
    spectators: s.spectators,
    issue: s.issue,
    path: s.path,
  };
}

const phoneLayout = () => {
  try {
    return window.matchMedia('(max-width: 699px)').matches;
  } catch {
    return false;
  }
};
const colorWord = (c: Color, form: 'nom' | 'ins' = 'nom') => (form === 'ins' ? (c === 'w' ? 'белыми' : 'чёрными') : c === 'w' ? 'белые' : 'чёрные');
const fmtAway = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
/** «1. e4» / «7… Кf6» */
const moveLabel = (ply1: number, san: string) => `${Math.floor((ply1 - 1) / 2) + 1}${ply1 % 2 ? '.' : '…'}${sanRu(san)}`;
const movetext = (pgn: string) => pgn.replace(/\[[^\]]*\]\s*/g, '').trim();

/** Russian diminutives / names in -а/-я that are male (the default for -а/-я is female). */
const MALE_A = new Set(
  'миша гриша паша ваня петя коля толя костя витя федя дима вова лёва лева лёша леша алёша алеша гоша гена боря юра серёжа сережа стёпа степа тёма тема даня митя яша лёня леня жора сава никита илья кузьма фома лука савва данила гаврила'
    .split(' '),
);
/** Either: the verb form is not guessed. */
const ANY_A = new Set('саша саня женя валя слава шура'.split(' '));
/** DESIGN «Аня сдала партию»: «Миша сдал партию» / «Вы сдали партию»; a name of either gender (Саша) → «Саша — сдача партии». */
export function resignedPhrase(name: string, me: boolean): string {
  if (me) return 'Вы сдали партию';
  const first = (name.trim().split(/\s+/)[0] ?? '').toLowerCase();
  if (ANY_A.has(first) || /ь$/.test(first)) return `${name} — сдача партии`;
  const female = /[ая]$/.test(first) && !MALE_A.has(first);
  return `${name} ${female ? 'сдала' : 'сдал'} партию`;
}

// ---------------------------------------------------------------- the screen

let active: FischerView | null = null;

class FischerView {
  readonly el: HTMLElement;
  src: Src | null = null;
  private unsub: (() => void)[] = [];
  private board: Board;
  private profile = new BossProfile();
  private moveList = new MoveList('Ходов пока нет.');
  private pill = h('div.fi-pill', { role: 'status', tabindex: '-1' });
  private bwrap: HTMLElement;
  private endHost = h('div.fi-endhost');
  private side: HTMLElement;
  private banners = h('div.on-banners');
  private teamHost = h('div.fi-teamhost');
  private resultBox = h('div.fi-resultbox');
  private actions = h('div.fi-actions');
  private info = h('div.fi-info-row');
  private infoNet = h('div.on-info');
  private empty: HTMLElement;
  private gameEl: HTMLElement;
  private posKey = '';
  private interactive = false;
  private viewPly: number | null = null;
  private quiet = false;
  private cut: Cutscene | null = null;
  private endDismissed = -1;
  private endSig = '';
  private teamSig = '';
  private infoSig = '';
  private tickTimer = 0;
  private lastTaunt: { q: number; game: number } | null = null;
  private resignBtn = confirmButton('Сдаться', 'Точно сдаться?', 'btn-ghost btn-danger', () => this.resign());
  /** last turn kind seen by render (phone: the bubble hides when the team's turn starts) */
  private lastTurnKind: string | null = null;
  private note = '';
  private noteTimer = 0;
  private superseded = false;
  private flipped = false;

  constructor() {
    this.board = new Board({
      movesFrom: (sq) => {
        const src = this.src;
        if (!src || this.viewPly !== null || !this.myTurn()) return [];
        return src.g.legalMoves(sq).map((m) => ({ to: m.to, capture: !!m.captured, promotion: !!m.promotion, alias: castlingRookSquare(m) }));
      },
      onMove: (from, to, promotion) => {
        const san = this.src?.g.move({ from, to, promotion });
        if (!san) this.render();
      },
    });
    wireBoardSounds(this.board, () => this.quiet);
    this.moveList.onSelect = (ply) => this.navigate(ply);
    // a move attempt out of turn: «illegal» + the pill shakes
    this.board.el.addEventListener('pointerdown', () => {
      const st = this.src ? stateOf(this.src) : null;
      if (!st || st.result || this.viewPly !== null || this.myTurn() || st.role === 'spectator') return;
      sfx('illegal');
      this.pill.classList.remove('shake');
      void this.pill.offsetWidth;
      this.pill.classList.add('shake');
    });
    this.bwrap = h('div.fi-bwrap', null, this.board.el, this.endHost);
    const col = h('div.fi-col', null, this.profile.el, this.bwrap, this.pill);
    this.side = h(
      'aside.fi-side',
      null,
      this.banners,
      h('section.panel.moves-panel', null, this.moveList.el),
      this.teamHost,
      this.resultBox,
      this.actions,
      this.info,
      this.infoNet,
    );
    this.gameEl = h('div.fi-game', { hidden: true }, col, this.side);
    this.empty = h(
      'section.panel.on-unavail.fi-empty',
      null,
      h('span.fp', { style: 'width:56px;height:56px', html: fischerPortrait('neutral') }),
      h('p', { text: 'Партии против Фишера сейчас нет. Создайте её по сети или сыграйте вдвоём за одним устройством.' }),
      h('div.row', null, h('button.btn-primary', { type: 'button', text: 'Вдвоём против Фишера', onclick: () => go('online', { online: { mode: 'fischer' } }) }), h('button', { type: 'button', text: 'За одним устройством', onclick: () => go('online', { online: { mode: 'local' } }) })),
    );
    this.el = h('main.screen-fischer', null, h('div.mn-page.fi-emptywrap', null, this.empty), this.gameEl);
  }

  // ------------------------------------------------------------ sessions

  /** Attach a game (the previous one is left / disposed). */
  open(src: Src) {
    if (this.src && this.src.g !== src.g) this.close();
    if (this.src?.g === src.g) return;
    this.src = src;
    this.posKey = this.endSig = this.teamSig = this.infoSig = '';
    this.viewPly = null;
    this.endDismissed = -1;
    this.superseded = false;
    this.profile.reset();
    const st0 = stateOf(src);
    this.lastTaunt = st0.taunt ? { q: st0.taunt.q, game: st0.game } : null;
    // CoopGame and CoopLocal share these event names
    const g = src.g as unknown as { on(e: string, f: (p: never) => void): () => void };
    const on = (ev: string, fn: (p: never) => void) => this.unsub.push(g.on(ev, fn));
    on('change', () => this.render());
    on('taunt', (t: Taunt) => this.onTaunt(t));
    on('move', (m: { mine: boolean; by: string }) => {
      // a team move arrived while the intro still plays: end it for this player
      if (this.cut?.running && m.by !== 'boss') this.cut.skip();
    });
    on('gameover', (r: OnlineResult) => this.onGameOver(r));
    on('bothConnected', (e: { game: number; host: string; guest: string; teamColor: Color }) => this.intro(e));
    on('newGame', () => {
      this.viewPly = null;
      this.endDismissed = -1;
      this.profile.reset();
    });
    on('superseded', () => {
      this.superseded = true;
      this.render();
    });
    on('epoch', (e: { solo: Seat | null; eng: Seat }) => {
      const st = this.src && stateOf(this.src);
      if (!st || st.role === 'local' || st.role === 'spectator') return;
      if (e.solo && e.solo !== st.role) this.flash(`${this.partnerName(st)} играет за двоих: вы долго были не в сети`);
      else if (!e.solo) this.flash('Снова вдвоём: ходы по очереди');
    });
    on('rollback', () => this.flash('Ходы, сделанные без связи, отменены: напарник продолжил партию за двоих'));
    clearInterval(this.tickTimer);
    this.tickTimer = window.setInterval(() => this.tick(), 1000);
    this.gameEl.hidden = false;
    this.empty.parentElement!.hidden = true;
    this.render(false);
  }

  close() {
    const src = this.src;
    if (!src) return;
    for (const u of this.unsub) u();
    this.unsub = [];
    this.cut?.destroy();
    this.cut = null;
    clearInterval(this.tickTimer);
    if (src.kind === 'online') src.g.leave();
    else src.g.dispose();
    this.src = null;
    this.gameEl.hidden = true;
    this.empty.parentElement!.hidden = false;
  }

  showEmpty() {
    if (this.src) return;
    this.gameEl.hidden = true;
    this.empty.parentElement!.hidden = false;
  }

  private myTurn(): boolean {
    const src = this.src;
    if (!src) return false;
    return src.kind === 'online' ? src.g.isMyTurn() : src.g.isHumanTurn();
  }

  private partnerName(st: UState): string {
    return st.role === 'host' ? st.guestName : st.hostName;
  }
  private seatName(st: UState, s: Seat): string {
    return s === 'host' ? st.hostName : st.guestName;
  }
  private authorAt(st: UState, ply: number): Seat | 'boss' {
    const src = this.src!;
    if (src.kind === 'online') return (src.g.authorAt(ply) ?? 'host') as Seat | 'boss';
    return isBossPly(ply, st.teamColor) ? 'boss' : teamSeat(ply, st.game);
  }
  /** The team member a taunt is about ({p}). */
  private moverOf(st: UState, t: Taunt): string | undefined {
    const ply = t.event === 'slow' ? t.ply : t.ply - 1;
    if (ply < 0) return undefined;
    const a = this.authorAt(st, ply);
    return a === 'boss' ? undefined : this.seatName(st, a);
  }

  private resign() {
    const src = this.src;
    if (!src) return;
    if (src.kind === 'online') return src.g.resign();
    // one device: the player whose turn it is pressed it (during Fischer's turn: the team)
    const t = src.g.getState().turn;
    src.g.resign(t?.kind === 'team' ? t.seat : null);
  }

  // ------------------------------------------------------------ events

  private onTaunt(t: Taunt) {
    const st = this.src ? stateOf(this.src) : null;
    if (!st) return;
    if (this.lastTaunt && this.lastTaunt.game === st.game && t.q <= this.lastTaunt.q) return;
    this.lastTaunt = { q: t.q, game: st.game };
    const r = resolveTaunt(t, { a: st.hostName, b: st.guestName, p: this.moverOf(st, t) });
    if (!r) return;
    // the intro shows the challenge itself; a players' start line is never a bubble (it would be one on one screen
    // only — the engine holder's intro always gets it in time, the partner's may already be over)
    if (t.event === 'start' && this.cut?.running) {
      this.cut.setDare(r.text);
      return;
    }
    if (t.event === 'start' && st.role !== 'spectator') return;
    this.profile.say({ ...r, id: t.id, q: t.q });
    if (this.endSig) this.render();
  }

  private onGameOver(r: OnlineResult) {
    const st = this.src ? stateOf(this.src) : null;
    if (!st) return;
    this.cut?.skip();
    if (st.role === 'spectator') return void sfx('draw', 150);
    if (!r.winner) sfx('draw', 150);
    else if (r.winner === st.teamColor) {
      sfx('win', 150);
      sfx('promote', 450);
    } else sfx('lose', 150);
  }

  /** Both players are here (or a local game starts): the cutscene; the engine holder holds the boss meanwhile. */
  intro(e: { game: number; host: string; guest: string; teamColor: Color }) {
    const src = this.src;
    if (!src) return;
    const st = stateOf(src);
    const holder = src.kind === 'local' || st.engineHolder === st.role;
    if (holder) src.g.holdBoss(true);
    this.cut?.destroy();
    const me = st.role === 'host' || st.role === 'guest' ? st.role : null;
    const taunt = st.taunt && st.taunt.event === 'start' ? resolveTaunt(st.taunt, { a: e.host, b: e.guest }) : null;
    const dare = taunt?.text ?? `${e.host} и ${e.guest}. Двое на одного? Честно. Почти.`;
    if (st.taunt && st.taunt.event === 'start') this.lastTaunt = { q: st.taunt.q, game: st.game };
    const team = [
      { name: e.host, me: me === 'host' },
      { name: e.guest, me: me === 'guest' },
    ];
    this.render(false);
    const cut = new Cutscene({
      dare,
      team,
      rematch: e.game > 0,
      // the partner's rematch card waits for the holder's challenge line (identical on both screens)
      awaitDare: !taunt && !holder,
      bossColor: e.teamColor === 'w' ? 'b' : 'w',
      target: () => this.profile.pwrap,
      focusAfter: () => (this.src === src ? this.pill : null),
      onDone: () => {
        if (this.cut === cut) this.cut = null;
        this.profile.pwrap.style.visibility = '';
        if (holder && this.src === src) src.g.holdBoss(false);
        sfx('start');
        this.render();
      },
    });
    this.cut = cut;
    this.profile.pwrap.style.visibility = 'hidden';
    cut.start();
  }

  private flash(text: string) {
    this.note = text;
    clearTimeout(this.noteTimer);
    this.noteTimer = window.setTimeout(() => {
      this.note = '';
      this.render();
    }, 5000);
    this.render();
  }

  private tick() {
    const st = this.src ? stateOf(this.src) : null;
    if (st && st.online && (!st.partnerPresent || st.canTakeOver)) this.render();
  }

  // ------------------------------------------------------------ navigation

  private navigate(ply: number) {
    const st = this.src ? stateOf(this.src) : null;
    if (!st) return;
    const n = st.moves.length;
    const p = Math.max(0, Math.min(n, ply));
    const prev = this.viewPly ?? n;
    this.viewPly = p === n ? null : p;
    this.quiet = true;
    this.render(Math.abs(prev - p) === 1);
    this.quiet = false;
  }

  onKey(e: KeyboardEvent): boolean {
    const st = this.src ? stateOf(this.src) : null;
    if (!st || this.cut?.running) return false;
    const n = st.moves.length;
    const cur = this.viewPly ?? n;
    if (e.key === 'ArrowLeft') this.navigate(cur - 1);
    else if (e.key === 'ArrowRight') this.navigate(cur + 1);
    else if (e.key === 'Home') this.navigate(0);
    else if (e.key === 'End') this.navigate(n);
    else if (e.key === 'f' || e.key === 'F' || e.key === 'а' || e.key === 'А') {
      this.flipped = !this.flipped;
      this.posKey = '';
      this.render(false);
    } else if (e.key === 'Escape') {
      if (st.result && !this.endHost.firstChild) return false;
      if (this.endHost.firstChild) {
        this.endDismissed = st.game;
        this.render();
        return true;
      }
      return false;
    } else return false;
    return true;
  }

  // ------------------------------------------------------------ render

  render(animate = true) {
    const src = this.src;
    if (!src) return;
    const st = stateOf(src);
    const me: Seat | null = st.role === 'host' || st.role === 'guest' ? st.role : null;
    const local = st.role === 'local';
    const board = this.board;
    const want: Color = this.flipped ? (st.teamColor === 'w' ? 'b' : 'w') : st.teamColor;
    if (board.getOrientation() !== want) board.setOrientation(want);

    // position + move list
    const c = new Chess();
    const n = st.moves.length;
    if (this.viewPly !== null && this.viewPly >= n) this.viewPly = null;
    const upto = this.viewPly ?? n;
    const items: { san: string; color: Color; moveNumber: number; cls?: MoveClass | null }[] = [];
    let fen = c.fen();
    let last: { from: string; to: string } | null = null;
    for (let i = 0; i < n; i++) {
      const u = st.moves[i];
      const mv = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      items.push({ san: mv.san, color: mv.color, moveNumber: Math.floor(i / 2) + 1, cls: isBossPly(i, st.teamColor) ? null : (st.verdicts[i + 1] ?? null) });
      if (i + 1 === upto) {
        fen = c.fen();
        last = { from: mv.from, to: mv.to };
      }
    }
    if (upto === 0) fen = new Chess().fen();
    const toMove = fen.split(' ')[1] as Color;
    const inCheck = upto > 0 && /[+#]$/.test(items[upto - 1].san);
    const posKey = `${fen}|${last?.from}${last?.to}|${board.getOrientation()}`;
    if (posKey !== this.posKey) {
      this.posKey = posKey;
      board.setPosition(fen, { lastMove: last, check: inCheck ? kingSquare(fen, toMove) : null, animate });
    }
    const interactive = this.viewPly === null && this.myTurn() && !this.superseded;
    if (interactive !== this.interactive) {
      this.interactive = interactive;
      board.setInteractive(interactive);
    }
    this.moveList.set(items, upto);

    // whose turn: ring + pill + profile status
    const turn = st.turn;
    const partnerColor = (name: string) => avatar(name || '?').style.background;
    let ring = '';
    let pillKind = '';
    const pill: (Node | string)[] = [];
    let status = '';
    let thinking = false;
    if (st.result) {
      status = 'Партия окончена';
    } else if (st.status === 'waiting' && n === 0 && st.online) {
      status = 'Ждёт второго игрока';
    } else if (turn?.kind === 'boss') {
      ring = 'var(--gold)';
      pillKind = 'boss';
      const next = this.authorAt(st, turn.ply + 1);
      const nextText = next === 'boss' ? '' : next === me ? 'после него ваш ход' : `после него ходит ${this.seatName(st, next)}`;
      if (st.status === 'boss-waiting') {
        status = COOP_STATUS_LABELS['boss-waiting'];
        pill.push(h('span.fp', { html: fischerPortrait('neutral', { small: true }) }), status);
      } else {
        thinking = st.bossThinking;
        status = thinking ? 'Фишер думает' : 'Ход Фишера';
        pill.push(h('span.fp', { html: fischerPortrait('neutral', { small: true }) }), status, nextText ? h('small', { text: ` · ${nextText}` }) : '');
      }
    } else if (turn) {
      const seat = turn.seat ?? 'host';
      const name = this.seatName(st, seat);
      if (local) {
        ring = 'var(--accent)';
        pillKind = 'me';
        status = `Ждёт, пока сходит ${name}`;
        pill.push(avatar(name), `Ходит ${name}`, h('small', { text: ` · ${colorWord(st.teamColor, 'ins')}` }));
      } else if (turn.mine) {
        ring = 'var(--accent)';
        pillKind = 'me';
        status = 'Ждёт вашего хода';
        pill.push(avatar('', { me: true }), 'Ваш ход', h('small', { text: ` · ${colorWord(st.teamColor, 'ins')}` }));
      } else {
        ring = partnerColor(name);
        pillKind = 'partner';
        status = `Ждёт, пока сходит ${name}`;
        pill.push(avatar(name), `Ходит ${name}`, me ? h('small', { text: ' · вы — после Фишера' }) : '');
      }
    }
    board.el.classList.toggle('turn', !!ring && this.viewPly === null);
    board.el.style.setProperty('--turn-c', ring || 'transparent');
    board.el.classList.toggle('locked', !st.result && !interactive && st.role !== 'spectator');
    this.pill.className = `fi-pill${pillKind ? ' ' + pillKind : ''}`;
    this.pill.dataset.turn = pillKind;
    clear(this.pill, ...pill);
    this.profile.setStatus(status, thinking);
    this.profile.el.classList.toggle('thinking', st.bossThinking);
    // phone: the bubble overlays the board's top ranks — it never takes taps (CSS) and goes away when the team is
    // to move, so the squares are clear for the move
    const turnKind = st.result ? 'over' : (turn?.kind ?? null);
    if (turnKind === 'team' && this.lastTurnKind !== 'team' && phoneLayout()) this.profile.hideBubble();
    this.lastTurnKind = turnKind;

    this.renderTeam(st, me);
    this.renderBanners(st, me);
    this.renderEnd(st, me);
    this.renderActions(st);
    this.renderInfo(st);
  }

  private teamSub(st: UState, seat: Seat, me: Seat | null): string {
    const isMe = seat === me;
    if (st.result) return st.role === 'local' || isMe ? 'в команде' : 'напарник';
    if (st.online && !isMe && !st.partnerPresent && st.partnerAwayMs > 0) return `не в сети ${fmtAway(st.partnerAwayMs)}`;
    if (st.solo && st.solo !== seat) return 'ходы делает напарник';
    const turn = st.turn;
    if (!turn) return '';
    if (turn.kind === 'team') {
      if (turn.seat === seat) return isMe ? 'Ваш ход' : 'Ходит сейчас';
      return isMe ? 'вы — после Фишера' : 'после Фишера';
    }
    const next = this.authorAt(st, turn.ply + 1);
    if (next === seat) return isMe ? 'ваш ход следующий' : 'следующий ход';
    return 'ход сделан';
  }

  private renderTeam(st: UState, me: Seat | null) {
    const first = st.teamColor === 'w' ? 0 : 1;
    const opener = teamSeat(first, st.game);
    const seats: Seat[] = [opener, opener === 'host' ? 'guest' : 'host'];
    const active = !st.result && st.turn?.kind === 'team' ? st.turn.seat : null;
    const mates: Mate[] = seats.map((s) => ({
      key: s,
      name: this.seatName(st, s),
      me: s === me,
      sub: this.teamSub(st, s, me),
      on: active === s,
      other: active === s && st.role !== 'local' && s !== me,
      dot: st.online && me ? (s === me ? (st.status === 'offline' ? 'offline' : 'online') : st.partnerPresent ? 'online' : 'waiting') : null,
    }));
    const sig = JSON.stringify([st.teamColor, mates]);
    if (sig === this.teamSig) return;
    this.teamSig = sig;
    clear(this.teamHost, teamCard(colorWord(st.teamColor), seats.map((s) => ({ name: this.seatName(st, s), me: s === me })), mates));
  }

  private banner(text: string, sub: string | null, buttons: HTMLElement[] = [], neutral = true, dot?: string, key?: string): HTMLElement {
    return h(
      'div',
      { class: `on-banner${neutral ? ' neutral' : ''}`, role: 'status', 'data-banner': key ?? null },
      h('p', null, dot ? h('span', { class: `on-dot ${dot}` }) : null, h('span.on-bt', null, text, sub ? h('span', { text: sub }) : null)),
      buttons.length ? h('div.on-bbtns', null, ...buttons) : null,
    );
  }

  private renderBanners(st: UState, me: Seat | null) {
    const list: HTMLElement[] = [];
    const src = this.src!;
    if (st.role === 'spectator') list.push(this.banner('Вы смотрите партию', `${st.hostName} и ${st.guestName} против Фишера`, [], true, undefined, 'spectator'));
    if (st.status === 'offline') list.push(this.banner('Нет связи', st.issue ?? 'Переподключение…', [], true, 'waiting', 'offline'));
    else if (st.issue) list.push(this.banner(st.issue, null, [], true, 'waiting', 'issue'));
    if (st.online && me && !st.result) {
      const partner = this.partnerName(st);
      if (st.status === 'waiting' && st.moves.length === 0)
        list.push(this.banner('Ждём второго игрока', `Код партии ${st.code.toUpperCase()}`, [], true, 'waiting', 'waiting'));
      else if (st.solo === me) list.push(this.banner('Вы играете за двоих', st.partnerPresent ? 'Напарник вернулся — сейчас снова будете ходить по очереди' : 'Если напарник вернётся, ходы снова пойдут по очереди', [], true, undefined, 'solo'));
      else if (!st.partnerPresent && st.partnerAwayMs > 0) {
        const takeBtn = h('button.btn-primary', { type: 'button', 'data-act': 'takeover', text: 'Играть за двоих' });
        takeBtn.addEventListener('click', () => {
          if (src.kind === 'online' && src.g.takeOver()) this.flash('Теперь вы ходите за всю команду');
        });
        const bossWaiting = st.status === 'boss-waiting';
        const title = bossWaiting ? COOP_STATUS_LABELS['boss-waiting'] : `${partner} не в сети`;
        const sub = st.canTakeOver
          ? `Не в сети ${fmtAway(st.partnerAwayMs)}. Можно доиграть одному: вы будете ходить за всю команду${me === 'guest' ? ', а Фишер будет считать на этом устройстве' : ''}.`
          : bossWaiting
            ? `${partner} не в сети ${fmtAway(st.partnerAwayMs)}. Партия продолжится, когда он вернётся`
            : `Не в сети ${fmtAway(st.partnerAwayMs)} · ждём переподключения…`;
        list.push(this.banner(title, sub, st.canTakeOver ? [takeBtn] : [], !st.canTakeOver, 'waiting', bossWaiting ? 'boss-waiting' : 'away'));
      }
    }
    if (this.superseded) list.push(this.banner('Партия открыта в другой вкладке', 'Здесь она больше не обновляется', [], true, undefined, 'superseded'));
    if (this.note) list.push(this.banner(this.note, null, [], true, undefined, 'note'));
    const sig = list.map((b) => b.textContent + '|' + [...b.querySelectorAll('button')].map((x) => (x as HTMLButtonElement).disabled).join()).join('#');
    if (sig === this.banners.dataset.sig) return;
    this.banners.dataset.sig = sig;
    clear(this.banners, ...list);
  }

  private endText(st: UState, me: Seat | null): { kind: 'win' | 'loss' | 'draw'; eyebrow: string; title: string; text: string } {
    const r = st.result!;
    const n = st.moves.length;
    const moveNo = Math.floor((n - 1) / 2) + 1;
    const team = me ? `Вы и ${this.partnerName(st)}` : `${st.hostName} и ${st.guestName}`;
    if (!r.winner) {
      return { kind: 'draw', eyebrow: `Ничья · ${REASON_LABELS[r.reason].toLowerCase()}`, title: 'Пол-очка у чемпиона', text: 'Против Фишера ничья — уже результат.' };
    }
    if (r.winner === st.teamColor) {
      return { kind: 'win', eyebrow: '', title: 'Вы победили Фишера', text: `${r.reason === 'checkmate' ? `Мат на ${moveNo}-м ходу. ` : ''}${team} — 1:0. Такое бывает редко.` };
    }
    // a useful line: the team's best move (with its author) and blunders
    const c = new Chess();
    const sans: string[] = [];
    for (const u of st.moves) sans.push(c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }).san);
    const rank: Record<string, number> = { only: 3, best: 2, excellent: 1 };
    let best: number | null = null;
    let blunders = 0;
    for (const [k, cls] of Object.entries(st.verdicts)) {
      const ply = Number(k);
      if (cls === 'blunder') blunders++;
      if (rank[cls] && (best === null || rank[cls] > rank[st.verdicts[best]])) best = ply;
    }
    const parts: string[] = [];
    if (best !== null && sans[best - 1]) {
      const a = this.authorAt(st, best - 1);
      const who = a === 'boss' ? '' : a === me ? 'вы' : this.seatName(st, a);
      parts.push(`Лучший ход команды — ${moveLabel(best, sans[best - 1])}${who ? ` (${who})` : ''}.`);
    }
    parts.push(blunders ? `Зевков: ${blunders}.` : Object.keys(st.verdicts).length ? 'Без зевков — уже неплохо.' : 'Фишер не прощает ошибок.');
    // DESIGN: «Аня сдала партию» instead of the eyebrow; no move number before the first move
    const head = r.reason === 'resign' ? (st.resignedBy ? resignedPhrase(this.seatName(st, st.resignedBy), st.resignedBy === me) : 'Команда сдалась') : REASON_LABELS[r.reason];
    const eyebrow = n > 0 ? `${head} · ${moveNo}-й ход` : head;
    return { kind: 'loss', eyebrow, title: 'Фишер победил', text: parts.join(' ') };
  }

  private renderEnd(st: UState, me: Seat | null) {
    const src = this.src!;
    this.gameEl.classList.toggle('fi-has-end', !!st.result && this.endDismissed !== st.game);
    if (!st.result) {
      if (this.endSig) {
        this.endSig = '';
        clear(this.endHost);
        clear(this.resultBox);
      }
      return;
    }
    const e = this.endText(st, me);
    const tauntEnd = st.taunt && st.taunt.ply === st.moves.length && ['win', 'loss', 'resign', 'draw'].includes(st.taunt.event) ? st.taunt : null;
    const said = tauntEnd ? resolveTaunt(tauntEnd, { a: st.hostName, b: st.guestName }) : null;
    const saidText = said ? (said.quote ? `«${said.text}»` : `«${said.text}»`) : null;
    let rematch: Parameters<typeof endOverlay>[0]['rematch'] = null;
    if (src.kind === 'local') rematch = { label: 'Реванш', disabled: false, onClick: () => src.g.rematch() };
    else if (me) {
      const partner = this.partnerName(st);
      rematch = {
        label: st.rematch.me ? 'Ждём напарника…' : st.rematch.partner ? 'Принять реванш' : 'Реванш',
        disabled: st.rematch.me || (!st.partnerPresent && !st.rematch.partner),
        note: st.rematch.partner && !st.rematch.me ? `${partner} предлагает реванш` : !st.partnerPresent ? `${partner} не в сети` : st.rematch.me ? 'Цвет команды поменяется' : null,
        onClick: () => src.g.requestRematch(),
      };
    }
    const dismissed = this.endDismissed === st.game;
    const sig = JSON.stringify([st.game, e, saidText, rematch && [rematch.label, rematch.disabled, rematch.note], dismissed]);
    if (sig === this.endSig) return;
    const fresh = !this.endSig.startsWith(`[${st.game},`);
    this.endSig = sig;
    const review = () => this.review();
    const menu = () => go('menu');
    if (!dismissed) {
      const over = endOverlay({ ...e, said: saidText, rematch, onReview: review, onMenu: menu, onLook: () => {
        this.endDismissed = st.game;
        this.render();
      } });
      // rebuilds (rematch state, final line) must not replay the entry animation / confetti
      if (!fresh) {
        over.style.animation = 'none';
        over.querySelector('.fi-confetti')?.remove();
      }
      clear(this.endHost, over);
    } else clear(this.endHost);
    // the same actions stay in the side column («Посмотреть доску» hides the card)
    const btn = (text: string, fn: () => void, cls = '') => h('button', { type: 'button', class: cls || null, text, onclick: fn });
    const rb = rematch ? btn(rematch.label, rematch.onClick, 'btn-primary') : null;
    if (rb && rematch) (rb as HTMLButtonElement).disabled = rematch.disabled;
    clear(
      this.resultBox,
      dismissed
        ? h(
            'div.fi-result',
            { role: 'status' },
            h('b', { text: e.kind === 'win' ? '★ Вы победили Фишера' : e.title }),
            h('span.muted.small', { text: e.kind === 'draw' ? e.eyebrow : e.text }),
            h('div.row', null, rb, btn('Разобрать партию', review), btn('Итог', () => {
              this.endDismissed = -1;
              this.render();
            })),
          )
        : null,
    );
  }

  private renderActions(st: UState) {
    const playing = !st.result && st.role !== 'spectator' && (st.moves.length > 0 || st.role === 'local' || st.status !== 'waiting');
    if (playing && !this.actions.contains(this.resignBtn)) clear(this.actions, this.resignBtn);
    else if (!playing && this.actions.firstChild) clear(this.actions);
  }

  private renderInfo(st: UState) {
    const sig = `${st.code}|${st.spectators}|${st.path}|${st.online}`;
    if (sig === this.infoSig) return;
    this.infoSig = sig;
    const parts: (Node | string)[] = [];
    if (st.online) {
      const chip = h('button.on-chip', { type: 'button', title: 'Скопировать код', 'data-code': st.code, text: st.code.toUpperCase() });
      chip.addEventListener('click', async () => {
        const ok = await copyText(st.code.toUpperCase());
        chip.textContent = ok ? 'Скопировано' : st.code.toUpperCase();
        setTimeout(() => (chip.textContent = st.code.toUpperCase()), 1500);
      });
      parts.push(h('span.on-codeinfo', null, 'Код партии ', chip));
    } else parts.push(h('span', { text: 'За одним устройством' }));
    parts.push(h('span', { text: 'Ничьих Фишер не предлагает' }));
    clear(this.info, ...parts);
    const net: (Node | string | null)[] = [];
    if (st.spectators > 0) net.push(h('span.on-spect', { text: `Зрителей: ${st.spectators}` }));
    if (st.path)
      net.push(
        h('span', {
          class: `on-path ${st.path}`,
          'data-path': st.path,
          text: st.path === 'direct' ? 'Связь: напрямую' : 'Связь: через ретранслятор',
        }),
      );
    net.push(h('span.sp'));
    if (st.online) net.push(confirmButton('Выйти из партии', 'Точно выйти?', 'btn-ghost on-leave', () => this.leave()));
    else net.push(confirmButton('Закончить', 'Точно закончить?', 'btn-ghost on-leave', () => this.leave()));
    clear(this.infoNet, ...net);
  }

  private leave() {
    this.close();
    go('menu');
  }

  review() {
    const src = this.src;
    if (!src) return;
    const st = stateOf(src);
    const pgn = src.g.pgn();
    const mt = movetext(pgn);
    const rec = history.list().find((r) => (r.mode === 'coop' || r.mode === 'coop-local') && movetext(r.pgn) === mt);
    go('review', { review: { pgn, gameId: rec?.id, playerColor: st.teamColor, analyse: engineState !== 'failed' } });
  }

  /** for the menu's «Продолжить» card */
  summary() {
    const src = this.src;
    if (!src) return null;
    const st = stateOf(src);
    if (st.result || st.role === 'spectator' || st.status === 'left') return null;
    if (st.online && st.moves.length === 0) return null;
    return { st, local: src.kind === 'local' };
  }
}

// ---------------------------------------------------------------- menu / lobby helpers

export interface CoopContinue {
  fen: string;
  lastMove: { from: string; to: string } | null;
  orientation: Color;
  title: string;
  meta: string;
  savedAt: number;
  go: () => void;
}

function replayInfo(moves: string[]): { fen: string; last: { from: string; to: string } | null; over: boolean } | null {
  try {
    const c = new Chess();
    let last: { from: string; to: string } | null = null;
    for (const u of moves) {
      const mv = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      last = { from: mv.from, to: mv.to };
    }
    return { fen: c.fen(), last, over: c.isGameOver() };
  } catch {
    return null;
  }
}

/** The unfinished coop game for the menu: the live one, else a saved online / one-device game. */
export function coopContinue(): CoopContinue | null {
  const live = active?.summary();
  if (live) {
    const info = replayInfo(live.st.moves)!;
    const t = live.st.turn;
    const who = !t ? '' : t.kind === 'boss' ? 'Ход Фишера' : t.mine && !live.local ? 'Ваш ход' : `Ходит ${t.name}`;
    return {
      fen: info.fen,
      lastMove: info.last,
      orientation: live.st.teamColor,
      title: 'Вдвоём против Фишера',
      meta: `${who} · ${live.local ? `${live.st.hostName} и ${live.st.guestName}` : `с ${live.st.role === 'host' ? live.st.guestName : live.st.hostName}`}`,
      savedAt: Date.now(),
      go: () => go('fischer'),
    };
  }
  let best: CoopContinue | null = null;
  for (const g of savedCoopGames(store)) {
    if (g.over || g.plies === 0) continue;
    const raw = readJson<{ games?: { code: string; moves?: string[]; tc0?: Color | null; game?: number; role?: string }[] } | null>(store, 'coop.v1', null);
    const rec = raw?.games?.find((x) => x.code === g.code);
    const info = rec?.moves ? replayInfo(rec.moves) : null;
    if (!info || info.over) continue;
    const tc = rec?.tc0 ? ((rec.game ?? 0) % 2 === 0 ? rec.tc0 : rec.tc0 === 'w' ? 'b' : 'w') : 'w';
    best = {
      fen: info.fen,
      lastMove: info.last,
      orientation: tc,
      title: 'Вдвоём против Фишера',
      meta: `${g.partnerName ? `с ${g.partnerName} · ` : ''}код ${g.code.toUpperCase()}`,
      savedAt: g.savedAt,
      go: () => go('fischer', { fischer: { resume: g.code } }),
    };
    break;
  }
  const loc = readJson<{ moves?: string[]; resign?: number | null; names?: string[]; tc0?: Color; game?: number; savedAt?: number } | null>(store, 'coop.local.v1', null);
  if (loc && Array.isArray(loc.moves) && loc.moves.length > 0 && loc.resign == null) {
    const info = replayInfo(loc.moves);
    if (info && !info.over) {
      const tc = loc.tc0 ? ((loc.game ?? 0) % 2 === 0 ? loc.tc0 : loc.tc0 === 'w' ? 'b' : 'w') : 'w';
      const cand: CoopContinue = {
        fen: info.fen,
        lastMove: info.last,
        orientation: tc,
        title: 'Вдвоём против Фишера',
        meta: `за одним устройством · ${(loc.names ?? []).join(' и ')}`,
        savedAt: 0,
        go: () => go('fischer', { fischer: { localResume: true } }),
      };
      if (!best) best = cand;
    }
  }
  return best;
}

// ---------------------------------------------------------------- screen

export function createFischerScreen(): Screen {
  const view = new FischerView();
  active = view;

  async function handle(req: FischerRequest) {
    if (req.online) {
      view.open({ kind: 'online', g: req.online });
      if (req.intro) view.intro(req.intro);
      return;
    }
    if (req.local || req.localResume) {
      const boss = makeBoss();
      if (!boss) {
        view.showEmpty();
        return;
      }
      const g = new CoopLocal({ boss, catalogue: fischerCatalogue(), store, history, slowMs: testHook().slowMs });
      view.open({ kind: 'local', g });
      if (req.localResume && g.resume()) return;
      const names = req.local?.names ?? ['Игрок 1', 'Игрок 2'];
      g.start({ color: req.local?.color ?? 'random', names: [names[0] || 'Игрок 1', names[1] || 'Игрок 2'] });
      return;
    }
    if (req.resume) {
      const cur = view.src;
      if (cur?.kind === 'online' && cur.g.getState().code === req.resume && cur.g.getState().status !== 'left') return;
      const env = await envProvider();
      if (!env.transport) {
        view.showEmpty();
        return;
      }
      const g = newCoopGame(env.transport, env.store);
      view.open({ kind: 'online', g });
      try {
        await g.join(req.resume, settings.onlineName);
      } catch {
        view.close();
        view.showEmpty();
      }
    }
  }

  return {
    el: view.el,
    show(params?: NavParams) {
      if (params?.fischer) void handle(params.fischer);
      else if (!view.src) view.showEmpty();
      else view.render(false);
    },
    onKey(e) {
      if (view.onKey(e)) return true;
      if (e.key === 'Escape') {
        go('menu');
        return true;
      }
      return false;
    },
  };
}

export { teamAvatar };
