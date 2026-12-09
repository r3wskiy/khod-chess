# NOTES — core (chess-programmer)

UI-independent core lives in `src/core/`. All modules are typed, framework-free, and covered by
vitest (`npm test`). Real-engine smoke test: `npm run test:engine` (Node, real Stockfish WASM).

## Files

| file | purpose |
|---|---|
| `src/core/engine.ts` | Stockfish wrapper: UCI parsing, serial job queue, cancellation, White-POV scores |
| `src/core/review.ts` | win%, move classification, accuracy, `analyseGame()` |
| `src/core/trainer.ts` | «Мои ошибки» — Leitner spaced repetition |
| `src/core/history.ts` | saved games + progress stats |
| `src/core/game.ts` | game vs engine controller (chess.js) + event emitter, levels, PGN export |
| `src/core/notation.ts` | PGN/FEN parsing with Russian errors, UCI↔SAN helpers |
| `src/core/storage.ts` | key/value adapter (localStorage in try/catch → in-memory fallback), date helpers |
| `public/engine/engine-worker.js` | 20-line worker wrapper around stockfish (see "WASM loading") |

## Engine (`engine.ts`)

```ts
const engine = createEngine();              // Web Worker, URLs resolved from document.baseURI
await engine.init();                        // uci+isready; rejects 'Движок не запустился' after 30 s
await engine.newGame();                     // ucinewgame
const r = await engine.analyse(fen, { depth: 12, multipv: 2, key: 'live', onInfo: lines => … });
// r = { bestmove: 'e2e4' | null, lines: [{ pv: uci[], cp?, mate?, depth, multipv }] }
const uci = await engine.bestMove(fen, { elo: 1700, movetime: 400, signal });
engine.stop();      // cancels everything queued/running (rejects with EngineCancelledError)
```

- **Scores are White's point of view**: `cp > 0` / `mate > 0` = good for White. A position where the
  side to move is already checkmated (`score mate 0`) is reported as `cp: ±MATE_CP` (100000),
  `bestmove: null`. Use `formatScore()` from review.ts for display (`+0.35`, `#3`, `#−2`, `1-0`).
- **Serial queue**: every job (options + position + go + wait for bestmove) runs alone; calls can be
  fired concurrently.
- **Cancellation**: `analyse` with the same `key` (default `'analysis'`) cancels the previous one
  (running search gets `stop`). Different keys queue independently — review uses `key: 'review'`,
  so a live eval bar (`key: 'live'`) does not kill the review and vice versa. Every call accepts an
  `AbortSignal`. Cancelled calls reject with `EngineCancelledError` → check with `isCancelled(e)` and ignore.
- The queue is shared: an engine reply waits behind a running live analysis. Keep live analysis short
  (e.g. `movetime ≤ 1000` or depth ≤ 16) or cancel it before the engine moves.
- Transport is injectable (`new Engine(transport)`, `EngineTransport { post, onLine, terminate? }`).

### Engine option findings (Stockfish 18 Lite WASM, single-threaded)
`Threads` (1..1), `Hash` (16), `MultiPV` (1..256), `Skill Level` (0..20), `UCI_LimitStrength`,
**`UCI_Elo` 1320..3190**, `UCI_ShowWDL`, `Move Overhead`, `nodestime`, `Ponder`, `UCI_Chess960`.
- `bestMove({elo})`: elo ≥ 1320 → `UCI_LimitStrength=true` + `UCI_Elo` (clamped to 3190);
  elo < 1320 → `UCI_LimitStrength=false`, `Skill Level 0`; no elo → full strength (`Skill Level 20`).
- `analyse()` always runs at full strength.

### WASM loading (works under any served sub-path)
stockfish.js, when running as a worker, reads the wasm URL from **its own `location.hash`**
(`decodeURIComponent(hash)`), falling back to `<script path with .js→.wasm>`. No argument is needed,
but we always pass the absolute URL explicitly:
`new Worker(<base>/engine/engine-worker.js#<encodeURIComponent(<base>/engine/stockfish-18-lite-single.wasm)>)`
where `<base>` = `document.baseURI` (so `vite base: './'` + any sub-path works).
`engine-worker.js` patches `WebAssembly.instantiateStreaming` with an ArrayBuffer fallback and then
`importScripts('./stockfish-18-lite-single.js')`. Reason: stockfish's own loader has **no fallback**
when the server sends `.wasm` without `Content-Type: application/wasm` — verified in headless Chrome:
the plain worker hangs forever, the wrapper works (both MIME types, served from `/deep/sub/path/`).

## Review (`review.ts`)

- `winPercent(score)` → White win% (formula from PRODUCT.md, mate ±100). `winPercentFor(score, color)`.
- `classifyMove(evalBefore, evalAfter, bestUci, playedUci, sideToMove, secondBestGap?)` →
  `'only'|'best'|'excellent'|'good'|'inaccuracy'|'mistake'|'blunder'`; labels in `CLASS_LABELS`
  (Единственный/Лучший/Отличный/Хороший/Неточность/Ошибка/Зевок).
  played = best → `best`, or `only` when best line beats the 2nd by ≥ 15 win% (`ONLY_MOVE_GAP`).
  Positions with a single engine line (one legal move) never get `only`.
- `moveAccuracy(loss)`, `gameAccuracy(accs, weights?)` = (weighted mean + harmonic mean)/2 as lichess;
  `volatilityWeights(whiteWins)` = lichess sliding-window std-dev weights. **Decision**: a move equal
  to the engine's best has loss 0 → accuracy 100 (avoids "Лучший" with 97% due to depth noise).
- `analyseGame(pgn | moves[], engine, onProgress?, {depth=12, multipv=2, signal, startFen})` →
  `GameReview { startFen, headers, plies[], evals[] (White POV, plies+1), whiteWins[], white, black }`.
  `ReviewPly { ply, moveNumber, color, san, uci, fenBefore, fenAfter, evalBefore, evalAfter, best,
  bestSan, lines, secondBestGap, loss, class, accuracy }`, `SideSummary { accuracy, counts }`.
  Checkmate/stalemate positions are scored without the engine. Throws `Error` with Russian text on bad input.
  Real engine: 14-ply game in ~1 s in Node (depth 12, multipv 2).
- «Попробовать снова»: `game.newGame({ fen: ply.fenBefore, playerColor: ply.color, level })`.

## Trainer (`trainer.ts`)

`new Trainer(store?)`; `addFromReview(review, playerColor, {gameId?, today?}) → new count`
(player's `mistake`/`blunder` only); `due(today?)`, `get(id)`, `all()`, `isSolution(puzzle, uci)`,
`grade(id, solved, today?)`, `remove`, `clear`, `stats(today?) → {total, due, byBox, streak, bestStreak, mastered}`.
- Dates are local `'YYYY-MM-DD'` strings (`dayKey()`).
- Leitner: new → box 0, due today. Solved from box b → due `today + [1,3,7,14][b]`, box+1 (max 3).
  Failed → box 0, due tomorrow, streak (серия) resets.
- Dedupe by FEN (board/side/castling/ep; move counters ignored). Same mistake again → existing puzzle
  goes back to box 0 and is due today.
- `accept` = best move + the 2nd engine line if it is within 2 win% (so near-equal moves count).

## History (`history.ts`)

`new GameHistory(store?)`; `add({pgn, result, playerColor, level?, reason?, accuracy?, blunders?, mistakes?, plies?, date?})`,
`update(id, patch)` (attach accuracy/blunders after review), `get`, `list()` (newest first), `remove`, `clear`,
`stats(trendLength=30) → {games, wins, losses, draws, accuracyTrend[{id,date,accuracy}] (oldest→newest),
avgAccuracy, recentAccuracy (last 5), previousAccuracy (5 before), avgBlunders, byLevel{level:{games,wins,losses,draws}}}`.
Unfinished (`*`) games are not counted in results. Max 300 games kept.

## Game (`game.ts`)

```ts
const game = new GameController(engine);          // any { bestMove(fen, opts) } works
game.on('move', ({ move, by }) => …);              // also: undo, thinking, gameover, newgame, change, error
await game.newGame({ playerColor: 'b', level: 4, fen? });  // engine moves first if needed
await game.playerMove('e4' | 'e2e4' | { from, to, promotion });  // null if illegal / not your turn
game.undo(); game.resign(); await game.hint(); game.pgn(); game.status();
```
- `LEVELS` 1..6 → ~800, 1100, 1400, 1700, 2000, 2400 (labels Новичок … Мастер).
  Levels 1–2 are below the engine's UCI_Elo floor: Skill Level 0 + a 25% / 10% chance of a random
  legal move (`randomMoveChance`). Movetime 100…1000 ms by level.
- `status()` → `{ over, result: '1-0'|'0-1'|'1/2-1/2'|'*', reason?, winner? }`; reasons
  `checkmate|stalemate|threefold|fifty-moves|insufficient|resign`, Russian in `REASON_LABELS`.
  **Decision**: threefold repetition and the 50-move rule end the game automatically (no claim button).
- `undo()`: takes back the player's move + engine reply; while the engine is thinking it takes back only
  the player's move and discards the stale reply. Never undoes the engine's first move alone (player = Black). Disabled after resignation.
- `playerMove` emits `move` synchronously; the returned promise resolves after the engine reply.
  `isPlayerTurn()`, `isThinking()`, `legalMoves(square?)`, `isPromotion(from, to)` for the board UI.
- `pgn()`: Seven Tag Roster (Event «Партия с компьютером», Site «Ход», White/Black «Игрок» /
  «Stockfish 18 (уровень N, ~Elo)»), SetUp/FEN for custom starts, Termination (Russian).
- Import: `parsePgn(text)`, `parseFen(text)`, `detectImport(text)` → `{ok, value} | {ok:false, error}`
  with Russian messages (e.g. «Недопустимый ход в PGN: Ke3», «На доске нет белого короля»,
  «Невозможная позиция: король стороны, которая не ходит, под шахом»).

## Storage
`createStore()` probes localStorage (all calls in try/catch); falls back to memory (`store.persistent === false`
→ UI may show «Прогресс не сохранится»). Keys prefixed `khod:` (`khod:trainer.v1`, `khod:history.v1`).

## Core additions in phase 2
- `GameController`: `opponent: 'engine' | 'human'` (`newGame({ opponent })`) — two players on one board,
  used when the engine fails; `undo()` takes back one ply, `resign()` = side to move resigns.
- `snapshot()` / `restore(snapshot)` (`GameSnapshot`: startFen, SAN moves, playerColor, level, opponent,
  hintsUsed, startedAt) — used to persist the unfinished game.
- **Bug fixed**: a player move made while `newGame()` was still awaiting `engine.newGame()` (ucinewgame
  queued behind the live analysis) made the controller start a *second* engine turn → stale reply →
  uncaught `Invalid move`. `newGame` now checks gen/thinking after the await. Test in `tests/game.test.ts`.
- `createWorkerTransport`: `worker.onerror` calls `preventDefault()` (failure is handled by the init timeout
  → UI «Движок недоступен», no uncaught error in the console).

## UI (phase 2)

Vanilla TS + DOM, no framework. `vite.config.ts`: `base: './'`. Entry `index.html` → `src/main.ts`
(imports `design/tokens.css`, then `src/styles.css`). Pieces from `design/pieces.ts` (`pieceUrl`, data: URLs).

| file | purpose |
|---|---|
| `src/main.ts` | shell: top bar (logo, tabs, theme ◐, settings, «О программе»), bottom tabs on phones, `<dialog>`s, global keys, screen switching (last tab remembered in `khod:ui.tab`) |
| `src/app.ts` | shared context: `store`, `history`, `trainer`, `engine` + `engineState` (`loading/ready/failed`, init timeout 20 s), `delayedEngine` (MoveProvider with 0.45–0.9 s natural delay, abortable), `settings` (`khod:settings.v1`: color, level, evalBar, badges, boardTheme, theme), `go(screen, params)` navigation, `Screen` interface |
| `src/board.ts` | `Board`: squares + absolutely positioned piece `<img>`s (diffed, slide via CSS transform 120 ms, instant after a drop), click-to-move and pointer drag (touch works; `touch-action: none`), dots/capture rings, last move, check glow, hint square, SVG arrows (`best` green / `bad` orange / `hint`), board badge (40% of a square, top-right corner), built-in promotion picker, coordinates, `setOrientation/flip`. Rules-agnostic: `movesFrom(sq)` + `onMove(from,to,promo)`. `kingSquare(fen,color)` helper |
| `src/evalbar.ts` | `EvalBar` (win% from review.ts; vertical 14 px, horizontal 8 px on phones via CSS; `setVisible` uses visibility so the board never shifts; flips with the board) |
| `src/graph.ts` | `EvalGraph` (SVG in real pixels via ResizeObserver; area/curve/marks for ?!/?/??; current line; hover cursor + tooltip «12. Кf3 · +0.40»; click selects) |
| `src/ui/dom.ts` | `h()` element helper, `sanRu()` (display SAN with Кр/Ф/Л/С/К; PGN stays English), badges, `copyText`/`copyButton` (clipboard API → execCommand fallback, «Скопировано»), `confirmButton` (2-click instead of confirm()), icons, `plural()` |
| `src/ui/movelist.ts` | `MoveList` (grid 36px 1fr 1fr; horizontal strip on phones; badges; pending marker; auto-scroll inside the list only) |
| `src/ui/boardview.ts` | `boardColumn()` (phone player strips + eval bar + board), `toggle()`, `segmented()` |
| `src/screens/play.ts` | Игра |
| `src/screens/review.ts` | Разбор |
| `src/screens/train.ts` | Тренировка |
| `src/screens/progress.ts` | Прогресс |

### Игра — engine queue usage (never blocks/garbles the reply)
- Live analysis only when eval bar or badges are on and the opponent is the engine.
- Player's turn: `analyse(fen, {depth 14, movetime 700, multipv 2, key 'live'})` (cached per FEN promise).
- After the player's move: the cached `live` result of the position *before* + `analyse(after, {depth 11,
  movetime 350, key 'badge'})` → `classifyMove()` → badge. Both jobs are short and serial in the queue;
  the engine reply (`bestMove`, full serial job) runs after them; the natural delay (`delayedEngine`)
  absorbs most of that time. Results are dropped if the game changed (gen counter / fen check).
- Hints: `game.hint(600)`, 3 per game, arrow + hint square. Undo, resign (2-click), flip, ←/→/Home/End
  browse history (board read-only while browsing), F flips.
- Unfinished game persisted in `khod:game.current.v1` (`{snap, badges}`) on every change; restored on load
  (engine moves if it is its turn). Finished games vs engine go to `GameHistory` (two-player games are not saved).
- Engine failure → notice, current game switches to two-player mode, hints/eval/badges off.

### Разбор
- Input: textarea (PGN or FEN, `detectImport`), «Последняя партия», params from Игра / Прогресс.
  Invalid input keeps the current game and shows the Russian error.
- `analyseGame(pgn, engine, progress, {signal})` with progress bar «Анализ: n / N» and «Отмена» (AbortController).
  Reviews of saved games are cached in memory by game id.
- After the first review of a saved game: `history.update(id, {accuracy, blunders, mistakes})` (player's side);
  games played in the app (`level` set) → `trainer.addFromReview` automatically (only on the first review,
  so re-opening a game does not reset puzzles to box 0). Imported games: «Добавить ошибки в тренировку»
  with a Белые/Чёрные choice (default from headers «Игрок»).
- Selected move: badge, «Лучше было X, оценка Y. После хода в партии Z», green best-move arrow, orange arrow
  for the played ?!/?/?? move, «Попробовать снова» → Игра from `fenBefore` as the mover.
- FEN import: one position, depth 18/3 s multipv 3 lines + arrow, «Играть отсюда».
- Copy PGN / FEN buttons.

### Тренировка
`trainer.due()` first puzzle; board oriented to the side to move; the move is checked with
`trainer.isSolution`, graded immediately (`grade(id, ok)`); «Показать ответ» counts as failed.
Counters: серия (streak), на сегодня (due), всего в колоде; Leitner boxes 1/3/7/14 дн. Empty states:
no puzzles at all (explains where they come from) / nothing due today (next date). Board hidden in empty states.

### Прогресс
3 tiles (партий with W/D/L, средняя точность with Δ vs previous 5, зевков на партию: last 5 vs previous 5),
accuracy trend (SVG sized by ResizeObserver), results by level, last 20 games (click «Разбор» → Разбор + analysis).
Notice when storage is not persistent.

### Deviations from DESIGN.md (deliberate)
- `--board-size` on the game grid is `min(88vh, 60vw, 100vh − 104px, 100vw − 530px)`: the token alone made the
  page scroll at 1400×900 and overflow at 700–1000 px widths.
- Move list / explanations use Russian piece letters (as in the design mock «Кf3»); PGN/clipboard stay standard.
- Import/export panel lives in Разбор (task spec), not in Прогресс.
- Settings dialog (⚙) holds theme (system/light/dark), board theme, toggles, «О программе»; theme ◐ button toggles light/dark.
- Phone header keeps a 48px top bar (logo + icons) since tabs move to the bottom.

### Verification
`npx tsc --noEmit`, `npx vitest run` (72 tests), `npm run build`; Playwright (Chromium 1243) against `dist`
served from `/a/b/`: play vs engine (click + drag + touch tap), badges, hint, keyboard, resign → review,
graph hover/click, copy PGN, FEN import, bad PGN error, training, progress chart, promotion picker,
reload persistence, engine blocked → two-player mode, desktop 1400×900 and phone 390×844, light/dark — no console errors.

## Bug fixes (tester report BUGS.md, all 11 fixed)
- `parseFen`: completes short FENs (placement only / 4 fields), drops impossible castling rights and en-passant
  squares → `ParseResult.notes` (Russian). `parsePgn` applies the same to the `[FEN]` tag, splits multi-game files
  (`splitPgnGames`) and loads the first game (note «В PGN несколько партий, загружена первая»). `detectImport` returns
  `{kind:'pgn', chess, pgn: firstGameText}` + `notes`; Разбор shows notes in `.import-note`.
- `createStore`: keys whose write failed are read from memory (quota).
- Board: `MoveTarget.alias` (castling by king→rook), `.edge-r` badge on phones.
- Игра: game saved to history on every `gameover` (flag per game), repeat hint press is free.
- Verification: tsc, vitest 161/161, build, test:engine, engine-tester, all 7 e2e scripts pass.

## Round 2 — phase A: drag animation + board events (`src/board.ts`, `src/styles.css`)

- Drag: after 4 px the piece lifts (inline `transform: translate(px) scale(--drag-scale)` written in rAF), drop
  shadow, ghost copy (`img.ghost`, not `.piece`) on the origin square, `.board.grabbing` cursor (and `.can-grab`
  on hover over a movable piece, mouse only), `.sq.over` outline only on a legal target/alias under the pointer.
  Legal drop → `.settling` (transform transition `--t-settle`), illegal drop / pointercancel / cancelled picker /
  move refused by the owner → `.returning` (`--t-return`, ease-out). Captured pieces become `.captured` (class
  `piece` removed — e2e `screenPieces` ignores them) positioned with the `translate` property, keyframe fade +
  scale-down, removed on animationend (600 ms fallback). Rook slides on castling (diff matching), king in check
  pulses (`.sq.chk` animation, restarted when the check square changes).
- Tunables (CSS custom properties, all with fallbacks in styles.css — define them in `design/tokens.css :root`):
  `--drag-scale 1.12`, `--drag-shadow`, `--drag-ghost-opacity .35`, `--drag-over-width 3px`, `--drag-over-color`,
  `--t-settle 120ms`, `--t-return 180ms`, `--ease-out`, `--t-capture 160ms`, `--capture-scale .6`,
  `--t-check-pulse 700ms`, `--check-pulse-count 2`, `--check-pulse-size 2.2cqw`. JS reads `--drag-scale`,
  `--t-settle`, `--t-return`.
- prefers-reduced-motion: `setPosition` does not animate, lift scale = 1, no capture fade / check pulse
  (plus the global 0 ms rule in tokens.css). The piece still follows the pointer (direct manipulation).
- **Events for sounds**: `board.on(type, fn) → unsubscribe`.
  - `'move'`: `BoardMoveEvent { from, to, kind, capture, castle, promotion, check, by: 'user'|'external', color }`,
    `kind` priority `check > promote > castle > capture > move`. Emitted by `setPosition` when the new placement
    is exactly one move from the old one (`describeMove()` — every changed square must be explained by from/to,
    castling rook, en-passant square), so re-renders, new games, jumps and two-ply undos are silent.
    `by: 'user'` when `setPosition` runs inside the owner's `onMove` (drag/click/picker), else `'external'`
    (engine, opponent, review navigation). Pass `setPosition(fen, { silent: true })` to suppress.
  - `'illegal'`: `{ from, to }` — drop on a non-legal square (not the origin) or the owner refused the move.
  - `'pickup'`: `{ square }` — a drag started.
- Exports: `describeMove`, `parsePlacement` (unit-tested in `tests/board-events.test.ts`).

## Round 2 — phase B: online core

### `src/core/platform.ts`
`getRoom(timeoutMs=4000) → Promise<RoomTransport|null>`, `getDesktop() → Promise<DesktopCapability|null>`,
`installState(desktop) → 'available'|'installed'|…|null`, `useCapability(name, accept?, timeoutMs?)`,
`waitForClaude()`. Polls for `window.claude.use` (it appears after first paint), races `use()` against a timeout,
never throws; `null`, `'not_granted'`, a rejection, a sync throw or a wrong shape → `null`. Successes are cached,
nulls are not (call again later). When `getRoom()` is null show `ONLINE_UNAVAILABLE` (online.ts).

### `src/core/online.ts`
```ts
const g = new OnlineGame(transport /* getRoom() or FakeRoomHub client */, { store /* createStore() */ });
const code = await g.create({ name, color: 'w'|'b'|'random', timeControl: { base: 300_000, inc: 3_000 } | null });
await g.join(code, name);               // guest, or spectator if two players are already bound; resumes a saved code
g.on('change', (s: OnlineState) => …);  // + move, status, opponentJoined, opponentLeft, opponentReturned,
                                        //   drawOffered, drawDeclined, rematchOffered, newGame, gameover, role
g.move('e2e4' | { from, to, promotion }) → SAN | null;   g.isMyTurn(); g.legalMoves(sq?) (chess.js verbose)
g.resign(); g.offerDraw(); g.acceptDraw(); g.declineDraw(); g.requestRematch(); g.leave(); g.forget(code)
g.getState(); g.clocks() /* poll in rAF */; g.fen(); g.chess() /* copy */; g.pgnMoves(); g.presenceSize()
savedOnlineGames(store) → [{ code, role, opponentName, plies, savedAt, over }]   // «Продолжить» list
generateCode(), normalizeCode(input) → code|null ('AB3-K7Q ' ok), roomName(code) = 'g-'+code,
computeResult(moves, whiteInfo, blackInfo), parsePresence(raw), STATUS_LABELS, ONLINE_UNAVAILABLE
```
- `OnlineState { code, role, status, game, myColor, myName, white, black, opponentName, opponentPresent, moves (UCI),
  fen, turn, result: {result, reason, winner?}|null, drawOffer: 'me'|'opponent'|null, rematch: {me, opponent},
  clock: {w, b, running, tc}|null, spectators, connected }`.
- Status: `connecting → waiting → playing ⇄ opponent-away (5 s without the opponent) / offline (own link) → over`, `left`.
  Russian strings in `STATUS_LABELS`.
- Presence (absolute, re-published on every change + heartbeat every 2 s): `{v:1, role, cid (persistent client id —
  a hint only), sid (per connection), since, name, game, c0 (host colour in game 0), color, mv (packed moves), seq, hb,
  tc, opp (bound opponent cid — hint), oid (bound opponent's platform identity), ki/kv (seat chain link),
  resign/flag/claim/drawOffer/drawAccept/drawDecline (ply numbers), rematch (game no.), clock {rem, ply}}`.
  *Updated by the round-2 fixes — see «Round 2 — fixes» below* (packed moves, identity, result rule).
- Merging: an opponent list is accepted only if ours is its prefix and the extra moves are legal moves of the
  opponent's colour; stale seq (same peer + sid) ignored. Host binds the first guest (`opp`); a guest whose host bound
  someone else, or that sees an earlier/bound guest, becomes a spectator. Spectators show the longer of the two
  lists when one extends the other.
- Result = `computeResult`: earliest terminal event by ply (see «Result rule» below). Reasons add
  `'timeout'|'agreement'` to `GameOverReason` (labels «Время истекло», «Ничья по соглашению»).
- Rematch: both `requestRematch()` → `game+1`, colours swap (parity of `game`), moves/flags/clock reset.
- Clocks: run from ply 2. Each side measures its own think time locally, publishes `rem` after its move
  (+inc); the opponent's clock is estimated from its published rem minus the time since our move. The
  owner flags its own clock (tick 250 ms; `move()` after zero flags instead); the other side claims (see below).
- Persistence: `khod:online.v1` = `{cid, games: [≤10 records]}`; rejoin with the same code restores role,
  colour, name, moves, flags, clock. Moves made while offline are kept and delivered on reconnect.
- Finished online games are not written to `GameHistory` by the core — the UI should do it on `gameover`
  (PGN from `pgnMoves()`, names from state).

### `src/core/room-fake.ts`
`new FakeRoomHub({ latency: ms | () => ms, dropRate: 0..1, random })`, `hub.client(label)` → `RoomTransport` with
`disconnect()`, `reconnect()` (same peer id, server forgot presence), `dropRate` override, `failJoin`;
`hub.client(label, { user })` stamps `by` (default null); each client = one document with a stable `peer`;
`hub.members(room)`, `hub.dropped`. Room names validated like the platform. Usable in the browser for a dev
"two boards on one page" mode.

### Tests (round 2)
`tests/online.test.ts` (44: codes, parsePresence garbage table, computeResult, full game + spectator,
forged/garbage presence, third player, two simultaneous guests, simultaneous move+resign / draw offers / rematch,
50 % drops + reordering over 40 plies, disconnect/offline moves/reconnect, reload host & guest, resign, draw
decline/stale/accept, rematch colour swap, clocks increment + flag, 300-ply payload < 4 KiB, errors, leave,
fake hub), `tests/platform.test.ts` (9), `tests/board-events.test.ts` (6). Total vitest 220.

## Round 2 — phase C: UI (menu, bots, sounds, online, settings, install)

| file | purpose |
|---|---|
| `src/screens/menu.ts` | «Меню» (start screen): greeting by hour, «Продолжить партию» card (newest of the unfinished bot game `readSavedBotGame()` / live online game `activeOnlineSummary()` / saved online record in `khod:online.v1` → rejoin by code), 6 tiles (train due count, progress caption), install button, Enter = continue |
| `src/screens/bots.ts` | «Играть с ботом»: 6 cards from `design/bots.ts` (radiogroup, ←→↑↓, Enter / double-click = start), colour (kings on discs), time control, eval/badge toggles, summary; choice saved in settings (`level`, `color`, `time`) → `go('play', { play: { playerColor, level, tc } })` |
| `src/screens/online.ts` | «Игра по сети»: `OnlineView` (lobby → waiting → game, one per player) + screen; `activeOnlineSummary()` |
| `src/core/room-broadcast.ts` | dev `RoomTransport` over BroadcastChannel (tabs of one browser profile) |
| `src/sound.ts` | `unlockAudio()` (gesture only), `sfx(name, delayMs)`, `wireBoardSounds(board, quiet)`, `resultSound(winner, me)`, `initSound()`; test hook `window.__khodSound(name)` |
| `src/ui/widgets.ts` | `botIcon`, `botFor`, `ClockView` + `fmtClock` (m:ss, < 20 s → 19.4), `avatar` (letter + hash colour + connection dot), `miniBoard`, `colorPicker`, `timePicker`, `pageHead` («‹ Меню» + title) |

- **Navigation**: `ScreenId` adds `menu | bots | online`; tabs `Меню · Игра · Разбор · Тренировка · Прогресс` (bots/online
  highlight Меню); logo = Меню; Esc on bots/online = Меню. Always opens on Меню (`ui.tab` no longer used).
  Header: sound (aria-pressed) · theme · settings (the «О программе» icon moved into the settings dialog).
- **Settings** (`khod:settings.v1`): + `time`, `sound` (default on), `volume` (0.7), `onlineName`, `onlineColor`,
  `onlineTime`; values validated on load. Dialog sections: Звук (switch, volume slider + ▶ test, release plays `move`),
  Внешний вид (theme, board), Игра с ботом (eval bar, badges), keys, «О программе» (licences).
- **Sounds**: one `AudioContext` created/resumed in a capture-phase pointerdown/keydown listener; nothing plays
  before the first gesture; master `GainNode` = volume. Board `move` events → `kind` sound (check > promote > castle >
  capture > move), `illegal` events (drop on another square) → `illegal`. Silent: history browsing (←/→/list clicks in
  Игра and online), undo, Разбор (no sounds wired there). Result sound 150 ms after the move: win/lose/draw relative to
  the player (two-player board: win/draw; spectators: draw). `start` on a new bot game / online rematch, `hint`,
  trainer `correct`/`wrong`, `opponentJoined`.
- **Bot clocks** (`play.ts`): `PlayRequest.tc`; clocks start after both first moves (same as online), the side to
  move is charged (bot = while it thinks, incl. the natural delay), + increment after a move; they run only while Игра
  is visible; undo keeps the times; flag → `GameController.flag(color)` (new; loss on time, draw vs a lone king,
  reason `timeout`, engine cancelled) → history. Saved with the game (`clock: {tc, w, b}`, `savedAt`). Setup panel
  «Новая партия» also has «Контроль времени» and «Все соперники» (→ bot picker). Opponent card: bot icon 40 + name +
  «≈ Elo · уровень N», «Вы» card with the clock when timed; phone strips get icon/clocks.
- **Board motion**: tokens wired in `styles.css :root` (`--drag-scale: var(--lift-scale)`, `--drag-shadow: var(--lift-shadow)`,
  ghost, outline 5% of a square in `--sq-hover`, `--t-return: var(--t-snapback)`, `--t-check-pulse: var(--t-pulse)`,
  one pulse, capture scale .85 with `--ease-in`). Board changes: drag threshold mouse 3 px / touch 6 px; touch lift
  `--lift-scale-touch` (1.35) and 0.38 square above the finger; `.board.ext` (non-user moves) slides with
  `--t-slide-opp` 180 ms; promoted piece `pop` (scale property, transform holds the square); last-move fade-in;
  a re-render during a drag now snaps the dragged piece back instead of leaving it mid-air.
- **Online UI**: lobby = name row (remembered) + «Создать партию» (colour, time) → 6 code tiles, «Скопировать код»
  (1.5 s «Скопировано»), «Отменить» (leave + forget), status dot; «Войти в партию» (code field cleaned to [0-9a-z],
  6 chars enable «Войти», Enter); no host after 6 s → «Партия с таким кодом не найдена…». Opponent joined → sound,
  board after 600 ms (scheduled once — heartbeat `change` events must not postpone it). Game: board (`movesFrom` /
  `onMove` → `g.move`), the board is touched only when fen/last move/orientation change (heartbeats would otherwise
  cancel drags), clocks polled every 100 ms, cards with connection dot and «не в сети m:ss», banners (draw offer
  accept/decline, own offer, opponent away, offline, spectator, transient «Соперник отклонил ничью», game over with
  Реванш/Разбор/В меню, opponent's rematch Играть/Нет), «Предложить ничью» / «Сдаться» (2-click), code chip (copy),
  spectators count, «Выйти из партии» (2-click; saved for rejoin). Finished games → `GameHistory` once per
  `code:game` (`khod:online.saved.v1`), PGN Event «Партия по сети» with both names; «Разбор» opens it. Hints/undo/eval
  bar/badges are not offered online. The online game keeps running when you switch tabs.
- **Unavailable / dev**: `getRoom()` null → `ONLINE_UNAVAILABLE`. Only with `#dev-online` two links appear:
  «Демо: два игрока на одной странице» (two `OnlineView`s on a `FakeRoomHub`, memory stores, names Аня/Борис, code
  auto-filled) and «Демо: две вкладки этого браузера» (BroadcastChannel transport + memory store so each tab has its
  own client id).
- **Install**: Меню footer button from `getDesktop()` + `installState()`: `available` → «Установить приложение»
  (`install.request()` or `install.install()` on click; «Устанавливаем…», error line), `installed` → «Открыть приложение»
  (`install.open()`); hidden without `desktop` and inside the app window. In the app window (`desktop.app`) main.ts
  draws `design/appicon.svg` (`?raw` → data URL → Image → 256 px canvas) and calls `desktop.app.dock.setIcon(pngDataUrl)`
  once; errors are caught. `window.setOptions` is never called.

### Deviations (round 2)
- «Отозвать» for one's own draw offer is not offered: the core has no withdraw (the offer expires with the next move).
- Online opponent names are not declined: the continue card says «Против: Аня» (bot names use a genitive table).
- Tab bar highlights «Меню» on the bot picker and the online screens (they are menu sub-pages).
- Bot clocks pause while Игра is hidden (it is a trainer; the online clocks of course do not pause).
- `setIcon` receives a PNG **data URL** (the platform type is unknown; the call is wrapped in try/catch).

### Verification (round 2)
`npx tsc --noEmit`, `npx vitest run` 221/221 (+1: `GameController.flag`), `npm run build`, all 8 e2e scripts pass
(see BUGS.md «Round 2 — e2e adjustments»), `tests/e2e/round2-ui.mjs` 71 checks, no console errors/warnings.
Screenshots: `/mnt/project-files/chess/screenshots/round2-ui/`.

## Round 2 — fixes (tester BUG-012 … BUG-022)

### Online identity (`src/core/online.ts`, `src/core/seat.ts`)
- **Nothing inside presence is trusted for identity.** `cid`, `sid`, `opp`, `since` are self-declared hints (used only
  for a client's decisions about itself: «did the host choose me?», guest/spectator tie-breaks before any binding).
- The platform stamps every peer with unforgeable fields: `peer` (one open document; stable across reconnects for the
  document's life, new on reload / new tab) and `by` (durable user id; non-null only when the artifact declares the
  `user` capability — publish with `capabilities: {room:{}, user:{}, desktop:{}}`). `RoomPeer` carries both.
- **Seat binding** (`SeatBinding {peer, by, ki, kv}`, persisted as `oppSeat`): first contact is trust-on-first-use (the
  host binds the first guest, the guest binds the host; spectators bind the earliest host and follow the guest the host
  publishes in `oid`). Afterwards a presence counts as the opponent only if, in this order:
  1. `by` equals the bound `by` (reloads keep `by` — no secret needed);
  2. it presents a **strictly later link** of the seat's hash chain than the last verified one (the deepest wins; a tie
     between two other documents binds nobody new);
  3. it comes from the bound `peer` (same document, e.g. after a reconnect).
- **Seat chain** (`seat.ts`): at seat creation a 128-bit secret S is stored in the player's own localStorage
  (`khod:online.v1` record); link i = H^(1024−i)(S), H = SHA-256/128 (sync implementation, tested against WebCrypto).
  Link 0 is published at creation; every new document of the player publishes the next index (`ki` saved + 1). Anyone can
  verify H^(i−j)(link_i) = link_j, only the secret holder can produce an index never published. A peer copying the
  current link gets at most the same index → never "later". If the owner sees its current link published by another
  document it publishes the next one (rate-limited 1.5 s), so even a copy made while the opponent was offline loses
  the tie. If the owner sees a *later* link of its own chain, that is its own newer tab → the older document stops
  (`superseded` event, status `left`, UI banner «Партия открыта в другой вкладке»). 1023 reloads per game.
- Why no «gone > 5 s» rule: possession of the next link is already proof; a delay would only slow reloads.
- Legacy records without `oppSeat` bind once by `cid` (TOFU), then by platform identity.
- Limits: first contact is TOFU (whoever has the code and joins first is the guest; `since` is self-declared); a bound
  opponent running a modified client can still lie about its own clock / resign — out of scope.

### Result rule (BUG-012) — absolute-state merge
`computeResult(moves, w, b) → {result, reason, winner?, ply} | null`. Events: resign/flag at their ply; `claim` by X at k
= flag of the side to move at k (ignored if X is to move); draw agreement at k = offer at k by one side + accept (or
offer) at k by the other, **void if anyone but the offerer moved after k** (valid for n ≤ k, or n = k+1 with the offerer
to move at k — its move was in flight when the accept was sent); chess.js end of the full list (ply n); `MAX_PLIES`
(1000) → draw `move-limit` («Предел длины партии»). Earliest ply wins; ties: chess end, resign W/B, flag W/B,
agreement. Every client cuts its move list at the end ply and refuses moves past it, so all converge. A client's
result is only ever replaced by one at an earlier ply (or same ply by the tie order) → `resultChanged` event (the UI
updates the history record); `gameover` stays once per game.

### Persistence, clocks, sounds (BUG-014/015/016/020)
- Saved record adds `result` (+ply), `endClock`, `claim`, `oppTurnStart`, `oppClock`, `oppSeat`, `secret`, `ki`.
  `isSavedOver(record)` (exported) = persisted result, own resign/flag or finished position — used by
  `savedOnlineGames()` and the menu's continue card.
- Opponent's clock = its last published `rem` (kept while it is away / across reloads) minus the time since our last
  move (persisted wall time). Auto **time claim**: opponent away (status `opponent-away`) and its clock ≤ −1 s
  (`CLAIM_GRACE_AWAY`), or present but not flagging for 5 s (`CLAIM_GRACE_PRESENT`, frozen tab) → `claim` → 1-0/0-1
  «Время истекло», draw if the claimant has only its king. Clocks freeze at the end (`endClock`).
- `gameover` only for live transitions (`seenLive`: the game was seen unfinished in this session) → no result sound
  when a finished game is re-opened or a spectator arrives after the end.

### Wire format (BUG-017)
`mv` = base64url, 2 bytes per ply (from 6 bits | to 6 bits | promotion 3 bits), ≈ 2.67 chars/ply (`encodeMoves`,
`decodeMoves`, `wirePresence(p)`); a plain `moves` array is still accepted on input. 600 plies ≈ 2 KB; worst-case
presence (24 emoji, every field maxed) ≤ 4096 UTF-8 bytes at 1000 plies. `parsePresence` checks UTF-8 bytes.

### Names, PGN, board (BUG-018/019/021/022)
- `cleanName`: strips `\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}`, collapses `\p{Zs}`, ≤ 24 grapheme clusters
  (Intl.Segmenter; fallback `graphemesFallback` = code points + combining marks/VS/skin tones) and ≤ 48 UTF-16 units.
- `pgnTagValue(v)` (notation.ts) escapes `\` and `"` for tag values (chess.js `setHeader` writes verbatim); `parsePgn`
  unescapes such tag lines itself (chess.js 1.4's grammar rejects `\"`) and sets them after loading.
- Board: `closePromo(restore = true)` puts the pawn back unless the promotion is being committed (game end / re-render
  with the picker open); `onDown` ignores pointers other than the dragging one.

### Tests
`tests/online-identity.test.ts` (sha256, chain, encoding round-trip, 600/1000-ply worst-case size, real 600-ply game,
`by` reload without secret, other-user copy, reload reclaim + copy of the new link, tie while the host was offline,
second tab supersedes, both reload, result precedence incl. accept vs. the offerer's mate, lone-king claim, restored
finished game silent, late spectator silent, clock after reload + claim), `tests/pgn-escape.test.ts`.

## Round 3 — standalone: website (GitHub Pages), desktop app, P2P online play

Goal: «Ход» works without Claude. The Claude-artifact build is unchanged in behaviour (`npm run build` → `dist/`, no SW,
no manifest, no PeerJS code — checked by grepping the bundle).

### Targets
| command | output | online transport | extras |
|---|---|---|---|
| `npm run build` | `dist/` (artifact) | platform `room` (`getRoom()`) | Google Fonts @import |
| `npm run build:web` (= `vite build --mode web`) | `dist-web/` (site + desktop) | WebRTC / PeerJS (`room-p2p.ts`) | manifest, icons, `sw.js`, self-hosted fonts |

- `vite.config.ts`: `define: { __KHOD_STANDALONE__ }` (declared in `src/env.d.ts`, false in tests) — use it directly in
  `if (...)` where code must be dropped from the artifact bundle (`transport.ts`, `main.ts`); `src/target.ts` re-exports it
  as `STANDALONE` for UI texts, `desktopShell()` = `window.khodDesktop` from the Electron preload.
- Web-only plugin `khod-web-app`: injects `<link rel=manifest>`, `theme-color`, apple-touch-icon; emits
  `manifest.webmanifest` + `web/icons/*` and generates `sw.js` from `web/sw.js` (precache list = all built JS/CSS/woff2,
  icons, engine worker + loader; version = hash of the list). Plugin `khod-self-hosted-fonts` (enforce pre) replaces the
  Google Fonts @import in `design/tokens.css` with `@fontsource/onest` + `@fontsource/jetbrains-mono` (OFL).
- Icons: `npm run icons` (`scripts/make-icons.mjs`, Playwright Chromium) rasterises `design/appicon.svg` →
  `web/icons/{icon-192,icon-512,maskable-512,apple-touch-icon}.png`, `desktop/build/icon.png` (1024) + `build/icons/`.
  PNGs are committed (CI has no rasteriser step).
- Service worker (`web/sw.js`), registered at once on start-up (not on `load`), only on https/localhost, never in
  Electron. Caches (round-3 fixes BUG-023/024/025):
  - `khod-shell-<version>` — index, hashed JS/CSS, woff2, icons; precached on install (`cache: 'reload'`);
  - `khod-engine-<hash of the engine files' contents>` — `engine-worker.js`, loader, 7 MB wasm; filled on install
    (non-fatal; retried on activate, and the fetch handler stores engine files there too), so the engine works offline
    after the *first* visit; kept across app deploys, replaced when the engine changes (same names included);
  - `khod-runtime-<version>` — any other same-origin GET; on activate every `khod-*` cache that is not the new
    version's is deleted (old shells, runtimes, engines).
  Navigations network-first; only the app's start page (scope root / `index.html`, 200, `text/html`) is stored as the
  offline shell. Other same-origin GETs cache-first; cross-origin ignored. No `skipWaiting` — a new version activates
  when all old tabs are closed. `vite.config.ts` fills `__VERSION__`, `__ENGINE_VERSION__`, `__PRECACHE__`, `__ENGINE_FILES__`.
- **Engine + SW gotcha (fixed)**: a worker script served from a SW cache loses its `#hash` (its location = the cached
  response URL), so stockfish.js fell back to `engine-worker.wasm` → 404. `public/engine/engine-worker.js` now rewrites
  fetches of `engine-worker.wasm` to `./stockfish-18-lite-single.wasm` (no-op in the artifact, where the hash is present).
- Install button (Меню): artifact → `desktop` capability as before; web → `beforeinstallprompt` (`src/pwa.ts`:
  `initPwa`, `canInstall`, `promptInstall`, `onInstallChange`), hidden when unsupported, in an installed window
  (`display-mode: standalone`) and in Electron.
- Texts: online subtitle «…через интернет», howto «Друг открывает «Ход» (сайт или приложение)…», «О программе» adds
  PeerJS (MIT) + «Код «Хода» — GPL-3.0», fonts «встроены».

### `src/core/room-p2p.ts` — `P2PRoomTransport implements RoomTransport`
- Picked by `src/core/transport.ts` `onlineTransport()`: web → one `P2PRoomTransport` per page load (lazy chunk with
  PeerJS; null when `RTCPeerConnection` is missing → «браузер не поддерживает WebRTC»); artifact → `getRoom()`.
- `RoomTransport.joinAs?(name, {hub, create})` (optional, new): OnlineGame calls it when present with
  `hub = role === 'host'`, `create` on a fresh `create()`. A taken hub id on create rejects with `RoomTakenError` →
  `OnlineGame.create` draws a new code (≤ 5 tries; an explicit `code` is not changed). `NamedRoom.onIssue?(fn)` (optional,
  new) → `OnlineState.issue` (Russian text or null) → banner / lobby status / join error.
- **Topology** (star): host document registers PeerJS id `khod-<code>` (`hubPeerId('g-<code>')`); guests/spectators
  register `khod-<code>-<random>` and open one reliable JSON data connection to the hub. Hub keeps every member's
  presence and relays: `own` (hub's presence), `rel {peer}` (third party, stamped by the hub), `gone {peer}`; clients send
  only `p` (their own presence). Max 32 authenticated members; `parseWire` validates everything.
- **Limits (round 3, BUG-027…030)**: presence ≤ `MAX_PRESENCE_BYTES` = 8192 UTF-8 bytes of JSON (OnlineGame's worst case
  is ≤ 4096) for `p`/`own`/`rel`; the accepted presence is re-parsed from its own serialization (plain bounded data) and
  only that is stored/relayed; `send()` drops anything > 16 000 bytes (PeerJS JSON MTU 16 300) and `message-too-big`
  never closes a link. Hub presence rate limit: per connection latest-wins, ≤ 1 applied/relayed update per 50 ms
  (`PRESENCE_MIN_INTERVAL_MS`), the first after a pause at once. Handshakes: deadline from link creation (`born`, `hb`
  does not extend it), ≤ 2 pending per remote PeerJS id and ≤ 8 in total (oldest gives way), not counted in the member
  cap. `hardenConn()` wraps PeerJS's `_handleDataMessage` so unparsable input (`null`, junk, bad msgpack chunks) is
  dropped instead of throwing.
- **Identity**: per document an ECDSA P-256 key pair (WebCrypto; `IdentityProvider` injectable). Every connection does a
  mutual challenge–response (`hi {room, pub, ch}` → `proof {sig over "khod-p2p/1|room|challenge|verifierPub"}`); nothing
  but `hi/proof/hb` is accepted before it. `peer` = `fingerprint(pub)` = `'k' + 22 base64url chars of SHA-256` — stamped by
  the receiver from the authenticated connection, never from presence; stable across reconnects, new after reload
  (like the platform). `by` is always null → OnlineGame's seat hash chain handles reloads. A client ignores `rel/gone`
  naming itself or the hub. Inherent limit: on a star, spectators trust the hub (= host) for third-party stamps.
  Why not the raw PeerJS id: ids are first-come on the signalling server and could be re-registered by someone else after
  the owner disconnects (and the hub id is the same across host reloads).
- **Liveness**: `hb` every 2 s on each link, link dropped after 9 s silent; unauthenticated links dropped after 15 s.
  Client: hub link lost → view cleared, reconnect with capped backoff 1/2/4/8 s (±15 % jitter); `peer-unavailable`
  (no hub) → `hubAbsent` + retry. Client `connected()` = authenticated hub link **or** (signalling ok **and** the server
  answered `peer-unavailable`): host gone for good → «Соперник отключился», its clock runs, the guest claims on time
  (BUG-026); own network loss → «Нет связи». `hostMissing()` (optional on `NamedRoom`, → `OnlineState.hostMissing`). Hub: `unavailable-id` on resume (old registration still alive after a crash/reload) → issue
  «Адрес партии ещё занят…», retry with backoff until it frees; signalling loss → `peer.reconnect()` keeping open data
  links; `connected()` = signalling ok or ≥ 1 live link. `pagehide` → `leave()` (destroys the Peer → id freed at once).
- **Messages** (`P2P_MESSAGES`): `blocked` «Не удалось соединиться: возможно, сеть блокирует прямые соединения. Попробуйте
  другую сеть или мобильный интернет.» (ICE `negotiation-failed`, or no data channel within 15 s while signalling works);
  `signal` (lost, reconnecting), `signalFail` (join could not reach signalling in 15 s → create/join reject), `hostWait`,
  `unsupported`. The join «не найдена» timer is 15 s in the web build (6 s artifact) and shows the issue instead when set; in P2P
  «не найдена» only when `hostMissing` (the server said so) — with no answer yet (very slow network) it re-checks every
  5 s up to 60 s («медленная сеть, ждём ответа»), then «связь слишком медленная или нестабильная».
- Signalling: PeerJS cloud `0.peerjs.com:443` by default; build-time override `VITE_PEER_HOST/PORT/PATH/SECURE/KEY`
  (`signalConfig()`). ICE: 4 STUN providers (round 4, `stunServers()`, override `VITE_STUN`), no TURN.

### Desktop (`desktop/`)
Electron 45 + electron-builder 26. `main.cjs`: privileged scheme `app://khod/` (`protocol.handle`, files from `./web`,
MIME table incl. `application/wasm`, CSP on HTML: `script-src 'self' 'wasm-unsafe-eval'`, `connect-src 'self'
https://0.peerjs.com wss://0.peerjs.com`), `webRequest` blocks every other URL, `contextIsolation`, `sandbox`, no
`nodeIntegration`, external links → system browser, single instance, title fixed to «Ход», mac app/edit/window menu only.
`preload.cjs` exposes `window.khodDesktop {platform, version}`. Dev-only (unpackaged) env: `KHOD_WEB_DIR`,
`KHOD_SIGNAL_ORIGINS` (tests). `npm run prepare-web` copies `../dist-web` → `web/`. Targets: NSIS x64, dmg universal,
AppImage x64 (`publish: null`, unsigned, `identity: null`).

### CI (`.github/workflows/`)
`pages.yml` (push main → vitest, build:web, configure-pages@v6, upload-pages-artifact@v5, deploy-pages@v5) and
`release.yml` (tag `v*` → matrix windows/macos/ubuntu → electron-builder → upload-artifact@v7 → download-artifact@v8 →
softprops/action-gh-release@v3; desktop version from the tag; `CSC_IDENTITY_AUTO_DISCOVERY=false`; workflow
`contents: read`, only the `release` job has `contents: write`). Majors checked with
`git ls-remote --tags` (checkout/setup-node v7).

### Tests (round 3)
- `tests/room-p2p.test.ts` (19; round-3 fixes: byte cap + fresh copy, `hardenConn`, half-open links with `hb`
  + per-peer cap, flood coalescing, host gone → guest connected/`hostMissing`/wins on time) with `tests/helpers/mock-peerjs.ts` (in-memory signalling: ids, unavailable-id,
  peer-unavailable, ICE-blocked, crash with a lingering id, signalling drop; mock identity oracle): wire validation, real
  WebCrypto sign/verify + real-key handshake, relay/stamping, forged payloads (no handshake, replayed public key, rel/own/
  gone from a client, malicious hub vouching for client/hub), code collision, no signalling, blocked network → issue →
  recovery, full game + spectator, guest network drop with offline move, host crash + reload (lingering id), guest reload,
  third player + impostor copying the guest's presence.
- `tests/e2e/p2p-online.mjs` — real Chromium contexts over real WebRTC. `SIGNAL=local` (default) starts a `peer`
  PeerServer on 127.0.0.1:9000 and serves `dist-web-local/` (build: `VITE_PEER_HOST=127.0.0.1 VITE_PEER_PORT=9000 npx vite
  build --mode web --outDir dist-web-local`); `SIGNAL=cloud` uses `dist-web/` + 0.peerjs.com (blocked in this sandbox:
  proxy 403). Checks manifest/SW, host/guest/spectator, both reloads, mate, history, unknown code, offline reload + bot.
- `tests/e2e/electron-smoke.mjs` (`xvfb-run -a node …`; `APP=<binary>` for a packaged build): title, isolation, engine,
  wasm MIME, remote blocked, and desktop-host ↔ browser-guest game over the local PeerServer.
- `tests/e2e/static-server.mjs` — tiny static server with correct MIME types.

## Round 4 — multi-transport: WebRTC + encrypted MQTT relay (field report «нет связи» from Russia / LTE)

Problem: 0.peerjs.com may be blocked or flaky, WebRTC fails without TURN (symmetric NAT on LTE), Google STUN may be
blocked. No account-based service allowed. The artifact build is unchanged (platform room; `dist/` contains no
PeerJS / MQTT / relay code — checked by grep).

| file | purpose |
|---|---|
| `src/core/room-relay.ts` | `RelayRoom implements NamedRoom` over public MQTT brokers (MQTT.js browser build, lazy chunk) |
| `src/core/room-multi.ts` | `MultiRoomTransport` / `MultiRoom`: P2P + relay behind one `NamedRoom`, `path()`, `netStatus()` |
| `src/core/netcheck.ts` | active probes for «Проверить соединение» (PeerJS register, STUN srflx candidate, broker echo) |
| `src/ui/netdiag.ts` | the expandable panel (lobby + game side), lazy chunk, standalone only |
| `src/core/transport.ts` | web/desktop → one `MultiRoomTransport` per page (relay-only when `RTCPeerConnection` is missing) |

### Relay (`room-relay.ts`)
- **Brokers** (`DEFAULT_BROKERS`, checked Dec 2026): `wss://broker.emqx.io:8084/mqtt`, `wss://broker.hivemq.com:8884/mqtt`,
  `wss://test.mosquitto.org:8081/mqtt`. Build override `VITE_RELAY_BROKERS` (comma list, `off`). **Convergence: the page
  connects to all brokers at once, publishes every message on every connected broker and listens on all** — two
  players meet if they share at least one reachable broker; nothing to negotiate. Copies are dropped by the
  sender counter `n` before signature checks. Per-broker connect timeout 7 s (shown as failed, MQTT.js keeps
  reconnecting every 4 s).
- **Keys**: PBKDF2-SHA-256(room name `g-<code>`, salt `khod-relay/v1 salt`, 100 000 iterations, memoized) → HKDF →
  16-byte topic id + AES-256-GCM key. Topic per member `khod/v1/<32 hex>/m/<fingerprint>`, subscription
  `khod/v1/<id>/m/+`. The slow KDF makes recovering the code from a topic seen on a public broker cost ~31⁶ PBKDF2 runs.
- **Message**: MQTT payload (text) `1.` + base64url(iv ‖ AES-GCM(JSON {pub, b, sig}), AAD = topic). `b` = JSON body
  `{v:1, room, n, ts, at, hub, p | gone}`; `sig` = ECDSA P-256 over `khod-relay/1|b` with the page's identity (the same
  key as the P2P handshake → the same `peer` on both paths). Receiver: topic prefix + fingerprint syntax, own echo
  skipped, payload ≤ 14 000 chars, global budget 200 msgs/s (before decryption), decrypt, parse (`parseRelayMessage`:
  room must match, presence ≤ `MAX_PRESENCE_BYTES` re-parsed copy), `fingerprint(pub)` must equal the topic's last
  level, `n` > last seen for that fingerprint (replays / other brokers' copies), `|now − ts|` ≤ 5 min, signature,
  ≤ 32 members, per-member latest-wins rate limit (`PRESENCE_MIN_INTERVAL_MS`). `peer` is stamped from the verified
  key, never read from the payload. Empty retained payloads (clears, wills) carry no authority.
- **Retained presence** per member (late joiners / reloads get state immediately). Clean leave (also `pagehide`):
  signed `gone` + empty retained payload. Crash: MQTT will = empty retained payload on the member topic.
  Heartbeat: re-publish every 2 s; a member silent for 9 s is dropped. `n` = max(Date.now(), last+1) per page.
- `hostMissing()` (guest): subscribed ≥ 3 s (retained messages arrived) and no live member with `hub: true`.
- Status: `brokerStatus()` (`ok|fail|pending` per URL), `activeBrokers()` (hosts that carried others' messages in the
  last 9 s), `state()`.

### Selection (`room-multi.ts`)
- Both paths start at once with one identity. `joinAs` resolves when either is up; **create** waits up to 8 s for
  PeerJS once the relay is up (PeerJS detects code collisions → `RoomTakenError`); rejects only if both failed, text
  `Не удалось подключиться к партии: сервер соединений PeerJS недоступен; ретрансляторы недоступны. …` (specific parts).
  PeerJS that failed to start is retried in the background (10/20/40/60 s).
- `presence()` → both paths with the same `at`; `peers()` = union by fingerprint, newest `updatedAt` wins (tie →
  direct); `onPeers` fires only when the (peer, updatedAt) set, the path or `hostMissing` changed (dedupe across paths).
  OnlineGame's absolute-state merge + seq makes any duplicate harmless anyway.
- `connected()` = either path. `hostMissing()` = not seen on either and at least one path says «missing».
  `path()` = `'direct'` when every other member is visible over WebRTC, else `'relay'` (null: nobody yet) →
  `OnlineState.path` (new field; null on the platform room) → badge `.on-path[data-path]` «Связь: напрямую / через
  ретранслятор» in the game info row.
- Issues: with a relay, none while anything works; otherwise `Нет связи: <failed steps>. …` (`NET_MESSAGES`: PeerJS
  unreachable / WebRTC blocked / ретрансляторы недоступны). Without a relay (`VITE_RELAY_BROKERS=off`) the P2P
  texts and errors pass through unchanged (old behaviour; `dist-web-local` for the round-3 e2e suites).
- `P2PRoom.netStatus()` (new): `signal` (ok / fail after a network error or the start timeout / pending), `direct`
  (client: authed hub link / failed after ICE failure or connect timeout; hub: ≥ 1 link). `P2PRoomTransport.joinAs`
  takes an optional `onRoom` callback so the status is visible while PeerJS is still starting.
- STUN: `stun.l.google.com:19302`, `stun.cloudflare.com:3478`, `global.stun.twilio.com:3478`, `stun.nextcloud.com:443`
  (4 — Chrome warns at 5+).

### Diagnostics (`netdiag.ts`, «Проверить соединение»)
Opens → runs `checkConnection()` and refreshes every second while open. Rows (`.on-diag-row[data-step][data-state]`):
«Сервер соединений PeerJS» (доступен / недоступен — возможно, заблокирован), «Прямое соединение (WebRTC)» (live:
установлено / не устанавливается — сеть блокирует / невозможно без сервера соединений; + STUN probe), «Ретранслятор»
(партия идёт через <hosts> / доступен: … / недоступен: …), «Сейчас» (напрямую / через ретранслятор / нет связи).

### Desktop / service worker
- `desktop/main.cjs`: `RELAY_ORIGINS` (the three `wss://host:port` origins) added to CSP `connect-src` and the
  `webRequest` allowlist (dev-only override `KHOD_RELAY_ORIGINS`). Keep in step with `DEFAULT_BROKERS`.
- `web/sw.js`: returns early for non-http(s), cross-origin and `Upgrade` requests (WebSockets never reach a SW fetch
  handler anyway) — broker and signalling traffic is never intercepted or cached.

### Tests (round 4)
- `tests/room-relay.test.ts` (11) with `tests/helpers/mock-mqtt.ts` (brokers with `+`/`#` filters, retained, wills,
  per-page blocking, outages, publish log, raw injection): env parsing, KDF/sealing (wrong code / topic / tamper),
  parser, real-WebCrypto pair, retained + leave + will cleanup + hostMissing, expiry, forgeries (outsider on another
  member's topic, wrong signer, wrong key, junk, oversized payload/presence, stale ts, replay), two brokers blocked
  differently + dedupe ×3 brokers, flood coalescing, outsider junk, all brokers down → recovery.
- `tests/room-multi.test.ts` (10): both paths (direct + hot standby, dedupe across paths), relay-only full game to mate,
  WebRTC blocked → fallback → back to direct, failover mid-game (no away/offline), host reload over the relay, unknown
  code → hostMissing, nothing works → specific error, PeerJS comes back → direct, tampered retained messages, probes.
- `tests/e2e/relay-online.mjs` (`npm run build:e2e`; local aedes brokers on 9883/9884 via `tests/e2e/mqtt-broker.mjs`,
  local PeerServer): r1 relay-only game with reloads + diagnostics + broker log shows only hashed topics / sealed
  payloads; r2 WebRTC blocked in the page (ICE candidates dropped) → fallback, diagnostics, one broker killed mid-game;
  r3 direct → all RTCPeerConnections closed mid-game → relay, no «отключился» / «Нет связи».
- `electron-smoke.mjs`: CSP lists the brokers; a WebSocket to another host is blocked.
- Sandbox: the proxy blocks the public brokers (TLS tunnel closed for broker.emqx.io:8084, broker.hivemq.com:8884,
  test.mosquitto.org:8081) and 0.peerjs.com (403) — the public endpoints are not tested from here.

## Round 5 — core: «Вдвоём против Фишера» (`boss.ts`, `coop.ts`)

UI not built yet (designer: persona / lines / cutscene in `design/fischer.ts`). Core only; tree-shaken out of the
bundles until a screen imports it.

### `src/core/boss.ts` — the engine side of «Фишер»
```ts
const boss = new Boss(engine, { movetime: 2500, minDelayMs: 1200 });   // createBoss(engine, opts) too
await boss.move(fen, { signal, startedAt })   // UCI | null; full strength; resolves ≥ minDelayMs after startedAt
boss.prefetch(fen)                            // the team is thinking: analyse the position for classify()
await boss.classify(fenBefore, uci, { signal }) // { cls: MoveClass, evalAfter (White POV), teamWin % } | null, never rejects
boss.newGame()                                // ucinewgame + clear the prefetch cache
```
- Boss move = `engine.bestMove(fen, { skill: 20, movetime })` → `UCI_LimitStrength false`, `Skill Level 20`, `MultiPV 1`,
  `go movetime 2500` (verified with the real Engine and after a limited-strength bot job). Theatrical minimum: the reply
  is held until `minDelayMs` (1.2 s) after `startedAt` (CoopGame passes the start of the boss turn, so classification +
  search + delay overlap; the engine stops early on forced mates → the minimum keeps the pace).
- Classification = the bot-game badge mechanism: before-position `analyse(depth 14, 600 ms, multipv 2, key 'boss-pre')`
  (prefetched while the team thinks, cached by FEN), after-position `analyse(depth 11, 300 ms, key 'boss-post')` →
  `classifyMove(…, secondBestGap)`. Own keys → never cancels `live` / `badge` / `review` and is never cancelled by them;
  the un-keyed `bestMove` job is cancellable only via its signal. Mate / draw after the move are scored without the engine.
- `BossPlayer` interface (move / classify? / prefetch? / newGame?) — CoopGame / CoopLocal accept any implementation (tests use stubs).

### `src/core/coop.ts` — rules (pure, exported)
- Team colour `teamColorOf(tc0, game)`: host's choice (w / b / random) for game 0, alternates on every rematch.
- `teamSeat(ply, game)`: team plies alternate host, guest, host… in even games, guest, host… in odd games (the opener
  alternates with the colour). `isBossPly(ply, teamColor)`.
- **Epochs** (seat migration): `Epoch {at, eng, solo}` — from ply `at` the boss is computed by `eng`, team plies belong to
  `solo` (null = duo). Base epoch `{0, host, null}`. Claim (`solo = eng = claimant`, only from duo), resume (`solo null,
  eng host`, only from solo); ≤ 8 per game (`validEpochs`). `authorOf(ply, teamColor, game, epochs)` → `'host'|'guest'`
  (for boss plies: the seat entitled to publish them). `epochAuthor(epochs, k)`: claimant / the solo holder for a resume.
- `coopResult(moves, teamColor, resignPly)` = `computeResult` with the team's resign (either player resigns for the team;
  the boss never resigns, no draw offers, no clocks).
- Taunts: `TauntCatalogue = (ctx: TauntContext) => id | id[] | null`, `ctx = {event, moveClass, phase, names:{host,
  guest, mover}, teamColor, ply, game, lastId}`; `pickTaunt()` drops `lastId` (no immediate repeat; silent if nothing is
  left), ids `/^[a-z0-9][a-z0-9_.-]{0,31}$/i`. Events (`TAUNT_EVENTS`): `start` (both here, game start), `move` (with
  moveClass), `check` (team checks the boss), `queen` (team took the boss's queen), `castle`, `winning` / `losing` (team
  win% crosses 70 % up / 20 % down, hysteresis), `slow` (the player to move thinks > 30 s, once per ply), `win`, `loss`,
  `resign`, `draw`. Priority for a team move: check > queen > castle > winning/losing > move. `phaseOf(chess)`:
  endgame ≤ 26 points of non-pawn material, opening ≤ move 10, else middlegame.
- `ctx.recentIds` = last ≤ 5 ids of the game (persisted, shared through the published taunts) — for `pickFischerLine`'s
  «not one of the last 3». Mapping to `design/fischer.ts` events for the UI adapter: start→`game_start`, move→moveClass
  (`only`→`best`), check→`check_on_him`, queen→`team_captures_queen`, castle→`castle`, slow→`long_think`,
  winning/losing→`team_winning`/`team_losing`, win→`team_wins`, loss/resign→`mate_he_wins`, draw→`draw`. The core does
  not taunt after the boss's own moves (`he_captures` stays unused unless wanted later).
- `coopPgn({moves, teamColor, team, result, game})`: Event «Вдвоём против Фишера», team «Аня и Борис» vs
  `BOSS_PGN_NAME` «Stockfish 18 («Бобби Фишер», полная сила)» (= DESIGN `pgnName`; Разбор shows «Фишер (Stockfish 18)»).

### `CoopGame` (network)
```ts
const g = new CoopGame(transport, { store, boss /* host: required */, catalogue, history /* GameHistory */,
  takeoverMs: 180_000, autoTakeover: false, slowMs: 30_000, disconnectMs: 5000 });
const code = await g.create({ name, color: 'w' | 'b' | 'random' });  await g.join(code, name);
g.move(uci | {from,to,promotion}) → SAN | null   // only in own slot; g.isMyTurn(); g.legalMoves(sq?)
g.resign(); g.requestRematch(); g.takeOver(); g.canTakeOver(); g.holdBoss(on /* cutscene */); g.leave(); g.forget(code)
g.getState(): CoopState; g.fen(); g.chess(); g.pgn(); g.presenceSize(); g.authorAt(ply)
savedCoopGames(store), coopRoomName(code) = 'f-' + code, COOP_STATUS_LABELS
```
- `CoopState { code, role, status, game, teamColor, myName, hostName, guestName, partnerName, partnerPresent, moves, fen,
  turn: {ply, kind: 'boss'|'team', seat, name, mine} | null, result, rematch {me, partner}, taunt {q, ply, id, event,
  moveClass} | null, bossThinking, verdicts {ply → MoveClass}, engineHolder, solo, canTakeOver, partnerAwayMs, spectators,
  connected, issue, hostMissing, path }`.
- Events: `change`, `move {uci, san, ply, color, by: 'host'|'guest'|'boss', name, mine}`, `turn`, `bossThinking (bool)`,
  `taunt`, `bothConnected {game, host, guest, teamColor}` (once per game per client, persisted — not again on reload; also
  fires at the start of a rematch), `gameover` (live only), `resultChanged`, `rematch {game}` (partner asked), `newGame`,
  `status`, `partnerLeft`, `partnerReturned`, `rollback {ply}`, `epoch`, `role`, `superseded`.
- Status: `connecting → waiting → playing ⇄ partner-away / boss-waiting («Фишер ждёт хозяина партии»: the boss is to move
  and its engine holder is gone) / offline → over`, `left`.
- Same network model and guarantees as OnlineGame: presence-only absolute state (re-published on change + heartbeat 2 s),
  `parseCoopPresence` (`v: 'c1'`, ≤ 4096 UTF-8 bytes, packed moves, epochs `[[at, eng, solo]]`, taunt `{q,p,id,e,c}`,
  `th` = ply the engine holder is thinking at), seq per (peer, sid), TOFU binding + `matchSeat` (platform `by` → later
  seat-chain link → same `peer`), own newer tab → `superseded`, copied link → escalation, second guest → spectator,
  spectators follow the host and the guest named in its `oid`. Room `f-<code>` (P2P hub id `khod-r-f-<code>`), so a coop
  code never mixes with an ordinary online game. Persistence `khod:coop.v1` (≤ 10 games, secret + chain index, epochs,
  last taunt + highest q seen, reacted ply, met game, verdicts, result).
- **Merge rule**: a partner's list is accepted only if ours is its prefix and every new ply's `authorOf` is the partner's
  seat — i.e. a team ply in the partner's slot, or a boss ply while the partner is the engine holder (normally only the
  host). Own-slot plies only while restoring (no local state). Legality checked with chess.js; illegal → whole list refused.
- The engine holder (host) starts the boss turn only after both players have been here once in this game (`met`) and
  not while `holdBoss(true)`; publishes `th`; reacts to the team move first (classify → taunt, once per ply, persisted
  `reacted` so a reload does not taunt twice), then `boss.move(fen, {startedAt})`; a stale result (list changed, game over,
  role changed) is dropped; an engine error retries after 3 s. Prefetches the classification while the team thinks.
- Taunts are chosen only by the engine holder and published (`tn`, increasing `q`); others accept a newer `tn` only from a
  seat that is/was engine holder in this game → identical ids on all clients. `taunt` events are not replayed after reload.
- History: on the result, each player writes `GameHistory.add({pgn, result, reason, playerColor: teamColor, plies,
  mode: 'coop'})` once per `code:game` (`khod:coop.v1.hist`, id kept; a revised result updates the record).
  `SavedGame.mode?: 'coop' | 'coop-local'` (new optional field in history.ts).
- **Seat migration (implemented)**: when the partner has been gone ≥ `takeoverMs` (default 3 min) the remaining player
  can `takeOver()` (UI button; or `autoTakeover`): epoch claim at the current ply — it plays all team plies and (a guest)
  runs its own engine for the boss (a guest needs `boss` in its options, else `canTakeOver` is false). When the partner is
  present again and its epochs include the claim (it adopted it), the claimant appends a resume epoch: duo again, engine
  back to the host. Soundness: plies are attributed per epoch, so each ply still has exactly one author; only the author
  of an entry may add it; a partner adopting a claim rolls back its own moves after the common prefix with the claimant's
  list (its moves made unseen during the absence — `rollback` event; a game that "ended" in the losing branch re-opens,
  `resultChanged(null)`). Two simultaneous claims (network partition) conflict at the same index → the host's entry wins
  everywhere, the guest rolls back and adopts; afterwards the host resumes. Limit: the host cannot verify that it really
  was unreachable for the guest — a modified guest client can claim early and then play the boss's moves; that only
  weakens the opponent of its own team (no third party is harmed) and is shown to the host via the `epoch` event.

### `CoopLocal` (one device)
`new CoopLocal({ boss, catalogue, store?, history? })`; `start({color, names?})` (default «Игрок 1» / «Игрок 2»),
`move()` (whoever's slot it is), `resign()`, `rematch()` (colour + opener alternate), `resume()` (from `khod:coop.local.v1`),
`dispose()`, `getState(): {game, teamColor, names, moves, fen, turn, result, taunt, bossThinking, verdicts}`, `pgn()`.
Same events (`move`, `turn`, `bossThinking`, `taunt`, `bothConnected` at start, `gameover`, `newGame`, `change`), the boss
moves by itself; history once (`mode: 'coop-local'`).

### Refactor in online.ts
Exported for coop.ts (behaviour unchanged): `matchSeat` / `bindSeat` / `validSeat` (were private methods), `SeatBinding`,
`SeatCandidate`, `replay`, `isPrefix`, `safe`, `secureRandom`, `randomId`, `UCI_RE`, `ID_RE`, `OID_RE`, `isInt`.

### Tests (round 5)
- `tests/coop.test.ts` (25): slots/epochs/taunt picker/parser; full game to mate (team black mates; boss mates the team),
  wrong-turn moves refused (guest on host slot, host on guest slot, anyone on a boss ply), forged lists from the bound
  guest (boss ply, host-slot ply, rewritten history, forged taunt) and a fake third "host" injecting boss moves, spectators
  (follow, cannot move, their presences ignored; second guest → spectator), both reload (seat chain, no repeated
  bothConnected / gameover / taunts / history), host away → `boss-waiting` → host returns → boss moves, host offline while
  computing → delivered on reconnect, migration (guest takes over engine + host slot → host returns → resume, engine back),
  auto takeover by the host, partition with two claims (host wins, guest rolls back, converge), no engine → no takeover,
  resign + rematch (colour and opener swap, bothConnected again), `holdBoss`, slow taunt once per ply, taunt ids identical,
  history once on both, real 300-ply game + 1000-ply worst-case presence ≤ 4096 bytes, CoopLocal (alternation, mate,
  resume, history once, no repeats, rematch), Boss with a fake engine (full strength, movetime, minimum delay, abort,
  classification keys + prefetch reuse) and with the real `Engine` class over a fake UCI transport (options in effect at
  `go movetime 2500` after a limited-strength job; a `live` analysis is not cancelled).
- `npm run test:boss` (`tests/boss.node.mjs`, real Stockfish WASM): defaults, opening/middlegame moves in ~2.5 s
  (1.2 … 4 s), `UCI_LimitStrength false` + `Skill Level 20` after a bot job, back-rank mate found (stops early, held to
  1.2 s), movetime 200 still ≥ 1.2 s, Qxf7+?? classified as a blunder, a CoopLocal fool's-mate game vs the real engine
  ends 0-1 with a `loss` taunt.
- Verification: `npx tsc --noEmit`, `npx vitest run` 339/339, `npm run build`, `npm run build:web`, `npm run test:boss`.

## Round 5 — UI: «Вдвоём против Фишера» (`screens/fischer.ts`, `ui/fischer.ts`, `core/fischer-lines.ts`)

### Entry points (all builds: artifact room, web/desktop multi transport p2p + relay)
- Menu: prominent `.mn-boss` card above the tiles («Играть по сети» → online lobby in Fischer mode, «За одним
  устройством» → lobby in one-device mode); the menu «Продолжить» card also offers a live / saved coop game (online
  by code or one device), newest first among bot / online / coop.
- Online lobby (`screens/online.ts`): mode cards (radiogroup) «Один на один · Вдвоём против Фишера · Вдвоём за одним
  устройством». Fischer: create (team colour w/b/random) → code panel (`.on-code[data-coop]`), cancel; join = the
  ordinary code field. **Codes carry their mode**: `generateCode(rnd, 'coop')` makes (sum of alphabet indices) % 8 == 0,
  ordinary codes never are (`isCoopCode`), so the guest just types the code (an own saved ordinary game wins). A saved
  unfinished coop game shows a «Продолжить» row (`[data-act=coop-resume]`). One device: names + colour, works offline.
- `#dev-online` «две вкладки» now uses a per-tab `sessionStorage` store (`createStore('khod-tab:', 'session')`) so each
  tab is its own player and a reload keeps its seat.
- On `bothConnected` the lobby hands the `CoopGame` to the «fischer» screen (`go('fischer', {fischer: {online, intro}})`),
  the engine holder calls `holdBoss(true)` at once. Resume by code: `{fischer: {resume}}` (transport/store from the
  online screen via `setCoopEnv`); one device: `{fischer: {local: {color, names}}}` / `{localResume: true}`.

### Game screen
- Column: **mini-profile above the board** on desktop and phone (`BossProfile`: live portrait with 120 ms expression
  cross-fade, name, title, strength chip, bubble slot with typing 28 ms/char ≤ 1.4 s, held 2.2 s + 45 ms/char,
  quotes in «ёлочках» + «— цитата, 1972», disclaimer always visible; phone: 60 px strip, bubble overlays the board
  top edge and is hidden while the end card is shown). Portrait click → «о персонаже» dialog. Board ring
  (`--turn-c`: accent = me / partner avatar colour / gold = Fischer), turn pill under the board (`data-turn`
  me | partner | boss), profile status («Фишер думает» with dots + gold ring / «Ждёт, пока сходит Аня» /
  «Фишер ждёт хозяина партии»), out-of-turn click → illegal sound + pill shake, locked cursor.
- Side: banners, move list (verdict badges on team plies only), team card (order «Вы → Миша → …», tiles with
  «Ваш ход» / «Ходит сейчас» / «после Фишера» / «не в сети m:ss», presence dots), resign (confirm), code chip, path
  badge, leave. No hints / undo / eval / draw offers. ←/→/Home/End browse, F flips.
- Taunts: the engine holder's catalogue `fischerCatalogue()` (core event → FischerEvent mapping from NOTES «Round 5 core»;
  resign → `team_losing`), good/inaccuracy silent 50 %, genuine quotes via `FISCHER_QUOTE_HOOKS` at most once per
  16 plies, **only `confidence: 'primary'`** (`SHOWN_QUOTES`; `q-war` «Шахматы — это война…» is never said, and
  `resolveTaunt` returns null for it even if published by a modified client). All clients render the published id →
  identical text; expressions per `FISCHER_REACTION`; `{a}/{b}/{p}` names filled locally (`p` = author of the ply).
- Cutscene (`Cutscene`, 8.4 s timeline `CUT_T` per DESIGN.md): spotlight, portrait rise, name card, typed genuine
  quote (`FISCHER_CUTSCENE_QUOTE_ID`), smug, challenge line (the host's published `start` taunt, arrives later on the
  guest → `setDare`), team names, mini board assembles from Fischer's side, portrait FLIPs into the profile. Skip:
  button / Esc / Enter / Space / tap after 1 s / a team move arrives (300 ms exit). Reduced motion: static card with
  «Начать · 6» countdown + disclaimer. Rematch: 1.5 s name card. Shown on `bothConnected` (online, once per game per
  client — not after a reload) / at start (local); the engine holder holds the boss until `onDone`.
- End: overlay card on the board — win (gold trophy «★ Победа над чемпионом», 28 confetti pieces, none under reduced
  motion), loss («Мат · N-й ход» / «Команда сдалась», team's best move with its author, blunder count), draw; final
  line quoted; Реванш (online: «Ждём напарника…» / «Принять реванш», disabled while the partner is offline),
  «Разобрать партию» (review with the history record id), «В меню»; backdrop click / Esc → look at the board, a
  compact result block stays in the side column. History rows (mode coop / coop-local) show «Фишер» (+ gold ★ for a win).
- Takeover: partner gone ≥ `takeoverMs` → banner «Аня не в сети · Играть за двоих» (`[data-act=takeover]`), then
  «Вы играете за двоих»; the boss's holder gone → `[data-banner=boss-waiting]` «Фишер ждёт хозяина партии».
- Test hook: `window.__khodFischerTest = { movetime, minDelayMs, script: [uci…], takeoverMs, slowMs }` (scripted boss
  moves while legal, then Stockfish). `CoopLocal.holdBoss(on)` added (unit test).

### Tests
- `tests/fischer-lines.test.ts` (mapping, never an attributed quote, quote gap, resolve, code classes) +
  `coop.test.ts` CoopLocal.holdBoss.
- `tests/e2e/fischer-ui.mjs` (`ONLY=local,tabs,relay`): local flow (menu → setup → cutscene typed quote, Enter skip →
  turn alternation → scripted boss → mate → win card + confetti + history coop-local → rematch name card, colours swap
  → resign → loss → review → progress ★), reduced-motion phone dark (static card, reload mid-game → «Продолжить», real
  engine mates the team, no confetti); artifact `#dev-online` host (desktop dark) + guest (phone dark): cutscene once on
  both, Esc / button skip, turn order enforced, identical bubbles, guest reload → no second cutscene, takeover → host
  mates alone → history coop + review; web build over local relay brokers (desktop light + phone light): code typed in
  the ordinary join field, Space skip, identical taunts, path «через ретранслятор», host closes while Fischer is to move
  → «Фишер ждёт хозяина партии» → host returns via the menu → Fischer moves. Profile-above-board checked at 1400×900
  and 390×844 in light and dark. Screenshots → `/mnt/project-files/chess/screenshots/round5-ui/`.

## Round 5 — fixes after the tester (BUG-031…041), desktop 1.2.0

- **Taunt log** (`coop.ts`): `TauntContext.said: {id, ply, event}[]` — the last 32 lines of the game with their ply,
  persisted (`said` in `khod:coop.v1` / `coop.local.v1`) and also filled from the partner's published taunts. Used by
  `fischerCatalogue` for the quote gap (16 plies, survives reloads / hand-overs) and by the core for the swing gap:
  `winning`/`losing` at most once per `SWING_GAP_PLIES` = 20 (`teamMoveEvent(mv, verdict, trend, {ply, lastSwing})`).
- **One reaction per team ply across engine hand-overs**: a published reaction (`REACTION_EVENTS`) at ply n sets
  `reacted ≥ n` on whoever receives it; `react()` re-checks after the classification.
- **Who resigned**: `CoopState.resignedBy` / `CoopLocalState.resignedBy` (`CoopLocal.resign(by?)`, the screen passes the
  player to move). End card eyebrow: «Миша сдал партию · 2-й ход» / «Аня сдала партию» / «Вы сдали партию»
  (`resignedPhrase()` in `screens/fischer.ts`: -а/-я → feminine except male diminutives; Саша/Женя → «Саша — сдача
  партии»); no «· N-й ход» before the first move.
- **Start line** is only the intro's content: never a bubble for the players (spectators: bubble). The partner's
  rematch card waits for the holder's line (≤ 4 s, +1.2 s after it arrives) → identical bubbles on both screens.
- **Cutscene focus** (`Cutscene`): focus into the dialog (Пропустить / «Начать · N» / the dialog on the rematch card),
  Tab trapped, focus to the turn pill (`tabindex=-1`, role=status) at the end (`focusAfter`).
- **Layout**: desktop bubble slot reserved at `--fi-slot-h: 84px` (14 px text; two-line quote + source / three-line
  line), `--fi-prof-h: 124px`, board size `100vh − 56 − 48 − prof − 60` → at 1400×900 board 612 px, pill ends at 876,
  the board never moves with a bubble; narrow column (< 560 px): the name block hides while a bubble is shown. Phone:
  bubble `pointer-events: none` (taps reach the squares) and hidden when the team's turn starts; the turn pill is
  shown on phone too (32 px under the board) so the out-of-turn shake is visible.
- **PGN**: Black/White tag of the boss = «Stockfish 18 («Бобби Фишер», полная сила)».
- **Quote source** (`q-good-moves`, cutscene «— цитата, 1972»): primary source confirmed — The New York Times,
  4 July 1972, pp. 1, 14, Peter Kihss, «Fischer Leaves for Iceland After Briton Adds to Prize» (Edward Winter, Chess
  Notes C.N. 5830); the comment in `design/fischer.ts` cites it. The year stays.
- `tests/e2e/record-cutscene.mjs [outdir]`: records the cutscene video (dist/, 1280×800 dark) — helper, not a test.
- Own tests adjusted to the fixes: `coop.test.ts` PGN tag, `fischer-ui.mjs` resign card «Миша сдал партию».
- Verified: tsc clean; vitest 379/379 (incl. coop-tester 32/32); builds dist / dist-web / dist-web-local /
  dist-web-relay / AppImage 1.2.0; e2e: tester-r5-fischer 96/96, fischer-ui 69/69, game-end-history, hint-count,
  play-flows, races, review-train, round2-ui, storage-denied, tester-r2-board (one load-related failure of the drag
  check on the first run, then 46/46 twice), tester-r2-menu, tester-r2-online, visual, p2p-online, relay-online,
  tester-r3-p2p, tester-r3-web, electron-smoke and tester-r3-electron (AppImage 1.2.0) under `xvfb-run -a`;
  boss-tester passes.


## Round 7 — launch animation, friends, invitations, notifications (desktop 1.4.0)

Round 6 («Стрим») stays reverted (c74b684). Design: `design/DESIGN.md` «Раунд 7», `design/splash.ts`, `social.ts`,
`social.css`, `social-sounds.ts` (used as is; app-side additions in `src/social.css`).

| file | purpose |
|---|---|
| `src/core/friend-crypto.ts` | persistent identity (ECDSA + ECDH P-256), friend codes, topics, sealed envelopes |
| `src/core/invites.ts` | `InviteBook`: invitation state machine (pure, injectable clock) |
| `src/core/friends.ts` | `FriendsService`: mailbox on the relay brokers — requests, friendship, presence, invitations |
| `src/social.ts` | app glue: service start (standalone only), toasts, sounds, SW notifications, Electron bridge, room hosting |
| `src/screens/friends.ts` | «Друзья» screen (+ composer, menu strip `friendsMenuStrip()`) |
| `src/ui/invite-card.ts`, `src/ui/toasts.ts` | toast card (page + Electron window) and the in-page stack |
| `toast.html`, `src/toast-window.ts` | Electron toast window page (second Vite entry in `--mode web`) |
| `desktop/toast-preload.cjs`, `desktop/build/tray/*` | toast window preload; tray PNGs (`node scripts/make-icons.mjs`) |

### Launch animation
- `vite.config.ts` plugin `khod-splash` (all builds): `splashHTML()` right after `<body>` of index.html (first frame,
  no JS). Web/desktop also get `theme-boot.js` (= `THEME_BOOT_SCRIPT`, a classic blocking script — Electron's CSP
  forbids inline scripts; the artifact build has none and follows the OS theme).
- `main.ts`: `splashSafety()` first, `splashReady()` after the first screen. The rising shell is `.stage` (not
  `#app`: the phone tab bar is `position: fixed` inside the header and a transformed ancestor would carry it); the
  class is removed on `animationend` and `.app-enter--go` has `animation-fill-mode: backwards` (an identity
  `matrix()` left by `both` broke every fixed bar on phones — caught by `visual.mjs`).
- Electron: `backgroundColor` = `--bg` of the effective theme (`prefs.theme` sent by the page via
  `khodDesktop.setTheme`, else `nativeTheme`), `show: false` + `ready-to-show` as before.

### Identity, codes, topics, envelopes (`friend-crypto.ts`)
- One ECDSA P-256 key (same algorithm / SPKI / `fingerprint()` as the room identity) + one ECDH P-256 key per
  profile, JWK in `khod:friends.id.v1` (created on first use; two tabs racing → the stored one wins). **Deviation**:
  the room identity of online play stays per page load — two tabs of one profile must remain two seats.
- Code `KHOD-XXXX-XXXX` = `friendCodeFromFingerprint(fp)` (40 bits); link `<page>#friend=KHOD-…` (`main.ts` opens
  «Друзья» with «Отправить запрос в друзья KHOD-…?» and clears the hash). The link carries only the code: the request
  is published into the code's inbox, so no key lookup is needed.
- Topics (`khod/f1/…`, all opaque): request inbox `<PBKDF2(code)>/r/<sha(sender fp)>` (retained, AES-GCM key from
  the same KDF, 100 000 iterations); mailbox `<sha(fp)>/s/<pair tag>` (retained friendship state: `acc`, `rm`) and
  `<sha(fp)>/e/<pair tag>` (events: `ping`, `inv`, `inv-x`, `inv-a`; never retained). Pair tag = hash of both
  fingerprints, so an observer cannot tell who writes to whom.
- Envelope: ECIES (ephemeral ECDH + recipient's ECDH → HKDF → AES-256-GCM, AAD = topic), inside `{s: ECDSA pub,
  d: ECDH pub, b: body, g: signature over "khod-friends/2|<topic>|<d>|<b>"}` (`/2` since 1.4.1, BUG-049); the receiver checks the signature, recomputes
  the pair tag from the verified key and `body.to`. Payload cap 6000 chars, body cap 3000.

### FriendsService (`friends.ts`)
- Brokers = `relayBrokers()` (same list / `VITE_RELAY_BROKERS` as the relay); connects to all, publishes on every
  connected one, retained messages re-published on every (re)connect.
- Add: request (retained, re-sent at every start until answered) → accept = retained `acc` sealed for the requester +
  clear of the request; the requester accepts an `acc` only for a code it asked for; the accepter clears its `acc` when
  the first event from the new friend arrives. Mutual requests become friends at once. Decline = silent, ignored 24 h.
  Revoke = signed `unreq` + clear. Remove = local removal + **block** (everything from that key ignored until we add
  it again by code) + retained `rm` → the friend drops us too.
- Replay / dedup: events — id seen (persisted, 10 min) and `|now − ts| ≤ 5 min`; retained state & requests — counter
  `n` per sender (persisted). Limits: 100 messages/s before decryption, 40 events/min and 6 invitations/min per friend,
  ≤ 20 pending requests, ≤ 200 friends, names cleaned (controls / bidi) and ≤ 24 chars.
- Only friends' events are processed (a valid envelope from a stranger is dropped; strangers can only send `acc` for
  our own request).
- Presence: `ping {st: online|ingame, mv, name, want}` to every friend at the first broker connection (`want` → the
  friend answers at once, ≤ 1 per 5 s), on activity / name change (debounced 0.8 s) and every 30 s; offline after
  75 s; on `pagehide` / `stop()` a pre-sealed «offline» ping goes out synchronously (sealing is async).
  Activity (`social.ts`): online game in progress (move number) / «Фишер» / bot game → «в партии».
- Tabs: `storage` events reload the lists; a `BroadcastChannel('khod-friends')` closes an invitation answered in
  another tab (`InviteBook.settled`).

### Invitations
- `InviteBook`: sender `waiting → accepted | declined | expired | cancelled` (one per friend; «Пригласить» disabled
  while waiting); receiver `pending → later → accepting → accepted`, `declined`, `expired`, `cancelled`, `replaced`
  (a newer one from the same friend). TTL 2 min counted on the receiver's clock (`exp − ts` capped).
- Send (`social.sendInvite`): the online screen creates a normal room in the background
  (`inviteRooms.host` → `OnlineView.hostForInvite`: `OnlineGame` / `CoopGame` «Вдвоём против Фишера» with the chosen
  colour / time control), then `inv {iid, kind, room, color (the receiver's), time, exp}`. Refused while my own online
  game is live. Accepted → «Аня принимает приглашение…» + `go('online')` (a coop room hands over to «Фишер» by
  itself); declined / expired / cancelled → the room is dropped (`dropInvitedRoom`: only if nobody came).
- Accept → `go('online', {online: {join: room}})` (`OnlineRequest.join`: the code tells ordinary vs coop).
- Composer remembers its last choice in `khod:friends.composer.v1`; header reads «Пригласить: Лена» (names are not
  declined — deviation from «Пригласить Лену»).

### Notifications
- Page: `ToastStack` (`.invites` region + one `aria-live=assertive` text `TOAST_COPY.sr`, newest first, 3 cards /
  phone 1, «Ещё N приглашений» → «Друзья»), never takes focus; F6 → «Принять» of the newest card; Esc on a card =
  «Позже». Expired card stays 1.5 s. Friend requests also get a toast (variant «Запрос в друзья») unless «Друзья» is
  open. Sounds via `sfxSocial()` (same master volume / switch); no `inviteReceived` during my own live online game.
- Site, tab hidden + permission: `registration.showNotification(webNotification(...))` with `accept` / `decline`
  actions (`bodyNoActions` when `Notification.maxActions < 2`), closed on expiry / answer. `web/sw.js`
  `notificationclick` → `clients.matchAll` → focus + `postMessage({type: 'invite-accept'})` (decline: no focus);
  no tab → `openWindow(scope)`. Test hook `self.__khodNotificationClick(tag, action)`. Permission is asked only by
  the «Разрешить уведомления» button.
- Electron (`desktop/main.cjs`, `preload.cjs`): when the main window is not visible+focused (`windowFocused()` =
  sync IPC; `document.hasFocus()` / visibility are useless there — Playwright emulates focus, `backgroundThrottling:
  false` keeps `visibilityState` visible) the page sends the cards via `showToasts(cards)`; main creates one
  frameless, transparent, `focusable: false`, always-on-top (`pop-up-menu`), skip-taskbar window 392 × 156·n, shown
  with `showInactive()`, bottom-right of the work area (macOS top-right), clicks pass through outside the cards
  (`setIgnoreMouseEvents` toggled by hover). Buttons → `khod:toast-act` (validated: known card id) → «Принять» =
  `show()/restore()/focus()` of the main window + `khod:toast-action` to the page. Cards are validated in main.
- Tray (`build/tray/*.png`, template images on macOS, malachite dot when an invitation waits): Открыть «Ход» ·
  Друзья (N в сети) · Приглашения · N · ☑ Получать приглашения в фоне · ☐ Не беспокоить 1 час · Выйти. With
  background on, closing the window hides it (first time: a system notification «Ход» работает в трее»); the page
  keeps running (`backgroundThrottling: false`, `autoplayPolicy: 'no-user-gesture-required'` for the sound).
  Prefs in `userData/prefs.json` (`background`, `inviteSound`, `dndUntil`, `theme`). Single-instance → show main.
  IPC handlers accept messages only from our own windows (`e.sender`). Dev-only env `KHOD_USER_DATA` (tests).
- Artifact build: no service, «Друзья» shows the explanation panel with «Открыть сайт» / «Скачать приложение»
  (bundle has no MQTT / friends code — checked by grep).

### Tests (round 7)
- `tests/friends.test.ts` (20): codes (format, lenient parse, link), identity persistence, envelope (open, wrong
  recipient, moved topic, tamper, forged signer, junk, oversize), code inbox, invite state machine (sender/receiver,
  dedupe, expiry, replacement, cancel, validation), mailbox over `MockMqttNet` (request → accept → presence → retained
  cleanup; brokers see no names; offline friend gets the retained request; mutual add; 3-broker dedup; raw replay;
  invite accept/decline/cancel; expiry with fake clocks; stale timestamps; non-friend invite / unsolicited accept /
  re-addressed message rejected; remove → block → re-add; decline 24 h; revoke; restart with one broker down; rate
  limit).
- `tests/e2e/friends.mjs` (57 checks, local aedes brokers): f1 splash, code, link → request → badge → accept,
  presence, sealed broker traffic, name change propagates, menu strip; f2 invite 5+3 → strip → toast (region, live
  text, F6, sound) → accept → same game, colours; f3 «Позже», decline from the row, declined strip goes after 6 s,
  cancel; f4 expiry (page clocks fast-forwarded); f5 hidden tab → SW notification (title/body/actions/tag) → «Принять»
  in the SW → both in the game, notification closed; f6 «Фишер» invite → both on the Фишер screen, remove on both
  sides; f7 phone/dark screenshots, bottom sheet, Esc, reduced motion.
- `tests/e2e/friends-electron.mjs` (21, `xvfb-run -a`): window background, splash, preload API surface, befriend a
  browser, close → hidden in the tray, invitation → toast window (on top, not focusable, not focused, corner,
  transparent) → «Принять» → main window visible + focused, same game, toast hides; background pref saved.
- Screenshots: `/mnt/project-files/chess/screenshots/friends/`.
- Verified: tsc clean; vitest 399/399 (22 files); builds dist / dist-web / dist-web-local / dist-web-relay /
  AppImage 1.4.0; all e2e suites pass (Electron ones under `xvfb-run -a`; tester-r3-electron with
  `APPIMAGE_FILE=desktop/out/Khod-1.4.0-linux-x86_64.AppImage` — without it the script picks the oldest AppImage in
  `out/`). `tester-r3-web` expects the main CSS to be `assets/index-*.css` → the Vite input key is `index`.
- Limits: the site receives invitations only while a tab is open (no push server — said on the screen); public
  brokers are blocked in this sandbox, so only local brokers were tested.

## Round 7 fixes (tester BUG-048…060, desktop 1.4.1)

- **BUG-060** Linux toast window: no click-through on Linux (`CLICK_THROUGH` = macOS / Windows only — `forward`
  mousemove does not exist on X11); the window is sized to the cards (the page measures `.invites` + body padding,
  `ResizeObserver`; `body.scrollHeight` never went below the window height), bottom-anchored.
- **BUG-049** signature covers the sender's ECDH key: `khod-friends/2|<topic>|<d>|<b>` (incompatible with 1.4.0).
- **BUG-057** one shared room for waiting invitations (`social.ts` `hosted`): a second invitation with the same
  settings goes into the same room, the first to accept plays, the others get `inv-x`; different settings → refusal
  text. A hand-made waiting room is never replaced (`hostForInvite` → `{ error }`). `OnlineView.leaveRoom()` /
  `cancelCoop()` → `inviteRooms.onGone(code)` → waiting invitations into that room are cancelled.
- **BUG-058** my own live online game → invitation cards are in the «busy» state (`CardData.state = 'busy'`, «Я в
  партии» + «Позже»; friends strip «Я в партии»); a press answers `inv-a {a: 'decline', why: 'busy'}` (sender:
  «… сейчас в партии — пригласите после неё»), the game is never left. A 0.5 s poll flips the cards back to «Принять»
  when the game ends. Chosen over a two-step «Выйти и принять»: a pending confirmation would keep the sender waiting
  2 min with «Пригласить» disabled.
- **BUG-050** strangers beyond the request cap cost no replay counter; `save()` prunes `lastN` to known keys.
- **BUG-051** separate per-second budgets for the code inbox and the mailbox; malformed tags / prefixes dropped first.
- **BUG-052 / 054** per-instance tab id in pings and invitations; receiver presence is `fp → tab → state`; an
  «offline» from the inviting tab (or the friend's last tab) cancels its invitations.
- **BUG-053** late «accept» counts up to `LATE_ANSWER_MS` = 10 s after the sender's expiry; the expired room is
  dropped only after that.
- **BUG-048 / 055** `safeDecode()` (design/social.ts) in `parseFriendCode` and `main.ts` `friendFromHash()`
  (also wrapped in try/catch).
- **BUG-056** «Вдвоём против Фишера»: the friend gets the team colour unchanged.
- **BUG-059** no storage → «Ваш код друга» warns that the code and the friends will not survive a reload.
- `tests/friends.test.ts` sender state machine updated for the grace period; `unb64url` returns
  `Uint8Array<ArrayBuffer>` (tsc over the tester's test).
- Verified: `tsc` clean, vitest 415/415 (tester's `friends-tester.test.ts` 16/16), `build`, `build:web`, `build:e2e`,
  `dist:linux` → `Khod-1.4.1-linux-x86_64.AppImage`; all 23 e2e suites pass (Electron ones under `xvfb-run -a`;
  tester-r3-electron with the 1.4.1 AppImage — give `APPIMAGE_FILE` as an absolute path).
