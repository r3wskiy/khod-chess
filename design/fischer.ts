// «Ход» — режим «Вдвоём против Фишера»: портрет, профиль, подлинные цитаты, игровые реплики.
//
// ЭТИКА (см. agents/ROUND5.md): Бобби Фишер — реальный человек (1943–2008). Это уважительная игровая
// пародия-омаж. Портрет — оригинальная плоская иллюстрация в стиле приложения (не фото и не обводка фото):
// узнаваемые черты эпохи 1972 г. — тёмные волосы с боковым пробором, костюм с широкими лацканами, галстук,
// сосредоточенный взгляд. Без карикатурных искажений.
// Подлинные цитаты (FISCHER_QUOTES, genuine: true) — только о шахматах, источник в комментарии.
// Всё в FISCHER_LINES — вымышленные реплики «в образе»: шахматное высокомерие и юмор, без оскорблений
// по каким-либо признакам людей, без политики. Профиль обязан показывать FISCHER_PROFILE.disclaimer.
//
// Usage:
//   el.innerHTML = fischerPortrait('smug')                 // 160×160 viewBox, 56–200px
//   el.innerHTML = fischerPortrait('annoyed', { small: true }) // упрощённый, для 32–48px (крупнее голова, толще линии)
//   <img src={fischerPortraitUrl('stunned')}>
// Каждый вызов даёт уникальный id clipPath (`khod-fi-<l|s>-<expr>-<n>`). Не копируйте одну и ту же строку в несколько мест
// страницы — вызывайте функцию заново (или берите <img src={fischerPortraitUrl()}>, там id изолированы).

export type FischerExpression = 'neutral' | 'smug' | 'annoyed' | 'stunned';
export const FISCHER_EXPRESSIONS: FischerExpression[] = ['neutral', 'smug', 'annoyed', 'stunned'];

// ---------- palette ----------
const INK = '#1d1f21';
const SKIN = '#ecc7a8';
const SKIN_SH = '#d9a987';     // flat shadow planes (cheekbone, under jaw, neck)
const HAIR = '#2a1f1a';
const HAIR_HI = '#4a382e';     // one flat highlight band
const SUIT = '#323c50';        // 1972 dark navy suit
const SUIT_HI = '#434f66';     // lapels
const SHIRT = '#f5f2ea';
const TIE = '#7d2a31';         // burgundy
const TIE_HI = '#a8434a';
const TILE = '#18212b';        // deep slate tile (reads on light & dark)
const TILE_SPOT = '#2a3846';   // flat "spotlight" disc behind the head
const GOLD = '#c9a24a';        // champion rim

interface Face { brows: string; eyes: string; mouth: string; extra?: string }

/** eyes: whites + iris + heavy upper lid. `lid` lowers the upper lid (0 = open, 1 = half closed); `wide` opens them up. */
function eyes(o: { lid?: number; wide?: number; look?: number } = {}, small = false): string {
  const lid = o.lid ?? 0, wide = o.wide ?? 0, look = o.look ?? 0;
  const one = (cx: number, mirror: 1 | -1) => {
    const w = 7.2 + wide * 0.6, top = 72 - 3.2 - wide * 1.6, bot = 72 + 2.6 + wide * 0.8;
    const x0 = cx - w, x1 = cx + w;
    // almond: slightly sharper at the outer corner
    const white = `M${x0} 72Q${cx - mirror * 1} ${top - 1.2} ${x1} 71.4Q${cx} ${bot + 1} ${x0} 72z`;
    const ir = small ? 3.4 : 2.9 + wide * 0.1;
    const ix = cx + look;
    const lidY = top + lid * 4.6;
    const parts = small
      ? `<path d="${white}" fill="#fff"/><circle cx="${ix}" cy="72.2" r="${ir}" fill="${INK}"/>`
      : `<path d="${white}" fill="#fbf8f2"/>` +
        `<circle cx="${ix}" cy="72.2" r="${ir}" fill="#3a2b22"/><circle cx="${ix}" cy="72.2" r="${ir * 0.55}" fill="${INK}"/>` +
        `<circle cx="${ix + 1}" cy="71" r="0.95" fill="#fff"/>`;
    // lid: skin-coloured cap that hides the top of the eye, with a heavy ink line at its edge
    const lidCap = lid > 0
      ? `<path d="M${x0 - 0.6} 72L${x0 - 0.6} ${top - 3}L${x1 + 0.6} ${top - 3}L${x1 + 0.6} 71.4Q${cx} ${lidY - 0.5} ${x0 - 0.6} 72z" fill="${SKIN}"/>`
      : '';
    const lidLine = `<path d="M${x0 - 0.8} 72.2Q${cx - mirror * 1} ${lidY - 1.2} ${x1 + 0.6} 71.4" fill="none" stroke="${INK}" stroke-width="${small ? 3.4 : 2.4}" stroke-linecap="round"/>`;
    return `<g>${parts}${lidCap}${lidLine}</g>`;
  };
  return one(69.5, 1) + one(90.5, -1);
}

const brow = (d: string, small: boolean) =>
  `<path d="${d}" fill="none" stroke="${HAIR}" stroke-width="${small ? 5.2 : 4.4}" stroke-linecap="round" stroke-linejoin="round"/>`;

function face(expr: FischerExpression, small: boolean): Face {
  const mouthStroke = small ? 3.2 : 2.4;
  const m = (d: string) => `<path d="${d}" fill="none" stroke="${INK}" stroke-width="${mouthStroke}" stroke-linecap="round"/>`;
  switch (expr) {
    case 'neutral': // focused: inner ends slightly lowered, flat firm mouth, looking straight at you
      return {
        brows: brow('M61.5 64Q67 61.6 76.5 64.6', small) + brow('M83.5 64.6Q93 61.6 98.5 64', small),
        eyes: eyes({ lid: 0.25 }, small),
        mouth: m('M73 98.5Q80 99.6 87 98.3'),
      };
    case 'smug': // one brow up, heavy lids, half smile to one side
      return {
        brows: brow('M61.5 65Q67 63.6 76.5 65.4', small) + brow('M83.5 63.2Q90 57.4 98.5 60.6', small),
        eyes: eyes({ lid: 0.6, look: 0.6 }, small),
        mouth: m('M72.5 98.6Q80 100.4 87.5 95.6') + (small ? '' : `<path d="M87.6 95.4l1.6-1" stroke="${INK}" stroke-width="1.6" stroke-linecap="round"/>`),
      };
    case 'annoyed': // knitted V brows, vertical crease, corners down
      return {
        brows: brow('M61.5 61.8Q69 62.6 77 67', small) + brow('M83 67Q91 62.6 98.5 61.8', small),
        eyes: eyes({ lid: 0.4 }, small),
        mouth: m('M72.5 100Q80 96.6 87.5 100'),
        extra: small ? '' : `<path d="M78.6 64.6v3.6M81.4 64.6v3.6" stroke="${SKIN_SH}" stroke-width="1.4" stroke-linecap="round"/>`,
      };
    case 'stunned': // brows high, eyes wide, small open mouth
      return {
        brows: brow('M61.5 60.4Q68 55.6 76.5 59.4', small) + brow('M83.5 59.4Q92 55.6 98.5 60.4', small),
        eyes: eyes({ wide: 1 }, small),
        mouth: `<ellipse cx="80" cy="99.4" rx="${small ? 3.6 : 3.2}" ry="${small ? 4.4 : 3.9}" fill="#5a2a2a" stroke="${INK}" stroke-width="${mouthStroke}"/>`,
      };
  }
}

/**
 * Original flat portrait of a young 1970s grandmaster. viewBox 0 0 160 160.
 * small: cropped closer (viewBox 34 24 92 92), thicker lines, fewer details — for 32–48px.
 */
let uid = 0;
export function fischerPortrait(expr: FischerExpression = 'neutral', opts: { small?: boolean; uid?: string } = {}): string {
  const small = !!opts.small;
  // unique clipPath id per call: a copy inside a display:none container would otherwise «steal» the id and unclip the others
  const id = `khod-fi-${small ? 's' : 'l'}-${expr}-${opts.uid ?? ++uid}`;
  const sw = small ? 4 : 3;               // silhouette stroke
  const f = face(expr, small);
  const vb = small ? '34 24 92 92' : '0 0 160 160';
  const tile = small
    ? `<rect x="34" y="24" width="92" height="92" rx="46" fill="${TILE}"/>`
    : `<circle cx="80" cy="80" r="78" fill="${TILE}"/><circle cx="80" cy="66" r="52" fill="${TILE_SPOT}"/>`;
  const clip = small
    ? `<clipPath id="${id}-c"><rect x="34" y="24" width="92" height="92" rx="46"/></clipPath>`
    : `<clipPath id="${id}-c"><circle cx="80" cy="80" r="78"/></clipPath>`;
  const rim = small
    ? `<rect x="35.4" y="25.4" width="89.2" height="89.2" rx="44.6" fill="none" stroke="${GOLD}" stroke-width="2.8"/>`
    : `<circle cx="80" cy="80" r="77" fill="none" stroke="${GOLD}" stroke-width="2.5"/>`;

  const body =
    // --- jacket: broad shoulders, wide 70s lapels
    `<path d="M14 164C16 136 34 124 60 118L100 118C126 124 144 136 146 164z" fill="${SUIT}" stroke="${INK}" stroke-width="${sw}" stroke-linejoin="round"/>` +
    // shirt V
    `<path d="M64 116L80 150L96 116z" fill="${SHIRT}" stroke="${INK}" stroke-width="${sw * 0.8}" stroke-linejoin="round"/>` +
    // neck (with shadow under the jaw)
    `<path d="M69.5 98V118Q80 125 90.5 118V98z" fill="${SKIN}" stroke="${INK}" stroke-width="${sw * 0.8}" stroke-linejoin="round"/>` +
    `<path d="M70 105Q80 114 90 105V98H70z" fill="${SKIN_SH}"/>` +
    // collar points
    `<path d="M66 113L79 121L71 131z" fill="${SHIRT}" stroke="${INK}" stroke-width="${sw * 0.7}" stroke-linejoin="round"/>` +
    `<path d="M94 113L81 121L89 131z" fill="${SHIRT}" stroke="${INK}" stroke-width="${sw * 0.7}" stroke-linejoin="round"/>` +
    // tie: knot + wide blade
    `<path d="M75.5 120.5h9l-1.6 7.5h-5.8z" fill="${TIE}" stroke="${INK}" stroke-width="${sw * 0.7}" stroke-linejoin="round"/>` +
    `<path d="M77.2 128h5.6l5 30h-15.6z" fill="${TIE}" stroke="${INK}" stroke-width="${sw * 0.7}" stroke-linejoin="round"/>` +
    (small ? '' : `<path d="M74.6 143.5l11-6.5M73.4 152l13.4-8" stroke="${TIE_HI}" stroke-width="2.2" stroke-linecap="round"/>`) +
    // lapels (wide, peaked toward the shoulders)
    `<path d="M60 118L64 116L79.5 151L73 158L50 128L58 124z" fill="${SUIT_HI}" stroke="${INK}" stroke-width="${sw * 0.8}" stroke-linejoin="round"/>` +
    `<path d="M100 118L96 116L80.5 151L87 158L110 128L102 124z" fill="${SUIT_HI}" stroke="${INK}" stroke-width="${sw * 0.8}" stroke-linejoin="round"/>` +

    // pocket square (large only)
    (small ? '' : `<path d="M110 139.5l4-4.5 3 3.2 3.4-2.6 1.2 3.9z" fill="${SHIRT}" stroke="${INK}" stroke-width="1.6" stroke-linejoin="round"/><path d="M108.5 140h14" stroke="${INK}" stroke-width="1.8" stroke-linecap="round"/>`) +

    // --- ears
    `<path d="M58 70Q50.5 67 51 75Q51.5 84 60 87z" fill="${SKIN}" stroke="${INK}" stroke-width="${sw * 0.8}" stroke-linejoin="round"/>` +
    `<path d="M102 70Q109.5 67 109 75Q108.5 84 100 87z" fill="${SKIN}" stroke="${INK}" stroke-width="${sw * 0.8}" stroke-linejoin="round"/>` +
    // --- head: long face, high cheekbones, firm narrow chin
    `<path d="M58 66C58 46 67 37 80 37C93 37 102 46 102 66C102 78 101.5 89 97.5 97C93.5 104.5 87 109 80 109C73 109 66.5 104.5 62.5 97C58.5 89 58 78 58 66z" fill="${SKIN}" stroke="${INK}" stroke-width="${sw}" stroke-linejoin="round"/>` +
    // flat shadow planes: under cheekbones, side of nose
    (small ? '' :
      `<path d="M60.5 82Q64 92 70 95.5Q65.5 88 66 80z" fill="${SKIN_SH}"/>` +
      `<path d="M99.5 82Q96 92 90 95.5Q94.5 88 94 80z" fill="${SKIN_SH}"/>` +
      `<path d="M83.5 76L86.5 88.5L82.5 89.5z" fill="${SKIN_SH}"/>`) +
    // nose: long and straight
    `<path d="M80.5 71L82.8 86.2Q82.4 89.2 78.8 88.8" fill="none" stroke="${INK}" stroke-width="${small ? 3 : 2.2}" stroke-linecap="round" stroke-linejoin="round"/>` +
    (small ? '' : `<path d="M75.4 87.8q1-1.2 2.4-1" fill="none" stroke="${INK}" stroke-width="1.6" stroke-linecap="round"/>`) +
    // chin cleft / lip shadow
    (small ? '' : `<path d="M77 103.5Q80 105 83 103.5" fill="none" stroke="${SKIN_SH}" stroke-width="1.6" stroke-linecap="round"/>`) +

    // --- hair: dark, full, side part on his left, swept across the forehead, short sideburns
    `<path d="M56.5 78C52 64 53 47 60.5 38.5C67 31 77.5 27 89 27.5C99 28 106 34 107.8 44C109 52 107 66 103.5 77L102 67C101.5 60 100.5 54.5 98 50.5` +
      `C88 46.5 72 50 62 59C60.5 64 59.8 70 59.6 78z" fill="${HAIR}" stroke="${INK}" stroke-width="${sw}" stroke-linejoin="round"/>` +
    // the parting + the sweep (flat highlight band follows the comb direction)
    `<path d="M97 33.5Q97.8 42 98 50.5" fill="none" stroke="${INK}" stroke-width="${small ? 2.6 : 1.8}" stroke-linecap="round"/>` +
    `<path d="M94 32.5Q75 32.5 63.5 46Q77 38 94.5 38z" fill="${HAIR_HI}"/>` +
    // a single forelock falling toward the left temple
    `<path d="M72 51.5Q64 55 61.2 64.5Q61 57.5 63.5 53.5z" fill="${HAIR}" stroke="${INK}" stroke-width="${sw * 0.7}" stroke-linejoin="round"/>` +
    (small ? '' : `<path d="M100.5 38Q104 44 104.5 52" fill="none" stroke="${HAIR_HI}" stroke-width="2.2" stroke-linecap="round"/>`);

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" role="img" aria-label="Бобби Фишер (иллюстрация)">` +
    `<defs>${clip}</defs>` +
    tile +
    `<g clip-path="url(#${id}-c)">${body}${f.extra ?? ''}${f.eyes}${f.brows}${f.mouth}</g>` +
    rim +
    `</svg>`;
  return svg;
}

/** default neutral portrait, 160×160 */
export const FISCHER_PORTRAIT = fischerPortrait('neutral');
/** default neutral portrait, simplified for 32–48px */
export const FISCHER_PORTRAIT_SMALL = fischerPortrait('neutral', { small: true });

/** data: URL for <img src> / CSS background-image */
export const fischerPortraitUrl = (expr: FischerExpression = 'neutral', small = false) =>
  'data:image/svg+xml;utf8,' + encodeURIComponent(fischerPortrait(expr, { small }));

// =====================================================================================================
// Профиль
// =====================================================================================================

export const FISCHER_PROFILE = {
  name: 'Бобби Фишер',
  title: '11-й чемпион мира (1972–1975)',
  /** одна строка под титулом в мини-профиле и на кат-сцене */
  line: 'Двадцать побед подряд. Не любит ничьи.',
  strength: 'Сила: максимальная',
  /** обязательная подпись в профиле (мелким текстом) и на статичной карточке кат-сцены */
  disclaimer: 'Персонаж по мотивам. Реплики, кроме цитат, придуманы для игры.',
  /** цвет персонажа: рамка портрета, нить «чемпионского» акцента */
  tint: '#c9a24a',
  /** для PGN: имя движка оставить честным */
  pgnName: 'Stockfish 18 («Бобби Фишер», полная сила)',
} as const;

// =====================================================================================================
// Подлинные цитаты (genuine: true). Только о шахматах. Перевод — наш, близко к оригиналу.
// Помечать в UI как «— цитата». Без политических, религиозных и оскорбительных высказываний Фишера.
// =====================================================================================================

export interface FischerQuote {
  id: string;
  ru: string;
  en: string;
  /** короткая подпись под цитатой в UI */
  cite: string;
  genuine: true;
  /** 'primary' — найден первоисточник (книга Фишера / интервью с выходными данными);
   *  'attributed' — повсеместно приписывается Фишеру авторитетными шахматными изданиями, точный первоисточник не найден */
  confidence: 'primary' | 'attributed';
}

export const FISCHER_QUOTES: FischerQuote[] = [
  {
    // Первоисточник: The New York Times, 4 июля 1972, с. 1 и 14 — Peter Kihss, «Fischer Leaves for Iceland After
    // Briton Adds to Prize» (интервью в доме Фреда Сэйди в Дугластоне перед вылетом на матч со Спасским; ответ на
    // вопрос, не психологическое ли давление его требования). Источник установлен Эдвардом Винтером:
    // Chess Notes C.N. 5830 (вслед за C.N. 5824), https://www.chesshistory.com/winter/extra/fischer5.html
    // Расшифровка статьи: https://bobby-fischer-1972.blogspot.com/1972/07/fischer-leaves-for-iceland-after-briton.html
    id: 'q-good-moves',
    ru: 'Я не верю в психологию. Я верю в хорошие ходы.',
    en: "I don't believe in psychology. I believe in good moves.",
    cite: 'Бобби Фишер, 1972',
    genuine: true,
    confidence: 'primary',
  },
  {
    // My 60 Memorable Games (1969), партия 1 Фишер — Шервин, примечание к 18.К:h7!
    // https://archive.org/download/CHESSGrandmaster/bbyFischer-My60MemorableGames-byBobbyFischer1969_text.pdf
    id: 'q-tactics-flow',
    ru: 'Как обычно, тактика вытекает из позиционного превосходства.',
    en: 'As usual, tactics flow from a positionally superior game.',
    cite: 'Бобби Фишер, «Мои 60 памятных партий»',
    genuine: true,
    confidence: 'primary',
  },
  {
    // My 60 Memorable Games (1969), о ходе 1.e4.  https://en.wikipedia.org/wiki/My_60_Memorable_Games
    id: 'q-best-by-test',
    ru: '1.e4 — лучший ход. Проверено практикой.',
    en: '1 P-K4! Best by test.',
    cite: 'Бобби Фишер, «Мои 60 памятных партий»',
    genuine: true,
    confidence: 'primary',
  },
  {
    // Brad Darrach, «Bobby Fischer: Showdown in Reykjavik», Rolling Stone, 1972:
    // "Playing chess is all I want to do, ever," Fischer once said.
    // https://www.rollingstone.com/culture/culture-news/bobby-fischer-showdown-in-reykjavik-177551/
    id: 'q-all-i-want',
    ru: 'Играть в шахматы — это всё, чего я хочу. Всегда.',
    en: 'Playing chess is all I want to do, ever.',
    cite: 'Бобби Фишер',
    genuine: true,
    confidence: 'primary',
  },
  {
    // Шоу Дика Кэветта (1971), после матча с Ларсеном, на вопрос о самом большом удовольствии в шахматах.
    // https://www.chess.com/article/view/50-years-later-match-of-the-century-fischer-spassky
    // (также пересказано в Rolling Stone, 1972: «...and I feel I can crush his ego»)
    id: 'q-ego',
    ru: 'Самое большое удовольствие? Когда ломаешь его самолюбие.',
    en: 'The greatest pleasure [in chess]? When you break his ego.',
    cite: 'Бобби Фишер, шоу Дика Кэветта, 1971',
    genuine: true,
    confidence: 'primary',
  },
  {
    // Rolling Stone, 1972 (Brad Darrach): в 1958 г. Фишер сказал о соперниках «I like to see 'em squirm».
    // https://www.rollingstone.com/culture/culture-news/bobby-fischer-showdown-in-reykjavik-177551/
    id: 'q-squirm',
    ru: 'Люблю смотреть, как они ёрзают.',
    en: "I like to see 'em squirm.",
    cite: 'Бобби Фишер, 1958',
    genuine: true,
    confidence: 'primary',
  },
  {
    // Повсеместно приписывается Фишеру; Chess.com называет её «самой известной его фразой», первоисточник
    // (интервью/дата) нигде не указан, Wikiquote держит её в списке без источника. Использовать можно,
    // но НЕ в кат-сцене и без даты в подписи.
    // https://www.chess.com/article/view/50-years-later-match-of-the-century-fischer-spassky
    // https://www.chess.com/article/view/chess-is-war
    id: 'q-war',
    ru: 'Шахматы — это война на доске. Цель — сокрушить разум соперника.',
    en: "Chess is war over the board. The object is to crush the opponent's mind.",
    cite: 'Бобби Фишер',
    genuine: true,
    confidence: 'attributed',
  },
];

/** цитата для кат-сцены (самая известная и надёжно подтверждённая) */
export const FISCHER_CUTSCENE_QUOTE_ID = 'q-good-moves';

// =====================================================================================================
// Игровые реплики (ВЫМЫШЛЕННЫЕ, «в образе»). Шахматное высокомерие + юмор, иногда неохотное уважение.
// Плейсхолдеры: {a} — создатель партии, {b} — гость (game_start и пара финальных); {p} — тот, кто только что ходил.
// Длина ≤ 90 знаков после подстановки имён (имена в пузыре обрезать до 12 знаков). id стабильны:
// хозяин выбирает id и публикует его, гость показывает ту же строку.
// =====================================================================================================

export type FischerEvent =
  | 'game_start'
  | 'blunder' | 'mistake' | 'inaccuracy' | 'good' | 'excellent' | 'best'
  | 'check_on_him' | 'team_captures_queen' | 'he_captures' | 'castle' | 'long_think'
  | 'team_winning' | 'team_losing'
  | 'mate_he_wins' | 'team_wins' | 'draw';

export interface FischerLine { id: string; text: string }

const L = (key: string, texts: string[]): FischerLine[] => texts.map((text, i) => ({ id: `${key}-${i + 1}`, text }));

export const FISCHER_LINES: Record<FischerEvent, FischerLine[]> = {
  game_start: L('start', [
    '{a} и {b}. Двое на одного? Честно. Почти.',
    '{a}, {b}, садитесь. Это ненадолго.',
    'Две головы против одной. Посмотрим, чья лучше.',
    'Договоритесь между собой. Со мной договориться не выйдет.',
    'Я выиграл двадцать партий подряд. Вы будете двадцать первой.',
    'Вдвоём? Хорошо. Мне нужна разминка.',
    '{a}, {b}. Я запомню имена. Ненадолго.',
  ]),
  blunder: L('blunder', [
    'Спасибо. Я возьму.',
    'Это ход или подарок?',
    'Красиво. Для меня.',
    'Я ждал этого хода с самого начала.',
    'Посовещайтесь. Ах да, совещаться нельзя.',
    'Кто это сыграл? Ладно, не выдавайте друг друга.',
    'Фигуры не растут на деревьях.',
    'Я выигрывал матчи 6:0. Вы, кажется, хотите помочь с рекордом.',
    '{p}, напарник это видел. Напарник молчит.',
  ]),
  mistake: L('mistake', [
    'Ошибка. Небольшая. Мне хватит.',
    'Позиция потекла. Слышите?',
    'Интересно. Неправильно, но интересно.',
    'Это был план? Плохой план.',
    'Спасибо, вы облегчили мне вечер.',
    'Тут даже думать не нужно.',
    'Следующий ход пусть сделает напарник. А, он и сделает.',
  ]),
  inaccuracy: L('inaccuracy', [
    'Неточно. Я заметил. Я всё замечаю.',
    'Можно было лучше. Всегда можно лучше.',
    'Полшага не туда. Мне хватает полшага.',
    'Хм. Не катастрофа. Пока.',
    'Терпимо. Для любителей.',
    'Я видел ходы и хуже. Редко, но видел.',
  ]),
  good: L('good', [
    'Нормально. Ничего особенного.',
    'Вы читали книги. Похвально.',
    'Разумно. Скучно, но разумно.',
    'Ход как ход.',
    'Допустим.',
    'Неплохо. Не обольщайтесь.',
    'Так ходят крепкие перворазрядники.',
  ]),
  excellent: L('excellent', [
    'Хм. Хороший ход. Не привыкайте.',
    'Кто-то из вас умеет считать.',
    'Сильно. Это раздражает.',
    'Я бы сыграл так же. Почти.',
    'Ладно, это было неплохо.',
    'Записываю. В уме, разумеется.',
  ]),
  best: L('best', [
    'Это мой ход. Откуда вы его знаете?',
    'Лучший ход. Случайность, я уверен.',
    'Точно. Я бы нашёл то же самое. Быстрее.',
    'Вы что, подсматриваете в мою книгу?',
    'Признаю. Сильно. Ничего не меняет.',
    '{p}, вы растёте на глазах. Не зазнавайтесь.',
  ]),
  check_on_him: L('check', [
    'Шах? Мило.',
    'Шах — не мат. Запомните разницу.',
    'Нахальство. Мне даже нравится.',
    'Король просто прогуляется.',
  ]),
  team_captures_queen: L('queen', [
    'Ферзь… Это была жертва. Наверное.',
    'Ладно. Без ферзя я тоже умею.',
    'Вы взяли ферзя. Теперь попробуйте выиграть.',
    'Это не входило в мои планы.',
  ]),
  he_captures: L('take', [
    'Моё.',
    'Спасибо за фигуру.',
    'Беру. Без колебаний.',
    'Минус одна. Считаете?',
    'Она стояла плохо. Теперь стоит у меня.',
    'Чисто.',
  ]),
  castle: L('castle', [
    'Король спрятался. Разумно. Я найду.',
    'Рокировка. Как в учебнике.',
    'Крепость построили. Крепости падают.',
  ]),
  long_think: L('think', [
    'Думайте, думайте. Я подожду.',
    'Может, спросить напарника? Нельзя? Жаль.',
    'Время идёт. Позиция от этого лучше не становится.',
    'Я за это время просчитал всю партию.',
    'Не торопитесь. Ошибиться можно и медленно.',
  ]),
  team_winning: L('up', [
    'Позиция сложная. Для вас, конечно.',
    'Не радуйтесь раньше времени.',
    'Давно мне не было так интересно.',
    'Ладно. Теперь я играю всерьёз.',
  ]),
  team_losing: L('down', [
    'Можно сдаться. Это не стыдно. Почти.',
    'Я предупреждал.',
    'Ещё пара ходов, и по домам.',
    'Вы держитесь. Это мило.',
    'Двое — и всё равно мало.',
    'Финал близко. Ваш финал.',
  ]),
  mate_he_wins: L('mate', [
    'Мат. Двое на одного — и всё равно мат.',
    'Мат. Хорошая попытка. Ну, попытка.',
    'Мат. Реванш? Я всегда готов.',
    'Как я и говорил. Мат.',
  ]),
  team_wins: L('lost', [
    'Ладно. Вы сыграли лучше. Сегодня.',
    'Проверьте доску ещё раз… Хорошо. Поздравляю.',
    '{a} и {b}. Браво. Я это запомню.',
    'Я требую реванш. Считайте это комплиментом.',
  ]),
  draw: L('draw', [
    'Ничья. Терпеть не могу ничьи.',
    'Пол-очка против меня. Запомните этот день.',
    'Ничья. Вам повезло, что доска кончилась.',
  ]),
};

/** выражение лица для каждого события (держать 4 с, затем вернуться к 'neutral') */
export const FISCHER_REACTION: Record<FischerEvent, FischerExpression> = {
  game_start: 'smug',
  blunder: 'smug', mistake: 'smug', inaccuracy: 'neutral', good: 'neutral', excellent: 'annoyed', best: 'stunned',
  check_on_him: 'annoyed', team_captures_queen: 'stunned', he_captures: 'smug', castle: 'neutral', long_think: 'smug',
  team_winning: 'annoyed', team_losing: 'smug',
  mate_he_wins: 'smug', team_wins: 'stunned', draw: 'annoyed',
};

/** приоритет событий, если совпали за один ход (больше = важнее); качество хода — база */
export const FISCHER_EVENT_PRIORITY: Record<FischerEvent, number> = {
  mate_he_wins: 100, team_wins: 100, draw: 100, game_start: 90,
  team_captures_queen: 80, check_on_him: 60, blunder: 55, best: 50,
  team_winning: 45, team_losing: 45, castle: 30, mistake: 40, excellent: 35,
  he_captures: 25, long_think: 20, inaccuracy: 15, good: 10,
};

/** Шанс, что вместо реплики Фишер скажет подлинную цитату (с пометкой «— цитата»). Не чаще раза в 8 ходов. */
export const FISCHER_QUOTE_HOOKS: Partial<Record<FischerEvent, { quoteId: string; chance: number }>> = {
  best: { quoteId: 'q-good-moves', chance: 0.2 },
  excellent: { quoteId: 'q-tactics-flow', chance: 0.12 },
  team_losing: { quoteId: 'q-squirm', chance: 0.15 },
  long_think: { quoteId: 'q-all-i-want', chance: 0.1 },
};

/** Выбор реплики без повтора подряд (и без повтора последних 3 в этом событии). Вызывает только хозяин. */
export function pickFischerLine(event: FischerEvent, recentIds: string[], rnd: () => number = Math.random): FischerLine {
  const pool = FISCHER_LINES[event];
  const fresh = pool.filter((l) => !recentIds.slice(-3).includes(l.id));
  const from = fresh.length ? fresh : pool.filter((l) => l.id !== recentIds[recentIds.length - 1]);
  return from[Math.floor(rnd() * from.length)] ?? pool[0];
}

/** Подстановка имён. Имена — только через textContent; здесь лишь обрезаем до 12 знаков. */
export function fillFischerLine(text: string, names: { a: string; b: string; p?: string }): string {
  const cut = (s: string) => (s.length > 12 ? s.slice(0, 11) + '…' : s);
  return text.replace(/\{a\}/g, cut(names.a)).replace(/\{b\}/g, cut(names.b)).replace(/\{p\}/g, cut(names.p ?? names.a));
}

export const fischerLineById = (id: string): FischerLine | undefined =>
  Object.values(FISCHER_LINES).flat().find((l) => l.id === id);
