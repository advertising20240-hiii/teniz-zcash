import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness, honestClient } from './helpers.js';
import { verifyTranscriptOffline } from '../public/core.js';
import { compactBlockTime } from '../src/zcash/viewer.js';

const CLI = new URL('../scripts/verify-game.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const run = (...args) => spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { encoding: 'utf8' });
const dir = mkdtempSync(join(tmpdir(), 'teniz-cli-'));

async function simTranscript() {
  const h = await harness();
  const { gameId, token } = await h.games.create({ mode: 'bot', nick: 'Ainur' });
  const A = await honestClient(h.games, gameId, token, 'A');
  await A.commit();
  await h.mine();
  let v = await h.games.getView(gameId, token);
  for (let k = 0; k < 400 && v.phase === 'playing'; k++) {
    if (v.pending?.by === 'B') v = await A.answer(v);
    else { const i = v.known.B.findIndex((x) => x == null); v = await h.games.shoot(gameId, token, { n: v.moves.length, x: i % 10, y: Math.floor(i / 10) }); }
  }
  await A.reveal();
  await h.mine();
  return h.games.transcript(gameId);
}

test('CLI: a demo game replays offline but is refused as an on-chain proof', async () => {
  const t = await simTranscript();
  const f = join(dir, 'sim.json');
  writeFileSync(f, JSON.stringify(t));
  let r = run(f);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /simulated \(demo\) game/);
  assert.match(r.stdout, /✔ Every shot and answer/);
  r = run(f, '--offline');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /VERIFIED OFFLINE/);
  r = run(f, '--offline', '--json');
  const j = JSON.parse(r.stdout);
  assert.equal(j.code, 0);
  assert.ok(j.checks.length >= 10);
  // tamper: flip one answer
  const bad = JSON.parse(JSON.stringify(t));
  const m = bad.body.moves.find((x) => x.result === 'miss');
  m.open.occupied = 1; m.result = 'hit';
  writeFileSync(join(dir, 'bad.json'), JSON.stringify(bad));
  r = run(join(dir, 'bad.json'), '--offline');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /NOT VERIFIED/);
  assert.equal(run().status, 2);
  writeFileSync(join(dir, 'junk.json'), '{"hello":1}');
  assert.equal(run(join(dir, 'junk.json')).status, 2);
});

test('the committed live testnet game replays offline (the chain part is shown in the README)', async () => {
  const f = new URL('../examples/live-game-2d1de389ab0edc20.json', import.meta.url);
  const t = JSON.parse(readFileSync(f, 'utf8'));
  const r = await verifyTranscriptOffline(t);
  assert.equal(r.ok, true);
  assert.equal(t.body.network, 'testnet');
  assert.ok(t.body.lock.height < t.resultAnchor.height);
  const cli = run(f.pathname.replace(/^\/([A-Za-z]:)/, '$1'), '--offline', '--expect-fingerprint', t.anchorKey.fingerprint);
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
});

test('the committed live cheat game proves the lie from the hashes alone', async () => {
  const t = JSON.parse(readFileSync(new URL('../examples/live-cheat-ea2910c68e519ec8.json', import.meta.url), 'utf8'));
  const r = await verifyTranscriptOffline(t);
  assert.equal(r.ok, true);
  assert.deepEqual([r.summary.end.reason, r.summary.end.cheater, r.summary.winner], ['cheat-lie', 'A', 'B']);
});

test('compact block time is read from protobuf field 5', () => {
  // field 1 (varint 7), field 3 (bytes "ab"), field 5 (varint 1797714037)
  const v = 1797714037;
  const varint = (n) => { const out = []; while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128); } out.push(n); return out; };
  const bytes = new Uint8Array([0x08, 7, 0x1a, 2, 97, 98, 0x28, ...varint(v)]);
  assert.equal(compactBlockTime(bytes), v);
});

test('CLI: a transcript with a foreign key, or a missing birthday, is NOT VERIFIED (no network needed)', async () => {
  const t = JSON.parse(readFileSync(new URL('../examples/live-game-2d1de389ab0edc20.json', import.meta.url), 'utf8'));
  t.anchorKey.ufvk = 'uviewtest1forgerkeyforgerkeyforgerkey';
  delete t.anchorKey.birthdayHeight;
  const f = join(dir, 'forged-key.json');
  writeFileSync(f, JSON.stringify(t));
  let r = run(f);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /NOT VERIFIED/);
  // explicitly overriding the pin to the forger's key still fails: the sender cannot be established
  const { keyFingerprint } = await import('../public/core.js');
  r = run(f, '--expect-fingerprint', await keyFingerprint(t.anchorKey.ufvk));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /birthday/);
});
