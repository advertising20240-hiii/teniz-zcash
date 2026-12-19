#!/usr/bin/env node
// Regenerates docs/screenshots with headless Chrome against a running server.
//   node --no-warnings scripts/screenshots.js demo  http://127.0.0.1:8791   (npm run demo)
//   node --no-warnings scripts/screenshots.js live  http://127.0.0.1:8792 <gameId>   (real testnet server)
// The "player" aims with the bot's own heuristic so games finish quickly.
import { launch } from './cdp.js';
import { chooseShot } from '../src/bot.js';

const [mode = 'demo', BASE = 'http://127.0.0.1:8791', liveGame] = process.argv.slice(2);
const OUT = new URL('../docs/screenshots/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const c = await launch();
const shot = async (name) => { await c.screenshot(`${OUT}${name}.png`); console.log('saved', name); };

async function newGame(nick, lang = 'kk') {
  await c.goto(`${BASE}/?lang=${lang}`);
  await c.eval(`document.getElementById('nick').value=${JSON.stringify(nick)}; document.querySelector('[data-mode=bot]').click()`);
  await c.waitFor(`!document.getElementById('place').hidden`);
  return c.eval('location.hash.slice(3)');
}
async function play(gid, { stopAfter = Infinity, lie = false } = {}) {
  let shots = 0;
  for (let k = 0; k < 800; k++) {
    const v = await (await fetch(`${BASE}/api/games/${gid}`)).json();
    if (v.phase !== 'playing' || shots >= stopAfter) return v;
    const armed = await c.eval(`!!document.querySelector('#grid-enemy.armed')`);
    if (armed && v.turn === 'A' && !v.pending) {
      if (lie && shots === 0) await c.eval(`(() => { const d = document.getElementById('lab'); d.open = true; const r = document.querySelector('input[name=lab][value=lie]'); r.checked = true; r.dispatchEvent(new Event('change')); })()`);
      const { x, y } = chooseShot(v.known.B);
      await c.eval(`document.querySelectorAll('#grid-enemy .cell')[${y * 10 + x}].click()`);
      shots++;
      await sleep(350);
    } else await sleep(200);
  }
  return null;
}

try {
  if (mode === 'demo') {
    await c.viewport(1280, 860);
    await c.goto(`${BASE}/?lang=kk`);
    await shot('home-kk');
    let gid = await newGame('Ainur');
    await c.eval(`document.getElementById('random').click()`);
    await c.eval(`document.querySelectorAll('#place-grid .cell')[55].focus()`);
    await shot('place-kk');
    await c.eval(`document.getElementById('lock').click()`);
    await c.waitFor(`!document.getElementById('locking').hidden`, 10000);
    await sleep(600);
    await shot('lock-demo-kk');
    await c.waitFor(`!document.getElementById('battle').hidden`, 60000);
    await play(gid, { stopAfter: 14 });
    await sleep(800);
    await shot('battle-kk');
    await play(gid);
    await c.waitFor(`!document.getElementById('result').hidden`, 30000);
    await sleep(7000);
    await shot('result-kk');
    // English and Russian, the cheat lab: lie once and get caught.
    gid = await newGame('Dana', 'en');
    await c.eval(`document.getElementById('random').click(); document.getElementById('lock').click()`);
    await c.waitFor(`!document.getElementById('battle').hidden`, 60000);
    await play(gid, { lie: true });
    await c.waitFor(`!document.getElementById('result').hidden`, 30000);
    await sleep(1500);
    await shot('cheat-caught-en');
    await c.goto(`${BASE}/verify.html?game=${gid}&lang=ru`);
    await c.waitFor(`!document.getElementById('out').hidden`, 10000);
    await shot('verify-cheat-ru');
    // Mobile
    gid = await newGame('Erlan');
    await c.viewport(390, 844, true);
    await c.goto(`${BASE}/play.html?lang=kk&view=mobile#g=${gid}`);
    await c.eval(`document.getElementById('random').click(); document.getElementById('lock').click()`);
    await c.waitFor(`!document.getElementById('battle').hidden`, 60000);
    await play(gid, { stopAfter: 10 });
    await sleep(800);
    await shot('mobile-battle-kk');
  } else {
    await c.viewport(1280, 860);
    if (liveGame) {
      await c.goto(`${BASE}/verify.html?game=${liveGame}&lang=kk`);
      await c.waitFor(`!document.getElementById('out').hidden`, 20000);
      await sleep(1500);
      await shot('verify-live-kk');
    }
    await c.goto(`${BASE}/games.html?lang=kk`);
    await sleep(800);
    await shot('results-live-kk');
    const gid = await newGame('Ainur');
    await c.eval(`document.getElementById('random').click(); document.getElementById('lock').click()`);
    await c.waitFor(`!document.getElementById('locking').hidden`, 10000);
    await c.waitFor(`document.querySelectorAll('#lock-steps li.done').length >= 2`, 120000);
    await sleep(500);
    await shot('lock-live-kk');
    await c.waitFor(`!document.getElementById('battle').hidden`, 15 * 60000);
    await play(gid);
    await c.waitFor(`!document.getElementById('result').hidden`, 30000);
    await c.waitFor(`/\\d{7}/.test(document.getElementById('seal-status').textContent)`, 10 * 60000);
    await sleep(500);
    await shot('result-live-kk');
    console.log('live game', gid);
  }
  if (c.errors.length) console.log('page errors:', c.errors);
} finally {
  await c.close();
}
