import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { harness, seeded } from './helpers.js';
import { createApp, CSP } from '../src/app.js';
import { commitBoard, randomFleet, honestAnswer, revealCells } from '../public/core.js';

async function server(env = {}) {
  const h = await harness(env);
  const app = createApp({ games: h.games, anchors: h.anchors, anchor: h.anchor, config: h.config });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (path, { method = 'GET', body, token, raw } = {}) => {
    const res = await fetch(base + path, {
      method, headers: { ...(body !== undefined || raw ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
    return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
  };
  return { h, base, call, close: () => new Promise((r) => srv.close(r)) };
}

test('security headers on pages and API; no page has inline code or external resources', async () => {
  const s = await server();
  try {
    for (const p of ['/', '/play.html', '/verify.html', '/games.html', '/api/config']) {
      const r = await fetch(s.base + p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get('content-security-policy'), CSP);
      assert.equal(r.headers.get('x-frame-options'), 'DENY');
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(r.headers.get('x-powered-by'), null);
    }
    assert.match(CSP, /script-src 'self';/);
    assert.doesNotMatch(CSP, /unsafe-inline|unsafe-eval/);
    for (const f of readdirSync(new URL('../public/', import.meta.url)).filter((x) => x.endsWith('.html'))) {
      const html = readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, `${f}: inline script`);
      assert.doesNotMatch(html, /<style|\sstyle=|\son[a-z]+=/i, `${f}: inline style or handler`);
      assert.doesNotMatch(html, /(src|href)="(https?:)?\/\//i, `${f}: external resource`);
    }
    for (const f of readdirSync(new URL('../public/', import.meta.url)).filter((x) => x.endsWith('.js'))) {
      assert.doesNotMatch(readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8'), /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|\beval\(/, `${f}`);
    }
  } finally { await s.close(); }
});

test('full bot game over HTTP; the server only ever receives a root, openings and the final reveal', async () => {
  const s = await server();
  try {
    let r = await s.call('/api/games', { method: 'POST', body: { mode: 'bot', nick: 'Ainur' } });
    assert.equal(r.status, 201);
    const { gameId, token } = r.json;
    const board = await commitBoard(gameId, 'A', randomFleet(seeded(31)));
    r = await s.call(`/api/games/${gameId}/commit`, { method: 'POST', token, body: { root: board.root, salts: board.salts } });
    assert.equal(r.status, 400, 'extra fields such as salts are refused');
    r = await s.call(`/api/games/${gameId}/commit`, { method: 'POST', body: { root: board.root } });
    assert.equal(r.status, 403, 'no token, no seat');
    r = await s.call(`/api/games/${gameId}/commit`, { method: 'POST', token, body: { root: board.root } });
    assert.equal(r.status, 200);
    assert.equal(r.json.phase, 'locking');
    await s.h.mine();
    let v = (await s.call(`/api/games/${gameId}`, { token })).json;
    assert.equal(v.you, 'A');
    for (let k = 0; k < 400 && v.phase === 'playing'; k++) {
      if (v.pending?.by === 'B') r = await s.call(`/api/games/${gameId}/answer`, { method: 'POST', token, body: honestAnswer(board, v.known.A, v.pending.n, v.pending.x, v.pending.y) });
      else { const i = v.known.B.findIndex((x) => x == null); r = await s.call(`/api/games/${gameId}/shot`, { method: 'POST', token, body: { n: v.moves.length, x: i % 10, y: Math.floor(i / 10) } }); }
      assert.equal(r.status, 200, JSON.stringify(r.json));
      v = r.json;
    }
    r = await s.call(`/api/games/${gameId}/transcript`);
    assert.equal(r.status, 409, 'no transcript before the end');
    r = await s.call(`/api/games/${gameId}/reveal`, { method: 'POST', token, body: { cells: revealCells(board) } });
    assert.equal(r.json.phase, 'finished');
    await s.h.mine();
    r = await fetch(`${s.base}/api/games/${gameId}/transcript?download`);
    assert.match(r.headers.get('content-disposition'), /teniz-[0-9a-f]{16}\.json/);
    const t = await r.json();
    assert.ok(t.resultAnchor.txid && t.anchorKey.ufvk);
    // The bot's board never appears in any view before the reveal, and tokens never appear at all.
    const dump = JSON.stringify(t);
    assert.doesNotMatch(dump, /tokenHash|joinHash|bot_secret/);
    r = await s.call('/api/games');
    assert.equal(r.json.games[0].id, gameId);
    assert.equal(r.json.leaderboard.length, 2);
    r = await s.call(`/api/anchors/${t.resultAnchor.txid}`);
    assert.equal(r.json.state, 'mined');
    assert.ok(r.json.memos.includes(t.resultAnchor.memo));
  } finally { await s.close(); }
});

test('long-poll returns as soon as the game changes', async () => {
  const s = await server();
  try {
    const { gameId, token, joinCode } = (await s.call('/api/games', { method: 'POST', body: { mode: 'friend' } })).json;
    const v0 = (await s.call(`/api/games/${gameId}`, { token })).json;
    const t0 = Date.now();
    const wait = s.call(`/api/games/${gameId}?after=${v0.version}&wait=10000`, { token });
    setTimeout(() => s.call(`/api/games/${gameId}/join`, { method: 'POST', body: { code: joinCode } }), 150);
    const v1 = (await wait).json;
    assert.ok(v1.version > v0.version);
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(v1.players.B.joined, true);
  } finally { await s.close(); }
});

test('errors: 400, 403, 404, 409, 413 and 429 are JSON with clear messages', async () => {
  const s = await server({ TENIZ_GAMES_PER_MIN: '3' });
  try {
    assert.equal((await s.call('/api/games', { method: 'POST', body: { mode: 'chess' } })).status, 400);
    assert.equal((await s.call('/api/games', { method: 'POST', body: { mode: 'bot', admin: true } })).status, 400);
    const { gameId, token } = (await s.call('/api/games', { method: 'POST', body: { mode: 'bot' } })).json;
    assert.equal((await s.call('/api/games', { method: 'POST', body: { mode: 'bot' } })).status, 429);
    assert.equal((await s.call('/api/games/zzzz')).status, 404);
    assert.equal((await s.call('/api/nope')).status, 404);
    assert.equal((await s.call(`/api/games/${gameId}/shot`, { method: 'POST', token, body: { n: 0, x: 0, y: 0 } })).status, 409);
    assert.equal((await s.call(`/api/games/${gameId}/commit`, { method: 'POST', token: 'a'.repeat(43), body: { root: 'ab'.repeat(32) } })).status, 403);
    const big = await s.call(`/api/games/${gameId}/reveal`, { method: 'POST', token, raw: JSON.stringify({ cells: 'x'.repeat(40_000) }) });
    assert.equal(big.status, 413);
    const bad = await s.call(`/api/games/${gameId}/commit`, { method: 'POST', token, raw: '{"root":' });
    assert.equal(bad.status, 400);
    assert.equal(typeof bad.json.error, 'string');
  } finally { await s.close(); }
});

test('the anchor-key endpoint exposes only public values', async () => {
  const s = await server();
  try {
    const r = await s.call('/api/anchor-key');
    assert.deepEqual(Object.keys(r.json).sort(), ['address', 'birthdayHeight', 'fingerprint', 'lightwalletd', 'network', 'note', 'simulated', 'ufvk']);
    assert.doesNotMatch(JSON.stringify(r.json), /mnemonic|seed/i);
  } finally { await s.close(); }
});
