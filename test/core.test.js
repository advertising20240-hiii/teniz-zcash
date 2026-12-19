import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as core from '../public/core.js';
import { seeded } from './helpers.js';

const G = '0123456789abcdef';
const salt = (k) => createHash('sha256').update(`salt-${k}`).digest('hex');

test('cell commitment = SHA-256 of the fixed-length encoding (matches node:crypto)', async () => {
  const s = salt(1);
  const expect = createHash('sha256').update(Buffer.concat([
    Buffer.from('teniz/cell/v1\0'), Buffer.from(G, 'hex'), Buffer.from([65, 3, 7, 1]), Buffer.from(s, 'hex'),
  ])).digest('hex');
  assert.equal(await core.cellCommitment(G, 'A', 3, 7, 1, s), expect);
  // every field is bound
  const base = await core.cellCommitment(G, 'A', 3, 7, 1, s);
  for (const c of [
    core.cellCommitment('fedcba9876543210', 'A', 3, 7, 1, s), core.cellCommitment(G, 'B', 3, 7, 1, s),
    core.cellCommitment(G, 'A', 7, 3, 1, s), core.cellCommitment(G, 'A', 3, 7, 0, s), core.cellCommitment(G, 'A', 3, 7, 1, salt(2)),
  ]) assert.notEqual(await c, base);
  await assert.rejects(core.cellCommitment(G, 'C', 0, 0, 0, s));
  await assert.rejects(core.cellCommitment(G, 'A', 10, 0, 0, s));
  await assert.rejects(core.cellCommitment(G, 'A', 0, 0, 2, s));
  await assert.rejects(core.cellCommitment(G, 'A', 0, 0, 0, 'zz'));
});

test('every one of the 100 cells opens against the root, with the expected path shape', async () => {
  const b = await core.commitBoard(G, 'A', core.randomFleet(seeded(3)));
  for (let i = 0; i < 100; i++) {
    const [x, y] = core.xy(i);
    const o = core.openCell(b, x, y);
    assert.deepEqual(o.proof.map((p) => p.side), core.expectedSides(i));
    assert.equal(await core.verifyCell(G, 'A', b.root, o), true, `cell ${i}`);
  }
});

test('forged openings are rejected', async () => {
  const b = await core.commitBoard(G, 'A', core.randomFleet(seeded(4)));
  const o = core.openCell(b, 4, 5);
  const bad = [
    { ...o, occupied: 1 - o.occupied },
    { ...o, salt: salt(9) },
    { ...o, x: 5 }, // a valid proof for another cell
    { ...o, proof: o.proof.slice(1) },
    { ...o, proof: [...o.proof, o.proof[0]] },
    { ...o, proof: o.proof.map((p, k) => (k === 2 ? { ...p, hash: p.hash.replace(/^./, (c) => (c === '0' ? '1' : '0')) } : p)) },
    { ...o, proof: o.proof.map((p, k) => (k === 0 ? { ...p, side: p.side === 'left' ? 'right' : 'left' } : p)) },
    { ...o, proof: 'nope' },
    { ...o, proof: [{ side: 'up', hash: 'x' }] },
  ];
  for (const c of bad) assert.equal(await core.verifyCell(G, 'A', b.root, c), false);
  assert.equal(await core.verifyCell(G, 'B', b.root, o), false, 'seat is bound');
  assert.equal(await core.verifyCell('fedcba9876543210', 'A', b.root, o), false, 'game is bound');
});

test('the same board gets an unlinkable root each time (fresh salts)', async () => {
  const occ = core.randomFleet(seeded(5));
  const a = await core.commitBoard(G, 'A', occ), b = await core.commitBoard(G, 'A', occ);
  assert.notEqual(a.root, b.root);
});

test('fleet rules: random fleets are legal; each kind of illegal board is caught', () => {
  const r = seeded(6);
  for (let k = 0; k < 60; k++) assert.deepEqual(core.checkFleet(core.randomFleet(r)), { ok: true, error: null });
  const from = (cells) => { const o = new Array(100).fill(0); for (const c of cells) o[c] = 1; return o; };
  const legal = [0, 1, 2, 3, 20, 21, 22, 24, 25, 26, 40, 41, 43, 44, 46, 47, 60, 62, 64, 66];
  assert.equal(core.checkFleet(from(legal)).ok, true);
  assert.equal(core.checkFleet(from(legal.slice(1))).error, 'count');
  assert.equal(core.checkFleet(from([...legal.filter((c) => c !== 66), 11])).error, 'shape'); // 0-3 + 11: not a line... (11 touches 1)
  assert.equal(core.checkFleet(from([...legal.filter((c) => c !== 66), 77, 88].filter((c) => c !== 64))).error, 'touch');
  assert.equal(core.checkFleet(from([...legal.filter((c) => ![60, 62].includes(c)), 4, 80])).ok, false); // a 5-deck ship
  assert.equal(core.checkFleet(from([0, 1, 2, 3, 20, 21, 22, 24, 25, 26, 40, 41, 43, 44, 46, 47, 60, 61, 64, 66])).error, 'composition');
  assert.equal(core.checkFleet('x').ok, false);
});

test('partial boards: impossible fleets are detected as soon as the opened cells prove it', () => {
  const k = () => new Array(100).fill(null);
  const a = k(); [0, 1, 2, 3, 4].forEach((i) => { a[i] = 1; });
  assert.match(core.partialViolation(a), /longer than 4/);
  const b = k(); b[0] = 1; b[11] = 1;
  assert.match(core.partialViolation(b), /diagonally/);
  const c = k().fill(0); for (let i = 0; i < 19; i++) c[i * 5] = null;
  assert.match(core.partialViolation(c), /fewer than 20/);
  const d = k(); [0, 2, 4, 6, 8].forEach((i) => { d[i] = 1; }); for (const i of [1, 3, 5, 7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]) d[i] = 0;
  assert.match(core.partialViolation(d), /too many ships of length 1/);
  assert.equal(core.partialViolation(k()), null);
});

test('honest answers: miss, hit, and sunk with the exact water ring', async () => {
  const occ = new Array(100).fill(0);
  [0, 1, 2, 3].forEach((i) => { occ[i] = 1; });
  const b = await core.commitBoard(G, 'A', [...occ.slice(0, 99), 0].map((v, i) => (i === 99 ? 0 : v)));
  const known = new Array(100).fill(null);
  assert.equal(core.honestAnswer(b, known, 0, 5, 5).result, 'miss');
  assert.equal(core.honestAnswer(b, known, 0, 0, 0).result, 'hit');
  known[0] = known[1] = known[2] = 1;
  const s = core.honestAnswer(b, known, 0, 3, 0);
  assert.equal(s.result, 'sunk');
  assert.deepEqual(s.halo.map((h) => core.idx(h.x, h.y)).sort((x, y) => x - y), [4, 10, 11, 12, 13, 14]);
});

test('memos: round trip, length and malformed input', () => {
  const r = 'ab'.repeat(32), h = 'cd'.repeat(32);
  const L = core.lockMemo(G, r, h);
  assert.deepEqual(core.parseMemo(L), { kind: 'lock', gameId: G, rootA: r, rootB: h });
  assert.ok(new TextEncoder().encode(L).length < 512);
  const R = core.resultMemo(G, h, 'B');
  assert.deepEqual(core.parseMemo(R), { kind: 'result', gameId: G, transcriptHash: h, winner: 'B' });
  assert.equal(core.parseMemo(core.resultMemo(G, h, '-')).winner, '-');
  assert.equal(core.parseMemo(`${L}\0\0`).kind, 'lock');
  for (const m of [null, '', 'TNZ1:L:', L.toUpperCase(), L + 'a', L.replace(':L:', ':X:'), R.replace(/B$/, 'C'), 'MOR1:' + r + ':1']) assert.equal(core.parseMemo(m), null);
  assert.throws(() => core.lockMemo('xyz', r, h));
  assert.throws(() => core.resultMemo(G, h, 'Z'));
});

test('canonical JSON is key-order independent; first mover depends on the block hash', async () => {
  assert.equal(core.canonicalJson({ b: 1, a: [1, { d: 2, c: null }] }), core.canonicalJson({ a: [1, { c: null, d: 2 }], b: 1 }));
  assert.equal(await core.transcriptHash({ x: 1, y: 2 }), await core.transcriptHash({ y: 2, x: 1 }));
  const r = 'ab'.repeat(32), h = 'cd'.repeat(32);
  const seen = new Set();
  for (let k = 0; k < 16; k++) seen.add(await core.firstMover(G, r, h, `block-${k}`));
  assert.deepEqual([...seen].sort(), ['A', 'B']);
  assert.equal(await core.firstMover(G, r, h, 'x'), await core.firstMover(G, r, h, 'x'));
});

test('adjudication: the provisional winner must show a legal board', () => {
  const legal = { status: 'legal' }, illegal = { status: 'illegal' }, none = { status: 'unrevealed' };
  const over = { winner: 'A', reason: 'fleet-sunk' };
  assert.deepEqual(core.adjudicate(over, { A: legal, B: legal }), { winner: 'A', reason: 'fleet-sunk' });
  assert.deepEqual(core.adjudicate(over, { A: illegal, B: legal }), { winner: 'B', reason: 'winner-illegal' });
  assert.deepEqual(core.adjudicate(over, { A: none, B: legal }), { winner: 'B', reason: 'winner-unrevealed' });
  assert.deepEqual(core.adjudicate(over, { A: illegal, B: illegal }), { winner: null, reason: 'void' });
  assert.deepEqual(core.adjudicate({ winner: 'A', reason: 'cheat-lie', cheater: 'B' }, { A: illegal, B: legal }), { winner: null, reason: 'void' });
});

test('every UI string exists in kk, ru and en, including the localized check details', async () => {
  const { STRINGS, LANGS } = await import('../public/i18n.js');
  const keys = (l) => Object.keys(STRINGS[l]).sort();
  for (const l of LANGS) assert.deepEqual(keys(l), keys('en'), `${l} has the same keys as en`);
  for (const k of ['blame.sep', 'chkd.format', 'chkd.hash', 'chkd.lock-memo', 'chkd.first', 'chkd.firstRoots', 'chkd.moves', 'chkd.endProven', 'chkd.endAttested', 'chkd.boardLegal', 'chkd.result-memo']) {
    for (const l of LANGS) assert.ok(STRINGS[l][k], `${l}:${k}`);
  }
  assert.ok(!/a player/i.test(STRINGS.en['reason.cheat-lie']), 'fault reasons are subjectless so the UI can name the player');
});
