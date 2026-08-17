// Server-side persistence for user-tunable settings: the scheduler's six
// weights (src/scheduler.js's WEIGHTS) and the accuracy window (stats.js's
// DEFAULT_WINDOW). Backed by the generic `settings(key, value)` table.
//
// Each scalar is stored under its own key rather than one JSON blob, so
// saving a single weight is a plain UPSERT and a malformed row for one key
// can never corrupt the others. Keys are drawn from a closed vocabulary
// (SETTINGS_KEYS) enforced on write, so an unknown key -- a typo, or a
// client sending a field this build doesn't recognize -- is rejected rather
// than silently stored and silently ignored forever after.
//
// This is the one and only place createSession (src/sessions.js) and the
// settings API route (src/routes/api.js) go to read/write these values, so
// the two stay in sync by construction.

import { WEIGHTS } from './scheduler.js';

const DEFAULT_WINDOW = 20;
const WEIGHT_KEYS = Object.keys(WEIGHTS); // ['overdue','weakness','unseen','misconception','jitter','recency']
const SETTINGS_KEYS = [...WEIGHT_KEYS, 'window'];

// profileId is REQUIRED on both functions below, never defaulted -- a saved
// weight or window is per-profile (see the `settings` table's
// (profile_id, key) primary key from db.js's v2 migration), and an optional
// profileId here is exactly how one profile's saved settings would silently
// leak into another's session creation.
function requireProfileId(profileId, fnName) {
  if (!Number.isInteger(profileId)) {
    // See stats.js's identical helper: describing the bad value without
    // JSON.stringify-ing it avoids dumping a whole object into the error
    // message if a stale caller shifted its argument list.
    throw new Error(`${fnName}: profileId is required and must be an integer, got ${describeBadValue(profileId)}.`);
  }
}

function describeBadValue(v) {
  if (v === undefined) return 'undefined';
  if (v === null) return 'null';
  if (Array.isArray(v)) return `an array (length ${v.length})`;
  if (typeof v === 'object') return 'an object';
  return JSON.stringify(v);
}

// Returns { weights, window }, falling back to scheduler.js's WEIGHTS and
// DEFAULT_WINDOW for anything never saved (including a totally fresh DB).
//
// Shape asymmetry (deliberate, not a bug): getSettings groups the five
// scheduler weights under a nested `weights` object because every consumer
// (createSession, the Settings view) wants "the weights" as one unit, but
// saveSettings takes the five weight keys flat, alongside `window`, because
// that flat shape matches the one-row-per-key storage in the `settings`
// table and lets a partial save (e.g. one weight) stay a single UPSERT
// instead of a read-merge-write of a nested blob. The API route
// (handleSaveSettings in src/routes/api.js) is the one place that bridges
// the two: it accepts the nested `{ weights, window }` shape over HTTP and
// flattens `weights` into this flat form before calling saveSettings.
export function getSettings(db, profileId) {
  requireProfileId(profileId, 'getSettings');
  const rows = db.prepare('SELECT key, value FROM settings WHERE profile_id = ?').all(profileId);
  const stored = new Map(rows.map((r) => [r.key, r.value]));

  const weights = {};
  for (const key of WEIGHT_KEYS) {
    const raw = stored.get(key);
    weights[key] = raw !== undefined ? Number(raw) : WEIGHTS[key];
  }

  const rawWindow = stored.get('window');
  const window = rawWindow !== undefined ? Number(rawWindow) : DEFAULT_WINDOW;

  return { weights, window };
}

function validate(updates) {
  for (const key of Object.keys(updates)) {
    if (!SETTINGS_KEYS.includes(key)) {
      throw new Error(
        `saveSettings: unknown setting "${key}". Expected one of ${SETTINGS_KEYS.join(', ')}.`
      );
    }
    const value = updates[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`saveSettings: "${key}" must be a finite number, got ${JSON.stringify(value)}.`);
    }
    if (key === 'window') {
      // Matches the UI's enforced range (public/views/settings.js's number
      // input has min="5"). A window below 5 caps every tag's attempt total
      // below the sufficiency bar everywhere in the app -- every heatmap
      // cell, every section score, and the weakest-topics list would read
      // "Not enough data", and the scheduler's weakness term would go to
      // zero for every question -- so the server must reject it too, not
      // just the client.
      if (!Number.isInteger(value) || value < 5) {
        throw new Error(`saveSettings: "window" must be an integer >= 5, got ${value}.`);
      }
    } else if (value < 0) {
      throw new Error(`saveSettings: "${key}" must be a non-negative number, got ${value}.`);
    }
  }
}

// `updates` is a flat { key: number } object drawn from SETTINGS_KEYS (the
// five weight names plus 'window') -- deliberately NOT the nested
// { weights, window } shape getSettings returns; see the comment on
// getSettings above for why the two shapes differ. Throws a plain Error --
// translated to a 400 by the API route, same convention as sessions.js -- on
// anything invalid, and validates the WHOLE batch before writing any of it,
// so a rejected save never partially applies.
export function saveSettings(db, profileId, updates) {
  requireProfileId(profileId, 'saveSettings');
  validate(updates);

  const upsert = db.prepare(
    `INSERT INTO settings (profile_id, key, value) VALUES (?, ?, ?)
     ON CONFLICT(profile_id, key) DO UPDATE SET value = excluded.value`
  );

  db.exec('BEGIN');
  try {
    for (const [key, value] of Object.entries(updates)) {
      upsert.run(profileId, key, String(value));
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return getSettings(db, profileId);
}
