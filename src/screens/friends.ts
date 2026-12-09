/**
 * «Друзья» (round 7, DESIGN «Экран «Друзья»»): incoming requests, the list with presence and invitations, my code
 * and link, add by code, notifications. Desktop: two columns; phone: one. In the Claude artifact: an explanation
 * with links to the site and the desktop app (no relay brokers there).
 */
import { formatFriendCode, friendLink, inviteGameLine, mmss, presenceLine, SENT_COPY, socialIcon, type SocialIcon } from '../../design/social.ts';
import { go, settings, store, updateSettings, type NavParams, type Screen } from '../app.ts';
import { parseFriendCode } from '../core/friend-crypto.ts';
import { readJson, writeJson } from '../core/storage.ts';
import { RELEASES_URL, SITE_URL, social, inviteInfo, type Friend, type InInvite, type OutInvite } from '../social.ts';
import { STANDALONE } from '../target.ts';
import { clear, confirmButton, copyText, h, icon } from '../ui/dom.ts';
import { BUSY_NOTE, favatar } from '../ui/invite-card.ts';
import { pageHead } from '../ui/widgets.ts';

const PHONE = '(max-width: 699px)';
const sico = (n: SocialIcon) => h('span.sico', { html: socialIcon(n) }).firstElementChild as SVGElement;
const RING_C = 2 * Math.PI * 7.5;

interface ComposerPrefs {
  kind: 'game' | 'fischer';
  color: 'w' | 'b' | 'random';
  time: string;
  teamColor: 'w' | 'b' | 'random';
}
const COMPOSER_KEY = 'friends.composer.v1';
function composerPrefs(): ComposerPrefs {
  const p = readJson<Partial<ComposerPrefs>>(store, COMPOSER_KEY, {});
  const col = (x: unknown): 'w' | 'b' | 'random' => (x === 'w' || x === 'b' || x === 'random' ? x : 'random');
  return {
    kind: p.kind === 'fischer' ? 'fischer' : 'game',
    color: col(p.color ?? settings.onlineColor),
    time: ['none', '10+0', '5+3', '3+2'].includes(String(p.time)) ? String(p.time) : settings.onlineTime,
    teamColor: col(p.teamColor),
  };
}

export function createFriendsScreen(): Screen {
  const body = h('div.fr-body');
  const el = h('main.mn-page.screen-friends', null, pageHead('Друзья', () => go('menu'), 'Приглашайте друзей в партию в один клик'), body);
  let visible = false;
  let pendingAdd: string | null = null;
  let addError = '';
  let addNote = '';
  let editingName = false;
  let composerFor: string | null = null;
  let menuFor: string | null = null;
  let sendError: { fp: string; text: string } | null = null;
  const declinedShown = new Map<string, number>();
  let sig = '';
  let tickTimer = 0;

  // ------------------------------------------------------------------ artifact
  function artifactPanel() {
    return h(
      'section.panel.fr-artifact',
      null,
      h('span.fr-art-ic', { 'aria-hidden': 'true' }, sico('friends')),
      h('h2', { text: 'Друзья и приглашения работают на сайте и в приложении «Ход»' }),
      h('p', { text: 'Здесь, внутри Claude, приложение не может подключиться к серверам, через которые друзья находят друг друга. Откройте «Ход» на сайте или установите приложение — там можно добавить друзей по коду и приглашать их в партию в один клик.' }),
      h(
        'div.row',
        null,
        h('a.btn.btn-primary', { href: SITE_URL, target: '_blank', rel: 'noopener noreferrer' }, icon('open'), 'Открыть сайт'),
        h('a.btn', { href: RELEASES_URL, target: '_blank', rel: 'noopener noreferrer' }, icon('download'), 'Скачать приложение'),
      ),
    );
  }

  // ------------------------------------------------------------------ pieces
  function myCodePanel() {
    const s = social.service();
    if (!s?.me) return h('section.panel.mycode', { 'aria-label': 'Ваш код друга' }, h('p.muted', { text: 'Готовим ваш код…' }));
    const code = formatFriendCode(s.me.code);
    const nameEl = editingName
      ? (() => {
          const inp = h('input.fr-name-in', { type: 'text', maxlength: '24', value: settings.onlineName, 'aria-label': 'Ваше имя', placeholder: 'Как вас зовут' });
          const save = () => {
            updateSettings({ onlineName: inp.value.trim().slice(0, 24) });
            editingName = false;
            s.activityChanged();
            render(true);
          };
          inp.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') save();
            if (e.key === 'Escape') {
              e.stopPropagation();
              editingName = false;
              render(true);
            }
          });
          queueMicrotask(() => inp.focus());
          return h('div.fr-name-edit', null, inp, h('button.btn-primary', { type: 'button', text: 'Сохранить', onclick: save }));
        })()
      : h(
          'div',
          null,
          h('b', { text: s.myName }),
          h('span', null, 'Так вас видят друзья · ', h('button.linkish.fr-rename', { type: 'button', text: 'изменить', onclick: () => ((editingName = true), render(true)) })),
        );
    const g = code.split('-');
    const copyLink = h('button.btn-primary.fr-copylink', { type: 'button' }, sico('link'), h('span', { text: 'Скопировать ссылку' }));
    copyLink.addEventListener('click', () => void flash(copyLink, friendLink(location.href, s.me.code), 'Скопировать ссылку'));
    const copyCode = h('button.fr-copycode', { type: 'button' }, icon('copy'), h('span', { text: 'Код' }));
    copyCode.addEventListener('click', () => void flash(copyCode, code, 'Код'));
    return h(
      'section.panel.mycode',
      { 'aria-label': 'Ваш код друга' },
      h('div.who', null, favatar(s.me.fp, 56), nameEl),
      h(
        'div',
        null,
        h('div.eyebrow', { text: 'Ваш код друга', style: 'margin-bottom:8px' }),
        h('div.fcode', { 'aria-label': code, 'data-code': code }, h('span.pre', { text: g[0] }), h('span.sep', { text: '–' }), h('span.grp', { text: g[1] }), h('span.sep', { text: '–' }), h('span.grp', { text: g[2] })),
      ),
      h('div.acts', null, copyLink, copyCode),
      store.persistent
        ? h('p.hint', { text: 'Друг открывает ссылку — вам приходит запрос. Код можно продиктовать.' })
        : h('p.hint.fr-volatile', { role: 'note', text: 'Браузер не сохраняет данные этого сайта — после перезагрузки у вас будет новый код, а список друзей пропадёт. Разрешите сайту хранить данные, чтобы код не менялся.' }),
    );
  }
  async function flash(btn: HTMLButtonElement, text: string, label: string) {
    const ok = await copyText(text);
    const span = btn.querySelector('span');
    if (span) span.textContent = ok ? 'Скопировано' : 'Не удалось скопировать';
    btn.classList.toggle('copied', ok);
    setTimeout(() => {
      if (span) span.textContent = label;
      btn.classList.remove('copied');
    }, 1500);
  }

  const addInput = h('input.fr-code-in', { type: 'text', placeholder: 'KHOD-····-····', 'aria-label': 'Код друга', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'characters' });
  addInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void addFriend();
  });
  addInput.addEventListener('input', () => {
    if (addError) {
      addError = '';
      const err = el.querySelector('.fr-add-err');
      if (err) err.textContent = '';
    }
  });
  async function addFriend(input = addInput.value) {
    const s = social.service();
    if (!s) return;
    if (!parseFriendCode(input)) {
      addError = 'Такого кода не бывает — проверьте 8 знаков после KHOD';
      render(true);
      return;
    }
    const r = await s.addByCode(input);
    if (!r.ok) addError = r.error;
    else {
      addError = '';
      addInput.value = '';
      addNote = r.result === 'accepted' ? 'Вы теперь друзья' : 'Запрос отправлен — ждём, когда друг примет';
      setTimeout(() => ((addNote = ''), render(true)), 4000);
    }
    pendingAdd = null;
    render(true);
  }
  function addPanel() {
    return h(
      'section.panel.fr-set.fr-add',
      { 'aria-label': 'Добавить друга' },
      h('h3', null, sico('addFriend'), 'Добавить друга'),
      h('div.fr-addin', null, addInput, h('button.fr-send', { type: 'button', text: 'Отправить', onclick: () => void addFriend() })),
      addError ? h('p.fr-add-err', { role: 'alert', text: addError }) : addNote ? h('p.fr-add-ok', { role: 'status', text: addNote }) : null,
      h('p.fr-note', { text: 'Или откройте ссылку, которую прислал друг.' }),
    );
  }

  function notifPanel() {
    const desk = social.desktop();
    if (desk) {
      const p = social.desktopPrefs();
      const tog = (label: string, sub: string, key: 'background' | 'inviteSound', on: boolean) => {
        const input = h('input', { type: 'checkbox', role: 'switch', 'data-pref': key });
        input.checked = on;
        input.addEventListener('change', () => social.setDesktopPref(key, input.checked));
        return h('label.toggle.fr-tog', null, h('span', null, label, sub ? h('small', { text: sub }) : null), input);
      };
      return h(
        'section.panel.fr-set.fr-notif',
        { 'aria-label': 'Уведомления' },
        h('h3', null, sico('bell'), 'Уведомления'),
        tog('Получать приглашения в фоне', 'Когда окно закрыто, «Ход» остаётся в трее', 'background', p.background),
        tog('Звук приглашений', '', 'inviteSound', p.inviteSound),
      );
    }
    const st = social.notificationState();
    const btn =
      st === 'granted'
        ? h('span.ok.fr-notif-on', null, icon('check'), 'Уведомления включены')
        : st === 'denied'
          ? h('p.fr-note.fr-notif-denied', { text: 'Уведомления запрещены в настройках браузера' })
          : st === 'default'
            ? h('button.fr-notif-btn', { type: 'button', onclick: () => void social.requestNotifications().then(() => render(true)) }, sico('bell'), 'Разрешить уведомления')
            : null;
    return h(
      'section.panel.fr-set.fr-notif',
      { 'aria-label': 'Уведомления' },
      h('h3', null, sico('bell'), 'Уведомления'),
      h('p.fr-note', { text: 'Сайт получает приглашения, только пока он открыт. Если вкладка в фоне, покажем системное уведомление.' }),
      btn,
      h('p.fr-note', null, 'Чтобы приглашения приходили, даже когда окно закрыто, ', h('a', { href: RELEASES_URL, target: '_blank', rel: 'noopener noreferrer', text: 'установите приложение' }), '.'),
    );
  }

  function requestCard(r: { fp: string; name: string }) {
    const s = social.service()!;
    return h(
      'section.fr-req',
      { 'aria-label': 'Запрос в друзья', 'data-fp': r.fp },
      favatar(r.fp, 44),
      h('p', null, h('b', { text: r.name }), ' хочет добавить вас в друзья', h('span', { text: 'Значок должен совпадать с тем, что друг видит у себя в «Друзьях».' })),
      h(
        'div.acts',
        null,
        h('button.btn-primary.fr-req-accept', { type: 'button', onclick: () => void s.acceptRequest(r.fp) }, sico('accept'), 'Добавить'),
        h('button.btn-ghost.fr-req-decline', { type: 'button', text: 'Отклонить', onclick: () => void s.declineRequest(r.fp) }),
      ),
    );
  }

  function linkCard(code8: string) {
    const s = social.service()!;
    if (code8 === s.me.code) {
      return h('section.fr-req.fr-linkcard', null, favatar(s.me.fp, 44), h('p', null, h('b', { text: 'Это ваша ссылка.' }), ' Отправьте её другу', h('span', { text: 'Когда друг её откроет, вам придёт запрос.' })), h('div.acts', null, h('button.btn-ghost', { type: 'button', text: 'Понятно', onclick: () => ((pendingAdd = null), render(true)) })));
    }
    const code = formatFriendCode(code8);
    return h(
      'section.fr-req.fr-linkcard',
      { 'aria-label': 'Добавить друга по ссылке' },
      h('span.fav.fr-pending-av', { style: '--s:44px' }, h('span.fr-dash', null, sico('addFriend'))),
      h('p', null, 'Отправить запрос в друзья ', h('b.mono', { text: code }), '?', h('span', { text: 'Когда друг примет запрос, он появится в списке.' })),
      h(
        'div.acts',
        null,
        h('button.btn-primary.fr-link-send', { type: 'button', onclick: () => void addFriend(code) }, sico('addFriend'), 'Отправить запрос'),
        h('button.btn-ghost', { type: 'button', text: 'Не сейчас', onclick: () => ((pendingAdd = null), render(true)) }),
      ),
    );
  }

  function presClass(f: Friend) {
    return f.presence === 'online' ? 'on' : f.presence === 'ingame' ? 'ingame' : 'off';
  }
  function ringSm(left: number, ttl: number) {
    return h('span.ring-wrap', {
      html: `<svg class="ring-sm" viewBox="0 0 18 18" aria-hidden="true"><circle class="tr" cx="9" cy="9" r="7.5"/><circle class="pr" cx="9" cy="9" r="7.5" stroke-dasharray="${RING_C.toFixed(1)}" stroke-dashoffset="${(RING_C * (1 - left / ttl)).toFixed(1)}"/></svg>`,
    });
  }

  function outStrip(f: Friend, inv: OutInvite | undefined): HTMLElement | null {
    const s = social.service()!;
    if (sendError?.fp === f.fp) return h('div.fr-strip.err', { role: 'alert' }, h('span', { text: sendError.text }), h('span.sp'), h('button.btn-ghost', { type: 'button', text: 'Закрыть', onclick: () => ((sendError = null), render(true)) }));
    if (!inv) return null;
    const first = f.name.split(' ')[0];
    if (inv.state === 'waiting') {
      const left = inv.expiresAt - Date.now();
      return h(
        'div.fr-strip.fr-out',
        { 'data-state': 'waiting', 'data-exp': String(inv.expiresAt), 'data-ttl': String(inv.expiresAt - inv.sentAt) },
        ringSm(left, inv.expiresAt - inv.sentAt),
        h('span', null, 'Ждём ответа · ', h('b.mono.fr-left', { text: mmss(left) })),
        h('span.sp'),
        h('button.btn-ghost.fr-cancel', { type: 'button', text: SENT_COPY.cancel, onclick: () => void s.cancelInvite(f.fp) }),
      );
    }
    if (inv.state === 'accepted') return h('div.fr-strip.ok.fr-out', { 'data-state': 'accepted', role: 'status' }, h('span', { text: SENT_COPY.accepted(first) }));
    if (inv.state === 'declined') {
      const at = declinedShown.get(inv.id) ?? inv.changedAt;
      declinedShown.set(inv.id, at);
      if (Date.now() - at > 6000) return null;
      return h('div.fr-strip.fr-out', { 'data-state': 'declined', role: 'status' }, h('span.dot.off'), h('span', { text: inv.busy ? `${first} сейчас в партии — пригласите после неё` : SENT_COPY.declined(first) }));
    }
    if (inv.state === 'expired')
      return h(
        'div.fr-strip.fr-out',
        { 'data-state': 'expired', role: 'status' },
        h('span.dot.off'),
        h('span', { text: SENT_COPY.expired }),
        h('span.sp'),
        h('button.btn-ghost.fr-again', { type: 'button', text: 'Ещё раз', onclick: () => openComposer(f.fp) }),
      );
    return null;
  }
  function inStrip(f: Friend, inv: InInvite | undefined): HTMLElement | null {
    if (!inv) return null;
    // my own online game is live: no «Принять» that would throw it away (BUG-058)
    const busy = social.busy();
    return h(
      'div.fr-strip.ok.fr-in',
      { 'data-exp': String(inv.expiresAt) },
      h('span', null, h('b', { text: f.name.split(' ')[0] }), ' приглашает · ', inviteGameLine(inviteInfo(inv)), ' · ', h('b.mono.fr-left', { text: mmss(inv.expiresAt - Date.now()) })),
      h('span.sp'),
      h('button.btn-ghost.fr-in-decline', { type: 'button', text: 'Отклонить', onclick: () => void social.declineInvite(inv.id) }),
      h('button.btn-primary.fr-in-accept', { type: 'button', text: busy ? 'Я в партии' : 'Принять', title: busy ? BUSY_NOTE : null, onclick: () => void social.acceptInvite(inv.id) }),
    );
  }

  function friendRow(f: Friend) {
    const s = social.service()!;
    const out = s.invites.out.get(f.fp);
    const incoming = s.invites.open().find((i) => i.from === f.fp);
    const waiting = out?.state === 'waiting';
    const offline = f.presence === 'offline';
    const first = f.name.split(' ')[0];
    const inviteBtn = h(
      'button.btn-invite',
      {
        type: 'button',
        'data-fp': f.fp,
        disabled: waiting || offline || !s.connected(),
        title: offline ? `${first} не в сети` : null,
        'aria-label': `Пригласить ${f.name}`,
        'aria-expanded': composerFor === f.fp ? 'true' : 'false',
        onclick: () => (composerFor === f.fp ? closeComposer() : openComposer(f.fp)),
      },
      sico('invite'),
      h('span', { text: 'Пригласить' }),
    );
    if (composerFor === f.fp) inviteBtn.classList.add('btn-primary');
    const moreBtn = h('button.btn-ghost.btn-icon.fr-more', { type: 'button', 'aria-label': `Ещё: ${f.name}`, 'aria-expanded': menuFor === f.fp ? 'true' : 'false', onclick: () => ((menuFor = menuFor === f.fp ? null : f.fp), render(true)) }, sico('more'));
    const status = presenceLine(f.presence === 'offline' ? { state: 'offline', lastSeen: f.lastSeen } : f.presence === 'ingame' ? { state: 'ingame', moves: f.moves } : { state: 'online' });
    const row = h(
      'div.fr-row',
      { 'data-fp': f.fp, 'data-presence': f.presence },
      favatar(f.fp, 40, presClass(f)),
      h('div.fr-name', null, h('b', { text: f.name }), h('span', { class: presClass(f) === 'off' ? null : presClass(f), text: status })),
      h('div.fr-acts', null, inviteBtn, moreBtn),
      inStrip(f, incoming),
      outStrip(f, out),
    );
    if (offline) row.classList.add('offline');
    if (menuFor === f.fp) {
      row.append(
        h(
          'div.fr-menu',
          { role: 'menu' },
          confirmButton('Удалить из друзей', 'Точно удалить?', 'btn-ghost btn-danger fr-remove', () => {
            menuFor = null;
            void s.remove(f.fp);
          }),
          h('p', { text: 'Удалённый друг не сможет присылать вам приглашения.' }),
        ),
      );
    }
    return row;
  }

  function pendingRow(code8: string) {
    const s = social.service()!;
    return h(
      'div.fr-row.offline.fr-pending',
      { 'data-code': code8 },
      h('span.fav.fr-pending-av', { style: '--s:40px' }, h('span.fr-dash', null, sico('addFriend'))),
      h('div.fr-name', null, h('b.mono', { text: formatFriendCode(code8) }), h('span', { text: 'запрос отправлен · ждём, когда примут' })),
      h('div.fr-acts', null, h('button.btn-ghost.fr-revoke', { type: 'button', text: 'Отозвать', onclick: () => void s.revokeRequest(code8) })),
    );
  }

  function listPanel() {
    const s = social.service()!;
    const friends = s.friends();
    const pending = s.outgoingRequests();
    const status = social.status();
    const conn =
      status === 'offline'
        ? h('p.fr-conn.warn', { role: 'status', text: 'Нет связи с ретрансляторами — друзья и приглашения заработают, когда связь появится.' })
        : status === 'off'
          ? h('p.fr-conn.warn', { text: 'В этой сборке нет ретрансляторов — друзья недоступны.' })
          : null;
    if (!friends.length && !pending.length) {
      const copy = h('button.btn-primary.btn-big.fr-copylink', { type: 'button' }, sico('link'), h('span', { text: 'Скопировать ссылку' }));
      copy.addEventListener('click', () => void flash(copy, friendLink(location.href, s.me.code), 'Скопировать ссылку'));
      return h(
        'section.panel.fr-panel',
        { 'aria-label': 'Список друзей' },
        conn,
        h(
          'div.fr-empty',
          null,
          h('div.pair', null, favatar(s.me.fp, 48), h('span.fr-ghost', { text: '+' })),
          h('h3', { text: 'Пока никого' }),
          h('p', { text: 'Отправьте другу ссылку. Когда он её откроет, вам придёт запрос — и он появится здесь.' }),
          copy,
        ),
      );
    }
    const online = friends.filter((f) => f.presence !== 'offline').length;
    return h(
      'section.panel.fr-panel',
      { 'aria-label': 'Список друзей' },
      h('div.fr-head', null, h('h2', { text: `Друзья · ${friends.length}` }), friends.length ? h('span.muted', { text: `· ${online} в сети` }) : null),
      conn,
      ...friends.map(friendRow),
      ...pending.map((r) => pendingRow(r.code)),
    );
  }

  // ------------------------------------------------------------------ composer
  let composerEl: HTMLElement | null = null;
  let composerBack: HTMLElement | null = null;
  function openComposer(fp: string) {
    composerFor = fp;
    menuFor = null;
    sendError = null;
    render(true);
    queueMicrotask(() => composerEl?.querySelector<HTMLButtonElement>('.seg button')?.focus());
  }
  function closeComposer(restore = true) {
    const fp = composerFor;
    composerFor = null;
    composerEl = null;
    composerBack?.remove();
    composerBack = null;
    render(true);
    if (restore && fp) el.querySelector<HTMLButtonElement>(`.btn-invite[data-fp="${fp}"]`)?.focus();
  }
  function composer(f: Friend): HTMLElement {
    const p = composerPrefs();
    const first = f.name.split(' ')[0];
    const save = () => writeJson(store, COMPOSER_KEY, p);
    const box = h('div.composer', { role: 'dialog', 'aria-label': `Пригласить ${f.name}` });
    const seg = (label: string, opts: [string, string][], val: () => string, set: (v: string) => void) => {
      const s = h('div.seg', { role: 'group', 'aria-label': label });
      for (const [v, t] of opts) {
        const b = h('button', { type: 'button', text: t, 'aria-pressed': String(val() === v), 'data-v': v });
        b.addEventListener('click', () => {
          set(v);
          save();
          draw();
        });
        s.append(b);
      }
      return s;
    };
    const send = h('button.btn-primary.fr-send-invite', { type: 'button' }, sico('invite'), 'Отправить приглашение');
    send.addEventListener('click', async () => {
      send.disabled = true;
      const err = await social.sendInvite(f.fp, p.kind === 'fischer' ? { kind: 'fischer', color: p.teamColor, time: 'none' } : { kind: 'game', color: p.color, time: p.time });
      sendError = err ? { fp: f.fp, text: err } : null;
      closeComposer();
    });
    const draw = () => {
      const fis = p.kind === 'fischer';
      const mine = fis ? p.teamColor : p.color;
      const theirs = mine === 'w' ? 'b' : mine === 'b' ? 'w' : 'random';
      const line = fis ? inviteGameLine({ kind: 'fischer', color: mine }) : inviteGameLine({ kind: 'game', time: p.time, color: theirs });
      const close = h('button.btn-ghost.btn-icon', { type: 'button', 'aria-label': 'Закрыть', onclick: () => closeComposer() }, sico('decline'));
      const modes = h('div.seg', { role: 'tablist', 'aria-label': 'Режим' });
      for (const [v, t] of [['game', 'Партия'], ['fischer', 'Против Фишера']] as const) {
        const b = h('button', { type: 'button', role: 'tab', text: t, 'aria-selected': String(p.kind === v), 'data-kind': v });
        b.addEventListener('click', () => {
          p.kind = v;
          save();
          draw();
          box.querySelector<HTMLButtonElement>(`[data-kind="${v}"]`)?.focus();
        });
        modes.append(b);
      }
      const colors: [string, string][] = [['w', 'Белые'], ['random', 'Случайно'], ['b', 'Чёрные']];
      clear(
        box,
        h('div.ch', null, favatar(f.fp, 28), h('b', { text: `Пригласить: ${f.name}` }), close),
        modes,
        ...(fis
          ? [
              h('div.field', null, h('span.lbl', { text: 'Цвет команды' }), seg('Цвет команды', colors, () => p.teamColor, (v) => (p.teamColor = v as ComposerPrefs['teamColor']))),
              h('div.rule', null, h('b', { text: '2 на 1.' }), ` Вы и ${first} ходите по очереди против Фишера. Без часов и подсказок.`),
            ]
          : [
              h('div.field', null, h('span.lbl', { text: 'Ваш цвет' }), seg('Ваш цвет', colors, () => p.color, (v) => (p.color = v as ComposerPrefs['color']))),
              h('div.field', null, h('span.lbl', { text: 'Контроль' }), seg('Контроль', [['none', 'Без часов'], ['10+0', '10+0'], ['5+3', '5+3'], ['3+2', '3+2']], () => p.time, (v) => (p.time = v))),
            ]),
        h('p.seen', null, `${first} увидит: `, h('b', { text: line })),
        h('div.send', null, send),
      );
    };
    draw();
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeComposer();
      }
    });
    return box;
  }
  document.addEventListener('pointerdown', (e) => {
    if (!composerFor || !visible) return;
    const t = e.target as Node;
    if (composerEl?.contains(t)) return;
    if ((t as Element).closest?.(`.btn-invite[data-fp="${composerFor}"]`)) return;
    closeComposer(false);
  });

  // ------------------------------------------------------------------ render
  function render(force = false) {
    if (!visible) return;
    if (!STANDALONE) {
      if (!body.firstChild) clear(body, artifactPanel());
      return;
    }
    const s = social.service();
    if (!s?.me) {
      clear(body, h('section.panel', null, h('p.muted', { text: 'Подключаемся…' })));
      return;
    }
    const friends = s.friends();
    const signature = JSON.stringify([
      friends.map((f) => [f.fp, f.name, f.presence, f.moves, Math.round((Date.now() - f.lastSeen) / 60000)]),
      s.incomingRequests().map((r) => r.fp + r.name),
      s.outgoingRequests().map((r) => r.code),
      [...s.invites.out.values()].map((i) => i.id + i.state),
      s.invites.open().map((i) => i.id + i.state),
      social.status(),
      s.connected(),
      settings.onlineName,
      social.notificationState(),
      social.desktopPrefs(),
      matchMedia(PHONE).matches,
      [...declinedShown.entries()].filter(([, t]) => Date.now() - t < 6500).length,
    ]);
    if (!force && signature === sig) return;
    sig = signature;
    const focusKey = keyOf(document.activeElement);
    const phone = matchMedia(PHONE).matches;
    const reqs = s.incomingRequests().map(requestCard);
    const pend = pendingAdd ? linkCard(pendingAdd) : null;
    const left = h('div.fr-col', null, pend, ...reqs, listPanel(), phone ? addPanel() : null);
    const right = h('div.fr-col', null, phone ? null : myCodePanel(), phone ? null : addPanel(), phone ? myCodePanel() : null, notifPanel());
    if (phone) left.append(...right.childNodes);
    clear(body, h('div.friends', null, left, phone ? null : right));
    // composer: popover under the row (desktop) / bottom sheet (phone)
    composerBack?.remove();
    composerBack = null;
    composerEl = null;
    const cf = composerFor ? friends.find((f) => f.fp === composerFor) : null;
    if (composerFor && !cf) composerFor = null;
    if (cf) {
      composerEl = composer(cf);
      if (phone) {
        composerBack = h('div.sheet-back', { onclick: (e: Event) => e.target === composerBack && closeComposer() }, composerEl);
        document.body.append(composerBack);
      } else {
        const row = body.querySelector<HTMLElement>(`.fr-row[data-fp="${cf.fp}"]`);
        row?.append(h('div.pop-anchor', null, composerEl));
      }
    }
    restoreFocus(focusKey);
  }
  function keyOf(a: Element | null): string | null {
    if (!a || !body.contains(a)) return null;
    if (a === addInput) return 'add';
    const row = a.closest('[data-fp], [data-code]') as HTMLElement | null;
    const cls = [...a.classList].find((c) => c.startsWith('fr-') || c === 'btn-invite');
    return row && cls ? `${row.dataset.fp ?? row.dataset.code}|${cls}` : cls ? `|${cls}` : null;
  }
  function restoreFocus(k: string | null) {
    if (!k || k === 'add') return; // the input element survives re-renders
    const [id, cls] = k.split('|');
    const scope = id ? body.querySelector(`[data-fp="${id}"], [data-code="${id}"]`) : body;
    (scope?.querySelector(`.${cls}`) as HTMLElement | null)?.focus();
  }

  // live countdowns without re-rendering
  function tick() {
    const now = Date.now();
    for (const strip of body.querySelectorAll<HTMLElement>('[data-exp]')) {
      const exp = Number(strip.dataset.exp);
      const left = Math.max(0, exp - now);
      const t = strip.querySelector('.fr-left');
      if (t) t.textContent = mmss(left);
      const ring = strip.querySelector<SVGCircleElement>('.ring-sm .pr');
      if (ring) ring.style.strokeDashoffset = (RING_C * (1 - left / Number(strip.dataset.ttl || 120000))).toFixed(1);
    }
    render();
  }

  social.onChange(() => render());
  matchMedia(PHONE).addEventListener?.('change', () => render(true));

  return {
    el,
    show(params?: NavParams) {
      visible = true;
      const add = params?.friends?.add;
      if (add) pendingAdd = parseFriendCode(add);
      sig = '';
      render(true);
      void social.ready().then(() => render(true));
      clearInterval(tickTimer);
      tickTimer = window.setInterval(tick, 1000);
    },
    hide() {
      visible = false;
      clearInterval(tickTimer);
      if (composerFor) closeComposer(false);
      menuFor = null;
    },
    onKey(e) {
      if (e.key === 'Escape') {
        if (composerFor) {
          closeComposer();
          return true;
        }
        go('menu');
        return true;
      }
      return false;
    },
  };
}

/** Menu: «В сети» strip under the tiles (hidden without friends) */
export function friendsMenuStrip(): HTMLElement {
  const a = h('a.fr-strip-menu', { href: '#', hidden: true });
  a.addEventListener('click', (e) => {
    e.preventDefault();
    go('friends');
  });
  const draw = () => {
    const s = social.service();
    const friends = s?.friends() ?? [];
    a.hidden = !friends.length;
    if (!friends.length) return;
    const on = friends.filter((f) => f.presence !== 'offline');
    const stack = h('span.stack', null, ...(on.length ? on : friends).slice(0, 3).map((f) => favatar(f.fp, 28)));
    const names = on.map((f) => f.name.split(' ')[0]);
    const text = on.length
      ? [h('b', { text: names[0] }), names.length > 1 ? `, ${names.slice(1, 2).join(', ')}` : '', names.length > 2 ? ` и ещё ${names.length - 2}` : '', ' в сети · Друзья ›']
      : [`Друзья · ${friends.length} · сейчас никого в сети ›`];
    clear(a, stack, h('span', null, ...text));
  };
  social.onChange(draw);
  return a;
}

