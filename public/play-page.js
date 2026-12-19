// The game page: join → place → lock on Zcash → battle → reveal → verdict.
// The secret board (occupancy + 100 salts) lives only in this browser's localStorage until the game
// ends. The server receives the root, then one opened cell per shot, then the full board at the end.
import { initChrome, t, el, api, errorText, seats, coord, shortHex, onLangChange, applyI18n, lang } from './common.js';
import { makeGrid } from './grid.js';
import * as core from './core.js';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cfg = await initChrome('play');
const query = new URLSearchParams(location.search);
const frag = new URLSearchParams(location.hash.slice(1));
const gameId = frag.get('g') || query.get('g');
let token = frag.get('t');
const joinCode = frag.get('j');

let view = null;
let receivedAt = 0;
let board = null; // my committed board (secret)
let boardChecked = false;
let answeredN = null;
let revealSent = false;
let busy = false;
let labMode = 'none';
const checked = new Map(); // move n -> true/false: verified HERE, in this browser, against the locked root
let seenRoots = null;
const labOn = !!cfg?.simulated || query.get('lab') === '1';

function showError(msg) { const e = $('error'); e.textContent = msg; e.hidden = !msg; }
function notice(msg) { const e = $('notice'); e.textContent = msg; e.hidden = !msg; }
function announce(msg) { $('announce').textContent = msg; }
const show = (id, on) => { $(id).hidden = !on; };

// --------------------------------------------------------------------------------- seat & token
if (!core.isGameId(gameId ?? '')) {
  showError(t('err.generic', { msg: 'game id' }));
  throw new Error('no game id');
}
if (token) {
  seats.put(gameId, { token });
  // Keep the capability token out of the address bar (screen shares, history); it stays in localStorage.
  history.replaceState(null, '', `${location.pathname}${location.search}#g=${gameId}`);
} else {
  token = seats.get(gameId)?.token ?? null;
}

if (!token && joinCode) {
  show('join', true);
  $('join-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.submitter ?? $('join-form').querySelector('button');
    btn.disabled = true;
    try {
      const r = await api(`/api/games/${gameId}/join`, { method: 'POST', body: { code: joinCode, nick: $('join-nick').value || null } });
      token = r.token;
      seats.put(gameId, { token, seat: r.seat });
      history.replaceState(null, '', `${location.pathname}${location.search}#g=${gameId}`);
      show('join', false);
      loop();
    } catch (err) {
      showError(errorText(err));
      btn.disabled = false;
    }
  });
} else {
  loop();
}

// --------------------------------------------------------------------------------- placement
const ships = core.FLEET.map((len, k) => ({ k, len, cells: null }));
let orient = 'h';
let hover = null;
let placeGrid = null;

function blockedBy(exceptK) {
  const blocked = new Set();
  for (const s of ships) if (s.cells && s.k !== exceptK) for (const c of [...s.cells, ...core.halo(s.cells)]) blocked.add(c);
  return blocked;
}
function cellsFor(len, i, o) {
  const [x, y] = core.xy(i);
  const cells = [];
  for (let k = 0; k < len; k++) {
    const cx = x + (o === 'h' ? k : 0), cy = y + (o === 'v' ? k : 0);
    if (!core.inBounds(cx, cy)) return null;
    cells.push(core.idx(cx, cy));
  }
  return cells;
}
const current = () => ships.find((s) => !s.cells) ?? null;
const occupancy = () => { const o = new Array(100).fill(0); for (const s of ships) if (s.cells) for (const c of s.cells) o[c] = 1; return o; };

function renderPlace() {
  const cur = current();
  const preview = cur && hover != null ? cellsFor(cur.len, hover, orient) : null;
  const blocked = blockedBy(-1);
  const ok = preview && preview.every((c) => !blocked.has(c));
  const occ = occupancy();
  for (let i = 0; i < 100; i++) {
    const cls = [];
    let label = `${coord(...core.xy(i))}: ${occ[i] ? t('cell.ship') : t('cell.water')}`;
    if (occ[i]) cls.push('ship');
    if (preview?.includes(i)) { cls.push(ok ? 'preview' : 'preview-bad'); label += `, ${ok ? t('cell.preview') : t('cell.bad')}`; }
    placeGrid.set(i, { cls, label });
  }
  const dock = $('dock');
  dock.replaceChildren(...ships.map((s) => el('li', { class: `dock-ship${s.cells ? ' placed' : ''}${s === cur ? ' current' : ''}`, 'aria-label': `${s.len}` },
    ...Array.from({ length: s.len }, () => el('span', { class: 'deck' })))));
  $('orient').textContent = `(${orient === 'h' ? t('place.h') : t('place.v')})`;
  $('lock').disabled = !!cur || busy;
  $('place-msg').textContent = cur ? '' : t('place.done');
}

function setupPlacement() {
  if (placeGrid) return;
  placeGrid = makeGrid($('place-grid'), {
    label: t('place.title'),
    onHover: (i) => { hover = i; renderPlace(); },
    onActivate: (i) => {
      const placed = ships.find((s) => s.cells?.includes(i));
      if (placed) { placed.cells = null; renderPlace(); return; }
      const cur = current();
      if (!cur) return;
      const cells = cellsFor(cur.len, i, orient);
      const blocked = blockedBy(-1);
      if (!cells || cells.some((c) => blocked.has(c))) { announce(t('cell.bad')); return; }
      cur.cells = cells;
      announce(`${cur.len} → ${coord(...core.xy(i))}`);
      renderPlace();
    },
    onKey: (e) => { if (e.key === 'r' || e.key === 'R' || e.key === 'к' || e.key === 'К') { orient = orient === 'h' ? 'v' : 'h'; renderPlace(); } },
  });
  $('rotate').addEventListener('click', () => { orient = orient === 'h' ? 'v' : 'h'; renderPlace(); });
  $('clear').addEventListener('click', () => { for (const s of ships) s.cells = null; renderPlace(); });
  $('random').addEventListener('click', () => {
    const occ = core.randomFleet();
    const comps = core.shipsOf(occ).sort((a, b) => b.length - a.length);
    for (const s of ships) s.cells = null;
    for (const c of comps) { const s = ships.find((x) => !x.cells && x.len === c.length); s.cells = c; }
    renderPlace();
  });
  $('lock').addEventListener('click', lockFleet);
  renderPlace();
}

async function lockFleet() {
  if (current() || busy) return;
  const occ = occupancy();
  if (!core.checkFleet(occ).ok) { showError(t('cell.bad')); return; }
  busy = true;
  $('lock').textContent = t('place.locking');
  renderPlace();
  try {
    const seat = view.you;
    const b = await core.commitBoard(gameId, seat, occ);
    // Save the secret BEFORE sending the root, so a crash can never leave a root without its board.
    seats.put(gameId, { seat, occupancy: b.occupancy, salts: b.salts });
    $('sent-json').textContent = JSON.stringify({ root: b.root });
    board = b;
    boardChecked = true;
    const v = await api(`/api/games/${gameId}/commit`, { method: 'POST', body: { root: b.root }, token });
    await render(v);
  } catch (e) {
    showError(errorText(e));
  } finally {
    busy = false;
    $('lock').textContent = t('place.lock');
  }
}

// --------------------------------------------------------------------------------- battle grids
let gMine = null, gEnemy = null;
function setupBattle() {
  if (gMine) return;
  gMine = makeGrid($('grid-mine'), { label: t('battle.mine') });
  gEnemy = makeGrid($('grid-enemy'), { label: t('battle.enemy'), onActivate: shoot });
}

async function shoot(i) {
  const v = view;
  if (!v || busy || v.phase !== 'playing' || !v.you || v.pending || v.turn !== v.you) return;
  const them = core.other(v.you);
  if (v.known[them][i] != null) return;
  busy = true;
  const [x, y] = core.xy(i);
  try {
    const nv = await api(`/api/games/${gameId}/shot`, { method: 'POST', body: { n: v.moves.length, x, y }, token });
    await render(nv);
  } catch (e) {
    if (e.status !== 409) showError(errorText(e));
  } finally {
    busy = false;
  }
}

function complete(known, i) {
  const comp = core.components((c) => known[c] === 1).find((c) => c.includes(i));
  return comp && core.halo(comp).every((h) => known[h] === 0) ? comp : null;
}

function paintBoard(g, v, side) {
  const known = v.known?.[side] ?? new Array(100).fill(null);
  const shotAt = new Set(v.moves.filter((m) => m.by !== side).map((m) => core.idx(m.x, m.y)));
  const mineSide = side === v.you;
  let occ = null;
  if (mineSide && board) occ = board.occupancy;
  if (v.reveals?.[side]) occ = v.reveals[side].map((c) => c.occupied);
  const last = v.moves.at(-1);
  const lastI = last && last.by !== side ? core.idx(last.x, last.y) : null;
  const pendingI = v.pending && v.pending.by !== side ? core.idx(v.pending.x, v.pending.y) : null;
  const canShoot = !mineSide && v.phase === 'playing' && v.you && !v.pending && v.turn === v.you;
  for (let i = 0; i < 100; i++) {
    const cls = [];
    let state;
    if (known[i] === 1) { const sunk = complete(known, i); cls.push(sunk ? 'sunk' : 'hit'); state = sunk ? t('cell.sunk') : t('cell.hit'); }
    else if (known[i] === 0) { cls.push(shotAt.has(i) ? 'miss' : 'clear'); state = shotAt.has(i) ? t('cell.miss') : t('cell.water'); }
    else if (occ?.[i]) { cls.push(mineSide ? 'ship' : 'ghost'); state = t('cell.ship'); }
    else state = mineSide || occ ? t('cell.water') : t('cell.unknown');
    if (i === lastI) cls.push('last');
    if (i === pendingI) cls.push('aim');
    const target = canShoot && known[i] == null;
    if (target) cls.push('target');
    g.set(i, { cls, label: `${coord(...core.xy(i))}: ${state}`, disabled: !mineSide && !target });
  }
}

// --------------------------------------------------------------------------------- auto answer / reveal
async function autoAnswer(v) {
  const me = v.you;
  if (!me || !board || v.phase !== 'playing' || !v.pending || v.pending.by === me || answeredN === v.pending.n) return;
  answeredN = v.pending.n;
  let ans = core.honestAnswer(board, v.known[me], v.pending.n, v.pending.x, v.pending.y);
  if (labMode === 'lie') { ans = { ...ans, result: ans.result === 'miss' ? 'hit' : 'miss', halo: [] }; labMode = 'none'; }
  else if (labMode === 'forge') { const occ = 1 - ans.occupied; ans = { ...ans, occupied: occ, result: occ ? 'hit' : 'miss', halo: [] }; labMode = 'none'; }
  else if (labMode === 'hide' && ans.result === 'sunk') { ans = { ...ans, result: 'hit', halo: [] }; labMode = 'none'; }
  if (labMode === 'none') for (const r of document.querySelectorAll('input[name="lab"]')) r.checked = r.value === 'none';
  try {
    const nv = await api(`/api/games/${gameId}/answer`, { method: 'POST', body: ans, token });
    await render(nv);
  } catch (e) {
    if (e.status !== 409) { showError(errorText(e)); await sleep(1500); answeredN = null; }
  }
}

async function autoReveal(v) {
  const me = v.you;
  if (!me || !board || v.phase !== 'revealing' || v.revealed[me] || revealSent) return;
  revealSent = true;
  try {
    const nv = await api(`/api/games/${gameId}/reveal`, { method: 'POST', body: { cells: core.revealCells(board) }, token });
    await render(nv);
  } catch (e) {
    if (e.status !== 409) { showError(errorText(e)); await sleep(1500); revealSent = false; }
  }
}

// --------------------------------------------------------------------------------- render
const nick = (v, p) => v.players[p].nick || t('anon');
function whoText(v, p) { return p === v.you ? t('you') : nick(v, p); }

async function loadBoard(v) {
  if (boardChecked || !v.you || !v.players[v.you].root) return;
  boardChecked = true;
  const rec = seats.get(gameId);
  if (rec?.occupancy && rec?.salts) {
    const b = await core.commitBoard(gameId, v.you, rec.occupancy, rec.salts);
    if (b.root === v.players[v.you].root) board = b;
  }
  if (!board && ['locking', 'playing', 'revealing'].includes(v.phase)) notice(t('lost.board'));
}

function renderLock(v) {
  const L = v.lock ?? {};
  const steps = [
    { done: true, text: t('lock.roots') },
    { done: !!L.txid, text: L.txid ? `${t('lock.sent')}: ${shortHex(L.txid)}` : L.queueAhead > 0 ? t('lock.queue', { n: L.queueAhead }) : t('lock.building') },
    { done: L.height != null, text: L.height != null ? t('lock.mined', { h: L.height }) : t('lock.waitBlock') },
    { done: !!v.first, text: v.first ? t('lock.first', { who: whoText(v, v.first) }) : t('lock.first', { who: '…' }) },
  ];
  let activeSet = false;
  $('lock-steps').replaceChildren(...steps.map((s) => {
    const active = !s.done && !activeSet;
    if (active) activeSet = true;
    return el('li', { class: s.done ? 'done' : active ? 'active' : '' }, el('span', { class: 'tick', 'aria-hidden': 'true', text: s.done ? '✓' : '' }), el('span', { text: s.text }));
  }));
  $('lock-memo').textContent = L.memo ?? '';
}

function renderLog(v) {
  const items = v.moves.slice(-80).reverse().map((m) => {
    const mine = m.by === v.you;
    const res = t(`log.${m.result}`);
    return el('li', { class: `log-item ${m.result}${mine ? ' mine' : ''}` },
      el('span', { class: 'log-who', text: mine ? t('log.you') : v.you ? t('log.them') : nick(v, m.by) }),
      el('span', { class: 'log-at', text: coord(m.x, m.y) }),
      el('span', { class: 'log-res', text: res }),
      el('span', { class: `log-proof${checked.get(m.n) === false ? ' bad' : ''}`, text: (checked.get(m.n) === false ? t('log.proofBad') : checked.has(m.n) ? t('log.proof') : '…') + (m.halo?.length ? ` ${t('log.halo', { n: m.halo.length })}` : '') }));
  });
  $('log').replaceChildren(...(items.length ? items : [el('li', { class: 'log-empty', text: t('log.empty') })]));
}

function renderResult(v) {
  const verdict = v.verdict;
  const w = verdict?.winner ?? null;
  const title = !w ? t('end.void') : !v.you ? t('end.watchWin', { who: nick(v, w) }) : w === v.you ? t('end.win') : t('end.lose');
  $('result-title').textContent = title;
  $('result').className = `result ${!w ? 'void' : w === v.you ? 'win' : v.you ? 'lose' : ''}`;
  const cap = (s) => s.charAt(0).toLocaleUpperCase(lang) + s.slice(1);
  const blame = (o) => ((o?.cheater || o?.loser) && /^(cheat-|timeout|resign)/.test(o.reason) ? cap(whoText(v, o.cheater ?? o.loser)) + t('blame.sep') : '');
  const reasons = [v.over && v.over.reason === verdict.reason ? blame(v.over) + t(`reason.${verdict.reason}`) : t(`reason.${verdict.reason}`)];
  if (v.over && v.over.reason !== verdict.reason) reasons.push(blame(v.over) + t(`reason.${v.over.reason}`));
  $('result-reason').textContent = reasons.join(' · ');
  $('board-checks').replaceChildren(...['A', 'B'].map((p) => {
    const b = v.boards?.[p];
    return el('li', { class: b?.status ?? 'unrevealed' }, el('strong', { text: `${whoText(v, p)}: ` }), el('span', { text: t(`board.${b?.status ?? 'unrevealed'}`) + (b?.detail ? ` (${b.detail})` : '') }));
  }));
  $('seal-status').textContent = v.result?.height != null ? t('end.sealed', { h: v.result.height }) : v.resultWaiting ? t('end.waitLock') : t('end.sealing');
  $('download').href = `/api/games/${gameId}/transcript?download`;
  $('download').setAttribute('download', `teniz-${gameId}.json`);
  $('verify-link').href = `/verify.html?game=${gameId}&lang=${lang}`;
}

function statusText(v) {
  if (v.phase === 'playing') {
    if (v.pending) return v.pending.by === v.you ? t('turn.answer') : v.you ? t('turn.answering') : t('turn.them');
    return v.turn === v.you ? t('turn.you') : t('turn.them');
  }
  if (v.phase === 'revealing') return t('reveal.title');
  if (v.phase === 'finished') return $('result-title').textContent;
  if (v.phase === 'locking') return t('lock.title');
  if (v.phase === 'abandoned') return t('phase.abandoned');
  return t('place.title');
}

/** Checks every new answer in THIS browser, independently of the server, against the root seen at the lock. */
async function verifyLocally(v) {
  if (!v.players.A.root || !v.players.B.root) return;
  const roots = `${v.players.A.root}:${v.players.B.root}`;
  if (seenRoots && seenRoots !== roots) showError(t('err.rootChanged'));
  if (['locking', 'playing', 'revealing', 'finished'].includes(v.phase)) seenRoots ??= roots;
  for (const m of v.moves) {
    if (checked.has(m.n)) continue;
    const def = core.other(m.by);
    let ok = await core.verifyCell(v.id, def, v.players[def].root, { x: m.x, y: m.y, ...m.open });
    ok = ok && (m.result === 'miss') === (m.open.occupied === 0);
    for (const h of m.halo ?? []) ok = ok && h.occupied === 0 && await core.verifyCell(v.id, def, v.players[def].root, h);
    checked.set(m.n, ok);
  }
}

let lastMoves = 0;
async function render(v) {
  if (view && v.version < view.version) return;
  view = v;
  receivedAt = Date.now();
  if (!v.you) notice(t('noseat'));
  await loadBoard(v);
  await verifyLocally(v);
  const me = v.you ?? 'A', them = core.other(me);
  show('game-head', true);
  $('name-me').textContent = `${nick(v, me)}${v.you ? ` (${t('you')})` : ''}`;
  $('name-them').textContent = nick(v, them);

  const placing = v.phase === 'placing' && v.you && !v.players[v.you].root;
  show('place', placing);
  if (placing) setupPlacement();
  const waiting = v.phase === 'placing' && !placing;
  show('waiting', waiting);
  if (waiting) {
    const rec = seats.get(gameId);
    const inviteOn = v.mode === 'friend' && v.you === 'A' && !v.players.B.joined && rec?.joinCode;
    show('invite', !!inviteOn);
    if (inviteOn) $('invite-link').value = `${location.origin}/play.html#g=${gameId}&j=${rec.joinCode}`;
    $('wait-msg').textContent = v.players[them].joined ? `${t('wait.joined')}. ${t('wait.placing')}` : '';
    $('my-root').textContent = v.you ? shortHex(v.players[v.you].root ?? '', 16) : '';
  }
  show('locking', v.phase === 'locking');
  if (v.phase === 'locking') renderLock(v);

  const inBattle = ['playing', 'revealing', 'finished'].includes(v.phase);
  show('battle', inBattle);
  if (inBattle) {
    setupBattle();
    $('mine-title').textContent = v.you ? t('battle.mine') : nick(v, me);
    $('enemy-title').textContent = v.you ? t('battle.enemy') : nick(v, them);
    paintBoard(gMine, v, me);
    paintBoard(gEnemy, v, them);
    $('grid-enemy').classList.toggle('armed', v.phase === 'playing' && v.you && !v.pending && v.turn === v.you);
    $('tally-mine').textContent = t('stat.hits', { a: v.hitsOn?.[me] ?? 0 });
    $('tally-enemy').textContent = t('stat.hits', { a: v.hitsOn?.[them] ?? 0 });
    renderLog(v);
    show('revealing', v.phase === 'revealing');
    show('result', v.phase === 'finished');
    if (v.phase === 'finished') { renderResult(v); seats.forgetBoard(gameId); }
    show('resign', v.phase === 'playing' && !!v.you);
    show('lab', labOn && v.phase === 'playing' && !!v.you);
    if (v.moves.length > lastMoves) {
      const m = v.moves.at(-1);
      announce(`${m.by === v.you ? t('log.you') : t('log.them')}: ${coord(m.x, m.y)} ${t(`log.${m.result}`)}`);
      lastMoves = v.moves.length;
    }
  }
  if (v.phase === 'abandoned') notice(`${t('phase.abandoned')}. ${t(`abandon.${v.abandonReason}`)}`);
  $('status').textContent = statusText(v);
  tickClock();
  autoAnswer(v);
  autoReveal(v);
}

function tickClock() {
  const v = view;
  const c = $('clock');
  if (!v?.deadline || !['playing', 'revealing'].includes(v.phase)) { c.textContent = ''; return; }
  const left = Math.max(0, Math.round((v.deadline - (v.serverTime + (Date.now() - receivedAt))) / 1000));
  c.textContent = t('turn.timer', { s: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` });
  c.classList.toggle('low', left <= 20);
}
setInterval(tickClock, 1000);

async function loop() {
  let after = -1;
  for (;;) {
    try {
      const v = await api(`/api/games/${gameId}?after=${after}&wait=20000`, { token });
      showError('');
      after = v.version;
      await render(v);
      // Finished games are not long-polled by the server; refresh slowly until the record is sealed.
      if (v.phase === 'finished') { await sleep(v.result?.height != null ? 60000 : 3000); after = -1; }
      if (v.phase === 'abandoned') return;
    } catch (e) {
      showError(errorText(e));
      if (e.status === 404) return;
      await sleep(2500);
    }
  }
}

// --------------------------------------------------------------------------------- misc controls
$('copy-invite').addEventListener('click', async (e) => {
  const { copyText } = await import('./common.js');
  copyText($('invite-link').value, e.currentTarget);
});
$('resign').addEventListener('click', async () => {
  if (!confirm(t('resign.confirm'))) return;
  try { await render(await api(`/api/games/${gameId}/resign`, { method: 'POST', body: {}, token })); } catch (e) { showError(errorText(e)); }
});
for (const r of document.querySelectorAll('input[name="lab"]')) r.addEventListener('change', () => { labMode = r.value; });
onLangChange(() => {
  applyI18n();
  placeGrid?.relabel(t('place.title'));
  gMine?.relabel(t('battle.mine'));
  gEnemy?.relabel(t('battle.enemy'));
  if (placeGrid) renderPlace();
  if (view) render({ ...view });
});
