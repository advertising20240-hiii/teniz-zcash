import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyChain } from '../src/verify-chain.js';
import { PUBLISHED_ANCHOR } from '../src/published-key.js';
import { keyFingerprint } from '../public/core.js';

const T = JSON.parse(readFileSync(new URL('../examples/live-game-2d1de389ab0edc20.json', import.meta.url), 'utf8'));
const clone = () => JSON.parse(JSON.stringify(T));

/** A fake chain that answers like testnet did for the committed live game, with overridable scan entries. */
function fakeChain(t, { entries } = {}) {
  const blocks = { [t.body.lock.txid]: t.body.lock, [t.resultAnchor.txid]: t.resultAnchor };
  let scans = 0;
  return {
    scans: () => scans,
    async facts({ txid }) {
      const a = blocks[txid];
      return a ? { chain: { state: 'mined', height: a.height, confirmations: 10 }, block: { hash: a.blockHash, time: a.blockTime } } : { chain: { state: 'notSeen', height: null, confirmations: 0 }, block: null };
    },
    async scan() {
      scans++;
      return { tip: 4764000, entries: entries ?? [
        { txid: t.body.lock.txid, height: t.body.lock.height, memo: t.body.lock.memo, sentByWallet: true },
        { txid: t.resultAnchor.txid, height: t.resultAnchor.height, memo: t.resultAnchor.memo, sentByWallet: true },
      ] };
    },
  };
}
const run = (t, chain, over = {}) => verifyChain({ t, ufvk: t.anchorKey.ufvk, expectFingerprint: PUBLISHED_ANCHOR.fingerprint, birthday: PUBLISHED_ANCHOR.birthdayHeight, chain, ...over });

test('the published key is pinned and matches the committed live games', async () => {
  assert.equal(await keyFingerprint(T.anchorKey.ufvk), PUBLISHED_ANCHOR.fingerprint);
  const r = await run(T, fakeChain(T));
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => c.ok === false)));
});

test('a transcript cannot switch the sender check off: no birthday means NOT verified', async () => {
  const t = clone();
  delete t.anchorKey.birthdayHeight;
  const chain = fakeChain(t);
  const r = await run(t, chain, { birthday: undefined });
  assert.equal(r.ok, false);
  assert.equal(chain.scans(), 0);
  assert.match(r.checks.at(-1).label, /birthday/);
});

test('an unknown sender (null) or a memo sent TO the wallet is a failure, never a pass', async () => {
  for (const sentByWallet of [null, false, undefined]) {
    const r = await run(T, fakeChain(T, { entries: [
      { txid: T.body.lock.txid, height: T.body.lock.height, memo: T.body.lock.memo, sentByWallet },
      { txid: T.resultAnchor.txid, height: T.resultAnchor.height, memo: T.resultAnchor.memo, sentByWallet: true },
    ] }));
    assert.equal(r.ok, false, String(sentByWallet));
  }
});

test('a transcript carrying another wallet\'s key fails unless the user overrides the pin', async () => {
  const t = clone();
  t.anchorKey.ufvk = 'uviewtest1forgerkeyforgerkeyforgerkey';
  const r = await run(t, fakeChain(t));
  assert.equal(r.ok, false);
  assert.match(r.checks[0].detail, /expected ee8ecc3c494e795f/);
});

test('exactly one lock and one result memo per game: a re-rolled lock or a second seal fails', async () => {
  const lock = { txid: T.body.lock.txid, height: T.body.lock.height, memo: T.body.lock.memo, sentByWallet: true };
  const result = { txid: T.resultAnchor.txid, height: T.resultAnchor.height, memo: T.resultAnchor.memo, sentByWallet: true };
  const reroll = { txid: 'ab'.repeat(32), height: T.body.lock.height + 1, memo: T.body.lock.memo, sentByWallet: true };
  const reseal = { txid: 'cd'.repeat(32), height: T.resultAnchor.height + 2, memo: T.resultAnchor.memo.replace(/:A$/, ':B'), sentByWallet: true };
  for (const entries of [[lock, reroll, result], [lock, result, reseal], [result], [lock]]) {
    assert.equal((await run(T, fakeChain(T, { entries }))).ok, false);
  }
});

test('games played with the lock gate off never verify on chain', async () => {
  const t = clone();
  t.body.lockGate = 'none';
  assert.equal((await run(t, fakeChain(t))).ok, false);
});
