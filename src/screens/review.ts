/** «Разбор» — import PGN/FEN, full-game analysis, eval graph, explanations, puzzles. */
import type { Move } from 'chess.js';
import { engine, engineState, go, history, onEngineState, trainer, type NavParams, type ReviewRequest, type Screen } from '../app.ts';
import { kingSquare, type Arrow } from '../board.ts';
import { isCancelled, type AnalysisResult } from '../core/engine.ts';
import { detectImport } from '../core/game.ts';
import { pvToSan } from '../core/notation.ts';
import { analyseGame, CLASS_LABELS, formatScore, loadGameInput, type GameReview, type MoveClass } from '../core/review.ts';
import { EvalGraph } from '../graph.ts';
import { boardColumn, segmented } from '../ui/boardview.ts';
import { badge, CLASS_ORDER, clear, colorName, copyButton, fmtAcc, h, sanRu } from '../ui/dom.ts';
import { MoveList } from '../ui/movelist.ts';

interface Loaded {
  pgn: string;
  startFen: string;
  moves: Move[];
  headers: Record<string, string>;
  gameId?: string;
  playerColor?: 'w' | 'b';
  /** single position (FEN import) */
  fenOnly: boolean;
}

const BAD: MoveClass[] = ['inaccuracy', 'mistake', 'blunder'];
const reviewCache = new Map<string, GameReview>();

export function createReviewScreen(): Screen {
  const col = boardColumn({ movesFrom: () => [] });
  const { board, evalBar } = col;
  const graph = new EvalGraph();
  const moveList = new MoveList('Загрузите партию, чтобы увидеть ходы.');

  let loaded: Loaded | null = null;
  let review: GameReview | null = null;
  let cur = 0;
  let abort: AbortController | null = null;
  let progress: { done: number; total: number } | null = null;
  let status = '';
  let importOpen = true;
  let fenResult: AnalysisResult | null = null;
  let puzzleNote = '';
  /** Russian note about what the import corrected (castling rights, several games…) */
  let importNote = '';
  let puzzleSide: 'w' | 'b' = 'w';

  // ---- DOM
  const textarea = h('textarea', { placeholder: 'Вставьте PGN или FEN', 'aria-label': 'PGN или FEN', rows: 4, spellcheck: 'false' });
  const importErr = h('div.error', { role: 'alert' });
  const lastGameBtn = h('button', { type: 'button', text: 'Последняя партия' });
  const importPanel = h(
    'div.panel.import',
    null,
    h('h3', { text: 'Загрузить партию' }),
    textarea,
    importErr,
    h('div.row', null, h('button.btn-primary', { type: 'button', text: 'Загрузить', onclick: () => doImport() }), lastGameBtn),
  );
  const headPanel = h('div.panel.rv-head');
  const accPanel = h('div.panel.rv-acc');
  const graphPanel = h('div.panel.rv-moves', null, graph.el, h('hr.divider'), moveList.el);
  const explainPanel = h('div.panel.rv-explain');
  const navRow = h(
    'div.row.nav',
    null,
    h('button.btn-icon', { type: 'button', title: 'К началу (Home)', 'aria-label': 'К началу', text: '⏮', onclick: () => select(0) }),
    h('button.btn-icon', { type: 'button', title: 'Назад (←)', 'aria-label': 'Ход назад', text: '←', onclick: () => select(cur - 1) }),
    h('button.btn-icon', { type: 'button', title: 'Вперёд (→)', 'aria-label': 'Ход вперёд', text: '→', onclick: () => select(cur + 1) }),
    h('button.btn-icon', { type: 'button', title: 'В конец (End)', 'aria-label': 'В конец', text: '⏭', onclick: () => select(maxPly()) }),
    h('button.btn-icon', { type: 'button', title: 'Перевернуть доску (F)', 'aria-label': 'Перевернуть доску', text: '⇅', onclick: () => flip() }),
  );
  const toolsPanel = h('div.panel.rv-tools');
  const side = h('aside.side', null, importPanel, headPanel, accPanel, graphPanel, explainPanel, navRow, toolsPanel);
  const el = h('main.app.screen-review', null, col.el, side);

  graph.onSelect = (i) => select(i);
  moveList.onSelect = (p) => select(p);
  lastGameBtn.addEventListener('click', () => {
    const g = history.list()[0];
    if (g) load({ pgn: g.pgn, gameId: g.id, playerColor: g.playerColor, analyse: true });
  });
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) doImport();
  });

  // ---- loading
  function doImport() {
    const text = textarea.value.trim();
    const r = detectImport(text);
    if (!r.ok) {
      importErr.textContent = r.error;
      return;
    }
    importErr.textContent = '';
    if (r.value.kind === 'fen') load({ fen: r.value.fen, analyse: true });
    else load({ pgn: r.value.pgn, analyse: true });
    // corrections (castling rights, en passant, several games) — shown after load() reset the head
    if (r.notes?.length && loaded && !importErr.textContent) {
      importNote = r.notes.join('. ');
      renderHead();
    }
  }

  function load(req: ReviewRequest) {
    let next: Loaded;
    try {
      if (req.fen) {
        next = { pgn: '', startFen: req.fen, moves: [], headers: {}, fenOnly: true };
      } else if (req.pgn) {
        const g = loadGameInput(req.pgn);
        next = { pgn: req.pgn, startFen: g.startFen, moves: g.moves, headers: g.headers, gameId: req.gameId, playerColor: req.playerColor, fenOnly: false };
      } else return;
    } catch (e) {
      importErr.textContent = e instanceof Error ? e.message : String(e);
      importOpen = true;
      renderImport();
      renderHead();
      return;
    }
    cancel();
    loaded = next;
    review = null;
    fenResult = null;
    puzzleNote = '';
    importNote = '';
    status = '';
    importErr.textContent = '';
    importOpen = false;
    puzzleSide = loaded.playerColor ?? guessPlayer(loaded.headers) ?? 'w';
    const orient = loaded.fenOnly ? (loaded.startFen.split(' ')[1] as 'w' | 'b') : (loaded.playerColor ?? guessPlayer(loaded.headers) ?? 'w');
    board.setOrientation(orient);
    evalBar.setOrientation(orient);
    cur = loaded.fenOnly ? 0 : loaded.moves.length;
    const cached = loaded.gameId ? reviewCache.get(loaded.gameId) : undefined;
    if (cached) review = cached;
    else if (req.analyse && engineState !== 'failed') void analyse();
    render(false);
  }

  function guessPlayer(headers: Record<string, string>): 'w' | 'b' | undefined {
    if (headers.White === 'Игрок') return 'w';
    if (headers.Black === 'Игрок') return 'b';
    return undefined;
  }

  async function analyse() {
    if (!loaded) return;
    const ctrl = new AbortController();
    abort = ctrl;
    const target = loaded;
    try {
      if (target.fenOnly) {
        progress = { done: 0, total: 1 };
        render();
        fenResult = await engine.analyse(target.startFen, { depth: 18, movetime: 3000, multipv: 3, key: 'analysis', signal: ctrl.signal });
      } else {
        progress = { done: 0, total: target.moves.length + 1 };
        render();
        const r = await analyseGame(
          target.pgn,
          engine,
          (done, total) => {
            if (abort !== ctrl) return;
            progress = { done, total };
            renderHead();
          },
          { signal: ctrl.signal },
        );
        if (loaded !== target) return;
        review = r;
        if (target.gameId) reviewCache.set(target.gameId, r);
        afterReview(r, target);
      }
      status = '';
    } catch (e) {
      if (loaded !== target) return;
      status = isCancelled(e) ? 'Анализ отменён.' : `Анализ не удался: ${e instanceof Error ? e.message : e}`;
    } finally {
      if (abort === ctrl) {
        abort = null;
        progress = null;
      }
      if (loaded === target) render(false);
    }
  }

  function afterReview(r: GameReview, target: Loaded) {
    if (!target.gameId || !target.playerColor) return;
    const rec = history.get(target.gameId);
    if (!rec) return;
    const sideSum = target.playerColor === 'w' ? r.white : r.black;
    const firstReview = rec.accuracy === undefined;
    history.update(target.gameId, {
      accuracy: sideSum.accuracy ?? undefined,
      blunders: sideSum.counts.blunder,
      mistakes: sideSum.counts.mistake,
    });
    // games played in the app: the player's mistakes go to training automatically (once)
    if (firstReview && rec.level !== undefined) {
      const n = trainer.addFromReview(r, target.playerColor, { gameId: target.gameId });
      const total = sideSum.counts.mistake + sideSum.counts.blunder;
      puzzleNote = total ? `Ошибки добавлены в тренировку: новых задач ${n}.` : 'Ошибок и зевков нет — в тренировку добавлять нечего.';
    }
  }

  function cancel() {
    abort?.abort();
    abort = null;
    progress = null;
  }

  // ---- navigation
  function maxPly() {
    return loaded?.moves.length ?? 0;
  }
  function select(p: number) {
    if (!loaded) return;
    const n = Math.max(0, Math.min(maxPly(), p));
    const step = Math.abs(n - cur) === 1;
    cur = n;
    renderPosition(step);
    moveList.setCurrent(cur);
    graph.setCurrent(cur);
    renderExplain();
  }
  function flip() {
    board.flip();
    evalBar.setOrientation(board.getOrientation());
  }

  // ---- rendering
  function fenAt(p: number): string {
    if (!loaded) return 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    return p === 0 ? loaded.startFen : loaded.moves[p - 1].after;
  }

  function renderPosition(animate = true) {
    const fen = fenAt(cur);
    const mv = cur > 0 ? loaded?.moves[cur - 1] : undefined;
    const turn = fen.split(' ')[1] as 'w' | 'b';
    board.setPosition(fen, {
      lastMove: mv ? { from: mv.from, to: mv.to } : null,
      check: mv && /[+#]$/.test(mv.san) ? kingSquare(fen, turn) : null,
      animate,
    });
    const arrows: Arrow[] = [];
    const ply = review && cur > 0 ? review.plies[cur - 1] : null;
    if (ply) {
      if (BAD.includes(ply.class)) arrows.push({ from: ply.uci.slice(0, 2), to: ply.uci.slice(2, 4), kind: 'bad' });
      if (ply.best && ply.best !== ply.uci && ply.class !== 'best' && ply.class !== 'only')
        arrows.push({ from: ply.best.slice(0, 2), to: ply.best.slice(2, 4), kind: 'best' });
      board.setBadge({ square: ply.uci.slice(2, 4), cls: ply.class });
    } else board.setBadge(null);
    if (loaded?.fenOnly && fenResult?.bestmove) {
      const b = fenResult.bestmove;
      arrows.push({ from: b.slice(0, 2), to: b.slice(2, 4), kind: 'best' });
    }
    board.setArrows(arrows);
    if (review) evalBar.set(review.evals[cur] ?? null);
    else if (loaded?.fenOnly && fenResult?.lines[0]) evalBar.set(fenResult.lines[0]);
    else evalBar.set(null);
    evalBar.setVisible(!!review || (!!loaded?.fenOnly && !!fenResult));
  }

  function renderHead() {
    clear(headPanel);
    if (!loaded) {
      headPanel.hidden = true;
      return;
    }
    headPanel.hidden = false;
    const hd = loaded.headers;
    const name = (n: string | undefined, fallback: string) =>
      !n || n === '?' ? fallback : n.replace(/^Stockfish 18 \(уровень (\d), ~\d+\)$/, 'Stockfish · ур. $1').replace(/^Stockfish 18 \(«Бобби Фишер», полная сила\)$/, 'Фишер (Stockfish 18)');
    const title = loaded.fenOnly ? 'Позиция из FEN' : `${name(hd.White, 'Белые')} — ${name(hd.Black, 'Чёрные')}`;
    const sub = loaded.fenOnly
      ? `Ход ${colorName(loaded.startFen.split(' ')[1] as 'w' | 'b', 'gen')}`
      : [hd.Result && hd.Result !== '*' ? hd.Result.replace('1/2-1/2', '½–½').replace('-', '–') : null, hd.Termination, `${loaded.moves.length} полуходов`].filter(Boolean).join(' · ');
    headPanel.append(
      h('div.rv-title', null, h('div', null, h('b', { text: title }), h('div.muted.small', { text: sub })), h('button.btn-ghost.nowrap', { type: 'button', text: importOpen ? 'Скрыть' : 'Другая партия', onclick: () => { importOpen = !importOpen; renderImport(); renderHead(); if (importOpen) textarea.focus(); } })),
    );
    if (importNote) headPanel.append(h('div.notice.import-note', { role: 'status', text: importNote }));
    if (progress) {
      const pct = progress.total ? (progress.done / progress.total) * 100 : 0;
      const bar = h('div.progress', { role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': progress.total, 'aria-valuenow': progress.done }, h('div.progress-fill'));
      (bar.firstElementChild as HTMLElement).style.width = `${pct}%`;
      const label = engineState === 'loading' ? 'Движок загружается…' : loaded.fenOnly ? 'Анализ позиции…' : `Анализ: ${progress.done} / ${progress.total}`;
      headPanel.append(bar, h('div.rv-progress', null, h('span.muted.small', { text: label }), h('button.btn-ghost', { type: 'button', text: 'Отмена', onclick: () => cancel() })));
    } else if (!review && !(loaded.fenOnly && fenResult)) {
      if (engineState === 'failed') headPanel.append(h('div.notice.warn', { text: 'Движок недоступен — анализ невозможен. Ходы можно просматривать.' }));
      else if (loaded.fenOnly || loaded.moves.length)
        headPanel.append(h('div.row', null, h('button.btn-primary', { type: 'button', text: loaded.fenOnly ? 'Оценить позицию' : 'Анализировать партию', onclick: () => void analyse() })));
    }
    if (status) headPanel.append(h('div.muted.small', { text: status }));
  }

  function renderImport() {
    importPanel.hidden = !importOpen;
    lastGameBtn.hidden = history.list().length === 0;
  }

  function renderAcc() {
    clear(accPanel);
    accPanel.hidden = !review;
    if (!review) return;
    const row = (c: 'w' | 'b') => {
      const s = c === 'w' ? review!.white : review!.black;
      const you = loaded?.playerColor === c ? ' (вы)' : '';
      return h(
        'div.acc-side',
        null,
        h('div.muted.small', { text: colorName(c) + you }),
        h('div.big', { text: fmtAcc(s.accuracy) }),
        h('div.counts', null, CLASS_ORDER.map((k) => (s.counts[k] ? h('span.count', { title: CLASS_LABELS[k] }, badge(k), h('span', { text: String(s.counts[k]) })) : null))),
      );
    };
    accPanel.append(h('div.acc', null, row('w'), row('b')), h('div.muted.small.acc-note', { text: 'Точность, %' }));
  }

  function renderExplain() {
    clear(explainPanel);
    if (!loaded) {
      explainPanel.hidden = true;
      return;
    }
    explainPanel.hidden = false;
    if (loaded.fenOnly) {
      if (fenResult?.lines.length) {
        const fen = loaded.startFen;
        explainPanel.append(h('div.small.muted', { text: 'Лучшие продолжения' }));
        for (const l of fenResult.lines) {
          const sans = pvToSan(fen, l.pv.slice(0, 6)).map(sanRu).join(' ');
          explainPanel.append(h('div.line', null, h('span.mono.ev', { text: formatScore(l) }), h('span.mono', { text: sans })));
        }
      } else explainPanel.append(h('div.muted', { text: 'Позиция загружена.' }));
      explainPanel.append(
        h('div.row', null, h('button', { type: 'button', text: 'Играть отсюда', onclick: () => go('play', { play: { fen: loaded!.startFen, playerColor: loaded!.startFen.split(' ')[1] as 'w' | 'b' } }) })),
      );
      return;
    }
    if (cur === 0) {
      explainPanel.append(h('div.muted', { text: review ? 'Начальная позиция. Выберите ход в списке или на графике.' : 'Начальная позиция.' }));
      return;
    }
    const mv = loaded.moves[cur - 1];
    const num = `${mv.before.split(' ')[5]}${mv.color === 'w' ? '.' : '…'} ${sanRu(mv.san)}`;
    const ply = review?.plies[cur - 1];
    if (!ply) {
      explainPanel.append(h('div', null, h('b.mono', { text: num })));
      return;
    }
    const head = h('div.explain-head', null, badge(ply.class), h('b.mono', { text: num }), h('span', { text: CLASS_LABELS[ply.class] }));
    explainPanel.append(head);
    const text = h('p.explain');
    if (ply.class === 'best' || ply.class === 'only') {
      text.append(ply.class === 'only' ? 'Единственный ход, остальные заметно хуже. ' : 'Лучший ход по мнению движка. ', `Оценка ${formatScore(ply.evalAfter)}.`);
    } else if (ply.bestSan) {
      text.append(`${CLASS_LABELS[ply.class]}. Лучше было `, h('b.mono', { text: sanRu(ply.bestSan) }), `, оценка ${formatScore(ply.evalBefore)}. После хода в партии ${formatScore(ply.evalAfter)}.`);
    } else text.append(`Оценка ${formatScore(ply.evalAfter)}.`);
    explainPanel.append(text);
    if (BAD.includes(ply.class)) {
      explainPanel.append(
        h('div.row', null, h('button.btn-primary', {
          type: 'button',
          text: 'Попробовать снова',
          title: 'Сыграть с движком из позиции перед ошибкой',
          onclick: () => go('play', { play: { fen: ply.fenBefore, playerColor: ply.color } }),
        })),
      );
    }
  }

  function renderTools() {
    clear(toolsPanel);
    toolsPanel.hidden = !loaded;
    if (!loaded) return;
    const row = h('div.row');
    if (!loaded.fenOnly) row.append(copyButton('Копировать PGN', () => loaded!.pgn));
    row.append(copyButton('Копировать FEN', () => fenAt(cur)));
    if (review && !loaded.fenOnly) {
      const mine = (puzzleSide === 'w' ? review.white : review.black).counts;
      const n = mine.mistake + mine.blunder;
      const addBtn = h('button', {
        type: 'button',
        text: 'Добавить ошибки в тренировку',
        onclick: () => {
          const added = trainer.addFromReview(review!, puzzleSide, { gameId: loaded!.gameId });
          puzzleNote = n ? `Новых задач: ${added}${added < n ? ' (остальные уже были в колоде)' : ''}.` : `У ${colorName(puzzleSide, 'gen')} нет ошибок и зевков.`;
          renderTools();
        },
      });
      const block = h('div.puzzle-add');
      if (!loaded.playerColor) {
        const seg = segmented('Чьи ошибки', [{ value: 'w', label: 'Белые' }, { value: 'b', label: 'Чёрные' }], puzzleSide, (v) => {
          puzzleSide = v as 'w' | 'b';
          puzzleNote = '';
          renderTools();
        });
        block.append(h('div.flabel', { text: 'Чьи ошибки добавить' }), seg.el);
      }
      block.append(addBtn);
      if (puzzleNote) block.append(h('div.muted.small', { role: 'status', text: puzzleNote }));
      toolsPanel.append(block, h('hr.divider'));
    }
    toolsPanel.append(row);
  }

  function render(animate = false) {
    renderImport();
    renderHead();
    renderAcc();
    const has = !!loaded && !loaded.fenOnly;
    graphPanel.hidden = !has;
    navRow.hidden = !has;
    if (loaded && !loaded.fenOnly) {
      const plies = review?.plies;
      moveList.set(
        loaded.moves.map((m, i) => ({ san: m.san, color: m.color as 'w' | 'b', moveNumber: Number(m.before.split(' ')[5]), cls: plies?.[i]?.class })),
        cur,
      );
      graph.el.hidden = !review;
      if (review) {
        graph.setData({
          wins: review.whiteWins,
          classes: [null, ...review.plies.map((p) => p.class)],
          labels: ['Начало', ...review.plies.map((p) => `${p.moveNumber}${p.color === 'w' ? '.' : '…'} ${sanRu(p.san)} · ${formatScore(p.evalAfter)}`)],
        });
        graph.setCurrent(cur);
      }
    }
    renderPosition(animate);
    renderExplain();
    renderTools();
  }

  onEngineState(() => render(false));
  render();

  return {
    el,
    show(params?: NavParams) {
      if (params?.review) load(params.review);
      else render(false);
    },
    onKey(e) {
      if (!loaded) return false;
      if (e.key === 'ArrowLeft') select(cur - 1);
      else if (e.key === 'ArrowRight') select(cur + 1);
      else if (e.key === 'Home') select(0);
      else if (e.key === 'End') select(maxPly());
      else if (e.key === 'f' || e.key === 'F' || e.key === 'а' || e.key === 'А') flip();
      else return false;
      return true;
    },
  };
}

