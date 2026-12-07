// chess-tester round 2 — online play through the REAL code path (`window.claude.use('room')`), with each player in
// its own browser context (own localStorage = own device). A Node-side relay plays the platform room server:
// presence is merged per member, members are dropped when their page reloads/closes, and the relay can inject a
// hostile peer. Checks: names with HTML/bidi, spectator, reloads, gameover saved exactly once on both sides,
// result sound not replayed on reload, «Продолжить» card after the game is over, review of the online game,
// presence size, clocks with a disconnected opponent.
// Screenshots → $SHOTS (default /mnt/project-files/chess/screenshots/tester-round2).
import { check, clickSq, finish, launch, newPage, URL, screenPieces, errors } from './lib.mjs';

const OUT = process.env.SHOTS || '/mnt/project-files/chess/screenshots/tester-round2';
const shot = async (page, name) => {
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${OUT}/${name}.png` });
};

// ------------------------------------------------------------------ relay («room server»)
const rooms = new Map(); // room → Map<mid, {page, presence}>
const maxBytes = new Map(); // mid → max presence bytes
async function push(room) {
  const ms = rooms.get(room);
  if (!ms) return;
  const list = [...ms.entries()].map(([peer, m]) => ({ peer, presence: m.presence }));
  for (const [mid, m] of ms) {
    if (!m.page) continue;
    m.page.evaluate(([mid, list]) => window.__roomPush?.(mid, list), [mid, list]).catch(() => {});
  }
}
function dropPage(page) {
  for (const [room, ms] of rooms) {
    let changed = false;
    for (const [mid, m] of ms) if (m.page === page) (ms.delete(mid), (changed = true));
    if (changed) push(room);
  }
}
/** a hostile peer that is not a page */
function inject(room, mid, presence) {
  if (!rooms.has(room)) rooms.set(room, new Map());
  rooms.get(room).set(mid, { page: null, presence });
  push(room);
}
async function relay(source, msg) {
  const page = source.page;
  if (msg.t === 'join') {
    if (!rooms.has(msg.room)) rooms.set(msg.room, new Map());
    rooms.get(msg.room).set(msg.mid, { page, presence: null });
    push(msg.room);
  } else if (msg.t === 'presence') {
    for (const [room, ms] of rooms) {
      const m = ms.get(msg.mid);
      if (!m) continue;
      const bytes = Buffer.byteLength(JSON.stringify(msg.presence));
      maxBytes.set(msg.mid, Math.max(maxBytes.get(msg.mid) ?? 0, bytes));
      if (bytes > 4096) continue; // the platform refuses > 4 KiB
      m.presence = msg.presence;
      push(room);
    }
  } else if (msg.t === 'leave') {
    for (const [room, ms] of rooms) if (ms.delete(msg.mid)) push(room);
  }
}

const ROOM_STUB = () => {
  window.__rooms = {};
  window.__roomPush = (mid, list) => {
    const r = window.__rooms[mid];
    if (!r || r.gone) return;
    r.list = list;
    for (const f of [...r.fns]) f(r.room.peers());
  };
  const transport = {
    async join(name) {
      const mid = 'p' + Math.random().toString(36).slice(2, 10);
      const r = { list: [], own: null, fns: new Set(), gone: false };
      r.room = {
        presence(patch) {
          if (r.gone) return;
          r.own = { ...(r.own || {}), ...JSON.parse(JSON.stringify(patch)) };
          window.__relay({ t: 'presence', mid, presence: r.own });
        },
        peers: () => [{ peer: mid, isMe: true, sameTab: true, presence: r.own }, ...r.list.filter((x) => x.peer !== mid).map((x) => ({ peer: x.peer, isMe: false, sameTab: false, presence: x.presence }))],
        onPeers(fn) {
          r.fns.add(fn);
          return () => r.fns.delete(fn);
        },
        connected: () => !r.gone,
        onConnection: () => () => {},
        leave() {
          r.gone = true;
          window.__relay({ t: 'leave', mid });
        },
      };
      window.__rooms[mid] = r;
      await window.__relay({ t: 'join', room: name, mid });
      return r.room;
    },
  };
  window.claude = { use: async (n) => (n === 'room' ? transport : null) };
  // sounds (stub AudioContext → names via the app's test hook)
  window.__sounds = [];
  window.__khodSound = (n) => window.__sounds.push(n);
  const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} });
  const node = (extra = {}) => ({ connect: (x) => x, disconnect() {}, ...extra });
  window.AudioContext = class {
    constructor() { this.state = 'running'; this.sampleRate = 48000; this.destination = node(); }
    get currentTime() { return performance.now() / 1000; }
    resume() { return Promise.resolve(); }
    createGain() { return node({ gain: param() }); }
    createBiquadFilter() { return node({ type: 'lowpass', frequency: param(), Q: param() }); }
    createBuffer(_c, len) { const d = new Float32Array(len); return { getChannelData: () => d }; }
    createBufferSource() { return node({ buffer: null, start() {}, stop() {} }); }
    createOscillator() { return node({ type: 'sine', frequency: param(), start() {}, stop() {} }); }
  };
};

const browser = await launch();
async function device(tag, opts = {}) {
  const { ctx, page } = await newPage(browser, tag, opts);
  await ctx.exposeBinding('__relay', relay);
  await ctx.addInitScript(ROOM_STUB);
  page.on('framenavigated', (f) => f === page.mainFrame() && dropPage(page));
  page.on('close', () => dropPage(page));
  await page.goto(URL);
  await page.waitForSelector('.screen-menu:not([hidden])');
  return { ctx, page };
}
const G = '.on-game';
const nPlies = (page) => page.$$eval(`${G} .moves .m[data-ply]`, (x) => x.length);
const waitN = (page, n, t = 8000) => page.waitForFunction((n) => document.querySelectorAll('.on-game .moves .m[data-ply]').length === n, n, { timeout: t });
const sounds = (page) => page.evaluate(() => window.__sounds.slice());
const historyLen = (page) =>
  page.evaluate(() => {
    const v = JSON.parse(localStorage.getItem('khod:history.v1') || 'null');
    const list = Array.isArray(v) ? v : v?.games ?? [];
    return list.length;
  });
async function openOnline(page) {
  await page.click('.tab[data-tab=menu]');
  await page.click('.mn-tile[data-tile=online]');
  await page.waitForSelector('.on-create .btn-primary', { timeout: 8000 });
}
async function host(page, name, { color = 'Белые', time = 'Без часов' } = {}) {
  await openOnline(page);
  await page.fill('.on-name', name);
  await page.dispatchEvent('.on-name', 'change');
  await page.click(`.on-create .seg button:has-text("${color}")`);
  await page.click(`.on-create .seg button:has-text("${time}")`);
  await page.click('.on-create .btn-primary');
  await page.waitForSelector('.on-code');
  return page.getAttribute('.on-code', 'data-code');
}
async function guest(page, name, code) {
  await openOnline(page);
  await page.fill('.on-name', name);
  await page.fill('.on-codein', code);
  await page.click('.on-join .btn-primary');
}
async function mv(page, from, to) {
  await clickSq(page, from, G);
  await clickSq(page, to, G);
}

// ================================================================== 1. names, spectator, reloads, mate, history
const EVIL_NAME = '<img src=x onerror="window.__xss=1">';
const BIDI_NAME = 'Боб\u202Eлох\u2028';
{
  const A = await device('A');
  const B = await device('B');
  const C = await device('C-spectator');
  const code = await host(A.page, EVIL_NAME);
  await guest(B.page, BIDI_NAME, code);
  await A.page.waitForSelector(`${G}:not([hidden])`, { timeout: 10000 });
  await B.page.waitForSelector(`${G}:not([hidden])`, { timeout: 10000 });
  check(true, 'two devices joined through window.claude.use("room")');
  await openOnline(C.page);
  await C.page.fill('.on-codein', code);
  await C.page.click('.on-join .btn-primary');
  await C.page.waitForSelector(`${G}:not([hidden])`, { timeout: 10000 });
  check(await C.page.isVisible(`${G} .on-banner:has-text("Вы смотрите партию")`), '3rd device is a spectator');
  check((await C.page.$$(`${G} .on-actions button`)).length === 0, 'spectator has no resign/draw buttons');
  const bName = await A.page.textContent(`${G} .on-opp b`);
  check(!/[\u202E\u2028]/.test(bName), `bidi / line-separator stripped from the opponent name on the host (${JSON.stringify(bName)})`);
  const aName = await B.page.textContent(`${G} .on-opp b`);
  check(aName.startsWith('<img'), `HTML name shown as text (${aName})`);
  check(!(await B.page.evaluate(() => window.__xss)) && !(await C.page.evaluate(() => window.__xss)), 'no script from a name');
  check(!(await B.page.$(`${G} .on-opp img`)), 'no <img> element created from the name');

  await mv(A.page, 'f2', 'f3');
  await waitN(B.page, 1);
  // the spectator may not move: clicking does nothing
  await clickSq(C.page, 'e7', G);
  await clickSq(C.page, 'e5', G);
  await C.page.waitForTimeout(400);
  check((await nPlies(C.page)) === 1 && (await nPlies(A.page)) === 1, 'spectator clicks do not move');
  await mv(B.page, 'e7', 'e5');
  await waitN(A.page, 2);
  await waitN(C.page, 2);

  // the guest reloads mid-game and continues from the menu card
  await B.page.reload();
  await B.page.waitForSelector('.screen-menu:not([hidden])');
  const cont = await B.page.isVisible('.mn-continue');
  check(cont, '«Продолжить партию» after reloading an online game');
  if (cont) await B.page.click('.mn-continue .btn-primary');
  await B.page.waitForSelector(`${G}:not([hidden])`, { timeout: 10000 });
  await waitN(B.page, 2).catch(() => {});
  check((await nPlies(B.page)) === 2, 'guest rejoined with both moves');
  // the host reloads too
  await A.page.reload();
  await A.page.waitForSelector('.screen-menu:not([hidden])');
  await A.page.click('.mn-continue .btn-primary').catch(() => {});
  await A.page.waitForSelector(`${G}:not([hidden])`, { timeout: 10000 });
  await waitN(A.page, 2).catch(() => {});
  check((await nPlies(A.page)) === 2, 'host rejoined with both moves');
  await A.page.waitForFunction(() => !!document.querySelector('.on-game .board.interactive, .on-game .board:not(.locked)'), null, { timeout: 3000 }).catch(() => {});
  await A.page.waitForTimeout(800);
  await mv(A.page, 'g2', 'g4');
  await waitN(B.page, 3).catch(() => {});
  check((await nPlies(B.page)) === 3, 'game continues after both reloads');
  const s0 = (await sounds(B.page)).length;
  await mv(B.page, 'd8', 'h4');
  await A.page.waitForSelector(`${G} .on-banner:has-text("Поражение")`, { timeout: 8000 }).catch(() => {});
  await B.page.waitForSelector(`${G} .on-banner:has-text("Победа")`, { timeout: 8000 }).catch(() => {});
  await C.page.waitForSelector(`${G} .on-banner:has-text("Победа чёрных")`, { timeout: 8000 }).catch(() => {});
  check(await A.page.isVisible(`${G} .on-banner:has-text("Поражение — мат")`), 'host (White) sees «Поражение — мат»');
  check(await B.page.isVisible(`${G} .on-banner:has-text("Победа — мат")`), 'guest (Black) sees «Победа — мат»');
  check(await C.page.isVisible(`${G} .on-banner:has-text("Победа чёрных")`), 'spectator sees «Победа чёрных»');
  await B.page.waitForTimeout(500);
  const sB = (await sounds(B.page)).slice(s0);
  check(sB.includes('check') && sB.includes('win') && !sB.includes('lose'), `Black winner hears check + win (${sB.join(',')})`);
  const sA = await sounds(A.page);
  check(sA.includes('lose') && !sA.includes('win'), `White loser hears lose (${sA.slice(-3).join(',')})`);
  const sC = await sounds(C.page);
  check(!sC.includes('win') && !sC.includes('lose'), `spectator hears neither win nor lose (${sC.slice(-3).join(',')})`);
  await shot(A.page, 'online-mate-host');
  await shot(B.page, 'online-mate-guest');
  await shot(C.page, 'online-mate-spectator');
  check((await historyLen(A.page)) === 1 && (await historyLen(B.page)) === 1, 'game saved to history once on BOTH devices');
  const pgnB = await B.page.evaluate(() => {
    const v = JSON.parse(localStorage.getItem('khod:history.v1'));
    return (Array.isArray(v) ? v : v.games)[0];
  });
  check(pgnB.result === '0-1' && pgnB.playerColor === 'b' && /Партия по сети/.test(pgnB.pgn), `history record on the guest (${pgnB.result}, ${pgnB.playerColor})`);
  check(!/[\u202E\u2028]/.test(pgnB.pgn), 'no bidi/line-separator characters in the saved PGN');

  // menu after the game: no «Продолжить» for a finished game
  await A.page.click('.tab[data-tab=menu]');
  check(!(await A.page.isVisible('.mn-continue')), 'no «Продолжить партию» for a finished online game (mate)');
  // reload both: still once in history, no result sound replayed when re-opening the finished game
  for (const P of [A, B]) {
    await P.page.reload();
    await P.page.waitForSelector('.screen-menu:not([hidden])');
    await P.page.click('.mn-tile[data-tile=online]');
    await P.page.waitForTimeout(300);
    // rejoin the finished game by its code
    await P.page.fill('.on-codein', code).catch(() => {});
    await P.page.click('.on-join .btn-primary').catch(() => {});
    await P.page.waitForSelector(`${G}:not([hidden])`, { timeout: 8000 }).catch(() => {});
    await P.page.waitForTimeout(800);
  }
  check((await historyLen(A.page)) === 1 && (await historyLen(B.page)) === 1, 're-opening the finished game does not save it again');
  const replay = [...(await sounds(A.page)), ...(await sounds(B.page))].filter((s) => s === 'win' || s === 'lose');
  check(replay.length === 0, `BUG-020: re-opening a finished game is silent (heard: ${replay.join(',') || 'nothing'})`);

  // review of the online game from the banner
  await B.page.click(`${G} .on-banner button:has-text("Разбор")`).catch(() => {});
  await B.page.waitForSelector('.screen-review:not([hidden])', { timeout: 5000 }).catch(() => {});
  await B.page.waitForFunction(() => document.querySelectorAll('.screen-review .moves .m[data-ply]').length >= 4, null, { timeout: 30000 }).catch(() => {});
  check((await B.page.$$eval('.screen-review .moves .m[data-ply]', (x) => x.length)) === 4, 'BUG-019: online game whose player name contains «"» opens in Разбор with its 4 moves');
  await B.page.waitForFunction(() => /\d/.test(document.querySelector('.screen-review .acc, .screen-review .accuracy')?.textContent ?? ''), null, { timeout: 30000 }).catch(() => {});
  await shot(B.page, 'online-review-guest');
  await A.ctx.close();
  await B.ctx.close();
  await C.ctx.close();
}

// ================================================================== 2. opponent resigns → menu must not offer «Продолжить»
{
  const A = await device('A2');
  const B = await device('B2');
  const code = await host(A.page, 'Аня');
  await guest(B.page, 'Борис', code);
  await A.page.waitForSelector(`${G}:not([hidden])`, { timeout: 10000 });
  await mv(A.page, 'e2', 'e4');
  await waitN(B.page, 1);
  await B.page.waitForTimeout(300);
  await B.page.click(`${G} .on-actions button:has-text("Сдаться")`);
  await B.page.click(`${G} .on-actions button:has-text("Точно сдаться?")`);
  await A.page.waitForSelector(`${G} .on-banner:has-text("Победа")`, { timeout: 8000 });
  // review of an online game (plain names) from the loser's banner
  await B.page.click(`${G} .on-banner button:has-text("Разбор")`);
  await B.page.waitForSelector('.screen-review:not([hidden])', { timeout: 5000 }).catch(() => {});
  await B.page.waitForFunction(() => document.querySelectorAll('.screen-review .moves .m[data-ply]').length >= 1, null, { timeout: 30000 }).catch(() => {});
  check((await B.page.$$eval('.screen-review .moves .m[data-ply]', (x) => x.length)) === 1, 'online game (plain names) opens in Разбор');
  await B.page.waitForTimeout(1500);
  await shot(B.page, 'online-review-plain');
  await A.page.click('.tab[data-tab=menu]');
  const shown = await A.page.isVisible('.mn-continue');
  check(!shown, 'BUG-014: winner’s menu does not offer «Продолжить партию» after the opponent resigned');
  if (shown) await shot(A.page, 'BUG-014-continue-finished-game');
  // the winner reloads after the loser left: re-opening shows the result, not a live game
  await B.ctx.close();
  await A.page.reload();
  await A.page.waitForSelector('.screen-menu:not([hidden])');
  if (await A.page.isVisible('.mn-continue')) {
    await A.page.click('.mn-continue .btn-primary');
    await A.page.waitForSelector(`${G}:not([hidden])`, { timeout: 8000 }).catch(() => {});
    await A.page.waitForTimeout(1500);
    const over = await A.page.isVisible(`${G} .on-banner:has-text("Победа")`);
    check(over, 'BUG-014: after reload the resigned game is still shown as won');
    await shot(A.page, 'BUG-014-after-reload');
  } else check(true, 'after reload no continue card for the resigned game');
  await A.ctx.close();
}

// ================================================================== 3. hostile peer: huge / wrong-typed presence, forged moves
{
  const A = await device('A3');
  const B = await device('B3');
  const code = await host(A.page, 'Аня');
  await guest(B.page, 'Борис', code);
  await A.page.waitForSelector(`${G}:not([hidden])`, { timeout: 10000 });
  const room = 'g-' + code;
  const junk = [
    { v: 1, role: 'host', cid: 'evilhost1', sid: 'evilsid1', since: 0, seq: 1, game: 0, name: 'x'.repeat(100000), moves: [] },
    { v: 1, role: 'guest', cid: 'evilguest', sid: 'evilsid2', since: 0, seq: 1, game: 0, moves: 'e2e4', name: 5 },
    { v: 1, role: 'guest', cid: 'evilguest', sid: 'evilsid2', since: 0, seq: 2, game: 0, moves: ['e2e4', 'e7e5', 'g1f3'], clock: { rem: 'NaN' }, tc: { base: 1e15, inc: -1 } },
    { v: 1, role: 'spectator', cid: 'evilspec1', sid: 'evilsid3', since: 0, seq: 1, game: 0, moves: ['e2e4'], resign: 0, opp: 'zzzz' },
    null,
    'hello',
    [1, 2, 3],
  ];
  for (let i = 0; i < junk.length; i++) inject(room, 'evil' + i, junk[i]);
  await A.page.waitForTimeout(800);
  await mv(A.page, 'e2', 'e4');
  await waitN(B.page, 1);
  await mv(B.page, 'c7', 'c5');
  await waitN(A.page, 2);
  check((await nPlies(A.page)) === 2 && !(await A.page.isVisible(`${G} .on-banner:has-text("Победа")`)), 'hostile peers do not disturb the game');
  check((await B.page.textContent(`${G} .on-opp b`)) === 'Аня', 'opponent name unchanged by hostile peers');
  const sizes = [...maxBytes.values()];
  check(Math.max(...sizes) < 4096, `own presence < 4 KiB (max ${Math.max(...sizes)} B)`);
  await A.ctx.close();
  await B.ctx.close();
}

// ================================================================== 4. clocks: the opponent closes the tab on its move
{
  const A = await device('A4');
  const B = await device('B4');
  const code = await host(A.page, 'Аня', { time: '3+2' });
  await guest(B.page, 'Борис', code);
  await A.page.waitForSelector(`${G}:not([hidden])`, { timeout: 10000 });
  await mv(A.page, 'e2', 'e4');
  await waitN(B.page, 1);
  await mv(B.page, 'e7', 'e5');
  await waitN(A.page, 2);
  await A.page.waitForTimeout(500);
  await mv(A.page, 'g1', 'f3');
  await waitN(B.page, 3);
  // B goes away on its own move
  await B.ctx.close();
  await A.page.waitForTimeout(7000);
  const t1 = await A.page.textContent(`${G} .on-opp .clock`);
  check(await A.page.isVisible(`${G} .on-banner:has-text("Соперник отключился")`), '«Соперник отключился» after ~5 s');
  await A.page.waitForTimeout(1500);
  const t2 = await A.page.textContent(`${G} .on-opp .clock`);
  check(t1 !== t2, `the absent opponent’s clock keeps running (${t1} → ${t2})`);
  await shot(A.page, 'online-opponent-away-clock');
  // reload the host: the opponent's clock must still run (BUG-015)
  await A.page.reload();
  await A.page.waitForSelector('.screen-menu:not([hidden])');
  await A.page.click('.mn-continue .btn-primary').catch(() => {});
  await A.page.waitForSelector(`${G}:not([hidden])`, { timeout: 8000 }).catch(() => {});
  await A.page.waitForTimeout(1000);
  const t3 = await A.page.textContent(`${G} .on-opp .clock`).catch(() => '');
  await A.page.waitForTimeout(2000);
  const t4 = await A.page.textContent(`${G} .on-opp .clock`).catch(() => '');
  check(t3 !== t4, `BUG-015: after the host reloads, the opponent’s running clock still ticks (${t3} → ${t4})`);
  await A.ctx.close();
}

await finish(browser);
