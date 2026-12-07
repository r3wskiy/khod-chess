import { Chess } from 'chess.js';

/** Deterministic legal game of `plies` plies that does not end early (UCI list). */
export function longGame(plies: number, seed = 7): string[] {
  for (let attempt = 0; attempt < 50; attempt++) {
    let s = seed + attempt * 7919;
    const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
    const c = new Chess();
    const out: string[] = [];
    while (out.length < plies) {
      const moves = c.moves({ verbose: true });
      const urgent = c.moveNumber() > 0 && Number(c.fen().split(' ')[4]) > 80;
      const pool = urgent ? moves.filter((m) => m.piece === 'p' || m.captured) : moves;
      const order = (pool.length ? pool : moves).map((m) => [rnd(), m] as const).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
      let ok = false;
      for (const m of order) {
        c.move(m);
        if (!c.isGameOver()) {
          out.push(m.from + m.to + (m.promotion ?? ''));
          ok = true;
          break;
        }
        c.undo();
      }
      if (!ok) break;
    }
    if (out.length === plies) return out;
  }
  throw new Error('could not build a long game');
}
