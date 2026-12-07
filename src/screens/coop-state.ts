/**
 * The coop screen's unified state over CoopGame (online) and CoopLocal (one device).
 */
import type { CoopGame, CoopLocal, CoopMode, CoopRole, CoopStatus, CoopTurn, Color, Seat, Taunt } from '../core/coop.ts';
import type { OnlineResult } from '../core/online.ts';
import type { MoveClass } from '../core/review.ts';


export type Src = { kind: 'online'; g: CoopGame } | { kind: 'local'; g: CoopLocal };

export interface UState {
  online: boolean;
  code: string;
  role: CoopRole | 'local';
  status: CoopStatus;
  game: number;
  teamColor: Color;
  hostName: string;
  guestName: string;
  moves: string[];
  turn: CoopTurn | null;
  result: OnlineResult | null;
  taunt: Taunt | null;
  bossThinking: boolean;
  verdicts: Record<number, MoveClass>;
  resignedBy: Seat | null;
  rematch: { me: boolean; partner: boolean };
  canTakeOver: boolean;
  partnerAwayMs: number;
  partnerPresent: boolean;
  solo: Seat | null;
  engineHolder: Seat;
  spectators: number;
  issue: string | null;
  path: 'direct' | 'relay' | null;
  /** the room's persona and stage (round 6) */
  mode: CoopMode;
  stage: 1 | 2;
  stageAt: number | null;
}

export function stateOf(src: Src): UState {
  if (src.kind === 'local') {
    const s = src.g.getState();
    return {
      online: false,
      code: '',
      role: 'local',
      status: s.result ? 'over' : 'playing',
      game: s.game,
      teamColor: s.teamColor,
      hostName: s.names[0],
      guestName: s.names[1],
      moves: s.moves,
      turn: s.turn,
      result: s.result,
      taunt: s.taunt,
      bossThinking: s.bossThinking,
      verdicts: s.verdicts,
      resignedBy: s.resignedBy,
      rematch: { me: false, partner: false },
      canTakeOver: false,
      partnerAwayMs: 0,
      partnerPresent: true,
      solo: null,
      engineHolder: 'host',
      spectators: 0,
      issue: null,
      path: null,
      mode: s.mode,
      stage: s.stage,
      stageAt: s.stageAt,
    };
  }
  const s = src.g.getState();
  return {
    online: true,
    code: s.code,
    role: s.role,
    status: s.status,
    game: s.game,
    teamColor: s.teamColor ?? 'w',
    hostName: s.hostName || 'Игрок',
    guestName: s.guestName || (s.role === 'host' ? 'Напарник' : 'Игрок'),
    moves: s.moves,
    turn: s.turn,
    result: s.result,
    taunt: s.taunt,
    bossThinking: s.bossThinking,
    verdicts: s.verdicts,
    resignedBy: s.resignedBy,
    rematch: s.rematch,
    canTakeOver: s.canTakeOver,
    partnerAwayMs: s.partnerAwayMs,
    partnerPresent: s.partnerPresent,
    solo: s.solo,
    engineHolder: s.engineHolder,
    spectators: s.spectators,
    issue: s.issue,
    path: s.path,
    mode: s.mode,
    stage: s.stage,
    stageAt: s.stageAt,
  };
}

