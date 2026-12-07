/** «Тренировка» — «Мои ошибки»: due puzzles from the Leitner trainer. */
import { Chess } from 'chess.js';
import { go, trainer, type Screen } from '../app.ts';
import { castlingRookSquare, kingSquare } from '../board.ts';
import { moveToUci } from '../core/notation.ts';
import { dayKey } from '../core/storage.ts';
import { CLASS_LABELS } from '../core/review.ts';
import { LEITNER_DAYS, type Puzzle } from '../core/trainer.ts';
import { boardColumn } from '../ui/boardview.ts';
import { sfx, wireBoardSounds } from '../sound.ts';
import { badge, clear, colorName, h, sanRu } from '../ui/dom.ts';

type Phase = 'solve' | 'right' | 'wrong' | 'shown';

export function createTrainScreen(): Screen {
  let puzzle: Puzzle | null = null;
  let chess = new Chess();
  let phase: Phase = 'solve';
  let wrongSan = '';
  let solvedToday = 0;
  let today = dayKey();

  const col = boardColumn(
    {
      movesFrom: (sq) => {
        if (!puzzle || phase !== 'solve') return [];
        return chess.moves({ square: sq as never, verbose: true }).map((m) => ({ to: m.to, capture: !!m.captured, promotion: !!m.promotion, alias: castlingRookSquare(m) }));
      },
      onMove: (from, to, promotion) => attempt(from, to, promotion),
    },
    false,
  );
  const { board } = col;
  wireBoardSounds(board);

  const panel = h('div.panel.train');
  const statsPanel = h('div.panel.train-stats');
  const side = h('aside.side', null, panel, statsPanel);
  const el = h('main.app.screen-train', null, col.el, side);

  function next() {
    today = dayKey();
    const due = trainer.due(today);
    puzzle = due[0] ?? null;
    phase = 'solve';
    wrongSan = '';
    if (puzzle) {
      chess = new Chess(puzzle.fen);
      board.setOrientation(puzzle.color);
      board.setPosition(puzzle.fen, { animate: false, check: chess.inCheck() ? kingSquare(puzzle.fen, puzzle.color) : null });
      board.setArrows([]);
      board.setBadge(null);
      board.setInteractive(true);
    } else {
      chess = new Chess();
      board.setOrientation('w');
      board.setPosition(chess.fen(), { animate: false });
      board.setArrows([]);
      board.setBadge(null);
      board.setInteractive(false);
    }
    render();
  }

  function attempt(from: string, to: string, promotion?: string) {
    if (!puzzle || phase !== 'solve') return;
    let mv;
    try {
      mv = chess.move({ from, to, promotion });
    } catch {
      return;
    }
    const uci = moveToUci(mv);
    const ok = trainer.isSolution(puzzle, uci);
    board.setPosition(chess.fen(), {
      lastMove: { from: mv.from, to: mv.to },
      check: chess.inCheck() ? kingSquare(chess.fen(), chess.turn()) : null,
    });
    board.setInteractive(false);
    trainer.grade(puzzle.id, ok, today);
    sfx(ok ? 'correct' : 'wrong', 150);
    if (ok) {
      solvedToday++;
      phase = 'right';
      board.setBadge({ square: mv.to, cls: 'best' });
    } else {
      phase = 'wrong';
      wrongSan = mv.san;
      board.setArrows([
        { from: mv.from, to: mv.to, kind: 'bad' },
        { from: puzzle.best.slice(0, 2), to: puzzle.best.slice(2, 4), kind: 'best' },
      ]);
    }
    render();
  }

  function showAnswer() {
    if (!puzzle || phase !== 'solve') return;
    trainer.grade(puzzle.id, false, today);
    phase = 'shown';
    board.setInteractive(false);
    board.setArrows([{ from: puzzle.best.slice(0, 2), to: puzzle.best.slice(2, 4), kind: 'best' }]);
    render();
  }

  function render() {
    el.classList.toggle('no-board', !puzzle);
    const st = trainer.stats(today);
    clear(panel);
    panel.className = 'panel train';
    if (!puzzle) {
      if (st.total === 0) {
        panel.append(
          h('h2', { text: 'Мои ошибки' }),
          h('p', { text: 'Пока нет задач. Сыграйте партию и разберите её: ошибки появятся здесь.' }),
          h('p.muted.small', {
            text: 'Каждая ваша ошибка и зевок из разбора становится задачей: позиция перед ходом и лучший ответ движка. Задачи повторяются через 1, 3, 7 и 14 дней — чем увереннее решаете, тем реже.',
          }),
          h('div.row', null, h('button.btn-primary', { type: 'button', text: 'Сыграть партию', onclick: () => go('play') }), h('button', { type: 'button', text: 'Разобрать партию', onclick: () => go('review') })),
        );
      } else {
        const upcoming = trainer.all().map((p) => p.due).sort()[0];
        panel.append(
          h('h2', { text: 'На сегодня всё' }),
          h('p', { text: solvedToday ? `Решено сегодня: ${solvedToday}. ` + 'Следующие задачи появятся позже.' : 'Задач к повторению сегодня нет.' }),
          ...(upcoming ? [h('p.muted.small', { text: `Ближайшее повторение: ${new Date(upcoming + 'T12:00:00').toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}.` })] : []),
          h('div.row', null, h('button', { type: 'button', text: 'Сыграть партию', onclick: () => go('play') })),
        );
      }
    } else {
      const p = puzzle;
      if (phase === 'right') panel.classList.add('ok');
      if (phase === 'wrong' || phase === 'shown') panel.classList.add('bad');
      panel.append(
        h('h2', { text: `Найдите лучший ход за ${colorName(p.color, 'gen')}` }),
        h('div.puzzle-ctx.muted.small', null, `В партии на ${p.moveNumber}-м ходу было `, h('b.mono', { text: sanRu(p.playedSan) }), ' ', badge(p.class), ` ${CLASS_LABELS[p.class].toLowerCase()}`),
      );
      const fb = h('p.feedback', { role: 'status' });
      if (phase === 'solve') fb.textContent = 'Сделайте ход на доске.';
      else if (phase === 'right') fb.append(h('b', { text: 'Верно. ' }), p.accept.length > 1 ? `Лучший ход — ${sanRu(p.bestSan)}.` : '');
      else if (phase === 'wrong') fb.append(h('b', { text: 'Не то. ' }), `Ваш ход ${sanRu(wrongSan)}. Лучше было `, h('b.mono', { text: sanRu(p.bestSan) }), '.');
      else fb.append('Ответ: ', h('b.mono', { text: sanRu(p.bestSan) }), '. Задача вернётся завтра.');
      panel.append(fb);
      const row = h('div.row');
      if (phase === 'solve') {
        row.append(h('button', { type: 'button', text: 'Показать ответ', onclick: () => showAnswer() }));
      } else {
        row.append(h('button.btn-primary', { type: 'button', text: 'Следующая', onclick: () => next() }));
      }
      panel.append(row);
    }

    // counters + Leitner stack
    clear(
      statsPanel,
      h(
        'div.tstats',
        null,
        h('div', null, h('div.big', { text: String(st.streak) }), h('div.muted.small', { text: 'подряд' })),
        h('div', null, h('div.big', { text: String(st.due) }), h('div.muted.small', { text: 'на сегодня' })),
        h('div', null, h('div.big', { text: String(st.total) }), h('div.muted.small', { text: 'всего в колоде' })),
      ),
      h('div.muted.small', { text: solvedToday ? `Решено сегодня: ${solvedToday}` : st.bestStreak ? `Лучшая серия: ${st.bestStreak}` : ' ' }),
      h(
        'div.leitner',
        { 'aria-label': 'Стопка повторений' },
        LEITNER_DAYS.map((d, i) => h('div.lbox', { title: `Повтор через ${d} дн.` }, h('b', { text: String(st.byBox[i]) }), h('span.muted.small', { text: `${d} дн.` }))),
      ),
    );
  }

  next();

  return {
    el,
    show() {
      if (!puzzle || phase !== 'solve') next();
      else render();
    },
    onKey(e) {
      if (e.key === 'f' || e.key === 'F' || e.key === 'а' || e.key === 'А') {
        board.flip();
        return true;
      }
      if (e.key === 'Enter' && puzzle && phase !== 'solve') {
        next();
        return true;
      }
      return false;
    },
  };
}
