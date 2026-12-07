/**
 * «Вдвоём против стримера» (round 6): the bridge between the coop core (taunt events / ids, stages) and the
 * persona «The Sacrificer» (design/streamer.ts lines, chat, expressions, engine strength).
 *
 * - `STREAM_PERSONA` is the core config (CoopGame / CoopLocal `personas.stream`): stage 2 starts with the first
 *   team «Зевок», the boss reacts to its own moves (rook / sacrifice / capture), the transition holds the boss's
 *   next move 2.5 s, every team classification is published (both screens show the same ?? at the same time).
 * - `streamCatalogue()` — the engine holder's TauntCatalogue: picks the highest-priority matching event
 *   (`STREAM_EVENT_PRIORITY`, rook 54 > he_sacrifices 52 > best 50) with the DESIGN chances (quiet rook 25 %,
 *   good / inaccuracy 50 % in stage 1; stage 2 — quality-of-move lines 35 %, rook 50 %, own capture always).
 * - `resolveStreamTaunt()` — every client: published id → text + expression + stage of the line.
 * - Chat: `chatPick()` is seeded by (room, game, ply, slot), so both screens show the same message for the same
 *   moment without extra traffic.
 */
import {
  BOSS_NAME,
  CORRUPT_CHAT,
  CORRUPT_LINES,
  CORRUPT_REACTION,
  STREAM_CHAT,
  STREAM_EVENT_PRIORITY,
  STREAMER_LINES,
  STREAMER_PROFILE,
  STREAMER_REACTION,
  fillStreamLine,
  pickStreamLine,
  type ChatMood,
  type ChatMsg,
  type CorruptEvent,
  type StreamerExpression,
  type StreamEvent,
} from '../../design/streamer.ts';
import type { BossStage } from './boss.ts';
import type { CoopPersonaConfig, Taunt, TauntCatalogue, TauntContext, TauntEvent } from './coop.ts';
import type { MoveClass } from './review.ts';

/** Engine strength per stage (DESIGN: stage 1 UCI_Elo 2000 / 1.5 s, stage 2 full strength / 2.5 s). */
export const STREAM_STAGES: Record<1 | 2, BossStage> = {
  1: { elo: STREAMER_PROFILE.engine.phase1.elo, movetime: STREAMER_PROFILE.engine.phase1.movetimeMs },
  2: { elo: STREAMER_PROFILE.engine.phase2.elo, movetime: STREAMER_PROFILE.engine.phase2.movetimeMs },
};
/** The transition storyboard: the boss's first stage-2 move shows no earlier than this after the switch. */
export const STAGE_HOLD_MS = 2500;

export function streamEventOf(event: TauntEvent, moveClass: MoveClass | null): StreamEvent | null {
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
    case 'rook':
      return 'rook';
    case 'sacrifice':
      return 'he_sacrifices';
    case 'capture':
      return 'he_captures';
  }
  return null;
}

const QUALITY: ReadonlySet<StreamEvent> = new Set(['blunder', 'mistake', 'inaccuracy', 'good', 'excellent', 'best']);
const prio = (e: StreamEvent) => STREAM_EVENT_PRIORITY[e] ?? 0;

/** The engine holder's catalogue. */
export function streamCatalogue(random: () => number = Math.random): TauntCatalogue {
  return (ctx: TauntContext) => {
    const stage = ctx.stage ?? 1;
    const cands = (ctx.candidates?.length ? ctx.candidates : [ctx.event]).filter((e, i, a) => a.indexOf(e) === i);
    const opts: { core: TauntEvent; ev: StreamEvent }[] = [];
    for (const core of cands) {
      const ev = streamEventOf(core, core === 'move' || core === ctx.event ? ctx.moveClass : null);
      if (!ev || (stage === 2 && ev === 'game_start')) continue;
      if (ev === 'rook') {
        if (ctx.rook === 'quiet' && random() >= 0.25) continue;
        if (stage === 2 && random() >= 0.5) continue;
      }
      if (ev === 'he_captures' && stage === 1 && random() >= 0.5) continue;
      opts.push({ core, ev });
    }
    if (!opts.length) return null;
    opts.sort((a, b) => prio(b.ev) - prio(a.ev));
    // the escalating blunder always gets its (cut-off) stage-1 line, even if it also gave check
    const top = (stage === 1 && opts.find((o) => o.ev === 'blunder')) || opts[0];
    if (QUALITY.has(top.ev)) {
      if (stage === 1 && (top.ev === 'good' || top.ev === 'inaccuracy') && random() < 0.5) return null;
      if (stage === 2 && random() >= 0.35) return null;
    }
    const line = stage === 2 ? pickStreamLine(CORRUPT_LINES, top.ev as CorruptEvent, ctx.recentIds, random) : pickStreamLine(STREAMER_LINES, top.ev, ctx.recentIds, random);
    if (!line) return null;
    return top.core === ctx.event ? line.id : { event: top.core, ids: line.id };
  };
}

/** The core config of the persona (`CoopOptions.personas.stream` / `CoopLocalOptions.personas.stream`). */
export function streamPersonaConfig(random: () => number = Math.random): CoopPersonaConfig {
  return {
    catalogue: streamCatalogue(random),
    bossName: BOSS_NAME,
    pgnName: STREAMER_PROFILE.pgnName,
    pgnEvent: 'Вдвоём против стримера',
    pgnEventLocal: 'Вдвоём против стримера (одно устройство)',
    historyMode: 'stream',
    historyModeLocal: 'stream-local',
    escalateOn: 'blunder',
    bossReactions: true,
    stageHoldMs: STAGE_HOLD_MS,
    publishVerdicts: true,
  };
}

// ---------------------------------------------------------------- resolve (every client)

const LINE_INDEX = new Map<string, { event: StreamEvent | CorruptEvent; corrupt: boolean; text: string }>();
for (const [k, list] of Object.entries(STREAMER_LINES)) for (const l of list) LINE_INDEX.set(l.id, { event: k as StreamEvent, corrupt: false, text: l.text });
for (const [k, list] of Object.entries(CORRUPT_LINES)) for (const l of list) LINE_INDEX.set(l.id, { event: k as CorruptEvent, corrupt: true, text: l.text });

export interface ResolvedStreamLine {
  text: string;
  expr: StreamerExpression;
  event: StreamEvent | CorruptEvent;
  /** a stage-2 line (slow typing, no caret, corrupt portrait) */
  corrupt: boolean;
}

export function resolveStreamTaunt(t: Pick<Taunt, 'id'>, names: { a: string; b: string; p?: string }): ResolvedStreamLine | null {
  const l = LINE_INDEX.get(t.id);
  if (!l) return null;
  const expr = l.corrupt ? CORRUPT_REACTION[l.event as CorruptEvent] : STREAMER_REACTION[l.event as StreamEvent];
  return { text: fillStreamLine(l.text, names), expr, event: l.event, corrupt: l.corrupt };
}

/** The first stage-2 line (shown by every client at 2.9 s of the transition): deterministic by the escalation ply. */
export function enterLine(stageAt: number): { id: string; text: string } {
  const pool = CORRUPT_LINES.enter;
  return pool[Math.abs(stageAt) % pool.length];
}

// ---------------------------------------------------------------- chat

/** A string hash (FNV-1a, 32 bit). */
export function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** A chat message for (seed, mood): the same on every client for the same seed. */
export function chatPick(mood: ChatMood, seed: string): ChatMsg {
  const pool = STREAM_CHAT[mood];
  return pool[hash32(`${mood}|${seed}`) % pool.length];
}

/** Stage 2: the n-th message of the corrupt chat (in order, with repeats). */
export const corruptChat = (n: number): ChatMsg => CORRUPT_CHAT[((n % CORRUPT_CHAT.length) + CORRUPT_CHAT.length) % CORRUPT_CHAT.length];

/** Chat mood after a team move of class `cls`. */
export function teamChatMood(cls: MoveClass | null | undefined): ChatMood | null {
  if (!cls) return null;
  if (cls === 'best' || cls === 'excellent' || cls === 'good' || cls === 'only') return 'team_good';
  if (cls === 'inaccuracy' || cls === 'mistake' || cls === 'blunder') return 'team_bad';
  return null;
}

/** Nick colour: hue = hash(nick) % 360, s 70 %, l 68 % (dark) / 38 % (light). */
export function nickColor(nick: string, dark: boolean): string {
  let h = 0;
  for (const c of nick) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 70% ${dark ? 68 : 38}%)`;
}
