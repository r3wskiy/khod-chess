// «Ход» — bot opponents. Six levels, from a friendly pawn to a properly sinister king.
// Icons: original SVG, viewBox 0 0 96 96, each on its own background tile (so they read on light and dark UI).
// Same idiom as pieces.ts: plinth + collar band + simple silhouette, flat fills, dark outline.
// Escalation: tile goes circle → rounded square → hexagon → spiked star; palette light → dark;
// eyes round & friendly → glasses → angry slits → glowing slits → red glow with a dark-red halo.
// Usage: el.innerHTML = BOTS[i].icon (inline, 40–96px) or <img src={botIconUrl(level)}>.
// Filter/gradient ids are prefixed «khod-bN-», so several inline copies on one page are safe.

export interface Bot {
  level: 1 | 2 | 3 | 4 | 5 | 6;
  elo: number;
  name: string;
  tagline: string;
  /** accent colour of the character (card hover border, selected ring) */
  tint: string;
  icon: string;
}

const svg = (body: string, defs = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">${defs ? `<defs>${defs}</defs>` : ''}${body}</svg>`;

// ---------- 1 · Кнопка — round pawn, big shiny eyes, blush, smile ----------
const icon1 = svg(
  `<circle cx="48" cy="48" r="46" fill="#d3efdd"/>` +
  `<g fill="#fbfbf8" stroke="#1d1f21" stroke-width="3" stroke-linejoin="round">` +
    `<path d="M38 64h20c1.5 6 4.5 10 7 15H31c2.5-5 5.5-9 7-15z"/>` +
    `<rect x="33" y="58" width="30" height="7" rx="3"/>` +
    `<rect x="27" y="77" width="42" height="9" rx="3.5"/>` +
    `<circle cx="48" cy="36" r="20"/>` +
  `</g>` +
  `<path d="M46 16.5q1-6 7-6.5" fill="none" stroke="#1d1f21" stroke-width="3" stroke-linecap="round"/>` +
  `<ellipse cx="36.5" cy="43" rx="4" ry="2.6" fill="#f2a0a6"/><ellipse cx="59.5" cy="43" rx="4" ry="2.6" fill="#f2a0a6"/>` +
  `<circle cx="41" cy="35" r="4.2" fill="#1d1f21"/><circle cx="55" cy="35" r="4.2" fill="#1d1f21"/>` +
  `<circle cx="42.4" cy="33.4" r="1.5" fill="#fff"/><circle cx="56.4" cy="33.4" r="1.5" fill="#fff"/>` +
  `<path d="M43 44q5 5 10 0" fill="none" stroke="#1d1f21" stroke-width="2.8" stroke-linecap="round"/>`,
);

// ---------- 2 · Рыжик — cheeky ginger pony (knight), one big eye, grin ----------
const icon2 = svg(
  `<circle cx="48" cy="48" r="46" fill="#dbe9f7"/>` +
  `<g fill="#ec9a52" stroke="#1d1f21" stroke-width="3" stroke-linejoin="round">` +
    // head facing left, same construction as the N piece, scaled ×2
    `<path d="M30 78C30 66 35 61 42 54L33 58Q26 60.5 23.5 56.5L21 52.5Q19.5 49 22.5 46L37.5 29.5 38 21.5 44.5 26.5 49.5 18.5 53 26C66 29.5 72 42 70.5 60L69.5 78z"/>` +
    `<rect x="24" y="76" width="48" height="10" rx="3.5"/>` +
  `</g>` +
  // mane (darker ginger) and forelock
  `<path d="M54 27C63 31 68 41 67.5 58" fill="none" stroke="#b55f22" stroke-width="5" stroke-linecap="round"/>` +
  `<path d="M49.5 18.5Q44 26 47.5 31" fill="none" stroke="#1d1f21" stroke-width="2.6" stroke-linecap="round"/>` +
  // eye: white with big pupil and highlight
  `<circle cx="40" cy="36" r="5.4" fill="#fff" stroke="#1d1f21" stroke-width="2.4"/>` +
  `<circle cx="39" cy="36.6" r="2.9" fill="#1d1f21"/><circle cx="40" cy="35.3" r="1.1" fill="#fff"/>` +
  // nostril, cheek, grin
  `<circle cx="25.5" cy="50" r="1.5" fill="#1d1f21"/>` +
  `<ellipse cx="44" cy="45" rx="3.6" ry="2.4" fill="#f6c2a0"/>` +
  `<path d="M27 56.5q5 2 9-1.5" fill="none" stroke="#1d1f21" stroke-width="2.4" stroke-linecap="round"/>`,
);

// ---------- 3 · Сыч — bishop in round spectacles, level brows, flat mouth ----------
const icon3 = svg(
  `<rect x="3" y="3" width="90" height="90" rx="26" fill="#cbd6e2"/>` +
  `<g fill="#eef0f2" stroke="#1d1f21" stroke-width="3" stroke-linejoin="round">` +
    `<circle cx="48" cy="11.5" r="4.5"/>` +
    `<path d="M48 16C66 26 71 46 63 64H33C25 46 30 26 48 16z"/>` +
    `<path d="M36 70h24l4 8H32z"/>` +
    `<rect x="30" y="63" width="36" height="7" rx="2.5"/>` +
    `<rect x="25" y="77" width="46" height="9" rx="3.5"/>` +
  `</g>` +
  // mitre slit, moved above the face
  `<path d="M52 22 46 29" fill="none" stroke="#1d1f21" stroke-width="2.6" stroke-linecap="round"/>` +
  // brows: straight, slightly lowered toward the centre (serious, not angry)
  `<path d="M34.5 35.5 45 37M51 37l10.5-1.5" fill="none" stroke="#1d1f21" stroke-width="2.8" stroke-linecap="round"/>` +
  // spectacles
  `<g fill="#fff" stroke="#1d1f21" stroke-width="2.6"><circle cx="40.5" cy="45" r="6.2"/><circle cx="55.5" cy="45" r="6.2"/></g>` +
  `<path d="M46.7 45h2.6" stroke="#1d1f21" stroke-width="2.6"/>` +
  `<circle cx="42" cy="46" r="2.3" fill="#1d1f21"/><circle cx="57" cy="46" r="2.3" fill="#1d1f21"/>` +
  `<path d="M44 57h8" stroke="#1d1f21" stroke-width="2.8" stroke-linecap="round"/>`,
);

// ---------- 4 · Гранит — stone rook, heavy V-brows, slit eyes, frown, crack ----------
const icon4 = svg(
  `<rect x="3" y="3" width="90" height="90" rx="18" fill="#4d5862" stroke="#6b7782" stroke-width="2"/>` +
  `<g fill="#a3abb2" stroke="#14181b" stroke-width="3" stroke-linejoin="round">` +
    `<path d="M30 36h36v28H30z"/>` +
    `<path d="M22 15h11v7h7.5v-7h15v7H63v-7h11v17q0 4-4 4H26q-4 0-4-4z"/>` +
    `<rect x="26" y="63" width="44" height="7.5" rx="2.5"/>` +
    `<rect x="21" y="75" width="54" height="10" rx="3.5"/>` +
  `</g>` +
  // shade on the right side of the tower (flat, geometric)
  `<path d="M58 37.5h6.5v25H58z" fill="#7f8890"/>` +
  // crack
  `<path d="M67 16.5l-3.5 6 2.5 3.5-2 4" fill="none" stroke="#14181b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>` +
  // angry V brows, slit eyes, frown
  `<path d="M33 40l12 5M63 40l-12 5" stroke="#14181b" stroke-width="4" stroke-linecap="round"/>` +
  `<rect x="35" y="47" width="9" height="3.6" rx="1" fill="#14181b"/><rect x="52" y="47" width="9" height="3.6" rx="1" fill="#14181b"/>` +
  `<path d="M41 59q7-5 14 0" fill="none" stroke="#14181b" stroke-width="3" stroke-linecap="round"/>`,
);

// ---------- 5 · Гадюка — violet queen, blade crown, glowing acid slits, fang ----------
const icon5 = svg(
  `<path d="M48 2 88 25v46L48 94 8 71V25z" fill="#1d1430" stroke="#6c55a0" stroke-width="2" stroke-linejoin="round"/>` +
  `<g fill="#5d4a8c" stroke="#0d0913" stroke-width="3" stroke-linejoin="miter" stroke-miterlimit="10">` +
    `<path d="M21 22 32 35 36 14 44 32 48 7 52 32 60 14 64 35 75 22 66 64H30z"/>` +
    `<path d="M34 70h28l5 8H29z"/>` +
    `<rect x="28" y="63" width="40" height="7" rx="1.5"/>` +
    `<rect x="23" y="77" width="50" height="9" rx="2.5"/>` +
  `</g>` +
  `<path d="M48 35l2.6 3.4-2.6 3.4-2.6-3.4z" fill="#c6ff4d"/>` +
  // harsh brows and glowing slanted slits
  `<path d="M31 43l13 6M65 43l-13 6" stroke="#0d0913" stroke-width="3.6" stroke-linecap="round"/>` +
  `<g filter="url(#khod-b5-glow)"><path d="M33.5 48.5 45 52.5 36 54.5z" fill="#c6ff4d"/><path d="M62.5 48.5 51 52.5 60 54.5z" fill="#c6ff4d"/></g>` +
  // smirk with a fang
  `<path d="M40 59.5q8 2.5 16-2.5" fill="none" stroke="#0d0913" stroke-width="2.8" stroke-linecap="round"/>` +
  `<path d="M50.5 59.2l1.6 4.4 1.8-5.4z" fill="#f2eefa"/>`,
  `<filter id="khod-b5-glow" x="-50%" y="-80%" width="200%" height="260%">` +
    `<feGaussianBlur stdDeviation="1.6" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>` +
  `</filter>`,
);

// ---------- 6 · Кощей — black king on a spiked tile, dark-red halo, red glowing eyes, teeth ----------
const STAR = (() => {
  const pts: string[] = [];
  const n = 16;
  for (let i = 0; i < n * 2; i++) {
    const r = i % 2 === 0 ? 46 : 39.5;
    const a = (Math.PI * i) / n - Math.PI / 2;
    pts.push(`${(48 + r * Math.cos(a)).toFixed(1)} ${(48 + r * Math.sin(a)).toFixed(1)}`);
  }
  return 'M' + pts.join('L') + 'z';
})();
const icon6 = svg(
  `<path d="${STAR}" fill="#0d090b" stroke="#7a141c" stroke-width="2" stroke-linejoin="miter"/>` +
  `<circle cx="48" cy="46" r="44" fill="url(#khod-b6-halo)"/>` +
  `<g fill="#17121a" stroke="#000" stroke-width="3" stroke-linejoin="miter" stroke-miterlimit="10">` +
    `<path d="M25 35 28 13 37 25 48 4 59 25 68 13 71 35z"/>` +
    `<path d="M27 34h42l-4 25q-17 9-34 0z"/>` +
    `<path d="M33 70h30l6 8H27z"/>` +
    `<rect x="28" y="62" width="40" height="8" rx="1.5"/>` +
    `<rect x="22" y="77" width="52" height="9" rx="2.5"/>` +
  `</g>` +
  // crown gem
  `<path d="M48 24l3 4.5-3 4.5-3-4.5z" fill="#d11f2a"/>` +
  // glowing eyes: blurred red + hot core
  `<g filter="url(#khod-b6-glow)">` +
    `<path d="M31 40 45 45.5 43 50 33.5 47z" fill="#ff2a2a"/><path d="M65 40 51 45.5 53 50 62.5 47z" fill="#ff2a2a"/>` +
  `</g>` +
  `<path d="M35 43.5 42.5 46.5 41.5 48z" fill="#ffd2c4"/><path d="M61 43.5 53.5 46.5 54.5 48z" fill="#ffd2c4"/>` +
  // jagged grin
  `<path d="M36 54l3.5 3.5 3-3.5 3 3.5 3-3.5 3 3.5 3-3.5 3 3.5 3.5-3.5" fill="none" stroke="#e0333c" stroke-width="2" stroke-linejoin="miter" stroke-linecap="round"/>`,
  `<radialGradient id="khod-b6-halo"><stop offset=".35" stop-color="#d0202b"/><stop offset=".7" stop-color="#8a0d16" stop-opacity=".8"/><stop offset="1" stop-color="#3a0509" stop-opacity="0"/></radialGradient>` +
  `<filter id="khod-b6-glow" x="-60%" y="-120%" width="220%" height="340%">` +
    `<feGaussianBlur stdDeviation="2.2" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>` +
  `</filter>`,
);

export const BOTS: Bot[] = [
  { level: 1, elo: 800,  name: 'Кнопка', tagline: 'Только учится, ходит наугад и радуется каждой фигуре.', tint: '#3fae74', icon: icon1 },
  { level: 2, elo: 1100, name: 'Рыжик',  tagline: 'Обожает прыгать конём и часто забывает про защиту.',    tint: '#e08a3c', icon: icon2 },
  { level: 3, elo: 1400, name: 'Сыч',    tagline: 'Не торопится, всё пересчитывает и не прощает зевков.',  tint: '#5f7d9c', icon: icon3 },
  { level: 4, elo: 1700, name: 'Гранит', tagline: 'Строит крепость и терпеливо ждёт вашей ошибки.',        tint: '#6b7782', icon: icon4 },
  { level: 5, elo: 2000, name: 'Гадюка', tagline: 'Холодно считает варианты и жалит без предупреждения.',   tint: '#7a5cc0', icon: icon5 },
  { level: 6, elo: 2400, name: 'Кощей',  tagline: 'Бессмертен за доской и видит ваш мат раньше вас.',     tint: '#d11f2a', icon: icon6 },
];

/** data: URL for <img src> / CSS background-image */
export const botIconUrl = (level: number) =>
  'data:image/svg+xml;utf8,' + encodeURIComponent(BOTS[level - 1]?.icon ?? '');
