# Teñiz protocol (TNZ1)

Everything below is implemented once, in `public/core.js`, which runs unchanged in the browser, on the
server and in the standalone verifier (`scripts/verify-game.js`). An independent implementation needs
only SHA-256 and this page.

## Rules (`teniz/classic/v1`)

- 10×10 grid, cells indexed `i = 10·y + x` (x = column 0–9, y = row 0–9).
- Fleet: one 4-deck, two 3-deck, three 2-deck, four 1-deck ships (20 cells). Ships are straight lines and
  may not touch, including diagonally. This is the classic Kazakh/Soviet *теңіз шайқасы* rule set.
- A hit shoots again; a miss passes the turn.
- A sunk ship must be announced as `sunk`. The announcement opens the ship's whole water ring.

## Board commitment

For each cell, the browser draws a fresh 32-byte random salt and computes

```
c_i = SHA-256( "teniz/cell/v1" ‖ 0x00 ‖ gameId[8 bytes] ‖ seat[1: 'A'|'B'] ‖ x[1] ‖ y[1] ‖ occupied[1: 0|1] ‖ salt[32] )
```

All the fields have a fixed length, so the encoding is unambiguous. `gameId` and `seat` bind every
cell to one seat of one game, so an opening cannot be replayed elsewhere.

The **board root** is the Merkle root over `c_0 … c_99`, using Mör's domain-separated tree:
`leaf = SHA-256(0x00 ‖ c)`, `node = SHA-256(0x01 ‖ L ‖ R)`. An odd node at the end of a level is promoted
unchanged, never duplicated. A proof is a list of `{side, hash}` steps from the leaf up. A verifier
also checks that the list of sides matches the position `i` in a 100-leaf tree (`expectedSides`). A
valid proof for one cell therefore cannot be presented as another cell.

Only the root is sent to the server (`POST /api/games/:id/commit {"root": …}`); the API refuses any
other field. The occupancy and salts stay in the browser's localStorage and are removed when the game
ends.

## Lock anchor and the first move

When both roots are in, the server's anchor wallet sends a shielded self-send on Zcash testnet. Its
memo is:

```
TNZ1:L:<gameId 16 hex>:<rootA 64 hex>:<rootB 64 hex>        (153 bytes ≤ 512)
```

With `TENIZ_LOCK_GATE=mined` (the default), no shot is accepted until this transaction is mined. The
seat that shoots first is

```
first = (SHA-256("teniz/first/v1" ‖ 0x00 ‖ gameId ‖ rootA ‖ rootB ‖ utf8(lockBlockHash))[0] & 1) ? 'B' : 'A'
```

Nobody knows the hash of the block that will mine the lock: not the players, not the server.

`lockBlockHash` is the block hash as **lowercase hex in display (RPC / explorer) order**, the
byte-reversed form of the raw header hash, so it starts with the proof-of-work zeros (for example
`00005b68…`). It is hashed as its 64-character UTF-8 string, not as 32 raw bytes.

`TENIZ_LOCK_GATE=none` (first mover from the two roots alone, no wait for the block) is honoured **only
in demo and test mode**. In production it would let the server grind: it sees both roots before the
lock and could pick a game id that hands the first move to one seat. Outside the simulator the server
forces `mined`, and the CLI verifier fails any transcript whose gate is not `mined`.

The anchor queue never sends a second lock (or result) memo for a game. A failed broadcast is retried
with **the same memo**; before every retry the queue looks the memo up in the anchor wallet's history
and, if an earlier attempt was mined after all, adopts that transaction instead of sending again.

## A move

1. The attacker sends `{n, x, y}`. `n` must equal the number of moves so far. This refuses replays and
   stale clicks.
2. The defender's browser answers automatically with `{n, result, occupied, salt, proof, halo}`:
   - `result` is `miss` if `occupied = 0`, otherwise `hit`, or `sunk` if this shot completes the ship.
   - For `sunk`, `halo` opens every in-bounds neighbour (8-neighbourhood) of the ship that is not yet
     known, each one with `occupied = 0` and its own proof.
3. Everyone (the server, the opponent's browser and later the verifier) runs `applyAnswer`. Any of the
   following ends the game at once, and the defender loses as a cheater:

| Code | Meaning |
|---|---|
| `cheat-proof` | the opening does not hash to the committed root at that exact position |
| `cheat-lie` | the answer is `miss` on a ship cell, or `hit`/`sunk` on water |
| `cheat-sunk` | the answer is `sunk` but the water ring is missing, wrong, lists a cell twice, or is not water (the ship continues) |
| `cheat-fleet` | the cells opened so far already prove an illegal fleet: more than 20 or fewer than 20 possible ship cells, a ship longer than 4, a bent ship, ships touching diagonally, or too many complete ships of one length |
| `cheat-answer` | the result is not one of `miss`, `hit` or `sunk` |

4. A side loses when 20 of its cells have been hit with valid proofs (`fleet-sunk`).

## End of the game

- The server can also end a game in two ways that hashes cannot prove: `timeout` (the awaited player
  did nothing for `TENIZ_TURN_SECONDS`) and `resign`. The transcript marks them as server-attested.
- **Reveal.** Both browsers then send all 100 `{occupied, salt}` pairs. `checkReveal` verifies:
  1. the 100 commitments rebuild the root;
  2. the fleet is legal;
  3. no `hit` answer hid a sinking (`concealed-sink`).
- **Verdict** (`adjudicate`):
  - If the provisional winner's board is legal, that player wins.
  - Otherwise the other player wins (`winner-illegal` or `winner-unrevealed`), provided their own board
    is legal and they did not cheat during play.
  - Otherwise nobody wins (`void`).

## Transcript and result anchor

```json
{
  "body": { "teniz": "game", "version": 1, "gameId": "…", "network": "testnet", "rules": {…}, "lockGate": "mined",
            "players": {"A": {"nick", "bot", "root"}, "B": {…}},
            "lock": {"memo", "txid", "height", "blockHash", "blockTime"},
            "first": "A", "moves": [{"n", "by", "x", "y", "result", "open": {"occupied", "salt", "proof"}, "halo": [...], "at"}],
            "end": {...}, "reveals": {"A": [100 × {"occupied", "salt"}], "B": [...]}, "boards": {...}, "verdict": {...} },
  "bodyHash": "SHA-256(canonical JSON of body)",
  "resultAnchor": {"memo": "TNZ1:R:<gameId>:<bodyHash>:<A|B|->", "txid", "height", "blockHash", "blockTime"},
  "anchorKey": {"ufvk", "fingerprint", "birthdayHeight"}
}
```

In canonical JSON, object keys are sorted, there is no whitespace and `undefined` values are dropped.
The result memo is sent only after the lock is mined, so the lock block is always lower than the result
block.

## Verification (`scripts/verify-game.js`)

**Offline** (`verifyTranscriptOffline`): replays the format, the body hash, the lock memo against both
roots, the first-move derivation, every move through the reducer, the ending, both reveals, the verdict
and the result memo.

**On chain**, using only lightwalletd and the published UFVK, for each of the two anchors:
- `GetTransaction`: is it mined, and at the recorded height?
- The compact block: its hash must equal the recorded hash (this is the first-move beacon), and it
  gives the block time.
- A throw-away view-only wallet scans from the anchor wallet's birthday to that block and decrypts the
  memo. It also checks that the transaction **spends the anchor wallet's own notes**. Anyone can send
  a note with any memo *to* a published address, but only the spending key can send one *from* it.
- **Exactly one of each.** The same scan lists every memo of this wallet that starts with
  `TNZ1:L:<gameId>:` or `TNZ1:R:<gameId>:`. There must be exactly one lock and exactly one result,
  and they must be the recorded transactions. A second lock (for example one sent after seeing the
  first block hash) fails verification.
- **Pinned key.** The CLI checks the viewing key's fingerprint against the published Teñiz anchor key
  (`src/published-key.js`: testnet, fingerprint `ee8ecc3c494e795f`, birthday 4763582). A transcript
  that carries a different key fails. `--expect-fingerprint <fp>` and `--birthday <h>` override the
  pin for another deployment; the birthday never comes from the transcript. A missing birthday or a
  missing sender check is a failure, never a pass.
- **Order.** The first shot must not be earlier than the lock block time (minus 90 minutes of
  miner-clock tolerance), and the lock height must be lower than the result height.
