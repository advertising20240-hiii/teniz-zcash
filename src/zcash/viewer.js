// Independent anchor check with nothing but a lightwalletd server and the PUBLISHED viewing key.
// No Teñiz server, no database, no spending key. Used by scripts/verify-game.js.
// (Adapted from Mör, the sister Build Weekend project.)
//
//  1. Ask lightwalletd whether `txid` is mined, and at which height (public chain data).
//  2. Fetch the compact block at that height: its hash, and its header time.
//  3. Import the UFVK into a throw-away in-memory view-only wallet whose birthday is just before
//     that height, scan up to (and pinned at) that block, and decrypt the transaction's memos.
// Decrypting a memo with the viewing key proves the memo was inside that mined transaction, because
// the note ciphertext is part of the transaction that the block commits to.
import { createLightClient, createWalletClient, resolveBirthday, txId } from '@zcashlabs/zcash.js';
import { CONFIRMATIONS, OBSERVATION, memoText, compactBlockTime, fetchBlock } from './anchorWallet.js';

export { compactBlockTime, fetchBlock };

export class InputError extends Error {}

/** Public chain facts for `txid` from ONE lightwalletd: mined state, height, block hash and time. */
export async function chainFacts({ lightwalletdUrl, txid, height }) {
  const light = await createLightClient(lightwalletdUrl, { network: 'testnet' });
  const tip = await light.getTip();
  const ptx = await light.getTransaction({ txid: txId(txid) }).catch(() => null);
  const inc = ptx?.observation?.inclusion ?? null;
  const chain = {
    state: ptx?.observation?.state ?? 'notSeen',
    height: inc?.height ?? null,
    confirmations: inc?.height != null ? tip.height - inc.height + 1 : 0,
  };
  const h = chain.height ?? height;
  const block = h ? await fetchBlock(light, h) : null;
  return { light, tip, chain, block };
}

/**
 * Independent anchor inspection with the viewing key.
 * `scanFrom` = the anchor wallet's birthday. Scanning from there lets the throw-away wallet see every
 * note the anchor wallet owns, so it can tell whether the anchor transaction SPENT one of them, which
 * only the holder of the spending key can do. Without it (scan from height-1) the memo can still be
 * decrypted, but the sender cannot be established: anyone can send a note with any memo to a
 * published address.
 * @returns {Promise<{ chain, block, memos: string[], sentByWallet: boolean|null, walletHeight, walletTime, scannedFrom }>}
 */
export async function inspectAnchor({ lightwalletdUrl = 'https://testnet.zec.rocks:443', ufvk, txid, height, scanFrom, log = () => {} }) {
  if (typeof ufvk !== 'string' || !/^uviewtest1[0-9a-z]+$/.test(ufvk)) throw new InputError('viewing key is not a testnet UFVK (uviewtest1…)');
  if (typeof txid !== 'string' || !/^[0-9a-f]{64}$/.test(txid)) throw new InputError('txid must be 64 lowercase hex characters');
  const { light, tip, chain, block } = await chainFacts({ lightwalletdUrl, txid, height });
  log(`connected to ${lightwalletdUrl} (tip ${tip.height})`);
  if (!block) return { chain, block: null, memos: [], sentByWallet: null, walletHeight: null, walletTime: null, scannedFrom: null };

  const wallet = await createWalletClient({ network: light.network, light, storage: { kind: 'memory' }, confirmations: CONFIRMATIONS, observation: OBSERVATION });
  try {
    const from = Number.isSafeInteger(scanFrom) && scanFrom > 0 && scanFrom < block.height ? scanFrom : block.height - 1;
    const birthday = await resolveBirthday({ light, firstScanHeight: from });
    let acct;
    try {
      acct = await wallet.accounts.import({ viewingKey: ufvk, birthday, viewOnly: true, name: 'teniz-verifier' });
    } catch (e) {
      throw new InputError(`viewing key rejected by the wallet engine (${e.code ?? e.message})`);
    }
    const t = Date.now();
    try {
      await wallet.sync({ target: { height: block.height, hash: block.hash } });
    } catch (e) {
      log(`pinned sync not supported (${e.code ?? e.message}); scanning to tip`);
      await wallet.sync();
    }
    log(`scanned blocks ${from}–${block.height} with the viewing key in ${Date.now() - t} ms`);
    const tx = await wallet.getTransaction({ txid }).catch(() => null);
    const entry = tx?.accounts?.find((a) => a.accountId === acct.id) ?? null;
    const memos = [...new Set((tx?.outputs ?? []).map((o) => memoText(o.memo)).filter(Boolean))];
    // Sender is only knowable when we scanned from the wallet's birthday (see above); otherwise null.
    const sentByWallet = scanFrom === from ? (entry ? entry.totalSpent > 0n : false) : null;
    return { chain, block, memos, sentByWallet, walletHeight: entry?.minedHeight ?? null, walletTime: entry?.blockTime ?? null, scannedFrom: from };
  } finally {
    await wallet.close();
  }
}

/**
 * Every TNZ1 memo the anchor wallet ever sent or received for `gameId`, found by scanning with the
 * viewing key from the wallet's birthday to the chain tip. Used to require exactly one lock and one
 * result per game: a server that re-sent a lock to re-roll the first-move beacon, or sealed two
 * records, is caught here.
 * @returns {Promise<{ tip: number, entries: { txid, height, memo, sentByWallet }[] }>}
 */
export async function scanGameAnchors({ lightwalletdUrl = 'https://testnet.zec.rocks:443', ufvk, birthday, gameId, log = () => {} }) {
  if (typeof ufvk !== 'string' || !/^uviewtest1[0-9a-z]+$/.test(ufvk)) throw new InputError('viewing key is not a testnet UFVK (uviewtest1…)');
  if (!Number.isSafeInteger(birthday) || birthday <= 0) throw new InputError('anchor wallet birthday is required');
  const light = await createLightClient(lightwalletdUrl, { network: 'testnet' });
  const wallet = await createWalletClient({ network: light.network, light, storage: { kind: 'memory' }, confirmations: CONFIRMATIONS, observation: OBSERVATION });
  try {
    const bd = await resolveBirthday({ light, firstScanHeight: birthday });
    const acct = await wallet.accounts.import({ viewingKey: ufvk, birthday: bd, viewOnly: true, name: 'teniz-uniqueness' });
    const t0 = Date.now();
    const st = await wallet.sync();
    const tip = st?.scan?.tipHeight ?? (await light.getTip()).height;
    log(`scanned the anchor wallet from ${birthday} to ${tip} in ${Date.now() - t0} ms`);
    const entries = [];
    let cursor;
    do {
      const page = await wallet.getHistory({ accountId: acct.id, limit: 100, ...(cursor ? { cursor } : {}) });
      for (const h of page.items) {
        if (h.minedHeight == null) continue;
        const tx = await wallet.getTransaction({ txid: h.txid }).catch(() => null);
        const memos = [...new Set((tx?.outputs ?? []).map((o) => memoText(o.memo)).filter(Boolean))];
        for (const memo of memos) {
          if (!memo.startsWith(`TNZ1:L:${gameId}:`) && !memo.startsWith(`TNZ1:R:${gameId}:`)) continue;
          entries.push({ txid: String(h.txid), height: h.minedHeight, memo, sentByWallet: h.totalSpent > 0n });
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
    return { tip, entries };
  } finally {
    await wallet.close();
  }
}
