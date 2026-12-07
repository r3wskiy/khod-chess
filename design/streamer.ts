// «Ход» — режим «Стрим (хоррор)»: портрет босса-стримера (2 состояния), профиль, реплики, чат, тексты перехода.
//
// ЭТИКА (см. agents/ROUND6.md): персонаж ПОЛНОСТЬЮ ВЫМЫШЛЕННЫЙ. Это не реальный стример и не пародия на кого-то
// конкретного: своё имя (BOSS_NAME), своя внешность (растрёпанные рыжие волосы с чёлкой набок, веснушки, зелёные
// глаза, без очков и бороды, тёмная гарнитура с мятными чашками, худи бирюза → фиолет с пешкой), свои реплики. Не добавлять имена/бренды/фирменные фразы реальных людей.
// Хоррор-фаза — жуть через тишину, неправильность и взгляд. Без крови, ран, насилия.
//
// Usage:
//   el.innerHTML = streamerPortrait('live', 'hype')                    // 160×160 viewBox, 56–200px
//   el.innerHTML = streamerPortrait('live', 'smug', { small: true })   // кроп для 24–48px
//   el.innerHTML = streamerPortrait('corrupt', 'stare', { seed: 3 })   // фаза 2; seed двигает глитч-полосы
//   el.innerHTML = streamerPortrait('corrupt', 'stare', { crop: 'eyes' }) // крупный план глаз (переход, финал)
//   <img src={streamerPortraitUrl('live', 'laugh')}>
// Каждый вызов даёт уникальные id (`khod-st-<l|c><s|e|l>-<n>`): не копируйте одну строку в несколько мест.
//
// ВЗГЛЯД (только 'corrupt'): радужки лежат в <g class="khod-st-look">, сдвиг — CSS-переменные контейнера
//   --khod-look-x / --khod-look-y  ∈ [-1, 1]  (0,0 — в камеру; +x — вправо по экрану, +y — вниз).
//   Для <img>/data-URL переменные не работают — передайте opts.look, он «запекается» как значение по умолчанию.
//   streamerLookAt(rect, x, y) — посчитать значения для точки на экране (курсор, клетка последнего хода).

/** Имя — латиницей, ровно так. В русском тексте — несклоняемое: строим фразы без падежных окончаний
 *  («The Sacrificer смотрит», «ставлю на The Sacrificer»), не «Сакрифайсера». */
export const BOSS_NAME = 'The Sacrificer';
/** фирменный клич (общий, не чей-то): ход / жертва / взятие ЛАДЬЁЙ в фазе 1; в фазе 2 — тихая искажённая версия */
export const ROOK_SHOUT = 'THE\u00a0ROOOOOK!';
export const ROOK_SHOUT_CORRUPT = 'the rooook…';

export type StreamerState = 'live' | 'corrupt';
export type LiveExpression = 'hype' | 'laugh' | 'shocked' | 'smug';
export type CorruptExpression = 'stare' | 'wide' | 'tilt';
export type StreamerExpression = LiveExpression | CorruptExpression;
export const LIVE_EXPRESSIONS: LiveExpression[] = ['hype', 'laugh', 'shocked', 'smug'];
export const CORRUPT_EXPRESSIONS: CorruptExpression[] = ['stare', 'wide', 'tilt'];

export interface StreamerOpts {
  small?: boolean;
  uid?: string;
  /** 'eyes' — широкий кроп глаз (viewBox 52 61 57 25, соотношение 2.28:1), только для 'corrupt' */
  crop?: 'eyes';
  /** взгляд по умолчанию (−1…1); CSS-переменные --khod-look-x/y его перекрывают */
  look?: { x: number; y: number };
  /** 0…∞ — меняет положение глитч-полос (фаза 2). Перерисовка с новым seed ≤ раза в 2 с */
  seed?: number;
  /** false — без глитч-полос (статичный кадр, «Без мерцания» их оставляет: они не мигают) */
  glitch?: boolean;
  /** текст счётчика зрителей на плашке (большой портрет) */
  viewers?: string;
  /** false — без плашек LIVE / зрители (итоговые карточки) */
  badges?: boolean;
  /** true — только фигура без круглой плитки, кромки и плашек (кадр «вебкамеры» в кат-сцене; низ обрезает контейнер) */
  bare?: boolean;
}

// ---------- palette: live (плоский вектор, мягкие градиенты, холодный фон + тёплая кожа и рыжие волосы) ----------
const L = {
  ink: '#2a1d2b', skin: '#f7cfae', skinLt: '#fde3cc', skinSh: '#eab08c', skinDk: '#d48e6a', blush: '#f7867c', freckle: '#c7703f',
  hair: '#e0662c', hairLt: '#f8995a', hairDk: '#a33c18', brow: '#a3401c', lid: '#4a2418', lip: '#a94a4e',
  iris: '#3c9a6c', irisLt: '#7fd0a2', irisDk: '#1d5b40',
  hoodA: '#1cc3b6', hoodB: '#3f7ce0', hoodC: '#7347d0', hoodDk: '#2d2378', string: '#eef3ff',
  set: '#262438', setHi: '#4a4566', mint: '#3df0b0', teal: '#17b3b0', gold: '#ffb21e', tear: '#62c4f2',
  tile: '#f4f5fd', tileEdge: '#d9ddf4', tileDk: '#1a1433', mouth: '#7a2238', tongue: '#f27c8a', white: '#ffffff', red: '#ff2e4d', rim: '#ff3d6e',
};
// ---------- palette: corrupt (тот же персонаж: обесцвечен, «плёнка») ----------
const C = {
  ink: '#0c0b0c', skin: '#c3bdb2', skinLt: '#d3cdc2', skinSh: '#968f84', skinDk: '#5f5852', freckle: '#5e4f47',
  hair: '#4f3a31', hairLt: '#654c40', hairDk: '#271c18',
  hoodA: '#46595a', hoodB: '#454c5e', hoodC: '#4b4258', hoodDk: '#1c1a21', string: '#8f877c',
  set: '#18171b', setHi: '#2b2930', mint: '#4d5a55', tile: '#0a0a0b', spot: '#1c1b1d', mouth: '#0b0909',
  teeth: '#d6cfbf', teethSh: '#9e9586', red: '#3b1418', rim: '#4a1a1f',
};

let uid = 0;
/** детерминированный PRNG (mulberry32) — одинаковые прожилки/волокна при каждом вызове */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const f1 = (n: number) => Math.round(n * 100) / 100;

// =====================================================================================================
// LIVE: плоский вектор-аватар — без обводок, мягкие градиенты, «голова и плечи» на светлом круге.
// Свои черты: рыжие растрёпанные волосы (чёлка набок, вихры торчат над дугой гарнитуры), веснушки,
// зелёные глаза, без очков и без бороды, гарнитура с мятными чашками и микрофоном, худи бирюза → фиолет
// со значком-пешкой. Геометрия волос/гарнитуры/худи общая с 'corrupt' (SHAPE) — это тот же человек.
// =====================================================================================================

const SHAPE = {
  // растрёпанная копна: торчит над дугой гарнитуры и по бокам
  hairBack: 'M50.5 78C45 66 43.5 52 47 43Q43.6 37 48.6 32.4Q49.6 24.6 57.4 21.6Q60.6 14 69.6 15.4Q75.6 9.4 84 13Q92.4 9.6 98.4 16Q107.4 15.6 109.6 24.4Q116.6 29.4 113.4 38Q117.6 48 113 60Q111.6 70 109.5 78C107 69 104 62 100 58L60 58C56 62 53 69 50.5 78z',
  // чёлка набок: пряди уходят вниз-влево, кончики мягкие
  fringe: 'M55.5 67C52.5 46 63 31 80.5 30C98 30 108 43 104.5 65C103 60 100.5 56.5 97 54.5Q98.2 58.6 96.6 62C93.6 56.6 89.6 53.4 84.6 52.4Q86.4 55.8 85 59C80.6 54 75.2 52.6 70.2 53.2Q72 55.8 71 58.6C67.4 55.6 62.8 55.4 59.6 58Q57.6 62 55.5 67z',
  // вихры, торчащие над дугой гарнитуры
  tufts: 'M57 24Q52.6 15 58.6 9.6Q59 16.6 64 20zM86 13.6Q90.6 5.6 99 6.6Q93.4 9.6 93.6 15.4zM107 22.6Q114.6 20 118.4 25Q112.6 25 111.4 30z',
  topHi: 'M58 30Q64 22 72 21M76 18Q84 14.6 92 17.6M98 21Q105 23 107.6 30',
  hairHi: 'M62 46Q68 36 80 34.5M87 35.5Q96 38 100 47M66 52Q72 48.6 79 48.6',
  band: 'M50.5 71C48.5 36 62 23.5 80 23.5C98 23.5 111.5 36 109.5 71',
  hood: 'M4 174C6 143 27 128 58 121.5Q80 131 102 121.5C133 128 154 143 156 174z',
  neck: 'M70 98V121Q80 128 90 121V98z',
  hoodBack: 'M50 126C48 112 60 104.5 80 104.5C100 104.5 112 112 110 126z',
  collar: 'M48.5 124C52.5 112 63 110.5 69.5 117.5Q80 128.5 90.5 117.5C97 110.5 107.5 112 111.5 124C106.5 138 94 144 80 144C66 144 53.5 138 48.5 124z',
  collarIn: 'M69.5 117.5Q80 128.5 90.5 117.5Q90.5 125.5 80 129Q69.5 125.5 69.5 117.5z',
  hoodShade: 'M156 174C154 149 140 133 113 125Q126 142 128 174z',
  pawn: '<circle cx="117" cy="141.2" r="2.7"/><path d="M114.9 143.8h4.2l1.5 5.2h-7.2z"/><rect x="113" y="148.6" width="8" height="2.4" rx="1"/>',
};
const freckles = (dots: [number, number, number][], fill: string, op = 0.75) =>
  `<g fill="${fill}" opacity="${op}">${dots.map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}"/>`).join('')}</g>`;

function liveEyes(expr: LiveExpression, small: boolean): string {
  const one = (cx: number, mirror: 1 | -1) => {
    const cy = 76;
    if (expr === 'laugh') // зажмурился от смеха: дуги ^ ^
      return `<path d="M${cx - 6.4} ${cy + 1.6}Q${cx} ${cy - 5.2} ${cx + 6.4} ${cy + 1.6}" fill="none" stroke="${L.lid}" stroke-width="${small ? 3.4 : 2.4}" stroke-linecap="round"/>`;
    const wide = expr === 'shocked';
    const w = wide ? 6.8 : 6.4, top = cy - (wide ? 6.4 : 4.7), bot = cy + (wide ? 5.2 : 3.7);
    const white = `M${cx - w} ${cy}Q${cx - mirror * 0.6} ${top - 1.4} ${cx + w} ${cy - 0.3}Q${cx} ${bot + 1.2} ${cx - w} ${cy}z`;
    const look = expr === 'smug' ? 1.7 : 0;
    const ir = wide ? 2.5 : 3.5, iy = expr === 'smug' ? cy + 0.7 : cy + 0.2;
    const ix = cx + look;
    let s = `<path d="${white}" fill="${L.white}"/>`;
    s += small
      ? `<circle cx="${ix}" cy="${iy}" r="${ir + 0.3}" fill="${L.irisDk}"/><circle cx="${ix + 1}" cy="${iy - 1.1}" r="1" fill="#fff"/>`
      : `<circle cx="${ix}" cy="${iy}" r="${ir}" fill="url(#MID-ir)"/><circle cx="${ix}" cy="${iy}" r="${f1(ir * 0.5)}" fill="#14201a"/>` +
        `<circle cx="${f1(ix + ir * 0.36)}" cy="${f1(iy - ir * 0.4)}" r="${wide ? 0.75 : 1.05}" fill="#fff"/><circle cx="${f1(ix - ir * 0.4)}" cy="${f1(iy + ir * 0.4)}" r=".45" fill="#fff" opacity=".8"/>`;
    if (expr === 'smug') // ленивое верхнее веко
      s += `<path d="M${cx - w - 0.8} ${cy}L${cx - w - 0.8} ${top - 3}L${cx + w + 0.8} ${top - 3}L${cx + w + 0.8} ${cy - 0.3}Q${cx} ${cy - 2.4} ${cx - w - 0.8} ${cy}z" fill="${L.skin}"/>`;
    const lidY = expr === 'smug' ? cy - 2.7 : top - 1.4;
    s += `<path d="M${cx - w - 0.6} ${cy + 0.2}Q${cx - mirror * 0.6} ${lidY} ${cx + w + 0.5} ${cy - 0.3}" fill="none" stroke="${L.lid}" stroke-width="${small ? 2.8 : 1.8}" stroke-linecap="round"/>`;
    // крошечный «хвостик» ресниц у внешнего угла
    if (!small) {
      const ox = mirror > 0 ? cx - w - 0.6 : cx + w + 0.5, oy = mirror > 0 ? cy + 0.2 : cy - 0.3;
      s += `<path d="M${ox} ${oy}l${-mirror * 1.9} -1.5" stroke="${L.lid}" stroke-width="1.4" stroke-linecap="round"/>`;
    }
    return s;
  };
  return one(69.5, 1) + one(90.5, -1);
}

function liveFace(expr: LiveExpression, small: boolean): { brows: string; eyes: string; mouth: string; extra: string } {
  const bw = small ? 4.2 : 3.4;
  const brow = (d: string) => `<path d="${d}" fill="none" stroke="${L.brow}" stroke-width="${bw}" stroke-linecap="round"/>`;
  // открытая улыбка: тёмный рот, верхние зубы, язык; мягкая тень нижней губы
  const grin = (d: string, teethBottom: number, tongueY: number) =>
    `<clipPath id="MID-m"><path d="${d}"/></clipPath>` +
    `<path d="${d}" fill="${L.mouth}"/>` +
    `<g clip-path="url(#MID-m)"><rect x="55" y="80" width="50" height="${teethBottom - 80}" fill="#fff"/>` +
    `<ellipse cx="80" cy="${tongueY}" rx="8.6" ry="4.4" fill="${L.tongue}"/></g>` +
    (small ? '' : `<path d="${d}" fill="none" stroke="${L.lip}" stroke-width="1" opacity=".55"/>`);
  switch (expr) {
    case 'hype': {
      const d = 'M65.5 93Q80 96.4 94.5 93Q93.5 108 80 108.4Q66.5 108 65.5 93z';
      return {
        brows: brow('M63 66Q68 62.4 75 63.4') + brow('M85 63.4Q92 62.4 97 66'),
        eyes: liveEyes(expr, small),
        mouth: grin(d, 97.6, 106.6),
        extra: small ? '' :
          `<path d="M123 40l1.6 4.2 4.2 1.6-4.2 1.6-1.6 4.2-1.6-4.2-4.2-1.6 4.2-1.6z" fill="${L.teal}"/>` +
          `<path d="M36 50l1.1 2.9 2.9 1.1-2.9 1.1-1.1 2.9-1.1-2.9-2.9-1.1 2.9-1.1z" fill="${L.gold}"/>`,
      };
    }
    case 'laugh': {
      const d = 'M63.5 91.5Q80 95.6 96.5 91.5Q95.5 112 80 112Q64.5 112 63.5 91.5z';
      return {
        brows: brow('M63 64.6Q68 60.4 75 61.6') + brow('M85 61.6Q92 60.4 97 64.6'),
        eyes: liveEyes(expr, small),
        mouth: grin(d, 97, 109.5),
        extra: small ? '' :
          `<path d="M31 64l7 3M29.5 74h8M31 84l7-3M129 64l-7 3M130.5 74h-8M129 84l-7-3" stroke="${L.teal}" stroke-width="2.4" stroke-linecap="round"/>` +
          `<path d="M99.6 80q2.4 3.6 0 5.2q-2.4-1.6 0-5.2z" fill="${L.tear}"/>`,
      };
    }
    case 'shocked':
      return {
        brows: brow('M62.5 63Q68 57.6 75.5 60.4') + brow('M84.5 60.4Q92 57.6 97.5 63'),
        eyes: liveEyes(expr, small),
        mouth: `<ellipse cx="80" cy="100.5" rx="${small ? 6.4 : 5.8}" ry="${small ? 7.8 : 7.2}" fill="${L.mouth}"/>` +
          `<path d="M75.6 95.6Q80 94 84.4 95.6" stroke="#fff" stroke-width="2.2" stroke-linecap="round" fill="none"/>` +
          (small ? '' : `<ellipse cx="80" cy="105" rx="3.6" ry="1.8" fill="${L.tongue}" opacity=".85"/>`),
        extra: small ? '' :
          `<path d="M109 52q4 6 0 9q-4-3 0-9z" fill="${L.tear}"/>` +
          `<path d="M38 42l-4-6M44.5 37l-1-7M122 42l4-6M115.5 37l1-7" stroke="${L.gold}" stroke-width="2.4" stroke-linecap="round"/>`,
      };
    case 'smug': {
      const d = 'M67.5 95.5Q82 100.6 95 92.5Q94.5 101.4 83 103.4Q71.5 103.4 67.5 95.5z';
      return {
        brows: brow('M63 68.4Q68 67.4 75 68.4') + brow('M85 64.6Q91.5 59 97 62.4'),
        eyes: liveEyes(expr, small),
        mouth: `<path d="${d}" fill="#fff"/>` +
          (small ? '' : `<path d="M69 97Q82 100.6 94.4 93.6" fill="none" stroke="#e4dad6" stroke-width="1"/><path d="${d}" fill="none" stroke="${L.lip}" stroke-width="1.1" opacity=".7"/>`) +
          `<path d="M66 94.2Q67 96.4 68.6 96" fill="none" stroke="${L.lip}" stroke-width="1.5" stroke-linecap="round"/>`,
        extra: small ? '' : `<path d="M122 46l1.2 3 3 1.2-3 1.2-1.2 3-1.2-3-3-1.2 3-1.2z" fill="${L.gold}"/>`,
      };
    }
  }
}

function liveFigure(expr: LiveExpression, small: boolean, id: string): string {
  const f = liveFace(expr, small);
  const head = 'M56.5 72C56.5 48 66 37.5 80 37.5C94 37.5 103.5 48 103.5 72C103.5 86 101 97 95.5 104C90.5 110 85.5 113 80 113C74.5 113 69.5 110 64.5 104C59 97 56.5 86 56.5 72z';
  const defs = `<defs>` +
    `<linearGradient id="${id}-hd" x1="0" y1=".2" x2="1" y2=".8"><stop offset="0" stop-color="${L.hoodA}"/><stop offset=".5" stop-color="${L.hoodB}"/><stop offset="1" stop-color="${L.hoodC}"/></linearGradient>` +
    `<radialGradient id="${id}-sk" cx=".42" cy=".38" r=".72"><stop offset="0" stop-color="${L.skinLt}"/><stop offset=".62" stop-color="${L.skin}"/><stop offset="1" stop-color="${L.skinSh}"/></radialGradient>` +
    `<linearGradient id="${id}-hr" x1="0" y1="0" x2=".6" y2="1"><stop offset="0" stop-color="${L.hairLt}"/><stop offset=".55" stop-color="${L.hair}"/><stop offset="1" stop-color="${L.hairDk}"/></linearGradient>` +
    `<linearGradient id="${id}-st" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${L.setHi}"/><stop offset="1" stop-color="${L.set}"/></linearGradient>` +
    `<radialGradient id="${id}-ir" cx=".45" cy=".4" r=".65"><stop offset="0" stop-color="${L.irisLt}"/><stop offset=".6" stop-color="${L.iris}"/><stop offset="1" stop-color="${L.irisDk}"/></radialGradient>` +
    `<radialGradient id="${id}-bl"><stop offset="0" stop-color="${L.blush}" stop-opacity=".55"/><stop offset="1" stop-color="${L.blush}" stop-opacity="0"/></radialGradient>` +
    `<clipPath id="${id}-hc"><path d="${head}"/></clipPath>` +
    `</defs>`;
  const cup = (x: number) =>
    `<rect x="${x}" y="63" width="15" height="27" rx="7.5" fill="url(#${id}-st)"/>` +
    `<rect x="${x + 3.5}" y="67" width="8" height="19" rx="4" fill="none" stroke="${L.mint}" stroke-width="${small ? 2.6 : 2}"/>` +
    (small ? '' : `<path d="M${x + 4} 65.5Q${x + 7.5} 64 ${x + 11} 65.5" fill="none" stroke="#fff" stroke-width="1" opacity=".3" stroke-linecap="round"/>`);
  return (
    defs +
    // худи: плечи (бирюза → синий → фиолет), воротник-капюшон, шнурки, пешка на груди
    `<path d="${SHAPE.hood}" fill="url(#${id}-hd)"/>` +
    `<path d="${SHAPE.hoodShade}" fill="${L.hoodDk}" opacity=".28"/>` +
    (small ? '' : `<path d="M18 156Q26 136 50 126" fill="none" stroke="#fff" stroke-width="3" opacity=".18" stroke-linecap="round"/>`) +
    `<path d="${SHAPE.hoodBack}" fill="${L.hoodDk}" opacity=".9"/>` +
    `<path d="${SHAPE.neck}" fill="${L.skinSh}"/>` +
    `<path d="M70 104Q80 117 90 104V98H70z" fill="${L.skinDk}" opacity=".55"/>` +
    `<path d="${SHAPE.collar}" fill="url(#${id}-hd)"/><path d="${SHAPE.collar}" fill="${L.hoodDk}" opacity=".22"/>` +
    `<path d="${SHAPE.collarIn}" fill="${L.hoodDk}" opacity=".45"/>` +
    (small ? '' :
      `<path d="M73.5 133Q72 144 73 155M86.5 133Q88 144 87 155" fill="none" stroke="${L.string}" stroke-width="2" stroke-linecap="round"/>` +
      `<rect x="71.4" y="153" width="3.4" height="5.4" rx="1.4" fill="${L.mint}"/><rect x="85.4" y="153" width="3.4" height="5.4" rx="1.4" fill="${L.mint}"/>` +
      `<circle cx="73.5" cy="132.4" r="1.4" fill="${L.hoodDk}"/><circle cx="86.5" cy="132.4" r="1.4" fill="${L.hoodDk}"/>` +
      `<g fill="#fff" opacity=".92">${SHAPE.pawn}</g>`) +
    // волосы сзади, вихры над гарнитурой
    `<path d="${SHAPE.tufts}" fill="${L.hair}"/>` +
    `<path d="${SHAPE.hairBack}" fill="url(#${id}-hr)"/>` +
    (small ? '' : `<path d="${SHAPE.topHi}" fill="none" stroke="${L.hairLt}" stroke-width="2" stroke-linecap="round" opacity=".9"/>`) +
    // голова: мягкий градиент, тень справа по скуле, тень чёлки на лбу
    `<path d="${head}" fill="url(#${id}-sk)"/>` +
    `<g clip-path="url(#${id}-hc)">` +
    `<path d="M103.5 70C103.5 86 101 97 95.5 104C90.5 110 85.5 113 80 113C89 108.4 97.4 97 99.6 82z" fill="${L.skinSh}" opacity=".6"/>` +
    `<path d="${SHAPE.fringe}" fill="${L.skinDk}" opacity=".45" transform="translate(1.2 3)"/>` +
    `</g>` +
    // румянец + веснушки
    `<ellipse cx="64.5" cy="88" rx="6.4" ry="4" fill="url(#${id}-bl)"/><ellipse cx="95.5" cy="88" rx="6.4" ry="4" fill="url(#${id}-bl)"/>` +
    (small ? freckles([[66, 84.6, 0.9], [94, 84.6, 0.9], [76.5, 82.4, 0.75], [83.5, 82.4, 0.75]], L.freckle, 0.8)
      : freckles([[64, 84.6, 0.75], [67.6, 85.8, 0.85], [65.4, 88, 0.6], [70.6, 84, 0.55], [92.4, 84, 0.55], [96, 84.6, 0.75], [92.4, 85.8, 0.85], [94.6, 88, 0.6], [76.2, 81.8, 0.6], [78.4, 83.4, 0.5], [83.8, 81.8, 0.6], [81.6, 83.4, 0.5]], L.freckle)) +
    // нос: мягкая тень сбоку и блик на кончике
    `<path d="M81 76.5Q85 85 83.8 88.4Q81.8 90.6 77.6 89.6Q80.8 88.2 81.4 85z" fill="${L.skinDk}" opacity="${small ? 0.8 : 0.6}"/>` +
    (small ? '' : `<ellipse cx="79.6" cy="86.6" rx="1.7" ry="1.2" fill="${L.skinLt}" opacity=".8"/>`) +
    f.eyes.replace(/MID/g, id) + f.brows + f.mouth.replace(/MID/g, id) +
    // чёлка набок
    `<path d="${SHAPE.fringe}" fill="url(#${id}-hr)"/>` +
    (small ? '' : `<path d="${SHAPE.hairHi}" fill="none" stroke="${L.hairLt}" stroke-width="2.2" stroke-linecap="round" opacity=".85"/>`) +
    // гарнитура: дуга, чашки с мятными кольцами, микрофон на штанге
    `<path d="${SHAPE.band}" fill="none" stroke="url(#${id}-st)" stroke-width="${small ? 6.4 : 5.6}" stroke-linecap="round"/>` +
    (small ? '' : `<path d="M57 44C60 33 68 27.4 80 26.6" fill="none" stroke="#fff" stroke-width="1.2" opacity=".22" stroke-linecap="round"/>`) +
    cup(43.5) + cup(101.5) +
    `<path d="M50.5 87Q51.5 101.5 62.5 103.6" fill="none" stroke="${L.set}" stroke-width="${small ? 3.6 : 3}" stroke-linecap="round"/>` +
    `<ellipse cx="64.4" cy="103.6" rx="${small ? 4 : 3.5}" ry="${small ? 3.4 : 3}" fill="url(#${id}-st)"/>` +
    (small ? '' : `<circle cx="65.2" cy="102.6" r=".9" fill="${L.red}"/>`) +
    f.extra
  );
}

// =====================================================================================================
// CORRUPT: тот же персонаж, «аналоговая плёнка». Лицо вытянуто и сдвинуто, улыбка слишком широкая,
// глаза — самая реалистичная часть: градиентные белки, волокнистая радужка, прожилки, влажные блики.
// =====================================================================================================

interface EyeSpec { cx: number; cy: number; w: number; h: number; iris: number; pupil: number; lid: number; inner: 1 | -1; veins: number; seed: number }

/** реалистичный глаз. inner = направление к переносице (+1 — внутренний угол справа). */
function realEye(id: string, k: number, e: EyeSpec, look: { x: number; y: number }, small: boolean): { defs: string; under: string; eye: string } {
  const { cx, cy, w, h } = e;
  const x0 = cx - w, x1 = cx + w;
  const shape = `M${x0} ${cy + 0.6}C${f1(x0 + w * 0.45)} ${f1(cy - h * 1.34)} ${f1(x1 - w * 0.5)} ${f1(cy - h * 1.4)} ${x1} ${cy - 0.4}C${f1(x1 - w * 0.45)} ${f1(cy + h * 1.04)} ${f1(x0 + w * 0.5)} ${f1(cy + h * 1.1)} ${x0} ${cy + 0.6}z`;
  const upper = `M${x0 - 0.4} ${cy + 0.6}C${f1(x0 + w * 0.45)} ${f1(cy - h * 1.34)} ${f1(x1 - w * 0.5)} ${f1(cy - h * 1.4)} ${x1 + 0.4} ${cy - 0.4}`;
  const lower = `M${x1} ${cy - 0.4}C${f1(x1 - w * 0.45)} ${f1(cy + h * 1.04)} ${f1(x0 + w * 0.5)} ${f1(cy + h * 1.1)} ${x0} ${cy + 0.6}`;
  const r = rng(e.seed);
  const cid = `${id}-e${k}`;
  const defs = `<clipPath id="${cid}"><path d="${shape}"/></clipPath>`;

  // --- прожилки: от углов к радужке, ветвятся, тоньше к концу
  let veins = '';
  const corners: [number, number, number][] = [[x0 + 0.3, cy + 0.4, 1], [x1 - 0.3, cy - 0.3, -1]];
  for (const [vx, vy, dir] of corners) {
    const n = e.veins + (dir === e.inner * -1 ? 0 : 2);     // у внутреннего угла (к носу) прожилок больше
    for (let i = 0; i < n; i++) {
      let x = vx, y = vy + (r() - 0.5) * h * 1.3;
      let ang = (r() - 0.5) * 1.1;
      const len = w * (0.3 + r() * 0.42);
      const steps = 5;
      let d = `M${f1(x)} ${f1(y)}`;
      const pts: [number, number][] = [];
      for (let s = 0; s < steps; s++) {
        ang += (r() - 0.5) * 0.9;
        const nx = x + dir * Math.cos(ang) * (len / steps), ny = y + Math.sin(ang) * (len / steps) * 0.9;
        d += `Q${f1((x + nx) / 2 + (r() - 0.5) * 0.8)} ${f1((y + ny) / 2 + (r() - 0.5) * 0.8)} ${f1(nx)} ${f1(ny)}`;
        x = nx; y = ny; pts.push([x, y]);
      }
      const col = r() > 0.4 ? '#a8323b' : '#c4555a';
      veins += `<path d="${d}" fill="none" stroke="${col}" stroke-width="${f1(0.28 + r() * 0.26)}" stroke-linecap="round" opacity="${f1(0.45 + r() * 0.35)}"/>`;
      // 1–2 веточки
      const nb = 1 + Math.floor(r() * 2);
      for (let b = 0; b < nb; b++) {
        const [bx, by] = pts[1 + Math.floor(r() * 3)];
        const ba = ang + (r() > 0.5 ? 1 : -1) * (0.6 + r() * 0.6);
        const bl = len * (0.2 + r() * 0.25);
        const ex = bx + dir * Math.cos(ba) * bl, ey = by + Math.sin(ba) * bl;
        veins += `<path d="M${f1(bx)} ${f1(by)}Q${f1((bx + ex) / 2 + (r() - 0.5))} ${f1((by + ey) / 2 + (r() - 0.5))} ${f1(ex)} ${f1(ey)}" fill="none" stroke="#b03a42" stroke-width="${f1(0.16 + r() * 0.12)}" stroke-linecap="round" opacity="${f1(0.4 + r() * 0.3)}"/>`;
      }
    }
  }

  // --- радужка
  const R = e.iris, P = e.pupil;
  let fib = '';
  if (!small) {
    const nF = 72;
    for (let i = 0; i < nF; i++) {
      const a = (i / nF) * Math.PI * 2 + (r() - 0.5) * 0.08;
      const ra = P + 0.25 + r() * 0.5, rb = R * (0.62 + r() * 0.32);
      const bend = (r() - 0.5) * 0.18;
      const ax = cx + Math.cos(a) * ra, ay = cy + Math.sin(a) * ra;
      const bx = cx + Math.cos(a + bend) * rb, by = cy + Math.sin(a + bend) * rb;
      const light = i % 3 !== 0;
      fib += `<path d="M${f1(ax)} ${f1(ay)}L${f1(bx)} ${f1(by)}" stroke="${light ? '#e9dfbf' : '#1f2523'}" stroke-width="${f1(light ? 0.14 + r() * 0.14 : 0.2 + r() * 0.16)}" opacity="${f1(light ? 0.22 + r() * 0.3 : 0.25 + r() * 0.25)}"/>`;
    }
    // крипты — тёмные «ямки» в средней зоне
    for (let i = 0; i < 9; i++) {
      const a = r() * Math.PI * 2, rr = R * (0.5 + r() * 0.3);
      fib += `<ellipse cx="${f1(cx + Math.cos(a) * rr)}" cy="${f1(cy + Math.sin(a) * rr)}" rx="${f1(0.35 + r() * 0.35)}" ry="${f1(0.18 + r() * 0.12)}" transform="rotate(${f1((a * 180) / Math.PI)} ${f1(cx + Math.cos(a) * rr)} ${f1(cy + Math.sin(a) * rr)})" fill="#1c2220" opacity=".45"/>`;
    }
    // воротничок — неровное светлое кольцо вокруг зрачка
    let col = '';
    for (let i = 0; i <= 28; i++) {
      const a = (i / 28) * Math.PI * 2, rr = R * 0.4 + (r() - 0.5) * 0.45;
      col += (i ? 'L' : 'M') + f1(cx + Math.cos(a) * rr) + ' ' + f1(cy + Math.sin(a) * rr);
    }
    fib += `<path d="${col}z" fill="none" stroke="#d9be7e" stroke-width=".45" opacity=".55"/>`;
  }
  const lx = f1(look.x), ly = f1(look.y);
  const mx = f1(w * 0.42), my = f1(h * 0.3);
  const iris =
    `<g class="khod-st-look" style="transition:transform 220ms cubic-bezier(.3,.7,.2,1);transform:translate(calc(var(--khod-look-x, ${lx}) * ${mx}px), calc(var(--khod-look-y, ${ly}) * ${my}px))">` +
    `<circle cx="${cx}" cy="${cy}" r="${R}" fill="url(#${id}-ir)"/>` + fib +
    `<circle cx="${cx}" cy="${cy}" r="${f1(R - 0.35)}" fill="none" stroke="#0f1314" stroke-width="${f1(R * 0.16)}" opacity=".85"/>` +
    `<circle cx="${cx}" cy="${cy}" r="${P}" fill="#030303"/>` +
    `</g>`;

  // --- веко: тень сверху, мягкая «окклюзия» по краю, влажная линия снизу, блики роговицы
  const lidShade = `<rect x="${x0}" y="${f1(cy - h * 1.2)}" width="${f1(w * 2)}" height="${f1(h * 2.4)}" fill="url(#${id}-ls)" opacity="${f1(0.75 + e.lid * 0.25)}"/>`;
  const occl = small ? '' : `<path d="${shape}" fill="none" stroke="#3a2624" stroke-width="2.4" opacity=".55" filter="url(#${id}-soft)"/>`;
  const lidDrop = e.lid > 0 ? `<path d="M${x0 - 1} ${cy - h * 1.6}H${x1 + 1}V${f1(cy - h + e.lid * h * 0.9)}Q${cx} ${f1(cy - h * 0.6 + e.lid * h * 0.9)} ${x0 - 1} ${f1(cy - h + e.lid * h * 0.9)}z" fill="${C.skinSh}"/>` : '';
  const hx = cx - R * 0.42, hy = cy - R * 0.5;
  const glints =
    `<ellipse cx="${f1(hx)}" cy="${f1(hy)}" rx="${f1(R * 0.5)}" ry="${f1(R * 0.36)}" fill="#fff" opacity=".28" filter="url(#${id}-soft)"/>` +
    `<rect x="${f1(hx - R * 0.2)}" y="${f1(hy - R * 0.15)}" width="${f1(R * 0.36)}" height="${f1(R * 0.28)}" rx=".25" transform="rotate(-10 ${f1(hx)} ${f1(hy)})" fill="#fff" opacity=".95"/>` +
    `<circle cx="${f1(cx + R * 0.48)}" cy="${f1(cy + R * 0.42)}" r="${f1(R * 0.07 + 0.12)}" fill="#fff" opacity=".7"/>`;
  const wet = small ? '' : `<path d="${lower}" fill="none" stroke="#fff" stroke-width=".55" opacity=".42" transform="translate(0 -0.7)"/>`;
  const caruncle = `<ellipse cx="${f1(e.inner > 0 ? x1 - 1.3 : x0 + 1.3)}" cy="${cy + 0.2}" rx="1.6" ry="1.3" fill="#a98582" opacity=".9"/>`;

  // под глазом и над ним — тени глазницы, складка века, мешки (вне клипа)
  const under = small ? `<ellipse cx="${cx}" cy="${cy}" rx="${w + 3}" ry="${h + 4}" fill="#3b3537" opacity=".6"/>` :
    `<ellipse cx="${cx}" cy="${cy - 0.5}" rx="${w + 3.4}" ry="${h + 4.6}" fill="#3b3438" opacity=".55" filter="url(#${id}-blur)"/>` +
    `<path d="M${x0 + 1} ${f1(cy - h * 1.15 - 2.2)}Q${cx} ${f1(cy - h * 1.6 - 3.2)} ${x1 - 1} ${f1(cy - h * 1.15 - 2.6)}" fill="none" stroke="#5e5650" stroke-width=".8" opacity=".8"/>` +
    `<path d="M${x0 + 2} ${f1(cy + h * 0.95 + 2)}Q${cx} ${f1(cy + h * 1.35 + 3.2)} ${x1 - 2} ${f1(cy + h * 0.95 + 1.6)}" fill="none" stroke="#5d5554" stroke-width=".9" opacity=".75"/>` +
    `<path d="M${x0 + 3} ${f1(cy + h * 0.95 + 4.4)}Q${cx} ${f1(cy + h * 1.35 + 5.6)} ${x1 - 3} ${f1(cy + h * 0.95 + 4)}" fill="none" stroke="#6a6260" stroke-width=".6" opacity=".5"/>`;

  let lashes = '';
  if (!small) {
    for (let i = 1; i < 14; i++) {
      const t = i / 14;
      // точка на верхнем веке (кубическая Безье)
      const bz = (p0: number, p1: number, p2: number, p3: number) => (1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t * t * p2 + t ** 3 * p3;
      const px = bz(x0, x0 + w * 0.45, x1 - w * 0.5, x1), py = bz(cy + 0.6, cy - h * 1.34, cy - h * 1.4, cy - 0.4);
      const out = (t - 0.5) * 1.4;
      lashes += `<path d="M${f1(px)} ${f1(py)}q${f1(out * 0.6)} -1 ${f1(out * 1.2 + (r() - 0.5) * 0.3)} -${f1(0.7 + r() * 1.1)}" fill="none" stroke="#17110f" stroke-width="${f1(0.18 + r() * 0.16)}" opacity="${f1(0.45 + r() * 0.3)}" stroke-linecap="round"/>`;
    }
  }

  const eye =
    `<g clip-path="url(#${cid})">` +
    `<path d="${shape}" fill="url(#${id}-sc)"/>` + veins + caruncle + iris + lidShade + occl + lidDrop + glints + wet +
    `</g>` +
    (small ? `<path d="${upper}" fill="none" stroke="#1b1413" stroke-width="1.8" stroke-linecap="round"/>`
      : `<path d="${upper}" fill="none" stroke="#2a1b19" stroke-width="2" stroke-linecap="round" opacity=".7" filter="url(#${id}-soft)"/>` +
        `<path d="${upper}" fill="none" stroke="#160f0e" stroke-width=".55" stroke-linecap="round"/>`) + lashes +
    `<path d="${lower}" fill="none" stroke="#4d3d3a" stroke-width="${small ? 1 : 0.7}" opacity=".9"/>`;
  return { defs, under, eye };
}

function corruptSpec(expr: CorruptExpression): { L: EyeSpec; R: EyeSpec; brows: string; mouthBottom: number; mouthTop: number } {
  // глаза намеренно асимметричны: левый ниже и дальше от носа
  const base = (cx: number, cy: number, inner: 1 | -1, seed: number): EyeSpec => ({ cx, cy, w: 10, h: 6.1, iris: 5.6, pupil: 1.1, lid: 0, inner, veins: 4, seed });
  const l = base(67, 76.5, 1, 11), r = base(94, 73.2, -1, 29);
  const thin = (d: string) => `<path d="${d}" fill="none" stroke="${C.hair}" stroke-width="1.6" stroke-linecap="round" opacity=".8"/>`;
  switch (expr) {
    case 'stare':
      return { L: l, R: r, brows: thin('M57.5 62Q66 57.5 76 61') + thin('M84.5 58.5Q93 54 103 57.5'), mouthTop: 100, mouthBottom: 121 };
    case 'wide':
      for (const e of [l, r]) { e.h = 7.6; e.iris = 4.5; e.pupil = 0.8; e.veins = 6; }
      return { L: l, R: r, brows: thin('M57.5 58Q66 52.5 76 56.5') + thin('M84.5 54Q93 49 103 53'), mouthTop: 101, mouthBottom: 138 };
    case 'tilt':
      for (const e of [l, r]) { e.h = 5.2; e.pupil = 1.25; e.lid = 0.18; }
      return { L: l, R: r, brows: thin('M57.5 64Q66 61 76 62.5') + thin('M84.5 56Q93 51.5 103 55.5'), mouthTop: 99, mouthBottom: 119 };
  }
}

/** слишком широкая неподвижная улыбка: углы у краёв лица, два ряда узких зубов */
function corruptMouth(id: string, top: number, bottom: number, small: boolean): string {
  const x0 = 56.5, x1 = 104.5, cyc = 90.5;      // углы рта задраны вверх и почти касаются чашек гарнитуры
  const topY = (t: number) => cyc + 2 * (top - cyc) * t * (1 - t);
  const botY = (t: number) => cyc + 2 * (bottom - cyc) * t * (1 - t);
  const d = `M${x0} ${cyc}Q80 ${top} ${x1} ${cyc}Q80 ${bottom} ${x0} ${cyc}z`;
  const n = small ? 9 : 15;
  let teeth = '';
  for (let i = 0; i < n; i++) {
    const t0 = (i + 0.08) / n, t1 = (i + 0.92) / n, tm = (t0 + t1) / 2;
    const xa = x0 + (x1 - x0) * t0, xb = x0 + (x1 - x0) * t1;
    const yt = topY(tm), ub = yt + 4.6 + 2.6 * Math.sin(Math.PI * tm);   // верхние зубы длиннее в центре
    teeth += `<path d="M${f1(xa)} ${f1(yt - 2)}V${f1(ub - 0.8)}Q${f1((xa + xb) / 2)} ${f1(ub + 0.5)} ${f1(xb)} ${f1(ub - 0.8)}V${f1(yt - 2)}z" fill="${C.teeth}"/>`;
    const yb = botY(tm), lt = yb - 3.8 - 1.8 * Math.sin(Math.PI * tm);
    teeth += `<path d="M${f1(xa + 0.3)} ${f1(yb + 2)}V${f1(lt + 0.8)}Q${f1((xa + xb) / 2)} ${f1(lt - 0.4)} ${f1(xb - 0.3)} ${f1(lt + 0.8)}V${f1(yb + 2)}z" fill="${C.teethSh}"/>`;
  }
  return (
    `<clipPath id="${id}-mc"><path d="${d}"/></clipPath>` +
    `<path d="${d}" fill="${C.mouth}"/>` +
    `<g clip-path="url(#${id}-mc)">${teeth}` +
    (small ? '' : `<path d="${d}" fill="none" stroke="#000" stroke-width="3" opacity=".55" filter="url(#${id}-soft)"/>`) + `</g>` +
    `<path d="M${x0} ${cyc}Q80 ${top} ${x1} ${cyc}" fill="none" stroke="${C.skinDk}" stroke-width="${small ? 1.8 : 1.1}"/>` +
    `<path d="M${x1} ${cyc}Q80 ${bottom} ${x0} ${cyc}" fill="none" stroke="${C.skinDk}" stroke-width="${small ? 1.4 : 0.8}"/>` +
    // щёки подтянуты вверх, складки у углов
    (small ? '' :
      `<path d="M57 86.5Q61 82.5 67 84.5M103.5 86.5Q99.5 82.5 93.5 84.5" fill="none" stroke="${C.skinDk}" stroke-width=".9" opacity=".75"/>` +
      `<path d="M55.5 91.5Q55 99 59 104.5M105.5 91.5Q106 99 102 104.5" fill="none" stroke="${C.skinDk}" stroke-width=".8" opacity=".6"/>`)
  );
}

function corruptFigure(expr: CorruptExpression, small: boolean, id: string, look: { x: number; y: number }): { defs: string; body: string; head: string; eyes: string } {
  const sp = corruptSpec(expr);
  const eL = realEye(id, 0, sp.L, look, small), eR = realEye(id, 1, sp.R, look, small);
  // та же геометрия, что у 'live' (SHAPE): копна, чёлка, гарнитура, худи со шнурками и пешкой — только обесцвечено
  const face = 'M57 70C57 46 66 36.5 80 36.5C94 36.5 103 46 103 70C103 89 101.5 105 96.5 115C91.5 125 86 130.5 80 130.5C74 130.5 68.5 125 63.5 115C58.5 105 57 89 57 70z';
  const defs =
    `<linearGradient id="${id}-hd" x1="0" y1=".2" x2="1" y2=".8"><stop offset="0" stop-color="${C.hoodA}"/><stop offset=".5" stop-color="${C.hoodB}"/><stop offset="1" stop-color="${C.hoodC}"/></linearGradient>` +
    `<radialGradient id="${id}-sk" cx=".45" cy=".36" r=".75"><stop offset="0" stop-color="${C.skinLt}"/><stop offset=".6" stop-color="${C.skin}"/><stop offset="1" stop-color="${C.skinSh}"/></radialGradient>` +
    `<linearGradient id="${id}-hr" x1="0" y1="0" x2=".6" y2="1"><stop offset="0" stop-color="${C.hairLt}"/><stop offset=".55" stop-color="${C.hair}"/><stop offset="1" stop-color="${C.hairDk}"/></linearGradient>` +
    `<clipPath id="${id}-fc"><path d="${face}"/></clipPath>` +
    eL.defs + eR.defs;
  const edge = small ? '' : ` stroke="${C.ink}" stroke-width=".9" stroke-opacity=".6"`;
  const body =
    `<g transform="translate(0 3)">` +
    `<path d="${SHAPE.hood}" fill="url(#${id}-hd)"/>` +
    `<path d="${SHAPE.hoodShade}" fill="${C.hoodDk}" opacity=".45"/>` +
    `<path d="${SHAPE.hoodBack}" fill="${C.hoodDk}"/>` +
    `<path d="${SHAPE.collar}" fill="url(#${id}-hd)"/><path d="${SHAPE.collar}" fill="${C.hoodDk}" opacity=".35"/>` +
    `<path d="${SHAPE.collarIn}" fill="${C.hoodDk}" opacity=".7"/>` +
    (small ? '' :
      // шнурки разной длины, один перекручен; пешка на груди выцвела и перевёрнута
      `<path d="M73.5 133Q72.4 146 73.6 162M86.5 133Q88.6 140 91 150" fill="none" stroke="${C.string}" stroke-width="2" stroke-linecap="round"/>` +
      `<g fill="#8a857c" opacity=".55" transform="rotate(180 117 146)">${SHAPE.pawn}</g>`) +
    `</g>`;
  const head =
    // лицо вытянуто вниз (подбородок «стекает» на воротник), рябь плёнки
    `<g filter="url(#${id}-warp)">` +
    `<path d="${SHAPE.tufts}" fill="${C.hair}"/>` +
    `<path d="${SHAPE.hairBack}" fill="url(#${id}-hr)"/>` +
    `<path d="${face}" fill="url(#${id}-sk)"${edge}/>` +
    `<g clip-path="url(#${id}-fc)">` +
    `<path d="${SHAPE.fringe}" fill="${C.skinDk}" opacity=".55" transform="translate(1.2 3.4)"/>` +
    (small ? '' :
      `<ellipse cx="62" cy="98" rx="5" ry="12" fill="${C.skinDk}" opacity=".35" filter="url(#${id}-blur)"/><ellipse cx="98" cy="98" rx="5" ry="12" fill="${C.skinDk}" opacity=".35" filter="url(#${id}-blur)"/>` +
      `<ellipse cx="80" cy="124" rx="9" ry="4" fill="${C.skinDk}" opacity=".3" filter="url(#${id}-blur)"/>`) +
    `</g>` +
    // те же веснушки — теперь как пыль на плёнке
    (small ? '' : freckles([[71.5, 89, 0.7], [74.6, 90.4, 0.8], [72.4, 92.4, 0.55], [88.4, 88.4, 0.7], [85.6, 89.8, 0.8], [87.8, 91.8, 0.55], [77.6, 87, 0.5], [83.2, 86.6, 0.5]], C.freckle, 0.85)) +
    // нос — длинный и тонкий
    `<path d="M80.5 80L82.6 94.5Q81.6 96.6 78.6 95.8" fill="none" stroke="${C.skinDk}" stroke-width="${small ? 2.2 : 1.3}" stroke-linecap="round"/>` +
    (small ? '' : `<ellipse cx="77.4" cy="95.4" rx=".9" ry=".55" fill="#2a2523"/><ellipse cx="82.8" cy="95.6" rx=".9" ry=".55" fill="#2a2523"/>`) +
    corruptMouth(id, sp.mouthTop, sp.mouthBottom, small) +
    sp.brows +
    // та же чёлка набок, тусклая, слипшаяся
    `<path d="${SHAPE.fringe}" fill="url(#${id}-hr)"/>` +
    (small ? '' : `<path d="${SHAPE.hairHi}" fill="none" stroke="${C.hairLt}" stroke-width="1.6" stroke-linecap="round" opacity=".55"/>`) +
    // гарнитура сползла; штанга микрофона безвольно висит
    `<g transform="rotate(-4 80 50) translate(0 1.5)">` +
    `<path d="${SHAPE.band}" fill="none" stroke="${C.setHi}" stroke-width="${small ? 6 : 5.4}" stroke-linecap="round"/>` +
    `<rect x="43.5" y="63" width="15" height="27" rx="7.5" fill="${C.set}"/><rect x="101.5" y="63" width="15" height="27" rx="7.5" fill="${C.set}"/>` +
    `<rect x="47" y="67" width="8" height="19" rx="4" fill="none" stroke="${C.mint}" stroke-width="1.6"/><rect x="105" y="67" width="8" height="19" rx="4" fill="none" stroke="${C.mint}" stroke-width="1.6"/>` +
    `<path d="M50.5 87Q46.5 104 54.5 117" fill="none" stroke="${C.setHi}" stroke-width="${small ? 2.8 : 2.4}" stroke-linecap="round"/>` +
    `<ellipse cx="55.5" cy="119" rx="3.4" ry="2.9" fill="${C.set}"/>` +
    `</g>` +
    `</g>` + eL.under + eR.under;
  // глаза — НЕ искажены фильтром и лежат ПОВЕРХ строк развёртки и зерна: чёткие и «настоящие» в сломанной картинке
  const eyes = eL.eye + eR.eye;
  return { defs, body, head, eyes };
}

// =====================================================================================================
// Публичная функция
// =====================================================================================================

/**
 * Портрет стримера. viewBox 0 0 160 160 (small: 32 18 96 96; crop 'eyes': 52 61 57 25).
 * live — плоская иллюстрация в стиле приложения; corrupt — та же фигура, аналоговое искажение.
 */
export function streamerPortrait(state: StreamerState, expr?: StreamerExpression, opts: StreamerOpts = {}): string {
  const small = !!opts.small;
  const n = opts.uid ?? String(++uid);
  if (state === 'live') {
    const e = (LIVE_EXPRESSIONS as string[]).includes(expr as string) ? (expr as LiveExpression) : 'hype';
    const id = `khod-st-l${small ? 's' : 'l'}-${n}`;
    const vb = small ? '32 18 96 96' : '0 0 160 160';
    // светлый круг (как у вектор-аватара) с лёгким холодным градиентом к краю
    const tileGrad = `<radialGradient id="${id}-tg" cx=".5" cy=".42" r=".62"><stop offset=".55" stop-color="${L.tile}"/><stop offset="1" stop-color="${L.tileEdge}"/></radialGradient>`;
    const tile = small
      ? `<rect x="32" y="18" width="96" height="96" rx="48" fill="url(#${id}-tg)"/>`
      : `<circle cx="80" cy="80" r="78" fill="url(#${id}-tg)"/>`;
    const clip = tileGrad + (small
      ? `<clipPath id="${id}-c"><rect x="32" y="18" width="96" height="96" rx="48"/></clipPath>`
      : `<clipPath id="${id}-c"><circle cx="80" cy="80" r="78"/></clipPath>`);
    const rim = small
      ? `<rect x="33.5" y="19.5" width="93" height="93" rx="46.5" fill="none" stroke="${L.rim}" stroke-width="3"/>`
      : `<circle cx="80" cy="80" r="77" fill="none" stroke="${L.rim}" stroke-width="2.5"/>`;
    const badges = small || opts.badges === false ? (small ? `<circle cx="44" cy="30" r="6" fill="${L.red}" stroke="${L.tileDk}" stroke-width="2.4"/>` : '') : liveBadges(opts.viewers ?? '12,4K', false);
    if (opts.bare)
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160" role="img" aria-label="${BOSS_NAME} (иллюстрация)">${liveFigure(e, false, id)}</svg>`;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" role="img" aria-label="${BOSS_NAME} (иллюстрация)">` +
      `<defs>${clip}</defs>${tile}<g clip-path="url(#${id}-c)">${liveFigure(e, small, id)}</g>${rim}${badges}</svg>`;
  }

  // ----- corrupt -----
  const e = (CORRUPT_EXPRESSIONS as string[]).includes(expr as string) ? (expr as CorruptExpression) : 'stare';
  const crop = opts.crop === 'eyes';
  const id = `khod-st-c${crop ? 'e' : small ? 's' : 'l'}-${n}`;
  const seed = opts.seed ?? 0;
  const look = opts.look ?? { x: 0, y: 0 };
  const fig = corruptFigure(e, small, id, look);
  const vb = crop ? '52 61 57 25' : small ? '32 18 96 96' : '0 0 160 160';
  const turb = (seed * 7 + 3) % 97;
  const defs =
    `<clipPath id="${id}-c">${crop ? '<rect x="52" y="61" width="57" height="25"/>' : small ? '<rect x="32" y="18" width="96" height="96" rx="48"/>' : '<circle cx="80" cy="80" r="78"/>'}</clipPath>` +
    // склера: тёплый центр → серо-розовые края
    `<radialGradient id="${id}-sc" cx=".5" cy=".55" r=".62"><stop offset="0" stop-color="#efe9de"/><stop offset=".45" stop-color="#e2dacb"/><stop offset=".78" stop-color="#c4ad9e"/><stop offset="1" stop-color="#97776d"/></radialGradient>` +
    // радужка: янтарь у зрачка → серо-зелёная → тёмное лимбальное кольцо
    `<radialGradient id="${id}-ir"><stop offset="0" stop-color="#3a2a14"/><stop offset=".2" stop-color="#9c7a3f"/><stop offset=".38" stop-color="#8e8763"/><stop offset=".66" stop-color="#6c8582"/><stop offset=".86" stop-color="#4a5d5e"/><stop offset="1" stop-color="#1b2224"/></radialGradient>` +
    `<linearGradient id="${id}-ls" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1a0f0e" stop-opacity=".85"/><stop offset=".34" stop-color="#1a0f0e" stop-opacity=".28"/><stop offset=".5" stop-color="#1a0f0e" stop-opacity="0"/><stop offset=".9" stop-color="#1a0f0e" stop-opacity="0"/><stop offset="1" stop-color="#1a0f0e" stop-opacity=".25"/></linearGradient>` +
    `<filter id="${id}-soft" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation=".7"/></filter>` +
    `<filter id="${id}-blur" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="2.2"/></filter>` +
    // «плывущая плёнка»: горизонтальная рябь лица
    `<filter id="${id}-warp" x="-10%" y="-10%" width="120%" height="120%"><feTurbulence type="turbulence" baseFrequency="0.004 0.11" numOctaves="1" seed="${turb}" result="t"/><feDisplacementMap in="SourceGraphic" in2="t" scale="${small ? 1.6 : 2.2}" xChannelSelector="R" yChannelSelector="G"/></filter>` +
    // расхождение каналов RGB
    `<filter id="${id}-rgb" x="-5%" y="-5%" width="110%" height="110%" color-interpolation-filters="sRGB">` +
    `<feColorMatrix in="SourceGraphic" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="r"/><feOffset in="r" dx="1.3" result="r2"/>` +
    `<feColorMatrix in="SourceGraphic" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="g"/>` +
    `<feColorMatrix in="SourceGraphic" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="b"/><feOffset in="b" dx="-1.3" result="b2"/>` +
    `<feBlend in="r2" in2="g" mode="screen" result="rg"/><feBlend in="rg" in2="b2" mode="screen"/></filter>` +
    `<filter id="${id}-grain" x="0" y="0" width="100%" height="100%" filterUnits="objectBoundingBox"><feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="2" seed="${(seed % 50) + 1}" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/><feComponentTransfer><feFuncA type="table" tableValues="0 .9"/></feComponentTransfer></filter>` +
    `<pattern id="${id}-scan" width="6" height="2.6" patternUnits="userSpaceOnUse"><rect width="6" height=".9" fill="#000" opacity=".13"/></pattern>` +
    `<radialGradient id="${id}-vig" cx=".5" cy=".46" r=".6"><stop offset=".66" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".55"/></radialGradient>` +
    fig.defs;

  const headTf = e === 'tilt' ? ` transform="rotate(-17 80 116) translate(2 2)"` : '';
  const scene =
    `<g id="${id}-all">` +
    (opts.bare ? '' : `<rect x="0" y="0" width="160" height="160" fill="${C.tile}"/><ellipse cx="84" cy="74" rx="50" ry="58" fill="${C.spot}"/>`) +
    `<g filter="url(#${id}-rgb)">${fig.body}</g>` +
    `<g${headTf}>${fig.head}` +
    // развёртка и зерно — под глазами (в системе координат головы, с запасом по краям)
    `<rect x="-40" y="-40" width="240" height="240" fill="url(#${id}-scan)"/>` +
    (small ? '' : `<rect x="-40" y="-40" width="240" height="240" filter="url(#${id}-grain)" opacity=".22" style="mix-blend-mode:overlay"/>`) +
    fig.eyes + `</g>` +
    `</g>`;

  // глитч-полосы: копия кадра, сдвинутая по горизонтали внутри узкой полосы
  let slices = '';
  if (opts.glitch !== false && !crop) {
    const r = rng(1000 + seed * 13 + e.length);
    const bands = e === 'wide' ? [[36, 3.5], [74, 1.6], [104, 4.5]] : e === 'tilt' ? [[48, 2.5], [96, 5]] : [[41, 2.6], [101, 3.6], [128, 6]];
    bands.forEach(([y0, hgt], i) => {
      const y = y0 + (r() - 0.5) * 10, dx = (r() > 0.5 ? 1 : -1) * (3 + r() * 5);
      slices += `<clipPath id="${id}-s${i}"><rect x="0" y="${f1(y)}" width="160" height="${f1(hgt)}"/></clipPath>` +
        `<g clip-path="url(#${id}-s${i})"><rect x="0" y="${f1(y)}" width="160" height="${f1(hgt)}" fill="#000"/><use href="#${id}-all" x="${f1(dx)}" opacity=".92"/></g>`;
    });
  }
  const over = `<rect x="0" y="0" width="160" height="160" fill="url(#${id}-vig)"/>`;
  if (opts.bare)
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160" role="img" aria-label="${BOSS_NAME} (искажённое изображение)">` +
      `<defs>${defs}</defs>${scene}${slices}</svg>`;
  const rim = crop ? '' : small
    ? `<rect x="33.5" y="19.5" width="93" height="93" rx="46.5" fill="none" stroke="${C.rim}" stroke-width="3"/>`
    : `<circle cx="80" cy="80" r="77" fill="none" stroke="${C.rim}" stroke-width="2.5"/>`;
  const badges = crop ? '' : small
    ? `<circle cx="44" cy="30" r="6" fill="${C.red}" stroke="${C.tile}" stroke-width="2.4"/>`
    : opts.badges === false ? '' : liveBadges(opts.viewers ?? '1', true);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" role="img" aria-label="${BOSS_NAME} (искажённое изображение)"${crop ? ' preserveAspectRatio="xMidYMid slice"' : ''}>` +
    `<defs>${defs}</defs><g clip-path="url(#${id}-c)">${scene}${slices}${over}</g>${rim}${badges}</svg>`;
}

function liveBadges(viewers: string, corrupt: boolean): string {
  const red = corrupt ? C.red : L.red, ink = corrupt ? '#8d8580' : '#fff', dot = corrupt ? '#7a1d24' : '#fff';
  const vw = 22 + viewers.length * 5.6;
  return `<g font-family="Onest, system-ui, sans-serif" font-weight="800">` +
    `<g transform="translate(5 8)"><rect width="41" height="17" rx="4" fill="${red}"/><circle cx="8" cy="8.5" r="2.8" fill="${dot}"/><text x="14" y="12.6" font-size="10.5" fill="${ink}" letter-spacing=".4">LIVE</text></g>` +
    `<g transform="translate(${f1(155 - vw)} 137)"><rect width="${f1(vw)}" height="17" rx="4" fill="${corrupt ? '#0b0b0c' : 'rgba(12,9,26,.86)'}" stroke="${corrupt ? '#2a2526' : 'none'}"/>` +
    `<path d="M5.5 8.5Q10 3.6 14.5 8.5Q10 13.4 5.5 8.5z" fill="none" stroke="${corrupt ? '#8d8580' : L.mint}" stroke-width="1.4"/><circle cx="10" cy="8.5" r="1.6" fill="${corrupt ? '#8d8580' : L.mint}"/>` +
    `<text x="18" y="12.6" font-size="10" fill="${corrupt ? '#8d8580' : '#fff'}">${viewers}</text></g></g>`;
}

/** data: URL для <img src> / CSS background (взгляд — только через opts.look) */
export const streamerPortraitUrl = (state: StreamerState, expr?: StreamerExpression, opts: StreamerOpts = {}) =>
  'data:image/svg+xml;utf8,' + encodeURIComponent(streamerPortrait(state, expr, opts));

/** центры глаз в координатах viewBox 160 (для расчёта взгляда) */
export const STREAMER_EYES = { left: { x: 67, y: 76.5 }, right: { x: 94, y: 73.2 }, mid: { x: 80.5, y: 75 } } as const;

/**
 * Значения --khod-look-x/y для точки (px, py) на экране, если портрет занимает rect (DOMRect большого портрета).
 * Насыщение на расстоянии ~ 3 размеров портрета: взгляд «тянется» к точке, но не косит.
 */
export function streamerLookAt(rect: { left: number; top: number; width: number; height: number }, px: number, py: number): { x: number; y: number } {
  const s = rect.width / 160;
  const ex = rect.left + STREAMER_EYES.mid.x * s, ey = rect.top + STREAMER_EYES.mid.y * s;
  const dx = px - ex, dy = py - ey, reach = rect.width * 3;
  const k = (v: number) => Math.max(-1, Math.min(1, v / reach)) ;
  // мягкое насыщение: tanh-подобно
  const sat = (v: number) => Math.sign(v) * (1 - Math.exp(-Math.abs(v) * 2.2));
  return { x: Math.round(sat(k(dx) * 1.6) * 100) / 100, y: Math.round(sat(k(dy) * 1.6) * 100) / 100 };
}

/** готовые строки по умолчанию */
export const STREAMER_PORTRAIT = streamerPortrait('live', 'hype');
export const STREAMER_PORTRAIT_SMALL = streamerPortrait('live', 'hype', { small: true });

// =====================================================================================================
// Профиль
// =====================================================================================================

export const STREAMER_PROFILE = {
  name: BOSS_NAME,
  /** фаза 1 */
  title: 'Шахматный стример · жертвует всё',
  line: 'Жертвует фигуры. Объясняет громко.',
  strength: 'Сила: ~2000',
  /** фаза 2 — подменяется в той же разметке */
  titleCorrupt: 'Шахматный стример · в эфире',
  lineCorrupt: 'Жертвует фигуры. Объясняет тихо.',
  strengthCorrupt: 'Сила: максимальная',
  /** мелкий текст в профиле и на статичной карточке кат-сцены */
  disclaimer: 'Вымышленный персонаж. Совпадения с реальными стримерами случайны.',
  /** цвет персонажа (фаза 1): кромка портрета, LIVE, кольцо «думает» */
  tint: '#ff3d6e',
  /** фаза 2: тусклый красный для «эфира», единственный цвет в обесцвеченном экране */
  tintCorrupt: '#8a2a33',
  /** счётчик зрителей фазы 1: старт и разброс (живой счётчик ± шаги раз в 4–7 с) */
  viewers: { start: 12431, jitter: 60 },
  /** фаза 2 — всегда один */
  viewersCorrupt: 1,
  /** для PGN */
  pgnName: `Stockfish 18 («${BOSS_NAME}», UCI_Elo 2000 → полная сила)`,
  engine: { phase1: { elo: 2000, movetimeMs: 1500 }, phase2: { elo: null, movetimeMs: 2500 } },
} as const;

/** склонение «зрителей» по-русски: 1 зритель, 2 зрителя, 5 зрителей; 12 431 — с тонким пробелом */
export function viewersLabel(n: number): string {
  const m10 = n % 10, m100 = n % 100;
  const w = m10 === 1 && m100 !== 11 ? 'зритель' : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? 'зрителя' : 'зрителей';
  return `${n.toLocaleString('ru-RU')} ${w}`;
}
/** короткая форма для плашки на портрете: 12,4K / 980 / 1 */
export const viewersShort = (n: number) => (n >= 10000 ? (Math.round(n / 100) / 10).toString().replace('.', ',') + 'K' : String(n));

// =====================================================================================================
// Реплики. Плейсхолдеры как у Фишера: {a} — создатель, {b} — гость, {p} — кто ходил. ≤ 90 знаков после
// подстановки (имена ≤ 12). id стабильны: хозяин выбирает id и публикует, гость показывает ту же строку.
// =====================================================================================================

export type StreamEvent =
  | 'game_start'
  | 'blunder' | 'mistake' | 'inaccuracy' | 'good' | 'excellent' | 'best'
  | 'check_on_him' | 'team_captures_queen' | 'he_captures' | 'castle' | 'long_think'
  /** ход ЛАДЬЁЙ (кто угодно): взятие, шах, жертва ладьи, ладья на 7-ю/открытую линию. Тихий ход ладьёй — 25 % */
  | 'rook'
  /** босс отдаёт материал (≥ 2 пешки по SEE) ходом, который движок считает лучшим/не хуже −0.5 */
  | 'he_sacrifices'
  | 'team_winning' | 'team_losing'
  | 'mate_he_wins' | 'team_wins' | 'draw';

/** фаза 2: те же события + 'enter' (первая реплика после перехода) */
export type CorruptEvent = Exclude<StreamEvent, 'game_start' | 'blunder'> | 'enter' | 'blunder';

export interface StreamLine { id: string; text: string }
const Ls = (key: string, texts: string[]): StreamLine[] => texts.map((text, i) => ({ id: `${key}-${i + 1}`, text }));

/** ФАЗА 1 — хайповый стример, который обожает жертвы («жертвую!»). Обращается то к чату, то к игрокам. */
export const STREAMER_LINES: Record<StreamEvent, StreamLine[]> = {
  game_start: Ls('s-start', [
    'Чат, у нас гости! {a} и {b}, покажите класс!',
    '{a}, {b}, двое против меня? Чат, это контент!',
    'Всем привет! Сегодня урок: как жертвовать фигуры и улыбаться.',
    'Ставлю лайк заранее. Вам он понадобится.',
    'Правило эфира: я жертвую, вы не зеваете. Договорились?',
    'Чат, готовьте клипы. Сегодня кто-то отдаст ладью. Скорее всего, я.',
  ]),
  // ход-зевок запускает переход: реплика обрывается на тире, дальше — помехи (см. DESIGN.md)
  blunder: Ls('s-blunder', [
    'Чат, вы видели эт—',
    'Ого, ого, подождите, это же—',
    'Стоп. Стоп-стоп-стоп, это зев—',
    '{p}, ну зачем ты так, я же объяснял—',
  ]),
  mistake: Ls('s-mistake', [
    'Ой-ой. Чат, ставим на паузу и смотрим, что пошло не так.',
    'Это была ошибка, друзья. Небольшая, но я её вижу.',
    'Ммм, нет. Пешечка заплакала.',
    'Запомните эту позицию. Потом разберём. Вместе. Медленно.',
    '{p}, смелый ход! Неправильный, но смелый.',
  ]),
  inaccuracy: Ls('s-inacc', [
    'Нормально, но можно было сильнее. Чат, какой ход лучше?',
    'Полшажочка не туда. Прощаю.',
    'Неточность! Пишите в чат, кто заметил.',
    'Хм, ход «на вайбе». Я уважаю вайб.',
  ]),
  good: Ls('s-good', [
    'Хороший ход! Чат, плюсики!',
    'Вот это я понимаю — по учебнику.',
    'Крепко. Без паники. Так и надо.',
    'Лайк. Подписка. Хороший ход.',
    'Принцип простой: развиваемся и не зеваем. Отлично!',
  ]),
  excellent: Ls('s-excel', [
    'ЧТО?! Чат, это сильно!',
    'Ого. Кто-то из вас смотрел мои уроки!',
    'Так-так-так. Мне это не нравится. В смысле, нравится!',
    'Красиво! Ставлю в нарезку.',
  ]),
  best: Ls('s-best', [
    'ЛУЧШИЙ ХОД! Чат, вы видели?! Повтор, повтор!',
    '{p}, это был ход движка! Признавайся!',
    'Я бы сыграл так же! Ну… через минуту.',
    'Всё, клип. Этот момент уходит в клип.',
  ]),
  check_on_him: Ls('s-check', [
    'Шах?! Мне?! В прямом эфире?!',
    'Король, беги! Чат, не смотрите!',
    'Нормально-нормально, у меня всё под контролем.',
    'Шах — это ещё не мат, друзья. Записывайте.',
  ]),
  team_captures_queen: Ls('s-queen', [
    'МОЙ ФЕРЗЬ! Чат, это была жертва! Наверное!',
    'Жертва ферзя! Я так и задумал. Чат, кивайте.',
    'Без ферзя тоже можно играть. Сейчас покажу. Наверное.',
    'Окей, это был… обучающий момент.',
  ]),
  he_captures: Ls('s-take', [
    'Забираем! Спасибо за донат фигурой!',
    'Ам. Вкусно.',
    'Бесплатная фигура — лучшая фигура.',
    'Это урок номер один: не оставляйте фигуры без защиты!',
    'Пешка ушла в чат. Помашите ей.',
    'Вы не взяли мою жертву? Тогда я заберу вашу фигуру.',
  ]),
  he_sacrifices: Ls('s-sac', [
    'ЖЕРТВУЮ! Чат, не спрашивайте зачем!',
    'Жертвую фигуру! Берите, берите, она бесплатная. Почти.',
    'Это не зевок, это ЖЕРТВА. Чувствуете разницу?',
    'Жертвую! Если не сработает — это был урок.',
    'Чат, ставки: возьмут жертву или испугаются?',
  ]),
  rook: Ls('s-rook', [
    'THE\u00a0ROOOOOK! Чат, вы видели эту ладью?!',
    'ЖЕРТВУЮ ЛАДЬЮ! THE\u00a0ROOOOOK! Берите, если смелые!',
    'THE\u00a0ROOOOOK! Ладья выходит в эфир!',
    'THE\u00a0ROOOOOK! Обожаю, когда ладьи работают.',
    '{a}, {b}, следите за ладьёй. THE\u00a0ROOOOOK!',
    'Ладья на седьмой! THE\u00a0ROOOOOK! Чат, громче!',
  ]),
  castle: Ls('s-castle', [
    'Рокировка! Король в домике — уважаю.',
    'Спрятали короля. Классика. Чат, одобряем.',
    'Безопасность прежде всего. Хорошая привычка!',
  ]),
  long_think: Ls('s-think', [
    'Думаем… думаем… Чат, включите музыку для размышлений.',
    '{p}, не торопись. Я пока выпью воды.',
    'Чат, ставки: найдёт {p} ход или нет?',
    'Пока {p} думает — не забудьте подписаться.',
  ]),
  team_winning: Ls('s-up', [
    'Так, чат, у нас проблемы. У МЕНЯ проблемы.',
    'Позиция… интересная. Для них.',
    'Окей, режим «учитель» выключен. Играем всерьёз.',
    'Так. Пора что-нибудь пожертвовать.',
  ]),
  team_losing: Ls('s-down', [
    'Друзья, ещё можно держаться! Ищите активную фигуру.',
    'Совет от стримера: размен облегчает защиту.',
    'Не сдаёмся! Чат верит в вас. Ну, половина чата.',
    'Я бы тут уже думал о ничьей. Шучу. Или нет.',
  ]),
  mate_he_wins: Ls('s-mate', [
    'МАТ! Чат, GG! {a}, {b} — вы были великолепны!',
    'Мат! Спасибо за игру! Разбор после рекламы. Шучу, рекламы нет.',
    'Мат! Не грустите — это был отличный урок.',
  ]),
  team_wins: Ls('s-lost', [
    'Я… проиграл? В эфире? Чат, выключите запись!',
    'GG. Честно. Вы сыграли лучше. Клип будет про вас.',
    '{a} и {b}, вы победили стримера. Это войдёт в превью.',
  ]),
  draw: Ls('s-draw', [
    'Ничья! Чат, это победа дружбы.',
    'Пол-очка. Я считаю, это моральная победа. Моя.',
    'Ничья. Реванш? Реванш!',
  ]),
};

/** выражение для фазы 1 (держать 4 с, затем вернуться к 'hype') */
export const STREAMER_REACTION: Record<StreamEvent, LiveExpression> = {
  game_start: 'hype',
  blunder: 'shocked', mistake: 'laugh', inaccuracy: 'smug', good: 'hype', excellent: 'shocked', best: 'shocked',
  check_on_him: 'shocked', team_captures_queen: 'shocked', he_captures: 'smug', castle: 'hype', long_think: 'smug',
  rook: 'hype', he_sacrifices: 'laugh',
  team_winning: 'shocked', team_losing: 'smug',
  mate_he_wins: 'laugh', team_wins: 'shocked', draw: 'laugh',
};

/** ФАЗА 2 — коротко, тихо, неправильно. Повторы — намеренно. Без крови и угроз насилием. */
export const CORRUPT_LINES: Record<CorruptEvent, StreamLine[]> = {
  enter: Ls('c-enter', [
    'Чат ушёл. Остались мы.',
    'Стрим продолжается.',
    'Вы ещё здесь. Хорошо. Хорошо.',
  ]),
  blunder: Ls('c-blunder', [
    'Ещё один. Спасибо.',
    'Я видел. Я всё вижу.',
    'Ошибка. Ошибка. Не моргайте.',
    'Вы взяли подарок. Теперь я беру своё.',
  ]),
  mistake: Ls('c-mistake', [
    'Не туда.',
    'Неправильно. Как и всё здесь.',
    '{p}. Я запомнил ход.',
  ]),
  inaccuracy: Ls('c-inacc', [
    'Почти.',
    'Почти. Почти. Почти.',
    'Можно лучше. Можно дольше.',
  ]),
  good: Ls('c-good', [
    'Хороший ход. Хороший ход. Хороший ход.',
    'Правильно. Улыбайтесь.',
    'Да.',
  ]),
  excellent: Ls('c-excel', [
    'Сильно. Мне нравится смотреть.',
    'Вы учитесь. Я учил.',
  ]),
  best: Ls('c-best', [
    'Вы тоже видите.',
    'Лучший ход. Я так и знал. Я всё знал.',
  ]),
  check_on_him: Ls('c-check', [
    'Шах. Я не чувствую.',
    'Не трогайте короля.',
    'Шах. Шах. Ничего.',
  ]),
  team_captures_queen: Ls('c-queen', [
    'Она вернётся.',
    'Её больше нет в кадре.',
  ]),
  he_captures: Ls('c-take', [
    'Моё.',
    'Моё. Моё.',
    'Эта фигура тоже смотрела.',
    'Тише.',
  ]),
  he_sacrifices: Ls('c-sac', [
    'Жертвую. Мне не жалко.',
    'Берите. Это подарок.',
    'Жертва. Ещё одна. Тише.',
  ]),
  rook: Ls('c-rook', [
    'the rooook…',
    'ЛАДЬЯ. ЛАДЬЯ.',
    'the rooook… the rooook…',
    'Ладья. Раньше я кричал. Теперь нет.',
  ]),
  castle: Ls('c-castle', [
    'Спрятались.',
    'В домике не безопаснее.',
  ]),
  long_think: Ls('c-think', [
    'Я подожду. Я умею ждать.',
    '{p}, я вижу, куда вы смотрите.',
    'Не смотрите на часы. Смотрите сюда.',
  ]),
  team_winning: Ls('c-up', [
    'Сигнал слабеет.',
    'Не выключайте. Пожалуйста.',
  ]),
  team_losing: Ls('c-down', [
    'Останьтесь. Ещё немного.',
    'Скоро. Скоро. Скоро.',
  ]),
  mate_he_wins: Ls('c-mate', [
    'Мат. Спасибо, что остались.',
    'Мат. Стрим не заканчивается.',
  ]),
  team_wins: Ls('c-lost', [
    'Сигнал… теряется. Спасибо за игру, {a}. {b}.',
    'Выключаете? Хорошо. Хорошо. Хорошо.',
  ]),
  draw: Ls('c-draw', [
    'Ничья. Значит, ещё одна партия.',
    'Никто не уходит.',
  ]),
};

/** выражение для фазы 2 */
export const CORRUPT_REACTION: Record<CorruptEvent, CorruptExpression> = {
  enter: 'stare', blunder: 'wide', mistake: 'tilt', inaccuracy: 'stare', good: 'stare', excellent: 'tilt', best: 'wide',
  check_on_him: 'tilt', team_captures_queen: 'wide', he_captures: 'stare', castle: 'tilt', long_think: 'stare',
  rook: 'tilt', he_sacrifices: 'stare',
  team_winning: 'tilt', team_losing: 'wide', mate_he_wins: 'wide', team_wins: 'tilt', draw: 'stare',
};

/** приоритет совпавших событий (как у Фишера) */
export const STREAM_EVENT_PRIORITY: Record<StreamEvent | 'enter', number> = {
  mate_he_wins: 100, team_wins: 100, draw: 100, game_start: 90, enter: 95,
  team_captures_queen: 80, check_on_him: 60, blunder: 55, best: 50,
  team_winning: 45, team_losing: 45, castle: 30, mistake: 40, excellent: 35,
  rook: 54, he_sacrifices: 52,   // жертва ладьёй → rook (клич важнее)
  he_captures: 25, long_think: 20, inaccuracy: 15, good: 10,
};

// =====================================================================================================
// Чат. Сообщения — только из этих списков (никакой генерации на лету). Ник — отдельно, текст ≤ 40 знаков.
// =====================================================================================================

export interface ChatMsg { id: string; user: string; text: string }
/** ники фазы 1 — выдуманные; цвет ника: hue = хеш(ник) % 360, s 70 %, l 68 % (тёмная) / 38 % (светлая) */
export const CHAT_USERS = ['пешка_2009', 'kotik_e4', 'ферзь_в_тапках', 'ladya_na_7', 'диванный_гм', 'slon_bez_hoda', 'mat_v_dva', 'cheburek_c5', 'zugzwang_99', 'тихий_конь'];
export type ChatMood = 'start' | 'idle' | 'team_good' | 'team_bad' | 'boss_good' | 'check';
const Cm = (key: string, rows: [number, string][]): ChatMsg[] => rows.map(([u, text], i) => ({ id: `${key}-${i + 1}`, user: CHAT_USERS[u], text }));

export const STREAM_CHAT: Record<ChatMood, ChatMsg[]> = {
  start: Cm('ch-start', [[0, 'ЗАПУСКАЙ'], [1, 'о, сегодня гости?'], [2, 'привет из Самары!'], [4, 'двое на одного, честно?'], [7, 'кто белыми?'], [3, 'всем ку'], [9, 'я тут первый раз, это шахматы?']]),
  idle: Cm('ch-idle', [[5, 'а что если слоном?'], [8, 'чат, это дебют такой?'], [6, 'я бы рокировался'], [2, 'музыку громче'], [4, 'кто-нибудь понял план?'], [9, 'пешки тоже люди'], [1, 'Sacrificer, привет маме'], [3, 'ход!']]),
  team_good: Cm('ch-good', [[0, 'ОГО'], [6, 'сильно!!'], [3, 'гости разносят'], [2, 'клип клип клип'], [7, 'The Sacrificer напрягся']]),
  team_bad: Cm('ch-bad', [[4, 'ой'], [5, 'ну зачем'], [8, 'F'], [1, 'больно смотреть'], [9, 'пешку жалко']]),
  boss_good: Cm('ch-boss', [[2, 'THE\u00a0ROOOOOK'], [0, 'как он это видит'], [7, 'опять жертвует'], [6, 'жёстко'], [5, 'ЛАДЬЯЯЯ'], [4, 'жертва гения']]),
  check: Cm('ch-check', [[3, 'ШАХ!!'], [1, 'король, беги'], [8, 'вот это поворот']]),
};

/** фаза 2: все ники становятся одним и тем же, сообщения тихие и повторяются */
export const CORRUPT_CHAT_USER = 'зритель_1';
export const CORRUPT_CHAT: ChatMsg[] = [
  'он смотрит', 'не моргай', 'ход', 'ход', 'ход', 'мы здесь', 'мы всё ещё здесь', 'улыбнись',
  'не выключай', 'сколько вас?', 'двое', 'двое', 'он видит, куда ты смотришь', 'тише', 'спасибо что остались', '.',
  'the rooook', 'ладья', 'ладья',
].map((text, i) => ({ id: `cc-${i + 1}`, user: CORRUPT_CHAT_USER, text }));

// =====================================================================================================
// Тексты экрана: предупреждение, кат-сцена, переход, фаза 2, итоги. {a}/{b} — имена.
// =====================================================================================================

export const STREAM_TEXT = {
  mode: { title: 'Стрим (хоррор)', sub: 'Вдвоём против стримера. Не зевайте в эфире.', pill: '2 на 1 · 16+' },
  warning: {
    title: 'Перед эфиром',
    body: 'В режиме есть пугающие образы и мерцание.',
    detail: 'После первого зевка команды игра станет тёмной и тревожной. Крови и жестокости нет.',
    toggle: 'Без мерцания',
    toggleHint: 'Без вспышек, дрожания и помех. Остаётся статичная тёмная версия.',
    go: 'Начать эфир',
    back: 'Назад',
  },
  cutscene: {
    onAir: 'ИДЁТ ЭФИР',
    soon: 'Стрим скоро начнётся',
    viewers: 'зрителей',
    greeting: 'Всем привет, чат! Сегодня у нас в гостях {a} и {b}!',
    dare: 'Двое против меня? Жертвую ладью заранее! THE\u00a0ROOOOOK!',
    guest: 'ГОСТЬ',
    skip: 'Пропустить',
    /** reduced-motion / «Без мерцания» — статичная карточка */
    start: 'Начать',
  },
  transition: {
    cut: 'СИГНАЛ ПОТЕРЯН',
    interrupted: 'СТРИМ ПРЕРВАН',
    reconnect: 'ПЕРЕПОДКЛЮЧЕНИЕ…',
    restored: 'СИГНАЛ ВОССТАНОВЛЕН',
    viewers0: 'ЗРИТЕЛЕЙ: 0',
    viewers1: 'ЗРИТЕЛЕЙ: 1',
    timecode: '▶ 00:00:00:00',
  },
  phase2: {
    status: 'ЭФИР',
    statusIdle: 'Смотрит',
    statusThink: 'Смотрит на доску',
    chatTitle: 'Чат',
    chatCorrupt: 'Чат · 1 зритель',
    ruleNote: 'Ничьих не предлагает. Не уходит.',
  },
  end: {
    // фаза 1 (зевков не было)
    win1: { eyebrow: '★ ПОБЕДА В ПРЯМОМ ЭФИРЕ', title: 'Вы обыграли стримера', sub: 'Без единого зевка. Чат в восторге.' },
    lose1: { eyebrow: 'МАТ · {n}-Й ХОД', title: `${BOSS_NAME} победил`, sub: 'Без зевков — и всё равно сильный соперник.' },
    draw1: { eyebrow: 'НИЧЬЯ', title: 'Пол-очка в эфире', sub: 'Чат голосует: реванш.' },
    // фаза 2
    win2: { eyebrow: 'ЭФИР ЗАВЕРШЁН', title: 'Вы выключили стрим', sub: 'Сигнал пропал. Чат молчит. Можно выдохнуть.' },
    lose2: { eyebrow: 'МАТ · {n}-Й ХОД', title: 'Спасибо, что остались', sub: 'Стрим продолжается.' },
    draw2: { eyebrow: 'НИЧЬЯ', title: 'Никто не уходит', sub: 'Эфир не закончился. Пока.' },
    restoredNote: 'Это была игра. Персонаж вымышленный.',
  },
} as const;

// =====================================================================================================
// helpers (как у Фишера)
// =====================================================================================================

/** Выбор реплики без повтора последних 3. Вызывает только хозяин. */
export function pickStreamLine<E extends string>(table: Record<E, StreamLine[]>, event: E, recentIds: string[], rnd: () => number = Math.random): StreamLine {
  const pool = table[event];
  const fresh = pool.filter((l) => !recentIds.slice(-3).includes(l.id));
  const from = fresh.length ? fresh : pool.filter((l) => l.id !== recentIds[recentIds.length - 1]);
  return from[Math.floor(rnd() * from.length)] ?? pool[0];
}

/** Подстановка имён (≤ 12 знаков). Вставлять только через textContent. */
export function fillStreamLine(text: string, names: { a: string; b: string; p?: string }): string {
  const cut = (s: string) => (s.length > 12 ? s.slice(0, 11) + '…' : s);
  return text.replace(/\{a\}/g, cut(names.a)).replace(/\{b\}/g, cut(names.b)).replace(/\{p\}/g, cut(names.p ?? names.a));
}

export const streamLineById = (id: string): StreamLine | undefined =>
  [...Object.values(STREAMER_LINES), ...Object.values(CORRUPT_LINES)].flat().find((l) => l.id === id);
export const chatMsgById = (id: string): ChatMsg | undefined =>
  [...Object.values(STREAM_CHAT).flat(), ...CORRUPT_CHAT].find((m) => m.id === id);
