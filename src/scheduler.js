// Adaptive scheduler: decides which questions the user sees next.
//
// Pure with respect to time and randomness — `now` and `rng` are always
// injected (never `Date.now()` / `Math.random()`), so selections are
// reproducible under a seeded RNG. Later tasks assert on exact question
// sets; any hidden nondeterminism here would make those tests flaky.
//
// `weakness(q)` resolves tags through `questionTagKeys(q)`, which returns
// composite `${axis}:${tag}` keys. `allTagAccuracies` is keyed the same way
// because the catalog has a real cross-axis collision (domain id
// 'operations' vs. knowledge area id 'operations'); looking up bare tag
// strings would silently find nothing and zero out weakness for every
// question. See stats.js for the full rationale.

import { INTERVALS_MS } from './leitner.js';
import { allTagAccuracies, questionTagKeys } from './stats.js';

const DAY = 86_400_000;

export const WEIGHTS = {
  overdue: 1.0,
  weakness: 1.2,
  unseen: 0.8,
  misconception: 1.5,
  jitter: 0.3,
  recency: 1.2,
};

// mulberry32 — small, fast, deterministic PRNG. Same seed -> same sequence.
export function makeRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function overdueness(q, ctx, now) {
  const st = ctx.states.get(q.id);
  if (!st || st.dueAt == null || now < st.dueAt) return 0;
  const intervalMs = INTERVALS_MS[st.box];
  if (!intervalMs) return 2; // box 0's interval is 0ms; a due box-0 item hits the cap.
  return clamp((now - st.dueAt) / intervalMs, 0, 2);
}

function weakness(q, ctx) {
  let min = null;
  for (const key of questionTagKeys(q)) {
    const entry = ctx.accuracies.get(key);
    if (!entry || !entry.sufficient) continue;
    if (min === null || entry.accuracy < min) min = entry.accuracy;
  }
  return min === null ? 0 : 1 - min;
}

function unseen(q, ctx) {
  const st = ctx.states.get(q.id);
  return !st || st.timesSeen === 0 ? 1 : 0;
}

function misconception(q, ctx) {
  const st = ctx.states.get(q.id);
  return st && st.lastWasMisconception ? 1 : 0;
}

// Recency penalty: counteracts overdueness/weakness/misconception permanently
// favoring a box-0 item that was *just* answered, which is what let a small
// set of failing questions monopolize every session (see file-header note).
// 0 for a question with no state or no lastSeenAt (never seen, or seen but
// buildContext wasn't given a lastSeenAt); decays linearly from 1 (answered
// this instant) to 0 (answered 2+ days ago).
function recency(q, ctx, now) {
  const st = ctx.states.get(q.id);
  if (!st || st.lastSeenAt == null) return 0;
  return clamp(1 - (now - st.lastSeenAt) / (2 * DAY), 0, 1);
}

// `weights` defaults to the module-level WEIGHTS constant so every existing
// call site (and every test that calls scoreQuestion positionally) keeps
// working unchanged. Callers that want the user's saved scheduler weights
// (src/sessions.js's createSession, via settings.js) pass them explicitly.
export function scoreQuestion(q, ctx, now, rng, weights = WEIGHTS) {
  return weights.overdue * overdueness(q, ctx, now)
       + weights.weakness * weakness(q, ctx)
       + weights.unseen * unseen(q, ctx)
       + weights.misconception * misconception(q, ctx)
       + rng() * weights.jitter
       - weights.recency * recency(q, ctx, now);
}

// profileId is REQUIRED (see stats.js's requireProfileId comment for why):
// without the `WHERE profile_id = ?` filter below, every profile's
// question_state rows -- box, due date, times seen -- would blend into one
// scheduling context, which is exactly the kind of silent cross-profile leak
// this whole feature has to guard against.
function requireProfileId(profileId, fnName) {
  if (!Number.isInteger(profileId)) {
    // See stats.js's identical helper: describing the bad value without
    // JSON.stringify-ing it avoids dumping a whole bank array into the
    // error message if a stale caller shifted its argument list.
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

export function buildContext(db, profileId, bank, opts = {}) {
  requireProfileId(profileId, 'buildContext');
  const states = new Map();
  for (const r of db.prepare('SELECT * FROM question_state WHERE profile_id = ?').all(profileId)) {
    states.set(r.question_id, {
      box: r.box,
      dueAt: r.due_at,
      lastWasMisconception: r.last_was_misconception,
      timesSeen: r.times_seen,
      lastSeenAt: r.last_seen_at,
    });
  }
  const accuracies = allTagAccuracies(db, profileId, bank, opts);
  return { states, accuracies };
}

export function selectSet(bank, ctx, opts) {
  const { count, filter, now, rng, weights } = opts;
  const pool = filter ? bank.filter(filter) : bank;
  const scored = pool.map((q) => ({ q, score: scoreQuestion(q, ctx, now, rng, weights) }));
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.q.id < b.q.id ? -1 : a.q.id > b.q.id ? 1 : 0;
  });
  return scored.slice(0, count).map((s) => s.q);
}
