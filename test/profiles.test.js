import { test } from 'node:test';
import assert from 'node:assert';
import { openDb } from '../src/db.js';
import {
  listProfiles, getProfile, createProfile, renameProfile,
  deleteProfile, touchProfile, DEFAULT_PROFILE_COLORS,
} from '../src/profiles.js';

const fresh = () => openDb(':memory:');

test('DEFAULT_PROFILE_COLORS is a non-empty palette of distinct strings', () => {
  assert.ok(Array.isArray(DEFAULT_PROFILE_COLORS));
  assert.ok(DEFAULT_PROFILE_COLORS.length > 0);
  for (const c of DEFAULT_PROFILE_COLORS) assert.strictEqual(typeof c, 'string');
  assert.strictEqual(new Set(DEFAULT_PROFILE_COLORS).size, DEFAULT_PROFILE_COLORS.length,
    'every color in the palette must be distinct');
});

test('a freshly migrated db already has exactly one Default profile', () => {
  const db = fresh();
  const profiles = listProfiles(db);
  assert.strictEqual(profiles.length, 1);
  assert.strictEqual(profiles[0].name, 'Default');
  assert.strictEqual(profiles[0].color, DEFAULT_PROFILE_COLORS[0]);
  assert.strictEqual(profiles[0].lastUsedAt, null);
  assert.ok(Number.isInteger(profiles[0].createdAt));
});

test('createProfile creates a profile with the given name and color', () => {
  const db = fresh();
  const p = createProfile(db, { name: 'Alex', color: DEFAULT_PROFILE_COLORS[1] }, Date.now());
  assert.strictEqual(p.name, 'Alex');
  assert.strictEqual(p.color, DEFAULT_PROFILE_COLORS[1]);
  assert.ok(Number.isInteger(p.id));
  assert.ok(Number.isInteger(p.createdAt));
  assert.strictEqual(p.lastUsedAt, null);

  const all = listProfiles(db);
  assert.strictEqual(all.length, 2);
  assert.ok(all.some((x) => x.id === p.id));
});

test('createProfile trims surrounding whitespace from the name', () => {
  const db = fresh();
  const p = createProfile(db, { name: '  Jordan  ', color: '#123456' }, Date.now());
  assert.strictEqual(p.name, 'Jordan');
});

test('createProfile rejects an empty or whitespace-only name', () => {
  const db = fresh();
  assert.throws(() => createProfile(db, { name: '', color: '#123456' }, Date.now()), /1-30/);
  assert.throws(() => createProfile(db, { name: '   ', color: '#123456' }, Date.now()), /1-30/);
});

test('createProfile rejects a name over 30 characters (after trimming)', () => {
  const db = fresh();
  const tooLong = 'x'.repeat(31);
  assert.throws(() => createProfile(db, { name: tooLong, color: '#123456' }, Date.now()), /1-30/);
  assert.doesNotThrow(() => createProfile(db, { name: 'x'.repeat(30), color: '#123456' }, Date.now()));
});

test('createProfile rejects a missing or empty color', () => {
  const db = fresh();
  assert.throws(() => createProfile(db, { name: 'NoColor' }, Date.now()), /color/i);
  assert.throws(() => createProfile(db, { name: 'NoColor', color: '' }, Date.now()), /color/i);
});

test('createProfile rejects a duplicate name, case-insensitively, including against Default', () => {
  const db = fresh();
  assert.throws(() => createProfile(db, { name: 'default', color: '#123456' }, Date.now()), /already exists/i);
  assert.throws(() => createProfile(db, { name: 'DEFAULT', color: '#123456' }, Date.now()), /already exists/i);

  createProfile(db, { name: 'Sam', color: '#111111' }, Date.now());
  assert.throws(() => createProfile(db, { name: 'sam', color: '#222222' }, Date.now()), /already exists/i);
  assert.throws(() => createProfile(db, { name: 'SAM', color: '#222222' }, Date.now()), /already exists/i);
  // A name that merely CONTAINS a duplicate must be fine.
  assert.doesNotThrow(() => createProfile(db, { name: 'Samantha', color: '#333333' }, Date.now()));
});

test('getProfile returns null for an id that does not exist', () => {
  const db = fresh();
  assert.strictEqual(getProfile(db, 999999), null);
});

test('getProfile returns the profile shape with camelCase fields', () => {
  const db = fresh();
  const created = createProfile(db, { name: 'Riley', color: '#abcdef' }, Date.now());
  const fetched = getProfile(db, created.id);
  assert.deepStrictEqual(fetched, created);
});

test('renameProfile updates the name and returns the updated profile', () => {
  const db = fresh();
  const p = createProfile(db, { name: 'Old Name', color: '#111111' }, Date.now());
  const renamed = renameProfile(db, p.id, 'New Name');
  assert.strictEqual(renamed.name, 'New Name');
  assert.strictEqual(renamed.id, p.id);
  assert.strictEqual(getProfile(db, p.id).name, 'New Name');
});

test('renameProfile trims the new name', () => {
  const db = fresh();
  const p = createProfile(db, { name: 'A', color: '#111111' }, Date.now());
  const renamed = renameProfile(db, p.id, '  B  ');
  assert.strictEqual(renamed.name, 'B');
});

test('renameProfile throws for a nonexistent profile id', () => {
  const db = fresh();
  assert.throws(() => renameProfile(db, 999999, 'Ghost'), /no profile/i);
});

test('renameProfile throws when the new name collides with a DIFFERENT profile', () => {
  const db = fresh();
  createProfile(db, { name: 'Taken', color: '#111111' }, Date.now());
  const p = createProfile(db, { name: 'Mover', color: '#222222' }, Date.now());
  assert.throws(() => renameProfile(db, p.id, 'taken'), /already exists/i);
});

test('renameProfile allows renaming a profile to a case-different version of its OWN name', () => {
  const db = fresh();
  const p = createProfile(db, { name: 'Casey', color: '#111111' }, Date.now());
  assert.doesNotThrow(() => renameProfile(db, p.id, 'CASEY'));
  assert.strictEqual(getProfile(db, p.id).name, 'CASEY');
});

test('touchProfile sets last_used_at', () => {
  const db = fresh();
  const p = createProfile(db, { name: 'Toucher', color: '#111111' }, Date.now());
  assert.strictEqual(getProfile(db, p.id).lastUsedAt, null);
  touchProfile(db, p.id, 1_700_000_000_000);
  assert.strictEqual(getProfile(db, p.id).lastUsedAt, 1_700_000_000_000);
});

test('touchProfile throws for a nonexistent profile id', () => {
  const db = fresh();
  assert.throws(() => touchProfile(db, 999999, Date.now()), /no profile/i);
});

test('deleteProfile throws when it is the only remaining profile', () => {
  const db = fresh();
  const [only] = listProfiles(db);
  assert.throws(() => deleteProfile(db, only.id), /last remaining profile/i);
});

test('deleteProfile throws for a nonexistent profile id', () => {
  const db = fresh();
  createProfile(db, { name: 'Second', color: '#111111' }, Date.now()); // so "last profile" isn't the reason
  assert.throws(() => deleteProfile(db, 999999), /no profile/i);
});

test('deleteProfile removes the profile and ALL of its rows, leaving other profiles untouched', () => {
  const db = fresh();
  const [defaultProfile] = listProfiles(db);
  const doomed = createProfile(db, { name: 'Doomed', color: '#111111' }, Date.now());

  // Give both profiles data across every user-data table.
  for (const pid of [defaultProfile.id, doomed.id]) {
    db.prepare(`INSERT INTO sessions (profile_id, mode, config_json, started_at) VALUES (?, 'adaptive', '{}', 1)`).run(pid);
    const sessionId = db.prepare('SELECT id FROM sessions WHERE profile_id = ?').get(pid).id;
    db.prepare(`INSERT INTO attempts (profile_id, session_id, question_id, answered_at, correct, confidence, response_json, elapsed_ms)
      VALUES (?, ?, 'q1', 1, 1, 'sure', '{}', 100)`).run(pid, sessionId);
    db.prepare(`INSERT INTO question_state (profile_id, question_id, box) VALUES (?, 'q1', 1)`).run(pid);
    db.prepare(`INSERT INTO flags (profile_id, question_id, created_at) VALUES (?, 'q1', 1)`).run(pid);
    db.prepare(`INSERT INTO settings (profile_id, key, value) VALUES (?, 'window', '20')`).run(pid);
  }

  deleteProfile(db, doomed.id);

  assert.strictEqual(getProfile(db, doomed.id), null);
  assert.strictEqual(listProfiles(db).length, 1);

  for (const table of ['sessions', 'attempts', 'question_state', 'flags', 'settings']) {
    const rows = db.prepare(`SELECT profile_id FROM ${table}`).all();
    assert.ok(rows.length > 0, `precondition: ${table} must still have the surviving profile's rows`);
    for (const r of rows) {
      assert.strictEqual(r.profile_id, defaultProfile.id,
        `deleteProfile leaked into or left behind a row in ${table} that isn't the surviving profile's`);
    }
  }
});

test('listProfiles orders by creation time', () => {
  const db = fresh();
  const b = createProfile(db, { name: 'B', color: '#111111' }, Date.now());
  const c = createProfile(db, { name: 'C', color: '#222222' }, Date.now());
  const names = listProfiles(db).map((p) => p.name);
  assert.deepStrictEqual(names, ['Default', 'B', 'C']);
});
