/**
 * «Проверить соединение» — expandable panel of the online screen (standalone build): what works and what does not,
 * step by step, in Russian. Live state of the current game (if any) + active probes (netcheck.ts).
 */
import { checkConnection, type CheckReport } from '../core/netcheck.ts';
import { PATH_LABELS, type MultiRoomTransport, type NetStatus } from '../core/room-multi.ts';
import type { StepState } from '../core/room-p2p.ts';
import { h, clear } from './dom.ts';

const STATE_TEXT: Record<StepState, string> = { ok: 'OK', fail: 'нет', pending: '…', off: '—' };

export class NetDiag {
  readonly el: HTMLDetailsElement;
  private body = h('div.on-diag-body');
  private report: CheckReport | null = null;
  private running = false;
  private timer = 0;
  private transport: () => Promise<MultiRoomTransport | null>;

  constructor(transport: () => Promise<MultiRoomTransport | null>) {
    this.transport = transport;
    this.el = h('details.panel.on-diag', null, h('summary', { text: 'Проверить соединение' }), this.body) as HTMLDetailsElement;
    this.el.addEventListener('toggle', () => {
      if (this.el.open) {
        void this.run();
        this.timer = window.setInterval(() => void this.render(), 1000);
      } else clearInterval(this.timer);
    });
  }

  private async run() {
    if (this.running) return;
    this.running = true;
    this.report = null;
    await this.render();
    try {
      await checkConnection((r) => {
        this.report = r;
        void this.render();
      });
    } finally {
      this.running = false;
      void this.render();
    }
  }

  private async render() {
    const t = await this.transport().catch(() => null);
    const live: NetStatus | null = t?.current ? t.current.netStatus() : null;
    const r = this.report;
    const rows: HTMLElement[] = [];
    const row = (step: string, label: string, state: StepState, text: string) =>
      h('div.on-diag-row', { 'data-step': step, 'data-state': state }, h('span', { class: `on-diag-st ${state}`, text: STATE_TEXT[state] }), h('b', { text: label }), h('span.on-diag-tx', { text }));

    // 1. signalling
    const sig: StepState = live && live.signal !== 'pending' ? live.signal : (r?.signal ?? 'pending');
    rows.push(
      row(
        'signal',
        'Сервер соединений PeerJS',
        sig,
        sig === 'ok' ? 'доступен' : sig === 'fail' ? 'недоступен — возможно, заблокирован в вашей сети' : sig === 'off' ? 'не используется' : 'проверка…',
      ),
    );

    // 2. direct connection
    const stun = r?.stun ?? 'pending';
    const stunText = stun === 'ok' ? 'STUN-серверы отвечают' : stun === 'fail' ? 'STUN-серверы не отвечают' : 'проверка STUN…';
    if (live && live.direct !== 'off') {
      const d = live.direct;
      const text =
        d === 'ok'
          ? 'установлено'
          : live.signal === 'fail'
            ? 'невозможно без сервера соединений'
            : d === 'fail'
            ? 'не устанавливается — сеть блокирует прямые соединения'
            : t?.current?.isHub
              ? 'ждём соперника'
              : 'устанавливается…';
      rows.push(row('direct', 'Прямое соединение (WebRTC)', d, `${text}; ${stunText}`));
    } else {
      rows.push(
        row(
          'direct',
          'Прямое соединение (WebRTC)',
          stun,
          stun === 'ok' ? 'возможно (STUN-серверы отвечают)' : stun === 'fail' ? 'вряд ли получится: STUN-серверы не отвечают' : 'проверка…',
        ),
      );
    }

    // 3. relay
    const brokers = r?.brokers ?? live?.brokers ?? [];
    const okHosts = [...new Set([...(live?.brokers ?? []).filter((b) => b.state === 'ok').map((b) => b.host), ...brokers.filter((b) => b.state === 'ok').map((b) => b.host)])];
    const anyPending = brokers.some((b) => b.state === 'pending') || live?.relay === 'pending';
    const relayState: StepState = !brokers.length && !live ? 'pending' : okHosts.length ? 'ok' : live?.relay === 'off' && !brokers.length ? 'off' : anyPending ? 'pending' : 'fail';
    let relayText: string;
    if (relayState === 'ok') {
      relayText = live?.activeBrokers.length ? `партия идёт через ${live.activeBrokers.join(', ')}` : `доступен: ${okHosts.join(', ')}`;
      const bad = brokers.filter((b) => b.state === 'fail').map((b) => b.host);
      if (bad.length) relayText += ` (не отвечает: ${bad.join(', ')})`;
    } else if (relayState === 'fail') relayText = `недоступен: ${brokers.map((b) => b.host).join(', ')} не отвечают`;
    else if (relayState === 'off') relayText = 'отключён';
    else relayText = 'проверка…';
    rows.push(row('relay', 'Ретранслятор', relayState, relayText));

    // 4. current path
    let pathState: StepState = 'pending';
    let pathText: string;
    if (live) {
      if (live.path) {
        pathState = 'ok';
        pathText = PATH_LABELS[live.path];
      } else if (live.signal === 'fail' && live.relay === 'fail') {
        pathState = 'fail';
        pathText = 'нет связи';
      } else pathText = 'соперника пока нет';
    } else if (!r || this.running) pathText = 'проверка…';
    else if (r.signal === 'ok' && r.stun === 'ok') {
      pathState = 'ok';
      pathText = 'скорее всего напрямую';
    } else if (r.brokers.some((b) => b.state === 'ok')) {
      pathState = 'ok';
      pathText = 'скорее всего через ретранслятор';
    } else {
      pathState = 'fail';
      pathText = 'нет связи: ни прямое соединение, ни ретранслятор недоступны';
    }
    rows.push(row('path', 'Сейчас', pathState, pathText));

    const again = h('button.btn-ghost', { type: 'button', text: this.running ? 'Проверяем…' : 'Проверить ещё раз', disabled: this.running, onclick: () => void this.run() });
    clear(
      this.body,
      ...rows,
      h('p.muted.small', { text: 'Если прямое соединение не получается, ходы идут через ретранслятор — в зашифрованном виде.' }),
      again,
    );
  }
}
