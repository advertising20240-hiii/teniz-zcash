// Home: start a game (vs the bot or a friend) and a small illustrative chart.
import { initChrome, t, el, api, errorText, seats, onLangChange, COLS, lang } from './common.js';
import { FLEET } from './core.js';

const cfg = await initChrome('play');
const $ = (id) => document.getElementById(id);

function ruleTimer() {
  $('rule-timer').textContent = t('rules.4', { min: Math.max(1, Math.round((cfg?.turnSeconds ?? 120) / 60)) });
}
ruleTimer();

// Fleet legend: the ten ships as rows of decks.
$('fleet-legend').replaceChildren(...FLEET.map((n) => el('span', { class: 'dock-ship' }, ...Array.from({ length: n }, () => el('span', { class: 'deck' })))));

// Illustrative mid-game chart (not a real game): ships, hits, misses, a sunk ship with its water ring.
const SHIPS = [[12, 13, 14, 15], [40, 50, 60], [37, 38, 39], [72, 73], [9, 19], [86, 87], [0], [56], [99], [93]];
const HITS = new Set([13, 14, 40, 50, 60, 72, 99]);
const MISS = new Set([22, 33, 45, 67, 81, 5, 28, 77, 90]);
const SUNK = new Set([40, 50, 60, 99]);
const RING = new Set([30, 31, 41, 51, 61, 70, 71, 98, 89, 88]);
function heroGrid() {
  const g = $('hero-grid');
  const cells = [el('span', { class: 'corner' }), ...COLS[lang].split('').map((c) => el('span', { class: 'col-head', text: c }))];
  for (let y = 0; y < 10; y++) {
    cells.push(el('span', { class: 'row-head', text: String(y + 1) }));
    for (let x = 0; x < 10; x++) {
      const i = y * 10 + x;
      const ship = SHIPS.some((s) => s.includes(i));
      const cls = SUNK.has(i) ? 'sunk' : HITS.has(i) ? 'hit' : MISS.has(i) ? 'miss' : RING.has(i) ? 'clear' : ship ? 'ship' : '';
      cells.push(el('span', { class: `cell ${cls}` }));
    }
  }
  g.replaceChildren(...cells);
}
heroGrid();
onLangChange(() => { heroGrid(); ruleTimer(); });

$('start').addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = e.submitter?.dataset.mode ?? 'bot';
  const err = $('start-error');
  err.hidden = true;
  for (const b of $('start').querySelectorAll('button')) b.disabled = true;
  try {
    const r = await api('/api/games', { method: 'POST', body: { mode, nick: $('nick').value || null } });
    seats.put(r.gameId, { token: r.token, seat: r.seat, joinCode: r.joinCode ?? null });
    location.href = `/play.html?lang=${lang}#g=${r.gameId}`;
  } catch (ex) {
    err.textContent = errorText(ex);
    err.hidden = false;
    for (const b of $('start').querySelectorAll('button')) b.disabled = false;
  }
});
