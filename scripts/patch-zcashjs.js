// Postinstall patch for @zcashlabs/zcash.js@2.0.1.
// The public testnet lightwalletd (testnet.zec.rocks, ECC LightWalletD v0.7.0) reports
// lightwallet_protocol_version "v0.7.0", while the SDK only whitelists the pre-release
// tag "v0.7.0-pq.1". Without this patch every wallet/light call fails with PROTOCOL_MISMATCH.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const file = join(root, 'node_modules/@zcashlabs/zcash.js/dist/src/clients/light-server-observation.js');
if (!existsSync(file)) { console.log('[patch-zcashjs] SDK not installed, skipping'); process.exit(0); }
const src = readFileSync(file, 'utf8');
const from = "['v0.5.0', 'v0.6.0', 'v0.7.0-pq.1']";
const to = "['v0.5.0', 'v0.6.0', 'v0.7.0-pq.1', 'v0.7.0']";
if (src.includes(to)) console.log('[patch-zcashjs] already patched');
else if (src.includes(from)) { writeFileSync(file, src.replace(from, to)); console.log('[patch-zcashjs] patched protocol whitelist (+v0.7.0)'); }
else { console.warn('[patch-zcashjs] pattern not found; SDK version changed?'); }
