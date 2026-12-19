// Game service: seats, capability tokens, the phase machine, timeouts, the bot, anchoring and
// transcripts. The rules themselves live in public/core.js (the same reducer the verifier replays).
//
// Phases: placing → locking → playing → revealing → finished        (placing/locking → abandoned)
//   placing   each seat sends only its board ROOT
//   locking   both roots are in; TNZ1:L memo is being anchored (gate 'mined': no shot until it is mined;
//             the lock block's hash then decides who shoots first)
//   playing   shot → the defender's browser opens that cell with a Merkle proof → verified here
//   revealing both seats open their whole board: root, fleet legality and honest "sunk" calls checked
//   finished  verdict; the transcript hash is anchored as TNZ1:R
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { tx } from './db.js';
import { chooseShot } from './bot.js';
import {
  RULES, TRANSCRIPT_VERSION, STATEMENT, isHash, isGameId, other, commitBoard, randomFleet, newPlay,
  applyShot, applyAnswer, applyForfeit, checkReveal, adjudicate, honestAnswer, revealCells,
  lockMemo, resultMemo, firstMover, transcriptHash, RuleError,
} from '../public/core.js';

export class HttpError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}

const sha = (s) => createHash('sha256').update(s).digest('hex');
const BOT_NICK = 'Теңіз боты';

export function cleanNick(v) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string') throw new HttpError(400, 'nick must be a string');
  // Letters, digits, spaces and a little punctuation; no control or bidi characters.
  const n = v.normalize('NFC').replace(/[\p{C}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 24);
  if (!/^[\p{L}\p{N} ._\-']*$/u.test(n)) throw new HttpError(400, 'nick may contain letters, digits, spaces and . _ - \'');
  return n || null;
}

export async function createGameService({ db, anchors, anchor, config, log = () => {}, now = () => Date.now(), rand = () => randomInt(2 ** 32) / 2 ** 32 }) {
  const q = {
    insert: db.prepare(`INSERT INTO games (id, mode, phase, nick_a, nick_b, state, bot_secret, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    get: db.prepare('SELECT * FROM games WHERE id = ?'),
    save: db.prepare('UPDATE games SET phase = ?, nick_a = ?, nick_b = ?, winner = ?, reason = ?, state = ?, updated_at = ?, finished_at = ? WHERE id = ?'),
    active: db.prepare("SELECT id FROM games WHERE phase IN ('placing','locking','playing','revealing')"),
    finished: db.prepare("SELECT * FROM games WHERE phase = 'finished' ORDER BY finished_at DESC LIMIT ?"),
    allFinished: db.prepare("SELECT nick_a, nick_b, winner, mode, state FROM games WHERE phase = 'finished'"),
    counts: db.prepare('SELECT phase, COUNT(*) AS n FROM games GROUP BY phase'),
  };
  const simulated = anchor.kind === 'simulated';
  const locks = new Map(); // gameId -> promise chain (one mutation at a time per game)
  const waiters = new Map(); // gameId -> Set<resolve>
  const botBoards = new Map(); // gameId -> committed board object (cache)

  function withLock(id, fn) {
    const prev = locks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    locks.set(id, tail);
    tail.then(() => { if (locks.get(id) === tail) locks.delete(id); });
    return run;
  }

  function load(id) {
    if (!isGameId(id)) throw new HttpError(404, 'unknown game');
    const row = q.get.get(id);
    if (!row) throw new HttpError(404, 'unknown game');
    return { g: JSON.parse(row.state), row };
  }

  function save(g) {
    g.version++;
    g.updatedAt = now();
    const w = g.verdict ? g.verdict.winner : null;
    q.save.run(g.phase, g.seats.A.nick, g.seats.B.nick, w, g.verdict?.reason ?? g.abandonReason ?? null, JSON.stringify(g), g.updatedAt, g.finishedAt ?? null, g.id);
    const set = waiters.get(g.id);
    if (set) { waiters.delete(g.id); for (const r of set) r(); }
  }

  async function botBoard(id) {
    if (botBoards.has(id)) return botBoards.get(id);
    const row = q.get.get(id);
    const sec = JSON.parse(row.bot_secret);
    const b = await commitBoard(id, 'B', sec.occupancy, sec.salts);
    botBoards.set(id, b);
    if (botBoards.size > 200) botBoards.delete(botBoards.keys().next().value);
    return b;
  }

  // ------------------------------------------------------------------ creation & seats
  async function create({ mode, nick }) {
    if (mode !== 'bot' && mode !== 'friend') throw new HttpError(400, 'mode must be "bot" or "friend"');
    const id = randomBytes(8).toString('hex');
    const token = randomBytes(32).toString('base64url');
    const t = now();
    const g = {
      id, mode, network: anchor.network, rules: RULES, lockGate: config.lockGate, createdAt: t, updatedAt: t, version: 0,
      phase: 'placing', phaseSince: t,
      seats: {
        A: { nick: cleanNick(nick), bot: false, tokenHash: sha(token), root: null, joined: true },
        B: { nick: mode === 'bot' ? BOT_NICK : null, bot: mode === 'bot', tokenHash: null, joinHash: null, root: null, joined: mode === 'bot' },
      },
      lock: null, first: null, play: null, lastActionAt: null,
      reveals: { A: null, B: null }, boards: { A: null, B: null }, verdict: null, finishedAt: null, result: null, abandonReason: null,
    };
    let botSecret = null;
    let joinCode;
    if (mode === 'bot') {
      const b = await commitBoard(id, 'B', randomFleet(rand));
      g.seats.B.root = b.root;
      botSecret = JSON.stringify({ occupancy: b.occupancy, salts: b.salts });
      botBoards.set(id, b);
    } else {
      joinCode = randomBytes(16).toString('base64url');
      g.seats.B.joinHash = sha(joinCode);
    }
    g.version = 1;
    q.insert.run(id, mode, g.phase, g.seats.A.nick, g.seats.B.nick, JSON.stringify(g), botSecret, t, t);
    log('game.created', { game: id, mode });
    return { gameId: id, seat: 'A', token, joinCode };
  }

  function join(id, { code, nick }) {
    return withLock(id, async () => {
      const { g } = load(id);
      if (g.mode !== 'friend') throw new HttpError(409, 'this game is against the bot');
      if (g.seats.B.joined) throw new HttpError(409, 'this invitation has already been used');
      if (typeof code !== 'string' || sha(code) !== g.seats.B.joinHash) throw new HttpError(403, 'invalid invitation');
      if (g.phase !== 'placing') throw new HttpError(409, 'this game is no longer open');
      const token = randomBytes(32).toString('base64url');
      Object.assign(g.seats.B, { tokenHash: sha(token), joinHash: null, joined: true, nick: cleanNick(nick) });
      save(g);
      return { gameId: id, seat: 'B', token };
    });
  }

  /** Seat for a bearer token, or null. Constant-time-ish: compares hashes. */
  function seatOf(g, token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    const h = sha(token);
    for (const p of ['A', 'B']) if (g.seats[p].tokenHash && g.seats[p].tokenHash === h) return p;
    return null;
  }

  function requireSeat(g, token) {
    const seat = seatOf(g, token);
    if (!seat) throw new HttpError(403, 'this link does not hold a seat in the game');
    return seat;
  }

  const rule = (e) => {
    if (e instanceof RuleError) throw new HttpError(409, e.message, { code: e.code });
    throw e;
  };

  // ------------------------------------------------------------------ phase transitions
  async function startPlay(g, beacon) {
    g.first = await firstMover(g.id, g.seats.A.root, g.seats.B.root, beacon);
    g.play = newPlay({ gameId: g.id, roots: { A: g.seats.A.root, B: g.seats.B.root }, first: g.first });
    g.phase = 'playing';
    g.phaseSince = now();
    g.lastActionAt = now();
    log('game.playing', { game: g.id, first: g.first });
  }

  async function lockIfReady(g) {
    if (g.phase !== 'placing' || !g.seats.A.root || !g.seats.B.root) return;
    const memo = lockMemo(g.id, g.seats.A.root, g.seats.B.root);
    const a = anchors.enqueue(g.id, 'lock', memo);
    g.lock = { anchorId: a.id, memo, txid: null, height: null, blockHash: null, blockTime: null };
    g.phase = 'locking';
    g.phaseSince = now();
    if (config.lockGate === 'none') await startPlay(g, '');
  }

  async function toReveal(g) {
    g.phase = 'revealing';
    g.phaseSince = now();
    g.lastActionAt = now();
    log('game.over', { game: g.id, ...g.play.over });
  }

  async function finishIfRevealed(g, force = false) {
    if (g.phase !== 'revealing') return;
    // After a proven cheat the cheater's board cannot change the verdict: finish as soon as the
    // honest winner has revealed (their board still has to be legal).
    const over = g.play.over;
    const decided = over?.cheater && g.reveals[over.winner];
    if (!force && !decided && (!g.reveals.A || !g.reveals.B)) return;
    for (const p of ['A', 'B']) if (!g.boards[p]) g.boards[p] = { status: 'unrevealed', error: null, detail: null };
    g.verdict = adjudicate(g.play.over, g.boards);
    g.phase = 'finished';
    g.finishedAt = now();
    g.phaseSince = now();
    log('game.finished', { game: g.id, winner: g.verdict.winner, reason: g.verdict.reason });
    await queueResult(g);
  }

  async function queueResult(g) {
    if (g.phase !== 'finished' || g.result) return;
    if (!g.lock?.txid || g.lock.height == null) { g.resultWaiting = true; return; }
    const body = transcriptBody(g);
    const hash = await transcriptHash(body);
    const memo = resultMemo(g.id, hash, g.verdict.winner ?? '-');
    const a = anchors.enqueue(g.id, 'result', memo);
    g.result = { anchorId: a.id, memo, hash, txid: null, height: null, blockTime: null };
    g.resultWaiting = false;
  }

  /** Lets the bot act while it is the one being waited for. */
  async function driveBot(g) {
    if (g.mode !== 'bot') return;
    for (let guard = 0; guard < 200; guard++) {
      if (g.phase === 'playing') {
        const s = g.play;
        if (s.pending && s.pending.by === 'A') {
          const b = await botBoard(g.id);
          const ans = honestAnswer(b, s.known.B, s.pending.n, s.pending.x, s.pending.y);
          const m = await applyAnswer(s, 'B', ans);
          m.at = now();
          g.lastActionAt = now();
          if (s.over) { await toReveal(g); continue; }
          continue;
        }
        if (!s.pending && s.turn === 'B') {
          const { x, y } = chooseShot(s.known.A, rand);
          applyShot(s, 'B', { n: s.moves.length, x, y });
          s.pending.at = now();
          g.lastActionAt = now();
        }
        return;
      }
      if (g.phase === 'revealing' && !g.reveals.B) {
        const b = await botBoard(g.id);
        g.reveals.B = revealCells(b);
        g.boards.B = await checkReveal(g.play, 'B', g.reveals.B);
        await finishIfRevealed(g);
        return;
      }
      return;
    }
  }

  // ------------------------------------------------------------------ player actions
  function commit(id, token, { root }) {
    return withLock(id, async () => {
      const { g } = load(id);
      const seat = requireSeat(g, token);
      if (g.phase !== 'placing') throw new HttpError(409, 'boards are already locked');
      if (!isHash(root)) throw new HttpError(400, 'root must be 64 lowercase hex characters');
      if (g.seats[seat].root) throw new HttpError(409, 'your board is already committed');
      g.seats[seat].root = root;
      g.seats[seat].committedAt = now();
      await lockIfReady(g);
      await driveBot(g);
      save(g);
      return view(g, seat);
    });
  }

  function shoot(id, token, { n, x, y }) {
    return withLock(id, async () => {
      const { g } = load(id);
      const seat = requireSeat(g, token);
      if (g.phase !== 'playing') throw new HttpError(409, g.phase === 'locking' ? 'boards are still being locked on Zcash' : 'the game is not in play');
      try { applyShot(g.play, seat, { n, x, y }); } catch (e) { rule(e); }
      g.play.pending.at = now();
      g.lastActionAt = now();
      await driveBot(g);
      save(g);
      return view(g, seat);
    });
  }

  function answer(id, token, ans) {
    return withLock(id, async () => {
      const { g } = load(id);
      const seat = requireSeat(g, token);
      if (g.phase !== 'playing') throw new HttpError(409, 'the game is not in play');
      let m;
      try { m = await applyAnswer(g.play, seat, ans); } catch (e) { rule(e); }
      m.at = now();
      g.lastActionAt = now();
      if (g.play.over) {
        await toReveal(g);
        if (g.play.over.cheater) log('game.cheat', { game: g.id, cheater: g.play.over.cheater, reason: g.play.over.reason });
      }
      await driveBot(g);
      save(g);
      return view(g, seat);
    });
  }

  function reveal(id, token, { cells }) {
    return withLock(id, async () => {
      const { g } = load(id);
      const seat = requireSeat(g, token);
      if (g.phase !== 'revealing') throw new HttpError(409, 'boards are revealed after the last shot');
      if (g.reveals[seat]) throw new HttpError(409, 'your board is already revealed');
      if (!Array.isArray(cells) || cells.length !== 100) throw new HttpError(400, 'cells must list 100 { occupied, salt }');
      const clean = cells.map((c) => ({ occupied: c?.occupied, salt: typeof c?.salt === 'string' ? c.salt : null }));
      g.boards[seat] = await checkReveal(g.play, seat, clean);
      g.reveals[seat] = clean;
      await finishIfRevealed(g);
      await driveBot(g);
      save(g);
      return view(g, seat);
    });
  }

  function resign(id, token) {
    return withLock(id, async () => {
      const { g } = load(id);
      const seat = requireSeat(g, token);
      if (g.phase === 'placing' || g.phase === 'locking') {
        g.phase = 'abandoned'; g.abandonReason = 'resigned-before-play'; g.phaseSince = now();
      } else if (g.phase === 'playing') {
        try { applyForfeit(g.play, seat, 'resign'); } catch (e) { rule(e); }
        g.play.over.at = now();
        await toReveal(g);
        await driveBot(g);
      } else throw new HttpError(409, 'the game is already over');
      save(g);
      return view(g, seat);
    });
  }

  // ------------------------------------------------------------------ clocks & anchors
  function awaiting(g) {
    if (g.phase === 'playing') return g.play.pending ? other(g.play.pending.by) : g.play.turn;
    if (g.phase === 'revealing') return ['A', 'B'].filter((p) => !g.reveals[p]).join('') || null;
    if (g.phase === 'placing') return ['A', 'B'].filter((p) => !g.seats[p].root).join('') || null;
    return null;
  }
  function deadline(g) {
    if (g.phase === 'playing') return g.lastActionAt + config.turnSeconds * 1000;
    if (g.phase === 'revealing') return g.phaseSince + config.revealSeconds * 1000;
    if (g.phase === 'placing') return g.phaseSince + config.placeMinutes * 60_000;
    if (g.phase === 'locking' && config.lockGate === 'mined') return g.phaseSince + config.lockTimeoutMinutes * 60_000;
    return null;
  }

  /** Applies any expired clock. Returns true if the game changed. */
  async function applyClocks(g) {
    const d = deadline(g);
    if (d == null || now() < d) return false;
    if (g.phase === 'playing') {
      const loser = awaiting(g);
      applyForfeit(g.play, loser, 'timeout');
      g.play.over.at = now();
      log('game.timeout', { game: g.id, loser });
      await toReveal(g);
      await driveBot(g);
      return true;
    }
    if (g.phase === 'revealing') { await finishIfRevealed(g, true); return true; }
    if (g.phase === 'placing') { g.phase = 'abandoned'; g.abandonReason = 'not-placed-in-time'; g.phaseSince = now(); return true; }
    if (g.phase === 'locking') { g.phase = 'abandoned'; g.abandonReason = 'anchor-unavailable'; g.phaseSince = now(); return true; }
    return false;
  }

  async function onAnchorMined(a) {
    await withLock(a.gameId, async () => {
      const { g } = load(a.gameId);
      if (a.kind === 'lock' && g.lock && g.lock.anchorId === a.id) {
        Object.assign(g.lock, { txid: a.txid, height: a.minedHeight, blockHash: a.blockHash, blockTime: a.blockTime });
        if (g.phase === 'locking') { await startPlay(g, a.blockHash); await driveBot(g); }
        if (g.resultWaiting) await queueResult(g);
      } else if (a.kind === 'result' && g.result && g.result.anchorId === a.id) {
        Object.assign(g.result, { txid: a.txid, height: a.minedHeight, blockHash: a.blockHash, blockTime: a.blockTime });
      } else return;
      save(g);
    });
  }

  /** Keeps the live view of the in-flight anchor's txid fresh, and runs clocks. */
  async function tick() {
    for (const { id } of q.active.all()) {
      await withLock(id, async () => {
        const { g } = load(id);
        let changed = await applyClocks(g);
        for (const k of ['lock', 'result']) {
          const rec = g[k];
          if (rec && !rec.txid) {
            const a = anchors.get(rec.anchorId);
            if (a?.txid && rec.sentTxid !== a.txid) { rec.sentTxid = a.txid; changed = true; }
          }
        }
        if (changed) save(g);
      });
    }
    // Finished games whose result anchor is in flight: refresh their sent txid too.
    for (const row of q.finished.all(20)) {
      const g = JSON.parse(row.state);
      if (g.result && !g.result.txid) {
        const a = anchors.get(g.result.anchorId);
        if (a?.txid && g.result.sentTxid !== a.txid) await withLock(g.id, async () => { const { g: f } = load(g.id); f.result.sentTxid = a.txid; save(f); });
      }
    }
  }

  // ------------------------------------------------------------------ views & transcripts
  function view(g, seat = null) {
    const s = g.play;
    const anchorView = (rec) => {
      if (!rec) return null;
      const a = anchors.get(rec.anchorId);
      return { memo: rec.memo, txid: rec.txid ?? a?.txid ?? null, height: rec.height ?? null, blockHash: rec.blockHash ?? null, blockTime: rec.blockTime ?? null, status: a?.status ?? 'queued', confirmations: a?.confirmations ?? 0, queueAhead: a?.queueAhead ?? 0, attempts: a?.attempts ?? 0, hash: rec.hash };
    };
    return {
      id: g.id, mode: g.mode, phase: g.phase, version: g.version, network: g.network, simulated, rules: g.rules, lockGate: g.lockGate,
      you: seat,
      players: Object.fromEntries(['A', 'B'].map((p) => [p, { nick: g.seats[p].nick, bot: g.seats[p].bot, joined: g.seats[p].joined, root: g.seats[p].root }])),
      lock: anchorView(g.lock),
      first: g.first,
      turn: s?.turn ?? null,
      pending: s?.pending ?? null,
      known: s?.known ?? null,
      hitsOn: s?.hitsOn ?? null,
      moves: s?.moves ?? [],
      over: s?.over ?? null,
      awaiting: awaiting(g),
      deadline: deadline(g),
      serverTime: now(),
      revealed: { A: !!g.reveals.A, B: !!g.reveals.B },
      reveals: g.phase === 'finished' ? g.reveals : null,
      boards: g.boards,
      verdict: g.verdict,
      result: anchorView(g.result),
      resultWaiting: !!g.resultWaiting,
      abandonReason: g.abandonReason,
      createdAt: g.createdAt,
      finishedAt: g.finishedAt,
    };
  }

  function transcriptBody(g) {
    return {
      teniz: 'game',
      version: TRANSCRIPT_VERSION,
      gameId: g.id,
      network: g.network,
      rules: g.rules,
      lockGate: g.lockGate,
      createdAt: g.createdAt,
      players: Object.fromEntries(['A', 'B'].map((p) => [p, { nick: g.seats[p].nick, bot: g.seats[p].bot, root: g.seats[p].root }])),
      lock: g.lock ? { memo: g.lock.memo, txid: g.lock.txid, height: g.lock.height, blockHash: g.lock.blockHash, blockTime: g.lock.blockTime } : null,
      first: g.first,
      moves: g.play?.moves ?? [],
      end: g.play?.over ?? null,
      reveals: g.reveals,
      boards: g.boards,
      verdict: g.verdict,
      finishedAt: g.finishedAt,
    };
  }

  async function transcript(id) {
    const { g } = load(id);
    if (g.phase !== 'finished') throw new HttpError(409, 'the transcript is available when the game is finished');
    const body = transcriptBody(g);
    return {
      body,
      bodyHash: await transcriptHash(body),
      resultAnchor: g.result?.txid ? { memo: g.result.memo, txid: g.result.txid, height: g.result.height, blockHash: g.result.blockHash, blockTime: g.result.blockTime } : null,
      resultMemo: g.result?.memo ?? null,
      anchorKey: { ...anchors.anchorKey, birthdayHeight: anchor.birthdayHeight ?? null },
      statement: STATEMENT,
      verify: 'node scripts/verify-game.js <this-file.json>  (talks only to a lightwalletd server)',
    };
  }

  async function getView(id, token, after, waitMs = 0) {
    let { g } = load(id);
    const seat = token ? seatOf(g, token) : null;
    if (waitMs > 0 && Number.isInteger(after) && g.version <= after && ['placing', 'locking', 'playing', 'revealing'].includes(g.phase)) {
      await new Promise((resolve) => {
        let set = waiters.get(id);
        if (!set) waiters.set(id, (set = new Set()));
        const done = () => { clearTimeout(timer); set.delete(done); resolve(); };
        const timer = setTimeout(done, waitMs);
        set.add(done);
      });
      ({ g } = load(id));
    }
    return view(g, seat);
  }

  function list(limit = 20) {
    return q.finished.all(Math.min(100, Math.max(1, limit))).map((r) => {
      const g = JSON.parse(r.state);
      return {
        id: g.id, mode: g.mode, players: { A: g.seats.A.nick, B: g.seats.B.nick }, botB: g.seats.B.bot,
        winner: g.verdict?.winner ?? null, reason: g.verdict?.reason ?? null, end: g.play?.over?.reason ?? null,
        moves: g.play?.moves.length ?? 0, finishedAt: g.finishedAt,
        lock: g.lock ? { txid: g.lock.txid, height: g.lock.height } : null,
        result: g.result ? { txid: g.result.txid ?? g.result.sentTxid ?? null, height: g.result.height } : null,
        network: g.network,
      };
    });
  }

  function leaderboard() {
    const t = new Map();
    for (const r of q.allFinished.all()) {
      const g = JSON.parse(r.state);
      for (const p of ['A', 'B']) {
        const nick = g.seats[p].nick;
        if (!nick) continue;
        const key = nick.toLocaleLowerCase();
        const e = t.get(key) ?? { nick, bot: g.seats[p].bot, games: 0, wins: 0, losses: 0, cheats: 0 };
        e.games++;
        if (g.verdict?.winner === p) e.wins++;
        else if (g.verdict?.winner === other(p)) e.losses++;
        if (g.play?.over?.cheater === p || g.boards?.[p]?.status === 'illegal') e.cheats++;
        t.set(key, e);
      }
    }
    return [...t.values()].sort((a, b) => b.wins - a.wins || a.losses - b.losses || b.games - a.games).slice(0, 50);
  }

  const stats = () => Object.fromEntries(q.counts.all().map((r) => [r.phase, r.n]));

  return { create, join, commit, shoot, answer, reveal, resign, getView, transcript, list, leaderboard, stats, tick, onAnchorMined, cleanNick };
}
