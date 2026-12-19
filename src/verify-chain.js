// Chain half of the game verifier, written against an injectable `chain` so the decision logic is
// testable without a network. scripts/verify-game.js supplies the real lightwalletd implementation.
//
// A game verifies on chain only if ALL of these hold:
//   - the viewing key is the pinned one (or the explicitly expected one), and the wallet birthday is
//     known, so the sender of every anchor can be established;
//   - the lock and result transactions are mined at the recorded heights, in the recorded blocks;
//   - scanning the anchor wallet with the viewing key finds EXACTLY ONE lock memo and EXACTLY ONE
//     result memo for this game, they are the recorded ones, and the wallet itself sent both
//     (it spent its own notes). Anything missing or unknown is a failure, never a pass.
import { keyFingerprint, parseMemo } from '../public/core.js';

/**
 * chain.facts({ txid, height }) -> { chain: { state, height, confirmations }, block: { hash, time } | null }
 * chain.scan({ ufvk, birthday, gameId }) -> { tip, entries: [{ txid, height, memo, sentByWallet }] }
 * Returns { ok, checks: [{ ok, label, detail }], lockTime }.
 */
export async function verifyChain({ t, ufvk, expectFingerprint, birthday, chain }) {
  const checks = [];
  const say = (ok, label, detail = '') => { checks.push({ ok, label, detail }); return ok; };
  const done = (extra = {}) => ({ ok: checks.every((c) => c.ok !== false), checks, ...extra });
  const b = t.body;

  if (!ufvk) { say(false, 'Viewing key', 'no viewing key'); return done(); }
  const fp = await keyFingerprint(ufvk);
  if (!say(fp === String(expectFingerprint).toLowerCase(), 'Viewing key is the published Teñiz anchor key',
    `fingerprint ${fp}${fp === String(expectFingerprint).toLowerCase() ? '' : ` ≠ expected ${expectFingerprint}`}`)) return done();
  if (!say(Number.isSafeInteger(birthday) && birthday > 0, 'Anchor wallet birthday known',
    Number.isSafeInteger(birthday) ? `scan from block ${birthday}` : 'unknown: the sender of the anchors cannot be established (pass --birthday)')) return done();
  if (!say(b.lockGate === 'mined', 'Lock gate', b.lockGate === 'mined'
    ? 'play could not start before the lock was mined; its block hash picked the first player'
    : `lock gate "${b.lockGate}": the first move was not decided by the chain (demo/test setting)`)) return done();

  let lockTime = null;
  for (const [name, a] of [['Lock', { txid: b.lock?.txid, height: b.lock?.height, blockHash: b.lock?.blockHash }], ['Result', t.resultAnchor ?? {}]]) {
    const f = await chain.facts({ txid: a.txid, height: a.height });
    say(f.chain.state === 'mined' && f.chain.height === a.height, `${name}: transaction mined on Zcash testnet`,
      `txid ${a.txid}\n      height ${f.chain.height ?? '-'} (record says ${a.height}), ${f.chain.confirmations} confirmations`);
    say(!!f.block && f.block.hash === a.blockHash, `${name}: block`, `${f.block?.hash ?? '?'}${f.block?.time ? ` at ${new Date(f.block.time * 1000).toISOString()}` : ''}`);
    if (name === 'Lock') lockTime = f.block?.time ?? null;
  }

  const { entries } = await chain.scan({ ufvk, birthday, gameId: b.gameId });
  for (const [kind, name, rec] of [['lock', 'Lock', { txid: b.lock?.txid, memo: b.lock?.memo }], ['result', 'Result', t.resultAnchor ?? {}]]) {
    const mine = entries.filter((e) => parseMemo(e.memo)?.kind === kind);
    const one = mine.length === 1 && mine[0].txid === rec.txid && mine[0].memo === rec.memo;
    say(one, `${name}: the only ${kind} memo for this game`, one
      ? `viewing key decrypts ${rec.memo.slice(0, 40)}…`
      : `found ${mine.length} ${kind} memo(s) for this game${mine.length ? `: ${mine.map((e) => `${e.txid.slice(0, 12)}…@${e.height}`).join(', ')}` : ''}`);
    say(one && mine[0].sentByWallet === true, `${name}: sent by the anchor wallet itself`, one && mine[0].sentByWallet
      ? 'the transaction spends the anchor wallet\'s own notes (only its spending key can do that)'
      : 'not established: the memo may have been sent TO the published address by someone else');
  }

  const firstAt = b.moves?.[0]?.at;
  if (firstAt && lockTime) {
    // Block times may run ahead of real time by up to 90 minutes under consensus rules.
    const ok = firstAt >= lockTime * 1000 - 90 * 60_000;
    say(ok, 'First shot after the lock block', `first answer ${new Date(firstAt).toISOString()} (server clock), lock block ${new Date(lockTime * 1000).toISOString()} (miner clock)`);
  }
  say(b.lock?.height < t.resultAnchor?.height, 'Boards were locked before the result was sealed', `lock block ${b.lock?.height} < result block ${t.resultAnchor?.height}`);
  return done({ lockTime });
}
