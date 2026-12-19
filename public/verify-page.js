// Verify a game record in the browser: the full offline replay from core.js, plus the server's view
// of the two anchor transactions. (The standalone CLI does the chain part without any Teñiz server.)
import { initChrome, t, el, api, errorText, onLangChange } from './common.js';
import { verifyTranscriptOffline, CELLS } from './core.js';

await initChrome('verify');
const $ = (id) => document.getElementById(id);
let last = null;

function showError(msg) { $('error').textContent = msg; $('error').hidden = !msg; }

async function chainRow(label, a, network) {
  const li = el('li', {}, el('strong', { text: `${label}: ` }));
  if (!a?.txid) { li.className = 'pending'; li.append(t('verify.notMined')); return li; }
  if (network !== 'testnet') { li.className = 'warn'; li.append(`${t('verify.simulated')} · ${a.txid.slice(0, 12)}…`); return li; }
  try {
    const r = await api(`/api/anchors/${a.txid}`);
    const ok = r.state === 'mined' && r.minedHeight === a.height && r.memos.includes(a.memo);
    li.className = ok ? 'ok' : 'bad';
    li.append(ok ? t('verify.mined', { h: a.height }) : t('verify.notMined'), el('br'), el('code', { text: a.txid }));
  } catch (e) {
    li.className = 'bad';
    li.append(errorText(e));
  }
  return li;
}

/** Localized detail for a passing (or attested) check; failures keep the precise English reason. */
function detailText(c, name) {
  const d = c.data ?? {};
  const who = d.seat ? name(d.seat) : '';
  switch (c.id) {
    case 'format': return t('chkd.format', { game: d.game, version: d.version });
    case 'hash': return t('chkd.hash', { hash: d.hash });
    case 'lock-memo': return t('chkd.lock-memo');
    case 'first': return d.gate === 'mined' ? t('chkd.first', { who, h: d.height }) : t('chkd.firstRoots', { who });
    case 'moves': return t('chkd.moves', { n: d.n });
    case 'end': return d.proven ? t('chkd.endProven', { reason: blamed(d.reason, who) }) : t('chkd.endAttested', { reason: blamed(d.reason, who) });
    case 'board-A': case 'board-B': return d.status === 'legal' ? t('chkd.boardLegal', { who }) : `${who}: ${t(`board.${d.status}`)}${d.error ? ` (${d.error})` : ''}`;
    case 'verdict': return d.seat ? t('end.watchWin', { who }) + ` · ${blamed(d.reason, name(d.seat === 'A' ? 'B' : 'A'))}` : t('end.void');
    case 'result-memo': return t('chkd.result-memo');
    default: return c.detail;
  }
}
const blamed = (reason, who) => (who && /^(cheat-|timeout|resign)/.test(reason) ? `${who}${t('blame.sep')}${t(`reason.${reason}`)}` : t(`reason.${reason}`));

function miniBoard(title, reveal, moves, side) {
  const shot = new Set(moves.filter((m) => m.by !== side).map((m) => m.y * 10 + m.x));
  const cells = [];
  for (let i = 0; i < CELLS; i++) {
    const occ = reveal?.[i]?.occupied === 1;
    cells.push(el('span', { class: `cell ${occ ? (shot.has(i) ? 'hit' : 'ship') : shot.has(i) ? 'miss' : ''}` }));
  }
  return el('figure', { class: 'mini' }, el('div', { class: 'mini-grid plain' }, ...cells), el('figcaption', { text: title }));
}

async function show(tr) {
  last = tr;
  showError('');
  const r = await verifyTranscriptOffline(tr);
  const b = tr.body ?? {};
  const name = (p) => b.players?.[p]?.nick || `${t('anon')} (${p})`;
  const outcome = r.summary?.winner ? t('end.watchWin', { who: name(r.summary.winner) }) + ` · ${blamed(r.summary.reason, name(r.summary.winner === 'A' ? 'B' : 'A'))}` : t('end.void');
  $('verdict').textContent = r.ok ? t('verify.ok', { outcome }) : t('verify.bad');
  $('verdict').className = r.ok ? 'ok' : 'bad';
  $('checks').replaceChildren(...r.checks.map((c) => el('li', { class: c.ok === true ? 'ok' : c.ok === false ? 'bad' : 'warn' },
    el('strong', { text: t(`chk.${c.id}`) }), el('br'), el('span', { text: c.ok === false ? c.detail : detailText(c, name) }))));
  $('chain').replaceChildren(
    await chainRow(t('verify.lockTx'), b.lock, b.network),
    await chainRow(t('verify.resultTx'), tr.resultAnchor, b.network));
  $('boards').replaceChildren(...['A', 'B'].map((p) => miniBoard(name(p), b.reveals?.[p], b.moves ?? [], p)));
  $('out').hidden = false;
}

async function fromFile(file) {
  try {
    const tr = JSON.parse(await file.text());
    if (tr?.body?.teniz !== 'game') throw new Error('not a Teñiz game record');
    await show(tr);
  } catch (e) { showError(errorText(e)); }
}
$('file').addEventListener('change', (e) => { if (e.target.files[0]) fromFile(e.target.files[0]); });
const drop = $('drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) fromFile(e.dataTransfer.files[0]); });

const game = new URLSearchParams(location.search).get('game');
if (game && /^[0-9a-f]{16}$/.test(game)) {
  try { await show(await api(`/api/games/${game}/transcript`)); } catch (e) { showError(errorText(e)); }
}
onLangChange(() => { if (last) show(last); });
