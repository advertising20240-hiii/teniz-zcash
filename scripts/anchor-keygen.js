// Creates Teñiz's dedicated testnet anchor wallet. Never prints the mnemonic.
//   .anchor-wallet.env (gitignored, mode 600): TENIZ_ANCHOR_MNEMONIC - the hot spending key for anchors
//   .env (gitignored): TENIZ_ANCHOR_UFVK, TENIZ_ANCHOR_BIRTHDAY, TENIZ_ANCHOR_ADDRESS - all public information
// Usage: node --no-warnings scripts/anchor-keygen.js [--force]
// (Adapted from Mör's keygen.)
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { openSpendingWallet } from '../src/zcash/anchorWallet.js';

const envPath = new URL('../.env', import.meta.url);
const secretPath = new URL('../.anchor-wallet.env', import.meta.url);
const env = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
if ((existsSync(secretPath) || /^TENIZ_ANCHOR_UFVK=/m.test(env)) && !process.argv.includes('--force')) {
  console.log('An anchor wallet already exists (.anchor-wallet.env / TENIZ_ANCHOR_UFVK). Use --force to replace it.');
  process.exit(0);
}
const url = process.env.LIGHTWALLETD_URL || 'https://testnet.zec.rocks:443';
const mnemonic = generateMnemonic(wordlist, 256);
const w = await openSpendingWallet({ lightwalletdUrl: url, mnemonic });
// The secret goes to its own file first, so a crash can never leave a UFVK without its key.
writeFileSync(secretPath, `TENIZ_ANCHOR_MNEMONIC="${mnemonic}"\n`, { mode: 0o600 });
const kept = env.split(/\r?\n/).filter((l) => l && !/^TENIZ_ANCHOR_(UFVK|BIRTHDAY|ADDRESS)=/.test(l));
kept.push(`TENIZ_ANCHOR_UFVK=${w.ufvk}`, `TENIZ_ANCHOR_BIRTHDAY=${w.birthdayHeight}`, `TENIZ_ANCHOR_ADDRESS=${w.address}`);
writeFileSync(envPath, kept.join('\n') + '\n');
w.signer[Symbol.dispose]?.();
await w.wallet.close();
console.log(`anchor wallet created (birthday ${w.birthdayHeight})`);
console.log(`fund this address with a little TAZ: ${w.address}`);
console.log(`UFVK (public, for verifiers): ${w.ufvk.slice(0, 20)}…  (full value in .env)`);
