// The published Teñiz anchor wallet (testnet). The verifier pins this key by default, so a transcript
// that carries some other wallet's viewing key can never print VERIFIED unless the user explicitly
// overrides it (--expect-fingerprint <fp> --birthday <height>). These are public values; the UFVK
// itself is in the README and at GET /api/anchor-key.
export const PUBLISHED_ANCHOR = Object.freeze({
  network: 'testnet',
  fingerprint: 'ee8ecc3c494e795f',
  birthdayHeight: 4763582,
});
