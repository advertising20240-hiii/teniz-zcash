<p align="center"><img src="public/logo.svg" alt="Teñiz" height="64"></p>

# Teñiz: sea battle you cannot cheat at, on Zcash

**Teñiz** (Kazakh *теңіз шайқасы*, "sea battle") is a two-player Battleship game where **no player can lie about their board, and the server cannot change one**.
- Each player's fleet is committed as a salted Merkle root that never leaves the browser.
- Both roots are locked in **one shielded Zcash memo before the first shot**.
- Every "hit / miss / sunk" answer opens that cell with a Merkle proof.
- A lie, a bad proof or an illegal fleet **loses the game automatically**.
- The finished game record is sealed in a second memo. Anyone can re-verify the whole game with a standalone CLI that talks only to a lightwalletd server and uses the published viewing key.

| | |
|---|---|
| **Category** | V: Games & Entertainment (starter: *Verifiable Rock-Paper-Scissors*, extended to Battleship as the organisers suggest) |
| **Challenge** | None |
| **Network** | Zcash **testnet** (TAZ). No real funds, no stakes, no gambling. |
| **Status** | Live on testnet: complete games (one with a cheater caught), every lock and result anchored and independently verified (see [§6 Testing](#6-testing)). The live games were scripted web-UI runs (headless Chrome) against the bot; human-vs-human works through invite links but has not been anchored live yet. |

<p align="center"><img src="docs/screenshots/result-live-kk.png" alt="A finished Teñiz game on Zcash testnet (Kazakh UI)" width="760"></p>

---

## 1. Team

| Name | Role |
|---|---|
| **Amirkhan Saribbek** (GitHub `advertising20240-hiii`) | Solo builder: game design, protocol, Zcash integration, UI, testing |

**Prior work and reuse.** Everything in this repository was written on 20 December 2026, during Build Weekend. Some code was copied and adapted from my two other Build Weekend projects, written on 19–20 December:
- From **Mör** (private timestamps):
  - the domain-separated Merkle tree;
  - the anchor wallet (`src/zcash/anchorWallet.js`), the view-only verifier (`src/zcash/viewer.js`) and the simulated chain;
  - the keygen script, the anchor retry/recovery loop, the HTTP hardening, the `.env` loader and the i18n helpers.
- From **Köpir**: the zcash.js postinstall patch (`scripts/patch-zcashjs.js`).

New for Teñiz:
- the game protocol and reducer;
- board commitments with position-bound proofs;
- the fleet rules and the partial-board cheat detection;
- the fair first move from the lock block;
- transcripts and the game verifier;
- the bot, the multiplayer server and the whole UI.

Open-source dependencies, all MIT-licensed: `express`, `@zcashlabs/zcash.js` 2.0.1 and `@scure/bip39`. The game art (logo, boards) is original. No commercial Battleship names or assets are used.

**AI assistance (disclosed, as the rules require).** The code was written with an AI coding agent (Claude Code) working under my direction.
- **My contributions:** the idea, the rule set, the protocol decisions and the review and testing. The protocol decisions were:
  - per-cell salted commitments;
  - lock-before-play on Zcash;
  - the block hash as the coin flip;
  - "sunk" proven by opening the water ring;
  - mandatory reveal of the winner's board;
  - a sealed transcript.
- **Largest AI-generated parts:** the UI (`public/`), the test suites and the docs.

I ran every module's tests and the live testnet games myself, and I can explain every part.

## 2. Project description

**Problem.** Online Battleship needs a referee who sees both boards. Whoever runs the server can move ships, "miss" on purpose or leak a board to the other side. Peer-to-peer versions have the opposite problem: nothing stops a player from answering "miss" when they were hit. The organisers' note for this category puts it plainly: *Zcash doesn't run game logic or enforce rules; the app must handle state, disputes and randomness.* Teñiz handles all three, and uses Zcash for the part that needs a neutral, timestamped, public record without making the record readable to the whole world.

**Audience.**
- Students and gaming clubs in Kazakhstan: *теңіз шайқасы* is a classic school game here, with the local rules (no touching ships, a hit shoots again).
- Anyone who wants a worked, playable example of commit–reveal fairness on Zcash.
- Developers looking for a template for any hidden-information game, such as card games, Stratego-style games or sealed bids.

**How it works**
1. **Place.** You place your fleet on a 10×10 grid by mouse, touch or keyboard, or with *Random*. Your browser draws a 32-byte random salt for each of the 100 cells and commits each cell as `SHA-256("teniz/cell/v1" ‖ game ‖ seat ‖ x ‖ y ‖ occupied ‖ salt)`. It then builds a Merkle tree. **Only the root** is sent, and the page shows the exact JSON: `{"root": "…"}`.
2. **Lock on Zcash.** When both roots are in, the anchor wallet sends **one shielded self-send** with the memo `TNZ1:L:<game>:<rootA>:<rootB>`. No shot is accepted until it is mined, about 1–2 minutes on testnet. The **hash of that block decides who shoots first**, and nobody could know it in advance.
3. **Play.** You pick a cell. The opponent's browser answers **automatically** with the cell's `occupied` bit, its salt and its Merkle proof. The server, your browser and later the verifier check it against the locked root.
   - A **sunk** answer must open the whole water ring around the ship, so it is proven too.
   - A hit shoots again.
   - Each move has a 2-minute clock.
   - You can reconnect at any time with the same link: the board secret is kept in this browser's localStorage and is wiped when the game ends.
4. **Reveal.** After the last shot, both boards are opened in full and checked: the root, the fleet rules, and that no "hit" hid a sinking. **The winner must show a legal board**, or the win goes to the opponent.
5. **Seal.** The SHA-256 of the canonical game record goes into a second shielded memo: `TNZ1:R:<game>:<hash>:<winner>`. The record can be downloaded as a JSON transcript. **Results** shows recent games with both anchors, plus a leaderboard.
6. **Verify.** You have two options:
   - Drop the transcript on **Verify a game**. Your browser replays every move.
   - Run `npm run verify -- transcript.json`. The CLI replays everything and checks both anchors against lightwalletd with the published viewing key. **No Teñiz server is involved.**

**Modes.**
- **Play the bot:** the bot commits a board exactly like a person, so the same checks apply to it. This is the easiest way for judges to try the game alone.
- **Invite a friend:** you get a one-time invitation link. There are no accounts: your seat is a random 256-bit capability token.
- **Cheat lab:** in demo mode (and in live mode with `?lab=1` on the play URL, which is how live game #3 was played), a panel lets you tamper with your own next answer: lie about a hit, forge a proof or hide a sinking. You can watch Teñiz catch it and award the game to your opponent.

**Failure cases handled** (each is a test in `test/game.test.js` or `test/api.test.js`):
- **Lies, rejected answers and illegal fleets:**
  - A lie (`miss` on a ship), a forged opening, or a "sunk" without the full water ring or on a ship that continues: the game ends at once and the cheater loses.
  - An impossible fleet (a 5-deck ship, ships touching, too many or too few ship cells) is caught as soon as the opened cells prove it. Anything still hidden is caught at the reveal.
  - A hidden sinking (`hit` instead of `sunk`) is caught at the reveal.
  - An illegal board that "won" on the grid loses at the reveal.
- **Refused requests** (refused without changing the game):
  - out-of-turn shots;
  - stale or replayed move numbers;
  - shots at already-revealed cells;
  - replayed answers;
  - requests without a seat token;
  - extra JSON fields (for example sending your salts by mistake).
- **Clocks:**
  - An idle player forfeits (`timeout`).
  - A winner who never reveals is disqualified.
  - An unplaced game, or one whose lock never gets mined, is abandoned with no result.
- **Anchoring and connection problems:**
  - A failed broadcast is retried with exponential backoff.
  - A lost txid after a crash is recovered by its unique memo.
  - Only one anchor is in flight at a time.
  - Reconnecting resumes the game. The live view uses long-polling.

## 3. Zcash integration

| Feature | How Teñiz uses it | Code |
|---|---|---|
| **Memo stones** ([Applied Zcash pattern](https://appliedzcash.com/patterns/memo-stones/)) | Two shielded memos per game. The lock is `TNZ1:L:<game>:<rootA>:<rootB>` (153 bytes) and the result is `TNZ1:R:<game>:<transcript hash>:<winner>`. | `public/core.js`, `src/anchors.js` |
| **Shielded self-send** | The anchor wallet pays 10,000 zat to its own shielded unified address (Sapling + Orchard/Ironwood receivers, no transparent receiver), with the ZIP-317 fee. A transparent `OP_RETURN` would publish game data next to a public address; here only viewing-key holders can read it. | `src/zcash/anchorWallet.js` |
| **Block hash as a randomness beacon** | The first player is `SHA-256(… ‖ rootA ‖ rootB ‖ lockBlockHash)` bit 0. The lock must be mined before the coin is known, so neither player (nor the server) can pick it. | `firstMover()` in `public/core.js` |
| **Block height as "boards locked" time** | With `TENIZ_LOCK_GATE=mined`, no shot is accepted before the lock block. The CLI also checks the first shot's time against the lock block's time. | `src/games.js`, `scripts/verify-game.js` |
| **Viewing keys** ([watch-only keys](https://appliedzcash.com/basics/watch-only-keys/)) | The anchor wallet's UFVK is published: at `GET /api/anchor-key`, on the Results page, in every transcript and below. It cannot spend. | `src/app.js` |
| **Trustless verification** | `scripts/verify-game.js` takes four steps: (1) lightwalletd `GetTransaction` (mined, and at the stated height?); (2) the compact block (its hash must equal the beacon, and it gives the time); (3) a throw-away **view-only wallet** that scans from the wallet's birthday and decrypts each memo; (4) a check that the transaction **spends the anchor wallet's own notes**, because anyone can send a memo *to* a public address but only the key holder can send *from* it. | `scripts/verify-game.js`, `src/zcash/viewer.js` |
| **Light client** | `@zcashlabs/zcash.js` 2.0.1 against `testnet.zec.rocks:443`. Building and proving an anchor takes about 20 s, and it is mined in about 1 block. | `src/zcash/anchorWallet.js` |

**Published anchor key (testnet).** Fingerprint `ee8ecc3c494e795f` (the first 16 hex characters of SHA-256 of the key). Birthday height `4763582`.
```
uviewtest1pf0hevduzhwtt0qj7yzfz2gc37a8xtelj66u7vfn82x7cfnkj7qd56vthe4k35fjfy83mewpcqa75dxll8tr0lxv0v2y2fx0lcl7lz46ekhluxsu6g6hx62nsr6dmsx3qmxy873h6xzjfs52rr6c5mm4rcuw7u3e6awksj4nnky8ljgdwrl7lt2gprleg75305730lrk8zuuyltjzp6j4twyclt4mdrfq68etc0rnq9c9vl8jm5h89vnhxp27gnhsztl7g7qsglv8ql55hn2zkmry5ef4mtjdzhm7fsrdjuacra9vllzpw9hchxcchtsml7nhvzn7lh5sawy554cn3fxdgxt8c8xxtt2yanscad6qcs4exj9r6xl6uml2qvhgykmhqu9z4v2zdte28xqc2agd9l7txxvwgfnuq6djuqtmf0vekllkjnu0rrp9tu3309xyrhlj9g4fe2gau8226t4my5axjn4huvvp90qcatc6xr3uu6czje0
```

**What stays private, and who can see what**

| Data | Who can see it | When |
|---|---|---|
| Your board (ship positions and 100 salts) | **Only your browser** (localStorage) | Until the game ends; then it is revealed by design and deleted from the browser |
| Your board root | The server and your opponent. Salts make it hiding: it reveals nothing about your ships. | From placement |
| One opened cell per shot (plus the water ring when a ship sinks) | The server, your opponent and the transcript | As the game goes |
| Both full boards, all moves, the verdict | Anyone with the transcript, which is public on the Results page | After the game |
| Roots and transcript hash in the memos | Holders of the published UFVK, i.e. everyone who asks. They reveal nothing beyond the transcript. | Permanent (on chain) |
| Who you are | Nobody: there are no accounts, emails or cookies, and nicknames are optional and unverified. Seat tokens travel in the URL **fragment**, which is never sent to the server or in `Referer`. The page then removes the token from the address bar, and the server stores only its SHA-256. | – |
| Your IP address | The server, in memory only, for rate limiting | Never written to disk or logs |

**Threat model**

| Threat | Mitigation | Verified by |
|---|---|---|
| A player lies about hit or miss | Every answer opens the cell against the locked root; a mismatch is an immediate loss | `test/game.test.js` (lie, forged proof) |
| A player moves ships after seeing shots | The root is fixed before play and anchored on chain; openings are position-bound (path shape check) | `test/core.test.js` (9 forged-opening cases) |
| A player cheats with an illegal fleet (fewer, longer or touching ships) | Partial-board checks during play, a full reveal at the end, and the winner must reveal | `test/game.test.js` (5-deck ship, touching fleet, unrevealed winner) |
| A player conceals a sinking to stall | The `sunk` announcement is checked at the reveal; a hidden sinking means an illegal board | `test/game.test.js` |
| The server swaps a root mid-game | Both clients see both roots; the lock memo fixes them on chain; the verifier checks memo = roots | `scripts/verify-game.js` |
| The server rewrites a finished game | The transcript hash is sealed in a memo; any edit breaks it | `test/game.test.js` (tampered transcripts), live CLI run |
| The server or a player picks who goes first | Decided by the lock block hash, unknown in advance; re-checked by the verifier against the chain | `firstMover()`, CLI |
| A forged anchor sent *to* the published address | The verifier requires the transaction to spend the anchor wallet's own notes | `inspectAnchor(…, scanFrom)`, `test/verify-chain.test.js` |
| The server re-sends a lock to re-roll the first move | Exactly one lock and one result memo per game must exist in the wallet history; retries reuse the same memo and adopt a mined earlier attempt | `scanGameAnchors()`, `test/verify-chain.test.js`, `test/game.test.js` |
| A transcript anchored with some other wallet | The CLI pins the published key fingerprint and birthday by default | `src/published-key.js`, `test/verify-cli.test.js` |
| The server grinds the game id to pick the first mover | `TENIZ_LOCK_GATE=none` is refused outside demo/test; the verifier requires `mined` | `test/game.test.js` |
| Replay or out-of-turn requests | Move numbers, turn state and per-seat tokens are enforced | `test/game.test.js`, `test/api.test.js` |
| XSS, clickjacking, tracking | Strict CSP (`default-src 'self'`, no inline code), `no-referrer`, COOP/CORP, no cookies, no CDNs, no `innerHTML`; field whitelists and body limits | `test/api.test.js` |
| Hot anchor key stolen | A dedicated wallet with 0.02 TAZ. The mnemonic is in the gitignored `.anchor-wallet.env` (mode 600), never in `process.env`. Wallet storage is in memory. On startup the UFVK is checked against the key. | `src/server.js` |

**Patch disclosure.** zcash.js 2.0.1 accepts only the lightwalletd protocol tag `v0.7.0-pq.1`, while the public testnet server reports `v0.7.0`. `scripts/patch-zcashjs.js` (run at postinstall) adds `v0.7.0` to that allow-list and changes nothing else.

Protocol details for independent implementers: [docs/PROTOCOL.md](docs/PROTOCOL.md).

**Who guarantees what**

| Guarantee | Provided by |
|---|---|
| Each lock and result memo is final, ordered and timestamped by its block; the lock block hash (unknown when the boards were committed) picks the first player | **Zcash** consensus |
| Memos are encrypted: outsiders see neither boards' roots nor results; only holders of the published viewing key can read them | **Zcash** shielded protocol (note encryption, UFVK) |
| A memo really came from the Teñiz anchor wallet (it spends that wallet's own note) | **Zcash** + the verifier's sender check |
| Game rules, turn order, clocks, cheat detection and the bot | **Teñiz** (application logic; Zcash does not enforce game rules) |
| Chain data reaches the verifier honestly | **lightwalletd** operator (`testnet.zec.rocks`), a third party; the CLI can cross-check a second server |
| Wallet scanning and transaction building | **@zcashlabs/zcash.js** 2.0.1 (third-party library, patched as disclosed) |

## 4. Installation

Prerequisites: **Node.js ≥ 24.22.1** (tested on 24.13 and 26.15.1; zcash.js recommends ≥ 24.22.1 for a security fix; it uses the built-in `node:sqlite`) and Git. Real anchoring additionally needs about 0.01 TAZ.

```bash
git clone https://github.com/advertising20240-hiii/teniz-zcash.git teniz && cd teniz
npm install            # also runs the zcash.js postinstall patch
```

## 5. Running the project

**A. Demo mode (no wallet; recommended first look).** Anchors are simulated by a fake chain that makes one block every 5 s. A striped banner says so on every page, transcripts carry `"network": "simulated"`, and the CLI refuses them as on-chain proofs. The game, the proofs and the cheat detection are all real.
```bash
npm run demo           # → http://127.0.0.1:8791
```
Click **Play the bot**, then **Random**, then **Lock my fleet**. Watch the boards lock (about 5 s), then shoot by clicking, or with the arrow keys and Enter. Open the **Cheat lab** before the bot's turn to see a lie caught. At the end, click **Download the game record** and then **Verify the record**.

**B. Real Zcash testnet.**
```bash
npm run keygen         # anchor wallet: public values → .env, mnemonic → .anchor-wallet.env (both gitignored)
# fund the printed address with ~0.02 TAZ (faucet: https://faucet.testnet.valargroup.dev)
# in .env set: TENIZ_ANCHOR=zcashjs
npm start              # → http://127.0.0.1:8791 (or PORT from .env)
```
To play with a friend, click **Invite a friend** and send the link. The friend's browser must reach your server (for example on the same LAN, with `HOST=0.0.0.0`). Configuration reference: [.env.example](.env.example).

**C. Verify any game from the command line** (no Teñiz server needed):
```bash
npm run verify -- examples/live-game-2d1de389ab0edc20.json
```
The published anchor key (fingerprint `ee8ecc3c494e795f`, birthday 4763582) is pinned in `src/published-key.js`; a transcript with any other key fails. For another deployment pass `--expect-fingerprint <fp> --birthday <height>`.

## 6. Testing

```bash
npm test               # 47 tests, ~1.6 s, no network
```
- **Protocol** (`test/core.test.js`):
  - The cell commitment matches `node:crypto`.
  - All 100 cells open, with the expected path shape.
  - Nine forged openings are rejected: flipped bit, wrong salt, another cell's proof, truncated or extended path, altered hash, swapped side, wrong seat, wrong game.
  - Fleet legality: count, shape, touching and composition.
  - Partial-board detection.
  - Honest answers, including the exact water ring.
  - Memos round-trip, and malformed memos are rejected.
  - Canonical JSON.
  - The first-move beacon.
  - Adjudication.
- **Game** (`test/game.test.js`):
  - A full honest bot game, from lock to sealed transcript.
  - Turn order, replays and bad shots.
  - The hit-again rule.
  - Cheating: a lie, a forged proof, two false "sunk" claims, a 5-deck ship, a touching fleet that wins and then loses at the reveal, and a concealed sinking.
  - Timeouts and the unrevealed-winner rule.
  - Placement abandonment, resigning, one-time invitations and tampered transcripts.
  - Broadcast-failure retry.
  - A bot sanity check over 10 games.
- **HTTP** (`test/api.test.js`):
  - CSP and the security headers.
  - Every page is scanned for inline code and external resources.
  - A full game over HTTP; extra fields (salts) are refused.
  - Long-polling.
  - 400/403/404/409/413/429 responses.
  - The anchor-key endpoint exposes only public values.
- **CLI** (`test/verify-cli.test.js`):
  - The verifier runs as a separate process on a demo game: it replays and is refused on chain.
  - `--offline` and `--json` work.
  - A tampered transcript exits 1.
  - The committed live games replay offline, including the testnet cheat game, which ends `cheat-lie`.
  - The protobuf block time is parsed correctly.
- **Chain verifier** (`test/verify-chain.test.js`, fake chain, no network):
  - A missing birthday, a missing sender check or a foreign key fingerprint is NOT VERIFIED.
  - A second lock memo or a second result memo for the same game fails.
  - A lock gate other than `mined` never verifies on chain.
- **Hardening** (`test/game.test.js`): a duplicated halo cell is a cheat; a failed broadcast that was mined after all is adopted, never re-sent; `TENIZ_LOCK_GATE=none` is refused outside the simulator; the game ends as soon as the honest player has revealed.

**Live testnet evidence (20 Dec 2026, UTC+5).** All games were played through the web UI in headless Chrome against the bot (`scripts/screenshots.js live`).

| # | What | Result |
|---|---|---|
| 0 | New dedicated anchor wallet (`npm run keygen`, birthday 4763582), funded with 0.02 TAZ | ✅ |
| 1 | **Game `2d1de389ab0edc20`** (Ainur vs the bot, 89 shots, Ainur won, both boards legal). Lock memo txid **`ef7234d456ef41da51d55509802c14aec5ecd4aca302d9b4732443db330d045b`**, block **4763633**. Result memo txid **`79b210b8e2ebf5194158a4f5180d85219e7990144d4aeacdb05061fc96ee733a`**, block **4763636**. Transcript: [`examples/live-game-2d1de389ab0edc20.json`](examples/live-game-2d1de389ab0edc20.json) | ✅ |
| 2 | **Game `9fc99c77a1da9d74`**. Lock txid **`56ed3c9eb55f0a8077713ddab35aa69773d3a8c71dbf02ba0ca94ed9cd5c1213`**, block **4763648**. Result txid **`a2c27d720d8fe63e22566cf078bad8ebba73337b1255eaa70e6448ceb527b0ed`**, block **4763652**. Transcript: [`examples/live-game-9fc99c77a1da9d74.json`](examples/live-game-9fc99c77a1da9d74.json) | ✅ |
| 3 | **Game `ea2910c68e519ec8`: a cheat caught on testnet.** The human used the Cheat lab to answer "hit" on water. The server rejected the opening at once (`cheat-lie`, move 1) and the bot won. Lock txid **`8f26a6399bca7ee8ea4c631951c10f6b9bf7e8fb05b9c1cab46bb547ad8a833a`**, block **4763666**. Result txid **`1386293e1ac2193263e600f4fdbfe66633b52ebc243cc1bc03baa5d075a712de`**, block **4763667**. Transcript: [`examples/live-cheat-ea2910c68e519ec8.json`](examples/live-cheat-ea2910c68e519ec8.json). The CLI re-derives the cheat from the hashes alone. | ✅ |
| 3b | **Game `c89bccd541570acd`: a second cheat caught on testnet, recorded for the demo video.** Scripted UI run against the bot; after 7 shots the Cheat lab answered "hit" on water, the proof failed and the bot won (`cheat-lie`). Lock txid **`5da00126c009b89cb06a4fc815426cb182b54738cbec34ccf07d811a54784f37`**, block **4764038** (35 s from lock to first shot). Result txid **`5534f7a44daed05c3ca2b0b3cc47c7891b067d1472414e493a4c05e268842b77`**, block **4764041**. Transcript: [`examples/live-cheat-c89bccd541570acd.json`](examples/live-cheat-c89bccd541570acd.json); `npm run verify` prints ✔ VERIFIED. | ✅ |
| 4 | All transcripts verified with the **standalone CLI** against `testnet.zec.rocks` with the pinned published key (no flags). All 23 checks pass, including "sent by the anchor wallet itself", "the only lock memo for this game" and "first shot after the lock block". | ✅ |
| 5 | Lock → first shot took 66 s on testnet (20 s to prove + 1 block). The UI shows each step ([screenshot](docs/screenshots/lock-live-kk.png)), and the web verifier shows every check ([screenshot](docs/screenshots/verify-live-kk.png)). | ✅ |

Reproduce it yourself (needs only internet access):
```
$ npm run verify -- examples/live-game-2d1de389ab0edc20.json
  ✔ Game record hash                 SHA-256 of the canonical game record = b15a4f21d147fcf4…
  ✔ Lock memo commits to both boards
  ✔ Fair first move                  seat A starts: decided by the hash of lock block 4763633
  ✔ Every shot and answer            89 shots replayed; every answer opened its cell with a valid Merkle proof
  ✔ Board A / Board B                100 cells match the root; legal fleet; every "sunk" was called
  ✔ Viewing key is the published Teñiz anchor key     fingerprint ee8ecc3c494e795f (pinned)
  ✔ Lock: transaction mined on Zcash testnet          height 4763633
  ✔ Lock: viewing key decrypts the memo               TNZ1:L:2d1de389ab0edc20:d6f21e72…:34ef5981…
  ✔ Lock: the only lock memo for this game
  ✔ Lock: sent by the anchor wallet itself
  ✔ Result: viewing key decrypts the memo             TNZ1:R:2d1de389ab0edc20:b15a4f21…:A
  ✔ Result: the only result memo for this game
  ✔ First shot after the lock block
  ✔ Boards were locked before the result was sealed   lock block 4763633 < result block 4763636
✔ VERIFIED: seat A (Ainur) won: fleet-sunk. Boards locked at testnet block 4763633 (2026-12-19T21:00:37.000Z), result sealed at block 4763636.
```

**Manual test (expected results)**
1. `npm run demo`, then **Play the bot** → the placement grid. **Random** fills the fleet. The panel shows the only thing that will be sent: `{"root": "…"}`.
2. **Lock my fleet** → *Locking both boards on Zcash*, with four steps ticking: roots received ✓, transaction sent ✓, locked in block N ✓, first move: …
3. Shoot → *Ship's log* lines like `You · Д5 · hit · proof ✓`. A sunk ship opens its water ring (`+N water cells opened`).
4. Keyboard only: Tab into the enemy grid, move with the arrows, fire with Enter. In placement, R rotates the ship.
5. Cheat lab → *Say "miss" on a hit* → when the bot shoots, the result is **Defeat · You lied about hit or miss**.
6. **Download the game record** → **Verify a game** → all checks ✓. Change one `"result"` in the JSON and verify again → ✕.
7. Switch ҚАЗ / РУС / ENG → all text changes, including the column letters (А–Л / A–J).

## 7. Limitations

- **The server orders the moves.** Zcash does not run the game, as the organisers' category note says. The Teñiz server decides which request came first and keeps the clocks. Timeouts and resignations are **server-attested**: the transcript says so, and the verifier shows them as "attested", not "proven". **Shots are not signed by the players**, so the server could insert or reorder shots; it still cannot change a board or an answer. Every answer, both boards and the verdict *are* proven by hashes.
- **Anchoring proves the boards were fixed before play only to block precision.** The lock block height orders the anchors. Block **times** are set by miners within consensus bounds, so treat them as accurate to minutes. Move timestamps come from the server's clock.
- **The server can see the opened cells as the game goes**, like the opponent can. It never sees an unopened cell of a human board. The **bot's** board is held by the server, so in bot games the server could in principle peek at the bot's own ships. The bot is still bound by the same commitment and proofs: it cannot move ships or lie.
- **Collusion and multi-accounting are not prevented.** Without accounts, the creator could open both seats of a friend game. The leaderboard uses unverified nicknames.
- **The memos are not private from verifiers.** The anchor wallet's viewing key is published so anyone can verify; anyone holding it can read every lock and result memo (game ids, roots, winners). Boards stay hidden until the end-of-game reveal, which is in the public transcript.
- **Lock gate `none` is demo/test only.** Without waiting for the lock block, the first mover would follow from the roots alone, and a server could grind game ids to choose it. The server refuses `TENIZ_LOCK_GATE=none` outside the simulator, and the CLI fails such transcripts.
- **Testnet only and no stakes.** TAZ stakes through ZIP-321 were planned as a stretch goal and are **not implemented**. Teñiz never handles real money.
- **Throughput.** Each game needs two anchors, and one anchor is in flight at a time (about 1 per block, ~75 s), because each one spends the previous one's change. Many simultaneous games queue for their lock; the UI shows the queue position. Mainnet would need batching (one memo for many games via a Merkle tree, as Mör does) or several anchor wallets.
- **Hot anchor key.** See the threat model. The damage is limited to the small balance and junk anchors; past anchors cannot be changed.
- **A lost browser loses the seat.** The board secret is kept only in the browser that placed the fleet. If it is lost, the player cannot answer and forfeits on time. This is the price of the server never seeing the board.
- **Reorgs.** An anchor counts after `TENIZ_MIN_CONF` (1) confirmations; the CLI always re-checks the current chain.
- **Network metadata.** Your IP is visible to the Teñiz server, and the verifier's IP to the lightwalletd it uses.
- **Experimental SDK.** zcash.js 2.0.1 needs the one-line protocol patch, and it only reports mined transactions.

## 8. Submitted version

| | |
|---|---|
| **Repository** | https://github.com/advertising20240-hiii/teniz-zcash |
| **Version** | The full commit hash entered in the buildz.cash submission form (`git rev-parse HEAD`). Judges should check out exactly that commit. |
| **Network** | Zcash testnet; demo mode (`npm run demo`) is a labelled simulation |
| **Demo video** | Posted in the Build Weekend Telegram submission topic (https://t.me/zcashkz/595); the exact message link is in the submission form |
| **Application URL** | Not applicable: live anchoring needs the operator's anchor wallet, so the game is self-hosted (`npm start`). Judges can play the simulated version locally with `npm run demo` and re-verify the live games with `npm run verify`. |

## Architecture

```
Browser (vanilla JS, strict CSP, KK/RU/EN)                       scripts/verify-game.js (standalone)
  board ─► 100 salted cell commitments ─► Merkle root              transcript.json
  │ POST root · shots · answers{opening, proof, halo} · reveal       │ replay (core.js) + lightwalletd + public UFVK
  ▼                                                                  ▼
Express (src/app.js) ── headers, field whitelists, rate limits    GetTransaction · compact block · view-only scan
  │
GameService (src/games.js) ── phases, seats, clocks, bot (src/bot.js), transcripts ── SQLite (node:sqlite, WAL)
  │   rules & verification: public/core.js (the same reducer the verifier replays)
AnchorQueue (src/anchors.js) ── queued → anchoring → anchored | failed → retry
  │
Anchor: zcash.js wallet (src/zcash/anchorWallet.js) | simulated (src/zcash/simAnchor.js)
  │ shielded self-send, memo TNZ1:L:… / TNZ1:R:…
lightwalletd testnet.zec.rocks
```
`public/core.js` (commitments, Merkle proofs, fleet rules, the game reducer, memos, transcripts) is the **same file** in the browser, the server and the CLI.

Screenshots: [home](docs/screenshots/home-kk.png) · [placement](docs/screenshots/place-kk.png) · [locking (live)](docs/screenshots/lock-live-kk.png) · [battle](docs/screenshots/battle-kk.png) · [result (live)](docs/screenshots/result-live-kk.png) · [cheat caught](docs/screenshots/cheat-caught-en.png) · [verify (live)](docs/screenshots/verify-live-kk.png) · [results](docs/screenshots/results-live-kk.png) · [mobile](docs/screenshots/mobile-battle-kk.png)

Docs: [Protocol](docs/PROTOCOL.md). License: [MIT](LICENSE).
