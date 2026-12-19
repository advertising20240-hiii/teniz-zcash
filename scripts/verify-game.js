#!/usr/bin/env node
// Teñiz standalone game verifier. Trusts nothing from the Teñiz server: it replays the whole game from
// the transcript (every shot, every Merkle-proved answer, both board reveals, the verdict) and then
// checks both anchors directly against a Zcash lightwalletd server with the anchor wallet's published
// viewing key.
//
//   node --no-warnings scripts/verify-game.js <transcript.json> [options]
//     --ufvk <uviewtest1…>         viewing key to use (default: the one inside the transcript)
//     --expect-fingerprint <hex>   fail unless the key's fingerprint equals this (published in the README)
//     --lightwalletd <url>         default https://testnet.zec.rocks:443
//     --offline                    skip the chain checks
//     --json                       machine-readable output
// Exit codes: 0 verified · 1 does not verify · 2 usage error / not anchored yet · 3 network error
import { readFileSync } from 'node:fs';
import { verifyTranscriptOffline, parseMemo, keyFingerprint, STATEMENT } from '../public/core.js';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const flag = (name) => argv.includes(name);
const valued = ['--ufvk', '--expect-fingerprint', '--lightwalletd'];
const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && valued.includes(argv[i - 1])));
const json = flag('--json');
if (positional.length < 1 || flag('--help')) {
  console.error('usage: node scripts/verify-game.js <transcript.json> [--ufvk key] [--expect-fingerprint hex] [--lightwalletd url] [--offline] [--json]');
  process.exit(2);
}

const checks = [];
const say = (ok, label, detail = '') => {
  checks.push({ ok, label, detail });
  if (!json) console.log(`${ok === true ? '  ✔' : ok === false ? '  ✘' : '  •'} ${label}${detail ? `\n      ${detail}` : ''}`);
};
const finish = (code, verdict) => {
  if (json) console.log(JSON.stringify({ verdict, code, checks }, null, 2));
  else console.log(`\n${verdict}\n\n${STATEMENT}`);
  process.exit(code);
};

let t;
try { t = JSON.parse(readFileSync(positional[0], 'utf8')); } catch (e) { console.error(`cannot read transcript: ${e.message}`); process.exit(2); }
if (t?.body?.teniz !== 'game') { console.error('not a Teñiz transcript'); process.exit(2); }
const b = t.body;
if (!json) console.log(`Teñiz game verifier\n  game:    ${b.gameId} (${b.players.A.nick ?? 'seat A'} vs ${b.players.B.nick ?? 'seat B'})\n  network: ${b.network}\n`);

// 1. Offline: replay everything.
const LABEL = {
  format: 'Transcript format', hash: 'Game record hash', 'lock-memo': 'Lock memo commits to both boards', first: 'Fair first move',
  moves: 'Every shot and answer', end: 'How the game ended', 'board-A': 'Board A revealed and checked', 'board-B': 'Board B revealed and checked',
  verdict: 'Verdict', 'result-memo': 'Result memo seals the record',
};
const off = await verifyTranscriptOffline(t);
for (const c of off.checks) say(c.ok, LABEL[c.id] ?? c.id, c.detail);
if (!off.ok) finish(1, '✘ NOT VERIFIED: the game record is inconsistent');
const outcome = off.summary.winner ? `seat ${off.summary.winner} (${b.players[off.summary.winner].nick ?? 'anonymous'}) won: ${off.summary.reason}` : 'no winner (void)';

if (flag('--offline')) finish(0, `✔ VERIFIED OFFLINE: ${outcome}. Chain checks skipped (--offline${b.network !== 'testnet' ? `; this is a ${b.network} demo game` : ''}).`);
if (b.network !== 'testnet') {
  say(false, 'Network', `this game was anchored on a ${b.network} chain (demo mode); there is nothing on chain to check`);
  finish(1, `✘ NOT VERIFIED ON CHAIN: simulated (demo) game. Offline replay: ${outcome}.`);
}
if (!b.lock?.txid || !t.resultAnchor?.txid) finish(2, '⏳ NOT ANCHORED YET: download the transcript again once both anchors are mined');

// 2. Chain: both memos really are inside mined transactions of the published anchor wallet.
const ufvk = opt('--ufvk') ?? t.anchorKey?.ufvk;
if (!ufvk) finish(2, 'CANNOT VERIFY ON CHAIN: no viewing key (pass --ufvk)');
const fp = await keyFingerprint(ufvk);
const expect = opt('--expect-fingerprint');
if (expect) {
  say(fp === expect.toLowerCase(), 'Viewing key is the published Teñiz anchor key', `fingerprint ${fp}${fp === expect.toLowerCase() ? '' : ` ≠ expected ${expect}`}`);
  if (fp !== expect.toLowerCase()) finish(1, '✘ NOT VERIFIED: anchored by a different wallet than expected');
} else {
  say(null, 'Viewing key', `fingerprint ${fp} (compare with the README or GET /api/anchor-key; pass --expect-fingerprint to enforce)`);
}
const url = opt('--lightwalletd') ?? 'https://testnet.zec.rocks:443';
const { inspectAnchor } = await import('../src/zcash/viewer.js');
const birthday = Number(t.anchorKey?.birthdayHeight) || undefined;

async function checkAnchor(name, a) {
  let r;
  try {
    r = await inspectAnchor({ lightwalletdUrl: url, ufvk, txid: a.txid, height: a.height, scanFrom: birthday, log: (s) => { if (!json) console.log(`      ${s}`); } });
  } catch (e) {
    say(false, `${name}: chain check`, `lightwalletd error: ${e.message}`);
    finish(3, 'CANNOT VERIFY ON CHAIN: network error (try again or another --lightwalletd)');
  }
  const mined = r.chain.state === 'mined' && r.chain.height === a.height;
  say(mined, `${name}: transaction mined on Zcash testnet`, `txid ${a.txid}\n      height ${r.chain.height ?? '-'} (record says ${a.height}), ${r.chain.confirmations} confirmations`);
  const memo = r.memos.includes(a.memo);
  say(memo, `${name}: viewing key decrypts the memo`, memo ? a.memo : `memos seen: ${r.memos.join(', ') || 'none'}`);
  if (r.sentByWallet !== null) say(r.sentByWallet, `${name}: sent by the anchor wallet itself`, r.sentByWallet ? 'the transaction spends the anchor wallet\'s own notes (only its spending key can do that)' : 'this memo was sent TO the wallet by someone else');
  const hashOk = !a.blockHash || r.block?.hash === a.blockHash;
  say(hashOk, `${name}: block`, `${r.block?.hash ?? '?'} at ${r.block?.time ? new Date(r.block.time * 1000).toISOString() : '?'}`);
  return { ok: mined && memo && r.sentByWallet !== false && hashOk, time: r.block?.time };
}

const lockMemo = parseMemo(b.lock.memo);
const lock = await checkAnchor('Lock', { txid: b.lock.txid, height: b.lock.height, memo: b.lock.memo, blockHash: b.lock.blockHash });
const result = await checkAnchor('Result', t.resultAnchor);
const firstAt = b.moves?.[0]?.at;
if (firstAt && lock.time) {
  const after = firstAt > lock.time * 1000;
  say(after ? true : null, 'First shot after the lock block', `first answer recorded ${new Date(firstAt).toISOString()} (server clock), lock block time ${new Date(lock.time * 1000).toISOString()} (miner clock, ±minutes)`);
}
const order = b.lock.height < t.resultAnchor.height;
say(order, 'Boards were locked before the result was sealed', `lock block ${b.lock.height} < result block ${t.resultAnchor.height}`);
if (lock.ok && result.ok && order && lockMemo) {
  finish(0, `✔ VERIFIED: ${outcome}. Boards locked at testnet block ${b.lock.height} (${new Date(lock.time * 1000).toISOString()}), result sealed at block ${t.resultAnchor.height}.`);
}
finish(1, '✘ NOT VERIFIED ON CHAIN');
