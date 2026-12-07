/** «Играть с ботом» — opponent picker: 6 bot cards, colour, time control, «Начать». */
import { BOTS } from '../../design/bots.ts';
import { engineState, go, settings, timeSpec, updateSettings, type Screen, type TimeId } from '../app.ts';
import { toggle } from '../ui/boardview.ts';
import { clear, h } from '../ui/dom.ts';
import { botFor, botIcon, colorPicker, pageHead, timePicker } from '../ui/widgets.ts';

export function createBotsScreen(): Screen {
  let level = settings.level;
  let color = settings.color;
  let time: TimeId = settings.time;

  const cards = BOTS.map((b) => {
    const card = h(
      'div.bp-bot',
      { role: 'radio', tabindex: '-1', 'data-level': b.level, 'aria-checked': 'false', 'aria-label': `${b.name}, уровень ${b.level}, около ${b.elo}` },
      botIcon(b.level),
      h('span.bp-lv', { text: `Уровень ${b.level}` }),
      h('b', { text: b.name }),
      h('span.bp-elo', { text: `≈ ${b.elo}` }),
      h('p', { text: b.tagline }),
    );
    card.style.setProperty('--tint', b.tint);
    card.addEventListener('click', () => select(b.level, true));
    card.addEventListener('dblclick', () => start());
    return card;
  });
  const grid = h('div.bp-grid', { role: 'radiogroup', 'aria-label': 'Соперник' }, ...cards);
  grid.addEventListener('keydown', (e) => {
    const dx = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -3, ArrowDown: 3 }[e.key];
    if (dx) {
      e.preventDefault();
      select(Math.min(6, Math.max(1, level + dx)), true);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      start();
    }
  });

  const who = h('div.bp-who');
  const tagline = h('p.bp-tagline');
  const summary = h('p.bp-summary');
  const colorSeg = colorPicker(color, (v) => {
    color = v;
    renderSummary();
  });
  const timeSeg = timePicker(time, (v) => {
    time = v;
    renderSummary();
  });
  const evalTog = toggle('Шкала оценки', settings.evalBar, (on) => updateSettings({ evalBar: on }));
  const badgeTog = toggle('Оценка ходов', settings.badges, (on) => updateSettings({ badges: on }));
  const startBtn = h('button.btn-primary.btn-big', { type: 'button', text: 'Начать', onclick: () => start() });
  const engineNote = h('p.notice.warn', { hidden: true, text: 'Движок недоступен: партия будет на одной доске для двух игроков.' });
  const panel = h(
    'div.panel.bp-setup',
    null,
    who,
    tagline,
    h('div.field', null, h('div.flabel', { text: 'Цвет' }), colorSeg.el),
    h('div.field', null, h('div.flabel', { text: 'Контроль времени' }), timeSeg.el),
    evalTog,
    badgeTog,
    engineNote,
    h('div.bp-startbar', null, startBtn, summary),
  );

  const el = h(
    'main.mn-page.screen-bots',
    null,
    pageHead('Играть с ботом', () => go('menu')),
    h('div.bp-pick', null, grid, panel),
  );

  function select(l: number, focus = false) {
    level = l;
    cards.forEach((c, i) => {
      const on = BOTS[i].level === l;
      c.setAttribute('aria-checked', String(on));
      c.tabIndex = on ? 0 : -1;
      if (on && focus) c.focus();
    });
    const b = botFor(l);
    clear(who, botIcon(l), h('div', null, h('b', { text: b.name }), h('span', { text: `Уровень ${b.level} · ≈ ${b.elo}` })));
    tagline.textContent = b.tagline;
    renderSummary();
  }

  function renderSummary() {
    const b = botFor(level);
    const c = color === 'w' ? 'белыми' : color === 'b' ? 'чёрными' : 'случайный цвет';
    summary.textContent = `${b.name} · ${c} · ${timeSpec(time).long}`;
  }

  function start() {
    updateSettings({ level, color, time });
    const c = color === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : color;
    go('play', { play: { playerColor: c, level, tc: timeSpec(time).tc } });
  }

  return {
    el,
    show() {
      level = settings.level;
      color = settings.color;
      time = settings.time;
      colorSeg.set(color);
      timeSeg.set(time);
      (evalTog.querySelector('input') as HTMLInputElement).checked = settings.evalBar;
      (badgeTog.querySelector('input') as HTMLInputElement).checked = settings.badges;
      engineNote.hidden = engineState !== 'failed';
      select(level);
    },
    onKey(e) {
      if (e.key === 'Escape') {
        go('menu');
        return true;
      }
      return false;
    },
  };
}
