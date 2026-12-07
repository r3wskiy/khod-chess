/** «Прогресс» — summary, accuracy trend, results by level, recent games. */
import { go, history, store, type Screen } from '../app.ts';
import { LEVELS } from '../core/game.ts';
import { outcomeFor, type SavedGame } from '../core/history.ts';
import { clear, fmtAcc, fmtDate, h, observeWidth, plural, resultText } from '../ui/dom.ts';

const NS = 'http://www.w3.org/2000/svg';

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

export function createProgressScreen(): Screen {
  const tiles = h('div.tiles');
  const chartWrap = h('div.trend');
  const chartPanel = h('div.panel', null, h('div.panel-head', null, h('h3', { text: 'Точность по партиям' }), h('span.muted.small.trend-note')), chartWrap);
  const levelsPanel = h('div.panel.levels');
  const gamesPanel = h('div.panel.games');
  const note = h('div.notice', { hidden: store.persistent });
  note.textContent = 'Хранилище браузера недоступно: прогресс не сохранится после перезагрузки.';
  const el = h('main.progress-page', null, h('h1', { text: 'Прогресс' }), note, tiles, chartPanel, h('div.two', null, levelsPanel, gamesPanel));

  let trend: { date: string; accuracy: number }[] = [];
  observeWidth(chartWrap, (w) => drawChart(w));

  function drawChart(w = Math.round(chartWrap.getBoundingClientRect().width)) {
    chartWrap.replaceChildren();
    if (trend.length < 2) {
      chartWrap.append(h('div.empty.muted', { text: trend.length ? 'Нужно минимум две разобранные партии для графика.' : 'Разберите партию — здесь появится тренд точности.' }));
      return;
    }
    if (!w) return;
    const hgt = 180;
    const padL = 32, padR = 8, padT = 10, padB = 22;
    const s = svg('svg', { width: w, height: hgt, viewBox: `0 0 ${w} ${hgt}`, role: 'img', 'aria-label': 'График точности по партиям' });
    const lo = Math.max(0, Math.floor(Math.min(...trend.map((t) => t.accuracy)) / 10) * 10 - 10);
    const hi = 100;
    const x = (i: number) => padL + (i / (trend.length - 1)) * (w - padL - padR);
    const y = (v: number) => padT + (1 - (v - lo) / (hi - lo)) * (hgt - padT - padB);
    for (let v = lo; v <= hi; v += lo >= 60 ? 10 : 20) {
      s.append(svg('line', { x1: padL, x2: w - padR, y1: y(v), y2: y(v), stroke: 'var(--line)', 'stroke-width': 1 }));
      const t = svg('text', { x: padL - 6, y: y(v) + 4, 'text-anchor': 'end', class: 'axis' });
      t.textContent = String(v);
      s.append(t);
    }
    const pts = trend.map((t, i) => `${x(i).toFixed(1)},${y(t.accuracy).toFixed(1)}`);
    s.append(svg('path', { d: 'M' + pts.join(' L'), fill: 'none', stroke: 'var(--accent)', 'stroke-width': 2, 'stroke-linejoin': 'round' }));
    trend.forEach((t, i) => {
      const c = svg('circle', { cx: x(i), cy: y(t.accuracy), r: 3, fill: 'var(--accent)' });
      const title = svg('title', {});
      title.textContent = `${fmtDate(t.date)}: ${t.accuracy.toFixed(1)}%`;
      c.append(title);
      s.append(c);
    });
    const first = svg('text', { x: padL, y: hgt - 6, class: 'axis' });
    first.textContent = new Date(trend[0].date).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
    const last = svg('text', { x: w - padR, y: hgt - 6, 'text-anchor': 'end', class: 'axis' });
    last.textContent = new Date(trend[trend.length - 1].date).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
    s.append(first, last);
    chartWrap.append(s);
  }

  function tile(value: string, label: string, sub?: string) {
    return h('div.panel.tile', null, h('div.big', { text: value }), h('div.muted', { text: label }), sub ? h('div.small.muted.sub', { text: sub }) : null);
  }

  function delta(recent: number | null, prev: number | null, unit: string): string | undefined {
    if (recent == null || prev == null) return undefined;
    const d = recent - prev;
    if (Math.abs(d) < 0.05) return `без изменений к прошлым 5 партиям`;
    const arrow = d > 0 ? '↑' : '↓';
    return `${arrow} ${Math.abs(d).toFixed(1)}${unit} к прошлым 5 партиям`;
  }

  function render() {
    const st = history.stats();
    const list = history.list();
    trend = st.accuracyTrend;
    const reviewed = list.filter((g) => typeof g.blunders === 'number'); // newest first
    const recentBl = mean(reviewed.slice(0, 5).map((g) => g.blunders!));
    const prevBl = mean(reviewed.slice(5, 10).map((g) => g.blunders!));
    clear(
      tiles,
      tile(
        String(st.games),
        plural(st.games, 'партия', 'партии', 'партий'),
        st.games
          ? `${st.wins} ${plural(st.wins, 'победа', 'победы', 'побед')} · ${st.draws} ${plural(st.draws, 'ничья', 'ничьи', 'ничьих')} · ${st.losses} ${plural(st.losses, 'поражение', 'поражения', 'поражений')}`
          : 'Сыграйте первую партию',
      ),
      tile(st.avgAccuracy == null ? '—' : fmtAcc(st.avgAccuracy), 'средняя точность', delta(st.recentAccuracy, st.previousAccuracy, '') ?? (st.avgAccuracy == null ? 'появится после разбора' : undefined)),
      tile(st.avgBlunders == null ? '—' : st.avgBlunders.toFixed(1), 'зевков на партию', recentBl != null && prevBl != null ? `последние 5: ${recentBl.toFixed(1)} · прошлые 5: ${prevBl.toFixed(1)}` : recentBl != null ? `последние партии: ${recentBl.toFixed(1)}` : undefined),
    );
    (chartPanel.querySelector('.trend-note') as HTMLElement).textContent = trend.length ? `последние ${trend.length}` : '';
    drawChart();

    // results by level
    clear(levelsPanel, h('h3', { text: 'Результаты по уровням' }));
    const lv = LEVELS.filter((l) => st.byLevel[l.level]?.games);
    if (!lv.length) levelsPanel.append(h('p.muted.small', { text: 'Пока нет сыгранных партий против движка.' }));
    else {
      const t = h('table.tbl', null, h('thead', null, h('tr', null, h('th', { text: 'Уровень' }), h('th.num', { text: 'Партий' }), h('th.num', { text: '+' }), h('th.num', { text: '=' }), h('th.num', { text: '−' }))));
      const tb = h('tbody');
      for (const l of lv) {
        const s = st.byLevel[l.level];
        tb.append(h('tr', null, h('td', null, `${l.level} `, h('span.muted.small', { text: `≈${l.elo}` })), h('td.num', { text: String(s.games) }), h('td.num', { text: String(s.wins) }), h('td.num', { text: String(s.draws) }), h('td.num', { text: String(s.losses) })));
      }
      t.append(tb);
      levelsPanel.append(t);
    }

    // recent games
    clear(gamesPanel, h('h3', { text: 'Последние партии' }));
    if (!list.length) {
      gamesPanel.append(h('p.muted.small', { text: 'Здесь появятся сыгранные партии.' }), h('button.btn-primary', { type: 'button', text: 'Сыграть партию', onclick: () => go('play') }));
      return;
    }
    const t = h('table.tbl.games-tbl', null, h('thead', null, h('tr', null, h('th', { text: 'Дата' }), h('th', { text: 'Результат' }), h('th.num', { text: 'Ур.' }), h('th.num', { text: 'Точн.' }), h('th', { 'aria-label': 'Действие' }))));
    const tb = h('tbody');
    for (const g of list.slice(0, 20)) tb.append(gameRow(g));
    t.append(tb);
    gamesPanel.append(t);
  }

  function gameRow(g: SavedGame) {
    const o = outcomeFor(g.result, g.playerColor);
    const label = o === 'win' ? 'победа' : o === 'loss' ? 'поражение' : o === 'draw' ? 'ничья' : '';
    const open = () => go('review', { review: { pgn: g.pgn, gameId: g.id, playerColor: g.playerColor, analyse: true } });
    return h(
      'tr',
      null,
      h('td', { text: fmtDate(g.date) }),
      h('td', null, h('span.mono', { text: resultText(g.result) }), ' ', h(`span.res.res-${o}`, { text: label })),
      g.mode === 'stream' || g.mode === 'stream-local'
        ? h(
            'td.num',
            { title: `${g.mode === 'stream' ? 'Вдвоём против стримера' : 'Вдвоём против стримера, одно устройство'}${/\[Phase2Ply "/.test(g.pgn) ? ' · сигнал потерян' : ''}`, 'data-hist': g.mode },
            /\[Phase2Ply "/.test(g.pgn) ? h('span.fi-hist.st-hist', { text: '▮▮ ', 'data-phase': '2' }) : h('span.fi-hist.st-hist', { text: '● LIVE ', 'data-phase': '1' }),
            h('span.fi-hist.st-hist', { text: 'Стример' }),
          )
        : g.mode
        ? h('td.num', { title: g.mode === 'coop' ? 'Вдвоём против Фишера' : 'Вдвоём против Фишера, одно устройство' }, o === 'win' ? h('span.fi-star', { text: '★ ' }) : null, h('span.fi-hist', { text: 'Фишер' }))
        : h('td.num', { text: g.level ? String(g.level) : '—' }),
      h('td.num.mono', { text: g.accuracy == null ? '—' : g.accuracy.toFixed(1) }),
      h('td.act', null, h('button.btn-ghost', { type: 'button', text: 'Разбор', onclick: open })),
    );
  }

  return {
    el,
    show() {
      render();
    },
  };
}
