import { splashReady, splashSafety } from '../design/splash.ts';
import '../design/tokens.css';
import './styles.css';
import '../design/social.css';
import './social.css';
import {
  applyAppearance,
  BOARD_THEMES,
  effectiveTheme,
  onSettings,
  setNavigator,
  setSettingsOpener,
  settings,
  store,
  updateSettings,
  type NavParams,
  type Screen,
  type ScreenId,
} from './app.ts';
import appIconSvg from '../design/appicon.svg?raw';
import { getDesktop } from './core/platform.ts';
import { initPwa } from './pwa.ts';
import { STANDALONE } from './target.ts';
import { createBotsScreen } from './screens/bots.ts';
import { createFischerScreen } from './screens/fischer.ts';
import { createFriendsScreen } from './screens/friends.ts';
import { desktopBridge, initSocial, social, socialActivityChanged } from './social.ts';
import { safeDecode, socialIcon } from '../design/social.ts';
import { createMenuScreen } from './screens/menu.ts';
import { createOnlineScreen } from './screens/online.ts';
import { createPlayScreen } from './screens/play.ts';
import { initSound, sfx, unlockAudio } from './sound.ts';
import { createProgressScreen } from './screens/progress.ts';
import { createReviewScreen } from './screens/review.ts';
import { createTrainScreen } from './screens/train.ts';
import { segmented, toggle } from './ui/boardview.ts';
import { clear, h, icon, isTypingTarget } from './ui/dom.ts';

splashSafety();
applyAppearance();
initSound();

const TABS: { id: ScreenId; label: string }[] = [
  { id: 'menu', label: 'Меню' },
  { id: 'play', label: 'Игра' },
  { id: 'review', label: 'Разбор' },
  { id: 'train', label: 'Тренировка' },
  { id: 'progress', label: 'Прогресс' },
];

const screens: Record<ScreenId, Screen> = {
  menu: createMenuScreen(),
  bots: createBotsScreen(),
  online: createOnlineScreen(),
  play: createPlayScreen(),
  review: createReviewScreen(),
  train: createTrainScreen(),
  progress: createProgressScreen(),
  fischer: createFischerScreen(),
  friends: createFriendsScreen(),
};

// ---------------------------------------------------------------- dialogs

function dialog(title: string, body: (Node | string)[]): HTMLDialogElement {
  const d = h('dialog.dlg', { 'aria-label': title });
  const close = h('button.btn-ghost.btn-icon', { type: 'button', 'aria-label': 'Закрыть', title: 'Закрыть', text: '✕', onclick: () => d.close() });
  d.append(h('div.dlg-head', null, h('h2', { text: title }), close), h('div.dlg-body', null, ...body));
  d.addEventListener('click', (e) => {
    if (e.target === d) d.close(); // backdrop click
  });
  document.body.append(d);
  return d;
}

const link = (href: string, text: string) => h('a', { href, target: '_blank', rel: 'noopener noreferrer', text });

const aboutDlg = dialog('О программе', [
  h('p', null, h('b', { text: 'Ход' }), ' — шахматный тренер: игра с движком, разбор партий и тренировка на собственных ошибках. Всё работает в браузере, данные хранятся только на этом устройстве.'),
  h('h3', { text: 'Движок' }),
  h('p', null, 'Stockfish 18 (lite, однопоточная сборка WebAssembly) распространяется по лицензии GNU GPL-3.0. Исходный код: ', link('https://github.com/official-stockfish/Stockfish', 'github.com/official-stockfish/Stockfish'), ' и сборка для браузера ', link('https://github.com/nmrugg/stockfish.js', 'github.com/nmrugg/stockfish.js'), '. Полный текст лицензии — в файле ', h('code', { text: 'engine/Copying.txt' }), ' рядом с приложением.'),
  h('h3', { text: 'Правила' }),
  h('p', null, 'chess.js — лицензия BSD-2-Clause, ', link('https://github.com/jhlywa/chess.js', 'github.com/jhlywa/chess.js'), '.'),
  ...(STANDALONE
    ? [
        h('h3', { text: 'Игра по сети' }),
        h('p', null, 'PeerJS — лицензия MIT, ', link('https://github.com/peers/peerjs', 'github.com/peers/peerjs'), '. Ходы передаются напрямую между игроками (WebRTC); сервер PeerJS только помогает им найти друг друга.'),
        h('p', null, 'MQTT.js — лицензия MIT, ', link('https://github.com/mqttjs/MQTT.js', 'github.com/mqttjs/MQTT.js'), '. Если прямое соединение не получается, ходы идут через публичные MQTT-серверы (ретрансляторы) в зашифрованном виде: без кода партии их нельзя прочитать или подделать.'),
        h('h3', { text: 'Лицензия' }),
        h('p', { text: 'Код «Хода» распространяется по лицензии GNU GPL-3.0.' }),
      ]
    : []),
  h('h3', { text: 'Шрифты' }),
  h('p', { text: STANDALONE ? 'Onest и JetBrains Mono (SIL Open Font License), встроены в приложение.' : 'Onest и JetBrains Mono (SIL Open Font License) через Google Fonts.' }),
]);

function settingsBody(): (Node | string)[] {
  const theme = segmented(
    'Тема',
    [
      { value: 'auto', label: 'Как в системе' },
      { value: 'light', label: 'Светлая' },
      { value: 'dark', label: 'Тёмная' },
    ],
    settings.theme,
    (v) => updateSettings({ theme: v as typeof settings.theme }),
  );
  const boardSeg = segmented(
    'Доска',
    BOARD_THEMES.map((t) => ({ value: t.id, label: t.label })),
    settings.boardTheme,
    (v) => updateSettings({ boardTheme: v }),
  );
  const vol = h('input', { type: 'range', min: '0', max: '100', step: '1', 'aria-label': 'Громкость' });
  vol.value = String(Math.round(settings.volume * 100));
  vol.disabled = !settings.sound;
  const volLabel = h('span.vol-val.mono', { text: `${vol.value} %` });
  vol.addEventListener('input', () => {
    updateSettings({ volume: Number(vol.value) / 100 });
    volLabel.textContent = `${vol.value} %`;
  });
  vol.addEventListener('change', () => sfx('move'));
  const test = h('button.btn-ghost.btn-icon', { type: 'button', title: 'Проверить', 'aria-label': 'Проверить звук' }, icon('playSound'));
  test.addEventListener('click', () => {
    unlockAudio();
    sfx('move');
    sfx('capture', 380);
  });
  const soundTog = toggle('Звуки', settings.sound, (on) => {
    updateSettings({ sound: on });
    vol.disabled = test.disabled = !on;
    if (on) sfx('move');
  });
  test.disabled = !settings.sound;
  return [
    h('h3.dlg-sec', { text: 'Звук' }),
    soundTog,
    h('div.field', null, h('div.flabel', { text: 'Громкость' }), h('div.vol', null, vol, volLabel, test)),
    h('h3.dlg-sec', { text: 'Внешний вид' }),
    h('div.field', null, h('div.flabel', { text: 'Тема' }), theme.el),
    h('div.field', null, h('div.flabel', { text: 'Доска' }), boardSeg.el),
    h('h3.dlg-sec', { text: 'Игра с ботом' }),
    toggle('Шкала оценки в игре', settings.evalBar, (on) => updateSettings({ evalBar: on })),
    toggle('Оценка ходов в игре', settings.badges, (on) => updateSettings({ badges: on })),
    store.persistent ? '' : h('p.notice.warn', { text: 'Хранилище браузера недоступно: настройки и прогресс не сохранятся после перезагрузки.' }),
    h('hr.divider'),
    h('div.muted.small', { text: 'Клавиши: ← → ходы, Home / End, F — перевернуть доску.' }),
    h('div.row', null, h('button', { type: 'button', text: 'О программе', onclick: () => { settingsDlg.close(); aboutDlg.showModal(); } })),
  ];
}
const settingsDlg = dialog('Настройки', []);
function openSettings() {
  clear(settingsDlg.querySelector('.dlg-body')!, ...settingsBody());
  settingsDlg.showModal();
}
setSettingsOpener(openSettings);

// ---------------------------------------------------------------- shell

const themeBtn = h('button.btn-ghost.btn-icon', { type: 'button', title: 'Светлая / тёмная тема', 'aria-label': 'Переключить тему' }, icon('theme'));
themeBtn.addEventListener('click', () => updateSettings({ theme: effectiveTheme() === 'dark' ? 'light' : 'dark' }));
const gearBtn = h('button.btn-ghost.btn-icon', { type: 'button', title: 'Настройки', 'aria-label': 'Настройки', onclick: openSettings }, icon('gear'));
const soundBtn = h('button.btn-ghost.btn-icon.sound-btn', { type: 'button' });
function renderSoundBtn() {
  clear(soundBtn, icon(settings.sound ? 'soundOn' : 'soundOff'));
  soundBtn.title = settings.sound ? 'Звук: вкл.' : 'Звук: выкл.';
  soundBtn.setAttribute('aria-label', 'Звук');
  soundBtn.setAttribute('aria-pressed', String(settings.sound));
}
soundBtn.addEventListener('click', () => {
  updateSettings({ sound: !settings.sound });
  if (settings.sound) {
    unlockAudio();
    sfx('move');
  }
});
renderSoundBtn();

const logo = h('button.logo', { type: 'button', 'aria-label': 'Главное меню', title: 'Главное меню', onclick: () => show('menu') }, h('i'), 'Ход');
const tabLinks = TABS.map((t) =>
  h('button.tab', { type: 'button', 'data-tab': t.id, onclick: () => show(t.id) }, h('span.tab-ic', { 'aria-hidden': 'true' }, icon(t.id)), h('span.tab-l', { text: t.label })),
);
const nav = h('nav.tabs', { 'aria-label': 'Разделы' }, ...tabLinks);
// «Друзья» (round 7): between the title and the sound; badge = friend requests + unanswered invitations
const friendsBtn = h('button.btn-ghost.btn-icon.tb-friends', { type: 'button', title: 'Друзья', onclick: () => show('friends') });
friendsBtn.innerHTML = socialIcon('friends');
const friendsBadge = h('span.tb-badge', { hidden: true, 'aria-hidden': 'true' });
friendsBtn.append(friendsBadge);
function renderFriendsBtn() {
  const n = social.badge();
  friendsBadge.hidden = n === 0;
  friendsBadge.textContent = n > 9 ? '9+' : String(n);
  friendsBtn.setAttribute('aria-label', n ? `Друзья, новых: ${n}` : 'Друзья');
}
social.onChange(renderFriendsBtn);
renderFriendsBtn();
const top = h('header.top', null, logo, nav, h('span.sp'), friendsBtn, soundBtn, themeBtn, gearBtn);
const stage = h('div.stage');
for (const s of Object.values(screens)) {
  s.el.hidden = true;
  stage.append(s.el);
}
const appRoot = document.querySelector('#app')!;
// launch animation: the screen content rises as the splash leaves (not the root: the phone tab bar is fixed inside
// the header, and a transformed ancestor would carry it along). No transform may stay behind afterwards.
stage.classList.add('app-enter');
stage.addEventListener('animationend', (e) => {
  if ((e as AnimationEvent).animationName === 'khod-app-enter') stage.classList.remove('app-enter', 'app-enter--go');
});
setTimeout(() => stage.classList.remove('app-enter', 'app-enter--go'), 3500);
appRoot.append(top, stage);

let current: ScreenId | null = null;
function show(id: ScreenId, params?: NavParams) {
  if (current && current !== id) {
    screens[current].hide?.();
    screens[current].el.hidden = true;
  }
  current = id;
  screens[id].el.hidden = false;
  const tabId = id === 'bots' || id === 'online' ? 'menu' : id === 'fischer' ? 'play' : id;
  if (id === 'friends') friendsBtn.setAttribute('aria-current', 'page');
  else friendsBtn.removeAttribute('aria-current');
  for (const a of tabLinks) {
    if (a.dataset.tab === tabId) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  document.documentElement.dataset.screen = id;
  screens[id].show(params);
  window.scrollTo(0, 0);
  socialActivityChanged();
}
setNavigator(show);

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
  if (document.querySelector('dialog[open]')) return;
  if (current && screens[current].onKey?.(e)) e.preventDefault();
});

const syncDesktopTheme = () => desktopBridge()?.setTheme?.(settings.theme);
syncDesktopTheme();
onSettings(() => {
  applyAppearance();
  renderSoundBtn();
  syncDesktopTheme();
  socialActivityChanged(); // the name may have changed
});
window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => applyAppearance());

// The app always opens on the menu (DESIGN round 2); an unfinished game is offered there.
store.remove('ui.tab');
initSocial();
/** a friend's link: …/#friend=KHOD-7F3K-Q9ZD → «Друзья» with «Отправить запрос?» */
function friendFromHash(): boolean {
  try {
    const m = /#friend=([^&\s]+)/.exec(location.hash);
    if (!m) return false;
    window.history.replaceState(null, '', location.pathname + location.search);
    show('friends', { friends: { add: safeDecode(m[1]) } });
    return true;
  } catch (e) {
    console.error(e);
    return false;
  }
}
if (!friendFromHash()) show('menu');
window.addEventListener('hashchange', () => void friendFromHash());
splashReady();

// ---------------------------------------------------------------- installed app: dock icon
/** Inside the installed app window: draw appicon.svg on a 256px canvas and hand it to the dock, once. */
async function setDockIcon() {
  const desktop = await getDesktop();
  const setIcon = desktop?.app?.dock?.setIcon;
  if (!desktop?.app || typeof setIcon !== 'function') return;
  try {
    const img = new Image();
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(appIconSvg);
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    canvas.getContext('2d')!.drawImage(img, 0, 0, 256, 256);
    const png = canvas.toDataURL('image/png');
    await setIcon.call(desktop.app.dock, png);
  } catch (e) {
    console.info('dock icon not set', e);
  }
}
if (__KHOD_STANDALONE__) initPwa();
else void setDockIcon();
