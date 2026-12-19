// Entry point: wires config, DB, anchor (simulated or real Zcash testnet), the anchor queue, the game
// service, the background loop and the HTTP server.
import { join } from 'node:path';
import { ROOT, loadDotEnv, readConfig } from './config.js';
import { openDb } from './db.js';
import { createAnchorQueue } from './anchors.js';
import { createGameService } from './games.js';
import { createApp } from './app.js';
import { createSimAnchor } from './zcash/simAnchor.js';

// `--demo` forces the simulated anchor regardless of .env (works without a wallet).
if (process.argv.includes('--demo')) {
  process.env.TENIZ_ANCHOR = 'sim';
  process.env.TENIZ_DATA_DIR ??= 'data/demo';
}
loadDotEnv();
if (process.env.TENIZ_ANCHOR_MNEMONIC) {
  // The spending key belongs in .anchor-wallet.env only, never in .env or the general environment.
  delete process.env.TENIZ_ANCHOR_MNEMONIC;
  console.warn('[security] TENIZ_ANCHOR_MNEMONIC found in the environment and ignored; keep it in .anchor-wallet.env.');
}
const config = readConfig();

// Structured log: game ids and anchor events only; no IPs, no tokens.
const log = (event, data = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));

async function makeAnchor(db) {
  if (config.anchorKind === 'sim') {
    const { h } = db.prepare('SELECT MAX(mined_height) AS h FROM anchors').get();
    return createSimAnchor({ blockSeconds: config.simBlockSeconds, startHeight: Math.max(3_000_000, (h ?? 0) + 1) });
  }
  if (config.anchorKind !== 'zcashjs') throw new Error(`TENIZ_ANCHOR must be "sim" or "zcashjs" (got ${config.anchorKind})`);
  const secret = loadDotEnv(join(ROOT, '.anchor-wallet.env'), null);
  if (!secret.TENIZ_ANCHOR_MNEMONIC) throw new Error('.anchor-wallet.env with TENIZ_ANCHOR_MNEMONIC is missing; run `npm run keygen` first');
  const { createAnchorWallet } = await import('./zcash/anchorWallet.js');
  const a = await createAnchorWallet({
    lightwalletdUrl: config.lightwalletdUrl,
    mnemonic: secret.TENIZ_ANCHOR_MNEMONIC,
    birthdayHeight: config.birthdayHeight,
    log: (m) => log('anchor', { m: String(m) }),
  });
  delete secret.TENIZ_ANCHOR_MNEMONIC;
  if (config.anchorUfvk && config.anchorUfvk !== a.ufvk) throw new Error('TENIZ_ANCHOR_UFVK in .env does not match the anchor wallet mnemonic');
  return a;
}

const db = openDb(config.dataDir);
const anchor = await makeAnchor(db);
let games;
const anchors = await createAnchorQueue({ db, anchor, config, log, onMined: (a) => games.onAnchorMined(a) });
games = await createGameService({ db, anchors, anchor, config, log });
const app = createApp({ games, anchors, anchor, config });

// Anchoring (a real send takes ~20 s to prove) and game clocks run on separate loops.
async function anchorTick() {
  try { await anchors.tick(); } catch (e) { log('anchors.error', { error: String(e?.message ?? e) }); }
}
let clocksBusy = false;
async function clockTick() {
  if (clocksBusy) return;
  clocksBusy = true;
  try { await games.tick(); } catch (e) { log('games.error', { error: String(e?.message ?? e) }); } finally { clocksBusy = false; }
}
const timer = setInterval(anchorTick, config.pollSeconds * 1000);
const fast = setInterval(() => { if (anchors.wantsWake() && !anchors.isBusy()) anchorTick(); }, 1000);
const clocks = setInterval(clockTick, 1000);
anchorTick();

if (anchor.kind !== 'simulated') {
  const b = await anchor.balance().catch(() => null);
  if (b) log('anchor.balance', { spendableZat: b.spendableZat.toString(), totalZat: b.totalZat.toString() });
}

const server = app.listen(config.port, config.host, () => {
  log('server.started', { url: `http://${config.host}:${config.port}`, anchor: anchor.kind, lockGate: config.lockGate, pid: process.pid });
});

async function shutdown() {
  clearInterval(timer);
  clearInterval(fast);
  clearInterval(clocks);
  server.close();
  await anchor.close?.();
  db.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
