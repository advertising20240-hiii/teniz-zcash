// Anchor queue: every game produces two shielded self-sends on Zcash testnet.
//   lock   TNZ1:L:<game>:<rootA>:<rootB>        both boards, before the first shot
//   result TNZ1:R:<game>:<transcriptHash>:<w>   the whole finished game
// All state lives in SQLite and every step is idempotent (adapted from Mör's batch reconciler):
// queued → anchoring → anchored, or → failed → retried with exponential backoff. One transaction is
// in flight at a time because each anchor spends the previous anchor's change. Lock anchors go first.
import { tx } from './db.js';
import { keyFingerprint, isHash } from '../public/core.js';

export function backoffMs(attempts, { baseMs = 30_000, capMs = 15 * 60_000 } = {}) {
  return Math.min(capMs, baseMs * 2 ** Math.max(0, attempts - 1));
}

export async function createAnchorQueue({ db, anchor, config, log = () => {}, now = () => Date.now(), onMined = async () => {} }) {
  const fingerprint = await keyFingerprint(anchor.ufvk);
  const anchorKey = { ufvk: anchor.ufvk, fingerprint };
  const q = {
    insert: db.prepare(`INSERT OR IGNORE INTO anchors (game_id, kind, memo, status, network, created_at, updated_at)
      VALUES (?, ?, ?, 'queued', ?, ?, ?)`),
    byMemo: db.prepare('SELECT * FROM anchors WHERE memo = ?'),
    byId: db.prepare('SELECT * FROM anchors WHERE id = ?'),
    byTxid: db.prepare('SELECT * FROM anchors WHERE txid = ?'),
    inFlight: db.prepare("SELECT * FROM anchors WHERE status = 'anchoring' ORDER BY id"),
    nextQueued: db.prepare("SELECT * FROM anchors WHERE status = 'queued' ORDER BY CASE kind WHEN 'lock' THEN 0 ELSE 1 END, id LIMIT 1"),
    dueRetry: db.prepare("SELECT * FROM anchors WHERE status = 'failed' AND next_attempt_at <= ? ORDER BY CASE kind WHEN 'lock' THEN 0 ELSE 1 END, id LIMIT 1"),
    start: db.prepare("UPDATE anchors SET status = 'anchoring', txid = NULL, expiry_height = NULL, sent_at = ?, attempts = attempts + 1, next_attempt_at = NULL, updated_at = ? WHERE id = ?"),
    setTx: db.prepare('UPDATE anchors SET txid = ?, expiry_height = ?, updated_at = ? WHERE id = ?'),
    fail: db.prepare("UPDATE anchors SET status = 'failed', last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?"),
    anchored: db.prepare("UPDATE anchors SET status = 'anchored', mined_height = ?, block_hash = ?, block_time = ?, last_error = NULL, updated_at = ? WHERE id = ?"),
    recent: db.prepare("SELECT * FROM anchors ORDER BY id DESC LIMIT ?"),
    counts: db.prepare('SELECT status, COUNT(*) AS n FROM anchors GROUP BY status'),
    queueAhead: db.prepare("SELECT COUNT(*) AS n FROM anchors WHERE status IN ('queued','anchoring','failed') AND id < ?"),
  };
  let busy = false;
  let wake = false;

  function publicAnchor(a) {
    if (!a) return null;
    const tip = anchor.tipHeight?.() ?? null;
    return {
      id: a.id, gameId: a.game_id, kind: a.kind, memo: a.memo, status: a.status, network: a.network, txid: a.txid,
      attempts: a.attempts, minedHeight: a.mined_height, blockHash: a.block_hash, blockTime: a.block_time,
      confirmations: a.mined_height != null && tip != null ? Math.max(1, tip - a.mined_height + 1) : 0,
      queueAhead: a.status === 'anchored' ? 0 : q.queueAhead.get(a.id).n,
      lastError: a.status === 'failed' ? a.last_error : null,
      nextAttemptAt: a.status === 'failed' ? a.next_attempt_at : null,
    };
  }

  /** Queues a memo (idempotent: the memo is unique). Returns the anchor row. */
  function enqueue(gameId, kind, memo) {
    const t = now();
    q.insert.run(gameId, kind, memo, anchor.network, t, t);
    wake = true;
    return q.byMemo.get(memo);
  }

  async function send(a, startedAt) {
    try {
      const { txid, expiryHeight } = await anchor.send({ memo: a.memo });
      q.setTx.run(txid, expiryHeight ?? null, now(), a.id);
      log('anchor.sent', { id: a.id, kind: a.kind, game: a.game_id, txid });
    } catch (e) {
      const attempts = q.byId.get(a.id).attempts;
      const msg = String(e?.message ?? e).slice(0, 300);
      q.fail.run(msg, now() + backoffMs(attempts, config.backoff), now(), a.id);
      log('anchor.error', { id: a.id, attempt: attempts, error: msg });
    }
    return startedAt;
  }

  async function reconcile() {
    for (const a of q.inFlight.all()) {
      if (!a.txid) {
        if (now() - (a.sent_at ?? 0) < config.lostSendMs) continue;
        const found = await anchor.findByMemo(a.memo).catch(() => null);
        if (found) { q.setTx.run(found, null, now(), a.id); log('anchor.recovered', { id: a.id, txid: found }); continue; }
        q.fail.run('send interrupted before a txid was recorded', now(), now(), a.id);
        continue;
      }
      const r = await anchor.lookup(a.txid);
      if (r.state === 'mined' && r.confirmations >= config.minConfirmations) {
        if (!r.memos.includes(a.memo)) { q.fail.run('mined transaction does not carry the expected memo', now(), now(), a.id); continue; }
        const blk = await anchor.blockInfo(r.minedHeight).catch(() => null);
        if (!blk?.hash) continue; // try again next tick; the block hash is part of the game record
        q.anchored.run(r.minedHeight, blk.hash, r.blockTime ?? blk.time ?? null, now(), a.id);
        log('anchor.mined', { id: a.id, kind: a.kind, game: a.game_id, height: r.minedHeight });
        try { await onMined(publicAnchor(q.byId.get(a.id))); } catch (e) { log('anchor.onMined.error', { id: a.id, error: String(e?.message ?? e) }); }
        continue;
      }
      const tip = anchor.tipHeight?.();
      const expired = r.state !== 'mined' && (
        (a.expiry_height != null && tip != null && tip > a.expiry_height)
        || (a.expiry_height == null && now() - a.sent_at > config.unminedTimeoutMs));
      if (expired) {
        q.fail.run('transaction expired without being mined', now(), now(), a.id);
        log('anchor.expired', { id: a.id, txid: a.txid });
      }
    }
  }

  /** One pass of the loop. Overlapping calls are skipped. */
  async function tick() {
    if (busy) return { skipped: true };
    busy = true;
    wake = false;
    try {
      await anchor.sync();
      await reconcile();
      if (q.inFlight.all().length > 0) return { inFlight: true };
      const next = q.dueRetry.get(now()) ?? q.nextQueued.get();
      if (!next) return { idle: true };
      // Never anchor the same memo twice: a "failed" send may in fact have been mined (a broadcast
      // error after relay). Adopt that transaction instead of re-sending; a second mined lock would
      // be a second roll of the first-move beacon, and the verifier rejects games with two.
      if (next.attempts > 0) {
        const found = await anchor.findByMemo(next.memo).catch(() => null);
        if (found && (await anchor.lookup(found).catch(() => null))?.state === 'mined') {
          const t0 = now();
          tx(db, () => { q.start.run(t0, t0, next.id); q.setTx.run(found, null, t0, next.id); });
          log('anchor.adopted', { id: next.id, txid: found });
          return { adopted: next.id };
        }
      }
      const t = now();
      tx(db, () => q.start.run(t, t, next.id));
      await send(next, t);
      return { sent: next.id };
    } finally {
      busy = false;
    }
  }

  async function lookupTx(txid) {
    if (!isHash(txid)) return null;
    const row = q.byTxid.get(txid);
    const r = await anchor.lookup(txid);
    if (r.state === 'unknown') return null;
    return { txid, network: anchor.network, kind: row?.kind ?? null, gameId: row?.game_id ?? null, ...r };
  }

  return {
    enqueue, tick, lookupTx, anchorKey,
    get: (id) => publicAnchor(q.byId.get(id)),
    recent: (n = 20) => q.recent.all(Math.min(100, Math.max(1, n))).map(publicAnchor),
    stats: () => Object.fromEntries(q.counts.all().map((r) => [r.status, r.n])),
    isBusy: () => busy,
    wantsWake: () => wake,
  };
}
