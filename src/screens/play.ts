/** «Игра» — game vs Stockfish (or two players when the engine is unavailable). */
import type { Move } from 'chess.js';
import {
  delayedEngine,
  engine,
  engineState,
  go,
  history,
  onEngineState,
  onSettings,
  settings,
  store,
  updateSettings,
  BOARD_THEMES,
  timeSpec,
  type BoardTheme,
  type NavParams,
  type Screen,
  type TimeId,
} from '../app.ts';
import { castlingRookSquare, kingSquare } from '../board.ts';
import { isCancelled, type AnalysisResult, type Score } from '../core/engine.ts';
import { GameController, LEVELS, levelSpec, REASON_LABELS, type GameSnapshot, type GameStatus } from '../core/game.ts';
import { moveToUci } from '../core/notation.ts';
import { classifyMove, CLASS_LABELS, winPercentFor, type MoveClass } from '../core/review.ts';
import { readJson, writeJson } from '../core/storage.ts';
import { boardColumn, segmented, toggle } from '../ui/boardview.ts';
import { badge, clear, confirmButton, h } from '../ui/dom.ts';
import { MoveList } from '../ui/movelist.ts';
import { avatar, botFor, botIcon, ClockView, timePicker } from '../ui/widgets.ts';
import { resultSound, sfx, wireBoardSounds } from '../sound.ts';
import { Chess } from 'chess.js';

const SAVE_KEY = 'game.current.v1';
const HINTS_PER_GAME = 3;
const LIVE = { depth: 14, movetime: 700, multipv: 2 };
const AFTER = { depth: 11, movetime: 350, multipv: 1 };

type TC = { base: number; inc: number };
interface SavedClock {
  tc: TC;
  w: number;
  b: number;
}
interface Saved {
  snap: GameSnapshot;
  badges: [number, MoveClass][];
  clock?: SavedClock | null;
  /** ms since epoch of the last save */
  savedAt?: number;
}

/** The unfinished game vs the bot (for the menu's «Продолжить партию» card), or null. */
export function readSavedBotGame(): {
  fen: string;
  lastMove: { from: string; to: string } | null;
  playerColor: 'w' | 'b';
  level: number;
  opponent: 'engine' | 'human';
  plies: number;
  turn: 'w' | 'b';
  clock: SavedClock | null;
  savedAt: number;
} | null {
  const saved = readJson<Saved | null>(store, SAVE_KEY, null);
  const snap = saved?.snap;
  if (!snap || !Array.isArray(snap.moves) || snap.moves.length === 0) return null;
  try {
    const c = new Chess(snap.startFen);
    for (const m of snap.moves) c.move(m);
    if (c.isGameOver()) return null;
    const last = c.history({ verbose: true }).at(-1);
    return {
      fen: c.fen(),
      lastMove: last ? { from: last.from, to: last.to } : null,
      playerColor: snap.playerColor === 'b' ? 'b' : 'w',
      level: levelSpec(snap.level).level,
      opponent: snap.opponent === 'human' ? 'human' : 'engine',
      plies: snap.moves.length,
      turn: c.turn(),
      clock: saved.clock && saved.clock.tc ? saved.clock : null,
      savedAt: saved.savedAt ?? Date.parse(snap.startedAt) ?? 0,
    };
  } catch {
    return null;
  }
}

function scoreOf(r: AnalysisResult): Score {
  const top = r.lines[0];
  return top ? { cp: top.cp, mate: top.mate } : { cp: 0 };
}

export function createPlayScreen(): Screen {
  const game = new GameController(delayedEngine);
  const col = boardColumn({
    movesFrom: (sq) => {
      if (viewPly !== null || !game.isPlayerTurn()) return [];
      return game.legalMoves(sq).map((m) => ({ to: m.to, capture: !!m.captured, promotion: !!m.promotion, alias: castlingRookSquare(m) }));
    },
    onMove: (from, to, promotion) => {
      void game.playerMove({ from, to, promotion });
    },
  });
  const { board, evalBar } = col;
  wireBoardSounds(board, () => quiet);
  window.addEventListener('pagehide', () => persist());
  const moveList = new MoveList('Ходов пока нет.');

  // ---- state
  let viewPly: number | null = null; // null = live position
  let badges = new Map<number, MoveClass>();
  const pending = new Set<number>();
  const cache = new Map<string, Promise<AnalysisResult>>();
  const scores = new Map<string, Score>();
  let gen = 0;
  let hint: { from: string; to: string } | null = null;
  let hintBusy = false;
  let setupOpen = false;
  let savedId: string | null = null;
  /** the finished game has been written to history (once per game) */
  let finishedSaved = false;
  let errorNote = '';
  /** suppress move sounds (history browsing, undo) */
  let quiet = false;
  let visible = false;

  // ---- clocks (bot games with a time control). Bot time elapses while it thinks. As online (core/online.ts),
  // the clocks start after both first moves; they run only while this screen is visible; undo does not roll
  // the time back.
  let tc: TC | null = null;
  const rem = { w: 0, b: 0 };
  let clockSide: 'w' | 'b' | null = null;
  let clockSince = 0;
  let clockTimer = 0;
  /** clock for the next 'newgame' (new game / restore) */
  let nextClock: { tc: TC | null; w?: number; b?: number } | null = null;

  // ---- DOM
  const notice = h('div.notice', { role: 'status' });
  const oppName = h('b');
  const oppSub = h('div.muted.small.mono');
  const oppRight = h('div.opp-right');
  const oppIcon = h('span.opp-ic');
  const clocks = { opp: new ClockView(), me: new ClockView(), oppStrip: new ClockView(), meStrip: new ClockView() };
  const oppCard = h('div.panel.players', null, oppIcon, h('div.pl-nm', null, oppName, oppSub), oppRight, clocks.opp.el);
  const meSub = h('span');
  const meCard = h('div.panel.players.me-card', { hidden: true }, avatar('', { me: true }), h('div.pl-nm', null, h('b', { text: 'Вы' }), meSub), clocks.me.el);
  const overPanel = h('div.panel.gameover', { hidden: true });
  const setupPanel = h('div.panel.setup', { hidden: true });
  const movesPanel = h('div.panel.moves-panel', null, moveList.el);
  const newBtn = h('button.btn-primary', { type: 'button', text: 'Новая партия' });
  const hintBtn = h('button', { type: 'button', title: 'Подсказка: стрелка лучшего хода' });
  const undoBtn = h('button.btn-icon', { type: 'button', title: 'Отменить ход', 'aria-label': 'Отменить ход', text: '↶' });
  const flipBtn = h('button.btn-icon', { type: 'button', title: 'Перевернуть доску (F)', 'aria-label': 'Перевернуть доску', text: '⇅' });
  const resignBtn = confirmButton('Сдаться', 'Точно сдаться?', 'btn-ghost btn-danger', () => game.resign());
  const actions = h('div.row.actions', null, newBtn, hintBtn, undoBtn, flipBtn, resignBtn);
  const side = h('aside.side', null, notice, oppCard, overPanel, setupPanel, movesPanel, meCard, actions);
  const el = h('main.app.screen-play', null, col.el, side);

  // ---- analysis (eval bar + live badges). Keys from NOTES: 'live' for the position the
  // player is thinking about, 'badge' for the position after the player's move.
  const analysing = () => game.opponent === 'engine' && engineState !== 'failed' && (settings.evalBar || settings.badges);

  function analyseFen(fen: string, key: string, opts: { depth: number; movetime: number; multipv: number }) {
    let p = cache.get(fen);
    if (!p) {
      p = engine.analyse(fen, { ...opts, key });
      cache.set(fen, p);
      p.then(
        (r) => {
          scores.set(fen, scoreOf(r));
          if (displayFen() === fen) evalBar.set(scoreOf(r));
        },
        () => cache.delete(fen),
      );
    }
    return p;
  }

  function prefetchLive() {
    if (!analysing() || game.status().over || !game.isPlayerTurn()) return;
    analyseFen(game.fen(), 'live', LIVE).catch(() => {});
  }

  async function runBadge(ply: number, move: Move) {
    const myGen = gen;
    pending.add(ply);
    try {
      const before = await analyseFen(move.before, 'live', LIVE).catch((e) => {
        if (!isCancelled(e)) throw e;
        return analyseFen(move.before, 'badge-before', LIVE);
      });
      const after = await analyseFen(move.after, 'badge', AFTER);
      if (myGen !== gen || game.history()[ply - 1]?.after !== move.after) return;
      const color = move.color as 'w' | 'b';
      const gap = before.lines.length >= 2 ? winPercentFor(before.lines[0], color) - winPercentFor(before.lines[1], color) : undefined;
      const cls = classifyMove(scoreOf(before), scoreOf(after), before.bestmove, moveToUci(move), color, gap);
      badges.set(ply, cls);
      persist();
    } catch (e) {
      if (!isCancelled(e)) console.warn('badge analysis failed', e);
    } finally {
      pending.delete(ply);
      if (myGen === gen) render(false);
    }
  }

  // ---- persistence
  function persist() {
    if (game.status().over || game.history().length === 0) {
      store.remove(SAVE_KEY);
      return;
    }
    settleClock();
    const s: Saved = { snap: game.snapshot(), badges: [...badges], clock: tc ? { tc, w: rem.w, b: rem.b } : null, savedAt: Date.now() };
    writeJson(store, SAVE_KEY, s);
  }

  function saveFinished(st: GameStatus) {
    store.remove(SAVE_KEY);
    if (game.history().length === 0 || game.opponent === 'human') return;
    const rec = history.add({
      pgn: game.pgn(),
      result: st.result,
      reason: st.reason,
      playerColor: game.playerColor,
      level: game.level,
      plies: game.history().length,
    });
    savedId = rec.id;
  }

  // ---- rendering helpers
  function displayFen(): string {
    if (viewPly === null) return game.fen();
    const hist = game.history();
    return viewPly === 0 ? game.startFen : hist[viewPly - 1].after;
  }

  function render(animate = true) {
    const hist = game.history();
    const st = game.status();
    const live = viewPly === null;
    const fen = displayFen();
    const ply = live ? hist.length : viewPly!;
    const last = ply > 0 ? hist[ply - 1] : undefined;
    const turn = fen.split(' ')[1] as 'w' | 'b';
    const inCheck = live ? game.inCheck() : !!last?.san.match(/[+#]$/);
    board.setPosition(fen, {
      lastMove: last ? { from: last.from, to: last.to } : null,
      check: inCheck ? kingSquare(fen, turn) : null,
      animate,
    });
    board.setInteractive(live && game.isPlayerTurn());
    board.setArrows(live && hint ? [{ ...hint, kind: 'hint' }] : []);
    board.setHint(live && hint ? hint.from : null);
    const cls = last ? badges.get(ply) : undefined;
    board.setBadge(settings.badges && last && cls ? { square: last.to, cls } : null);

    // eval bar
    evalBar.setVisible(settings.evalBar && game.opponent === 'engine' && engineState !== 'failed');
    const sc = scores.get(fen);
    if (sc) evalBar.set(sc);
    else if (game.history().length === 0) evalBar.set(null);

    moveList.set(
      hist.map((m, i) => ({
        san: m.san,
        color: m.color as 'w' | 'b',
        moveNumber: Number(m.before.split(' ')[5]),
        cls: settings.badges ? badges.get(i + 1) : null,
        pending: settings.badges && pending.has(i + 1),
      })),
      ply,
    );
    renderPlayers(st);
    renderOver(st);
    renderButtons(st);
    renderNotice();
  }

  function lastPlayerBadge(): { cls: MoveClass; san: string } | null {
    const hist = game.history();
    for (let i = hist.length; i >= 1; i--) {
      if (hist[i - 1].color === game.playerColor) {
        const c = badges.get(i);
        return c ? { cls: c, san: hist[i - 1].san } : null;
      }
    }
    return null;
  }

  function renderPlayers(st: GameStatus) {
    const spec = levelSpec(game.level);
    const bot = botFor(spec.level);
    const human = game.opponent === 'human';
    oppName.textContent = human ? 'Игра вдвоём' : bot.name;
    oppSub.textContent = human ? 'на одной доске' : `≈ ${spec.elo} · уровень ${spec.level}`;
    oppCard.title = human ? '' : `Stockfish 18, уровень ${spec.level}`;
    if (oppIcon.dataset.level !== (human ? 'h' : String(spec.level))) {
      oppIcon.dataset.level = human ? 'h' : String(spec.level);
      clear(oppIcon, human ? avatar('2') : botIcon(spec.level));
    }
    clear(oppRight);
    const thinking = game.isThinking();
    if (thinking) oppRight.append(h('span.thinking', { text: 'думает…' }));
    else if (settings.badges && !human && !st.over && !tc) {
      const lb = lastPlayerBadge();
      if (lb) oppRight.append(h('span.muted.small', { text: CLASS_LABELS[lb.cls] }), badge(lb.cls));
    }
    const timed = !!tc && !human;
    clocks.opp.el.hidden = !timed;
    meCard.hidden = !timed;
    meSub.textContent = `${game.playerColor === 'w' ? 'белые' : 'чёрные'}${!st.over && game.isPlayerTurn() ? ' · ваш ход' : ''}`;
    // phone strips: opponent above the board, player below
    const flipped = board.getOrientation() !== game.playerColor;
    const oppStrip = h(
      'div.pline',
      null,
      human ? null : botIcon(spec.level, 28),
      h('b', { text: oppName.textContent }),
      h('span.muted.mono', { text: human ? '' : `≈ ${spec.elo}` }),
      thinking ? h('span.thinking', { text: 'думает…' }) : null,
      timed ? clocks.oppStrip.el : null,
    );
    const lb = settings.badges && !human ? lastPlayerBadge() : null;
    const meStrip = h(
      'div.pline',
      null,
      h('b', { text: human ? 'Ход: ' + (game.turn() === 'w' ? 'белые' : 'чёрные') : 'Вы' }),
      h('span.muted', { text: human ? '' : game.playerColor === 'w' ? 'белые' : 'чёрные' }),
      lb ? h('span.pl-badge', null, h('span.muted.small', { text: CLASS_LABELS[lb.cls] }), badge(lb.cls)) : null,
      timed ? clocks.meStrip.el : null,
    );
    clear(col.top, flipped ? meStrip : oppStrip);
    clear(col.bottom, flipped ? oppStrip : meStrip);
    updateClocks();
  }

  // ---- clocks
  function clockActive(): boolean {
    return !!tc && visible && game.opponent === 'engine' && !game.status().over && game.history().length >= 2;
  }
  /** charge the running side for the time since clockSince */
  function settleClock() {
    const now = performance.now();
    if (clockSide) rem[clockSide] = Math.max(0, rem[clockSide] - (now - clockSince));
    clockSince = now;
  }
  /** after any change: charge the elapsed time, add the increment for a move, restart for the side to move */
  function syncClock(movedBy?: 'w' | 'b') {
    const wasRunning = clockSide !== null;
    settleClock();
    if (movedBy && tc && wasRunning) rem[movedBy] += tc.inc;
    clockSide = clockActive() ? game.turn() : null;
    clearInterval(clockTimer);
    clockTimer = 0;
    if (clockSide) clockTimer = window.setInterval(tickClock, 100);
    updateClocks();
  }
  function remaining(c: 'w' | 'b'): number {
    return c === clockSide ? rem[c] - (performance.now() - clockSince) : rem[c];
  }
  function tickClock() {
    if (!clockSide) return;
    const left = remaining(clockSide);
    if (left <= 0) {
      settleClock();
      rem[clockSide] = 0;
      const side = clockSide;
      clockSide = null;
      clearInterval(clockTimer);
      clockTimer = 0;
      game.flag(side);
      return;
    }
    updateClocks();
  }
  function updateClocks() {
    if (!tc) return;
    const me = game.playerColor;
    const opp = me === 'w' ? 'b' : 'w';
    const mine = remaining(me);
    const theirs = remaining(opp);
    clocks.me.set(mine, clockSide === me);
    clocks.meStrip.set(mine, clockSide === me);
    clocks.opp.set(theirs, clockSide === opp);
    clocks.oppStrip.set(theirs, clockSide === opp);
  }

  function renderOver(st: GameStatus) {
    overPanel.hidden = !st.over || setupOpen;
    if (!st.over) return;
    let title = 'Ничья';
    if (st.winner) {
      if (game.opponent === 'human') title = st.winner === 'w' ? 'Победа белых' : 'Победа чёрных';
      else title = st.winner === game.playerColor ? 'Победа' : 'Поражение';
    }
    const res = st.result === '1/2-1/2' ? '½–½' : st.result.replace('-', '–');
    clear(
      overPanel,
      h('div.over-head', null, h('h2', { text: title }), h('span.mono.muted', { text: res })),
      h('div.muted', { text: st.reason ? REASON_LABELS[st.reason] : '' }),
      h(
        'div.row',
        null,
        h('button.btn-primary', {
          type: 'button',
          text: 'Разобрать партию',
          onclick: () =>
            go('review', {
              review: { pgn: game.pgn(), gameId: savedId ?? undefined, playerColor: game.playerColor, analyse: engineState !== 'failed' },
            }),
        }),
        h('button', { type: 'button', text: 'Новая партия', onclick: () => openSetup(true) }),
      ),
    );
  }

  function renderButtons(st: GameStatus) {
    const engineOk = engineState !== 'failed' && game.opponent === 'engine';
    const left = Math.max(0, HINTS_PER_GAME - game.hintsUsed);
    hintBtn.textContent = `Подсказка · ${left}`;
    hintBtn.disabled = !engineOk || left === 0 || hintBusy || st.over || !game.isPlayerTurn() || viewPly !== null;
    const hasOwn = game.opponent === 'human' ? game.history().length > 0 : game.history().some((m) => m.color === game.playerColor);
    undoBtn.disabled = st.over || !hasOwn;
    resignBtn.disabled = st.over || game.history().length === 0;
    newBtn.setAttribute('aria-expanded', String(setupOpen));
  }

  function renderNotice() {
    let text = '';
    if (engineState === 'loading') text = 'Движок загружается…';
    else if (engineState === 'failed')
      text = 'Движок недоступен. Можно играть вдвоём на одной доске и смотреть партии; анализ и подсказки отключены.';
    if (errorNote) text = errorNote;
    notice.textContent = text;
    notice.hidden = !text;
    notice.classList.toggle('warn', engineState === 'failed' || !!errorNote);
  }

  // ---- setup panel («Новая партия»)
  let pendingColor = settings.color;
  let pendingLevel = settings.level;
  let pendingTime: TimeId = settings.time;
  function buildSetup() {
    const colorSeg = segmented(
      'Цвет',
      [
        { value: 'w', label: 'Белые' },
        { value: 'random', label: 'Случайно' },
        { value: 'b', label: 'Чёрные' },
      ],
      pendingColor,
      (v) => (pendingColor = v as typeof pendingColor),
    );
    const lvlLabel = h('div.muted.small');
    const setLvl = (l: number) => {
      const s = levelSpec(l);
      clear(lvlLabel, h('span.lvl-bot', null, botIcon(l, 24), h('b', { text: botFor(l).name }), ` · ≈ ${s.elo} · ${s.label}`));
    };
    setLvl(pendingLevel);
    const lvlSeg = segmented(
      'Уровень',
      LEVELS.map((l) => ({ value: l.level, label: String(l.level), title: `${botFor(l.level).name} · ≈ ${l.elo}` })),
      pendingLevel,
      (v) => {
        pendingLevel = v;
        setLvl(v);
      },
    );
    const failed = engineState === 'failed';
    if (failed) lvlSeg.buttons.forEach((b) => (b.disabled = true));
    const boardSeg = segmented<BoardTheme>(
      'Доска',
      BOARD_THEMES.map((t) => ({ value: t.id, label: t.label })),
      settings.boardTheme,
      (v) => updateSettings({ boardTheme: v }),
    );
    clear(
      setupPanel,
      h('h3', { text: 'Новая партия' }),
      h('div.field', null, h('div.flabel', { text: 'Цвет' }), colorSeg.el),
      h('div.field', null, h('div.flabel', { text: failed ? 'Уровень (движок недоступен — игра вдвоём)' : 'Уровень соперника' }), lvlSeg.el, lvlLabel),
      h('div.field', null, h('div.flabel', { text: 'Контроль времени' }), timePicker(pendingTime, (v) => (pendingTime = v)).el),
      h('div.field', null, h('div.flabel', { text: 'Доска' }), boardSeg.el),
      toggle('Шкала оценки', settings.evalBar, (on) => updateSettings({ evalBar: on })),
      toggle('Оценка ходов', settings.badges, (on) => updateSettings({ badges: on })),
      h(
        'div.row',
        null,
        h('button.btn-primary', { type: 'button', text: 'Начать', onclick: () => startNew() }),
        h('button.btn-ghost', { type: 'button', text: 'Отмена', onclick: () => openSetup(false) }),
        h('button.btn-ghost', { type: 'button', text: 'Все соперники', onclick: () => go('bots') }),
      ),
    );
  }

  function openSetup(open: boolean) {
    setupOpen = open;
    if (open) {
      pendingColor = settings.color;
      pendingLevel = settings.level;
      pendingTime = settings.time;
      buildSetup();
    }
    setupPanel.hidden = !open;
    movesPanel.hidden = open;
    overPanel.hidden = open || !game.status().over;
    newBtn.setAttribute('aria-expanded', String(open));
    if (open) (setupPanel.querySelector('button[aria-pressed="true"]') as HTMLButtonElement | null)?.focus();
  }

  async function startNew(fen?: string, color?: 'w' | 'b', clock: TC | null = timeSpec(pendingTime).tc) {
    updateSettings({ color: pendingColor, level: pendingLevel, time: pendingTime });
    const c = color ?? (pendingColor === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : pendingColor);
    openSetup(false);
    nextClock = { tc: clock };
    sfx('start');
    try {
      await game.newGame({ playerColor: c, level: settings.level, fen, opponent: engineState === 'failed' ? 'human' : 'engine' });
    } catch (e) {
      errorNote = e instanceof Error ? e.message : String(e);
      renderNotice();
    }
  }

  // ---- controller events
  game.on('newgame', (e) => {
    gen++;
    badges = new Map();
    pending.clear();
    cache.clear();
    hint = null;
    viewPly = null;
    savedId = null;
    finishedSaved = game.status().over;
    errorNote = '';
    const nc = nextClock;
    nextClock = null;
    tc = nc?.tc && game.opponent === 'engine' ? nc.tc : null;
    rem.w = nc?.w ?? tc?.base ?? 0;
    rem.b = nc?.b ?? tc?.base ?? 0;
    clockSide = null;
    board.setOrientation(e.playerColor);
    evalBar.setOrientation(e.playerColor);
    evalBar.set(null);
    syncClock();
    render(false);
    persist();
    prefetchLive();
  });
  game.on('move', ({ move, by }) => {
    viewPly = null;
    hint = null;
    errorNote = '';
    const ply = game.history().length;
    if (by === 'player' && game.opponent === 'engine' && analysing()) void runBadge(ply, move);
    syncClock(move.color as 'w' | 'b');
    render(true);
    persist();
    if (by === 'engine') prefetchLive();
  });
  game.on('thinking', () => render(false));
  game.on('undo', () => {
    gen++;
    syncClock();
    const n = game.history().length;
    for (const k of [...badges.keys()]) if (k > n) badges.delete(k);
    pending.clear();
    hint = null;
    viewPly = null;
    quiet = true;
    render(false);
    quiet = false;
    persist();
    prefetchLive();
  });
  game.on('gameover', (st) => {
    syncClock();
    if (game.opponent === 'human') sfx(st.winner ? 'win' : 'draw', 150);
    else resultSound(st.winner, game.playerColor);
    // A flag decides whether this game was saved: `change` is emitted before `gameover` for moves,
    // so comparing with the previous status() missed every game that ended on the board (BUG-006).
    if (!finishedSaved) {
      finishedSaved = true;
      saveFinished(st);
    }
    hint = null;
    render(false);
  });
  game.on('error', () => {
    errorNote = 'Движок не ответил — сделан случайный ход.';
    renderNotice();
  });

  // ---- buttons
  newBtn.addEventListener('click', () => openSetup(!setupOpen));
  flipBtn.addEventListener('click', () => flip());
  undoBtn.addEventListener('click', () => game.undo());
  hintBtn.addEventListener('click', async () => {
    if (hintBusy || hint) return; // the arrow for this position is already shown: don't spend another hint
    hintBusy = true;
    render(false);
    const fen = game.fen();
    try {
      const uci = await game.hint(600);
      if (uci && fen === game.fen()) {
        hint = { from: uci.slice(0, 2), to: uci.slice(2, 4) };
        sfx('hint');
      }
    } catch (e) {
      if (!isCancelled(e)) errorNote = 'Не удалось получить подсказку.';
    } finally {
      hintBusy = false;
      persist();
      render(false);
    }
  });

  function flip() {
    board.flip();
    evalBar.setOrientation(board.getOrientation());
    renderPlayers(game.status());
  }

  moveList.onSelect = (ply) => navigate(ply);
  function navigate(ply: number) {
    const n = game.history().length;
    const p = Math.max(0, Math.min(n, ply));
    const prev = viewPly ?? n;
    viewPly = p === n ? null : p;
    quiet = true;
    render(Math.abs(prev - p) === 1);
    quiet = false;
  }

  onSettings(() => {
    render(false);
    prefetchLive();
  });

  onEngineState((s) => {
    if (s === 'failed' && game.opponent === 'engine' && !game.status().over) {
      void game.restore({ ...game.snapshot(), opponent: 'human' });
    } else {
      render(false);
      prefetchLive();
    }
  });

  // ---- startup: restore an unfinished game or start a fresh one
  const saved = readJson<Saved | null>(store, SAVE_KEY, null);
  const startFresh = () => {
    const c = settings.color === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : settings.color;
    void game.newGame({ playerColor: c, level: settings.level, opponent: engineState === 'failed' ? 'human' : 'engine' });
  };
  if (saved?.snap) {
    const sc = saved.clock;
    nextClock = sc && sc.tc && sc.tc.base > 0 ? { tc: { base: +sc.tc.base, inc: +sc.tc.inc || 0 }, w: +sc.w || 0, b: +sc.b || 0 } : null;
    const p = game.restore(saved.snap); // emits 'newgame' synchronously (resets badges)
    badges = new Map(Array.isArray(saved.badges) ? saved.badges : []);
    render(false);
    persist();
    p.catch(() => {
      store.remove(SAVE_KEY);
      startFresh();
    });
  } else startFresh();

  return {
    el,
    show(params?: NavParams) {
      visible = true;
      const req = params?.play;
      if (req) {
        pendingColor = settings.color;
        pendingLevel = req.level ?? settings.level;
        pendingTime = settings.time;
        void startNew(req.fen, req.playerColor, req.tc ?? null);
      } else {
        syncClock();
        render(false);
      }
    },
    hide() {
      syncClock(); // charge the elapsed time
      visible = false;
      syncClock(); // and stop
      persist();
    },
    onKey(e) {
      const n = game.history().length;
      const cur = viewPly ?? n;
      if (e.key === 'ArrowLeft') navigate(cur - 1);
      else if (e.key === 'ArrowRight') navigate(cur + 1);
      else if (e.key === 'Home') navigate(0);
      else if (e.key === 'End') navigate(n);
      else if (e.key === 'f' || e.key === 'F' || e.key === 'а' || e.key === 'А') flip();
      else return false;
      return true;
    },
  };
}

