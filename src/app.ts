/**
 * Shared application context: storage, history, trainer, engine, settings, navigation.
 */
import { createEngine, Engine, EngineCancelledError, type BestMoveOptions } from './core/engine.ts';
import type { MoveProvider } from './core/game.ts';
import { GameHistory } from './core/history.ts';
import { createStore, readJson, writeJson } from './core/storage.ts';
import { Trainer } from './core/trainer.ts';

export type ScreenId = 'menu' | 'bots' | 'online' | 'play' | 'review' | 'train' | 'progress' | 'fischer';
export type BoardTheme = 'malachite' | 'graphite' | 'birch';
export type ThemePref = 'auto' | 'light' | 'dark';

export interface Settings {
  color: 'w' | 'b' | 'random';
  level: number;
  evalBar: boolean;
  badges: boolean;
  boardTheme: BoardTheme;
  theme: ThemePref;
  /** time control id for bot games (TIME_CONTROLS) */
  time: TimeId;
  sound: boolean;
  /** 0..1 */
  volume: number;
  /** online: remembered name, colour and time control */
  onlineName: string;
  onlineColor: 'w' | 'b' | 'random';
  onlineTime: TimeId;
  /** round 6 «Стрим (хоррор)»: «Без мерцания» (undefined = not chosen yet: follows prefers-reduced-motion) */
  horrorCalm?: boolean;
}

export type TimeId = 'none' | '10+0' | '5+3' | '3+2';
export interface TimeControlSpec {
  id: TimeId;
  label: string;
  /** «5 мин + 3 с» for summaries */
  long: string;
  tc: { base: number; inc: number } | null;
}
export const TIME_CONTROLS: TimeControlSpec[] = [
  { id: 'none', label: 'Без часов', long: 'без часов', tc: null },
  { id: '10+0', label: '10+0', long: '10 мин', tc: { base: 600_000, inc: 0 } },
  { id: '5+3', label: '5+3', long: '5 мин + 3 с', tc: { base: 300_000, inc: 3_000 } },
  { id: '3+2', label: '3+2', long: '3 мин + 2 с', tc: { base: 180_000, inc: 2_000 } },
];
export function timeSpec(id: string | null | undefined): TimeControlSpec {
  return TIME_CONTROLS.find((t) => t.id === id) ?? TIME_CONTROLS[0];
}
/** «5+3» from a time control in ms */
export function tcLabel(tc: { base: number; inc: number } | null | undefined): string {
  if (!tc) return 'без часов';
  return `${Math.round(tc.base / 60000)}+${Math.round(tc.inc / 1000)}`;
}

const DEFAULT_SETTINGS: Settings = {
  color: 'w',
  level: 3,
  evalBar: true,
  badges: true,
  boardTheme: 'malachite',
  theme: 'auto',
  time: 'none',
  sound: true,
  volume: 0.7,
  onlineName: '',
  onlineColor: 'random',
  onlineTime: 'none',
};

export const BOARD_THEMES: { id: BoardTheme; label: string }[] = [
  { id: 'malachite', label: 'Малахит' },
  { id: 'graphite', label: 'Графит' },
  { id: 'birch', label: 'Береста' },
];

export const store = createStore();
export const history = new GameHistory(store);
export const trainer = new Trainer(store);

export const settings: Settings = { ...DEFAULT_SETTINGS, ...readJson<Partial<Settings>>(store, 'settings.v1', {}) };
// stored values are untrusted (older versions, manual edits)
if (!(typeof settings.volume === 'number' && settings.volume >= 0 && settings.volume <= 1)) settings.volume = DEFAULT_SETTINGS.volume;
settings.sound = settings.sound !== false;
settings.time = timeSpec(settings.time).id;
settings.onlineTime = timeSpec(settings.onlineTime).id;
if (typeof settings.onlineName !== 'string') settings.onlineName = '';
if (!['w', 'b', 'random'].includes(settings.onlineColor)) settings.onlineColor = 'random';
if (!(settings.level >= 1 && settings.level <= 6)) settings.level = DEFAULT_SETTINGS.level;
if (typeof settings.horrorCalm !== 'boolean') delete settings.horrorCalm;
const settingsListeners = new Set<() => void>();

export function updateSettings(patch: Partial<Settings>) {
  Object.assign(settings, patch);
  writeJson(store, 'settings.v1', settings);
  applyAppearance();
  for (const fn of settingsListeners) fn();
}
export function onSettings(fn: () => void) {
  settingsListeners.add(fn);
}

export function applyAppearance() {
  const root = document.documentElement;
  if (settings.theme === 'auto') root.removeAttribute('data-theme');
  else root.dataset.theme = settings.theme;
  root.dataset.board = settings.boardTheme;
}

export function effectiveTheme(): 'light' | 'dark' {
  if (settings.theme !== 'auto') return settings.theme;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

// ---------------------------------------------------------------- engine

export type EngineState = 'loading' | 'ready' | 'failed';

function makeEngine(): { engine: Engine; created: boolean } {
  try {
    return { engine: createEngine(), created: true };
  } catch {
    // Worker could not be created (CSP / unsupported): an engine that never answers.
    return { engine: new Engine({ post() {}, onLine() {} }), created: false };
  }
}

const made = makeEngine();
export const engine = made.engine;
export let engineState: EngineState = made.created ? 'loading' : 'failed';
const engineListeners = new Set<(s: EngineState) => void>();

export const engineReady: Promise<boolean> = made.created
  ? engine.init(20000).then(
      () => true,
      () => false,
    )
  : Promise.resolve(false);

engineReady.then((ok) => {
  engineState = ok ? 'ready' : 'failed';
  for (const fn of engineListeners) fn(engineState);
});

export function onEngineState(fn: (s: EngineState) => void) {
  engineListeners.add(fn);
}

/**
 * Move provider for the game: the engine's move, but not faster than a small
 * human-like delay (0.45–0.9 s from the request). Abort during the wait → cancelled.
 */
export const delayedEngine: MoveProvider = {
  async bestMove(fen: string, opts: BestMoveOptions = {}) {
    const t0 = performance.now();
    const minDelay = 450 + Math.random() * 450;
    if (engineState === 'failed') throw new Error('Движок недоступен');
    const uci = await engine.bestMove(fen, opts);
    const rest = minDelay - (performance.now() - t0);
    if (rest > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, rest);
        opts.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new EngineCancelledError());
        });
      });
    }
    if (opts.signal?.aborted) throw new EngineCancelledError();
    return uci;
  },
  newGame: () => (engineState === 'failed' ? Promise.resolve() : engine.newGame()),
};

// ---------------------------------------------------------------- navigation

export interface ReviewRequest {
  pgn?: string;
  fen?: string;
  gameId?: string;
  playerColor?: 'w' | 'b';
  /** analyse immediately */
  analyse?: boolean;
}
export interface PlayRequest {
  /** start position (default: the initial one) */
  fen?: string;
  playerColor: 'w' | 'b';
  /** bot level 1..6 (default settings.level) */
  level?: number;
  /** time control for a bot game (default: none) */
  tc?: { base: number; inc: number } | null;
}
export interface OnlineRequest {
  /** rejoin a saved game by code */
  resume?: string;
  /** preselect a lobby mode card («Вдвоём против Фишера» / «Стрим (хоррор)» / «Вдвоём за одним устройством») */
  mode?: 'duel' | 'fischer' | 'stream' | 'local';
  /** one-device boss preselected */
  boss?: 'fischer' | 'stream';
  /** a short notice on top of the lobby («Аня вышла из эфира») */
  note?: string;
}
/** «Вдвоём против Фишера» (screens/fischer.ts) */
export interface FischerRequest {
  /** an online coop game created / joined in the lobby */
  online?: import('./core/coop.ts').CoopGame;
  /** both players just met: play the intro cutscene (the engine holder already holds the boss) */
  intro?: { game: number; host: string; guest: string; teamColor: 'w' | 'b' };
  /** a new game on one device */
  local?: { color: 'w' | 'b' | 'random'; names: [string, string]; mode?: import('./core/coop.ts').CoopMode };
  /** rejoin a saved online coop game by code */
  resume?: string;
  /** continue the saved one-device game */
  localResume?: boolean;
}

export type NavParams = { play?: PlayRequest; review?: ReviewRequest; online?: OnlineRequest; fischer?: FischerRequest };
let navigator_: (id: ScreenId, params?: NavParams) => void = () => {};
export function setNavigator(fn: typeof navigator_) {
  navigator_ = fn;
}
export function go(id: ScreenId, params?: NavParams) {
  navigator_(id, params);
}

/** Settings dialog opener (set by main.ts). */
let settingsOpener: () => void = () => {};
export function setSettingsOpener(fn: () => void) {
  settingsOpener = fn;
}
export function openSettings() {
  settingsOpener();
}

// ---------------------------------------------------------------- screens

export interface Screen {
  el: HTMLElement;
  show(params?: NavParams): void;
  hide?(): void;
  /** return true when the key was handled */
  onKey?(e: KeyboardEvent): boolean;
}
