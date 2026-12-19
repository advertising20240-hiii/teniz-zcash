// Teñiz core: board commitments, Merkle proofs, fleet rules, the game reducer, memos and transcripts.
// ONE file, used unchanged by the browser (public/), the server (src/) and the standalone verifier
// (scripts/verify-game.js). It depends only on WebCrypto (`globalThis.crypto.subtle`).
//
// Cell commitment  c_i  = SHA-256( "teniz/cell/v1" ‖ 0x00 ‖ gameId[8] ‖ player[1] ‖ x[1] ‖ y[1] ‖ occupied[1] ‖ salt[32] )
//                  (fixed-length fields, so the encoding is unambiguous; gameId and player bind the
//                  cell to one seat of one game, so a reveal cannot be replayed into another game)
// Board root       Merkle tree over c_0 … c_99 (i = 10·y + x), Mör's domain-separated tree:
//                  leaf = SHA-256(0x00 ‖ c), node = SHA-256(0x01 ‖ L ‖ R), odd node promoted.
// Lock memo        TNZ1:L:<gameId>:<rootA>:<rootB>          (both boards, one shielded memo)
// Result memo      TNZ1:R:<gameId>:<transcriptHash>:<A|B|->  (the whole game, sealed)
// First mover      bit 0 of SHA-256("teniz/first/v1" ‖ gameId ‖ rootA ‖ rootB ‖ lockBlockHash)

export const SCHEME = 'TNZ1';
export const SIZE = 10;
export const CELLS = SIZE * SIZE;
/** Classic Kazakh/Soviet "теңіз шайқасы" fleet: 1×4, 2×3, 3×2, 4×1 = 20 cells; ships may not touch, even at corners. */
export const FLEET = [4, 3, 3, 2, 2, 2, 1, 1, 1, 1];
export const FLEET_CELLS = FLEET.reduce((a, b) => a + b, 0);
export const RULES = {
  id: 'teniz/classic/v1',
  size: SIZE,
  fleet: FLEET,
  touching: 'forbidden, including diagonally',
  hitAgain: true,
  sunkProof: 'a "sunk" answer reveals every untouched cell around the ship as empty',
};
export const TRANSCRIPT_VERSION = 1;
export const MEMO_MAX_BYTES = 512;
export const PLAYERS = ['A', 'B'];
export const other = (p) => (p === 'A' ? 'B' : 'A');

// ---------------------------------------------------------------------------------- bytes & hashes
const subtle = () => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('WebCrypto is not available (use HTTPS or localhost)');
  return s;
};
const HEX_RE = /^[0-9a-f]*$/;
const enc = new TextEncoder();

export function toHex(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += b.toString(16).padStart(2, '0');
  return s;
}
export function fromHex(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !HEX_RE.test(hex)) throw new Error('invalid hex');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
export const isHash = (h) => typeof h === 'string' && h.length === 64 && HEX_RE.test(h);
export const isGameId = (g) => typeof g === 'string' && g.length === 16 && HEX_RE.test(g);

export async function sha256(...parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const buf = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  return new Uint8Array(await subtle().digest('SHA-256', buf));
}
export function randomHex(bytes = 32) {
  return toHex(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));
}

// ---------------------------------------------------------------------------------- cells & Merkle
export const idx = (x, y) => y * SIZE + x;
export const xy = (i) => [i % SIZE, Math.floor(i / SIZE)];
export const inBounds = (x, y) => Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < SIZE && y < SIZE;
const CELL_TAG = enc.encode('teniz/cell/v1\0');

export async function cellCommitment(gameId, player, x, y, occupied, saltHex) {
  if (!isGameId(gameId)) throw new Error('game id must be 16 hex characters');
  if (player !== 'A' && player !== 'B') throw new Error('player must be A or B');
  if (!inBounds(x, y)) throw new Error('cell out of range');
  if (occupied !== 0 && occupied !== 1) throw new Error('occupied must be 0 or 1');
  if (!isHash(saltHex)) throw new Error('salt must be 64 hex characters');
  const fields = new Uint8Array([player.charCodeAt(0), x, y, occupied]);
  return toHex(await sha256(CELL_TAG, fromHex(gameId), fields, fromHex(saltHex)));
}

const LEAF = new Uint8Array([0]);
const NODE = new Uint8Array([1]);
const leafHash = (c) => sha256(LEAF, fromHex(c));
const nodeHash = (l, r) => sha256(NODE, l, r);

/** All levels of the tree over commitments (levels[0] = leaf hashes, last = [root]). */
export async function buildTree(commitments) {
  if (!Array.isArray(commitments) || commitments.length === 0) throw new Error('a tree needs at least one leaf');
  for (const c of commitments) if (!isHash(c)) throw new Error('commitments must be 64 hex characters');
  const levels = [await Promise.all(commitments.map(leafHash))];
  while (levels.at(-1).length > 1) {
    const cur = levels.at(-1);
    const next = [];
    for (let i = 0; i < cur.length; i += 2) next.push(i + 1 < cur.length ? await nodeHash(cur[i], cur[i + 1]) : cur[i]);
    levels.push(next);
  }
  return levels;
}
export const rootOf = (levels) => toHex(levels.at(-1)[0]);

export function proofFromLevels(levels, index) {
  if (!Number.isInteger(index) || index < 0 || index >= levels[0].length) throw new Error('leaf index out of range');
  const path = [];
  let i = index;
  for (let l = 0; l < levels.length - 1; l++) {
    const sib = i % 2 === 0 ? i + 1 : i - 1;
    if (sib < levels[l].length) path.push({ side: i % 2 === 0 ? 'right' : 'left', hash: toHex(levels[l][sib]) });
    i = Math.floor(i / 2);
  }
  return path;
}

/** Recomputes the root from a commitment and a path (≤ 16 steps). Throws on malformed input. */
export async function rootFromProof(commitmentHex, path) {
  if (!isHash(commitmentHex)) throw new Error('commitment must be 64 hex characters');
  if (!Array.isArray(path) || path.length > 16) throw new Error('path must be an array of at most 16 steps');
  let h = await leafHash(commitmentHex);
  for (const step of path) {
    if (!step || !isHash(step.hash) || (step.side !== 'left' && step.side !== 'right')) throw new Error('malformed proof step');
    const sib = fromHex(step.hash);
    h = step.side === 'left' ? await nodeHash(sib, h) : await nodeHash(h, sib);
  }
  return toHex(h);
}

/**
 * True iff (occupied, salt) at (x, y) is leaf idx(x,y) of `root` for this game and player.
 * The path must have the exact shape of position idx(x,y) in a 100-leaf tree, so a valid proof for
 * one cell can never be passed off as another cell.
 */
export async function verifyCell(gameId, player, root, cell) {
  try {
    const { x, y, occupied, salt, proof } = cell ?? {};
    const c = await cellCommitment(gameId, player, x, y, occupied, salt);
    if (!Array.isArray(proof) || proof.length !== expectedSides(idx(x, y)).length) return false;
    const sides = expectedSides(idx(x, y));
    for (let k = 0; k < sides.length; k++) if (proof[k]?.side !== sides[k]) return false;
    return (await rootFromProof(c, proof)) === root;
  } catch {
    return false;
  }
}

/** Sibling sides of leaf `i` in a 100-leaf tree with odd-node promotion (no sibling = no step). */
export function expectedSides(i, n = CELLS) {
  const sides = [];
  let len = n;
  while (len > 1) {
    const sib = i % 2 === 0 ? i + 1 : i - 1;
    if (sib < len) sides.push(i % 2 === 0 ? 'right' : 'left');
    i = Math.floor(i / 2);
    len = Math.ceil(len / 2);
  }
  return sides;
}

/**
 * Commits a board: occupancy[100] (0/1) → fresh salts, per-cell commitments, tree and root.
 * The returned object is the player's SECRET until the end of the game (only `root` is sent).
 */
export async function commitBoard(gameId, player, occupancy, salts = null) {
  if (!Array.isArray(occupancy) || occupancy.length !== CELLS) throw new Error('board must have 100 cells');
  const s = salts ?? Array.from({ length: CELLS }, () => randomHex(32));
  const commitments = await Promise.all(occupancy.map((o, i) => { const [x, y] = xy(i); return cellCommitment(gameId, player, x, y, o ? 1 : 0, s[i]); }));
  const levels = await buildTree(commitments);
  return { gameId, player, occupancy: occupancy.map((o) => (o ? 1 : 0)), salts: s, levels, root: rootOf(levels) };
}

/** Opening of one cell (for answers and halo reveals). */
export function openCell(board, x, y) {
  const i = idx(x, y);
  return { x, y, occupied: board.occupancy[i], salt: board.salts[i], proof: proofFromLevels(board.levels, i) };
}

// ---------------------------------------------------------------------------------- fleet rules
const N4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const N8 = [...N4, [1, 1], [1, -1], [-1, 1], [-1, -1]];

/** 4-connected components of cells where pred(i) is true. */
export function components(pred) {
  const seen = new Uint8Array(CELLS);
  const out = [];
  for (let i = 0; i < CELLS; i++) {
    if (seen[i] || !pred(i)) continue;
    const comp = [];
    const stack = [i];
    seen[i] = 1;
    while (stack.length) {
      const c = stack.pop();
      comp.push(c);
      const [x, y] = xy(c);
      for (const [dx, dy] of N4) {
        const nx = x + dx, ny = y + dy;
        if (!inBounds(nx, ny)) continue;
        const n = idx(nx, ny);
        if (!seen[n] && pred(n)) { seen[n] = 1; stack.push(n); }
      }
    }
    out.push(comp.sort((a, b) => a - b));
  }
  return out;
}
const isLine = (comp) => {
  const xs = new Set(comp.map((i) => i % SIZE)), ys = new Set(comp.map((i) => Math.floor(i / SIZE)));
  return xs.size === 1 || ys.size === 1;
};
/** In-bounds 8-neighbours of a set of cells that are not in the set. */
export function halo(cells) {
  const set = new Set(cells);
  const out = new Set();
  for (const c of cells) {
    const [x, y] = xy(c);
    for (const [dx, dy] of N8) {
      const nx = x + dx, ny = y + dy;
      if (inBounds(nx, ny) && !set.has(idx(nx, ny))) out.add(idx(nx, ny));
    }
  }
  return [...out].sort((a, b) => a - b);
}
const hasDiagonalTouch = (isOcc) => {
  for (let i = 0; i < CELLS; i++) {
    if (!isOcc(i)) continue;
    const [x, y] = xy(i);
    for (const [dx, dy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (inBounds(nx, ny) && isOcc(idx(nx, ny))) return true;
    }
  }
  return false;
};
const sameMultiset = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/** Full-board legality. Returns { ok, error } with error ∈ count | shape | touch | composition. */
export function checkFleet(occupancy) {
  if (!Array.isArray(occupancy) || occupancy.length !== CELLS) return { ok: false, error: 'shape' };
  const occ = (i) => occupancy[i] === 1;
  const n = occupancy.filter((o) => o === 1).length;
  if (n !== FLEET_CELLS) return { ok: false, error: 'count', detail: `${n} occupied cells, rules need ${FLEET_CELLS}` };
  const comps = components(occ);
  if (comps.some((c) => !isLine(c))) return { ok: false, error: 'shape', detail: 'a ship is not a straight line' };
  if (hasDiagonalTouch(occ)) return { ok: false, error: 'touch', detail: 'two ships touch' };
  const sizes = comps.map((c) => c.length);
  if (!sameMultiset(sizes, FLEET)) return { ok: false, error: 'composition', detail: `ships ${sizes.sort((a, b) => b - a).join(',')}, rules need ${FLEET.join(',')}` };
  return { ok: true, error: null };
}

/**
 * What can already be ruled out from a partially revealed board (known[i] ∈ null | 0 | 1).
 * Returns null, or a violation string. Used during play so a provably illegal fleet loses at once.
 */
export function partialViolation(known) {
  const occ = (i) => known[i] === 1;
  let nOcc = 0, nUnknown = 0;
  for (const k of known) { if (k === 1) nOcc++; else if (k == null) nUnknown++; }
  if (nOcc > FLEET_CELLS) return `more than ${FLEET_CELLS} occupied cells`;
  if (nOcc + nUnknown < FLEET_CELLS) return `fewer than ${FLEET_CELLS} occupied cells`;
  if (hasDiagonalTouch(occ)) return 'two ships touch diagonally';
  const comps = components(occ);
  const max = Math.max(...FLEET);
  const complete = [];
  for (const c of comps) {
    if (!isLine(c)) return 'a ship is not a straight line';
    if (c.length > max) return `a ship longer than ${max}`;
    // A component is a whole ship once every neighbour is known to be empty.
    if (halo(c).every((h) => known[h] === 0)) complete.push(c.length);
  }
  for (const size of new Set(complete)) {
    if (complete.filter((s) => s === size).length > FLEET.filter((s) => s === size).length) return `too many ships of length ${size}`;
  }
  return null;
}

/** A random legal fleet (rejection sampling). `rand()` → [0,1). */
export function randomFleet(rand = Math.random) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const occ = new Array(CELLS).fill(0);
    const blocked = new Uint8Array(CELLS);
    let ok = true;
    for (const len of FLEET) {
      let placed = false;
      for (let t = 0; t < 200 && !placed; t++) {
        const horiz = rand() < 0.5;
        const x0 = Math.floor(rand() * (horiz ? SIZE - len + 1 : SIZE));
        const y0 = Math.floor(rand() * (horiz ? SIZE : SIZE - len + 1));
        const cells = Array.from({ length: len }, (_, k) => idx(x0 + (horiz ? k : 0), y0 + (horiz ? 0 : k)));
        if (cells.some((c) => blocked[c])) continue;
        for (const c of cells) occ[c] = 1;
        for (const c of [...cells, ...halo(cells)]) blocked[c] = 1;
        placed = true;
      }
      if (!placed) { ok = false; break; }
    }
    if (ok) return occ;
  }
  throw new Error('could not place a fleet');
}

/** Cells of `occupancy` ships, each as a sorted index list. */
export const shipsOf = (occupancy) => components((i) => occupancy[i] === 1);

// ---------------------------------------------------------------------------------- memos
export function lockMemo(gameId, rootA, rootB) {
  if (!isGameId(gameId) || !isHash(rootA) || !isHash(rootB)) throw new Error('bad lock memo fields');
  return `${SCHEME}:L:${gameId}:${rootA}:${rootB}`;
}
export function resultMemo(gameId, transcriptHash, winner) {
  if (!isGameId(gameId) || !isHash(transcriptHash) || !['A', 'B', '-'].includes(winner)) throw new Error('bad result memo fields');
  return `${SCHEME}:R:${gameId}:${transcriptHash}:${winner}`;
}
const LOCK_RE = /^TNZ1:L:([0-9a-f]{16}):([0-9a-f]{64}):([0-9a-f]{64})$/;
const RESULT_RE = /^TNZ1:R:([0-9a-f]{16}):([0-9a-f]{64}):([AB-])$/;
export function parseMemo(text) {
  if (typeof text !== 'string') return null;
  const t = text.replace(/\0+$/, '').trim();
  let m = LOCK_RE.exec(t);
  if (m) return { kind: 'lock', gameId: m[1], rootA: m[2], rootB: m[3] };
  m = RESULT_RE.exec(t);
  if (m) return { kind: 'result', gameId: m[1], transcriptHash: m[2], winner: m[3] };
  return null;
}

/** Fair coin from the lock block: neither player (nor the server) knows the block hash in advance. */
export async function firstMover(gameId, rootA, rootB, beacon = '') {
  const h = await sha256(enc.encode('teniz/first/v1\0'), fromHex(gameId), fromHex(rootA), fromHex(rootB), enc.encode(String(beacon)));
  return (h[0] & 1) === 0 ? 'A' : 'B';
}

// ---------------------------------------------------------------------------------- canonical JSON
export function canonicalJson(v) {
  if (v === null || typeof v !== 'object') {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('non-finite number');
    return JSON.stringify(v ?? null);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}
export async function transcriptHash(body) {
  return toHex(await sha256(enc.encode(canonicalJson(body))));
}
export async function keyFingerprint(ufvk) {
  return toHex(await sha256(enc.encode(String(ufvk).trim()))).slice(0, 16);
}

// ---------------------------------------------------------------------------------- game reducer
export class RuleError extends Error {
  constructor(code, message) { super(message ?? code); this.code = code; }
}

/** Fresh play state once both roots are locked. Plain JSON (it is persisted as is). */
export function newPlay({ gameId, roots, first }) {
  return {
    gameId,
    roots: { A: roots.A, B: roots.B },
    turn: first,
    pending: null, // { n, by, x, y } — a shot waiting for the defender's answer
    known: { A: new Array(CELLS).fill(null), B: new Array(CELLS).fill(null) }, // what is proven about each board
    hitsOn: { A: 0, B: 0 },
    hitLog: { A: [], B: [] }, // per defender: [{ n, i }] verified hits, in order
    moves: [],
    over: null, // { winner, reason, cheater?, detail? }
  };
}

/** Attacker `by` shoots (x, y) as move number n (n = moves so far; protects against replays). */
export function applyShot(s, by, { n, x, y }) {
  if (s.over) throw new RuleError('over', 'the game is over');
  if (by !== 'A' && by !== 'B') throw new RuleError('player', 'unknown player');
  if (s.pending) throw new RuleError('pending', 'waiting for the answer to the previous shot');
  if (s.turn !== by) throw new RuleError('turn', 'not your turn');
  if (n !== s.moves.length) throw new RuleError('stale', `expected move ${s.moves.length}`);
  if (!inBounds(x, y)) throw new RuleError('range', 'cell out of range');
  if (s.known[other(by)][idx(x, y)] != null) throw new RuleError('known', 'that cell is already revealed');
  s.pending = { n, by, x, y };
  return s.pending;
}

/**
 * Defender answers the pending shot. answer = { n, result: 'miss'|'hit'|'sunk', occupied, salt, proof, halo? }.
 * Anything provably false ends the game at once with the defender as cheater.
 * Returns the recorded move.
 */
export async function applyAnswer(s, defender, answer) {
  if (s.over) throw new RuleError('over', 'the game is over');
  const p = s.pending;
  if (!p) throw new RuleError('nothing', 'there is no shot to answer');
  if (defender !== other(p.by)) throw new RuleError('turn', 'it is not your board that was shot');
  if (!answer || answer.n !== p.n) throw new RuleError('stale', `expected an answer to move ${p.n}`);
  const attacker = p.by;
  const root = s.roots[defender];
  const known = s.known[defender];
  const i = idx(p.x, p.y);
  const result = answer.result;
  const move = {
    n: p.n, by: attacker, x: p.x, y: p.y, result,
    open: { occupied: answer.occupied, salt: answer.salt, proof: answer.proof },
    halo: Array.isArray(answer.halo) ? answer.halo.map((h) => ({ x: h?.x, y: h?.y, occupied: h?.occupied, salt: h?.salt, proof: h?.proof })) : [],
  };
  s.moves.push(move);
  s.pending = null;
  const cheat = (reason, detail) => { s.over = { winner: attacker, reason, cheater: defender, detail, n: p.n }; return move; };

  if (!['miss', 'hit', 'sunk'].includes(result)) return cheat('cheat-answer', 'answer is not miss, hit or sunk');
  if (!(await verifyCell(s.gameId, defender, root, { x: p.x, y: p.y, ...move.open }))) return cheat('cheat-proof', 'the opened cell does not match the committed board');
  const occupied = move.open.occupied;
  if ((result === 'miss') !== (occupied === 0)) return cheat('cheat-lie', `answered "${result}" but the committed cell is ${occupied ? 'a ship' : 'water'}`);
  known[i] = occupied;
  if (occupied === 1) { s.hitsOn[defender]++; s.hitLog[defender].push({ n: p.n, i }); }

  if (result === 'sunk') {
    // The ship = the known-occupied component through this cell. Every untouched neighbour must be opened as water.
    const ship = components((c) => known[c] === 1).find((c) => c.includes(i));
    const need = halo(ship).filter((h) => known[h] == null);
    if (move.halo.length > SIZE * 4) return cheat('cheat-sunk', 'too many halo cells');
    const given = new Map();
    for (const h of move.halo) {
      if (!inBounds(h.x, h.y)) return cheat('cheat-sunk', 'halo cell out of range');
      if (given.has(idx(h.x, h.y))) return cheat('cheat-sunk', 'a halo cell is listed twice');
      given.set(idx(h.x, h.y), h);
    }
    for (const h of need) {
      const g = given.get(h);
      if (!g) return cheat('cheat-sunk', `"sunk" without opening the neighbouring cell ${h}`);
      if (!(await verifyCell(s.gameId, defender, root, g))) return cheat('cheat-proof', 'a halo cell does not match the committed board');
      if (g.occupied !== 0) return cheat('cheat-sunk', 'claimed "sunk" but the ship continues');
      known[h] = 0;
    }
    if (given.size !== need.length) return cheat('cheat-sunk', 'halo opens cells that are not around the ship');
  } else {
    move.halo = [];
  }

  const v = partialViolation(known);
  if (v) return cheat('cheat-fleet', `illegal fleet: ${v}`);
  if (s.hitsOn[defender] >= FLEET_CELLS) {
    s.over = { winner: attacker, reason: 'fleet-sunk', n: p.n };
    return move;
  }
  if (occupied === 0) s.turn = defender; // a hit shoots again
  return move;
}

/** Server-attested endings (not provable from hashes alone): timeout or resignation. */
export function applyForfeit(s, loser, reason) {
  if (s.over) throw new RuleError('over', 'the game is over');
  if (!['timeout', 'resign'].includes(reason)) throw new RuleError('reason', 'unknown forfeit reason');
  s.pending = null;
  s.over = { winner: other(loser), reason, loser, n: s.moves.length };
}

/**
 * Checks a full reveal of `player`'s board: 100 × { occupied, salt } → root, fleet legality and that
 * no "hit" answer hid a sinking. Returns { status: 'legal'|'illegal', error, detail }.
 */
export async function checkReveal(s, player, cells) {
  if (!Array.isArray(cells) || cells.length !== CELLS) return { status: 'illegal', error: 'format', detail: 'reveal must list 100 cells' };
  const comms = [];
  for (let i = 0; i < CELLS; i++) {
    const [x, y] = xy(i);
    try { comms.push(await cellCommitment(s.gameId, player, x, y, cells[i]?.occupied, cells[i]?.salt)); } catch { return { status: 'illegal', error: 'format', detail: `cell ${i} malformed` }; }
  }
  if (rootOf(await buildTree(comms)) !== s.roots[player]) return { status: 'illegal', error: 'root', detail: 'revealed board does not match the committed root' };
  const occ = cells.map((c) => c.occupied);
  const fleet = checkFleet(occ);
  if (!fleet.ok) return { status: 'illegal', error: fleet.error, detail: fleet.detail };
  // Concealed sinking: a "hit" answer on the shot that actually completed a ship.
  const ships = shipsOf(occ);
  const hitSoFar = new Set();
  for (const m of s.moves) {
    if (m.by === player) continue;
    const i = idx(m.x, m.y);
    if (occ[i] === 1) hitSoFar.add(i);
    if (m.result === 'hit') {
      const ship = ships.find((sh) => sh.includes(i));
      if (ship && ship.every((c) => hitSoFar.has(c))) return { status: 'illegal', error: 'concealed-sink', detail: `move ${m.n}: answered "hit" on a sinking shot` };
    }
  }
  return { status: 'legal', error: null, detail: null };
}

/**
 * Final verdict from the play outcome and the board checks.
 * boards[p] ∈ { status: 'legal'|'illegal'|'unrevealed', ... }.
 * The provisional winner must show a legal board; otherwise the other player wins if their own board
 * is legal and they did not cheat during play, else nobody wins.
 */
export function adjudicate(over, boards) {
  if (!over) return null;
  const w = over.winner, l = other(w);
  const ok = (p) => boards[p]?.status === 'legal';
  if (ok(w)) return { winner: w, reason: over.reason };
  const why = boards[w]?.status === 'unrevealed' ? 'winner-unrevealed' : 'winner-illegal';
  if (ok(l) && over.cheater !== l) return { winner: l, reason: why };
  return { winner: null, reason: 'void' };
}

/**
 * The honest answer to a shot at (x, y), from the defender's secret board and what is already proven
 * about it (`knownOfMe`). Used by the browser and by the bot, so both follow the same code path.
 */
export function honestAnswer(board, knownOfMe, n, x, y) {
  const i = idx(x, y);
  const { occupied, salt, proof } = openCell(board, x, y);
  if (!occupied) return { n, result: 'miss', occupied, salt, proof, halo: [] };
  const ship = shipsOf(board.occupancy).find((sh) => sh.includes(i));
  const sunk = ship.every((c) => c === i || knownOfMe[c] === 1);
  if (!sunk) return { n, result: 'hit', occupied, salt, proof, halo: [] };
  const ring = halo(ship).filter((h) => knownOfMe[h] == null).map((h) => openCell(board, ...xy(h)));
  return { n, result: 'sunk', occupied, salt, proof, halo: ring };
}

/** The full opening of a board for the end-of-game reveal: 100 × { occupied, salt }. */
export const revealCells = (board) => board.occupancy.map((o, i) => ({ occupied: o, salt: board.salts[i] }));

/**
 * Everything about a transcript that needs no network: hashes, memos, fair coin, a full replay of
 * every shot and Merkle-proved answer, both board reveals, and the verdict.
 * Returns { ok, checks: [{ id, ok (true|false|null = attested, not provable), detail }], summary }.
 */
export async function verifyTranscriptOffline(t) {
  const checks = [];
  // `data` lets a UI localize the detail; `detail` is the English text.
  const add = (id, ok, detail = '', data = {}) => { checks.push({ id, ok, detail, data }); return ok; };
  const done = (summary = null) => ({ ok: checks.every((c) => c.ok !== false), checks, summary });
  const b = t?.body;
  if (!add('format', b?.teniz === 'game' && b.version === TRANSCRIPT_VERSION && isGameId(b.gameId) && isHash(b.players?.A?.root) && isHash(b.players?.B?.root),
    b?.teniz === 'game' ? `game ${b.gameId}, version ${b.version}` : 'not a Teñiz transcript', { game: b?.gameId, version: b?.version })) return done();

  const h = await transcriptHash(b);
  add('hash', h === t.bodyHash, h === t.bodyHash ? `SHA-256 of the canonical game record = ${h.slice(0, 16)}…` : 'the game record was changed after it was sealed', { hash: `${h.slice(0, 16)}…` });

  const lock = parseMemo(b.lock?.memo);
  const lockOk = !!lock && lock.kind === 'lock' && lock.gameId === b.gameId && lock.rootA === b.players.A.root && lock.rootB === b.players.B.root;
  add('lock-memo', lockOk, lockOk ? 'lock memo names this game and both board roots' : 'lock memo does not match the board roots');

  const beacon = b.lockGate === 'mined' ? b.lock?.blockHash ?? '' : '';
  const first = await firstMover(b.gameId, b.players.A.root, b.players.B.root, beacon);
  add('first', first === b.first, b.lockGate === 'mined'
    ? `seat ${first} starts: decided by the hash of lock block ${b.lock?.height ?? '?'}`
    : `seat ${first} starts: decided by the two roots (lock gate off)`, { seat: first, height: b.lock?.height ?? '?', gate: b.lockGate });

  // Replay every move through the same reducer the server ran.
  const s = newPlay({ gameId: b.gameId, roots: { A: b.players.A.root, B: b.players.B.root }, first: b.first });
  let replayOk = true, why = '';
  for (const m of Array.isArray(b.moves) ? b.moves : []) {
    if (s.over) { replayOk = false; why = `move ${m.n} after the game had ended`; break; }
    try {
      applyShot(s, m.by, { n: m.n, x: m.x, y: m.y });
      await applyAnswer(s, other(m.by), { n: m.n, result: m.result, ...m.open, halo: m.halo });
    } catch (e) { replayOk = false; why = `move ${m.n}: ${e.message}`; break; }
  }
  add('moves', replayOk, replayOk ? `${s.moves.length} shots replayed; every answer opened its cell with a valid Merkle proof` : why, { n: s.moves.length });
  if (!replayOk) return done();

  const end = b.end;
  if (s.over) {
    const same = end && end.winner === s.over.winner && end.reason === s.over.reason && (end.cheater ?? null) === (s.over.cheater ?? null);
    add('end', same, same ? `${s.over.reason}${s.over.cheater ? ` (seat ${s.over.cheater} caught: ${s.over.detail})` : ''}, proven by the moves` : 'recorded ending differs from the replay', { reason: s.over.reason, seat: s.over.cheater ?? '', proven: true });
  } else if (end && ['timeout', 'resign'].includes(end.reason) && end.loser && end.winner === other(end.loser)) {
    applyForfeit(s, end.loser, end.reason);
    add('end', null, `${end.reason} by seat ${end.loser}: attested by the server (time is not provable by hashes)`, { reason: end.reason, seat: end.loser, proven: false });
  } else {
    add('end', false, 'the game has no valid ending');
    return done();
  }

  const boards = {};
  for (const p of PLAYERS) {
    const cells = b.reveals?.[p];
    boards[p] = cells ? await checkReveal(s, p, cells) : { status: 'unrevealed', error: null, detail: null };
    const same = boards[p].status === b.boards?.[p]?.status;
    add(`board-${p}`, same,
      boards[p].status === 'legal' ? `seat ${p}: 100 cells match the root; legal fleet; every "sunk" was called`
        : boards[p].status === 'unrevealed' ? `seat ${p}: board not revealed` : `seat ${p}: ${boards[p].error} (${boards[p].detail})`, { seat: p, status: boards[p].status, error: boards[p].error });
  }
  const verdict = adjudicate(s.over, boards);
  const vOk = verdict.winner === (b.verdict?.winner ?? null) && verdict.reason === b.verdict?.reason;
  add('verdict', vOk, verdict.winner ? `seat ${verdict.winner} wins (${verdict.reason})` : 'no winner (void)', { seat: verdict.winner ?? '', reason: verdict.reason });

  if (t.resultMemo || t.resultAnchor) {
    const r = parseMemo(t.resultAnchor?.memo ?? t.resultMemo);
    const rOk = !!r && r.kind === 'result' && r.gameId === b.gameId && r.transcriptHash === h && r.winner === (verdict.winner ?? '-');
    add('result-memo', rOk, rOk ? 'result memo seals this exact record and winner' : 'result memo does not match this record');
  }
  return done({ winner: verdict.winner, reason: verdict.reason, moves: s.moves.length, hitsOn: s.hitsOn, first, end: s.over });
}

export const STATEMENT = 'Every answer in this game, and both boards, are checked against commitments locked in a Zcash memo before play; no player, and not the server, can change a board or misreport a cell. What the hashes do not prove: shots are not signed (the Teñiz server orders the moves and could insert shots), timeouts are attested by the server, and the memos are readable by anyone holding the published viewing key.';
