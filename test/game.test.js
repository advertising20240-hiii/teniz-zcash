import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, honestClient, seeded } from './helpers.js';
import { idx, xy, randomFleet, verifyTranscriptOffline, honestAnswer, shipsOf } from '../public/core.js';

const from = (cells) => { const o = new Array(100).fill(0); for (const c of cells) o[c] = 1; return o; };
const LEGAL = [0, 1, 2, 3, 20, 21, 22, 24, 25, 26, 40, 41, 43, 44, 46, 47, 60, 62, 64, 66];

/** Friend game with two test clients; returns once both boards are locked and play has started. */
async function friendGame(h, occA, occB) {
  const { gameId, token, joinCode } = await h.games.create({ mode: 'friend', nick: 'Alma' });
  const j = await h.games.join(gameId, { code: joinCode, nick: 'Bota' });
  const A = await honestClient(h.games, gameId, token, 'A', occA);
  const B = await honestClient(h.games, gameId, j.token, 'B', occB);
  await A.commit();
  let v = await B.commit();
  assert.equal(v.phase, 'locking');
  await h.mine();
  v = await h.games.getView(gameId, token);
  assert.equal(v.phase, 'playing');
  return { gameId, A, B, v, C: { A, B } };
}
const shoot = (h, id, cl, i, v) => h.games.shoot(id, cl.token, { n: v.moves.length, x: i % 10, y: Math.floor(i / 10) });

/** Drives a friend game: `aim[seat](view)` picks the cell; both sides answer honestly unless `answer` overrides. */
async function drive(h, g, aim, { answer = {} } = {}) {
  let v = await h.games.getView(g.gameId, g.A.token);
  for (let k = 0; k < 400 && v.phase === 'playing'; k++) {
    if (v.pending) {
      const def = v.pending.by === 'A' ? 'B' : 'A';
      const cl = g.C[def];
      v = answer[def] ? await h.games.answer(g.gameId, cl.token, answer[def](v, cl)) : await cl.answer(v);
    } else {
      v = await shoot(h, g.gameId, g.C[v.turn], aim[v.turn](v), v);
    }
  }
  return v;
}
const firstUnknown = (side) => (v) => v.known[side].findIndex((k) => k == null);
const shipsFirst = (occ, side) => (v) => { const i = occ.findIndex((o, j) => o === 1 && v.known[side][j] == null); return i >= 0 ? i : firstUnknown(side)(v); };
const waterFirst = (occ, side) => (v) => { const i = occ.findIndex((o, j) => o === 0 && v.known[side][j] == null); return i >= 0 ? i : firstUnknown(side)(v); };

async function finishReveals(h, g, v) {
  if (v.phase === 'revealing') { v = await g.A.reveal(); if (v.phase === 'revealing') v = await g.B.reveal(); }
  await h.mine();
  return h.games.getView(g.gameId, g.A.token);
}

test('a full honest game against the bot: locked, played, revealed, sealed and verifiable', async () => {
  const h = await harness();
  const { gameId, token } = await h.games.create({ mode: 'bot', nick: 'Ainur' });
  const A = await honestClient(h.games, gameId, token, 'A');
  let v = await A.commit();
  assert.equal(v.phase, 'locking');
  await assert.rejects(h.games.shoot(gameId, token, { n: 0, x: 0, y: 0 }), /being locked/);
  await h.mine();
  v = await h.games.getView(gameId, token);
  assert.equal(v.phase, 'playing');
  assert.ok(v.lock.height && v.lock.blockHash && v.first);
  for (let k = 0; k < 400 && v.phase === 'playing'; k++) {
    if (v.pending?.by === 'B') v = await A.answer(v);
    else v = await shoot(h, gameId, A, v.known.B.findIndex((x) => x == null), v);
  }
  assert.equal(v.phase, 'revealing');
  assert.equal(v.over.reason, 'fleet-sunk');
  v = await A.reveal();
  assert.equal(v.phase, 'finished');
  assert.deepEqual([v.boards.A.status, v.boards.B.status], ['legal', 'legal']);
  await h.mine();
  const t = await h.games.transcript(gameId);
  assert.ok(t.resultAnchor.txid);
  const r = await verifyTranscriptOffline(t);
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => c.ok === false)));
  assert.equal(r.summary.winner, v.verdict.winner);
  // memos in the right order and exactly two transactions
  assert.equal(h.anchor.txCount(), 2);
  assert.ok(t.body.lock.height < t.resultAnchor.height);
});

test('turn order, replays and bad shots are refused without changing the game', async () => {
  const h = await harness();
  const g = await friendGame(h, from(LEGAL), randomFleet(seeded(9)));
  let v = g.v;
  const mover = g.C[v.turn], waiter = g.C[v.turn === 'A' ? 'B' : 'A'];
  await assert.rejects(shoot(h, g.gameId, waiter, 55, v), /not your turn/);
  await assert.rejects(h.games.shoot(g.gameId, mover.token, { n: 3, x: 0, y: 0 }), /expected move 0/);
  await assert.rejects(h.games.shoot(g.gameId, mover.token, { n: 0, x: 10, y: 0 }), /out of range/);
  await assert.rejects(h.games.shoot(g.gameId, 'x'.repeat(43), { n: 0, x: 0, y: 0 }), /does not hold a seat/);
  v = await shoot(h, g.gameId, mover, 55, v);
  await assert.rejects(shoot(h, g.gameId, mover, 56, { moves: [] }), /waiting for the answer/);
  await assert.rejects(h.games.answer(g.gameId, mover.token, { n: 0 }), /not your board/);
  const ans = waiter.answerFor(v);
  v = await h.games.answer(g.gameId, waiter.token, ans);
  await assert.rejects(h.games.answer(g.gameId, waiter.token, ans), /no shot to answer/); // replayed answer
  assert.equal(v.moves.length, 1);
  if (v.turn === mover.seat) await assert.rejects(shoot(h, g.gameId, mover, 55, v), /already revealed/);
});

test('a hit shoots again; a miss passes the turn', async () => {
  const h = await harness();
  const g = await friendGame(h, from(LEGAL), from(LEGAL));
  let v = g.v;
  const m = g.C[v.turn], other = g.C[v.turn === 'A' ? 'B' : 'A'];
  v = await shoot(h, g.gameId, m, 0, v);
  v = await other.answer(v);
  assert.equal(v.moves[0].result, 'hit');
  assert.equal(v.turn, m.seat);
  v = await shoot(h, g.gameId, m, 99, v);
  v = await other.answer(v);
  assert.equal(v.moves[1].result, 'miss');
  assert.equal(v.turn, other.seat);
});

test('cheat: lying "miss" on a hit loses at once, and the transcript proves it', async () => {
  const h = await harness();
  const g = await friendGame(h, from(LEGAL), from(LEGAL));
  const liar = g.v.turn === 'A' ? 'B' : 'A';
  const v = await drive(h, g, { A: shipsFirst(from(LEGAL), 'B'), B: shipsFirst(from(LEGAL), 'A') }, {
    answer: { [liar]: (vv, cl) => { const a = cl.answerFor(vv); return a.result !== 'miss' ? { ...a, result: 'miss', halo: [] } : a; } },
  });
  assert.equal(v.phase, 'revealing');
  assert.deepEqual([v.over.reason, v.over.cheater], ['cheat-lie', liar]);
  const f = await finishReveals(h, g, v);
  assert.equal(f.verdict.winner, liar === 'A' ? 'B' : 'A');
  const r = await verifyTranscriptOffline(await h.games.transcript(g.gameId));
  assert.equal(r.ok, true);
  assert.equal(r.summary.end.reason, 'cheat-lie');
});

test('after a proven cheat the game finishes as soon as the honest winner reveals', async () => {
  const h = await harness();
  const g = await friendGame(h, from(LEGAL), from(LEGAL));
  const liar = g.v.turn === 'A' ? 'B' : 'A';
  const honest = liar === 'A' ? 'B' : 'A';
  const v = await drive(h, g, { A: shipsFirst(from(LEGAL), 'B'), B: shipsFirst(from(LEGAL), 'A') }, {
    answer: { [liar]: (vv, cl) => { const a = cl.answerFor(vv); return { ...a, result: a.result === 'miss' ? 'hit' : 'miss', halo: [] }; } },
  });
  assert.equal(v.phase, 'revealing');
  const f = await g.C[honest].reveal();
  assert.equal(f.phase, 'finished');
  assert.deepEqual(f.verdict, { winner: honest, reason: 'cheat-lie' });
  assert.equal(f.boards[liar].status, 'unrevealed');
});

test('cheat: a "sunk" answer that lists a halo cell twice is rejected', async () => {
  const h = await harness();
  const g = await friendGame(h, from(LEGAL), from(LEGAL));
  const cheat = g.v.turn === 'A' ? 'B' : 'A';
  const v = await drive(h, g, { A: shipsFirst(from(LEGAL), 'B'), B: shipsFirst(from(LEGAL), 'A') }, {
    answer: { [cheat]: (vv, cl) => { const a = cl.answerFor(vv); return a.result === 'sunk' && a.halo.length ? { ...a, halo: [...a.halo, a.halo[0]] } : a; } },
  });
  assert.deepEqual([v.over.reason, v.over.cheater], ['cheat-sunk', cheat]);
  assert.match(v.over.detail, /twice/);
});

test('a failed anchor that was in fact mined is adopted, never sent a second time', async () => {
  const h = await harness();
  const { gameId, token } = await h.games.create({ mode: 'bot' });
  const A = await honestClient(h.games, gameId, token, 'A');
  await A.commit();
  await h.anchors.tick(); // sent
  h.anchor.mineBlock(1);
  // pretend the send had reported an error after relaying the transaction
  h.db.prepare("UPDATE anchors SET status = 'failed', next_attempt_at = 0").run();
  await h.anchors.tick(); // must adopt, not re-send
  await h.anchors.tick();
  assert.equal(h.anchor.txCount(), 1);
  assert.equal((await h.games.getView(gameId, token)).phase, 'playing');
});

test('the lock gate "none" (grindable first move) is refused outside the simulated chain', async () => {
  const { readConfig } = await import('../src/config.js');
  assert.equal(readConfig({ TENIZ_ANCHOR: 'zcashjs', TENIZ_LOCK_GATE: 'none' }).lockGate, 'mined');
  assert.equal(readConfig({ TENIZ_ANCHOR: 'sim', TENIZ_LOCK_GATE: 'none' }).lockGate, 'none');
});

test('cheat: a forged opening (flipped cell with the real proof) is caught as a bad proof', async () => {
  const h = await harness();
  const g = await friendGame(h, from(LEGAL), from(LEGAL));
  const cheat = g.v.turn === 'A' ? 'B' : 'A';
  const v = await drive(h, g, { A: shipsFirst(from(LEGAL), 'B'), B: shipsFirst(from(LEGAL), 'A') }, {
    answer: { [cheat]: (vv, cl) => { const a = cl.answerFor(vv); const o = 1 - a.occupied; return { ...a, occupied: o, result: o ? 'hit' : 'miss', halo: [] }; } },
  });
  assert.deepEqual([v.over.reason, v.over.cheater], ['cheat-proof', cheat]);
});

test('cheat: "sunk" without opening the water ring, or on a ship that continues', async () => {
  for (const mode of ['no-halo', 'early']) {
    const h = await harness();
    const g = await friendGame(h, from(LEGAL), from(LEGAL));
    const cheat = g.v.turn === 'A' ? 'B' : 'A';
    const v = await drive(h, g, { A: shipsFirst(from(LEGAL), 'B'), B: shipsFirst(from(LEGAL), 'A') }, {
      answer: {
        [cheat]: (vv, cl) => {
          const a = cl.answerFor(vv);
          if (mode === 'no-halo' && a.result === 'sunk') return { ...a, halo: [] };
          if (mode === 'early' && a.result === 'hit') return { ...a, result: 'sunk', halo: [] };
          return a;
        },
      },
    });
    assert.deepEqual([v.over.reason, v.over.cheater], ['cheat-sunk', cheat], mode);
  }
});

test('cheat: a 5-deck ship is caught as soon as its cells are opened', async () => {
  const h = await harness();
  const bad = from([0, 1, 2, 3, 4, 20, 21, 22, 24, 25, 26, 40, 41, 43, 44, 46, 60, 62, 64, 66]);
  const g = await friendGame(h, bad, from(LEGAL));
  const v = await drive(h, g, { A: waterFirst(from(LEGAL), 'B'), B: shipsFirst(bad, 'A') });
  assert.deepEqual([v.over.reason, v.over.cheater], ['cheat-fleet', 'A']);
  assert.match(v.over.detail, /longer than 4/);
});

test('cheat: an illegal hidden board wins on the grid but loses at the reveal', async () => {
  const h = await harness();
  // A's ships touch at a corner (illegal) but nothing during play proves it before A wins.
  const sneaky = from([0, 1, 2, 3, 20, 21, 22, 24, 25, 26, 40, 41, 43, 44, 46, 47, 60, 62, 64, 75]);
  const g = await friendGame(h, sneaky, from(LEGAL));
  const v = await drive(h, g, { A: shipsFirst(from(LEGAL), 'B'), B: waterFirst(sneaky, 'A') });
  assert.equal(v.over.winner, 'A');
  const f = await finishReveals(h, g, v);
  assert.equal(f.boards.A.status, 'illegal');
  assert.equal(f.boards.A.error, 'touch');
  assert.deepEqual(f.verdict, { winner: 'B', reason: 'winner-illegal' });
  assert.equal((await verifyTranscriptOffline(await h.games.transcript(g.gameId))).ok, true);
});

test('cheat: hiding a sinking ("hit" instead of "sunk") is exposed by the reveal', async () => {
  const h = await harness();
  const g = await friendGame(h, from(LEGAL), from(LEGAL));
  const v = await drive(h, g, { A: shipsFirst(from(LEGAL), 'B'), B: waterFirst(from(LEGAL), 'A') }, {
    answer: { B: (vv, cl) => { const a = cl.answerFor(vv); return a.result === 'sunk' && vv.pending.x === 0 && vv.pending.y === 6 ? { ...a, result: 'hit', halo: [] } : a; } },
  });
  const f = await finishReveals(h, g, v);
  assert.equal(f.boards.B.error, 'concealed-sink');
});

test('timeouts: the player the game waits for forfeits; an unrevealed winner is disqualified', async () => {
  const h = await harness({ TENIZ_TURN_SECONDS: '60', TENIZ_REVEAL_SECONDS: '60' });
  const g = await friendGame(h, from(LEGAL), from(LEGAL));
  const idle = g.v.turn;
  h.clock.advance(61_000);
  await h.games.tick();
  let v = await h.games.getView(g.gameId, g.A.token);
  assert.equal(v.phase, 'revealing');
  assert.deepEqual([v.over.reason, v.over.loser, v.over.winner], ['timeout', idle, idle === 'A' ? 'B' : 'A']);
  // only the loser reveals; the winner stays silent past the reveal clock
  await g.C[idle].reveal();
  h.clock.advance(61_000);
  await h.games.tick();
  v = await h.games.getView(g.gameId, g.A.token);
  assert.equal(v.phase, 'finished');
  assert.deepEqual(v.verdict, { winner: idle, reason: 'winner-unrevealed' });
});

test('placing and locking clocks abandon a game without a result', async () => {
  const h = await harness({ TENIZ_PLACE_MINUTES: '1' });
  const { gameId, token } = await h.games.create({ mode: 'friend' });
  h.clock.advance(61_000);
  await h.games.tick();
  const v = await h.games.getView(gameId, token);
  assert.deepEqual([v.phase, v.abandonReason], ['abandoned', 'not-placed-in-time']);
});

test('resigning ends the game for the other player', async () => {
  const h = await harness();
  const g = await friendGame(h, from(LEGAL), from(LEGAL));
  const v = await h.games.resign(g.gameId, g.B.token);
  assert.deepEqual([v.over.reason, v.over.winner], ['resign', 'A']);
  await assert.rejects(h.games.resign(g.gameId, g.B.token), /already over|game is over/);
});

test('invitations work once; tokens bind seats', async () => {
  const h = await harness();
  const { gameId, token, joinCode } = await h.games.create({ mode: 'friend', nick: 'Alma' });
  await assert.rejects(h.games.join(gameId, { code: 'wrong-code-wrong-code' }), /invalid invitation/);
  const j = await h.games.join(gameId, { code: joinCode, nick: 'Bota' });
  await assert.rejects(h.games.join(gameId, { code: joinCode }), /already been used/);
  assert.equal((await h.games.getView(gameId, token)).you, 'A');
  assert.equal((await h.games.getView(gameId, j.token)).you, 'B');
  assert.equal((await h.games.getView(gameId, null)).you, null);
  await assert.rejects(h.games.commit(gameId, token, { root: 'nothex' }), /64 lowercase hex/);
  await h.games.commit(gameId, token, { root: 'ab'.repeat(32) });
  await assert.rejects(h.games.commit(gameId, token, { root: 'cd'.repeat(32) }), /already committed/);
  await assert.rejects(h.games.getView('0000000000000000', null), /unknown game/);
  await assert.rejects(h.games.create({ mode: 'friend', nick: '<script>' }), /nick may contain/);
});

test('a tampered transcript fails verification', async () => {
  const h = await harness();
  const g = await friendGame(h, from(LEGAL), from(LEGAL));
  const v = await drive(h, g, { A: shipsFirst(from(LEGAL), 'B'), B: firstUnknown('A') });
  await finishReveals(h, g, v);
  const t = await h.games.transcript(g.gameId);
  assert.equal((await verifyTranscriptOffline(t)).ok, true);
  const clone = () => JSON.parse(JSON.stringify(t));
  const a = clone(); a.body.verdict.winner = a.body.verdict.winner === 'A' ? 'B' : 'A';
  assert.equal((await verifyTranscriptOffline(a)).ok, false);
  const b = clone(); const m = b.body.moves[0]; m.result = m.result === 'miss' ? 'hit' : 'miss';
  const rb = await verifyTranscriptOffline(b);
  assert.equal(rb.ok, false);
  const c = clone(); c.body.players.B.root = 'ee'.repeat(32);
  assert.equal((await verifyTranscriptOffline(c)).ok, false);
  const d = clone(); d.body.first = d.body.first === 'A' ? 'B' : 'A';
  assert.equal((await verifyTranscriptOffline(d)).ok, false);
});

test('anchors: a failed broadcast is retried with backoff and the game still starts', async () => {
  const h = await harness({ TENIZ_RETRY_BASE_SECONDS: '10' });
  h.anchor.failNextSends(1);
  const { gameId, token } = await h.games.create({ mode: 'bot' });
  const A = await honestClient(h.games, gameId, token, 'A');
  await A.commit();
  await h.anchors.tick();
  assert.equal((await h.games.getView(gameId, token)).lock.status, 'failed');
  h.clock.advance(11_000);
  await h.mine();
  const v = await h.games.getView(gameId, token);
  assert.equal(v.phase, 'playing');
  assert.equal(v.lock.attempts, 2);
});

test('the bot never shoots a known cell and finishes a game against itself quickly', async () => {
  const { chooseShot } = await import('../src/bot.js');
  const r = seeded(12);
  for (let game = 0; game < 10; game++) {
    const occ = randomFleet(r);
    const known = new Array(100).fill(null);
    let shots = 0;
    const ships = shipsOf(occ);
    while (known.filter((k) => k === 1).length < 20) {
      const { x, y } = chooseShot(known, r);
      const i = idx(x, y);
      assert.equal(known[i], null);
      known[i] = occ[i];
      const ship = ships.find((s) => s.includes(i));
      if (ship && ship.every((c) => known[c] === 1)) for (let c = 0; c < 100; c++) if (occ[c] === 0 && ship.some((s) => Math.abs(xy(s)[0] - xy(c)[0]) <= 1 && Math.abs(xy(s)[1] - xy(c)[1]) <= 1)) known[c] = 0;
      shots++;
    }
    assert.ok(shots < 85, `bot needed ${shots} shots`);
  }
  assert.ok(honestAnswer);
});
