// Statistics core: turns raw attempt history into honest per-tag accuracy,
// quadrant counts, coverage, per-section summaries, and weakest-tag
// rankings. Feeds the adaptive scheduler, the dashboard, and the scaled-score
// estimator in src/scoring.js.
//
// Honesty rules (see brief) are correctness requirements:
//   - Laplace smoothing so a handful of answers can't swing accuracy to 0/1.
//   - `sufficient` is only true at >= 5 attempts considered.
//   - `weakestTags` excludes anything insufficient rather than guessing.
//
// SQL note: we never build a `WHERE question_id IN (?, ?, ...)` with one
// parameter per bank question (SQLite has a bound-parameter limit that a
// 400+ question bank would hit). Instead we pull attempts with a single
// ordered, unparameterized query and filter/window in JS against a
// (axis, tag) -> Set<questionId> index built once from the bank.
//
// Axis-collision note: section ids, reporting-category ids, and knowledge
// ids all share one string namespace, and nothing structurally prevents a
// collision between them — `reading` as a section and `reading` as a
// knowledge area would be an entirely natural pair of names to pick, and the
// current catalog avoids that by convention, not by construction. Indexing
// by bare tag string would silently merge the two question sets, corrupting
// every number computed from either. Every internal index and the public
// `allTagAccuracies` map is therefore keyed by the composite
// `tagKey(axis, tag)`, never by bare tag.

import { quadrant } from './leitner.js';

const DEFAULT_WINDOW = 20;

// Every public function below reads or writes user data, so every one of
// them takes profileId as a REQUIRED parameter -- never optional, never
// defaulted. A default (e.g. "fall back to some 'current' profile") is
// exactly how a missed filter would slip through silently: the call would
// still compile and run, it would just quietly blend every profile's
// history together. This guard makes an omitted profileId fail loudly and
// immediately, at the top of the function, rather than bind `undefined`
// into a SQL parameter and fail (or worse, not fail) somewhere less obvious.
function requireProfileId(profileId, fnName) {
  if (!Number.isInteger(profileId)) {
    // Describe the bad value without JSON.stringify-ing it: a stale caller
    // that shifted its whole argument list (e.g. passing a bank array where
    // profileId belongs) would otherwise dump megabytes of question data
    // into the error message.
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

// Composite key so tags that collide across axes (a section id and a
// knowledge id that happen to share a name) never merge.
export const tagKey = (axis, tag) => `${axis}:${tag}`;

// Every tag key a question contributes, across both axes.
export function questionTagKeys(q) {
  const keys = [tagKey('exam', q.domain), tagKey('exam', q.job_task)];
  for (const k of q.knowledge || []) keys.push(tagKey('knowledge', k));
  return keys;
}

// Fetch every attempt for this profile, newest first. `answered_at` ties are
// broken by `id` DESC so ordering is deterministic (attempts are inserted in
// order, so a higher id is a later attempt even when the timestamp is
// identical). The `profile_id = ?` filter is THE isolation boundary for
// every stats function below that reads attempts through here -- see
// test/isolation.test.js.
function getAllAttemptsOrdered(db, profileId) {
  return db.prepare(
    `SELECT id, question_id, correct, confidence, answered_at
     FROM attempts
     WHERE profile_id = ?
     ORDER BY answered_at DESC, id DESC`
  ).all(profileId);
}

function addEntry(index, axis, tag, questionId) {
  if (tag == null) return;
  const key = tagKey(axis, tag);
  let entry = index.get(key);
  if (!entry) {
    entry = { axis, tag, qids: new Set() };
    index.set(key, entry);
  }
  entry.qids.add(questionId);
}

// Builds, in one pass over the bank, a (axis, tag) -> { axis, tag, qids }
// index for every domain, job_task, and knowledge-area tag. Keyed by
// `tagKey()` so same-named tags on different axes never collide.
function buildTagIndex(bank) {
  const index = new Map();
  for (const q of bank) {
    addEntry(index, 'exam', q.domain, q.id);
    addEntry(index, 'exam', q.job_task, q.id);
    for (const k of q.knowledge || []) {
      addEntry(index, 'knowledge', k, q.id);
    }
  }
  return index;
}

function accuracyFrom(correct, total) {
  return (correct + 1) / (total + 2);
}

// Windows `rows` (already ordered newest-first) down to the newest `window`
// attempts whose question_id is in `qids`, and summarizes them.
function summarize(rows, qids, window) {
  let total = 0;
  let correct = 0;
  for (const r of rows) {
    if (!qids.has(r.question_id)) continue;
    total++;
    correct += r.correct;
    if (total >= window) break;
  }
  return { correct, total, accuracy: accuracyFrom(correct, total), sufficient: total >= 5 };
}

const NO_EVIDENCE = { correct: 0, total: 0, accuracy: 0.5, sufficient: false };

export function tagAccuracy(db, profileId, bank, tag, opts = {}) {
  requireProfileId(profileId, 'tagAccuracy');
  const window = opts.window ?? DEFAULT_WINDOW;
  const index = buildTagIndex(bank);

  let axis = opts.axis;
  if (!axis) {
    const onExam = index.has(tagKey('exam', tag));
    const onKnowledge = index.has(tagKey('knowledge', tag));
    if (onExam && onKnowledge) {
      throw new Error(
        `Ambiguous tag "${tag}": it exists on both the exam axis (domain/job_task) ` +
        `and the knowledge axis. Pass { axis: 'exam' } or { axis: 'knowledge' } to disambiguate.`
      );
    }
    axis = onKnowledge ? 'knowledge' : 'exam'; // defaults to 'exam' when tag is unknown on both
  }

  const entry = index.get(tagKey(axis, tag));
  if (!entry || entry.qids.size === 0) return { ...NO_EVIDENCE };

  const rows = getAllAttemptsOrdered(db, profileId);
  return summarize(rows, entry.qids, window);
}

export function allTagAccuracies(db, profileId, bank, opts = {}) {
  requireProfileId(profileId, 'allTagAccuracies');
  const window = opts.window ?? DEFAULT_WINDOW;
  const index = buildTagIndex(bank);
  const rows = getAllAttemptsOrdered(db, profileId);
  const result = new Map();
  for (const [key, entry] of index) {
    const stats = summarize(rows, entry.qids, window);
    result.set(key, { ...stats, axis: entry.axis, tag: entry.tag });
  }
  return result;
}

export function quadrantCounts(db, profileId) {
  requireProfileId(profileId, 'quadrantCounts');
  const counts = { mastered: 0, fragile: 0, 'known-gap': 0, misconception: 0 };
  const rows = db.prepare('SELECT correct, confidence FROM attempts WHERE profile_id = ?').all(profileId);
  for (const r of rows) {
    counts[quadrant(r.correct, r.confidence)]++;
  }
  return counts;
}

export function coverage(db, profileId, bank) {
  requireProfileId(profileId, 'coverage');
  const total = bank.length;
  if (total === 0) return { seen: 0, total: 0, fraction: 0 };

  const bankIds = new Set(bank.map((q) => q.id));
  const rows = db.prepare('SELECT DISTINCT question_id FROM attempts WHERE profile_id = ?').all(profileId);
  let seen = 0;
  for (const r of rows) {
    if (bankIds.has(r.question_id)) seen++;
  }
  return { seen, total, fraction: seen / total };
}

// Per-section (exam-domain) attempt summary, as a domainId -> summary Map in
// catalog order. Feeds the scaled-score estimator in src/scoring.js, and is
// kept here rather than there so the per-section definition of "how did this
// profile do?" lives alongside every other per-tag summary in this file.
//
// Note both `accuracy` (Laplace-smoothed, for ranking) and the raw
// `correct`/`total` counts come back. Callers choose: smoothed for anything
// comparative, raw for anything presented as a score. See scoring.js's header
// for why that distinction is load-bearing rather than stylistic.
export function domainAccuracies(db, profileId, bank, catalog, opts = {}) {
  requireProfileId(profileId, 'domainAccuracies');
  const window = opts.window ?? DEFAULT_WINDOW;

  const index = buildTagIndex(bank);
  const rows = getAllAttemptsOrdered(db, profileId);
  const result = new Map();

  for (const domain of catalog.domains.values()) {
    // Look up strictly on the exam axis — a knowledge area that happens to
    // share a section's id must not contribute its questions here.
    const entry = index.get(tagKey('exam', domain.id));
    const stats = entry && entry.qids.size > 0
      ? summarize(rows, entry.qids, window)
      : { ...NO_EVIDENCE };
    result.set(domain.id, stats);
  }

  return result;
}

// `opts.window` defaults to DEFAULT_WINDOW (20) via allTagAccuracies; pass
// the user's saved window (src/settings.js) so the weakest-topics list
// honors the same setting as the dashboard heatmaps and the scheduler.
export function weakestTags(db, profileId, bank, n = 5, opts = {}) {
  requireProfileId(profileId, 'weakestTags');
  const all = allTagAccuracies(db, profileId, bank, opts);

  const entries = [];
  for (const stats of all.values()) {
    if (!stats.sufficient) continue;
    entries.push({ tag: stats.tag, accuracy: stats.accuracy, total: stats.total, axis: stats.axis });
  }
  entries.sort((a, b) => a.accuracy - b.accuracy);
  return entries.slice(0, n);
}
