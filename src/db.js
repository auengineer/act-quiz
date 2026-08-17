import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_PROFILE_COLORS } from './profiles.js';

// ---------------------------------------------------------------------------
// Migration v2 helpers (profiles + profile_id on every user-data table).
//
// SQLite cannot add a NOT NULL foreign-key column to a populated table, and
// cannot alter a primary key, at all -- both `question_state` and `settings`
// need their primary key changed to include profile_id. So every affected
// table goes through the standard SQLite table-rebuild recipe: create the
// new shape under a temporary name, copy every row across (stamping the
// default profile's id onto it), drop the old table, rename the new one in.
//
// One consequence of that recipe, specific to this migration: `attempts`
// references `sessions(id)` and both tables are being rebuilt. With foreign
// key enforcement ON, `DROP TABLE sessions` fails immediately -- SQLite
// treats it like deleting every row, and attempts' existing rows would be
// orphaned (verified by hand; see task report). SQLite's own documented
// ALTER-TABLE recipe for exactly this situation is to toggle
// `PRAGMA foreign_keys = OFF` for the duration of the rebuild -- and that
// pragma is a documented no-op if set *inside* a transaction, so it has to
// wrap migrate()'s BEGIN/COMMIT rather than live inside it (see migrate()
// below). `PRAGMA foreign_key_check`, run before COMMIT, is the safety net
// that stands in for the enforcement we turned off: any dangling reference
// throws and rolls the whole migration back before it can land.
// ---------------------------------------------------------------------------

function rebuildTable(db, { name, createSql, copySql, indexes = [] }) {
  const tmpName = `${name}__migrating`;
  db.exec(createSql.replace(new RegExp(`\\b${name}\\b`), tmpName));
  db.prepare(copySql).run();
  db.exec(`DROP TABLE ${name}`);
  db.exec(`ALTER TABLE ${tmpName} RENAME TO ${name}`);
  for (const idx of indexes) db.exec(idx);
}

const MIGRATIONS = [
  (db) => {
    db.exec(`
      CREATE TABLE schema_version (version INTEGER NOT NULL);

      CREATE TABLE sessions (
        id           INTEGER PRIMARY KEY,
        mode         TEXT    NOT NULL,
        config_json  TEXT    NOT NULL,
        started_at   INTEGER NOT NULL,
        ended_at     INTEGER
      );

      CREATE TABLE attempts (
        id            INTEGER PRIMARY KEY,
        session_id    INTEGER NOT NULL REFERENCES sessions(id),
        question_id   TEXT    NOT NULL,
        answered_at   INTEGER NOT NULL,
        correct       INTEGER NOT NULL CHECK (correct IN (0, 1)),
        confidence    TEXT    NOT NULL CHECK (confidence IN ('sure', 'unsure')),
        response_json TEXT    NOT NULL,
        elapsed_ms    INTEGER NOT NULL
      );
      CREATE INDEX idx_attempts_question ON attempts(question_id);
      CREATE INDEX idx_attempts_time     ON attempts(answered_at);
      CREATE INDEX idx_attempts_session  ON attempts(session_id);

      CREATE TABLE question_state (
        question_id            TEXT PRIMARY KEY,
        box                    INTEGER NOT NULL DEFAULT 0,
        due_at                 INTEGER,
        last_seen_at           INTEGER,
        times_seen             INTEGER NOT NULL DEFAULT 0,
        times_correct          INTEGER NOT NULL DEFAULT 0,
        last_was_misconception INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE flags (
        id          INTEGER PRIMARY KEY,
        question_id TEXT    NOT NULL,
        created_at  INTEGER NOT NULL,
        reason      TEXT,
        resolved    INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  },

  // v2: profiles, and profile_id threaded onto every user-data table.
  (db) => {
    // Snapshot row counts before touching anything, so we can prove
    // afterward that the rebuild lost nothing. A mismatch throws, which
    // rolls the whole transaction back -- see migrate() -- rather than
    // leaving a partially migrated (i.e. silently truncated) database.
    const countOf = (table) => db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c;
    const before = {
      sessions: countOf('sessions'),
      attempts: countOf('attempts'),
      question_state: countOf('question_state'),
      flags: countOf('flags'),
    };

    db.exec(`
      CREATE TABLE profiles (
        id           INTEGER PRIMARY KEY,
        name         TEXT    NOT NULL UNIQUE,
        color        TEXT    NOT NULL,
        created_at   INTEGER NOT NULL,
        last_used_at INTEGER
      );
    `);

    // Create the default profile FIRST so every row rebuilt below has a
    // valid, already-existing profile_id to point at.
    const now = Date.now();
    const insert = db.prepare(
      `INSERT INTO profiles (name, color, created_at) VALUES ('Default', ?, ?)`
    ).run(DEFAULT_PROFILE_COLORS[0], now);
    const defaultProfileId = Number(insert.lastInsertRowid);

    rebuildTable(db, {
      name: 'sessions',
      createSql: `
        CREATE TABLE sessions (
          id           INTEGER PRIMARY KEY,
          profile_id   INTEGER NOT NULL REFERENCES profiles(id),
          mode         TEXT    NOT NULL,
          config_json  TEXT    NOT NULL,
          started_at   INTEGER NOT NULL,
          ended_at     INTEGER
        );
      `,
      copySql: `
        INSERT INTO sessions__migrating (id, profile_id, mode, config_json, started_at, ended_at)
        SELECT id, ${defaultProfileId}, mode, config_json, started_at, ended_at FROM sessions
      `,
      indexes: ['CREATE INDEX idx_sessions_profile ON sessions(profile_id)'],
    });

    rebuildTable(db, {
      name: 'attempts',
      createSql: `
        CREATE TABLE attempts (
          id            INTEGER PRIMARY KEY,
          profile_id    INTEGER NOT NULL REFERENCES profiles(id),
          session_id    INTEGER NOT NULL REFERENCES sessions(id),
          question_id   TEXT    NOT NULL,
          answered_at   INTEGER NOT NULL,
          correct       INTEGER NOT NULL CHECK (correct IN (0, 1)),
          confidence    TEXT    NOT NULL CHECK (confidence IN ('sure', 'unsure')),
          response_json TEXT    NOT NULL,
          elapsed_ms    INTEGER NOT NULL
        );
      `,
      copySql: `
        INSERT INTO attempts__migrating
          (id, profile_id, session_id, question_id, answered_at, correct, confidence, response_json, elapsed_ms)
        SELECT id, ${defaultProfileId}, session_id, question_id, answered_at, correct, confidence, response_json, elapsed_ms
        FROM attempts
      `,
      indexes: [
        'CREATE INDEX idx_attempts_question ON attempts(question_id)',
        'CREATE INDEX idx_attempts_time     ON attempts(answered_at)',
        'CREATE INDEX idx_attempts_session  ON attempts(session_id)',
        'CREATE INDEX idx_attempts_profile  ON attempts(profile_id)',
      ],
    });

    rebuildTable(db, {
      name: 'question_state',
      createSql: `
        CREATE TABLE question_state (
          profile_id              INTEGER NOT NULL REFERENCES profiles(id),
          question_id             TEXT    NOT NULL,
          box                     INTEGER NOT NULL DEFAULT 0,
          due_at                  INTEGER,
          last_seen_at            INTEGER,
          times_seen              INTEGER NOT NULL DEFAULT 0,
          times_correct           INTEGER NOT NULL DEFAULT 0,
          last_was_misconception  INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (profile_id, question_id)
        );
      `,
      copySql: `
        INSERT INTO question_state__migrating
          (profile_id, question_id, box, due_at, last_seen_at, times_seen, times_correct, last_was_misconception)
        SELECT ${defaultProfileId}, question_id, box, due_at, last_seen_at, times_seen, times_correct, last_was_misconception
        FROM question_state
      `,
    });

    rebuildTable(db, {
      name: 'flags',
      createSql: `
        CREATE TABLE flags (
          id          INTEGER PRIMARY KEY,
          profile_id  INTEGER NOT NULL REFERENCES profiles(id),
          question_id TEXT    NOT NULL,
          created_at  INTEGER NOT NULL,
          reason      TEXT,
          resolved    INTEGER NOT NULL DEFAULT 0
        );
      `,
      copySql: `
        INSERT INTO flags__migrating (id, profile_id, question_id, created_at, reason, resolved)
        SELECT id, ${defaultProfileId}, question_id, created_at, reason, resolved FROM flags
      `,
    });

    rebuildTable(db, {
      name: 'settings',
      createSql: `
        CREATE TABLE settings (
          profile_id INTEGER NOT NULL REFERENCES profiles(id),
          key        TEXT    NOT NULL,
          value      TEXT    NOT NULL,
          PRIMARY KEY (profile_id, key)
        );
      `,
      copySql: `
        INSERT INTO settings__migrating (profile_id, key, value)
        SELECT ${defaultProfileId}, key, value FROM settings
      `,
    });

    const after = {
      sessions: countOf('sessions'),
      attempts: countOf('attempts'),
      question_state: countOf('question_state'),
      flags: countOf('flags'),
    };

    for (const table of Object.keys(before)) {
      if (before[table] !== after[table]) {
        throw new Error(
          `migration v2: row count mismatch in "${table}" -- before=${before[table]} ` +
          `after=${after[table]}. Refusing to commit; the transaction will roll back.`
        );
      }
    }
  },
];

export const CURRENT_SCHEMA_VERSION = MIGRATIONS.length;

function hasSchemaVersionTable(db) {
  const row = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'").get();
  return !!row;
}

function getCurrentVersion(db) {
  if (!hasSchemaVersionTable(db)) return 0;
  const row = db.prepare('SELECT version FROM schema_version').get();
  return row ? row.version : 0;
}

export function migrate(db) {
  const currentVersion = getCurrentVersion(db);
  if (currentVersion >= CURRENT_SCHEMA_VERSION) return;

  // `PRAGMA foreign_keys` is a documented no-op when set inside a
  // transaction, so it must wrap BEGIN/COMMIT rather than live inside it.
  // See the migration-v2 comment above for why this migration needs it OFF
  // at all. The whole migration is still one atomic unit: every actual
  // schema/data change happens between BEGIN and COMMIT below, and any
  // failure (including the foreign_key_check just before COMMIT) rolls the
  // transaction back, leaving the database exactly as it was.
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN');
    try {
      for (let v = currentVersion; v < CURRENT_SCHEMA_VERSION; v++) {
        MIGRATIONS[v](db);
      }
      if (currentVersion === 0) {
        db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(CURRENT_SCHEMA_VERSION);
      } else {
        db.prepare('UPDATE schema_version SET version = ?').run(CURRENT_SCHEMA_VERSION);
      }

      // Safety net for the enforcement we turned off above: scan the whole
      // database for dangling foreign keys before committing. Any violation
      // throws here, which rolls the transaction back instead of landing a
      // corrupted migration.
      const violations = db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length > 0) {
        throw new Error(`migrate: foreign key violations after migration: ${JSON.stringify(violations)}`);
      }

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

function isMemoryPath(path) {
  return path === ':memory:' || path.startsWith('file::memory:');
}

export function openDb(path = 'data/progress.db') {
  if (!isMemoryPath(path)) {
    mkdirSync(dirname(path), { recursive: true });
  }

  const db = new DatabaseSync(path);

  if (!isMemoryPath(path)) {
    db.exec('PRAGMA journal_mode = WAL');
  }
  db.exec('PRAGMA foreign_keys = ON');

  migrate(db);

  return db;
}
