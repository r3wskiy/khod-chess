import { describe, expect, it } from 'vitest';
import { FISCHER_LINES, FISCHER_QUOTES, fischerPortrait } from '../design/fischer.ts';
import { fischerCatalogue, fischerEventOf, QUOTE_GAP_PLIES, quoteById, resolveTaunt, SHOWN_QUOTES } from '../src/core/fischer-lines.ts';
import { pickTaunt, TAUNT_ID_RE, type TauntContext, type TauntEvent } from '../src/core/coop.ts';
import { generateCode, isCoopCode, normalizeCode } from '../src/core/online.ts';
import type { MoveClass } from '../src/core/review.ts';

const ctx = (o: Partial<TauntContext>): TauntContext => ({
  event: 'move',
  moveClass: 'good',
  phase: 'middlegame',
  names: { host: 'Аня', guest: 'Миша', mover: 'Аня' },
  teamColor: 'w',
  ply: 10,
  game: 0,
  lastId: null,
  recentIds: [],
  ...o,
});
/** deterministic random sequence */
const seq = (...xs: number[]) => {
  let i = 0;
  return () => xs[i++ % xs.length];
};

describe('fischer lines adapter', () => {
  it('maps every core event (documented mapping)', () => {
    const m: [TauntEvent, MoveClass | null, string | null][] = [
      ['start', null, 'game_start'],
      ['move', 'only', 'best'],
      ['move', 'blunder', 'blunder'],
      ['move', null, null],
      ['check', null, 'check_on_him'],
      ['queen', null, 'team_captures_queen'],
      ['castle', null, 'castle'],
      ['slow', null, 'long_think'],
      ['winning', null, 'team_winning'],
      ['losing', null, 'team_losing'],
      ['win', null, 'team_wins'],
      ['loss', null, 'mate_he_wins'],
      ['resign', null, 'team_losing'],
      ['draw', null, 'draw'],
    ];
    for (const [e, c, f] of m) expect(fischerEventOf(e, c)).toBe(f);
  });

  it('never says or shows a quote that is not primary-sourced', () => {
    const attributed = FISCHER_QUOTES.filter((q) => q.confidence !== 'primary');
    expect(attributed.map((q) => q.id)).toContain('q-war');
    for (const q of attributed) {
      expect(SHOWN_QUOTES).not.toContain(q);
      expect(quoteById(q.id)).toBeUndefined();
      expect(resolveTaunt({ id: q.id, event: 'move', moveClass: 'best' }, { a: 'А', b: 'Б' })).toBeNull();
    }
    // a catalogue with random 0 (every hook fires) over every event never returns an attributed id
    const cat = fischerCatalogue(() => 0);
    const evs: [TauntEvent, MoveClass | null][] = [['move', 'best'], ['move', 'excellent'], ['losing', null], ['slow', null], ['start', null], ['win', null]];
    for (let ply = 0; ply < 200; ply += 2)
      for (const [event, moveClass] of evs) {
        const id = cat(ctx({ event, moveClass, ply })) as string;
        expect(attributed.some((q) => q.id === id)).toBe(false);
        expect(TAUNT_ID_RE.test(id)).toBe(true);
      }
  });

  it('quotes at most once per 8 moves, otherwise lines; silent half of the time on good / inaccuracy', () => {
    const cat = fischerCatalogue(() => 0);
    expect(cat(ctx({ event: 'move', moveClass: 'best', ply: 10 }))).toBe('q-good-moves');
    expect(String(cat(ctx({ event: 'move', moveClass: 'best', ply: 12 })))).toMatch(/^best-/);
    expect(String(cat(ctx({ event: 'move', moveClass: 'excellent', ply: 10 + QUOTE_GAP_PLIES - 2 })))).toMatch(/^excellent-/);
    expect(cat(ctx({ event: 'move', moveClass: 'excellent', ply: 10 + QUOTE_GAP_PLIES }))).toBe('q-tactics-flow');
    expect(fischerCatalogue(() => 0.1)(ctx({ event: 'move', moveClass: 'good' }))).toBeNull();
    expect(String(fischerCatalogue(seq(0.9, 0))(ctx({ event: 'move', moveClass: 'good' })))).toMatch(/^good-/);
    // a new game resets the gap
    expect(cat(ctx({ event: 'move', moveClass: 'best', ply: 12, game: 1 }))).toBe('q-good-moves');
  });

  it('no repeat of the recent lines; works through the core picker', () => {
    const cat = fischerCatalogue(() => 0.5);
    const recent: string[] = [];
    let last: string | null = null;
    for (let i = 0; i < 30; i++) {
      const id: string = pickTaunt(cat, ctx({ event: "check", moveClass: null, lastId: last, recentIds: [...recent], ply: i * 2 }), () => 0.5)!;
      expect(id).not.toBe(last);
      expect(recent.slice(-3)).not.toContain(id);
      recent.push(id);
      last = id;
    }
  });

  it('resolves lines with names, quotes with «— цитата, год», expressions per FISCHER_REACTION', () => {
    const r = resolveTaunt({ id: 'start-1', event: 'start', moveClass: null }, { a: 'Анастасия-Длинное', b: 'Миша' })!;
    expect(r.text).toBe('Анастасия-Д… и Миша. Двое на одного? Честно. Почти.');
    expect(r.expr).toBe('smug');
    const b = resolveTaunt({ id: 'best-6', event: 'move', moveClass: 'best' }, { a: 'А', b: 'Б', p: 'Миша' })!;
    expect(b.text).toContain('Миша, вы растёте');
    expect(b.expr).toBe('stunned');
    const q = resolveTaunt({ id: 'q-good-moves', event: 'move', moveClass: 'best' }, { a: 'А', b: 'Б' })!;
    expect(q.quote?.id).toBe('q-good-moves');
    expect(q.cite).toBe('— цитата, 1972');
    expect(resolveTaunt({ id: 'q-tactics-flow', event: 'move', moveClass: 'excellent' }, { a: 'А', b: 'Б' })!.cite).toBe('— цитата');
    expect(resolveTaunt({ id: 'nope-1', event: 'move', moveClass: 'best' }, { a: 'А', b: 'Б' })).toBeNull();
    // every line id is valid for the wire
    for (const l of Object.values(FISCHER_LINES).flat()) expect(TAUNT_ID_RE.test(l.id)).toBe(true);
  });

  it('every portrait call has its own clipPath id', () => {
    const a = fischerPortrait('smug');
    const b = fischerPortrait('smug');
    const id = (s: string) => /id="([^"]+)"/.exec(s)![1];
    expect(id(a)).not.toBe(id(b));
  });
});

describe('codes carry the mode', () => {
  it('coop codes and game codes never collide', () => {
    for (let i = 0; i < 2000; i++) {
      const c = generateCode(Math.random, 'coop');
      expect(normalizeCode(c)).toBe(c);
      expect(isCoopCode(c)).toBe(true);
      const g = generateCode();
      expect(normalizeCode(g)).toBe(g);
      expect(isCoopCode(g)).toBe(false);
    }
    // degenerate randoms terminate
    expect(isCoopCode(generateCode(() => 0))).toBe(false);
    expect(isCoopCode(generateCode(() => 0.9999, 'coop'))).toBe(true);
  });
});
