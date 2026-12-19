// Results: recent finished games with their two anchors, a leaderboard and the published viewing key.
import { initChrome, t, el, api, errorText, shortHex, onLangChange } from './common.js';

await initChrome('games');
const $ = (id) => document.getElementById(id);
let data = null, key = null;

function txCell(a, simulated) {
  if (!a?.txid) return el('td', { text: '…' });
  return el('td', {}, el('code', { title: a.txid, text: shortHex(a.txid, 8) }), a.height ? el('span', { class: 'sub', text: ` #${a.height}` }) : null, simulated ? el('span', { class: 'sub', text: ' (sim)' }) : null);
}

function render() {
  if (!data) return;
  const name = (n) => n || t('anon');
  $('recent').replaceChildren(...data.games.map((g) => el('tr', {},
    el('td', { text: `${name(g.players.A)} — ${name(g.players.B)}` }),
    el('td', { text: g.winner ? name(g.players[g.winner]) : t('nobody'), title: t(`reason.${g.reason}`) }),
    el('td', { text: String(g.moves) }),
    txCell(g.lock, data.simulated),
    txCell(g.result, data.simulated),
    el('td', {}, el('a', { href: `/api/games/${g.id}/transcript?download`, download: `teniz-${g.id}.json`, text: 'JSON' }), ' ', el('a', { href: `/verify.html?game=${g.id}`, text: '✓' })),
  )));
  $('recent-empty').hidden = data.games.length > 0;
  $('leader').replaceChildren(...data.leaderboard.map((e) => el('tr', {},
    el('td', { text: e.nick + (e.bot ? ' 🤖' : '') }), el('td', { text: String(e.wins) }), el('td', { text: String(e.losses) }), el('td', { text: String(e.cheats) }))));
  if (key) { $('fp').textContent = key.fingerprint; $('ufvk').value = key.ufvk; }
}

try {
  [data, key] = await Promise.all([api('/api/games?limit=30'), api('/api/anchor-key')]);
  render();
} catch (e) {
  $('recent-empty').textContent = errorText(e);
  $('recent-empty').hidden = false;
}
onLangChange(render);
