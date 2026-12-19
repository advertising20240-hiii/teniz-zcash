// Simulated anchor with the same interface as anchorWallet.js. In-memory, no network.
// Used by tests and by `npm run demo` so judges can try Teñiz without a wallet. (Adapted from Mör.) Everything it
// produces is labelled "simulated" (network: 'simulated'), and the standalone verifier refuses it.
import { randomBytes } from 'node:crypto';

export function createSimAnchor({ blockSeconds = 5, startHeight = 3_000_000, failNext = 0, now = () => Date.now() } = {}) {
  let tip = startHeight;
  let lastBlockAt = now();
  const txs = new Map(); // txid -> { memo, minedHeight, blockTime, sentAt }
  let failures = failNext;
  const salt = randomBytes(8).toString('hex');

  const advance = () => {
    if (blockSeconds <= 0) return;
    const n = Math.floor((now() - lastBlockAt) / (blockSeconds * 1000));
    if (n > 0) { tip += n; lastBlockAt += n * blockSeconds * 1000; }
  };
  const mineDue = () => {
    for (const t of txs.values()) {
      if (t.minedHeight == null && !t.dropped && tip > t.sentHeight) {
        t.minedHeight = t.sentHeight + 1;
        t.blockTime = Math.floor(now() / 1000);
      }
    }
  };

  const sim = {
    kind: 'simulated',
    network: 'simulated',
    address: 'utest1-simulated-anchor-address',
    ufvk: 'uviewtest1simulated0anchor0key0not0on0chain',
    birthdayHeight: startHeight,

    async sync() { advance(); mineDue(); return { tipHeight: tip, scannedHeight: tip }; },
    async balance() { return { spendableZat: 100_000_000n, totalZat: 100_000_000n }; },

    async send({ memo }) {
      if (failures > 0) { failures--; throw new Error('simulated broadcast failure'); }
      const txid = randomBytes(32).toString('hex');
      txs.set(txid, { memo, minedHeight: null, blockTime: null, sentHeight: tip, dropped: false });
      return { txid, expiryHeight: tip + 40 };
    },

    async lookup(txid) {
      advance(); mineDue();
      const t = txs.get(txid);
      if (!t || t.dropped) return { state: 'unknown', minedHeight: null, blockTime: null, confirmations: 0, memos: [] };
      return {
        sentByUs: !t.foreign,
        state: t.minedHeight == null ? 'pending' : 'mined',
        minedHeight: t.minedHeight,
        blockTime: t.blockTime,
        confirmations: t.minedHeight == null ? 0 : tip - t.minedHeight + 1,
        memos: [t.memo],
      };
    },

    async findByMemo(memo) {
      for (const [txid, t] of txs) if (t.memo === memo && !t.dropped && !t.foreign) return txid;
      return null;
    },

    /** Deterministic fake block hash (clearly not a real one: it starts with "51m"). */
    async blockInfo(height) {
      const { createHash } = await import('node:crypto');
      const t = [...txs.values()].find((x) => x.minedHeight === height);
      return { height, hash: '51m' + createHash('sha256').update(`sim-block-${height}-${salt}`).digest('hex').slice(3), time: t?.blockTime ?? Math.floor(now() / 1000) };
    },

    tipHeight: () => tip,

    // --- test controls ---
    mineBlock(n = 1) { tip += n; mineDue(); return tip; },
    dropTx(txid) { const t = txs.get(txid); if (t) t.dropped = true; },
    failNextSends(n) { failures = n; },
    /** A third party sends a note with `memo` TO the anchor address (it cannot spend our notes). */
    plantForeign(memo) { const txid = randomBytes(32).toString('hex'); txs.set(txid, { memo, minedHeight: null, blockTime: null, sentHeight: tip, dropped: false, foreign: true }); return txid; },
    txCount: () => txs.size,

    async close() {},
  };
  return sim;
}
