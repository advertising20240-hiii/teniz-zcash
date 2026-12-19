#!/usr/bin/env node
// Teñiz standalone game verifier. Trusts nothing from the Teñiz server: it replays the whole game from
// the transcript (every shot, every Merkle-proved answer, both board reveals, the verdict) and then
// checks both anchors directly against a Zcash lightwalletd server with the anchor wallet's published
// viewing key.
//
//   node --no-warnings scripts/verify-game.js <transcript.json> [options]
//     --ufvk <uviewtest1…>         viewing key to use (default: the one inside the transcript)
//     --expect-fingerprint <hex>   override the pinned published key (src/published-key.js); needs --birthday
//     --birthday <height>          anchor wallet birthday (default: the pinned one)
//     --lightwalletd <url>         default https://testnet.zec.rocks:443
//     --offline                    skip the chain checks
//     --json                       machine-readable output
// Exit codes: 0 verified · 1 does not verify · 2 usage error / not anchored yet · 3 network error
import { readFileSync } from 'node:fs';
import { verifyTranscriptOffline, STATEMENT } from '../public/core.js';
import { verifyChain } from '../src/verify-chain.js';
import { PUBLISHED_ANCHOR } from '../src/published-key.js';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const flag = (name) => argv.includes(name);
const valued = ['--ufvk', '--expect-fingerprint', '--birthday', '--lightwalletd'];
const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && valued.includes(argv[i - 1])));
const json = flag('--json');
if (positional.length < 1 || flag('--help')) {
  console.error('usage: node scripts/verify-game.js <transcript.json> [--ufvk key] [--expect-fingerprint hex --birthday height] [--lightwalletd url] [--offline] [--json]');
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

// 2. Chain. The published key is pinned: a transcript cannot bring its own key or switch the sender check off.
const ufvk = opt('--ufvk') ?? t.anchorKey?.ufvk;
const overridden = opt('--expect-fingerprint') != null;
const expectFingerprint = (opt('--expect-fingerprint') ?? PUBLISHED_ANCHOR.fingerprint).toLowerCase();
// The birthday comes from the pin (or an explicit flag), never from the transcript.
const birthday = opt('--birthday') != null ? Number(opt('--birthday'))
  : expectFingerprint === PUBLISHED_ANCHOR.fingerprint ? PUBLISHED_ANCHOR.birthdayHeight : undefined;
if (overridden && !json) console.log(`  • using --expect-fingerprint ${expectFingerprint} instead of the published ${PUBLISHED_ANCHOR.fingerprint}`);
const url = opt('--lightwalletd') ?? 'https://testnet.zec.rocks:443';
const { chainFacts, scanGameAnchors } = await import('../src/zcash/viewer.js');
const logLine = (s) => { if (!json) console.log(`      ${s}`); };
const chain = {
  async facts({ txid, height }) {
    if (!/^[0-9a-f]{64}$/.test(String(txid))) return { chain: { state: 'notSeen', height: null, confirmations: 0 }, block: null };
    const { chain: c, block } = await chainFacts({ lightwalletdUrl: url, txid, height });
    return { chain: c, block };
  },
  scan: ({ ufvk: k, birthday: bd, gameId }) => scanGameAnchors({ lightwalletdUrl: url, ufvk: k, birthday: bd, gameId, log: logLine }),
};
let r;
try {
  r = await verifyChain({ t, ufvk, expectFingerprint, birthday, chain });
} catch (e) {
  say(false, 'Chain check', `lightwalletd error: ${e.message}`);
  finish(3, 'CANNOT VERIFY ON CHAIN: network error (try again or another --lightwalletd)');
}
for (const c of r.checks) say(c.ok, c.label, c.detail);
if (r.ok) {
  finish(0, `✔ VERIFIED: ${outcome}. Boards locked at testnet block ${b.lock.height}${r.lockTime ? ` (${new Date(r.lockTime * 1000).toISOString()})` : ''}, result sealed at block ${t.resultAnchor.height}.`);
}
finish(1, '✘ NOT VERIFIED ON CHAIN');
