// SQLite persistence via Node's built-in node:sqlite (no native dependency).
// Stored: game state (roots, moves, openings: all of it ends up public in the transcript), SHA-256
// hashes of the per-seat capability tokens, the bot's own board, and anchor jobs. No IP addresses,
// no accounts, no human player's unrevealed board (the server never receives it).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA secure_delete = ON;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS games (
  id TEXT PRIMARY KEY,              -- 16 hex, appears in memos
  mode TEXT NOT NULL,               -- bot | friend
  phase TEXT NOT NULL,              -- placing | locking | playing | revealing | finished | abandoned
  nick_a TEXT, nick_b TEXT,
  winner TEXT,                      -- A | B | NULL (void / unfinished)
  reason TEXT,
  state TEXT NOT NULL,              -- JSON (see src/games.js)
  bot_secret TEXT,                  -- the server bot's own board until the end (never sent before then)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS games_phase ON games(phase);
CREATE INDEX IF NOT EXISTS games_finished ON games(finished_at);
CREATE TABLE IF NOT EXISTS anchors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id TEXT NOT NULL REFERENCES games(id),
  kind TEXT NOT NULL,               -- lock | result
  memo TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,             -- queued | anchoring | anchored | failed
  txid TEXT,
  sent_at INTEGER,
  expiry_height INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  last_error TEXT,
  mined_height INTEGER,
  block_hash TEXT,
  block_time INTEGER,
  network TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS anchors_status ON anchors(status);
`;

export function openDb(dataDir, file = 'teniz.sqlite') {
  let path = ':memory:';
  if (dataDir !== ':memory:') {
    mkdirSync(dataDir, { recursive: true });
    path = join(dataDir, file);
  }
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  return db;
}

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
