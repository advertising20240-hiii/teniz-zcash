// Central configuration. Every value comes from the environment (see .env.example).
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Minimal .env loader (no dependency). Existing process.env values win. Returns the parsed keys. */
export function loadDotEnv(path = join(ROOT, '.env'), target = process.env) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '').trim();
    out[m[1]] = v;
    if (target && target[m[1]] === undefined) target[m[1]] = v;
  }
  return out;
}

const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));

export function readConfig(env = process.env) {
  const anchorKind = env.TENIZ_ANCHOR || 'sim'; // 'sim' | 'zcashjs'
  const sim = anchorKind === 'sim';
  return {
    port: int(env.PORT, 8791),
    host: env.HOST || '127.0.0.1',
    dataDir: env.TENIZ_DATA_DIR === ':memory:' ? ':memory:' : resolve(ROOT, env.TENIZ_DATA_DIR || 'data'),
    anchorKind,
    lightwalletdUrl: env.LIGHTWALLETD_URL || 'https://testnet.zec.rocks:443',
    anchorUfvk: env.TENIZ_ANCHOR_UFVK || '',
    anchorAddress: env.TENIZ_ANCHOR_ADDRESS || '',
    birthdayHeight: env.TENIZ_ANCHOR_BIRTHDAY ? int(env.TENIZ_ANCHOR_BIRTHDAY) : undefined,
    // 'mined': no shot until the lock transaction is mined; its block hash picks who starts.
    // 'none' : play starts at once; the lock is anchored in the background (first mover from the roots).
    // 'none' lets the second committer grind the first-move coin (re-salt until it starts) and lets play
    // begin before the lock is mined, so it is refused outside the simulated demo/test chain.
    lockGate: env.TENIZ_LOCK_GATE === 'none' && sim ? 'none' : 'mined',
    turnSeconds: int(env.TENIZ_TURN_SECONDS, 120),
    revealSeconds: int(env.TENIZ_REVEAL_SECONDS, 120),
    placeMinutes: int(env.TENIZ_PLACE_MINUTES, 30),
    lockTimeoutMinutes: int(env.TENIZ_LOCK_TIMEOUT_MINUTES, 20),
    minConfirmations: int(env.TENIZ_MIN_CONF, 1),
    pollSeconds: int(env.TENIZ_POLL_SECONDS, sim ? 1 : 10),
    simBlockSeconds: int(env.TENIZ_SIM_BLOCK_SECONDS, 5),
    lostSendMs: int(env.TENIZ_LOST_SEND_SECONDS, 120) * 1000,
    unminedTimeoutMs: int(env.TENIZ_UNMINED_TIMEOUT_MIN, 60) * 60_000,
    backoff: { baseMs: int(env.TENIZ_RETRY_BASE_SECONDS, 30) * 1000, capMs: int(env.TENIZ_RETRY_CAP_SECONDS, 900) * 1000 },
    gamesPerMinute: int(env.TENIZ_GAMES_PER_MIN, 10),
  };
}
