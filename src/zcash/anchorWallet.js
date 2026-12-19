// Real Zcash testnet anchor wallet built on @zcashlabs/zcash.js 2.0.1.
//
// Teñiz's anchor wallet is a dedicated, low-balance testnet hot wallet. Its only job is to send a
// shielded transaction to its own address whose memo locks a game's two board roots
// (`TNZ1:L:…`) or seals its final transcript hash (`TNZ1:R:…`)
// (the "memo stones" pattern, https://appliedzcash.com/patterns/memo-stones/).
// Adapted from Mör (sister Build Weekend project); added: blockInfo() for the lock block's hash.
//
// The spending mnemonic is read from `.anchor-wallet.env` (gitignored) by server.js and handed
// to this module; it is kept only in memory. Storage is in-memory too: on start the wallet
// rescans from its birthday (a few seconds near the tip), so no spending material reaches disk.
//
// Interface (same as simAnchor.js):
//   createAnchorWallet({ lightwalletdUrl, mnemonic, birthdayHeight, log })
//   w.kind, w.address, w.ufvk
//   await w.sync()                -> { tipHeight, scannedHeight }
//   await w.balance()             -> { spendableZat, totalZat }
//   await w.send({ memo })        -> { txid, expiryHeight }
//   await w.findByMemo(memo)      -> txid | null   (crash recovery)
//   await w.lookup(txid)          -> { state: 'mined'|'pending'|'unknown', minedHeight, blockTime, confirmations, memos[] }
//   await w.blockInfo(height)     -> { height, hash, time } (compact block header; hash is the fair-coin beacon)
//   await w.close()
import { createLightClient, createWalletClient, resolveBirthday, accountIndex, viewing } from '@zcashlabs/zcash.js';

export const CONFIRMATIONS = { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: false };
export const OBSERVATION = { pollIntervalMs: 5000, maxBufferedUpdates: 16 };
// Shielded-only UA: Sapling + Orchard-encoded (Ironwood after NU8) receivers, no transparent.
export const SHIELDED_UA = { format: 'unified', transparent: 'omit', sapling: 'require', ironwood: 'require' };
const EXPIRY_BLOCKS = 40;
// Value moved by each anchor transaction. It goes back to the same wallet; only the fee is spent.
export const ANCHOR_AMOUNT_ZAT = 10_000n;

const POLICY = {
  spendPools: ['ironwood', 'sapling'], transparent: 'disallow', changePool: 'ironwood', feeRule: 'zip317-standard',
  confirmations: CONFIRMATIONS, expiry: { kind: 'offset', blocks: EXPIRY_BLOCKS }, lockExpiryBlocks: EXPIRY_BLOCKS,
  shieldingThreshold: 100000n, freshness: { mode: 'catch-up', maxLagBlocks: 2, timeoutMs: 120000 },
};

/** Minimal protobuf read of CompactBlock.time (field 5, varint). Returns unix seconds or null. */
export function compactBlockTime(encoded) {
  const b = encoded instanceof Uint8Array ? encoded : new Uint8Array(encoded);
  let i = 0;
  const varint = () => {
    let x = 0n, shift = 0n;
    for (;;) {
      if (i >= b.length) throw new Error('truncated varint');
      const byte = b[i++];
      x |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return x;
      shift += 7n;
      if (shift > 70n) throw new Error('varint too long');
    }
  };
  while (i < b.length) {
    const key = Number(varint());
    const field = key >> 3, wire = key & 7;
    if (wire === 0) { const v = varint(); if (field === 5) return Number(v); }
    else if (wire === 2) { const len = Number(varint()); i += len; }
    else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else throw new Error(`unsupported wire type ${wire}`);
  }
  return null;
}

/** Hash and header time of the block at `height`, from lightwalletd's compact block stream. */
export async function fetchBlock(light, height) {
  for await (const blk of light.streamCompactBlocks({ fromHeight: height, toHeight: height })) {
    return { height: blk.point.height, hash: String(blk.point.hash), time: compactBlockTime(blk.encoded) };
  }
  return null;
}

export function memoText(memo) {
  if (!memo || memo.kind !== 'text') return null;
  return memo.text.replace(/\0+$/, '');
}

/** Opens an in-memory wallet for `mnemonic`; returns { wallet, account, signer, light, ufvk, address }. */
export async function openSpendingWallet({ lightwalletdUrl, mnemonic, birthdayHeight }) {
  const light = await createLightClient(lightwalletdUrl, { network: 'testnet' });
  const wallet = await createWalletClient({
    network: light.network, light, broadcaster: light, storage: { kind: 'memory' },
    confirmations: CONFIRMATIONS, observation: OBSERVATION, transactionPolicy: POLICY,
  });
  const bh = birthdayHeight ?? (await light.getTip()).height - 1;
  const birthday = await resolveBirthday({ light, firstScanHeight: Number(bh) });
  const { account, signer } = await wallet.accounts.import({
    mnemonic: new TextEncoder().encode(mnemonic.trim()), accountIndex: accountIndex(0), birthday, name: 'teniz-anchor',
  });
  const desc = await signer.getAccount({ network: light.network, selector: { kind: 'derived', accountIndex: accountIndex(0) } });
  const ufvk = await viewing.export({ account: desc, format: 'ufvk', acknowledge: 'discloses-viewing-authority' });
  const address = (await wallet.addresses.current({ accountId: account.id, request: SHIELDED_UA }))
    ?? (await wallet.addresses.next({ accountId: account.id, request: SHIELDED_UA })).address;
  return { light, wallet, account, signer, ufvk, address, birthdayHeight: birthday.firstScanHeight };
}

/** Reads the mined state and text memos of one of the wallet's own transactions. */
export async function lookupOwnTx(wallet, txid, tipHeight) {
  const tx = await wallet.getTransaction({ txid: String(txid) }).catch(() => null);
  if (!tx) return { sentByUs: false, state: 'unknown', minedHeight: null, blockTime: null, confirmations: 0, memos: [] };
  const entry = tx.accounts?.[0] ?? null;
  const minedHeight = entry?.minedHeight ?? null;
  const memos = [...new Set((tx.outputs ?? []).map((o) => memoText(o.memo)).filter(Boolean))];
  return {
    // True only if the transaction spends a note this wallet owns, i.e. it was SENT by this wallet.
    // (A third party can send a note with any memo TO our public address, but cannot spend our notes.)
    sentByUs: entry ? entry.totalSpent > 0n : false,
    state: minedHeight == null ? 'pending' : 'mined',
    minedHeight,
    blockTime: entry?.blockTime ?? null,
    confirmations: minedHeight == null || tipHeight == null ? 0 : Math.max(0, tipHeight - minedHeight + 1),
    memos,
  };
}

export async function createAnchorWallet({ lightwalletdUrl = 'https://testnet.zec.rocks:443', mnemonic, birthdayHeight, log = () => {} } = {}) {
  if (!mnemonic) throw new Error('createAnchorWallet: mnemonic is required (.anchor-wallet.env)');
  const { light, wallet, account, signer, ufvk, address, birthdayHeight: bh } = await openSpendingWallet({ lightwalletdUrl, mnemonic, birthdayHeight });
  log(`anchor wallet opened (birthday ${bh})`);
  let tip = null;
  let syncing = null;
  let sendQueue = Promise.resolve();

  const w = {
    kind: 'zcash-testnet',
    network: 'testnet',
    address,
    ufvk,
    birthdayHeight: bh,

    sync() {
      if (!syncing) {
        syncing = (async () => {
          try {
            const st = await wallet.sync();
            if (st.lastError) throw Object.assign(new Error(st.lastError.message), st.lastError);
            tip = st.scan.tipHeight ?? st.target?.height ?? tip;
            return { tipHeight: tip, scannedHeight: st.scan.fullyScannedHeight };
          } finally {
            syncing = null;
          }
        })();
      }
      return syncing;
    },

    async balance() {
      const b = await wallet.getBalance({ accountId: account.id });
      const a = b.amounts;
      if (!a) return { spendableZat: 0n, totalZat: 0n };
      const spendable = a.ironwood?.spendable ?? 0n;
      const saplingSpendable = a.sapling?.spendable ?? 0n;
      return { spendableZat: spendable > saplingSpendable ? spendable : saplingSpendable, totalZat: a.total };
    },

    /**
     * Builds, proves (≈20 s) and broadcasts a self-send carrying `memo`. One send at a time:
     * the next anchor usually spends the previous anchor's change.
     * zcash.js may hand the transaction to lightwalletd inside send(); a crash in that window is
     * recovered by findByMemo(), because the memo names the batch.
     */
    send({ memo }) {
      const job = sendQueue.then(async () => {
        await w.sync();
        const pending = await wallet.send({ accountId: account.id, to: address, amount: ANCHOR_AMOUNT_ZAT, memo: { text: memo }, signer });
        let st = await pending.snapshot();
        const txid = st.steps?.[0]?.txid;
        if (!txid) throw new Error(`anchor build produced no txid (phase ${st.phase})`);
        st = await pending.broadcast();
        if (st.phase === 'needsAttention' || st.phase === 'abandoned') throw new Error(`broadcast ${st.phase}`);
        return { txid: String(txid), expiryHeight: st.steps?.[0]?.expiry?.height ?? null };
      });
      sendQueue = job.catch(() => {});
      return job;
    },

    /** Txid of one of our own transactions that carries exactly `memo`, or null. */
    async findByMemo(memo) {
      let cursor;
      do {
        const page = await wallet.getHistory({ accountId: account.id, limit: 100, ...(cursor ? { cursor } : {}) });
        for (const h of page.items) {
          // Only adopt transactions this wallet SENT: the memo of an in-flight batch is public, so a
          // third party could plant a note with the same memo at our address.
          if (h.totalSpent <= 0n) continue;
          const r = await lookupOwnTx(wallet, h.txid, tip);
          if (r.memos.includes(memo)) return String(h.txid);
        }
        cursor = page.nextCursor;
      } while (cursor);
      return null;
    },

    async lookup(txid) {
      return lookupOwnTx(wallet, txid, tip);
    },

    async blockInfo(height) {
      return fetchBlock(light, height);
    },

    tipHeight: () => tip,

    async close() {
      signer[Symbol.dispose]?.();
      await wallet.close();
    },
  };
  return w;
}
