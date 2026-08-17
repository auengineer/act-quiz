// Profile management: Netflix-style, no authentication. Just a way to keep
// several people's progress separate on one shared database.
//
// The user chose a shared database with a `profile_id` column (see the
// migration v2 comment in db.js) over one database file per profile. That
// choice means every OTHER data-layer function (stats.js, sessions.js,
// scheduler.js, settings.js) takes profileId as a REQUIRED parameter -- see
// those files. This module is where profiles themselves are created, listed,
// renamed, and deleted.

const NAME_MIN_LENGTH = 1;
const NAME_MAX_LENGTH = 30;

// Palette offered to the UI when creating a new profile. The first color is
// also what the v2 migration assigns to the auto-created "Default" profile.
export const DEFAULT_PROFILE_COLORS = [
  '#e63946', // red
  '#f4a261', // orange
  '#e9c46a', // yellow
  '#2a9d8f', // teal
  '#264653', // dark slate
  '#6a4c93', // purple
  '#1d7a9c', // blue
  '#3a7d44', // green
];

function normalizeName(name) {
  if (typeof name !== 'string') {
    throw new Error(`profiles: name must be a string, got ${typeof name}.`);
  }
  const trimmed = name.trim();
  if (trimmed.length < NAME_MIN_LENGTH || trimmed.length > NAME_MAX_LENGTH) {
    throw new Error(
      `profiles: name must be ${NAME_MIN_LENGTH}-${NAME_MAX_LENGTH} characters after trimming, ` +
      `got ${JSON.stringify(name)}.`
    );
  }
  return trimmed;
}

function rowToProfile(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

// Case-insensitive name collision check. `excludeId`, when given, lets
// renameProfile check "does anyone ELSE already have this name" without
// tripping over the profile's own current row.
function findByNameCaseInsensitive(db, name, excludeId) {
  const lower = name.toLowerCase();
  const rows = db.prepare('SELECT id, name FROM profiles').all();
  return rows.find((r) => r.name.toLowerCase() === lower && r.id !== excludeId) || null;
}

export function listProfiles(db) {
  const rows = db.prepare(
    'SELECT id, name, color, created_at, last_used_at FROM profiles ORDER BY created_at ASC, id ASC'
  ).all();
  return rows.map(rowToProfile);
}

export function getProfile(db, id) {
  const row = db.prepare(
    'SELECT id, name, color, created_at, last_used_at FROM profiles WHERE id = ?'
  ).get(id);
  return rowToProfile(row);
}

// `now` is a REQUIRED parameter, injected by the caller -- same convention
// as every other module in this codebase (stats.js, sessions.js,
// scheduler.js, settings.js all take `now`/`rng` rather than reaching for
// Date.now()/Math.random() themselves), so profile creation stays
// deterministic and testable rather than being the one exception.
export function createProfile(db, { name, color } = {}, now) {
  const trimmed = normalizeName(name);
  if (typeof color !== 'string' || color.trim() === '') {
    throw new Error(`profiles: color is required and must be a non-empty string, got ${JSON.stringify(color)}.`);
  }
  if (!Number.isInteger(now)) {
    throw new Error(`profiles: now is required and must be an integer, got ${JSON.stringify(now)}.`);
  }
  if (findByNameCaseInsensitive(db, trimmed)) {
    throw new Error(`profiles: a profile named "${trimmed}" already exists.`);
  }

  const result = db.prepare(
    'INSERT INTO profiles (name, color, created_at) VALUES (?, ?, ?)'
  ).run(trimmed, color, now);

  return getProfile(db, Number(result.lastInsertRowid));
}

export function renameProfile(db, id, name) {
  const trimmed = normalizeName(name);
  const existing = getProfile(db, id);
  if (!existing) {
    throw new Error(`profiles: no profile with id ${id}.`);
  }
  if (findByNameCaseInsensitive(db, trimmed, id)) {
    throw new Error(`profiles: a profile named "${trimmed}" already exists.`);
  }

  db.prepare('UPDATE profiles SET name = ? WHERE id = ?').run(trimmed, id);
  return getProfile(db, id);
}

// Cascades all of `id`'s rows out of every user-data table, in an order that
// respects the foreign keys (attempts before the sessions they reference;
// everything before the profile row itself), inside one transaction. Throws
// rather than deleting the last remaining profile -- the app always needs at
// least one to operate as.
export function deleteProfile(db, id) {
  const existing = getProfile(db, id);
  if (!existing) {
    throw new Error(`profiles: no profile with id ${id}.`);
  }

  const totalProfiles = db.prepare('SELECT COUNT(*) c FROM profiles').get().c;
  if (totalProfiles <= 1) {
    throw new Error('profiles: cannot delete the last remaining profile.');
  }

  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM attempts WHERE profile_id = ?').run(id);
    db.prepare('DELETE FROM sessions WHERE profile_id = ?').run(id);
    db.prepare('DELETE FROM question_state WHERE profile_id = ?').run(id);
    db.prepare('DELETE FROM flags WHERE profile_id = ?').run(id);
    db.prepare('DELETE FROM settings WHERE profile_id = ?').run(id);
    db.prepare('DELETE FROM profiles WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function touchProfile(db, id, now) {
  const result = db.prepare('UPDATE profiles SET last_used_at = ? WHERE id = ?').run(now, id);
  if (result.changes === 0) {
    throw new Error(`profiles: no profile with id ${id}.`);
  }
}
