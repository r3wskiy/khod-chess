/** «Игра по сети» — lobby (create / join by code), waiting state, online game view. */
import { Chess } from 'chess.js';
import { engineState, go, history, settings, store, tcLabel, timeSpec, updateSettings, type NavParams, type Screen } from '../app.ts';
import { castlingRookSquare, kingSquare } from '../board.ts';
import { REASON_LABELS } from '../core/game.ts';
import { pgnTagValue } from '../core/notation.ts';
import { isCoopCode } from '../core/online.ts';
import { savedCoopGames, type CoopGame, type CoopMode, type CoopState } from '../core/coop.ts';
import { STREAM_TEXT } from '../../design/streamer.ts';
import { streamFace } from '../ui/stream.ts';
import { newCoopGame, setCoopEnv } from './fischer.ts';
import { portrait } from '../ui/fischer.ts';
import {
  normalizeCode,
  OnlineGame,
  ONLINE_UNAVAILABLE,
  type Color,
  type OnlineState,
  type RoomTransport,
  type TimeControl,
} from '../core/online.ts';
import { onlineTransport, ONLINE_UNSUPPORTED_BROWSER, standaloneTransport } from '../core/transport.ts';
import { STANDALONE } from '../target.ts';
import { BroadcastRoomTransport } from '../core/room-broadcast.ts';
import { FakeRoomHub } from '../core/room-fake.ts';
import { createMemoryStore, createStore, readJson, writeJson, type KeyValueStore } from '../core/storage.ts';
import { resultSound, sfx, wireBoardSounds } from '../sound.ts';
import { boardColumn } from '../ui/boardview.ts';
import { clear, confirmButton, copyText, h, icon, plural } from '../ui/dom.ts';
import { MoveList } from '../ui/movelist.ts';
import { avatar, ClockView, colorPicker, pageHead, timePicker } from '../ui/widgets.ts';

/** P2P: signalling + WebRTC set-up take longer than the platform room */
type LobbyMode = 'duel' | 'fischer' | 'stream' | 'local';
const NOT_FOUND_MS = STANDALONE ? 15000 : 6000;
/** P2P on a very slow network: while the signalling server has not said «no such host», keep waiting up to this */
const SLOW_JOIN_MAX_MS = 60000;
const SLOW_JOIN_RECHECK_MS = 5000;
/** a transport error message in Russian (P2P) is shown as is */
const russian = (e: unknown) => (e instanceof Error && /[а-яё]/i.test(e.message) ? e.message : null);
const HISTORY_KEY = 'online.saved.v1';

const colorWord = (c: Color, form: 'nom' | 'ins' = 'nom') =>
  form === 'ins' ? (c === 'w' ? 'белыми' : 'чёрными') : c === 'w' ? 'белые' : 'чёрные';

function fmtAway(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** PGN of a finished/unfinished online game (names from the room, cleaned by the core). */
function onlinePgn(st: OnlineState): string {
  const c = new Chess();
  for (const u of st.moves) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  const d = new Date();
  c.setHeader('Event', 'Партия по сети');
  c.setHeader('Site', 'Ход');
  c.setHeader('Date', `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`);
  c.setHeader('Round', String(st.game + 1));
  // names come from other players: escape `"` and `\` (BUG-019)
  c.setHeader('White', pgnTagValue(st.white || 'Белые'));
  c.setHeader('Black', pgnTagValue(st.black || 'Чёрные'));
  c.setHeader('Result', st.result?.result ?? '*');
  if (st.result) c.setHeader('Termination', REASON_LABELS[st.result.reason]);
  return c.pgn();
}

interface ViewOptions {
  /** the room transport; null = online play unavailable */
  transport: () => Promise<RoomTransport | null>;
  store: KeyValueStore;
  /** write finished games to GameHistory */
  saveHistory: boolean;
  /** demo: label above the view, preset name */
  label?: string;
  presetName?: string;
  /** demo: called with the code after creating a game */
  onCreated?: (code: string) => void;
}

/** One player's online UI: lobby → waiting → game. Two of them side by side make the dev demo. */
class OnlineView {
  readonly el: HTMLElement;
  g: OnlineGame | null = null;
  st: OnlineState | null = null;
  private opts: ViewOptions;
  private transport: RoomTransport | null = null;
  private mode: 'loading' | 'unavailable' | 'lobby' | 'game' = 'loading';
  private unsub: (() => void)[] = [];
  private viewPly: number | null = null;
  private quiet = false;
  private clockTimer = 0;
  private awaySince: number | null = null;
  private joinTimer = 0;
  private toGameTimer = 0;
  private lobbySig = '';
  private posKey = '';
  private infoSig = '';
  private leaveBtn = confirmButton('Выйти из партии', 'Точно выйти?', 'btn-ghost on-leave', () => this.leaveGame());
  private interactive = false;
  private noteTimer = 0;
  private transientNote = '';
  /** a newer tab of this player took the seat */
  private superseded = false;
  private rematchDismissed = -1;
  private savedIds = new Map<string, string>();
  /** «Проверить соединение» panels (standalone build, lazily loaded) */
  private diagLobby: HTMLElement | null = null;
  private diagGame: HTMLElement | null = null;

  // lobby DOM
  private lobby = h('div.on-lobby');
  private nameIn = h('input.on-name', { type: 'text', maxlength: '24', autocomplete: 'nickname', placeholder: 'Как вас зовут', 'aria-label': 'Ваше имя' });
  private createPanel = h('section.panel.on-create');
  private joinPanel = h('section.panel.on-join');
  private codeIn = h('input.on-codein', {
    type: 'text',
    maxlength: '6',
    autocomplete: 'off',
    autocapitalize: 'characters',
    spellcheck: 'false',
    placeholder: '······',
    'aria-label': 'Код партии',
  });
  private joinBtn = h('button.btn-primary.btn-big', { type: 'button', text: 'Войти', disabled: true });
  private joinErr = h('p.on-err', { role: 'alert' });
  private joinStatus = h('div.on-status', { hidden: true });
  private pendingColor: Color | 'random' = settings.onlineColor;
  private pendingTime = settings.onlineTime;
  // «Вдвоём против Фишера» (round 5): mode cards, coop create / join, one-device setup
  lobbyMode: LobbyMode = 'duel';
  /** one device: the boss (Fischer / the streamer) */
  localBoss: CoopMode = 'fischer';
  private modeEls: Record<LobbyMode, HTMLButtonElement> | null = null;
  private lobbyNote = h('div.on-banners.st-lobbynote');
  private modesEl: HTMLElement | null = null;
  coop: CoopGame | null = null;
  private coopSt: CoopState | null = null;
  private coopUnsub: (() => void)[] = [];
  private coopColor: Color | 'random' = 'random';
  private coopTimer = 0;
  private localColor: Color | 'random' = 'random';
  private localNames: [HTMLInputElement, HTMLInputElement] = [
    h('input.fi-n1', { type: 'text', maxlength: '24', placeholder: 'Игрок 1', 'aria-label': 'Имя первого игрока', autocomplete: 'off' }),
    h('input.fi-n2', { type: 'text', maxlength: '24', placeholder: 'Игрок 2', 'aria-label': 'Имя второго игрока', autocomplete: 'off' }),
  ];
  private localPanel = h('section.panel.on-create.fi-local');
  private localInfo = h('section.panel.fi-local-info');
  private resumeRow = h('div.panel.fi-resume', { hidden: true });

  // game DOM
  private gameEl: HTMLElement;
  private col = boardColumn(
    {
      movesFrom: (sq) => {
        const g = this.g;
        if (!g || this.viewPly !== null || !g.isMyTurn()) return [];
        return g.legalMoves(sq).map((m) => ({ to: m.to, capture: !!m.captured, promotion: !!m.promotion, alias: castlingRookSquare(m) }));
      },
      onMove: (from, to, promotion) => {
        const san = this.g?.move({ from, to, promotion });
        if (!san) this.renderGame();
      },
    },
    false,
  );
  private moveList = new MoveList('Ходов пока нет.');
  private banners = h('div.on-banners');
  private oppCard = h('div.panel.on-pl.on-opp');
  private meCard = h('div.panel.on-pl.on-me');
  private clocks = { opp: new ClockView(), me: new ClockView(), oppS: new ClockView(), meS: new ClockView() };
  private actions = h('div.row.on-actions');
  private info = h('div.on-info');
  private drawBtn = h('button', { type: 'button', text: 'Предложить ничью' });
  private resignBtn = confirmButton('Сдаться', 'Точно сдаться?', 'btn-ghost btn-danger', () => this.g?.resign());

  constructor(opts: ViewOptions) {
    this.opts = opts;
    this.nameIn.value = opts.presetName ?? settings.onlineName;
    this.nameIn.addEventListener('change', () => {
      if (!opts.presetName) updateSettings({ onlineName: this.nameIn.value.trim().slice(0, 24) });
    });
    this.codeIn.addEventListener('input', () => {
      const clean = this.codeIn.value.replace(/[^0-9a-z]/gi, '').slice(0, 6);
      if (clean !== this.codeIn.value) this.codeIn.value = clean;
      this.joinBtn.disabled = !normalizeCode(clean);
      this.joinErr.textContent = '';
    });
    this.codeIn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !this.joinBtn.disabled) {
        e.preventDefault();
        void this.join(this.codeIn.value);
      }
    });
    this.joinBtn.addEventListener('click', () => void this.join(this.codeIn.value));
    this.drawBtn.addEventListener('click', () => this.g?.offerDraw());
    this.moveList.onSelect = (ply) => this.navigate(ply);
    wireBoardSounds(this.col.board, () => this.quiet);

    const side = h('aside.side.on-side', null, this.oppCard, this.banners, h('div.panel.moves-panel', null, this.moveList.el), this.meCard, this.actions, this.info);
    this.gameEl = h('div.app.on-game', { hidden: true }, this.col.el, side);
    this.el = h('div.on-view', null, opts.label ? h('div.on-demo-label', { text: opts.label }) : null, this.lobby, this.gameEl);
    this.renderLobby();
    if (__KHOD_STANDALONE__ && !opts.label) {
      void import('../ui/netdiag.ts').then(({ NetDiag }) => {
        this.diagLobby = new NetDiag(standaloneTransport).el;
        this.diagGame = new NetDiag(standaloneTransport).el;
        side.append(this.diagGame);
        if (this.lobby.contains(this.createPanel)) this.lobby.append(this.diagLobby);
      });
    }
  }

  // ------------------------------------------------------------ lifecycle

  async init() {
    if (this.mode !== 'loading' && this.mode !== 'unavailable') return;
    this.mode = 'loading';
    this.renderLobby();
    this.transport = await this.opts.transport();
    this.mode = this.transport ? (this.g ? 'game' : 'lobby') : 'unavailable';
    this.renderLobby();
  }

  private name(): string {
    const n = this.nameIn.value.trim().slice(0, 24);
    if (!this.opts.presetName && n !== settings.onlineName) updateSettings({ onlineName: n });
    return n || 'Игрок';
  }

  private attach(g: OnlineGame) {
    this.detach();
    this.g = g;
    this.viewPly = null;
    this.awaySince = null;
    this.rematchDismissed = -1;
    this.superseded = false;
    this.posKey = this.infoSig = this.lobbySig = '';
    this.unsub = [
      g.on('change', (st) => {
        this.st = st;
        if (st.status === 'opponent-away') this.awaySince ??= Date.now();
        else this.awaySince = null;
        if (this.mode === 'game') this.renderGame();
        else {
          // heartbeats emit 'change' often: rebuild the lobby only when something visible changed
          const sig = [st.role, st.code, st.opponentPresent, st.opponentName, st.myColor, !!st.clock, st.issue].join('|');
          if (sig !== this.lobbySig) {
            this.lobbySig = sig;
            this.renderLobby();
            this.renderJoinIssue();
          }
        }
        this.maybeEnterGame();
      }),
      g.on('opponentJoined', () => {
        sfx('opponentJoined');
        if (this.mode !== 'game') this.scheduleEnter();
      }),
      g.on('newGame', (e) => {
        this.viewPly = null;
        if (e.game > 0) sfx('start');
      }),
      g.on('gameover', (r) => {
        resultSound(r.winner, this.st?.role === 'spectator' ? null : (g.myColor() ?? null));
        this.saveToHistory();
      }),
      g.on('resultChanged', () => this.updateHistory()),
      g.on('superseded', () => {
        this.superseded = true;
        if (this.mode === 'game') this.renderGame();
      }),
      g.on('drawDeclined', () => this.note('Соперник отклонил ничью')),
      g.on('role', (role) => {
        if (role === 'spectator') this.enterGame();
      }),
    ];
    this.st = g.getState();
    clearInterval(this.clockTimer);
    this.clockTimer = window.setInterval(() => this.tick(), 100);
  }

  private detach() {
    for (const u of this.unsub) u();
    this.unsub = [];
    clearInterval(this.clockTimer);
    clearTimeout(this.joinTimer);
    clearTimeout(this.toGameTimer);
    this.toGameTimer = 0;
  }

  async create() {
    if (!this.transport) return;
    const tc = timeSpec(this.pendingTime).tc as TimeControl | null;
    if (!this.opts.presetName) updateSettings({ onlineColor: this.pendingColor, onlineTime: this.pendingTime });
    this.g?.leave();
    const g = new OnlineGame(this.transport, { store: this.opts.store });
    this.attach(g);
    try {
      const code = await g.create({ name: this.name(), color: this.pendingColor, timeControl: tc });
      this.st = g.getState();
      this.renderLobby();
      this.opts.onCreated?.(code);
    } catch (e) {
      this.detach();
      this.g = null;
      this.st = null;
      this.renderLobby();
      this.createPanel.append(h('p.on-err', { text: russian(e) ?? 'Не удалось создать партию. Проверьте связь и попробуйте ещё раз' }));
    }
  }

  async join(input: string, kind?: 'game') {
    const code = normalizeCode(input);
    if (!this.transport || !code) return;
    // the code tells the mode (a «Вдвоём против Фишера» code), unless it is our own saved ordinary game
    const savedNormal = (readJson<{ games?: { code?: string }[] } | null>(this.opts.store, 'online.v1', null)?.games ?? []).some((x) => x?.code === code);
    if (!kind && !savedNormal && isCoopCode(code)) return this.joinCoop(code);
    if (this.g && this.st?.code === code && this.st.status !== 'left') {
      this.maybeEnterGame(true);
      return;
    }
    this.g?.leave();
    const g = new OnlineGame(this.transport, { store: this.opts.store });
    this.attach(g);
    this.joinErr.textContent = '';
    this.joinStatus.hidden = false;
    clear(this.joinStatus, h('span.on-dot.waiting'), h('div', null, h('b', { text: 'Подключение…' }), h('span', { text: `Код ${code.toUpperCase()}` })));
    try {
      await g.join(code, this.name());
    } catch (e) {
      this.detach();
      this.g = null;
      this.joinStatus.hidden = true;
      this.joinErr.textContent = russian(e) ?? 'Не удалось подключиться. Проверьте связь и попробуйте ещё раз';
      return;
    }
    this.st = g.getState();
    this.maybeEnterGame();
    // no host after a while → wrong code. The P2P transport can tell «the host is not registered» (a definite
    // answer from the signalling server) from «no answer yet» (very slow network): keep waiting in the latter case.
    const started = Date.now();
    const check = () => {
      if (this.g !== g || this.mode === 'game') return;
      const st = g.getState();
      if (!(st.role === 'guest' && !st.myColor && st.moves.length === 0)) return;
      if (st.hostMissing === false && !st.issue && Date.now() - started < SLOW_JOIN_MAX_MS) {
        clear(
          this.joinStatus,
          h('span.on-dot.waiting'),
          h('div', null, h('b', { text: 'Подключение…' }), h('span', { text: `Код ${code.toUpperCase()} · медленная сеть, ждём ответа` })),
        );
        this.joinTimer = window.setTimeout(check, SLOW_JOIN_RECHECK_MS);
        return;
      }
      g.leave();
      g.forget(code);
      this.detach();
      this.g = null;
      this.st = null;
      this.joinStatus.hidden = true;
      // a blocked network looks like «no host» — say what really happened
      this.joinErr.textContent =
        st.issue ??
        (st.hostMissing === false
          ? 'Не удалось подключиться к партии: связь слишком медленная или нестабильная. Попробуйте ещё раз'
          : 'Партия с таким кодом не найдена. Проверьте код или попросите новый');
    };
    this.joinTimer = window.setTimeout(check, NOT_FOUND_MS);
  }

  /** leave the room and go back to the lobby (the game stays saved for rejoining by code) */
  leaveGame(forget = false) {
    const code = this.st?.code;
    this.g?.leave();
    if (forget && code) this.g?.forget(code);
    this.detach();
    this.g = null;
    this.st = null;
    this.mode = this.transport ? 'lobby' : 'unavailable';
    this.gameEl.hidden = true;
    this.lobby.hidden = false;
    this.joinStatus.hidden = true;
    this.renderLobby();
  }

  private maybeEnterGame(force = false) {
    const st = this.st;
    if (!st || this.mode === 'game') return;
    // straight into the board when rejoining a game in progress or watching
    if (force || st.role === 'spectator' || (st.myColor && (st.moves.length > 0 || st.result)) || (st.role === 'guest' && st.myColor && st.opponentPresent)) {
      clearTimeout(this.joinTimer);
      if (st.role === 'guest' && st.moves.length === 0 && !force) this.scheduleEnter();
      else this.enterGame();
    }
  }

  /** «Соперник подключился» → the board 600 ms later (once; change events must not postpone it) */
  private scheduleEnter() {
    if (this.toGameTimer) return;
    this.toGameTimer = window.setTimeout(() => {
      this.toGameTimer = 0;
      this.enterGame();
    }, 600);
  }

  private enterGame() {
    if (!this.g) return;
    clearTimeout(this.joinTimer);
    this.mode = 'game';
    this.lobby.hidden = true;
    this.gameEl.hidden = false;
    this.st = this.g.getState();
    this.renderGame(false);
  }

  private note(text: string) {
    this.transientNote = text;
    clearTimeout(this.noteTimer);
    this.noteTimer = window.setTimeout(() => {
      this.transientNote = '';
      if (this.mode === 'game') this.renderGame();
    }, 4000);
    if (this.mode === 'game') this.renderGame();
  }

  /** the result of an already saved game was revised (rare race) — keep the history record in step */
  private updateHistory() {
    const st = this.g?.getState();
    if (!st || !st.result) return;
    const id = this.savedIds.get(`${st.code}:${st.game}`);
    if (!id) return;
    history.update(id, { pgn: onlinePgn(st), result: st.result.result, reason: st.result.reason, plies: st.moves.length });
  }

  private saveToHistory() {
    const st = this.g?.getState();
    if (!st || !st.result || st.role === 'spectator' || !st.myColor || !this.opts.saveHistory) return;
    const key = `${st.code}:${st.game}`;
    const done = readJson<string[]>(store, HISTORY_KEY, []);
    const list = Array.isArray(done) ? done : [];
    if (list.includes(key) || this.savedIds.has(key)) return;
    if (st.moves.length === 0) return;
    const rec = history.add({
      pgn: onlinePgn(st),
      result: st.result.result,
      reason: st.result.reason,
      playerColor: st.myColor,
      plies: st.moves.length,
    });
    this.savedIds.set(key, rec.id);
    writeJson(store, HISTORY_KEY, [...list, key].slice(-100));
  }

  // ------------------------------------------------------------ lobby

  private renderLobby() {
    this.lobby.hidden = this.mode === 'game';
    const modes = this.modeCards();
    // one device needs no network: available while connecting and without online play
    if (this.lobbyMode === 'local') {
      this.renderLocal();
      if (!this.lobby.contains(this.localPanel)) clear(this.lobby, modes, this.lobbyNote, h('div.on-panels', null, this.localPanel, this.localInfo));
      return;
    }
    if (this.mode === 'loading') {
      clear(this.lobby, modes, h('section.panel.on-unavail', null, h('p.muted', { text: 'Подключение…' })));
      return;
    }
    if (this.mode === 'unavailable') {
      const dev = location.hash === '#dev-online';
      clear(
        this.lobby,
        modes,
        h(
          'section.panel.on-unavail',
          null,
          h('span.on-unavail-ic', null, icon('net')),
          h('p', { text: STANDALONE ? ONLINE_UNSUPPORTED_BROWSER : ONLINE_UNAVAILABLE }),
          this.lobbyMode === 'stream' || this.lobbyMode === 'fischer'
            ? h('button.btn-ghost', {
                type: 'button',
                'data-act': this.lobbyMode === 'stream' ? 'stream-local' : 'fischer-local',
                text: this.lobbyMode === 'stream' ? 'Играть со стримером за одним устройством' : 'Играть против Фишера за одним устройством',
                onclick: () => {
                  this.localBoss = this.lobbyMode === 'stream' ? 'stream' : 'fischer';
                  this.setLobbyMode('local');
                },
              })
            : null,
          dev ? h('div.on-dev', null, h('a', { href: '#dev-online', 'data-dev': 'demo', text: 'Демо: два игрока на одной странице' }), h('a', { href: '#dev-online', 'data-dev': 'tabs', text: 'Демо: две вкладки этого браузера' })) : null,
        ),
      );
      return;
    }
    this.renderCreate();
    this.renderJoin();
    this.renderResume();
    if (!this.lobby.firstChild || !this.lobby.contains(this.createPanel)) {
      clear(
        this.lobby,
        modes,
        this.lobbyNote,
        this.resumeRow,
        h('label.on-namerow', null, h('span', { text: 'Ваше имя' }), this.nameIn),
        h('div.on-panels', null, this.createPanel, this.joinPanel),
        this.diagLobby,
      );
    }
  }

  // ------------------------------------------------------------ round 5: modes, coop, one device

  /** «Один на один · Вдвоём против Фишера · Вдвоём за одним устройством» (not in the dev demo views). */
  private modeCards(): HTMLElement | null {
    if (this.opts.label) return null;
    if (!this.modeEls) {
      const pick = (m: LobbyMode) => () => this.setLobbyMode(m);
      const duel = h(
        'button.fi-mode',
        { type: 'button', role: 'radio', 'data-mode': 'duel', onclick: pick('duel') },
        h('span.mi', null, h('span.pair', null, avatar('А'), avatar('', { me: true }))),
        h('b', { text: 'Один на один' }),
        h('span.s', { text: 'С другом по коду из 6 знаков' }),
      );
      const boss = h(
        'button.fi-mode.boss',
        { type: 'button', role: 'radio', 'data-mode': 'fischer', onclick: pick('fischer') },
        h('span.fi-new', { text: '2 на 1' }),
        portrait('smug'),
        h('b', { text: 'Вдвоём против Фишера' }),
        h('span.s', { text: 'По очереди против чемпиона мира' }),
      );
      const stream = h(
        'button.fi-mode.stream',
        { type: 'button', role: 'radio', 'data-mode': 'stream', onclick: pick('stream') },
        h('span.fi-new', { text: STREAM_TEXT.mode.pill }),
        streamFace('live', 'hype', { small: true }),
        h('b', { text: STREAM_TEXT.mode.title }),
        h('span.s', { text: STREAM_TEXT.mode.sub }),
      );
      const phoneIc = h('span.mi', {
        html: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="3.5" width="14" height="17" rx="2.5"/><path d="M10 17.5h4"/><circle cx="9.5" cy="9" r="1.6"/><circle cx="14.5" cy="9" r="1.6"/></svg>',
      });
      const local = h(
        'button.fi-mode',
        { type: 'button', role: 'radio', 'data-mode': 'local', onclick: pick('local') },
        phoneIc,
        h('b', { text: 'За одним устройством' }),
        h('span.s', { text: 'Без сети, против босса' }),
      );
      this.modeEls = { duel, fischer: boss, stream, local };
      this.modesEl = h('div.fi-modes.m4', { role: 'radiogroup', 'aria-label': 'Режим' }, duel, boss, stream, local);
    }
    for (const [k, el] of Object.entries(this.modeEls)) el.setAttribute('aria-checked', String(k === this.lobbyMode));
    return this.modesEl;
  }

  setLobbyMode(m: LobbyMode, note?: string) {
    if (note) this.showNote(note);
    if (m === this.lobbyMode) return;
    // leaving a coop lobby that is still waiting: cancel it
    if (this.coop) this.cancelCoop();
    this.lobbyMode = m;
    this.lobbySig = '';
    clear(this.lobby);
    this.renderLobby();
  }

  /** «Аня вышла из эфира» etc. — shown on top of the lobby for 6 s. */
  showNote(text: string) {
    clear(this.lobbyNote, h('div.on-banner.neutral', { role: 'status', 'data-banner': 'lobby-note' }, h('p', null, h('span.on-dot.waiting'), h('span.on-bt', { text: text }))));
    window.setTimeout(() => clear(this.lobbyNote), 6000);
  }

  private renderResume() {
    const saved = this.lobbyMode !== 'local' && !this.opts.label ? savedCoopGames(this.opts.store).filter((g) => !g.over && g.plies > 0) : [];
    const g = saved[0];
    this.resumeRow.hidden = !g || !!this.coop;
    if (!g) return;
    clear(
      this.resumeRow,
      g.mode === 'stream' ? streamFace('live', 'hype', { small: true }) : portrait('neutral', true),
      h('div', null, h('b', { text: g.mode === 'stream' ? 'Незаконченная партия против стримера' : 'Незаконченная партия против Фишера' }), h('span', { text: `${g.partnerName ? `С ${g.partnerName} · ` : ''}код ${g.code.toUpperCase()} · ${g.plies} ${plural(g.plies, 'полуход', 'полухода', 'полуходов')}` })),
      h('button.btn-primary', { type: 'button', 'data-act': 'coop-resume', text: 'Продолжить', onclick: () => go('fischer', { fischer: { resume: g.code } }) }),
    );
  }

  private renderCoopCreate() {
    const stream = this.lobbyMode === 'stream';
    const st = this.coopSt;
    if (this.coop && st && st.role === 'host') {
      const code = st.code.toUpperCase();
      const copyBtn = h('button.btn-primary.btn-big', { type: 'button' }, icon('copy'), 'Скопировать код');
      let t = 0;
      copyBtn.addEventListener('click', async () => {
        const ok = await copyText(code);
        clear(copyBtn, icon(ok ? 'check' : 'copy'), ok ? 'Скопировано' : 'Не удалось скопировать');
        clearTimeout(t);
        t = window.setTimeout(() => clear(copyBtn, icon('copy'), 'Скопировать код'), 1500);
      });
      const joined = st.partnerPresent;
      clear(
        this.createPanel,
        h('div.on-ptop', null, h('span.eyebrow', { text: stream ? 'Ваш эфир · 2 на 1' : 'Ваша партия · 2 на 1' }), h('span.muted.small', { text: `Команда: ${st.teamColor === 'w' ? 'белые' : 'чёрные'}` })),
        h('h2', { text: 'Код для напарника' }),
        h('div.on-code', { 'aria-label': `Код ${code.split('').join(' ')}`, 'data-code': st.code, 'data-coop': '1' }, ...code.split('').map((ch) => h('span', { text: ch }))),
        h('div.on-code-row', null, copyBtn, h('button.btn-ghost', { type: 'button', text: 'Отменить', onclick: () => this.cancelCoop(true) })),
        h(
          'div.on-status',
          null,
          h('span', { class: `on-dot ${joined ? 'online' : 'waiting'}` }),
          h(
            'div',
            null,
            h('b', { text: joined ? `Напарник подключился: ${st.partnerName}` : 'Ожидание напарника…' }),
            h('span', { text: joined ? 'Начинаем партию' : 'Партия начнётся, как только он введёт код' }),
            st.issue && !joined ? h('span.on-issue', { role: 'alert', text: st.issue }) : null,
          ),
        ),
      );
      return;
    }
    const colorSeg = colorPicker(this.coopColor, (v) => (this.coopColor = v));
    if (stream) {
      const warnIc = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4 21 19H3z"/><path d="M12 10v4M12 16.6v.2"/></svg>';
      clear(
        this.createPanel,
        h('span.eyebrow', { text: 'Новый эфир · 2 на 1' }),
        h('h2', { text: 'Создать партию против стримера' }),
        h('div.field', null, h('div.flabel', { text: 'Цвет команды' }), colorSeg.el),
        h(
          'div.fi-rule.st',
          null,
          streamFace('live', 'smug', { small: true }),
          h('div', null, h('b', { text: 'Ходите строго по очереди.' }), ' Пока вы не зеваете — стример шутит и жертвует фигуры (сила ~2000). ', h('b', { text: 'Первый зевок команды' }), ' — и эфир станет другим.'),
        ),
        h('p.st-warnnote', { html: warnIc }, 'Пугающие образы и мерцание. Перед стартом можно включить «Без мерцания».'),
        h(
          'div.row',
          null,
          h('button.btn-big.st-btn', { type: 'button', 'data-act': 'coop-create', text: 'Создать эфир', onclick: () => void this.createCoop() }),
          h('button.btn-ghost', {
            type: 'button',
            'data-act': 'stream-local',
            text: 'За одним устройством',
            onclick: () => {
              this.localBoss = 'stream';
              this.setLobbyMode('local');
            },
          }),
        ),
      );
      return;
    }
    clear(
      this.createPanel,
      h('span.eyebrow', { text: 'Новая партия · 2 на 1' }),
      h('h2', { text: 'Создать партию против Фишера' }),
      h('div.field', null, h('div.flabel', { text: 'Цвет команды' }), colorSeg.el),
      h(
        'div.fi-rule',
        null,
        portrait('neutral', true),
        h('div', null, h('b', { text: 'Ходите строго по очереди.' }), ' Первый ход команды — ваш, второй — друга, и так далее. Подсказок, отмены и шкалы оценки нет. Фишер играет на полной силе.'),
      ),
      h('button.btn-primary.btn-big', { type: 'button', 'data-act': 'coop-create', text: 'Создать партию', onclick: () => void this.createCoop() }),
    );
  }

  private renderLocal() {
    if (!this.localNames[0].value && settings.onlineName && !this.localNames[0].dataset.touched) this.localNames[0].value = settings.onlineName;
    for (const i of this.localNames) i.oninput = () => (i.dataset.touched = '1');
    const colorSeg = colorPicker(this.localColor, (v) => (this.localColor = v));
    const stream = this.localBoss === 'stream';
    const err = engineState === 'failed' ? h('p.on-err', { text: `Движок недоступен — ${stream ? 'стример' : 'Фишер'} не может играть` }) : null;
    const start = h(`button.btn-big.${stream ? 'st-btn' : 'btn-primary'}`, { type: 'button', 'data-act': 'local-start', text: stream ? 'Начать эфир' : 'Начать партию' });
    start.disabled = engineState === 'failed';
    start.addEventListener('click', () => {
      const names: [string, string] = [this.localNames[0].value.trim().slice(0, 24), this.localNames[1].value.trim().slice(0, 24)];
      go('fischer', { fischer: { local: { color: this.localColor, names, mode: this.localBoss } } });
    });
    const bossSeg = h('div.seg', { role: 'radiogroup', 'aria-label': 'Против кого' });
    for (const [m, label] of [['fischer', 'Фишер'], ['stream', 'Стример (хоррор)']] as const) {
      const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(this.localBoss === m), 'aria-pressed': String(this.localBoss === m), 'data-boss': m, text: label });
      b.addEventListener('click', () => {
        this.localBoss = m;
        this.renderLocal();
      });
      bossSeg.append(b);
    }
    clear(
      this.localPanel,
      h('span.eyebrow', { text: 'Без сети · 2 на 1' }),
      h('h2', { text: 'Вдвоём за одним устройством' }),
      h('div.field', null, h('div.flabel', { text: 'Против кого' }), bossSeg),
      h('div.field', null, h('div.flabel', { text: 'Цвет команды' }), colorSeg.el),
      h('div.field', null, h('div.flabel', { text: 'Имена (необязательно)' }), h('div.fi-names', null, ...this.localNames)),
      h(
        `div.fi-rule${stream ? '.st' : ''}`,
        null,
        stream ? streamFace('live', 'smug', { small: true }) : portrait('neutral', true),
        h('div', null, h('b', { text: 'Передавайте мышь.' }), ' Первый ход команды делает первый игрок, второй — второй, и так далее. Подсказок, отмены и шкалы оценки нет.'),
      ),
      stream ? h('p.st-warnnote', { text: '⚠ Пугающие образы и мерцание. Перед стартом можно включить «Без мерцания».' }) : null,
      err,
      start,
    );
    if (!this.localInfo.childElementCount)
      clear(
        this.localInfo,
        h('span.eyebrow', { text: 'Как играть' }),
        h('h2', { text: 'Двое против чемпиона' }),
        h(
          'ol.on-howto',
          null,
          h('li', { text: 'Садитесь вдвоём у одного экрана — интернет не нужен.' }),
          h('li', { text: 'Над доской написано, чей ход: Фишер не ждёт, пока вы договоритесь.' }),
          h('li', { text: 'После каждого вашего хода он что-нибудь скажет. Не принимайте близко к сердцу.' }),
        ),
      );
  }

  private attachCoop(g: CoopGame) {
    this.detachCoop();
    this.coop = g;
    this.coopSt = g.getState();
    this.coopUnsub = [
      g.on('change', (st) => {
        this.coopSt = st;
        if (st.role === 'spectator') return this.handoff();
        const sig = ['c', st.role, st.code, st.partnerPresent, st.partnerName, st.teamColor, st.issue].join('|');
        if (sig !== this.lobbySig && this.mode !== 'game') {
          this.lobbySig = sig;
          this.renderLobby();
          this.renderJoinIssue();
        }
      }),
      g.on('bothConnected', (e) => {
        const st = g.getState();
        // the engine holder holds Fischer until the intro is over (the game screen releases it)
        if (st.engineHolder === st.role) g.holdBoss(true);
        sfx('opponentJoined');
        this.handoff(e);
      }),
    ];
  }

  private detachCoop() {
    for (const u of this.coopUnsub) u();
    this.coopUnsub = [];
    clearTimeout(this.coopTimer);
  }

  /** The coop game moves to the «Фишер» screen (with the intro when both just met). */
  private handoff(intro?: { game: number; host: string; guest: string; teamColor: Color }) {
    const g = this.coop;
    if (!g) return;
    this.detachCoop();
    this.coop = null;
    this.coopSt = null;
    this.joinStatus.hidden = true;
    this.lobbySig = '';
    if (this.mode !== 'game') this.renderLobby();
    go('fischer', { fischer: { online: g, intro } });
  }

  private cancelCoop(forget = false) {
    const g = this.coop;
    if (!g) return;
    const code = this.coopSt?.code;
    this.detachCoop();
    g.leave();
    if (forget && code) g.forget(code);
    this.coop = null;
    this.coopSt = null;
    this.lobbySig = '';
    this.renderLobby();
  }

  async createCoop() {
    if (!this.transport) return;
    this.cancelCoop();
    const g = newCoopGame(this.transport, this.opts.store);
    this.attachCoop(g);
    try {
      const code = await g.create({ name: this.name(), color: this.coopColor, mode: this.lobbyMode === 'stream' ? 'stream' : 'fischer' });
      this.coopSt = g.getState();
      this.lobbySig = '';
      this.renderLobby();
      this.opts.onCreated?.(code);
    } catch (e) {
      this.detachCoop();
      this.coop = null;
      this.coopSt = null;
      this.renderLobby();
      this.createPanel.append(h('p.on-err', { text: russian(e) ?? 'Не удалось создать партию. Проверьте связь и попробуйте ещё раз' }));
    }
  }

  async joinCoop(code: string) {
    if (!this.transport) return;
    this.cancelCoop();
    const had = savedCoopGames(this.opts.store).some((s) => s.code === code);
    const g = newCoopGame(this.transport, this.opts.store);
    this.attachCoop(g);
    this.joinErr.textContent = '';
    this.joinStatus.hidden = false;
    clear(this.joinStatus, h('span.on-dot.waiting'), h('div', null, h('b', { text: 'Подключение…' }), h('span', { text: `Партия 2 на 1 · код ${code.toUpperCase()}` })));
    try {
      await g.join(code, this.name());
    } catch (e) {
      this.detachCoop();
      this.coop = null;
      this.joinStatus.hidden = true;
      this.joinErr.textContent = russian(e) ?? 'Не удалось подключиться. Проверьте связь и попробуйте ещё раз';
      return;
    }
    if (this.coop !== g) return;
    // a game we already played in: straight to the board (no intro again)
    if (had) return this.handoff();
    const started = Date.now();
    const check = () => {
      if (this.coop !== g) return;
      const st = g.getState();
      if (st.partnerPresent || st.moves.length > 0 || st.teamColor) return;
      if (st.hostMissing === false && !st.issue && Date.now() - started < SLOW_JOIN_MAX_MS) {
        this.coopTimer = window.setTimeout(check, SLOW_JOIN_RECHECK_MS);
        return;
      }
      this.detachCoop();
      g.leave();
      g.forget(code);
      this.coop = null;
      this.coopSt = null;
      this.joinStatus.hidden = true;
      this.joinErr.textContent =
        st.issue ??
        (st.hostMissing === false
          ? 'Не удалось подключиться к партии: связь слишком медленная или нестабильная. Попробуйте ещё раз'
          : 'Партия с таким кодом не найдена. Проверьте код или попросите новый');
    };
    this.coopTimer = window.setTimeout(check, NOT_FOUND_MS);
  }

  private renderCreate() {
    if (this.lobbyMode === 'fischer' || this.lobbyMode === 'stream') return this.renderCoopCreate();
    const st = this.st;
    const g = this.g;
    if (g && st && st.role === 'host' && this.mode !== 'game') {
      const code = st.code.toUpperCase();
      const copyBtn = h('button.btn-primary.btn-big', { type: 'button' }, icon('copy'), 'Скопировать код');
      let t = 0;
      copyBtn.addEventListener('click', async () => {
        const ok = await copyText(code);
        clear(copyBtn, icon(ok ? 'check' : 'copy'), ok ? 'Скопировано' : 'Не удалось скопировать');
        clearTimeout(t);
        t = window.setTimeout(() => clear(copyBtn, icon('copy'), 'Скопировать код'), 1500);
      });
      const joined = st.opponentPresent;
      const tcText = st.clock ? tcLabel(st.clock.tc) : 'без часов';
      clear(
        this.createPanel,
        h('div.on-ptop', null, h('span.eyebrow', { text: 'Ваша партия' }), h('span.muted.small', { text: `${st.myColor ? (st.myColor === 'w' ? 'Белыми' : 'Чёрными') : ''} · ${tcText}` })),
        h('h2', { text: 'Код для соперника' }),
        h('div.on-code', { 'aria-label': `Код ${code.split('').join(' ')}`, 'data-code': st.code }, ...code.split('').map((ch) => h('span', { text: ch }))),
        h('div.on-code-row', null, copyBtn, h('button.btn-ghost', { type: 'button', text: 'Отменить', onclick: () => this.leaveGame(true) })),
        h(
          'div.on-status',
          null,
          h('span', { class: `on-dot ${joined ? 'online' : 'waiting'}` }),
          h(
            'div',
            null,
            h('b', { text: joined ? `Соперник подключился: ${st.opponentName}` : 'Ожидание соперника…' }),
            h('span', { text: joined ? 'Начинаем партию' : 'Партия начнётся, как только он введёт код' }),
            st.issue && !joined ? h('span.on-issue', { role: 'alert', text: st.issue }) : null,
          ),
        ),
      );
      return;
    }
    const colorSeg = colorPicker(this.pendingColor, (v) => (this.pendingColor = v));
    const timeSeg = timePicker(this.pendingTime, (v) => (this.pendingTime = v));
    clear(
      this.createPanel,
      h('span.eyebrow', { text: 'Новая партия' }),
      h('h2', { text: 'Создать партию' }),
      h('div.field', null, h('div.flabel', { text: 'Ваш цвет' }), colorSeg.el),
      h('div.field', null, h('div.flabel', { text: 'Контроль времени' }), timeSeg.el),
      h('button.btn-primary.btn-big', { type: 'button', text: 'Создать партию', onclick: () => void this.create() }),
    );
  }

  private renderJoin() {
    if (this.joinPanel.childElementCount) return; // static
    clear(
      this.joinPanel,
      h('span.eyebrow', { text: 'Есть код?' }),
      h('h2', { text: 'Войти в партию' }),
      this.codeIn,
      this.joinBtn,
      this.joinErr,
      this.joinStatus,
      h('p.on-hint', { text: '6 букв и цифр, регистр не важен. Режим партии задаёт тот, кто её создал. Предупреждение о пугающих образах увидят оба.' }),
      h(
        'ol.on-howto',
        null,
        h('li', { text: 'Создайте партию и отправьте код другу в любом мессенджере.' }),
        h('li', { text: STANDALONE ? 'Друг открывает «Ход» (сайт или приложение) и вводит код здесь.' : 'Друг открывает «Ход» в Claude и вводит код здесь.' }),
        h('li', { text: 'Если связь прервётся, войдите с тем же кодом — партия продолжится.' }),
      ),
    );
  }

  /** P2P problems while «Подключение…» is shown in the join panel */
  private renderJoinIssue() {
    const st = this.st;
    if (this.joinStatus.hidden || !st || st.role === 'host') return;
    const old = this.joinStatus.querySelector('.on-issue');
    if (old) old.remove();
    if (st.issue) this.joinStatus.querySelector('div')?.append(h('span.on-issue', { role: 'alert', text: st.issue }));
  }

  /** dev two-tab mode: tabs share localStorage, so each needs its own client id (per-tab store) */
  useStore(s: KeyValueStore) {
    this.opts.store = s;
  }

  /** transport + store for the «Фишер» screen (resume by code) */
  async env(): Promise<{ transport: RoomTransport | null; store: KeyValueStore }> {
    await this.init();
    return { transport: this.transport, store: this.opts.store };
  }

  setCode(code: string) {
    this.codeIn.value = code.toUpperCase();
    this.codeIn.dispatchEvent(new Event('input'));
  }

  // ------------------------------------------------------------ game

  private navigate(ply: number) {
    const st = this.st;
    if (!st) return;
    const n = st.moves.length;
    const p = Math.max(0, Math.min(n, ply));
    const prev = this.viewPly ?? n;
    this.viewPly = p === n ? null : p;
    this.quiet = true;
    this.renderGame(Math.abs(prev - p) === 1);
    this.quiet = false;
  }

  onKey(e: KeyboardEvent): boolean {
    if (this.mode !== 'game' || !this.st) return false;
    const n = this.st.moves.length;
    const cur = this.viewPly ?? n;
    if (e.key === 'ArrowLeft') this.navigate(cur - 1);
    else if (e.key === 'ArrowRight') this.navigate(cur + 1);
    else if (e.key === 'Home') this.navigate(0);
    else if (e.key === 'End') this.navigate(n);
    else if (e.key === 'f' || e.key === 'F' || e.key === 'а' || e.key === 'А') this.flip();
    else return false;
    return true;
  }

  private tick() {
    const g = this.g;
    const st = this.st;
    if (!g || !st || this.mode !== 'game') return;
    this.updateClocks();
    if (this.awaySince !== null) {
      const sub = this.oppCard.querySelector('.on-sub');
      if (sub) sub.textContent = this.oppSubText(st);
    }
  }

  private updateClocks() {
    const g = this.g;
    const st = this.st;
    if (!g || !st) return;
    const c = g.clocks();
    if (!c) return;
    const me: Color = st.myColor ?? 'w';
    const opp: Color = me === 'w' ? 'b' : 'w';
    this.clocks.me.set(c[me], c.running === me);
    this.clocks.meS.set(c[me], c.running === me);
    this.clocks.opp.set(c[opp], c.running === opp);
    this.clocks.oppS.set(c[opp], c.running === opp);
  }

  private oppSubText(st: OnlineState): string {
    const me: Color = st.myColor ?? 'w';
    const opp: Color = me === 'w' ? 'b' : 'w';
    if (st.role === 'spectator') return colorWord(opp);
    const away = this.awaySince !== null ? `не в сети ${fmtAway(Date.now() - this.awaySince)}` : st.opponentPresent ? 'в сети' : 'не в сети';
    return `${away} · ${colorWord(opp)}`;
  }

  renderGame(animate = true) {
    const g = this.g;
    const st = this.st;
    if (!g || !st) return;
    const board = this.col.board;
    const spectator = st.role === 'spectator';
    const me: Color = st.myColor ?? 'w';
    const opp: Color = me === 'w' ? 'b' : 'w';
    const want: Color = this.flippedByUser ? opp : me;
    if (board.getOrientation() !== want) board.setOrientation(want);

    // position
    const c = new Chess();
    const sans: { san: string; color: Color; moveNumber: number }[] = [];
    let last: { from: string; to: string } | null = null;
    const n = st.moves.length;
    // the list can shrink (moves after the end ply are void, BUG-012)
    if (this.viewPly !== null && this.viewPly >= n) this.viewPly = null;
    const upto = this.viewPly ?? n;
    let fen = c.fen();
    for (let i = 0; i < n; i++) {
      const u = st.moves[i];
      const mv = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      sans.push({ san: mv.san, color: mv.color, moveNumber: Math.floor(i / 2) + 1 });
      if (i + 1 === upto) {
        fen = c.fen();
        last = { from: mv.from, to: mv.to };
      }
    }
    if (upto === 0) fen = new Chess().fen();
    const turn = fen.split(' ')[1] as Color;
    const inCheck = upto > 0 && /[+#]$/.test(sans[upto - 1].san);
    // change events are frequent (heartbeats, clocks): touch the board only when the position changed,
    // otherwise a drag in progress would be interrupted
    const posKey = `${fen}|${last?.from}${last?.to}|${board.getOrientation()}`;
    if (posKey !== this.posKey) {
      this.posKey = posKey;
      board.setPosition(fen, { lastMove: last, check: inCheck ? kingSquare(fen, turn) : null, animate });
    }
    const interactive = this.viewPly === null && g.isMyTurn();
    if (interactive !== this.interactive) {
      this.interactive = interactive;
      board.setInteractive(interactive);
    }
    this.moveList.set(sans, upto);

    // player cards
    const oppName = spectator ? (opp === 'w' ? st.white : st.black) : st.opponentName || 'Соперник';
    const meName = spectator ? (me === 'w' ? st.white : st.black) : 'Вы';
    const dot = spectator ? null : this.awaySince !== null ? 'waiting' : st.opponentPresent ? 'online' : 'offline';
    const timed = !!st.clock;
    const myTurn = !st.result && st.turn === me;
    const meSub = spectator ? colorWord(me) : `${colorWord(me)}${myTurn ? ' · ваш ход' : ''}`;
    clear(
      this.oppCard,
      avatar(oppName || '?', { dot }),
      h('div.on-nm', null, h('b', { text: oppName || '—' }), h('span.on-sub', { text: this.oppSubText(st) })),
      timed ? this.clocks.opp.el : null,
    );
    clear(
      this.meCard,
      spectator ? avatar(meName || '?') : avatar('', { me: true, dot: st.connected ? 'online' : 'offline' }),
      h('div.on-nm', null, h('b', { text: meName || '—' }), h('span.on-sub', { text: meSub })),
      timed ? this.clocks.me.el : null,
    );
    // phone strips (opponent above the board, me below)
    const strip = (av: HTMLElement, name: string, sub: string, clock: ClockView) =>
      h('div.pline.on-strip', null, av, h('div.on-nm', null, h('b', { text: name }), h('span.on-sub', { text: sub })), timed ? clock.el : null);
    const flipped = board.getOrientation() !== me;
    const top = strip(avatar(oppName || '?', { dot }), oppName || '—', this.oppSubText(st), this.clocks.oppS);
    const bottom = strip(spectator ? avatar(meName || '?') : avatar('', { me: true }), meName || '—', meSub, this.clocks.meS);
    clear(this.col.top, flipped ? bottom : top);
    clear(this.col.bottom, flipped ? top : bottom);
    this.updateClocks();

    this.renderBanners(st, oppName);

    // actions
    const playing = !spectator && !st.result && !!st.myColor;
    clear(this.actions);
    if (playing) {
      this.drawBtn.disabled = st.drawOffer === 'me' || !st.opponentPresent || st.moves.length < 2;
      this.resignBtn.disabled = st.moves.length < 1;
      this.actions.append(this.drawBtn, this.resignBtn);
    }
    const infoSig = `${st.code}|${st.spectators}|${st.path}`;
    if (infoSig === this.infoSig) return;
    this.infoSig = infoSig;
    const chip = h('button.on-chip', { type: 'button', title: 'Скопировать код', text: st.code.toUpperCase() });
    chip.addEventListener('click', async () => {
      const ok = await copyText(st.code.toUpperCase());
      chip.textContent = ok ? 'Скопировано' : st.code.toUpperCase();
      setTimeout(() => (chip.textContent = st.code.toUpperCase()), 1500);
    });
    clear(
      this.info,
      h('span.on-codeinfo', null, 'Код партии ', chip),
      st.spectators > 0 ? h('span.on-spect', { text: `${st.spectators} ${plural(st.spectators, 'зритель', 'зрителя', 'зрителей')}` }) : null,
      st.path
        ? h('span', {
            class: `on-path ${st.path}`,
            'data-path': st.path,
            title: st.path === 'direct' ? 'Прямое соединение (WebRTC)' : 'Прямое соединение не установилось: ходы идут через ретранслятор в зашифрованном виде',
            text: st.path === 'direct' ? 'Связь: напрямую' : 'Связь: через ретранслятор',
          })
        : null,
      h('span.sp'),
      this.leaveBtn,
    );
  }

  private flippedByUser = false;

  private banner(text: string, sub: string | null, buttons: HTMLElement[], neutral = false, dot?: string): HTMLElement {
    return h(
      'div',
      { class: `on-banner${neutral ? ' neutral' : ''}`, role: 'status' },
      h('p', null, dot ? h('span', { class: `on-dot ${dot}` }) : null, h('span.on-bt', null, text, sub ? h('span', { text: sub }) : null)),
      buttons.length ? h('div.on-bbtns', null, ...buttons) : null,
    );
  }

  private renderBanners(st: OnlineState, oppName: string) {
    const g = this.g!;
    const list: HTMLElement[] = [];
    const btn = (text: string, onclick: () => void, primary = false) => h('button', { type: 'button', class: primary ? 'btn-primary' : null, text, onclick });
    const me = st.myColor;
    if (st.role === 'spectator') list.push(this.banner('Вы смотрите партию', `${st.white || 'Белые'} — ${st.black || 'Чёрные'}`, [], true));
    if (st.status === 'offline') list.push(this.banner('Нет связи', st.issue ?? 'Переподключение…', [], true, 'waiting'));
    else if (st.issue) list.push(this.banner(st.issue, null, [], true, 'waiting'));
    if (st.result) {
      const r = st.result;
      const reason = REASON_LABELS[r.reason].toLowerCase();
      let title: string;
      if (!r.winner) title = `Ничья — ${reason}`;
      else if (st.role === 'spectator' || !me) title = `${r.winner === 'w' ? 'Победа белых' : 'Победа чёрных'} — ${reason}`;
      else title = `${r.winner === me ? 'Победа' : 'Поражение'} — ${reason}`;
      const buttons: HTMLElement[] = [];
      if (st.role !== 'spectator') {
        const rem = btn(st.rematch.me ? 'Ждём соперника…' : 'Реванш', () => g.requestRematch(), true);
        rem.disabled = st.rematch.me || !st.opponentPresent;
        buttons.push(rem);
      }
      buttons.push(btn('Разбор', () => this.review()), btn('В меню', () => go('menu')));
      list.push(this.banner(title, st.rematch.me ? 'Реванш предложен, цвета поменяются' : null, buttons));
      if (st.rematch.opponent && !st.rematch.me && this.rematchDismissed !== st.game)
        list.push(this.banner(`${oppName} предлагает реванш`, 'Цвета поменяются', [btn('Играть', () => g.requestRematch(), true), btn('Нет', () => {
          this.rematchDismissed = st.game;
          this.renderGame();
        })]));
    } else if (st.role !== 'spectator') {
      if (st.drawOffer === 'opponent')
        list.push(this.banner(`${oppName} предлагает ничью`, 'Ответьте до своего хода', [btn('Принять', () => g.acceptDraw(), true), btn('Отклонить', () => g.declineDraw())]));
      else if (st.drawOffer === 'me') list.push(this.banner('Вы предложили ничью', 'Ждём ответа соперника', [], true));
      if (st.status === 'opponent-away') list.push(this.banner(`Соперник отключился`, 'Ждём переподключения…', [], true, 'waiting'));
      else if (st.status === 'waiting' && st.moves.length === 0) list.push(this.banner('Ожидание соперника…', `Код партии ${st.code.toUpperCase()}`, [], true, 'waiting'));
    }
    if (this.superseded) list.push(this.banner('Партия открыта в другой вкладке', 'Здесь она больше не обновляется', [], true));
    if (this.transientNote) list.push(this.banner(this.transientNote, null, [], true));
    // keep existing banners (no re-animation) when nothing changed
    const sig = list.map((b) => b.textContent + '|' + [...b.querySelectorAll('button')].map((x) => (x as HTMLButtonElement).disabled).join()).join('#');
    if (sig === this.banners.dataset.sig) return;
    this.banners.dataset.sig = sig;
    clear(this.banners, ...list);
  }

  review() {
    const st = this.g?.getState();
    if (!st) return;
    const id = this.savedIds.get(`${st.code}:${st.game}`);
    go('review', { review: { pgn: onlinePgn(st), gameId: id, playerColor: st.myColor ?? 'w', analyse: engineState !== 'failed' } });
  }

  flip() {
    this.flippedByUser = !this.flippedByUser;
    this.renderGame(false);
  }

  /** summary for the menu's «Продолжить» card */
  summary() {
    const st = this.g ? this.g.getState() : null;
    if (!st || st.role === 'spectator' || st.result || st.status === 'left' || st.moves.length === 0 || !st.myColor) return null;
    const c = new Chess();
    let last: { from: string; to: string } | null = null;
    for (const u of st.moves) {
      const mv = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      last = { from: mv.from, to: mv.to };
    }
    const clk = this.g!.clocks();
    return {
      fen: c.fen(),
      lastMove: last,
      myColor: st.myColor,
      myTurn: st.turn === st.myColor,
      plies: st.moves.length,
      opponentName: st.opponentName,
      tc: clk?.tc ?? null,
      clockMs: clk ? clk[st.myColor] : null,
    };
  }

  isGame() {
    return this.mode === 'game';
  }
}

// ---------------------------------------------------------------- screen

let mainView: OnlineView | null = null;

export function activeOnlineSummary() {
  return mainView?.summary() ?? null;
}

export function createOnlineScreen(): Screen {
  let tabsMode = false;
  const main = new OnlineView({
    transport: async () => {
      const room = await onlineTransport();
      if (room) return room;
      if (tabsMode) return new BroadcastRoomTransport();
      return null;
    },
    store,
    saveHistory: true,
  });
  mainView = main;
  setCoopEnv(() => main.env());

  let demo: { el: HTMLElement; a: OnlineView; b: OnlineView } | null = null;
  const body = h('div.on-body', null, main.el);
  const el = h('main.mn-page.screen-online', null, pageHead('Игра по сети', () => go('menu'), STANDALONE ? 'Партия по коду с другим человеком через интернет' : 'Партия по коду с другим человеком в приложении Claude'), body);

  function startDemo() {
    const hub = new FakeRoomHub({ latency: () => 40 + Math.random() * 60 });
    let b: OnlineView;
    const a = new OnlineView({
      transport: async () => hub.client('a'),
      store: createMemoryStore(),
      saveHistory: false,
      label: 'Игрок 1',
      presetName: 'Аня',
      onCreated: (code) => b.setCode(code),
    });
    b = new OnlineView({ transport: async () => hub.client('b'), store: createMemoryStore(), saveHistory: false, label: 'Игрок 2', presetName: 'Борис' });
    demo = { el: h('div.on-demo', null, a.el, b.el), a, b };
    el.classList.add('on-demo-mode');
    clear(body, demo.el);
    void a.init();
    void b.init();
  }

  el.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[data-dev]');
    if (!a) return;
    e.preventDefault();
    if (a.dataset.dev === 'demo') startDemo();
    else {
      tabsMode = true;
      // per-tab storage: each tab is its own player, and a reload keeps its seat
      main.useStore(createStore('khod-tab:', 'session'));
      void main.init();
    }
  });

  return {
    el,
    show(params?: NavParams) {
      if (params?.online?.boss) main.localBoss = params.online.boss;
      if (params?.online?.mode) main.setLobbyMode(params.online.mode, params.online.note);
      else if (params?.online?.note) main.showNote(params.online.note);
      void main.init().then(() => {
        const code = params?.online?.resume;
        if (code) void main.join(code, 'game');
      });
    },
    onKey(e) {
      const views = demo ? [demo.a, demo.b] : [main];
      for (const v of views) if (v.onKey(e)) return true;
      if (e.key === 'Escape') {
        go('menu');
        return true;
      }
      return false;
    },
  };
}
