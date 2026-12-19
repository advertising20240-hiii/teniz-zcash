// Shared test harness: an in-memory DB, a simulated chain and the game service, plus an honest client.
import { openDb } from '../src/db.js';
import { readConfig } from '../src/config.js';
import { createSimAnchor } from '../src/zcash/simAnchor.js';
import { createAnchorQueue } from '../src/anchors.js';
import { createGameService } from '../src/games.js';
import { commitBoard, randomFleet, honestAnswer, revealCells } from '../public/core.js';

export function seeded(seed = 1) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

export async function harness(env = {}, { rand = seeded(7) } = {}) {
  let t = 1_800_000_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const config = readConfig({ TENIZ_DATA_DIR: ':memory:', TENIZ_ANCHOR: 'sim', ...env });
  const db = openDb(':memory:');
  const anchor = createSimAnchor({ blockSeconds: 0, now: clock.now });
  let games;
  const anchors = await createAnchorQueue({ db, anchor, config, now: clock.now, onMined: (a) => games.onAnchorMined(a) });
  games = await createGameService({ db, anchors, anchor, config, now: clock.now, rand });
  /** Mines pending anchors: send, one block, reconcile. */
  async function mine() {
    for (let k = 0; k < 4; k++) { await anchors.tick(); anchor.mineBlock(1); await anchors.tick(); }
  }
  return { db, anchor, anchors, games, config, clock, mine };
}

/** An honest browser: keeps its secret board and answers/reveals exactly like public/play.js. */
export async function honestClient(games, gameId, token, seat, occupancy) {
  const board = await commitBoard(gameId, seat, occupancy ?? randomFleet(seeded(seat === 'A' ? 11 : 22)));
  return {
    board, token, seat,
    commit: () => games.commit(gameId, token, { root: board.root }),
    answerFor: (v) => honestAnswer(board, v.known[seat], v.pending.n, v.pending.x, v.pending.y),
    answer: (v, patch = {}) => games.answer(gameId, token, { ...honestAnswer(board, v.known[seat], v.pending.n, v.pending.x, v.pending.y), ...patch }),
    reveal: (cells = revealCells(board)) => games.reveal(gameId, token, { cells }),
  };
}
