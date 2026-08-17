import { test } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate, CURRENT_SCHEMA_VERSION } from '../src/db.js';

// A freshly opened (:memory:) db runs every migration immediately, so it
// already has exactly one profile (the migration's auto-created "Default")
// to hang raw-SQL fixture rows off of in the tests below that talk to the
// schema directly instead of going through src/profiles.js.
function defaultProfileId(db) {
  return db.prepare('SELECT id FROM profiles ORDER BY id ASC LIMIT 1').get().id;
}

test('creates every table on a fresh database', () => {
  const db = openDb(':memory:');
  const names = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  for (const t of ['sessions','attempts','question_state','flags','settings','schema_version','profiles'])
    assert.ok(names.includes(t), `missing table ${t}`);
});

test('creates the attempts indexes', () => {
  const db = openDb(':memory:');
  const idx = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name);
  for (const i of ['idx_attempts_question','idx_attempts_time','idx_attempts_session'])
    assert.ok(idx.includes(i), `missing index ${i}`);
});

test('records the current schema version exactly once', () => {
  const db = openDb(':memory:');
  const rows = db.prepare('SELECT version FROM schema_version').all();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].version, CURRENT_SCHEMA_VERSION);
});

test('migrate is idempotent and preserves data', () => {
  const db = openDb(':memory:');
  const pid = defaultProfileId(db);
  db.prepare(`INSERT INTO sessions (profile_id, mode, config_json, started_at)
              VALUES (?,'adaptive','{}',1)`).run(pid);
  migrate(db);
  migrate(db);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM sessions').get().c, 1);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM schema_version').get().c, 1);
  assert.strictEqual(
    db.prepare('SELECT version FROM schema_version').get().version, CURRENT_SCHEMA_VERSION);
});

test('enforces the attempts -> sessions foreign key', () => {
  const db = openDb(':memory:');
  const pid = defaultProfileId(db);
  assert.throws(() => db.prepare(
    `INSERT INTO attempts (profile_id, session_id, question_id, answered_at, correct,
       confidence, response_json, elapsed_ms)
     VALUES (?,999,'q',1,1,'sure','{}',100)`).run(pid), /FOREIGN KEY/i);
});

test('attempts reject an invalid confidence value', () => {
  const db = openDb(':memory:');
  const pid = defaultProfileId(db);
  db.prepare(`INSERT INTO sessions (id, profile_id, mode, config_json, started_at)
              VALUES (1,?,'adaptive','{}',1)`).run(pid);
  assert.throws(() => db.prepare(
    `INSERT INTO attempts (profile_id, session_id, question_id, answered_at, correct,
       confidence, response_json, elapsed_ms)
     VALUES (?,1,'q',1,1,'maybe','{}',100)`).run(pid), /CHECK|constraint/i);
});

test('attempts reject a non-boolean correct value', () => {
  const db = openDb(':memory:');
  const pid = defaultProfileId(db);
  db.prepare(`INSERT INTO sessions (id, profile_id, mode, config_json, started_at)
              VALUES (1,?,'adaptive','{}',1)`).run(pid);
  assert.throws(() => db.prepare(
    `INSERT INTO attempts (profile_id, session_id, question_id, answered_at, correct,
       confidence, response_json, elapsed_ms)
     VALUES (?,1,'q',1,7,'sure','{}',100)`).run(pid), /CHECK|constraint/i);
});

test('accepts a well-formed attempt', () => {
  const db = openDb(':memory:');
  const pid = defaultProfileId(db);
  db.prepare(`INSERT INTO sessions (id, profile_id, mode, config_json, started_at)
              VALUES (1,?,'adaptive','{}',1)`).run(pid);
  db.prepare(`INSERT INTO attempts (profile_id, session_id, question_id, answered_at, correct,
       confidence, response_json, elapsed_ms)
     VALUES (?,1,'english-001',1700000000000,1,'sure','{"choice":1}',5000)`).run(pid);
  const row = db.prepare('SELECT * FROM attempts').get();
  assert.strictEqual(row.question_id, 'english-001');
  assert.strictEqual(row.confidence, 'sure');
  assert.strictEqual(row.correct, 1);
  assert.strictEqual(row.profile_id, pid);
});

test('question_state defaults are applied', () => {
  const db = openDb(':memory:');
  const pid = defaultProfileId(db);
  db.prepare(`INSERT INTO question_state (profile_id, question_id) VALUES (?, 'english-001')`).run(pid);
  const row = db.prepare('SELECT * FROM question_state').get();
  assert.strictEqual(row.box, 0);
  assert.strictEqual(row.times_seen, 0);
  assert.strictEqual(row.times_correct, 0);
  assert.strictEqual(row.last_was_misconception, 0);
  assert.strictEqual(row.due_at, null);
});

test('settings enforces a unique (profile_id, key) pair', () => {
  const db = openDb(':memory:');
  const pid = defaultProfileId(db);
  db.prepare(`INSERT INTO settings (profile_id, key, value) VALUES (?, 'quiz_length','20')`).run(pid);
  assert.throws(() => db.prepare(
    `INSERT INTO settings (profile_id, key, value) VALUES (?, 'quiz_length','30')`).run(pid),
    /UNIQUE|constraint/i);
});

test('a file-backed database persists across connections and is not recreated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'act-db-'));
  const path = join(dir, 'nested', 'progress.db');
  try {
    const db1 = openDb(path);
    const pid = defaultProfileId(db1);
    db1.prepare(`INSERT INTO sessions (profile_id, mode, config_json, started_at)
                 VALUES (?,'adaptive','{}',42)`).run(pid);
    db1.close();

    const db2 = openDb(path);
    assert.strictEqual(db2.prepare('SELECT COUNT(*) c FROM sessions').get().c, 1,
      'reopening must not wipe existing data');
    assert.strictEqual(db2.prepare('SELECT started_at FROM sessions').get().started_at, 42);
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Migration v2: profiles + profile_id, and the row-count safety net.
// ---------------------------------------------------------------------------

test('migration v2 creates exactly one Default profile', () => {
  const db = openDb(':memory:');
  const profiles = db.prepare('SELECT * FROM profiles').all();
  assert.strictEqual(profiles.length, 1);
  assert.strictEqual(profiles[0].name, 'Default');
  assert.strictEqual(typeof profiles[0].color, 'string');
  assert.ok(profiles[0].color.length > 0);
  assert.ok(Number.isInteger(profiles[0].created_at));
  assert.strictEqual(profiles[0].last_used_at, null);
});

test('migration v2 creates the profile-scoped indexes', () => {
  const db = openDb(':memory:');
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name);
  assert.ok(idx.includes('idx_attempts_profile'), 'missing idx_attempts_profile');
  assert.ok(idx.includes('idx_sessions_profile'), 'missing idx_sessions_profile');
});

test('question_state primary key is (profile_id, question_id): two profiles can share a question id', () => {
  const db = openDb(':memory:');
  const a = db.prepare(`INSERT INTO profiles (name, color, created_at) VALUES ('A','#111',1)`).run().lastInsertRowid;
  const b = db.prepare(`INSERT INTO profiles (name, color, created_at) VALUES ('B','#222',2)`).run().lastInsertRowid;
  db.prepare(`INSERT INTO question_state (profile_id, question_id, box) VALUES (?, 'q1', 1)`).run(a);
  db.prepare(`INSERT INTO question_state (profile_id, question_id, box) VALUES (?, 'q1', 3)`).run(b);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM question_state').get().c, 2);
  assert.throws(() => db.prepare(
    `INSERT INTO question_state (profile_id, question_id, box) VALUES (?, 'q1', 9)`).run(a),
    /UNIQUE|constraint/i, 'the SAME profile must not be able to duplicate a question_id');
});

test('settings primary key is (profile_id, key): two profiles can each save the same key', () => {
  const db = openDb(':memory:');
  const a = db.prepare(`INSERT INTO profiles (name, color, created_at) VALUES ('A','#111',1)`).run().lastInsertRowid;
  const b = db.prepare(`INSERT INTO profiles (name, color, created_at) VALUES ('B','#222',2)`).run().lastInsertRowid;
  db.prepare(`INSERT INTO settings (profile_id, key, value) VALUES (?, 'window', '5')`).run(a);
  db.prepare(`INSERT INTO settings (profile_id, key, value) VALUES (?, 'window', '30')`).run(b);
  assert.strictEqual(
    db.prepare('SELECT value FROM settings WHERE profile_id = ?').get(a).value, '5');
  assert.strictEqual(
    db.prepare('SELECT value FROM settings WHERE profile_id = ?').get(b).value, '30');
});

// Builds a v1-only schema by hand (mirrors MIGRATIONS[0] before this task)
// to simulate a real pre-existing, populated database, then runs migrate()
// on it -- this is the scenario the task brief calls out as the one that
// must never lose data.
function buildV1Db() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE schema_version (version INTEGER NOT NULL);
    INSERT INTO schema_version (version) VALUES (1);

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
  return db;
}

test('migrating a populated v1 database preserves every row and assigns them all to Default', () => {
  const db = buildV1Db();

  db.prepare(`INSERT INTO sessions (id, mode, config_json, started_at, ended_at) VALUES (1,'adaptive','{}',1,2)`).run();
  db.prepare(`INSERT INTO sessions (id, mode, config_json, started_at, ended_at) VALUES (2,'mock','{}',3,4)`).run();
  for (let i = 0; i < 5; i++) {
    db.prepare(`INSERT INTO attempts (session_id, question_id, answered_at, correct, confidence, response_json, elapsed_ms)
      VALUES (1, ?, ?, ?, 'sure', '{}', 100)`).run(`q${i}`, 10 + i, i % 2);
  }
  db.prepare(`INSERT INTO question_state (question_id, box, times_seen, times_correct) VALUES ('q0', 1, 1, 1)`).run();
  db.prepare(`INSERT INTO question_state (question_id, box, times_seen, times_correct) VALUES ('q1', 0, 1, 0)`).run();
  db.prepare(`INSERT INTO flags (question_id, created_at, reason) VALUES ('q0', 5, 'bad wording')`).run();
  db.prepare(`INSERT INTO settings (key, value) VALUES ('window', '15')`).run();

  const before = {
    sessions: db.prepare('SELECT COUNT(*) c FROM sessions').get().c,
    attempts: db.prepare('SELECT COUNT(*) c FROM attempts').get().c,
    question_state: db.prepare('SELECT COUNT(*) c FROM question_state').get().c,
    flags: db.prepare('SELECT COUNT(*) c FROM flags').get().c,
    settings: db.prepare('SELECT COUNT(*) c FROM settings').get().c,
  };

  migrate(db);

  const after = {
    sessions: db.prepare('SELECT COUNT(*) c FROM sessions').get().c,
    attempts: db.prepare('SELECT COUNT(*) c FROM attempts').get().c,
    question_state: db.prepare('SELECT COUNT(*) c FROM question_state').get().c,
    flags: db.prepare('SELECT COUNT(*) c FROM flags').get().c,
    settings: db.prepare('SELECT COUNT(*) c FROM settings').get().c,
  };

  assert.deepStrictEqual(after, before, 'no row may be lost or duplicated by the migration');

  const profiles = db.prepare('SELECT * FROM profiles').all();
  assert.strictEqual(profiles.length, 1);
  assert.strictEqual(profiles[0].name, 'Default');
  const defaultId = profiles[0].id;

  for (const table of ['sessions', 'attempts', 'question_state', 'flags', 'settings']) {
    const rows = db.prepare(`SELECT profile_id FROM ${table}`).all();
    assert.ok(rows.length > 0, `precondition: ${table} must have rows to check`);
    for (const r of rows) {
      assert.strictEqual(r.profile_id, defaultId, `every pre-existing ${table} row must belong to Default`);
    }
  }

  assert.deepStrictEqual(db.prepare('PRAGMA foreign_key_check').all(), [],
    'migration must not leave any dangling foreign keys');
  assert.strictEqual(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1,
    'foreign key enforcement must be restored to ON after migration');
});

test('a mid-migration row-count mismatch throws and rolls back, losing nothing', () => {
  // Simulates the exact failure mode the brief calls catastrophic: a botched
  // table rebuild that drops a row. Rather than mutate db.js's real
  // migration to inject a fault, this test proves the SAME mechanism
  // migrate() relies on (assert row counts inside the transaction, throw on
  // mismatch, rely on ROLLBACK) actually prevents data loss when a rebuild
  // step is wrong.
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY, v TEXT NOT NULL)');
  db.prepare(`INSERT INTO sessions (v) VALUES ('a')`).run();
  db.prepare(`INSERT INTO sessions (v) VALUES ('b')`).run();
  db.prepare(`INSERT INTO sessions (v) VALUES ('c')`).run();

  const before = db.prepare('SELECT COUNT(*) c FROM sessions').get().c;

  let caught = null;
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN');
    try {
      db.exec('CREATE TABLE sessions__migrating (id INTEGER PRIMARY KEY, v TEXT NOT NULL, extra TEXT)');
      // Deliberately buggy copy: LIMIT 2 drops the third row.
      db.exec(`INSERT INTO sessions__migrating (id, v, extra) SELECT id, v, 'x' FROM sessions LIMIT 2`);
      db.exec('DROP TABLE sessions');
      db.exec('ALTER TABLE sessions__migrating RENAME TO sessions');

      const after = db.prepare('SELECT COUNT(*) c FROM sessions').get().c;
      if (before !== after) {
        throw new Error(`row count mismatch: before=${before} after=${after}`);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } catch (err) {
    caught = err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }

  assert.ok(caught, 'the mismatch must throw, not silently succeed');
  assert.match(caught.message, /row count mismatch/);
  assert.strictEqual(
    db.prepare('SELECT COUNT(*) c FROM sessions').get().c, 3,
    'ROLLBACK must leave every original row intact');
  assert.deepStrictEqual(
    db.prepare('SELECT v FROM sessions ORDER BY id').all().map(r => r.v),
    ['a', 'b', 'c']);
});
