/**
 * «Вдвоём против Фишера»: the bridge between the coop core (coop.ts taunt events / ids) and the persona
 * (design/fischer.ts lines, genuine quotes, expressions).
 *
 * - `fischerCatalogue()` is the `TauntCatalogue` the engine holder passes to CoopGame / CoopLocal: it maps the
 *   core event to a FischerEvent, sometimes stays silent (good / inaccuracy: 50 %), sometimes picks a genuine
 *   quote (`FISCHER_QUOTE_HOOKS`, at most once per 8 moves, primary-sourced quotes only), otherwise a line via
 *   `pickFischerLine` (no repeat of the last 3).
 * - `resolveTaunt()` is used by every client to turn a published `Taunt` back into text + expression. Unknown ids
 *   and quotes that are not primary-sourced (e.g. the «attributed» `q-war`) resolve to null and are never shown.
 *
 * Mapping core → persona (NOTES.md «Round 5»): start→game_start, move→moveClass (only→best), check→check_on_him,
 * queen→team_captures_queen, castle→castle, slow→long_think, winning→team_winning, losing→team_losing,
 * win→team_wins, loss→mate_he_wins, resign→team_losing (DESIGN: no mate line for a resignation), draw→draw.
 */
import {
  FISCHER_LINES,
  FISCHER_QUOTE_HOOKS,
  FISCHER_QUOTES,
  FISCHER_REACTION,
  fillFischerLine,
  fischerLineById,
  pickFischerLine,
  type FischerEvent,
  type FischerExpression,
  type FischerQuote,
} from '../../design/fischer.ts';
import type { Taunt, TauntCatalogue, TauntEvent } from './coop.ts';
import type { MoveClass } from './review.ts';

/** Only quotes with a found primary source are ever said or shown. */
export const SHOWN_QUOTES: FischerQuote[] = FISCHER_QUOTES.filter((q) => q.genuine && q.confidence === 'primary');
export const quoteById = (id: string): FischerQuote | undefined => SHOWN_QUOTES.find((q) => q.id === id);

/** Minimum plies between two quotes (DESIGN: «не чаще раза в 8 ходов»). */
export const QUOTE_GAP_PLIES = 16;

export function fischerEventOf(event: TauntEvent, moveClass: MoveClass | null): FischerEvent | null {
  switch (event) {
    case 'start':
      return 'game_start';
    case 'move':
      if (!moveClass) return null;
      return moveClass === 'only' ? 'best' : moveClass;
    case 'check':
      return 'check_on_him';
    case 'queen':
      return 'team_captures_queen';
    case 'castle':
      return 'castle';
    case 'slow':
      return 'long_think';
    case 'winning':
      return 'team_winning';
    case 'losing':
      return 'team_losing';
    case 'win':
      return 'team_wins';
    case 'loss':
      return 'mate_he_wins';
    case 'resign':
      return 'team_losing';
    case 'draw':
      return 'draw';
  }
  return null;
}

/** The catalogue for the engine holder. The quote gap is derived from the game's persisted log (`ctx.said`), so it
 *  survives reloads and engine hand-overs; the closure only covers a context without a log. */
export function fischerCatalogue(random: () => number = Math.random): TauntCatalogue {
  let lastQuote: { game: number; ply: number } | null = null;
  return (ctx) => {
    for (let i = (ctx.said?.length ?? 0) - 1; i >= 0; i--) {
      const s = ctx.said![i];
      if (!s.id.startsWith('q-')) continue;
      if (!lastQuote || lastQuote.game !== ctx.game || s.ply > lastQuote.ply) lastQuote = { game: ctx.game, ply: s.ply };
      break;
    }
    const ev = fischerEventOf(ctx.event, ctx.moveClass);
    if (!ev) return null;
    // ordinary moves: talk only every other time, otherwise the status line speaks
    if (ctx.event === 'move' && (ev === 'good' || ev === 'inaccuracy') && random() < 0.5) return null;
    const hook = FISCHER_QUOTE_HOOKS[ev];
    if (hook && quoteById(hook.quoteId) && !ctx.recentIds.includes(hook.quoteId)) {
      const recentQuote = lastQuote && lastQuote.game === ctx.game && ctx.ply - lastQuote.ply < QUOTE_GAP_PLIES;
      if (!recentQuote && random() < hook.chance) {
        lastQuote = { game: ctx.game, ply: ctx.ply };
        return hook.quoteId;
      }
    }
    return pickFischerLine(ev, ctx.recentIds, random).id;
  };
}

export interface ResolvedTaunt {
  text: string;
  /** a genuine quote: shown in «ёлочках» with «— цитата[, год]» */
  quote: FischerQuote | null;
  /** «— цитата, 1972» / «— цитата» */
  cite: string;
  expr: FischerExpression;
  event: FischerEvent | null;
}

/** «— цитата, 1972» (year from `cite`), no year for anything that is not primary-sourced. */
export function quoteCite(q: FischerQuote): string {
  const year = q.confidence === 'primary' ? /(1[89]\d\d|20\d\d)/.exec(q.cite)?.[1] : undefined;
  return year ? `— цитата, ${year}` : '— цитата';
}

/** Published taunt → what to show. `names.p` = the team member the line is about. */
export function resolveTaunt(t: Pick<Taunt, 'id' | 'event' | 'moveClass'>, names: { a: string; b: string; p?: string }): ResolvedTaunt | null {
  const ev = fischerEventOf(t.event, t.moveClass);
  if (t.id.startsWith('q-')) {
    const q = quoteById(t.id);
    if (!q) return null; // unknown or merely attributed: never shown
    return { text: q.ru, quote: q, cite: quoteCite(q), expr: ev === 'team_losing' || ev === 'long_think' ? 'smug' : 'neutral', event: ev };
  }
  const line = fischerLineById(t.id);
  if (!line) return null;
  const lineEvent = (Object.keys(FISCHER_LINES) as FischerEvent[]).find((k) => FISCHER_LINES[k].includes(line)) ?? ev;
  return { text: fillFischerLine(line.text, names), quote: null, cite: '', expr: lineEvent ? FISCHER_REACTION[lineEvent] : 'neutral', event: lineEvent };
}
