// «Ход» — original geometric piece set. viewBox 0 0 45 45.
// Built from a few primitives: a common plinth, a collar band and a silhouette per piece.
// White: light fill + dark outline. Black: dark fill + dark outline + light detail lines.

const W = { fill: '#f7f7f4', stroke: '#1d1f21', detail: '#1d1f21' };
const B = { fill: '#2a2d30', stroke: '#111314', detail: '#e9ebe6' };
type Ink = typeof W;

const SW = 1.5;

// Shared plinth and collar
const plinth = (x1: number, x2: number, y = 35, h = 4.5) =>
  `<rect x="${x1}" y="${y}" width="${x2 - x1}" height="${h}" rx="1.6"/>`;
const band = (x1: number, x2: number, y: number, h = 3) =>
  `<rect x="${x1}" y="${y}" width="${x2 - x1}" height="${h}" rx="1.2"/>`;

// Silhouettes (drawn with fill + stroke), details (stroke only, in detail colour)
const SHAPES: Record<string, { body: string; detail?: string }> = {
  K: {
    body:
      `<path d="M21.2 3h2.6v3h3.2v2.6h-3.2V13h-2.6V8.6H18V6h3.2z"/>` +
      `<path d="M13.5 31 11.6 20.5Q11 15.5 16 15.5h13q5 0 4.4 5L31.5 31z"/>` +
      band(12.5, 32.5, 29.5) + plinth(10, 35),
    detail: `<path d="M22.5 19.5v7M17 22h11" fill="none"/>`,
  },
  Q: {
    body:
      `<path d="M9.5 14.5 14.5 24 15.8 11.5 19.8 22 22.5 9 25.2 22 29.2 11.5 30.5 24 35.5 14.5 31.5 30.5h-18z"/>` +
      `<circle cx="9.5" cy="14" r="2.1"/><circle cx="15.8" cy="10.8" r="2.1"/><circle cx="22.5" cy="8" r="2.1"/>` +
      `<circle cx="29.2" cy="10.8" r="2.1"/><circle cx="35.5" cy="14" r="2.1"/>` +
      band(12.5, 32.5, 29.5) + plinth(10, 35),
  },
  R: {
    body:
      `<path d="M13.5 17h18v13h-18z"/>` +
      `<path d="M11 7.5h4.8v3.5h3.6V7.5h6.2v3.5h3.6V7.5H34v8.2q0 1.8-1.8 1.8H12.8q-1.8 0-1.8-1.8z"/>` +
      band(12, 33, 29.5) + plinth(10, 35),
  },
  B: {
    body:
      `<circle cx="22.5" cy="6.6" r="2.5"/>` +
      `<path d="M22.5 9.3C29.5 14 31.5 21 29 27.5H16C13.5 21 15.5 14 22.5 9.3z"/>` +
      `<path d="M17.5 30.5h10l1.5 4.5H16z"/>` +
      band(14.5, 30.5, 27) + plinth(11, 34),
    detail: `<path d="M25.6 14.2 20.4 20.4" fill="none"/>`,
  },
  N: {
    body:
      // horse head facing left: chest → muzzle → forehead → ears → mane → back
      `<path d="M13.5 35C13.5 29.5 16 27 19.5 23.5L14.5 25.5Q11.2 26.8 10 24.8L8.8 22.8Q8 21.2 9.4 19.6L17 11.5 17.2 7.6 20.5 10 23 6 24.6 9.8C31 11.6 34 18 33.2 26.5L32.5 35z"/>` +
      plinth(10, 35),
    detail:
      `<circle cx="18.4" cy="14.6" r="1.25" stroke="none" fill="currentColor"/>` +
      `<path d="M26.5 12.5Q31 17.5 30.2 26" fill="none"/>`,
  },
  P: {
    body:
      `<circle cx="22.5" cy="13.2" r="5.3"/>` +
      `<path d="M19.3 21.5h6.4C26.5 26 28.5 30 29.2 35H15.8c.7-5 2.7-9 3.5-13.5z"/>` +
      band(16.8, 28.2, 19.2, 3) + plinth(12, 33),
  },
};

const render = (key: string, ink: Ink) => {
  const s = SHAPES[key]!;
  const detail = s.detail
    ? `<g stroke="${ink.detail}" color="${ink.detail}" stroke-width="${SW}" stroke-linecap="round">${s.detail}</g>`
    : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 45 45">` +
    `<g fill="${ink.fill}" stroke="${ink.stroke}" stroke-width="${SW}" stroke-linejoin="round">${s.body}</g>` +
    detail +
    `</svg>`
  );
};

export const PIECES: Record<string, string> = {};
for (const k of Object.keys(SHAPES)) {
  PIECES['w' + k] = render(k, W);
  PIECES['b' + k] = render(k, B);
}

/** data: URL helper for <img src> / CSS background-image */
export const pieceUrl = (code: string) =>
  'data:image/svg+xml;utf8,' + encodeURIComponent(PIECES[code] ?? '');
