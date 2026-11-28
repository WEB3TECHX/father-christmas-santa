import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(process.env.SANTA_DB_PATH || path.join(DATA_DIR, 'santa.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  x_username     TEXT NOT NULL UNIQUE,
  wallet_address TEXT NOT NULL UNIQUE,
  balance        INTEGER NOT NULL DEFAULT 0,
  referral_code  TEXT NOT NULL UNIQUE,
  referred_by    INTEGER REFERENCES users(id),
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tasks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  type        TEXT NOT NULL DEFAULT 'FOLLOW',      -- FOLLOW | LIKE | COMMENT | RETWEET
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  link        TEXT NOT NULL,
  reward      INTEGER NOT NULL DEFAULT 5000,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS task_attempts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id     INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  started_at  INTEGER NOT NULL,
  UNIQUE(user_id, task_id)
);

CREATE TABLE IF NOT EXISTS completions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id      INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  reward       INTEGER NOT NULL,
  completed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS transactions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount      INTEGER NOT NULL,
  type        TEXT NOT NULL,        -- TASK | REFERRAL | SPIN
  description TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS spins (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  prize      INTEGER NOT NULL,
  spin_date  TEXT NOT NULL,          -- YYYY-MM-DD
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS admins (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
  admin_id   INTEGER REFERENCES admins(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tx_user    ON transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_comp_user  ON completions(user_id);
CREATE INDEX IF NOT EXISTS idx_spins_user ON spins(user_id, spin_date);
CREATE INDEX IF NOT EXISTS idx_users_bal ON users(balance DESC);
CREATE INDEX IF NOT EXISTS idx_users_ref ON users(referred_by);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_x_lower ON users(lower(x_username));
`);

// Preserve completion history while allowing a task to be completed again later.
const completionIndexes = db.pragma("index_list('completions')");
if (completionIndexes.some((index) => index.unique)) {
  const migrateCompletions = db.transaction(() => {
    db.exec(`
      CREATE TABLE completions_rebuild (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        task_id      INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        reward       INTEGER NOT NULL,
        completed_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO completions_rebuild (id, user_id, task_id, reward, completed_at)
        SELECT id, user_id, task_id, reward, completed_at FROM completions ORDER BY id;
      DROP TABLE completions;
      ALTER TABLE completions_rebuild RENAME TO completions;
      CREATE INDEX idx_comp_user ON completions(user_id);
    `);
  });
  migrateCompletions.immediate();
}

db.exec(`
  DELETE FROM task_attempts
  WHERE EXISTS (
    SELECT 1 FROM completions c
    WHERE c.user_id = task_attempts.user_id AND c.task_id = task_attempts.task_id
  );
`);

export default db;
