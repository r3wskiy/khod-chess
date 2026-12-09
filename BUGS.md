# BUGS — chess-tester report

Build under test: `npm run build` → `dist/`, served from a sub-path (`/a/b/`), Chromium 1243,
1400×900 and 390×844, light + dark. Real Stockfish 18 lite in the browser and in Node.

Summary: **1 critical, 2 major, 8 minor** (11 total). **All 11 fixed** (chess-programmer); all tests below pass. Every bug has a failing test; everything else
that was checked passes and stays as a regression test.

## How to run

```
npx vitest run                         # unit tests (the bug tests below fail until they are fixed)
npm run test:engine                    # existing real-engine smoke test
node tests/engine-tester.node.mjs      # tester: real engine (levels, mate/stalemate/single move, races)
# e2e: serve dist under a sub-path first
mkdir -p /tmp/srv/a/b && cp -r dist/* /tmp/srv/a/b/ && (cd /tmp/srv && python3 -m http.server 8765 &)
node tests/e2e/game-end-history.mjs    # BUG-006
node tests/e2e/play-flows.mjs          # BUG-009
node tests/e2e/hint-count.mjs          # BUG-008
node tests/e2e/review-train.mjs        # BUG-011
node tests/e2e/visual.mjs              # BUG-007, BUG-010
node tests/e2e/races.mjs               # passes
node tests/e2e/storage-denied.mjs      # passes
```
`APP_URL` / `SHOTS` env vars override the URL and the screenshot folder
(default `/mnt/project-files/chess/screenshots/tester/`). Exit code 1 = a check failed.

---

### BUG-006 · critical · Games that end on the board are not saved (mate, stalemate, draws)
- **Status: Fixed** — `screens/play.ts`: the `gameover` handler saves once per game via a `finishedSaved` flag (reset on `newgame`) instead of comparing with `lastStatus`, which `change` had already set to «over».
- **Steps:** Разбор → paste FEN `6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1` → «Играть отсюда» → play Ra8#.
  Or lose to a mate from the engine. Then open Прогресс.
- **Expected:** the game is in `khod:history.v1` and in «Последние партии»; it counts in the tiles, results by
  level, and its first review saves the accuracy and adds the player's mistakes to Тренировка (as it does
  for resigned games).
- **Actual:** only resignations are saved. Games ended by checkmate (player's or engine's), stalemate,
  threefold repetition, the 50-move rule or insufficient material never reach the history. Because of
  that, «Разобрать партию» has no `gameId`: no accuracy in Прогресс, no automatic puzzles.
  Of the 3 games in the test (2 mates + 1 resignation) Прогресс shows 1.
- **Cause (for the programmer):** `GameController.playerMove()` / `engineTurn()` emit `move` → `change` →
  (`checkGameOver`) `gameover`. In `screens/play.ts` the `change` handler already sets
  `lastStatus = game.status()` (over), so the `gameover` handler's `if (!lastStatus.over) saveFinished(st)`
  is skipped. `resign()` emits `gameover` before `change`, which is why only resignations work.
- **Test:** `tests/e2e/game-end-history.mjs`

### BUG-001 · major · Imported FEN with impossible castling rights allows castling without a rook
- **Status: Fixed** — `parseFen` drops castling rights whose king/rook are not on their start squares and an en-passant square no double step could produce (also for the `[FEN]` tag in PGN); `notes` → Разбор shows «Права на рокировку исправлены: KQ → K (король или ладья не на исходном поле)» / «Невозможное поле взятия на проходе e3 убрано».
- **Steps:** Разбор → FEN `4k3/8/8/8/8/8/8/4K2R w KQ - 0 1` → «Играть отсюда» → click e1: c1 is offered → O-O-O.
  Also `4k3/8/8/8/8/8/8/3K3R w K - 0 1` (king on d1) → «O-O» is legal.
- **Expected:** `parseFen` drops (or rejects with a Russian message) castling rights whose king/rook are
  not on their start squares. Only O-O should be possible in the first position, nothing in the second.
- **Actual:** `parseFen` keeps the flags and chess.js generates castling without checking for the
  rook or the king square. The game, PGN and engine input then contain an illegal move.
- **Test:** `tests/rules.test.ts` › «BUG-001 …» (2 tests)

### BUG-007 · major · Phone: the end of Прогресс is hidden under the bottom tab bar
- **Status: Fixed** — `styles.css` (phone): `body { height: auto; min-height: 100% }` so its padding under the fixed tab bar counts in the scroll height.
- **Steps:** 390×844, Прогресс, scroll to the very end.
- **Expected:** the last panel («Последние партии»: its button, or the last table rows with «Разбор») is fully
  above the fixed tab bar, as on the other screens.
- **Actual:** the content ends at y=832 while the tab bar starts at y=788. The button in «Последние
  партии» is almost entirely covered and can't be tapped (light and dark).
  Screenshot: `screenshots/tester/vis-phone-light-progress-end.png`.
- **Test:** `tests/e2e/visual.mjs` («phone-* progress: content not hidden under the bottom tab bar»)

### BUG-002 · minor · A malformed FEN is reported as a PGN error
- **Status: Fixed** — `detectImport` treats any first word with «/» and only letters/digits as FEN, so FEN errors get FEN messages.
- **Steps:** Разбор → `rnbqkbnr/pppppppp/8/8/8/8/RNBQKBNR w KQkq - 0 1` (7 ranks), or a FEN with an invalid piece letter.
- **Expected:** a FEN message such as «Расстановка в FEN должна содержать 8 горизонталей…».
- **Actual:** «Не удалось разобрать PGN (строка 1, символ 1)». `detectImport` only treats exactly 8 ranks
  of valid characters as FEN.
- **Test:** `tests/notation.test.ts` › «BUG-002 …»

### BUG-003 · minor · Short FEN forms are rejected
- **Status: Fixed** — `parseFen` completes short forms (placement only → `w - - 0 1`, 4 fields → `0 1`, etc.).
- **Steps:** paste `rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3` (4 fields, EPD style, which many
  sites and books produce) or the placement-only `rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR`.
- **Expected:** accepted. Missing counters default to `0 1`, and a missing side to move defaults to `w - -`.
- **Actual:** «FEN должен состоять из 6 полей, разделённых пробелами».
- **Test:** `tests/notation.test.ts` › «BUG-003 …» (2 tests)

### BUG-004 · minor · A PGN file with several games can't be imported
- **Status: Fixed** — `splitPgnGames()` in notation.ts; `parsePgn`/`detectImport` load the first game and add the note «В PGN несколько партий, загружена первая» (shown in Разбор); only the first game's text is kept as the PGN.
- **Steps:** paste two games (`[Event "1"] … 1-0` then `[Event "2"] … 0-1`).
- **Expected:** the first game loads, or a clear Russian message («В тексте несколько партий — вставьте одну»).
- **Actual:** «Не удалось разобрать PGN (строка 5, символ 1)».
- **Test:** `tests/notation.test.ts` › «BUG-004 …»

### BUG-005 · minor · Storage: after a quota error, reads return the old value
- **Status: Fixed** — `createStore` remembers keys whose last write (or remove) failed and serves them from the memory mirror until a write succeeds.
- **Steps:** `createStore()` with a working localStorage. `set('a','1')` succeeds, then localStorage starts
  throwing `QuotaExceededError`, then `set('a','2')`, then `get('a')`.
- **Expected:** `'2'`. The memory mirror holds the newer value.
- **Actual:** `'1'`. `get()` prefers `localStorage.getItem()` over the mirror. Within a session the app
  can read stale settings or a stale unfinished game (`game.current.v1`) after the quota is hit.
- **Test:** `tests/trainer-tester.test.ts` › «BUG-005 …»

### BUG-008 · minor · Pressing «Подсказка» again in the same position spends another hint
- **Status: Fixed** — «Подсказка» does nothing while the arrow for the current position is shown (button stays enabled, the counter is unchanged).
- **Steps:** new game, press «Подсказка · 3» → arrow, counter 2. Press it again without moving.
- **Expected:** the same arrow stays and the counter stays at 2 (or the button is disabled while a hint is shown).
- **Actual:** the counter drops to 1 for the same arrow. An accidental double tap uses up 2 of the 3 hints.
- **Test:** `tests/e2e/hint-count.mjs`

### BUG-009 · minor · Castling by clicking the king and then its rook is not supported
- **Status: Fixed** — `MoveTarget.alias` in board.ts (no dot drawn): castling moves get the rook square as an alias (`castlingRookSquare`), so king→rook by click or drag castles; used in Игра and Тренировка.
- **Steps:** FEN `r3k2r/pppq1ppp/2npbn2/2b1p3/2B1P3/2NPBN2/PPPQ1PPP/R3K2R w KQkq - 0 1` → «Играть отсюда»
  → click e1, then h1.
- **Expected:** O-O, as on lichess and chess.com. Dragging/clicking the king two squares (g1/c1) works and is tested.
- **Actual:** h1 is not a target. The click selects the rook instead.
- **Test:** `tests/e2e/play-flows.mjs` («O-O by clicking king then its rook (h1)»)

### BUG-010 · minor · Phone: a move badge on the h-file sticks out of the screen (horizontal scroll)
- **Status: Fixed** — Badges in the rightmost column get `.edge-r`; on phones it is `translate(-100%, -30%)`, inside the board.
- **Steps:** 390×844, any game where the player's move lands on the h-file (e.g. h2-h4). Wait for the badge.
- **Expected:** the badge stays inside the viewport and the page doesn't scroll sideways.
- **Actual:** the badge (`translate(-70%,-30%)` at `left: 100%`) reaches x=396 on a 390px screen, so the page
  gets 6px of horizontal scroll. Screenshot `vis-phone-badge-h-file.png`.
- **Test:** `tests/e2e/visual.mjs` («phone: badge on the h-file …», 2 checks)

### BUG-011 · minor · An imported PGN where «Игрок» is Black is shown from White's side
- **Status: Fixed** — Разбор orientation = `playerColor ?? guessPlayer(headers) ?? 'w'`.
- **Steps:** Разбор → PGN with `[White "Соперник"] [Black "Игрок"]` (for example, a game copied from the app).
- **Expected:** the board is oriented to Black, the same side that «Чьи ошибки» already defaults to (`guessPlayer`).
- **Actual:** `load()` uses `loaded.playerColor ?? 'w'` for the orientation and ignores the header guess.
- **Test:** `tests/e2e/review-train.mjs` («imported game where «Игрок» is Black is shown from Black's side»)

---

## Programmer's note on one existing test

- `tests/game.test.ts` › «parseFen messages» (the programmer's own phase-1 test, not a tester file) expected
  `… w KQkq -` (3 fields) to be rejected with «6 полей». That contradicts BUG-003, so that one assertion now
  expects the completed FEN, and a 7-field FEN is checked for the «6 полей» message instead. No tester test was changed.

## Checked and passing (regression tests)

- **Rules** (`tests/rules.test.ts`): castling on both sides for both colours (SAN/UCI). Castling is refused
  out of, through and into check, with a piece in between, and after the king or rook moved (b1 attacked
  still allows O-O-O). En passant only right after the double step, a pinned ep capture is illegal, the ep
  FEN square works. All four promotions, including underpromotion and capture-promotion, and the UI
  `isPromotion`. Mate, stalemate, automatic threefold repetition and the 50-move rule (mate on ply 100 wins).
  Insufficient material: K–K, KB–K, KN–K and same-colour KB–KB; opposite-colour bishops play on.
  Perft from the start 20/400/8902/197281, Kiwipete 48/2039/97862, position 3 to depth 4.
- **FEN/PGN** (`tests/notation.test.ts`): headers, comments, variations, NAGs, `;` comments, results, CRLF,
  BOM. Russian errors. Custom-FEN games starting with Black. Export→import round trip (promotion, ep,
  castling, mate, resignation with SetUp/FEN/Termination).
- **Review** (`tests/review-tester.test.ts`): win% symmetry, monotonicity and bounds. Class boundaries at
  2/5/10/20 ± ε for White and Black. Mate in N for both sides and being mated. Accuracy stays in 0..100.
  Volatility weights give one per move for 1–130 plies. Black blunder sign handling, review from a custom
  FEN, a game ending in mate or stalemate, cancellation.
- **Trainer/history/storage** (`tests/trainer-tester.test.ts`, run in UTC+3): local `dayKey` right after
  midnight, the Leitner schedule 1→3→7→14→14 across month and year ends, fail → box 0, dedupe ignores
  move counters, only the player's mistakes and blunders count, accept list, a localStorage that throws
  (including its getter), corrupt JSON.
- **Real engine** (`tests/engine-tester.node.mjs`): levels 1–6 play legal moves, including a promotion
  position and Kiwipete. Stalemate gives cp 0 with bestmove null, mated positions give ±100000, a single
  legal move gives one line, mate signs are right. Live + badge + reply + hint fired together 5 times,
  `stop()` and abort, and 10 rapid navigation analyses all behave.
- **UI e2e**: playing Black (the engine moves first, flipped geometry), undo after the reply and while the
  engine thinks, rapid and double clicks, hint arrow on a flipped board, reload persistence (game, hints,
  tab, theme, puzzles). Castling by dragging and by clicking two squares, including Black on a flipped
  board. Promotion picker: capture plus underpromotion, cancel, Black. Resign → review → «Попробовать снова».
  PGN import plus graph and keyboard navigation (arrows inside the textarea are ignored), adding puzzles
  with dedupe, solving and failing a training puzzle. Races: new game, resign, reload and tab switch
  while the engine thinks. Storage denied or full. No horizontal overflow on any tab (except BUG-010),
  text contrast ≥ 3:1 in light and dark, Tab order and focus rings, F to flip, Esc closes the dialog,
  correct arrows on a flipped review board. No console errors or warnings in any script.

Screenshots: `/mnt/project-files/chess/screenshots/tester/` (`end-*`, `play-*`, `review-*`, `train-*`, `vis-*`).

---

## Round 2 — e2e adjustments (chess-programmer)

The app now always opens on «Меню» (DESIGN.md «Раунд 2 · Навигация»: the last tab is no longer restored; an
unfinished game is offered by the «Продолжить партию» card). No assertion was weakened:
- `lib.mjs` `open()` now clicks the requested tab, default «Игра» (before, «Игра» was the default start screen).
- new helper `reloadPlay(page)` = reload + click «Игра»; used instead of `page.reload()` in `play-flows.mjs`,
  `hint-count.mjs`, `races.mjs` (the restored game is checked exactly as before).
- `review-train.mjs`: «reload keeps the last tab (Тренировка)» contradicts the new spec; replaced by two checks —
  reload opens the menu, and Тренировка is reachable with puzzles intact (theme/puzzle persistence checks unchanged).
- New script `tests/e2e/round2-ui.mjs` (71 checks): menu, bot picker, sounds via a stub AudioContext, drag lift/ghost/
  outline/settle, illegal drop, silent history browsing, mute + volume persistence, bot clocks + flag on time,
  continue card, ONLINE_UNAVAILABLE without the dev link, #dev-online demo (two boards: join, moves, draw offer/
  decline, resign, rematch with colour swap), two pages over BroadcastChannel, install button / dock icon with a
  stubbed `window.claude`. Screenshots → `screenshots/round2-ui/`.

---

# Round 2 — chess-tester report

Build under test: `dist/` from the round-2 sources, served at `http://localhost:8765/a/b/`, Chromium 1243.
Areas: online protocol (core with `FakeRoomHub`, and the browser through the **real** `window.claude.use('room')` path
with each player in its own browser context and a Node relay acting as the room server), bots and menu, install
button, drag animation, sounds, regression, screenshots.

Summary: **0 critical, 5 major, 6 minor** (11 new: BUG-012 … BUG-022). Every bug has a failing test.
All previous tests still pass (vitest 221/221, all 8 earlier e2e scripts incl. `round2-ui.mjs`).

## How to run (round 2)

```
npx vitest run tests/online-tester.test.ts   # BUG-012…018 (15 failing tests) + 11 passing regression tests
# e2e (serve dist under /a/b/ first, see above)
node tests/e2e/tester-r2-online.mjs   # BUG-014, 015, 019, 020 — real claude.use('room') path, 3 devices + relay
node tests/e2e/tester-r2-board.mjs    # BUG-021, 022 — drag edge cases + sounds
node tests/e2e/tester-r2-menu.mjs     # passes — bots 1–6 / engine options, random colour, bot flag, install, visuals
```
Screenshots: `/mnt/project-files/chess/screenshots/tester-round2/` (`SHOTS` env overrides).

### BUG-012 · major · Draw accepted while the offerer moves: one side ends in a draw, the other keeps playing
- **Steps:** online game, White to move. White clicks «Предложить ничью» and then (as players do) makes a move.
  Black presses «Принять» before White's move arrives.
- **Expected:** both clients end in the same state (either both drawn at ply n, or the offer is stale on both and
  the game continues).
- **Actual:** Black computes `drawOffer = n, drawAccept = n` → «Ничья по соглашению», saves the game and ignores
  White's move (result set). White has n+1 moves, Black's `drawAccept` is n ≠ n+1 → no result; White waits forever
  for a Black move that never comes (Black's clock never flags either). The two sides permanently disagree.
- **Cause:** `computeResult` compares offers with each client's own `moves.length`; `mergeMoves` refuses moves once
  `result` is set. A fix: when the accept arrives after the offerer moved, treat the accepted ply as authoritative
  (truncate / or only let the offerer move once the offer is withdrawn), or ignore an accept for a ply that is no
  longer the agreed last ply on both sides.
- **Test:** `tests/online-tester.test.ts` › «BUG-012 …»
- **Status: Fixed** — `computeResult` is an absolute-state merge rule: the earliest terminal event by ply wins (chess end, resign, flag/time claim, agreement) and every client cuts its move list at that ply. An accept is bound to the offer ply k and counts only if no one but the offerer moved after k (its move was in flight), so the offerer's in-flight move is void on both sides; results are monotone (only replaced by an earlier-ply one → `resultChanged`, history record updated). Extra tests in `tests/online-identity.test.ts` (accept vs. the offerer's mating move).

### BUG-013 · major · Anyone in the room can impersonate a player who is away (resign, play moves in their name)
- **Steps:** online game in progress; the guest's connection drops (or the guest reloads). A third person in the room
  copies the guest's public presence (cid, seq, moves — all visible to every peer) and publishes it with
  `resign: 1`, or with one more legal Black move.
- **Expected:** the host's game is not affected by a peer that is not the bound guest.
- **Actual:** the host accepts it: «Победа — сдача», or the forged move is played on the host's board (after which the
  real guest's list no longer extends the host's, so the game is stuck). Binding is by the self-declared `cid`, which
  is public. (The existing test only forges a move of the *wrong* colour, which is rejected.)
- **Note:** a fix needs a secret the spectators cannot see, e.g. each player publishes an ECDH public key, both derive a
  shared key and sign/HMAC their presence (moves, flags, seq); the key pair is kept in localStorage so reload/rejoin
  still works. At least: never adopt a second peer that claims the bound cid while binding is in doubt.
- **Test:** `tests/online-tester.test.ts` › «BUG-013 …» (2 tests)
- **Status: Fixed** — seats are bound to platform-stamped identity, never to ids inside presence: `by` (user id, when the `user` capability is declared) else `peer` (document). A reloaded player (new `peer`, `by` null) reclaims its seat with the next link of a per-game SHA-256 hash chain whose secret lives only in its localStorage (`src/core/seat.ts`); a copied link never verifies as *later*, copies of the current link make the owner publish the next one, a newer tab of the same player supersedes the old one. `FakeRoomHub` now stamps `peer`/`by` like the platform (`hub.client(label, { user })`; `reconnect()` keeps the document's peer id). Both tester tests unchanged; verified they still fail with the old `online.ts` and pass now. NOTES.md «Online identity».

### BUG-014 · major · Result of an online game is not saved: finished games come back as «Незаконченная партия»
- **Steps:** online game; the opponent resigns (or a draw is agreed). Go to Меню. Or: reload the page after the loser
  has left and open the card.
- **Expected:** no «Продолжить партию» card for a finished game; re-opening it by code shows the result.
- **Actual:** Меню immediately offers «Продолжить партию · Против: Борис» for the game you just won
  (`savedOnlineGames().over` and `onlineContinue()` only look at *own* `resign`/`flag` and chess.js end; the result is
  not persisted). After a reload with the opponent gone the board is live again with «Предложить ничью / Сдаться»
  and the opponent's resignation is forgotten (screenshots `BUG-014-continue-finished-game.png`,
  `BUG-014-after-reload.png`).
- **Test:** `tests/online-tester.test.ts` › «BUG-014 …» (3 tests); `tests/e2e/tester-r2-online.mjs` (2 checks)
- **Status: Fixed** — the result (with its end ply) and end clocks are persisted in the saved record; a restored finished game is `over`; `savedOnlineGames().over` / the menu use `isSavedOver()` (persisted result, own resign/flag, finished position).

### BUG-015 · minor · After a reload the opponent's clock is wrong (frozen, or reset to the full time)
- **Steps:** timed online game (e.g. 3+2); it is the opponent's move; reload the page and continue.
- **Expected:** the opponent's clock keeps running from where it was.
- **Actual:** `oppTurnStart` is not persisted, so the opponent's clock no longer runs; if the opponent is not
  present at that moment the clock even shows the full base time (`3:00`) because `oppP` is null.
- **Test:** `tests/online-tester.test.ts` › «BUG-015 …»; `tests/e2e/tester-r2-online.mjs` («BUG-015 …»)
- **Status: Fixed** — `oppTurnStart` (wall time) and the opponent's last published clock (`oppClock`) are persisted and kept while the opponent is away, so its clock keeps running from the last published value after a reload.

### BUG-016 · major · An opponent who leaves a timed game never loses on time — the game hangs forever
- **Steps:** timed online game; on their own move the opponent closes the tab (rage-quit). Wait until their clock is
  far below zero.
- **Expected:** the remaining player wins on time (automatically once the absent opponent's clock is out, or via a
  «Засчитать победу» action), and the game goes to history.
- **Actual:** only the owner may flag its own clock, so nothing happens: the clock shows 0.0, status «Соперник
  отключился», the game is never over and never saved. The only way out is to resign or leave.
- **Test:** `tests/online-tester.test.ts` › «BUG-016 …»
- **Status: Fixed** — automatic time claim: opponent away (> 5 s) and its clock ≤ −1 s (or present but its client did not flag for 5 s) → presence `claim: ply` = flag of the side to move; draw if the claimant has only its king. Clocks freeze at the end.

### BUG-017 · minor · Long online games: presence exceeds 4 KiB at ~542 plies, then the game freezes
- **Steps:** a legal game longer than ~540 plies (`MAX_MOVES` allows 600).
- **Expected:** presence stays ≤ 4096 bytes up to the move limit, or the app stops with a clear message.
- **Actual:** at ply 542 the presence is 4099 bytes; peers (and the platform) drop it, so the last move never arrives
  and both sides wait forever.
- **Test:** `tests/online-tester.test.ts` › «BUG-017 …»
- **Status: Fixed** — moves travel as `mv` = base64url of 2 bytes/ply (`encodeMoves`/`decodeMoves`; a `moves` array is still accepted on input); 600 plies ≈ 2 KB; worst-case presence (24 emoji name, all fields maxed) ≤ 4 KiB at 600 and 1000 plies (tests); `MAX_PLIES` = 1000 → draw «Предел длины партии». Size checks are in UTF-8 bytes.

### BUG-018 · minor · `cleanName` keeps invisible/line-breaking characters and can split an emoji
- **Expected:** names are stripped of U+2028/U+2029 (line/paragraph separator), U+061C, U+FEFF, U+2060…; truncation
  to 24 must not leave a lone surrogate.
- **Actual:** these characters pass through (U+2028 breaks the line in cards and the PGN header); `'a'×23 + '😈'`
  becomes 23 a's + a lone high surrogate.
- **Test:** `tests/online-tester.test.ts` › «BUG-018 …» (6 tests)
- **Status: Fixed** — `cleanName` strips \p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}, collapses \p{Zs}, truncates by grapheme clusters (Intl.Segmenter, code-point + combining-mark fallback) to 24 clusters / 48 UTF-16 units.

### BUG-019 · major · An online game whose player name contains `"` cannot be reviewed (corrupt PGN in history)
- **Steps:** host names himself `Вася "Шах"` (any `"` or `\`), play an online game to the end, press «Разбор»
  (or open it from Прогресс).
- **Expected:** the game opens in Разбор.
- **Actual:** «Не удалось разобрать PGN (строка 5, символ 1)»: `onlinePgn()` writes the name into the `[White "…"]`
  tag without escaping, so the PGN stored in `khod:history.v1` is invalid for both players (an opponent can break
  your history). Fix: escape `\` and `"` in tag values (or strip `"` in `cleanName`).
- **Test:** `tests/e2e/tester-r2-online.mjs` («BUG-019 …»), screenshot `online-review-guest.png`
- **Status: Fixed** — `pgnTagValue()` escapes `\` and `"` (and drops line breaks) for the online PGN; `parsePgn` accepts escaped tag values (chess.js 1.4 cannot: such tag lines are unescaped and set after loading). `tests/pgn-escape.test.ts`.

### BUG-020 · minor · Re-opening a finished online game replays the win/lose sound
- **Steps:** finish an online game (mate), reload, open the online screen and enter the same code.
- **Expected:** silent (nothing happened); the game is not saved again (this part works).
- **Actual:** `connect()` → `computeAndAnnounce()` emits `gameover` again and the view plays `win`/`lose`.
- **Test:** `tests/e2e/tester-r2-online.mjs` («BUG-020 …»)
- **Status: Fixed** — `gameover` is emitted only for a live transition (the game was seen unfinished in this session); a game restored finished or first seen finished (late spectator) is silent.

### BUG-021 · minor · Resigning while the promotion picker is open leaves the pawn drawn on the 8th rank
- **Steps:** FEN `8/P6k/8/8/8/8/8/4K3 w - - 0 1` → «Играть отсюда», play Ke2, then drag a7→a8 (picker opens),
  press «Сдаться» twice.
- **Expected:** the picker closes and the pawn goes back to a7.
- **Actual:** the pawn stays drawn on a8 (the game record has it on a7): `setInteractive(false)` / `setPosition()`
  call `closePromo()` without `snapBack()`, and the unchanged a7 square is not re-placed.
  Screenshot `BUG-021-pawn-left-on-a8.png`. Same path on any game end while the picker is open (flag).
- **Test:** `tests/e2e/tester-r2-board.mjs` («BUG-021 …»)
- **Status: Fixed** — `closePromo()` snaps the pawn back to its origin unless the move is being committed; every close path (game end, `setInteractive(false)`, `setPosition`, flip, shade click) goes through it.

### BUG-022 · minor · A second finger/pointer during a drag cancels it and can make its own move
- **Steps:** drag a piece with one pointer; while holding it, a second pointer (second finger, palm) goes down on
  another own piece and slides two squares.
- **Expected:** the second pointer is ignored while a drag is active (chessground behaviour).
- **Actual:** `onDown` cancels the first drag and starts a new one for the second pointer; releasing it plays that
  move (a2-a4 in the test).
- **Test:** `tests/e2e/tester-r2-board.mjs` («BUG-022 …»)
- **Status: Fixed** — `onDown` ignores any pointer other than the one that owns the active drag.

## Round 2 — checked and passing

- **Online core** (`tests/online-tester.test.ts`): HTML names kept as text, RLO stripped; wrong types / cyclic
  presence never throw; 300-ply presence < 4 KiB in UTF-8 bytes with a long Cyrillic name; both players reload at
  once and continue; a spectator publishing `role: guest` with its own cid cannot take over; a second host with
  the same code does not steal the guest; both players moving at once (only the side to move succeeds); rematch
  crossed with an immediate resign — same result, `gameover` exactly once per game on each side; `gameover` once
  on both players and the spectator (mate); increment only to the mover; a move made while both were offline is
  delivered.
- **Online in the browser** (`tester-r2-online.mjs`, real `claude.use('room')` path, 3 contexts): join, spectator
  (no buttons, clicks do nothing, «Победа чёрных», hears neither win nor lose), HTML name rendered as text (no
  `<img>`, no script), bidi stripped, reload of guest then host with «Продолжить партию», mate → «Поражение/Победа
  — мат», sounds check+win for the Black winner and lose for White, history saved once on **both** devices and not
  again after reopening, review of an online game (plain names), hostile peers (100 KB name, wrong types, forged
  spectator resign, null/strings/arrays) do not disturb the game, own presence ≤ 341 B, «Соперник отключился»
  after ~5 s and the absent opponent's clock keeps running.
- **Bots & menu** (`tester-r2-menu.mjs`): levels 1–6 — card text, opponent card name/«≈ Elo · уровень N», six
  different icons, engine options (levels 1–2 `Skill Level 0`; 3–6 `UCI_LimitStrength` + `UCI_Elo` 1400…2400),
  movetime 100…1000, level saved with the game; «Случайно» gives both colours and stays «random» in settings;
  the bot runs out of time → «Победа · Время истекло», win sound, saved once as 1-0/timeout, no continue card;
  continue card while the bot is to move; install: `installed` → «Открыть приложение» + `open()` only on click,
  `available` → `request()` only on click, failure → error line and the button works again; hidden for
  `unavailable`, `not_granted`, a throwing `state()`, a rejecting or hanging `use()`; inside the app window the
  dock icon is set exactly once (also after navigating) and `setOptions` is never called.
- **Drag** (`tester-r2-board.mjs`): a drag held for 3 s is not interrupted by background analysis; off-board drop
  snaps back silently; right click during a drag; flip (F) during a drag; castling by drag O-O, O-O-O and king onto
  rook; promotion by drag, cancelled picker snaps back, queen with `promote` sound; flipped board as Black; touch
  drag on a phone (lift scale 1.35, move made, first touch unlocks audio); reduced motion — scale 1, no transitions
  or animations.
- **Sounds**: no AudioContext before the first gesture (also after reload); move/capture/castle/check/promote by
  kind, captured piece removed after its fade; illegal drop; hint; trainer correct/wrong; Black mates → win, Black
  resigns → lose; silent: undo, Разбор navigation, continuing a restored game; volume persists and becomes the
  master gain after reload; mute persists; volume 0 is silent.
- **Visual** at 1400×900 and 390×844, light/dark: menu, bot picker (start bar above the tab bar, no clipped labels),
  online lobby/waiting, settings dialog — no horizontal overflow, dialog fits; no console errors or warnings in any
  script.
- **Regression**: vitest 221/221 and all 8 earlier e2e scripts pass.

## Round 3 — standalone web build, P2P online, desktop app, CI (chess-tester)

Builds under test: `npm run build:web` → `dist-web/` and `dist-web-local/` (`VITE_PEER_HOST=127.0.0.1 VITE_PEER_PORT=9000`),
served under `/khod-chess/` (GitHub Pages-like: `max-age=600`, HTML `no-cache`), local PeerServer on 127.0.0.1:9000
(the sandbox proxy blocks 0.peerjs.com); `npm run build` → `dist/` (artifact); `desktop/out/Khod-1.0.0-linux-x86_64.AppImage`.

Summary round 3: **0 critical, 3 major, 4 minor, 1 trivial** (BUG-023…BUG-030, 8 bugs).

### How to run (round 3)

```
VITE_PEER_HOST=127.0.0.1 VITE_PEER_PORT=9000 npx vite build --mode web --outDir dist-web-local
npm run build                                    # artifact (checked by tester-r3-p2p «art»)
node tests/e2e/tester-r3-web.mjs                 # PWA / sub-path / SW / manifest / install button
node tests/e2e/tester-r3-p2p.mjs                 # P2P: malicious peer, signalling down, host/guest leave, slow net, collision
ONLY=g3 node tests/e2e/tester-r3-p2p.mjs         # one group (art, g1…g6)
xvfb-run -a node tests/e2e/tester-r3-electron.mjs   # packaged AppImage (build it first: cd desktop && npm run dist:linux)
```

### BUG-023 · major · Offline after the first visit: the engine is unavailable (the wasm is never cached on the first visit)
- **Steps:** fresh profile → open the site (e.g. `/khod-chess/`), go to «Игра», play a move against the bot (engine
  loads), wait until the service worker is active; go offline; reload; «Игра».
- **Expected:** the app works offline after the first visit including Stockfish (the install button even promises «Своё
  окно, работает без интернета»; NOTES: «the 7 MB wasm is cached on first use»).
- **Actual:** «Движок недоступен. Можно играть вдвоём…»; console `WASM streaming failed: TypeError: Failed to fetch` and an
  uncaught `Failed to fetch` pageerror. The SW registers on `load` and the engine worker is created before `clients.claim()`,
  so the worker (and its wasm fetch) is not controlled; `stockfish-18-lite-single.wasm` lands in no cache. Only a
  *second* online visit caches it (that is why `p2p-online.mjs`, which reloads before going offline, passes).
  Screenshot `tester-round3/web-BUG-023-offline-engine-unavailable.png`.
- **Test:** `tests/e2e/tester-r3-web.mjs` («BUG-023 …»)
- **Status: Fixed** — `web/sw.js`: the engine (worker, loader, 7 MB wasm) has its own cache `khod-engine-<hash of the engine files>`, filled on **install** (and re-checked on activate; the fetch handler also stores engine files there), so the SW is only active once the engine is offline-ready; `src/pwa.ts` registers the SW at once instead of on `load`. The engine cache survives app deploys and is replaced when the engine files change.

### BUG-024 · minor · Opening any non-HTML file of the site replaces the offline start page
- **Steps:** visit the site (SW active), then open `/khod-chess/manifest.webmanifest` (or an icon, `sw.js`,
  `engine/Copying.txt`…) in the tab; later, offline, open `/khod-chess/`.
- **Expected:** the app.
- **Actual:** the raw manifest JSON. The SW's network-first navigation handler stores *every* successful navigation
  response under the shell key `./` (`c.put(scopeUrl('./'), res.clone())`) without checking that it is the app's HTML.
  Screenshot `tester-round3/web-BUG-024-offline-shell-is-manifest.png`.
- **Test:** `tests/e2e/tester-r3-web.mjs` («BUG-024 …»)
- **Status: Fixed** — the navigation handler stores a response as the offline shell only if it is the app's start page (scope root or `index.html`), `200`, same-origin and `text/html`; any other navigation in scope is passed through untouched.

### BUG-025 · minor · Runtime cache is never pruned: every deploy leaves old hashed assets behind forever
- **Steps:** visit build A; deploy B; reload (new assets are fetched through the old SW into `khod-runtime-v1`); close
  tabs (B activates); deploy C; same.
- **Expected:** on activate the new SW drops runtime entries that belong to old builds (the code comment in `activate`
  even says «drop runtime entries the new shell already has»), so storage stays bounded and a same-named engine file
  (`stockfish-18-lite-single.wasm`) is refreshed when the engine is updated.
- **Actual:** nothing is deleted from `khod-runtime-v1`; B's CSS is still there after C is active (the code for the
  comment is missing). A wasm cached once is served cache-first forever, even if a later build ships a different file
  under the same name next to a new loader.
- **Test:** `tests/e2e/tester-r3-web.mjs` («BUG-025 …»)
- **Status: Fixed** — runtime cache is versioned (`khod-runtime-<version>`); on activate every `khod-*` cache that is not the new version's shell/engine/runtime is deleted (old shells, old runtimes incl. hashed assets fetched through the old SW, old engine caches). A changed engine file under the same name gets a new engine cache.

### BUG-026 · major · Host leaves for good: the guest sees «Нет связи — Переподключение…» forever and can never win on time
- **Steps:** host creates a 3+2 game, guest joins, 1.e4 e5 (host to move); the host closes the tab for good. Wait 30 s;
  then let the host's clock run out (test fast-forwards the guest's clock by 3 min 20 s).
- **Expected:** as in the artifact (and as the host sees when the guest leaves, checked in g4): «Соперник отключился ·
  Ждём переподключения…», the absent host's clock keeps running and the guest wins on time («Победа — время истекло»).
- **Actual:** the hub (= host) disappears, so the guest's transport is `connected() = false` → status `offline` →
  banner «Нет связи · Переподключение…» (suggests the guest's own internet is broken; it is fine). `tick()` only claims a
  flag while `connectedFlag` is true, so the game never ends: the guest is stuck with an unfinished game forever.
  Screenshots `tester-round3/p2p-BUG-026-guest-after-host-left.png`, `p2p-BUG-026-no-win-on-time.png`.
- **Test:** `tests/e2e/tester-r3-p2p.mjs` (group g3, «BUG-026 …»)
- **Status: Fixed** — `room-p2p.ts` client: a `peer-unavailable` answer from the signalling server sets `hubAbsent` (the server answered = own network fine, the host is not registered). `connected()` = linked to the hub **or** (signalling ok and host absent), so OnlineGame shows «Соперник отключился · Ждём переподключения…», keeps the absent host's clock running and claims on time by the existing rules (CLAIM_GRACE_AWAY) → «Победа — время истекло». Own network loss (signalling down / no answer) still shows «Нет связи». New `NamedRoom.hostMissing?()` / `OnlineState.hostMissing`.

### BUG-027 · major · One member can cut every other player/spectator off the hub with a single 16 KB presence
- **Steps:** any peer with the code joins (completes the handshake with its own key — any spectator can) and sends
  `{t:'p', presence:{junk:'z'.repeat(≈16230)}, at}` (JSON ≈ 16 240 chars).
- **Expected:** an oversized presence is rejected or not relayed; other members are not affected.
- **Actual:** `parseWire` accepts presences up to `MAX_MESSAGE_CHARS = 16384` chars, but PeerJS's JSON channel refuses
  any message ≥ `chunkedMTU = 16300` bytes. The hub's relay `{t:'rel', peer, presence, at}` is ~30 bytes bigger than the
  incoming `p`, so `send` emits `error: message-too-big` → `onLinkClosed` → the hub drops the guest's and spectator's
  links. On reconnect `authed()` sends the stored presence again → dropped again: guest and spectator show «Нет связи ·
  Переподключение…» until the attacker leaves. (Cyrillic text is 2 bytes/char in UTF-8 — the limit is in chars, the MTU in
  bytes.) Screenshot `tester-round3/p2p-BUG-027-guest-cut-off.png`.
- **Test:** `tests/e2e/tester-r3-p2p.mjs` (group g1, «BUG-027 …»)
- **Status: Fixed** — presences are capped at `MAX_PRESENCE_BYTES = 8192` UTF-8 bytes (was 16 384 chars) in `parseWire` for `p`, `own` and `rel`; the accepted presence is a fresh copy re-parsed from its own serialization, and only that is stored/relayed. `send()` never hands PeerJS a message > 16 000 bytes, and a `message-too-big` error no longer closes the link.

### BUG-028 · minor · Unauthenticated links are never dropped if they send `hb`; 32 of them lock everyone else out
- **Steps:** a raw PeerJS client opens data connections to `khod-<code>` and never sends `hi`, only `{t:'hb'}` every 2 s;
  it re-opens a link whenever one is closed (34 in total). Wait 25 s. A new spectator enters the code.
- **Expected:** «unauthenticated links dropped after 15 s» (NOTES) — pending links are closed regardless of traffic; the
  member cap counts authenticated members only (or pending links have their own small cap).
- **Actual:** `adopt()` updates `lastRx` on *any* data incl. `hb`, and `heartbeat()` drops pending links by `lastRx`, so
  they live forever; `links.size + pending.size >= 32` refuses every new connection. 30 links still open after 25 s; the
  new spectator gets «Не удалось соединиться: возможно, сеть блокирует прямые соединения…» (wrong: the network is fine).
  A player whose link drops must race the attacker for a freed slot. Screenshot `tester-round3/p2p-BUG-028-locked-out.png`.
- **Test:** `tests/e2e/tester-r3-p2p.mjs` (group g1, «BUG-028 …»)
- **Status: Fixed** — pending links have a deadline from their creation (`born`), not from the last received message; the member cap counts authenticated members only; handshakes have their own budget (≤ 2 per remote PeerJS id, ≤ 8 in total; the oldest gives way).

### BUG-029 · minor · No rate limit on presence: one member's flood delays everyone's moves by ~8 s
- **Steps:** an authenticated member sends 3000 small `p` messages in a burst; the guest then moves.
- **Expected:** the move reaches the host in about the usual time (~120 ms here); a member publishing faster than a few
  updates per second is throttled/coalesced or dropped.
- **Actual:** the host gets the move after 7.5–8.3 s: every `p` runs `firePeers()` (a full OnlineGame sync) and is relayed
  to every other member (amplification ×N). Spectators lag the same way.
- **Test:** `tests/e2e/tester-r3-p2p.mjs` (group g1, «BUG-029 …»)
- **Status: Fixed** — hub: per connection latest-wins presence with at most one applied/relayed update per 50 ms (`PRESENCE_MIN_INTERVAL_MS`, ≤ 20/s); the first update after a quiet period is applied at once (no added move latency).

### BUG-030 · trivial · A JSON `null` from any peer throws an uncaught TypeError in the host page
- **Steps:** before any handshake, a raw client sends `null` (also works with other junk) on a JSON data connection to the hub.
- **Expected:** ignored (as `parseWire` would).
- **Actual:** PeerJS's JSON channel reads `deserializedData["__peerData"]` before the app sees the message →
  `pageerror: Cannot read properties of null (reading '__peerData')` on every such message (error-reporting noise;
  anyone who can reach the hub id can spam it). Needs a guard outside PeerJS (e.g. `serialization: 'raw'` + own
  `JSON.parse`, or rejecting connections whose `serialization` is not the expected one — a peer may also pick
  `binary`, which the hub accepts today).
- **Test:** `tests/e2e/tester-r3-p2p.mjs` (group g1, «BUG-030 …»)
- **Status: Fixed** — `hardenConn()` wraps the PeerJS DataConnection's `_handleDataMessage` (json, binary and raw serialisations) so a message PeerJS cannot parse (`null`, junk, bad chunks) is dropped instead of throwing in its listener.

## Round 3 — checked and passing

- **Web build under `/khod-chess/`** (`tester-r3-web.mjs`): menu in ~250 ms, no `window.claude`, every tile/tab opens
  at once, online lobby ready in < 100 ms; nothing requested outside the sub-path and no external host (fonts Onest +
  JetBrains Mono from the site, also offline); manifest: relative `id/start_url/scope` resolve to the sub-path, standalone,
  `lang: ru`, icons 192/512 any + 512 maskable exist with the declared sizes/type, maskable is full-bleed;
  apple-touch-icon and theme-color; SW scope = `/khod-chess/`, a page outside it is not controlled; offline reload shows
  the app, fonts and the P2P lobby; update flow: the next reload after a deploy serves the new index (network-first),
  the new SW waits while old tabs are open, takes over after they close and deletes the old shell; offline after the
  update serves the new build; install button hidden without `beforeinstallprompt`, shown after it (mini-infobar
  suppressed), `prompt()` once on click, hidden after use and after `appinstalled`.
- **P2P** (`tester-r3-p2p.mjs`, real WebRTC between contexts): before the handshake only `hi` is answered; a client
  claiming the guest's public key with a forged or replayed proof is disconnected and never gets the game; an
  authenticated member replaying/forging the guest's presence, sending `rel/gone`, a 1 MB message over a `binary`
  connection or ArrayBuffers does not disturb the game (host still plays Борис, no false result); 30 rapid plies in ~3.4 s
  with identical move lists; signalling server killed mid-game → moves keep flowing over the data channels for 15+ s with
  no banners, server back → hub re-registers, reloaded guest rejoins; create/join with the server down → «Не удалось
  связаться с сервером соединений…» (not «не найдена»); guest leaves for good → host sees «Соперник отключился» and wins on
  time; «Slow 3G» signalling + 250 ± 100 ms data-channel latency: join in ~11.6 s, 12 plies, no false «отключился»; code
  collision → a fresh code, no error. Existing `p2p-online.mjs` (spectator, both reloads, mate, history, wrong code,
  offline after a reload) passes. Note: at ~1.2 s one-way latency the join takes > 15 s and shows «Партия с таким кодом
  не найдена» although the game exists (the 15 s timer) — extreme network, not filed. *(Programmer: addressed — the join
  timer only says «не найдена» when the signalling server answered `peer-unavailable`; with no answer yet it keeps waiting
  up to 60 s («медленная сеть, ждём ответа»), then says the connection is too slow. Checked with `LAT='[1800,100]'
  ONLY=g5`: joined after 16.1 s.)*
- **Artifact build** `dist/`: one JS chunk, no PeerJS/WebRTC, no SW/manifest, platform `room` path; all round-1/2 e2e
  scripts pass on it (game-end-history, hint-count, play-flows, races, review-train, round2-ui, storage-denied,
  tester-r2-board, tester-r2-menu, tester-r2-online, visual); vitest 288/288.
- **Desktop** (`electron-smoke.mjs` dev build + `tester-r3-electron.mjs` packaged AppImage): the AppImage itself starts
  (`APPIMAGE_EXTRACT_AND_RUN`) on `app://khod/index.html`; desktop entry Name=Ход, Categories=Game, icon in `.DirIcon` and
  hicolor 256/512, window WM_CLASS `khod/Khod` matches `StartupWMClass=khod`; packaged app ignores `KHOD_WEB_DIR` /
  `KHOD_SIGNAL_ORIGINS`; 1360×900 (clamped to the work area), minimum 380×560 enforced; no menu bar on Linux; Ctrl+Shift+I,
  F12, Ctrl+Shift+J do not open devtools; `target=_blank` → `shell.openExternal`, no new window; navigation to
  https/file blocked in the window (http(s) handed to the browser, file:/javascript:/smb: never); `window.open` denied;
  no file outside `web/` via `app://` (`..`, `%2e%2e`, `..%2f`); CSP header present, injected inline script blocked;
  notification/microphone/geolocation denied; a second instance exits and the first window stays the only one.
- **CI**: `actionlint` 1.7.12 — no findings on both workflows; every referenced action major exists as a tag
  (`git ls-remote`: checkout v7, setup-node v7, configure-pages v6, upload-pages-artifact v5, deploy-pages v5,
  upload-artifact v7, download-artifact v8, softprops/action-gh-release v3); pages: `pages: write` + `id-token: write`,
  concurrency `pages` without cancel, artifact path `dist-web`; release: tag `v*`, 3-OS matrix with unique
  `installer-<os>` artifacts merged by `pattern`, `CSC_IDENTITY_AUTO_DISCOVERY=false` + mac `identity: null`,
  `--publish never` (no GH_TOKEN needed; the release step uses the default `github.token` with `contents: write`).
  Simulated in a clean clone: `npm ci` → vitest → `build:web` gives a byte-identical `dist-web/`; `npm version 1.2.3` in
  desktop keeps `npm ci` working; `electron-builder --linux AppImage --publish never` with CI tag env → `Khod-1.2.3-linux-x86_64.AppImage`.
  Nit: the release `build` job inherits `contents: write` (only the `release` job needs it). *(Programmer: fixed —
  workflow default `contents: read`, `contents: write` only on the `release` job.)*

## Round 5 — «Вдвоём против Фишера» (chess-tester)

Builds under test: `npm run build` → `dist/` (artifact, `#dev-online` «две вкладки»), `npm run build:e2e` →
`dist-web-relay/` (local MQTT brokers); Chromium 1243 at 1400×900 and 390×844, light + dark, reduced motion;
real Stockfish 18 lite in Node for the boss. Core over `FakeRoomHub` (vitest, fake timers).

Summary round 5: **0 critical, 0 major, 8 minor, 3 trivial** (BUG-031…BUG-041, 11 bugs) — all 11 fixed (programmer, v1.2.0).

### How to run (round 5)

```
npx vitest run tests/coop-tester.test.ts          # protocol edge cases (3 bug tests fail until fixed)
node tests/boss-tester.node.mjs                   # real engine: full strength after weak jobs, movetime, mates, abort
npm run build && node tests/e2e/tester-r5-fischer.mjs   # UI (ONLY=cut,layout,end,online), screenshots → tester-round5/
```

### BUG-031 · minor · Engine hand-over back to the host: the same team move is taunted twice
- **Steps:** host gone → guest `takeOver()` (guest's engine plays Fischer) → guest makes a move; the guest's engine
  has already classified it and published a taunt, its search is still running → the host comes back.
- **Expected:** one reaction per team ply (NOTES: «reacts to the team move first … once per ply»), whoever computes.
- **Actual:** the resume epoch moves the engine to the host, whose `reacted` is from before the absence → it classifies
  ply 5 again and publishes a second line (`move.c` from the guest's engine, then `move.a` from the host): two bubbles
  for one move on both screens. (`reacted` should follow the published taunts / verdicts, e.g. `tn.ply` ≥ n ⇒ reacted.)
- **Test:** `tests/coop-tester.test.ts` «host returns while the guest's engine is thinking for the boss…»
- **Status: Fixed** — `coop.ts`: `setTaunt` marks a published team-move reaction (`move/check/queen/castle/winning/losing`, `ply` = the boss ply) as reacted (`reacted = max(reacted, tn.ply)`), whoever computed it; `react()` re-checks `reacted` after the classification await. The host taking the engine back adopts the guest's line and does not taunt ply 5 again.

### BUG-032 · trivial · Quote gap («не чаще раза в 8 ходов») resets when the host reloads
- **Steps:** `fischerCatalogue` says a quote at ply 1; the host reloads; the team keeps playing «best» moves.
- **Expected:** next genuine quote ≥ 16 plies later.
- **Actual:** quotes at plies 1, 13, 29 — the catalogue's `lastQuote` lives in a closure and is not restored after
  the reload; only the «not in the last 5 ids» rule remains (≈ 10 plies). Could derive the last quote ply from
  `recentIds`/persisted taunts.
- **Test:** `tests/coop-tester.test.ts` «quote gap survives a host reload»
- **Status: Fixed** — `coop.ts`: every line said in a game is logged with its ply (`said`, last 32, persisted in `khod:coop.v1` / `coop.local.v1`, also filled from the partner's published taunts) and passed to the catalogue as `TauntContext.said`; `fischerCatalogue` derives the last quote ply from it (the closure stays as a fallback), so the 16-ply gap survives reloads and engine hand-overs.

### BUG-033 · trivial · `winning`/`losing` swing lines far more often than DESIGN allows
- **Steps:** evaluation oscillates 80 % ↔ 50 % team win between team moves (stub classification).
- **Expected:** DESIGN «team_winning / team_losing … не чаще раза в 10 ходов».
- **Actual:** swing taunts at plies 1, 5, 9, 13 … (every second team move) — only the 70/55 hysteresis limits them.
- **Test:** `tests/coop-tester.test.ts` «winning/losing swings are not taunted more often than once per 10 moves»
- **Status: Fixed** — `teamMoveEvent(…, {ply, lastSwing})`: a `winning`/`losing` swing is said at most once per `SWING_GAP_PLIES` = 20 plies (last swing ply taken from the `said` log, so it survives reloads); in between the move gets its ordinary event (hysteresis state still updates).

### BUG-034 · minor · Cutscene dialog does not take keyboard focus; Tab reaches the game behind it
- **Steps:** start a game (animated scene or the reduced-motion static card); press Tab.
- **Expected:** `role=dialog aria-modal=true` → focus moves into it («Пропустить» / «Начать · 6»), Tab stays inside,
  focus goes to the game when it ends. A keyboard / screen-reader user on the static card expects «Начать» focused.
- **Actual:** focus stays on `<body>` (the lobby button that had it was removed); Tab walks into the board / side
  column behind the overlay; after the scene focus is on `<body>`. (Esc/Enter/Space still work via the window listener.)
- **Test:** `tests/e2e/tester-r5-fischer.mjs` (cut) «keyboard focus moves into it», «Tab stays inside», «static card: «Начать» button has focus»
- **Status: Fixed** — `Cutscene`: focus moves into the dialog on start («Пропустить» in the animated scene, «Начать · N» on the static card, the dialog itself (`tabindex=-1`) on the rematch card); Tab / Shift+Tab are trapped inside (and a focus-out is pulled back); on the end focus goes to the game's turn pill (`role=status`, `tabindex=-1`), which announces whose move it is.

### BUG-035 · minor · Desktop: a two-line quote bubble grows the profile and pushes the board down (pill off-screen at 1400×900)
- **Steps:** 1400×900; a quote with its «— цитата» line (e.g. `q-tactics-flow`, `q-ego`) or any 55+ character line.
- **Expected:** DESIGN «слот пузыря min-height … зарезервирован, раскладка не прыгает».
- **Actual:** the bubble is ~80 px high in a 56 px slot → the profile grows, the board jumps 12 px down and back when the
  bubble leaves; the turn pill under the board ends at y≈907 (cut off). Screenshot `tester-round5/bubble-longest-quote-desktop-light.png`.
- **Test:** `tests/e2e/tester-r5-fischer.mjs` (layout) «longest quote bubble does not push the board»
- **Status: Fixed** — `fischer.css`: the bubble slot has a fixed reserved height (`--fi-slot-h: 84px`, enough for a two-line quote + «— цитата» or a three-line line at 14 px), the bubble is laid out inside it without changing the profile's height; `--fi-prof-h` (124 px) and the board-size formula now match the real profile height, so at 1400×900 the board top never moves and the pill ends at y = 876. In a narrow column (< 560 px, small desktop windows) the name block steps aside while a bubble is shown (same row height).

### BUG-036 · minor · Phone: the bubble over the board's top ranks swallows taps on those squares
- **Steps:** 390×844; a line appears (shown ~5–6 s, Fischer replies after ~2.5–3.7 s); on the team's turn tap a
  square in Fischer's two back ranks (e.g. to capture on f7).
- **Expected:** the move goes through (the bubble is decoration; DESIGN: tap hides it).
- **Actual:** the bubble (`pointer-events: auto`) covers 1.4 ranks (longest line) / 1.8 ranks (quote + source);
  the tap only hides the bubble, the square is not selected — the move is lost and has to be repeated. Fix e.g.:
  `pointer-events: none` on phone, or hide the bubble when the team's turn starts.
  Screenshot `tester-round5/bubble-longest-quote-phone-light.png`.
- **Test:** `tests/e2e/tester-r5-fischer.mjs` (layout) «squares under the … bubble still take taps»
- **Status: Fixed** — Phone: the bubble slot and bubble are `pointer-events: none` (taps reach the squares under it), and the bubble hides itself when the team's turn starts (`screens/fischer.ts`, phone layout only), so the top ranks are clear for the move. The bubble still overlays the board edge while Fischer is to move.

### BUG-037 · minor · Phone: no visible feedback for an out-of-turn move
- **Steps:** 390×844; while Fischer (or the partner) is to move, tap a team piece and a target square.
- **Expected:** DESIGN «звук illegal, пилюля трясётся»; something visible on phone.
- **Actual:** the turn pill is `display: none` under 700 px, so its shake is invisible; the cursor hint does not exist on
  touch; with sound off nothing happens at all. (Shake the team card / the active tile instead on phone.)
- **Test:** `tests/e2e/tester-r5-fischer.mjs` (layout) «phone-…: visible feedback for an out-of-turn move»
- **Status: Fixed** — The turn pill is shown on phone too (compact 32 px, under the board; the whole board still in view at 390×844), so the out-of-turn shake + «Ходит Фишер / Миша» are visible without sound.

### BUG-038 · trivial · Resign before the first move: «Команда сдалась · 0-й ход»
- **Steps:** one device (or online), team white, resign right after the cutscene.
- **Expected:** «Команда сдалась» (no move number) or «1-й ход».
- **Actual:** `moveNo = floor((n-1)/2)+1` with n = 0 → «0-й ход». Screenshot `tester-round5/end-resign-ply0-desktop-dark.png`.
- **Test:** `tests/e2e/tester-r5-fischer.mjs` (end) «resign before the first move»
- **Status: Fixed** — `endText`: no move number before the first move — «Команда сдалась» (or who resigned, BUG-039) without «· 0-й ход».

### BUG-039 · minor · Online resign: nobody is told who resigned
- **Steps:** online; the guest (Миша) resigns while it is the host's turn.
- **Expected:** DESIGN «решает тот, кто нажал … видно обоим: «Аня сдала партию»» / «Сдача: «Аня сдала партию» вместо eyebrow».
- **Actual:** both see «Команда сдалась · 2-й ход»; the host just gets a loss card without knowing the partner gave up.
  (The core knows it: the resigning seat's presence carries `resign`.)
- **Test:** `tests/e2e/tester-r5-fischer.mjs` (online) «host's end card says who resigned»
- **Status: Fixed** — Core: `CoopState.resignedBy` / `CoopLocalState.resignedBy` (online: derived from the own `resignPly` vs the result ply, spectators from the seats' `resign`; one device: `CoopLocal.resign(by)` with the player to move, persisted). The end card's eyebrow says «Миша сдал партию · 2-й ход» / «Аня сдала партию» / «Вы сдали партию» (gender from the name: -а/-я feminine except common male diminutives such as Миша, Никита, Илья; names of either gender such as Саша / Женя → «Саша — сдача партии»); «Команда сдалась» only when unknown (one device, resigned on Fischer's turn).

### BUG-040 · minor · After a rematch the start line is a bubble on the guest only (taunts not identical)
- **Steps:** online; finish a game, rematch (host asks, guest accepts).
- **Expected:** identical bubbles on both (the start line inside the 1.5 s rematch card on both, or as a bubble on both).
- **Actual:** the host's intro consumes the `start` taunt (`lastTaunt`); on the guest it arrives after the 1.5 s card
  closed → shown as a bubble there only (host bubbles: 3, guest: 4, extra `start-6`). Same race in game 0 when the guest
  skips the scene before the host's start line arrives.
- **Test:** `tests/e2e/tester-r5-fischer.mjs` (online) «taunt bubbles identical»
- **Status: Fixed** — The `start` line is the intro's content only: it is never shown as a bubble to the players (only to a spectator, who has no intro). The partner's rematch card (non-holder, line not yet here) waits for the holder's line: up to 4 s, held 1.2 s after it arrives; the full cutscene shows it whenever it arrives while running (`setDare`). Bubbles are now identical on both screens.

### BUG-041 · trivial · PGN name of the boss differs from the design
- DESIGN `FISCHER_PROFILE.pgnName` = «Stockfish 18 («Бобби Фишер», полная сила)» («имя движка оставить честным»);
  `coopPgn` writes «Фишер (Stockfish 18)». Not wrong, just not the agreed tag.
- **Test:** `tests/coop-tester.test.ts` «the boss tag is the design's honest engine name»
- **Status: Fixed** — `coopPgn` writes `BOSS_PGN_NAME` = «Stockfish 18 («Бобби Фишер», полная сила)» (= `FISCHER_PROFILE.pgnName`); Разбор shows it as «Фишер (Stockfish 18)».

## Round 5 — checked and passing

- **Protocol** (`tests/coop-tester.test.ts`, 32 tests, 4 are the bug tests above): en passant by the guest, castling by
  the host, Fischer's promotion, the guest's capture-promotion with check — identical SANs/events on both, `castle` /
  `check` reactions; a promotion move without a piece is refused, under-promotion goes through; stalemate, insufficient
  material, threefold and 50-move draws (team w and b, ended by a team move or by Fischer): `1/2-1/2` on both, one
  gameover and one history record each, `draw` taunt, no move after the end; host resigns while Fischer thinks (job
  aborted, result at that ply), guest resigns on the host's turn; reloads: host during Fischer's search (one move, one
  taunt), guest right after its own move (move survives), both during Fischer's turn (guest back first → boss-waiting →
  host back → one move), host during the intro (boss not held forever), host before the guest ever came
  (bothConnected once each), guest during its cutscene (no replay of bothConnected / start taunt); no takeover while the
  partner is present; rematch chain of 3 games (colour w/b/w, opener host/guest/host, bothConnected + start line once per
  game, equal history on both); a spectator joining after the end (result, no gameover/taunt replay, no history,
  follows the rematch, cannot resign); 280 plies with the real `fischerCatalogue`: ids identical, no immediate repeat,
  every id resolves, never `q-war`, quote gap ≥ 16 plies; 24-character emoji names, 500 plies + taunt < 4 KiB, over-cap
  presence rejected. Persona content: no identity/nationality/religion/politics vocabulary in any line or shown quote,
  all lines ≤ 90 chars with 12-character names, unique ids, cutscene quote and every quote hook `genuine` + `primary`,
  `q-war` never resolves, disclaimer text as required.
- **Real engine** (`tests/boss-tester.node.mjs`): after a bot at the UCI_Elo floor, a bot below it (Skill 0), an explicit
  skill 3 and a multipv-3 review analysis, every boss `go movetime 2500` runs with `UCI_LimitStrength false`, `Skill Level 20`,
  `MultiPV 1`, and takes 2.50 s; a bot after the boss is limited again (UCI_Elo 1400); `startedAt` in the past →
  no second wait; forced mates converted against full-strength defence within the reference distance (mate in 1, Philidor
  smothered mate in 4, Légal-type mate in 2, rook ladder in 2, K+Q vs K in 7 ≤ 10, black's Qh4#), each first move held to
  ≥ 1.2 s; abort after 0.5 s → `EngineCancelledError` at once, the next search is normal; takes a hanging queen.
  `npm run test:boss` passes.
- **UI** (`tests/e2e/tester-r5-fischer.mjs`, 82 OK + 14 bug checks): the cutscene covers the board, «F»/arrows do
  nothing, Fischer is held during the animated scene and the static card and moves right after; the scene ends by itself
  at ≈ 8.4 s and shows once; static card: disclaimer, «— цитата, 1972», countdown 6 → 0 starts the game; profile above the
  board, the whole board in view and the disclaimer visible in the profile at 1400×900 and 390×844, light and dark; the
  portrait changes expression with a bubble; the longest line/quote is never clipped; desktop bubbles never overlap the
  board; out-of-turn click/drag never moves (local and online, both seats); pills «Ваш ход» / «Ходит Миша»; tap after
  1 s and Enter skip; online rematch («Принять реванш», name card on both, team black, the guest opens); review of a coop
  game shows «Аня и Миша» and Фишер, PGN Result/Termination right; progress lists the game; no console errors.
  Existing `fischer-ui.mjs` 69/69.
- **Ethics note (not a bug):** `q-good-moves` (the cutscene quote, shown as «— цитата, 1972») is marked `primary`, but
  its code comment cites a blog and a listicle that quote the Washington Post — no article/date. Worth replacing the
  comment with the WaPo reference itself (or dropping the year). *(Programmer: resolved — the primary source is The New
  York Times, 4 July 1972, pp. 1 and 14, Peter Kihss, «Fischer Leaves for Iceland After Briton Adds to Prize»
  (identified by Edward Winter, Chess Notes C.N. 5830; the article's transcription confirms the sentence). Not the
  Washington Post. The year 1972 stays; the comment in `design/fischer.ts` now cites the NYT article and C.N. 5830.)* `q-squirm` (1958) and `q-all-i-want` were checked
  against the cited Rolling Stone article (1972): both present, the 1958 dating is the article's.
- **Regression:** `npx vitest run` 375 pass + the 4 round-5 bug tests failing; `npx tsc --noEmit` clean; all e2e
  suites pass (game-end-history, hint-count, play-flows, races, review-train, round2-ui, storage-denied, tester-r2-*,
  visual, p2p-online, relay-online, tester-r3-p2p, tester-r3-web, electron-smoke and tester-r3-electron under
  `xvfb-run`, fischer-ui). tester-r3-p2p g6 failed once while vitest ran in parallel and passed on a re-run (load).

## Round 7 — launch animation, friends, invitations, notifications (chess-tester)

Build under test: `987e0d8` (v1.4.0). `npm run build` → `dist/` (artifact), `npm run build:e2e` → `dist-web-relay/`
(local aedes brokers 9883/9884), desktop app from `desktop/` (Electron, `xvfb-run -a`, 1920×1080, no window manager)
and `desktop/out/Khod-1.4.0-linux-x86_64.AppImage`; Chromium 1243 at 1400×900 and 390×844, light/dark, reduced
motion. Core over `MockMqttNet` (vitest). Real X11 pointer input through XTest (`tests/e2e/xclick.py`, ctypes only).
Screenshots: `/mnt/project-files/chess/screenshots/tester-round7/`.

Summary round 7: **1 critical, 3 major, 7 minor, 2 trivial** (BUG-048…BUG-060, 13 bugs). **All 13 fixed** in desktop 1.4.1 (chess-programmer); the tester's tests are unchanged and pass.

### How to run (round 7)

```
npx vitest run tests/friends-tester.test.ts                       # 16 tests, 8 are bug tests (fail until fixed)
npm run build && npm run build:e2e
node tests/e2e/tester-r7-friends.mjs                              # web; ONLY=r1,…,r9
xvfb-run -a -s "-screen 0 1920x1080x24" node tests/e2e/tester-r7-electron.mjs
```

### BUG-060 · critical · Linux: the toast window cannot be clicked with a real mouse
- **Steps:** desktop app on Linux (X11), window closed to the tray (or simply not focused); a friend invites →
  the toast window appears bottom-right; move the mouse onto «Принять» / «Позже» and click.
- **Expected:** the button reacts (DESIGN: «Принять → окно приложения разворачивается и входит в игру»).
- **Actual:** nothing happens — the click goes through the toast to whatever is below it. The toast page receives
  0 clicks and 0 mousemoves. Control in the same run: the same screen point with click-through switched off hits
  «Позже»; a real click on the main window reaches its page. Playwright clicks (used by `friends-electron.mjs`) are
  synthetic inside the renderer and do not see this.
- **Cause:** `toastWin.setIgnoreMouseEvents(true, { forward: true })` — the `forward` option (mousemove forwarding)
  is macOS/Windows only. On Linux the page never gets the `mousemove` that would call `khodToast.hover(true)` →
  the window stays click-through for ever.
- **Suggested fix:** on Linux do not use click-through: size the window exactly to the cards
  (`toast-height` already reports the height) and keep `setIgnoreMouseEvents(false)`; or poll
  `screen.getCursorScreenPoint()` in main (e.g. every 100 ms while the toast is visible) and toggle
  `setIgnoreMouseEvents` from main when the cursor is over a card rectangle reported by the page.
- **Test:** `tests/e2e/tester-r7-electron.mjs` «BUG-060» (screenshots `e-toast-window-two*.png`)
- **Status: Fixed** — `desktop/main.cjs`: click-through (`setIgnoreMouseEvents(true, { forward: true })`) only on macOS / Windows (`CLICK_THROUGH`); on Linux the toast window always takes the mouse and is sized exactly to the cards: `toast-window.ts` reports the stack height (+ body padding; `body.scrollHeight` never shrank below the window) on every change (ResizeObserver), main no longer floors it at one card and pre-grows only when a card is added. Bottom-anchored, so after «Позже» the next card sits where the old one was.

### BUG-049 · major · Friend request: the ECDH key is not signed — anyone who knows the code can swap it
- **Steps:** Аня sends a request to Борис (Борис offline). Mallory knows Борис's code (it is in every shared link).
  She reads the retained request in Борис's code inbox (key = PBKDF2(code)), replaces `d` (Аня's ECDH key) with her
  own, re-encrypts with the same code key and re-publishes it retained on the same topic. Борис comes online and
  accepts «Аня» (correct name, correct «Ромб» avatar, valid signature).
- **Expected:** a request whose keys do not belong to the signer is rejected.
- **Actual:** Борис stores Аня with Mallory's ECDH key. Everything Борис sends to «Аня» from now on — the `acc`
  (his name and keys), presence pings, invitations with room codes — is sealed for Mallory and readable by her on
  Аня's mailbox topic; Аня herself cannot open the `acc`, so the friendship never completes for her and her re-sent
  request is answered again to Mallory. `openRequest()` returns `{ fp: Аня, dh: Mallory }`.
- **Cause:** `inner()` signs `khod-friends/1|<topic>|<b>` — `s` is bound through the fingerprint, but `d` sits outside
  the signature. In the mailbox the inner part is encrypted for the recipient, but the code inbox key is public to
  anyone with the code.
- **Suggested fix:** sign `d` too (e.g. `khod-friends/1|<topic>|<d>|<b>`, or put `dh` inside `b`) and reject a
  mismatch; keep accepting `d` only from a verified message.
- **Test:** `tests/friends-tester.test.ts` «BUG-049»
- **Status: Fixed** — the signed data is now `khod-friends/2|<topic>|<ECDH key>|<body>` (`friend-crypto.ts` `sigData`): `d` is covered by the ECDSA signature, a re-wrapped request fails verification (`openRequest` → null). Protocol tag bumped to `/2` (1.4.0 clients cannot talk to 1.4.1 — the feature shipped in 1.4.0 only).

### BUG-057 · major · A second invitation silently destroys the room of the first one
- **Steps:** Аня has two friends online. «Пригласить» Борис (Партия) → while «Ждём ответа» she invites Вера
  (the button stays enabled). Борис presses «Принять».
- **Expected:** Борис and Аня are in the same game (or the second invitation is refused while one waits).
- **Actual:** Борис lands on «Партия с таким кодом не найдена…»; Аня's strip for Борис still says «Ждём ответа».
  The same happens with «Против Фишера» (`createCoop()` → `cancelCoop()`), and when Аня had created a room by hand
  in «Игра по сети» and then invites a friend.
- **Cause:** one `OnlineView` owns one room: `hostForInvite('game')` → `create()` → `this.g?.leave()`
  (`hostForInvite('fischer')` → `setLobbyMode` / `createCoop` → `cancelCoop()`).
- **Suggested fix:** allow one waiting invitation at a time app-wide (disable «Пригласить» on the other rows with a
  title «Сначала дождитесь ответа …») — simplest; or send the *same* room to the next friend; or let `inviteRooms`
  host several rooms. Also cancel the outgoing invitation (`inv-x`) whenever its room is dropped.
- **Test:** `tests/e2e/tester-r7-friends.mjs` r4 «BUG-057» (screenshots `r4-*.png`)
- **Status: Fixed** — one waiting room at a time, shared: a second invitation with the same settings goes into the same room (`social.ts` `hosted`); whoever accepts first plays, the other waiting invitations into that room get `inv-x` at once; the room is dropped only when no invitation into it can still be answered and none was accepted. Different settings while one waits → «Сначала дождитесь ответа от … или отмените то приглашение». A room created by hand in «Игра по сети» is never thrown away: `hostForInvite` refuses with «У вас уже создана партия с кодом …». Leaving / replacing a room by any path (`OnlineView.leaveRoom`, `cancelCoop` → `inviteRooms.onGone`) cancels the invitations into it.

### BUG-058 · major · «Принять» during a live online game silently abandons that game
- **Steps:** Борис plays Дина online (1. e4 e5). Аня invites Борис (her row shows him «в партии · 1-й ход», the
  button is enabled by design). Борис presses «Принять» on the toast (or Enter after F6).
- **Expected:** the running game is not thrown away by one click on a toast — either a confirmation («Выйти из партии
  с Диной?») or a refusal like the sender's «Сначала закончите текущую партию по сети».
- **Actual:** Борис is moved into Аня's game at once; Дина's screen shows «Борис · не в сети», her game is left
  hanging. Nothing warned him.
- **Cause:** `acceptInvite()` → `go('online', { online: { join } })` → `OnlineView.join()` → `this.g?.leave()`;
  only the sender checks `inviteRooms.busy()`.
- **Suggested fix:** in `acceptInvite` check `inviteRooms.busy()`; show the card state «Сначала закончите партию» or a
  two-step «Принять» («Выйти из текущей партии?») like «Сдаться».
- **Test:** `tests/e2e/tester-r7-friends.mjs` r5 «BUG-058» (screenshots `r5-*.png`)
- **Status: Fixed** — while my own online game is live (`inviteRooms.busy()`) an invitation card is in the «busy» state: «Вы сейчас в партии по сети — принять можно после неё», main button «Я в партии» (+ «Позже»); pressing it (or «Принять» on the friends strip / the system notification) answers a decline with `why: 'busy'` — the game is never left; the sender's strip says «Борис сейчас в партии — пригласите после неё». Cards switch back to «Принять» within 0.5 s after the game ends. In the Electron toast window a «busy» press does not raise the main window.

### BUG-050 · minor · Strangers' requests grow the stored friends state without limit
- **Steps:** with Борис's code, publish requests from many throw-away keys into his inbox (each key: one signature).
- **Expected:** bounded storage (≤ 20 pending requests are kept, the rest dropped).
- **Actual:** `lastN` (replay counters) gets an entry for **every** sender — 70 senders → 70 entries, although only
  20 requests are kept; never pruned. Within the 100 msg/s budget the record grows by ~4 KB/s; when localStorage is
  full every `store.set` of the app fails silently (friends, history, trainer).
- **Cause:** `onRequest()` calls `fresh(fp, n)` (which writes `lastN[fp]`) before the cap / declined checks;
  `save()` prunes `seen` and `declined` but not `lastN`.
- **Suggested fix:** check the cap first; keep `lastN` only for friends, pending requests and declined keys (prune
  in `save()`), or cap it (LRU 300).
- **Test:** `tests/friends-tester.test.ts` «BUG-050»
- **Status: Fixed** — `onRequest` drops a stranger (not a friend, no pending request, no own request to that code) before `fresh()` when it is not a `req` or the 20 slots are full; `onState` counts only friends / `acc` for an own request; `save()` keeps `lastN` only for friends, pending requests, declined / blocked keys and codes we asked.

### BUG-051 · minor · Junk on the public code inbox starves friends' invitations
- **Steps:** Аня and Борис are friends. Someone with Борис's code publishes 150 junk messages on
  `<inbox>/r/<anything>`; Аня invites Борис within the same second.
- **Expected:** the invitation arrives (junk on the inbox should not cost the mailbox).
- **Actual:** the invitation (and presence pings) are dropped; Аня waits 2 min for nothing. 50 junk messages → fine,
  150 → lost. A sustained flood of 100 msg/s silences the mailbox entirely.
- **Cause:** one global budget (`takeBudget`, 100/s) is taken before the topic is even looked at.
- **Suggested fix:** separate budgets for the code inbox and the mailbox (the mailbox topic is not public), and drop
  inbox payloads with a sender tag that does not match before spending budget on decryption.
- **Test:** `tests/friends-tester.test.ts` «BUG-051»
- **Status: Fixed** — separate per-second budgets for the code inbox and the mailbox; inbox payloads with a malformed sender tag or not `r1.` (mailbox: not `e1.`) are dropped before spending budget.

### BUG-052 · minor · The inviter leaves — the friend's invitation stays open for 2 minutes
- **Steps:** Аня invites Борис; Аня closes the tab / quits the app (the «offline» goodbye ping goes out, Борис sees
  her «не в сети»).
- **Expected:** Борис's toast closes («Приглашение отменено» / expired): the room is gone with Аня.
- **Actual:** the toast keeps counting down; «Принять» → «Партия с таким кодом не найдена».
- **Suggested fix:** on `goodbye()` also send pre-sealed `inv-x` for a waiting invitation, and/or on the receiver mark
  invitations from a friend who went `offline` as cancelled.
- **Test:** `tests/friends-tester.test.ts` «BUG-052»
- **Status: Fixed** — pings and invitations carry a per-instance tab id; an «offline» goodbye from the tab that sent an invitation (or the last live tab of that friend) cancels the invitation on the receiver (toast / notification close).

### BUG-053 · minor · «Принять» in the last second is lost on the inviter's side
- **Steps:** 150 ms network each way. The friend presses «Принять» when the ring shows 0:01.
- **Expected:** both sides agree: accepted (the friend is already on the way to the room).
- **Actual:** the friend goes to the room («accepting»), the inviter's invitation has expired 100 ms earlier →
  `answered()` ignores the answer, the strip shows «Нет ответа — приглашение истекло» and the room is dropped → the
  friend gets «Партия не найдена».
- **Cause:** the receiver's 2 minutes start at arrival, the sender's at sending; the sender accepts no late answers.
- **Suggested fix:** a grace period on the sender (accept answers up to ~10 s after expiry, drop the room only then),
  or give the receiver `ttl − 5 s`.
- **Test:** `tests/friends-tester.test.ts` «BUG-053»
- **Status: Fixed** — `InviteBook.answered()` accepts an «accept» up to `LATE_ANSWER_MS` (10 s) after the sender's expiry (expired → accepted); `social.ts` drops an expired room only after that grace period.

### BUG-055 · minor · A malformed `#friend=` link leaves the app empty
- **Steps:** open `…/#friend=KHOD-7F3K-Q9Z%` (a link cut or mangled by a messenger).
- **Expected:** the app opens (menu or «Друзья» with «Такого кода не бывает»).
- **Actual:** after the splash the page is empty (no screen); console: `URIError: URI malformed`. A reload works (the
  hash was already cleared).
- **Cause:** `friendFromHash()` in `main.ts` calls `decodeURIComponent()` at module top level → the exception stops
  `main.ts` before `show('menu')` / `splashReady()`. (`parseFriendCode` has the same call — BUG-048.)
- **Suggested fix:** `try { decodeURIComponent(…) } catch { raw }`; never throw at the top level of `main.ts`.
- **Test:** `tests/e2e/tester-r7-friends.mjs` r2 «BUG-055» (screenshot `r2-malformed-link.png`)
- **Status: Fixed** — `main.ts` `friendFromHash()` uses `safeDecode()` and is wrapped in try/catch: a broken link opens «Друзья» with «Такого кода не бывает» (or the menu).

### BUG-056 · minor · «Вдвоём против Фишера» invitation shows the opposite team colour to the friend
- **Steps:** composer → «Против Фишера», «Цвет команды: Белые». Preview: «Борис увидит: вдвоём против Фишера · за
  белых». Send.
- **Expected:** Борис's toast (and live text, system notification, row strip) says «за белых».
- **Actual:** «вдвоём против Фишера · за чёрных» — both players are one team, but the receiver's colour is flipped as
  for an ordinary game.
- **Cause:** `social.sendInvite()` computes `theirs = opposite(o.color)` for both kinds.
- **Suggested fix:** `color: o.kind === 'fischer' ? o.color : theirs`.
- **Test:** `tests/e2e/tester-r7-friends.mjs` r3 «BUG-056» (screenshot `r3-fischer-toast.png`)
- **Status: Fixed** — `sendInvite`: «Вдвоём против Фишера» sends the team colour as is (`o.kind === 'fischer' ? o.color : opposite`).

### BUG-059 · minor · Without storage the friend code changes on every load, with no warning
- **Steps:** localStorage unavailable (privacy mode, blocked site data). Open «Друзья», note the code, reload.
- **Expected:** a note on «Друзья» that the code and the friends will not be kept (the app already says «Прогресс
  не сохранится» elsewhere when `store.persistent === false`).
- **Actual:** a new identity per load (KHOD-6DEF-DTDY → KHOD-APGB-84G8); a link shared before the reload is dead, the
  friend list is gone — silently.
- **Suggested fix:** when `!store.persistent`, show a line in «Мой код»: «Браузер не даёт сохранять данные — код и
  друзья пропадут после перезагрузки» (and maybe disable «Скопировать ссылку»).
- **Test:** `tests/e2e/tester-r7-friends.mjs` r8 «BUG-059» (screenshot `r8-storage-denied-friends.png`)
- **Status: Fixed** — when `store.persistent` is false, «Ваш код друга» shows «Браузер не сохраняет данные этого сайта — после перезагрузки у вас будет новый код, а список друзей пропадёт…» instead of the hint.

### BUG-048 · trivial · A «%» in the friend code field throws instead of showing the error
- **Steps:** «Добавить друга» → type `KHOD-7F3K-Q9Z%` → «Отправить».
- **Expected:** «Такого кода не бывает — проверьте 8 знаков после KHOD».
- **Actual:** nothing visible; uncaught `URIError: URI malformed` in the console.
- **Cause:** `parseFriendCode()` (design/social.ts) calls `decodeURIComponent()` on any input.
- **Suggested fix:** decode only the `#friend=` part and inside try/catch.
- **Test:** `tests/friends-tester.test.ts` «BUG-048», `tests/e2e/tester-r7-friends.mjs` r2
- **Status: Fixed** — `design/social.ts`: `safeDecode()` (decodeURIComponent that returns the raw text on URIError) in `parseFriendCode`.

### BUG-054 · trivial · Two tabs of one profile: closing one shows the player offline to friends
- **Steps:** Аня has «Ход» open in two tabs; she closes one.
- **Expected:** friends keep seeing her «в сети» (the other tab is connected).
- **Actual:** the closing tab's pre-sealed «offline» ping marks her offline at once, until the other tab's next
  ping (≤ 30 s). Also both tabs ping every friend.
- **Suggested fix:** coordinate tabs through the existing `BroadcastChannel('khod-friends')` (send the goodbye only
  when no other tab answers a «who is alive» message), or include a per-tab id in pings and let the receiver count
  live tabs.
- **Test:** `tests/friends-tester.test.ts` «BUG-054»
- **Status: Fixed** — receiver keeps presence per tab id (`fp → tab → {st, mv, at}`); an «offline» ping removes only that tab, the friend is offline when no tab is alive (≤ 8 tabs per friend kept).
