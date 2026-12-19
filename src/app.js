// HTTP API + static UI. Kept separate from server.js so tests can mount it in-process.
import express from 'express';
import { join } from 'node:path';
import { ROOT } from './config.js';
import { HttpError } from './games.js';

export const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/** Fixed-window limiter keyed by client IP, held in memory only (never written to disk or logs). */
export function rateLimiter({ windowMs, max }) {
  const hits = new Map();
  return (req, res, next) => {
    const key = req.ip ?? 'unknown';
    const t = Date.now();
    const h = hits.get(key);
    if (!h || t - h.start > windowMs) hits.set(key, { start: t, n: 1 });
    else if (++h.n > max) return res.status(429).json({ error: 'too many requests, try again in a minute' });
    if (hits.size > 10_000) hits.clear();
    next();
  };
}

const bearer = (req) => {
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(req.get('authorization') ?? '');
  return m ? m[1] : null;
};

/** Rejects bodies with keys outside `allowed` (so nothing secret is sent by mistake). */
const only = (body, allowed) => {
  const extra = Object.keys(body ?? {}).filter((k) => !allowed.includes(k));
  if (extra.length) throw new HttpError(400, `unexpected field(s): ${extra.join(', ')}`);
  return body ?? {};
};

export function createApp({ games, anchors, anchor, config }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', 'strong');
  app.use((req, res, next) => {
    res.set({
      'content-security-policy': CSP,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin',
      'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
      'cache-control': req.path.startsWith('/api/') ? 'no-store' : 'no-cache',
    });
    next();
  });
  app.use(express.json({ limit: '24kb' }));

  const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message, details: e.details });
    console.error('[api]', e?.message ?? e);
    res.status(500).json({ error: 'internal error' });
  });
  const simulated = anchor.kind === 'simulated';
  const actions = rateLimiter({ windowMs: 60_000, max: 600 });

  app.get('/api/config', (_req, res) => res.json({
    network: anchor.network, anchor: anchor.kind, simulated, lockGate: config.lockGate,
    turnSeconds: config.turnSeconds, revealSeconds: config.revealSeconds,
    anchorKeyFingerprint: anchors.anchorKey.fingerprint, lightwalletd: simulated ? null : config.lightwalletdUrl,
  }));

  app.get('/api/anchor-key', (_req, res) => res.json({
    network: anchor.network, simulated, ufvk: anchor.ufvk, fingerprint: anchors.anchorKey.fingerprint,
    address: config.anchorAddress || anchor.address, birthdayHeight: anchor.birthdayHeight ?? null,
    lightwalletd: simulated ? null : config.lightwalletdUrl,
    note: 'Unified Full Viewing Key of the Teñiz anchor wallet. It reveals only this wallet\'s anchor transactions, whose memos hold board roots and transcript hashes. It cannot spend.',
  }));

  app.post('/api/games', rateLimiter({ windowMs: 60_000, max: config.gamesPerMinute }), wrap(async (req, res) => {
    const b = only(req.body, ['mode', 'nick']);
    res.status(201).json(await games.create({ mode: b.mode, nick: b.nick }));
  }));

  app.post('/api/games/:id/join', rateLimiter({ windowMs: 60_000, max: 20 }), wrap(async (req, res) => {
    const b = only(req.body, ['code', 'nick']);
    res.json(await games.join(req.params.id, b));
  }));

  app.get('/api/games/:id', rateLimiter({ windowMs: 60_000, max: 400 }), wrap(async (req, res) => {
    const after = req.query.after !== undefined ? Number.parseInt(String(req.query.after), 10) : undefined;
    const wait = Math.min(25_000, Math.max(0, Number.parseInt(String(req.query.wait ?? '0'), 10) || 0));
    res.json(await games.getView(req.params.id, bearer(req), after, wait));
  }));

  app.post('/api/games/:id/commit', actions, wrap(async (req, res) => {
    const b = only(req.body, ['root']);
    res.json(await games.commit(req.params.id, bearer(req), b));
  }));
  app.post('/api/games/:id/shot', actions, wrap(async (req, res) => {
    const b = only(req.body, ['n', 'x', 'y']);
    res.json(await games.shoot(req.params.id, bearer(req), b));
  }));
  app.post('/api/games/:id/answer', actions, wrap(async (req, res) => {
    const b = only(req.body, ['n', 'result', 'occupied', 'salt', 'proof', 'halo']);
    res.json(await games.answer(req.params.id, bearer(req), b));
  }));
  app.post('/api/games/:id/reveal', actions, wrap(async (req, res) => {
    const b = only(req.body, ['cells']);
    res.json(await games.reveal(req.params.id, bearer(req), b));
  }));
  app.post('/api/games/:id/resign', actions, wrap(async (req, res) => {
    only(req.body, []);
    res.json(await games.resign(req.params.id, bearer(req)));
  }));

  app.get('/api/games/:id/transcript', wrap(async (req, res) => {
    const t = await games.transcript(req.params.id);
    if (req.query.download !== undefined) res.set('content-disposition', `attachment; filename="teniz-${t.body.gameId}.json"`);
    res.json(t);
  }));

  app.get('/api/games', wrap(async (req, res) => {
    res.json({ network: anchor.network, simulated, games: games.list(Number(req.query.limit) || 20), leaderboard: games.leaderboard(), stats: games.stats(), anchors: anchors.stats() });
  }));

  app.get('/api/anchors/:txid', rateLimiter({ windowMs: 60_000, max: 60 }), wrap(async (req, res) => {
    const r = await anchors.lookupTx(String(req.params.txid).toLowerCase());
    if (!r) throw new HttpError(404, 'not an anchor transaction of this server');
    res.json(r);
  }));

  app.get('/api/health', (_req, res) => res.json({ ok: true, anchor: anchor.kind, tipHeight: anchor.tipHeight?.() ?? null }));

  app.use(express.static(join(ROOT, 'public'), { extensions: ['html'] }));
  app.use('/api', (_req, res) => res.status(404).json({ error: 'not found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error('[http]', err.message);
    res.status(status).json({ error: status === 413 ? 'request too large' : status === 400 ? 'malformed request' : status === 404 ? 'not found' : 'internal error' });
  });
  return app;
}
