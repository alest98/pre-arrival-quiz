import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS buildings (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  rules_url TEXT NOT NULL,
  current_rules_hash TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS banks (
  id TEXT PRIMARY KEY,
  building_id TEXT NOT NULL REFERENCES buildings (id),
  version INTEGER NOT NULL,
  rules_hash TEXT NOT NULL,
  rules_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (building_id, version)
) STRICT;

CREATE TABLE IF NOT EXISTS bank_questions (
  id TEXT PRIMARY KEY,
  bank_id TEXT NOT NULL REFERENCES banks (id),
  text TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('single', 'multiple')),
  options TEXT NOT NULL,
  correct TEXT NOT NULL,
  passages TEXT NOT NULL,
  section TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('llm', 'fallback'))
) STRICT;

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  bank_id TEXT NOT NULL REFERENCES banks (id),
  guest_ref TEXT NOT NULL,
  number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 3),
  status TEXT NOT NULL CHECK (status IN ('active', 'submitted')),
  final_score REAL,
  passed INTEGER,
  created_at TEXT NOT NULL,
  submitted_at TEXT,
  UNIQUE (bank_id, guest_ref, number)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_active_attempt
  ON attempts (bank_id, guest_ref) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS one_passed_attempt
  ON attempts (bank_id, guest_ref) WHERE passed = 1;

CREATE TABLE IF NOT EXISTS attempt_questions (
  attempt_id TEXT NOT NULL REFERENCES attempts (id),
  position INTEGER NOT NULL,
  weight REAL NOT NULL,
  bank_question_id TEXT NOT NULL REFERENCES bank_questions (id),
  text TEXT NOT NULL,
  type TEXT NOT NULL,
  options TEXT NOT NULL,
  correct TEXT NOT NULL,
  passages TEXT NOT NULL,
  section TEXT NOT NULL,
  PRIMARY KEY (attempt_id, position),
  UNIQUE (attempt_id, bank_question_id)
) STRICT;

CREATE TABLE IF NOT EXISTS attempt_answers (
  attempt_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  selected TEXT NOT NULL,
  score REAL NOT NULL,
  missed INTEGER NOT NULL,
  PRIMARY KEY (attempt_id, position),
  FOREIGN KEY (attempt_id, position) REFERENCES attempt_questions (attempt_id, position)
) STRICT;

CREATE TRIGGER IF NOT EXISTS attempts_submitted_once BEFORE UPDATE ON attempts
WHEN OLD.status = 'submitted'
BEGIN SELECT RAISE(ABORT, 'immutable: attempts'); END;

CREATE TRIGGER IF NOT EXISTS attempts_identity BEFORE UPDATE OF id, bank_id, guest_ref, number ON attempts
BEGIN SELECT RAISE(ABORT, 'immutable: attempts'); END;

CREATE TRIGGER IF NOT EXISTS attempts_no_delete BEFORE DELETE ON attempts
BEGIN SELECT RAISE(ABORT, 'immutable: attempts'); END;
`;

const FROZEN_TABLES = ['banks', 'bank_questions', 'attempt_questions', 'attempt_answers'];

const FREEZE = FROZEN_TABLES.flatMap((table) =>
  ['UPDATE', 'DELETE'].map(
    (action) => `
CREATE TRIGGER IF NOT EXISTS ${table}_no_${action.toLowerCase()} BEFORE ${action} ON ${table}
BEGIN SELECT RAISE(ABORT, 'immutable: ${table}'); END;`,
  ),
).join('\n');

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA + FREEZE);
  return db;
}

/** Runs synchronous work atomically. Not reentrant. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
