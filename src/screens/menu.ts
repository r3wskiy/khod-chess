/** «Меню» — the start screen: continue card, six tiles, install button. */
import { Chess } from 'chess.js';
import { BOTS } from '../../design/bots.ts';
import { go, history, openSettings, store, tcLabel, trainer, type Screen } from '../app.ts';
import { getDesktop, installState, type DesktopCapability } from '../core/platform.ts';
import { canInstall, isInstalledWindow, onInstallChange, promptInstall } from '../pwa.ts';
import { desktopShell, STANDALONE } from '../target.ts';
import { readJson } from '../core/storage.ts';
import { isSavedOver } from '../core/online.ts';
import { activeOnlineSummary } from './online.ts';
import { readSavedBotGame } from './play.ts';
import { coopContinue } from './fischer.ts';
import { portrait } from '../ui/fischer.ts';
import { streamFace } from '../ui/stream.ts';
import { STREAM_TEXT } from '../../design/streamer.ts';
import { clear, h, icon, plural } from '../ui/dom.ts';
import { avatar, botFor, botIcon, fmtClock, miniBoard } from '../ui/widgets.ts';

interface ContinueInfo {
  fen: string;
  lastMove: { from: string; to: string } | null;
  orientation: 'w' | 'b';
  title: string;
  iconEl: HTMLElement;
  meta: (Node | string)[];
  savedAt: number;
  go: () => void;
}

function greeting(d = new Date()): string {
  const hr = d.getHours();
  if (hr >= 5 && hr < 12) return 'Доброе утро';
  if (hr >= 12 && hr < 18) return 'Добрый день';
  return 'Добрый вечер';
}

/** «8-й ход» */
const moveNo = (plies: number) => `${Math.floor(plies / 2) + 1}-й ход`;

function botContinue(): ContinueInfo | null {
  const g = readSavedBotGame();
  if (!g) return null;
  const human = g.opponent === 'human';
  const meta: (Node | string)[] = [];
  if (human) meta.push(h('b', { text: g.turn === 'w' ? 'Ход белых' : 'Ход чёрных' }));
  else meta.push(h('b', { text: g.turn === g.playerColor ? 'Ваш ход' : 'Ход соперника' }), ` · ${g.playerColor === 'w' ? 'белыми' : 'чёрными'}`);
  meta.push(` · ${moveNo(g.plies)}`);
  if (g.clock && !human) meta.push(` · ${tcLabel(g.clock.tc)}, у вас ${fmtClock(g.clock[g.playerColor])}`);
  const bot = botFor(g.level);
  return {
    fen: g.fen,
    lastMove: g.lastMove,
    orientation: g.playerColor,
    title: human ? 'Партия на одной доске' : `Против ${genitive(bot.name)}`,
    iconEl: human ? avatar('2') : botIcon(g.level),
    meta,
    savedAt: g.savedAt,
    go: () => go('play'),
  };
}

/** Bot names in the genitive («Против Сыча»). */
function genitive(name: string): string {
  const map: Record<string, string> = { Кнопка: 'Кнопки', Рыжик: 'Рыжика', Сыч: 'Сыча', Гранит: 'Гранита', Гадюка: 'Гадюки', Кощей: 'Кощея' };
  return map[name] ?? name;
}

interface RawOnline {
  code?: string;
  role?: string;
  moves?: string[];
  oppName?: string;
  c0?: 'w' | 'b' | null;
  game?: number;
  savedAt?: number;
  resign?: number | null;
  flag?: number | null;
  /** persisted result of a finished game (core online.ts) */
  result?: unknown;
}

function onlineContinue(): ContinueInfo | null {
  const live = activeOnlineSummary();
  if (live) {
    const meta: (Node | string)[] = [h('b', { text: live.myTurn ? 'Ваш ход' : 'Ход соперника' })];
    if (live.myColor) meta.push(` · ${live.myColor === 'w' ? 'белыми' : 'чёрными'}`);
    meta.push(` · ${moveNo(live.plies)}`);
    if (live.clockMs != null && live.tc) meta.push(` · ${tcLabel(live.tc)}, у вас ${fmtClock(live.clockMs)}`);
    return {
      fen: live.fen,
      lastMove: live.lastMove,
      orientation: live.myColor ?? 'w',
      title: live.opponentName ? `Против: ${live.opponentName}` : 'Партия по сети',
      iconEl: avatar(live.opponentName || '?'),
      meta,
      savedAt: Date.now(),
      go: () => go('online'),
    };
  }
  // a saved game we can rejoin by code
  const all = readJson<{ games?: RawOnline[] } | null>(store, 'online.v1', null);
  const games = Array.isArray(all?.games) ? all!.games! : [];
  const cand = games
    .filter((g) => g && typeof g.code === 'string' && g.role !== 'spectator' && Array.isArray(g.moves) && g.moves.length > 0 && !isSavedOver(g))
    .sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0));
  for (const g of cand) {
    try {
      const c = new Chess();
      for (const u of g.moves!) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      if (c.isGameOver()) continue;
      const last = c.history({ verbose: true }).at(-1);
      const hostC = g.c0 ? ((g.game ?? 0) % 2 === 0 ? g.c0 : g.c0 === 'w' ? 'b' : 'w') : null;
      const myColor = hostC ? (g.role === 'host' ? hostC : hostC === 'w' ? 'b' : 'w') : null;
      const name = typeof g.oppName === 'string' ? g.oppName.slice(0, 24) : '';
      const meta: (Node | string)[] = [h('b', { text: myColor && c.turn() === myColor ? 'Ваш ход' : 'Ход соперника' })];
      if (myColor) meta.push(` · ${myColor === 'w' ? 'белыми' : 'чёрными'}`);
      meta.push(` · ${moveNo(g.moves!.length)} · код ${g.code!.toUpperCase()}`);
      return {
        fen: c.fen(),
        lastMove: last ? { from: last.from, to: last.to } : null,
        orientation: myColor ?? 'w',
        title: name ? `Против: ${name}` : 'Партия по сети',
        iconEl: avatar(name || '?'),
        meta,
        savedAt: g.savedAt ?? 0,
        go: () => go('online', { online: { resume: g.code! } }),
      };
    } catch {
      /* corrupt record — skip */
    }
  }
  return null;
}

function fischerContinue(): ContinueInfo | null {
  const c = coopContinue();
  if (!c) return null;
  return {
    fen: c.fen,
    lastMove: c.lastMove,
    orientation: c.orientation,
    title: c.title,
    iconEl: c.title.includes('стример') ? streamFace('live', 'hype', { small: true }) : portrait('neutral', true),
    meta: [c.meta],
    savedAt: c.savedAt,
    go: c.go,
  };
}

export function createMenuScreen(): Screen {
  const hello = h('h1');
  const cont = h('div.panel.mn-continue', { hidden: true });
  const trainCount = h('span.mn-count', { hidden: true });
  const progSub = h('span.mn-sub');

  const tile = (id: string, ic: string, title: string, sub: string | HTMLElement, onclick: () => void, extra?: Node | null, primary = false) =>
    h(
      'button',
      { type: 'button', class: `mn-tile${primary ? ' primary' : ''}`, 'data-tile': id, onclick },
      h('span.mn-ti', null, icon(ic)),
      h('b', { text: title }),
      typeof sub === 'string' ? h('span.mn-sub', { text: sub }) : sub,
      extra ?? null,
    );
  // round 5: the prominent «Вдвоём против Фишера» card
  const bossCard = h(
    'section.mn-boss',
    { 'data-tile': 'fischer', 'aria-label': 'Вдвоём против Фишера' },
    portrait('smug'),
    h('div', null, h('h2', null, 'Вдвоём против Фишера', h('span.fi-new', { text: '2 на 1' })), h('p', { text: 'Вы и друг ходите по очереди против чемпиона мира. По коду через интернет или за одним устройством.' })),
    h(
      'div.mn-boss-acts',
      null,
      h('button.fi-gold', { type: 'button', 'data-act': 'fischer-online', text: 'Играть по сети', onclick: () => go('online', { online: { mode: 'fischer' } }) }),
      h('button', { type: 'button', 'data-act': 'fischer-local', text: 'За одним устройством', onclick: () => go('online', { online: { mode: 'local', boss: 'fischer' } }) }),
    ),
  );
  // round 6: «Стрим (хоррор)»
  const streamCard = h(
    'section.mn-boss.stream',
    { 'data-tile': 'stream', 'aria-label': STREAM_TEXT.mode.title },
    streamFace('live', 'hype', { small: true }),
    h('div', null, h('h2', null, STREAM_TEXT.mode.title, h('span.fi-new', { text: STREAM_TEXT.mode.pill })), h('p', { text: `${STREAM_TEXT.mode.sub} Пугающие образы и мерцание — перед стартом можно включить «Без мерцания».` })),
    h(
      'div.mn-boss-acts',
      null,
      h('button.st-btn', { type: 'button', 'data-act': 'stream-online', text: 'Играть по сети', onclick: () => go('online', { online: { mode: 'stream' } }) }),
      h('button', { type: 'button', 'data-act': 'stream-local', text: 'За одним устройством', onclick: () => go('online', { online: { mode: 'local', boss: 'stream' } }) }),
    ),
  );
  const stack = h('span.mn-stack', { 'aria-hidden': 'true' }, ...BOTS.map((b) => botIcon(b.level)));
  const tiles = h(
    'div.mn-tiles',
    null,
    tile('bots', 'bot', 'Играть с ботом', '6 соперников, от 800 до 2400', () => go('bots'), stack, true),
    tile('online', 'net', 'Игра по сети', 'С другом по коду из 6 знаков', () => go('online')),
    tile('review', 'review', 'Разбор партии', 'Ошибки, лучшие ходы, точность', () => go('review')),
    tile('train', 'train', 'Тренировка', 'Позиции из ваших партий', () => go('train'), trainCount),
    tile('progress', 'progress', 'Прогресс', progSub, () => go('progress')),
    tile('settings', 'gear', 'Настройки', 'Звук, тема, доска', () => openSettings()),
  );

  // ---- install as an app (desktop capability)
  const installBtn = h('button.btn.mn-install', { type: 'button', hidden: true });
  const installNote = h('span.mn-install-note', { text: 'Своё окно и значок в доке', hidden: true });
  const installErr = h('span.mn-err', { hidden: true });
  let desktop: DesktopCapability | null = null;
  let installMode: 'install' | 'open' | null = null;
  function setInstall(mode: 'install' | 'open' | null) {
    installMode = mode;
    installBtn.hidden = installNote.hidden = !mode;
    if (!mode) return;
    clear(installBtn, icon(mode === 'install' ? 'download' : 'open'), mode === 'install' ? 'Установить приложение' : 'Открыть приложение');
    installBtn.disabled = false;
  }
  async function refreshInstall() {
    if (STANDALONE) {
      // the browser's own install flow (PWA); nothing in the desktop app or an installed window
      installNote.textContent = 'Своё окно, работает без интернета';
      return setInstall(!desktopShell() && !isInstalledWindow() && canInstall() ? 'install' : null);
    }
    desktop = await getDesktop();
    if (!desktop || desktop.app) return setInstall(null); // plain browser / already inside the app window
    const st = await installState(desktop);
    setInstall(st === 'available' ? 'install' : st === 'installed' ? 'open' : null);
  }
  installBtn.addEventListener('click', async () => {
    if (STANDALONE) {
      installBtn.disabled = true;
      await promptInstall().catch(() => false);
      return void refreshInstall();
    }
    const inst = desktop?.install as (DesktopCapability['install'] & { request?: () => unknown }) | undefined;
    if (!inst || !installMode) return;
    installErr.hidden = true;
    const mode = installMode;
    installBtn.disabled = true;
    if (mode === 'install') clear(installBtn, icon('download'), 'Устанавливаем…');
    try {
      if (mode === 'install') await (inst.request ?? inst.install)?.call(inst);
      else await inst.open?.call(inst);
    } catch (e) {
      installErr.textContent = mode === 'install' ? 'Не удалось установить приложение' : 'Не удалось открыть приложение';
      installErr.hidden = false;
      console.info('desktop install', e);
    }
    await refreshInstall();
  });

  const foot = h(
    'div.mn-foot',
    null,
    installBtn,
    installNote,
    installErr,
    h('span.sp'),
    h(
      'span.mn-links',
      null,
      h('a', { href: 'https://github.com/official-stockfish/Stockfish', target: '_blank', rel: 'noopener noreferrer', text: 'Stockfish 18' }),
      ' · ',
      h('a', { href: 'https://github.com/nmrugg/stockfish.js', target: '_blank', rel: 'noopener noreferrer', text: 'исходники' }),
    ),
  );

  const el = h(
    'main.mn-page.screen-menu',
    null,
    h('div.mn-hello', null, hello, h('p', { text: 'Шахматы, которые учат на ваших ошибках' })),
    cont,
    bossCard,
    streamCard,
    tiles,
    foot,
  );

  let current: ContinueInfo | null = null;
  function renderContinue() {
    const cands = [botContinue(), onlineContinue(), fischerContinue()].filter((x): x is ContinueInfo => !!x);
    current = cands.sort((x, y) => y.savedAt - x.savedAt)[0] ?? null;
    cont.hidden = !current;
    if (!current) return;
    const c = current;
    const title = h('h2', null, c.iconEl, h('span', { text: c.title }));
    c.iconEl.classList.add('mn-cic');
    clear(
      cont,
      miniBoard(c.fen, { lastMove: c.lastMove, orientation: c.orientation }),
      h('div.mn-ctext', null, h('div.eyebrow', { text: 'Незаконченная партия' }), title, h('div.mn-meta', null, ...c.meta)),
      h('div.mn-acts', null, h('button.btn-primary.btn-big', { type: 'button', text: 'Продолжить партию', onclick: () => c.go() })),
    );
  }

  function render() {
    hello.textContent = greeting();
    renderContinue();
    const due = trainer.stats().due;
    trainCount.textContent = String(due);
    trainCount.hidden = due === 0;
    trainCount.setAttribute('aria-label', `${due} ${plural(due, 'задача', 'задачи', 'задач')} на сегодня`);
    const st = history.stats();
    progSub.textContent =
      st.games === 0
        ? 'Сыграйте первую партию'
        : `${st.avgAccuracy != null ? `Точность ${Math.round(st.avgAccuracy)} · ` : ''}${st.games} ${plural(st.games, 'партия', 'партии', 'партий')}`;
  }

  let installChecked = false;
  return {
    el,
    show() {
      render();
      if (!installChecked) {
        installChecked = true;
        void refreshInstall();
        if (STANDALONE) onInstallChange(() => void refreshInstall());
      }
    },
    onKey(e) {
      if (e.key === 'Enter' && current && !(e.target instanceof HTMLButtonElement)) {
        current.go();
        return true;
      }
      return false;
    },
  };
}
