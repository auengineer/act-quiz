// Session service: wires the loader, blueprint sampler, scheduler, grading
// engine, and Leitner engine into a working quiz session.
//
// A session's full question set is drawn once, at creation time, and frozen
// into `sessions.config_json`. Blueprint proportions are only meaningful
// over a complete set, and drawing everything upfront means a long session
// can't drift as the user's live stats change mid-quiz.
//
// `attempts` is append-only; `question_state` is a derived projection that
// `rebuildQuestionState` can always reproduce by replaying `attempts` in
// order through `leitner.nextState`. That derivation is what makes tuning
// the scheduler's weights safe later: they can change without corrupting
// history, because history — not state — is the source of truth.
//
// The redaction boundary in `redactQuestion` is the release blocker for the
// whole project: it is written as a whitelist (copy only permitted fields)
// rather than a blacklist (delete forbidden ones), because a blacklist
// leaks silently the instant a new field is added to the schema.

import { grade, correctResponse } from './grading.js';
import { nextState, quadrant } from './leitner.js';
import { buildContext, selectSet, makeRng } from './scheduler.js';
import { sampleBlueprint, MOCK_SECTION_COUNTS, MOCK_TOTAL } from './blueprint.js';
import { scaledScore, MIN_ATTEMPTS } from './scoring.js';
import { getSettings } from './settings.js';

export const MODES = ['adaptive', 'blueprint', 'targeted', 'mistakes', 'mock'];

export const DEFAULT_LENGTHS = {
  adaptive: 20,
  blueprint: 20,
  targeted: 20,
  mistakes: 20,
  // Not a round number by choice: 50 + 45 + 36 is the exact scored-item count
  // of one enhanced-ACT multiple-choice sitting. See blueprint.js.
  mock: MOCK_TOTAL,
};

// The ACT is a four-choice (five in Math) multiple-choice test, full stop.
// The other four item types in this app are drill formats -- useful for
// practice, but not something the real test ever puts in front of you -- so
// exam-shaped modes draw only `multiple_choice`. Practice modes draw from
// everything. Keeping this as one exported predicate rather than a check
// scattered across the mode switch means "what counts as exam-authentic"
// has exactly one definition.
export const EXAM_ITEM_TYPE = 'multiple_choice';
export const EXAM_SHAPED_MODES = new Set(['blueprint', 'mock']);
export const isExamItem = (q) => q.type === EXAM_ITEM_TYPE;

// ---------------------------------------------------------------------------
// Redaction: the whitelist that keeps answer keys off the wire.
// ---------------------------------------------------------------------------

const BASE_FIELDS = ['id', 'type', 'stem', 'domain', 'job_task', 'knowledge', 'difficulty'];

function pick(obj, fields) {
  const out = {};
  for (const f of fields) {
    if (obj[f] !== undefined) out[f] = obj[f];
  }
  return out;
}

function redactOptions(options) {
  return (options || []).map((o) => ({ text: o.text }));
}

function redactByType(q, out) {
  switch (q.type) {
    case 'multiple_choice':
    case 'multiple_response':
      out.options = redactOptions(q.options);
      break;
    case 'build_list':
      // KNOWN, ACCEPTED LEAK (see README's Known limitations): `steps` is
      // sent in authored order, and for build_list the authored order IS
      // the answer key -- there is no separate "correct order" field to
      // strip, so this whitelist cannot redact it. The client's shuffle is
      // cosmetic only; the true order is plainly visible in this response
      // to anyone inspecting network traffic. Left as-is intentionally.
      out.steps = (q.steps || []).map((s) => ({ text: s.text }));
      break;
    case 'drag_drop':
      out.categories = (q.categories || []).map((c) => ({ id: c.id, label: c.label }));
      out.items = (q.items || []).map((i) => ({ text: i.text }));
      break;
    case 'options_table':
      out.columns = (q.columns || []).map((c) => ({ id: c.id, label: c.label }));
      out.rows = (q.rows || []).map((r) => ({ text: r.text }));
      break;
    default:
      throw new Error(`redactQuestion: unrecognized item type "${q.type}".`);
  }
}

export function redactQuestion(q) {
  const out = pick(q, BASE_FIELDS);
  redactByType(q, out);
  return out;
}

// ---------------------------------------------------------------------------
// Answer key extraction (for feedback / finishSession's `missed`).
// ---------------------------------------------------------------------------

function extractRationales(q) {
  switch (q.type) {
    case 'multiple_choice':
    case 'multiple_response':
      return (q.options || []).map((o) => ({ text: o.text, correct: o.correct === true, rationale: o.rationale }));
    case 'build_list':
      return [{ rationale: q.rationale }];
    case 'drag_drop':
      return (q.items || []).map((i) => ({ text: i.text, category: i.category, rationale: i.rationale }));
    case 'options_table':
      return (q.rows || []).map((r) => ({ text: r.text, answer: r.answer, rationale: r.rationale }));
    default:
      throw new Error(`extractRationales: unrecognized item type "${q.type}".`);
  }
}

function buildFeedback(q, correct) {
  return {
    correct,
    correctResponse: correctResponse(q),
    rationales: extractRationales(q),
    reference: q.reference,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Every public function below reads or writes user data, so every one of
// them takes profileId as a REQUIRED parameter -- never optional, never
// defaulted. See stats.js's identical helper for the full rationale: an
// optional/defaulted profileId is precisely how a missed filter would let
// one profile see or mutate another's sessions, attempts, and question
// state without any error or visible symptom.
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

function bankIndex(bank) {
  const map = new Map();
  for (const q of bank) map.set(q.id, q);
  return map;
}

function matchesFilters(q, filters) {
  if (!filters) return true;
  for (const key of Object.keys(filters)) {
    const value = filters[key];
    if (value === undefined) continue;
    if (key === 'knowledge') {
      if (!Array.isArray(q.knowledge) || !q.knowledge.includes(value)) return false;
    } else if (q[key] !== value) {
      return false;
    }
  }
  return true;
}

// Latest attempt (by answered_at, then id) per question_id, across this
// profile's whole history — used by `mistakes` mode, which cares about the
// user's most recent answer regardless of which session it happened in. The
// `profile_id = ?` filter keeps another profile's mistakes out of this
// profile's mistakes-mode pool.
function latestAttemptByQuestion(db, profileId) {
  const rows = db.prepare(
    `SELECT question_id, correct, answered_at, id
     FROM attempts
     WHERE profile_id = ?
     ORDER BY answered_at ASC, id ASC`
  ).all(profileId);
  const latest = new Map();
  for (const r of rows) {
    latest.set(r.question_id, r); // later rows overwrite earlier ones
  }
  return latest;
}

// `profile_id = ?` is included in the lookup itself (not just checked
// after the fact) so a session id that belongs to a DIFFERENT profile comes
// back exactly like one that doesn't exist at all -- same "not found" error,
// no information leaked about whether the id is real. This is the guard
// that keeps nextQuestion/submitAnswer/finishSession from ever operating on
// another profile's session.
function getSessionRow(db, profileId, sessionId) {
  const row = db.prepare('SELECT * FROM sessions WHERE id = ? AND profile_id = ?').get(sessionId, profileId);
  if (!row) {
    throw new Error(`Session ${sessionId} not found.`);
  }
  return row;
}

function sessionQuestionIds(sessionRow) {
  return JSON.parse(sessionRow.config_json).questionIds;
}

// ---------------------------------------------------------------------------
// createSession
// ---------------------------------------------------------------------------

export function createSession(db, profileId, bank, catalog, opts) {
  requireProfileId(profileId, 'createSession');
  const { mode, filters, now, rng } = opts;

  if (!MODES.includes(mode)) {
    throw new Error(`createSession: unknown mode "${mode}". Expected one of ${MODES.join(', ')}.`);
  }

  const count = opts.count ?? DEFAULT_LENGTHS[mode];

  if (!Number.isInteger(count)) {
    throw new Error(`createSession: count must be an integer, got ${count}.`);
  }
  if (count < 1 || count > 500) {
    throw new Error(`createSession: count must be between 1 and 500, got ${count}.`);
  }

  const effectiveRng = rng || makeRng(Date.now() >>> 0);

  // Saved scheduler weights and accuracy window (src/settings.js), so
  // question selection actually reflects what the user set in Settings
  // rather than the engine's hardcoded defaults. On a fresh DB (nothing
  // saved yet), getSettings returns exactly WEIGHTS and window 20, so
  // behavior is unchanged from before this was wired up.
  const { weights, window } = getSettings(db, profileId);
  const ctx = buildContext(db, profileId, bank, { window });

  // Exam-shaped modes see only real ACT item types (see EXAM_ITEM_TYPE
  // above). The filter is applied to the BANK before sampling rather than
  // inside sampleBlueprint, so the sampler's own "is the bank big enough"
  // check runs against the pool it will actually draw from -- otherwise a
  // bank with plenty of drill items but too few multiple-choice ones would
  // pass that check and then silently under-fill the section targets.
  const drawPool = EXAM_SHAPED_MODES.has(mode) ? bank.filter(isExamItem) : bank;

  let questions;
  switch (mode) {
    case 'adaptive': {
      questions = selectSet(bank, ctx, { count, now, rng: effectiveRng, weights });
      break;
    }
    case 'blueprint': {
      questions = sampleBlueprint(drawPool, ctx, catalog, { count, now, rng: effectiveRng, weights });
      break;
    }
    case 'mock': {
      // Fixed ACT section lengths, not apportioned percentages -- and only
      // when the caller asked for a full-length sitting. A shortened mock
      // (an explicit `count`) falls back to proportional apportionment,
      // because 50/45/36 is meaningless at any other total.
      questions = sampleBlueprint(drawPool, ctx, catalog, {
        count,
        now,
        rng: effectiveRng,
        weights,
        sectionCounts: count === DEFAULT_LENGTHS.mock ? MOCK_SECTION_COUNTS : undefined,
      });
      break;
    }
    case 'targeted': {
      const filter = (q) => matchesFilters(q, filters);
      questions = selectSet(bank, ctx, { count, filter, now, rng: effectiveRng, weights });
      break;
    }
    case 'mistakes': {
      const latest = latestAttemptByQuestion(db, profileId);
      const wrongIds = new Set();
      for (const [qid, row] of latest) {
        if (!row.correct) wrongIds.add(qid);
      }
      const filter = (q) => wrongIds.has(q.id);
      questions = selectSet(bank, ctx, { count, filter, now, rng: effectiveRng, weights });
      break;
    }
  }

  const questionIds = questions.map((q) => q.id);
  const configJson = JSON.stringify({ mode, filters: filters || null, questionIds });

  const result = db.prepare(
    `INSERT INTO sessions (profile_id, mode, config_json, started_at) VALUES (?, ?, ?, ?)`
  ).run(profileId, mode, configJson, now);

  return { id: Number(result.lastInsertRowid), mode, questionIds, total: questionIds.length };
}

// ---------------------------------------------------------------------------
// nextQuestion
// ---------------------------------------------------------------------------

export function nextQuestion(db, profileId, bank, sessionId) {
  requireProfileId(profileId, 'nextQuestion');
  const sessionRow = getSessionRow(db, profileId, sessionId);
  const questionIds = sessionQuestionIds(sessionRow);
  const bankById = bankIndex(bank);

  const answeredIds = new Set(
    db.prepare('SELECT question_id FROM attempts WHERE session_id = ? AND profile_id = ?')
      .all(sessionId, profileId)
      .map((r) => r.question_id)
  );

  for (let i = 0; i < questionIds.length; i++) {
    const qid = questionIds[i];
    if (answeredIds.has(qid)) continue;
    const q = bankById.get(qid);
    // The bank is reloaded from YAML on every server restart, and a browser
    // tab can hold a session id from before a question was deleted or
    // renamed out of it (see the flag-then-edit-YAML workflow the README
    // describes). Rather than crash inside redactQuestion on `undefined`,
    // skip the missing question -- it can never be answered again anyway --
    // and keep looking for the next one that still exists.
    if (!q) continue;
    return { question: redactQuestion(q), index: i, total: questionIds.length };
  }
  return null;
}

// ---------------------------------------------------------------------------
// submitAnswer
// ---------------------------------------------------------------------------

export function submitAnswer(db, profileId, bank, sessionId, opts) {
  requireProfileId(profileId, 'submitAnswer');
  const { questionId, response, confidence, elapsedMs, now } = opts;

  const sessionRow = getSessionRow(db, profileId, sessionId);
  const questionIds = sessionQuestionIds(sessionRow);

  if (!questionIds.includes(questionId)) {
    throw new Error(`submitAnswer: question ${questionId} is not in this session.`);
  }

  const already = db.prepare(
    'SELECT 1 FROM attempts WHERE session_id = ? AND question_id = ? AND profile_id = ?'
  ).get(sessionId, questionId, profileId);
  if (already) {
    throw new Error(`submitAnswer: question ${questionId} was already answered in this session.`);
  }

  if (confidence !== 'sure' && confidence !== 'unsure') {
    throw new Error(`submitAnswer: invalid confidence "${confidence}" (expected 'sure' or 'unsure').`);
  }

  const bankById = bankIndex(bank);
  const q = bankById.get(questionId);
  if (!q) {
    throw new Error(`submitAnswer: question ${questionId} not found in bank.`);
  }

  const correct = grade(q, response);

  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT INTO attempts
         (profile_id, session_id, question_id, answered_at, correct, confidence, response_json, elapsed_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(profileId, sessionId, questionId, now, correct ? 1 : 0, confidence, JSON.stringify(response), elapsedMs);

    const prevRow = db.prepare(
      'SELECT * FROM question_state WHERE question_id = ? AND profile_id = ?'
    ).get(questionId, profileId);
    const prev = prevRow
      ? { box: prevRow.box, dueAt: prevRow.due_at, lastWasMisconception: prevRow.last_was_misconception }
      : null;

    const next = nextState(prev, { correct, confidence }, now);
    const timesSeen = (prevRow ? prevRow.times_seen : 0) + 1;
    const timesCorrect = (prevRow ? prevRow.times_correct : 0) + (correct ? 1 : 0);

    if (prevRow) {
      db.prepare(
        `UPDATE question_state
         SET box = ?, due_at = ?, last_seen_at = ?, times_seen = ?, times_correct = ?, last_was_misconception = ?
         WHERE question_id = ? AND profile_id = ?`
      ).run(next.box, next.dueAt, now, timesSeen, timesCorrect, next.lastWasMisconception, questionId, profileId);
    } else {
      db.prepare(
        `INSERT INTO question_state
           (profile_id, question_id, box, due_at, last_seen_at, times_seen, times_correct, last_was_misconception)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(profileId, questionId, next.box, next.dueAt, now, timesSeen, timesCorrect, next.lastWasMisconception);
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const feedback = sessionRow.mode === 'mock' ? null : buildFeedback(q, correct);
  return { correct, feedback };
}

// ---------------------------------------------------------------------------
// finishSession
// ---------------------------------------------------------------------------

export function finishSession(db, profileId, bank, sessionId, now) {
  requireProfileId(profileId, 'finishSession');
  const sessionRow = getSessionRow(db, profileId, sessionId);
  const bankById = bankIndex(bank);

  db.prepare('UPDATE sessions SET ended_at = ? WHERE id = ? AND profile_id = ?').run(now, sessionId, profileId);

  const attempts = db.prepare(
    'SELECT * FROM attempts WHERE session_id = ? AND profile_id = ? ORDER BY answered_at ASC, id ASC'
  ).all(sessionId, profileId);

  const total = attempts.length;
  const correct = attempts.reduce((n, a) => n + a.correct, 0);
  const accuracy = total > 0 ? correct / total : 0;
  const elapsedMs = attempts.reduce((n, a) => n + a.elapsed_ms, 0);

  const byDomain = {};
  const byQuadrant = { mastered: 0, fragile: 0, 'known-gap': 0, misconception: 0 };
  const missed = [];
  const domainOrder = [];

  for (const a of attempts) {
    const q = bankById.get(a.question_id);
    const domain = q ? q.domain : null;
    if (domain) {
      if (!byDomain[domain]) {
        byDomain[domain] = { correct: 0, total: 0 };
        domainOrder.push(domain);
      }
      byDomain[domain].total += 1;
      if (a.correct) byDomain[domain].correct += 1;
    }

    byQuadrant[quadrant(!!a.correct, a.confidence)] += 1;

    if (!a.correct) {
      // Same missing-question situation as nextQuestion above, but this
      // attempt already happened -- it must still be counted (it already
      // was, above, from the raw attempts rows) and still appear in
      // `missed`, just without the question detail we no longer have. Name
      // the missing id explicitly rather than crashing or silently
      // dropping the entry.
      if (!q) {
        missed.push({
          question: { id: a.question_id, stem: `(question ${a.question_id} is no longer in the bank)` },
          response: JSON.parse(a.response_json),
          correctResponse: null,
          rationales: [],
          reference: null,
        });
      } else {
        missed.push({
          question: redactQuestion(q),
          response: JSON.parse(a.response_json),
          correctResponse: correctResponse(q),
          rationales: extractRationales(q),
          reference: q.reference,
        });
      }
    }
  }

  return { total, correct, accuracy, elapsedMs, byDomain, byQuadrant, missed, scores: sessionScores(byDomain, domainOrder) };
}

// Estimated 1-36 section scores for THIS session alone, from this session's
// own answers -- distinct from the dashboard's estimate, which is computed
// over a rolling window of recent attempts across all sessions.
//
// This one is what makes a mock exam feel like a practice test rather than a
// long quiz: you sat 131 questions in 125 minutes and you want the number.
// The scale conversion itself is imported rather than reimplemented, so the
// summary and the dashboard can never disagree about what 78% correct in
// Reading is worth. Read scoring.js's header before changing that mapping.
//
// A section needs MIN_ATTEMPTS answered items before it is scored at all,
// which means a short adaptive session that happened to touch two sections
// gets `null` for both and no composite -- correct, and the reason this is
// computed for every mode rather than special-cased to mock. A 5-question
// quiz should not report a composite, and this is what stops it.
function sessionScores(byDomain, domainOrder) {
  const sections = domainOrder.map((id) => {
    const { correct, total } = byDomain[id];
    const sufficient = total >= MIN_ATTEMPTS;
    return {
      id,
      correct,
      total,
      sufficient,
      percentCorrect: total > 0 ? correct / total : null,
      scale: sufficient ? scaledScore(correct / total) : null,
    };
  });

  const scored = sections.filter((s) => s.scale !== null);
  const complete = sections.length > 0 && scored.length === sections.length;

  return {
    sections,
    composite: complete ? Math.round(scored.reduce((a, s) => a + s.scale, 0) / scored.length) : null,
    sufficient: complete,
  };
}

// ---------------------------------------------------------------------------
// rebuildQuestionState
// ---------------------------------------------------------------------------

// Rebuilds ONLY this profile's question_state rows, by replaying only this
// profile's attempts. A rebuild that wiped the whole table (every profile)
// and replayed just one profile's attempts would silently destroy every
// other profile's derived state -- see test/isolation.test.js's dedicated
// rebuild test for the regression this guards against.
export function rebuildQuestionState(db, profileId, bank) {
  requireProfileId(profileId, 'rebuildQuestionState');
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM question_state WHERE profile_id = ?').run(profileId);

    const attempts = db.prepare(
      'SELECT * FROM attempts WHERE profile_id = ? ORDER BY answered_at ASC, id ASC'
    ).all(profileId);

    const states = new Map();
    for (const a of attempts) {
      const prev = states.get(a.question_id) || null;
      const next = nextState(prev, { correct: !!a.correct, confidence: a.confidence }, a.answered_at);
      const timesSeen = (prev ? prev.timesSeen : 0) + 1;
      const timesCorrect = (prev ? prev.timesCorrect : 0) + (a.correct ? 1 : 0);
      states.set(a.question_id, { ...next, timesSeen, timesCorrect, lastSeenAt: a.answered_at });
    }

    for (const [questionId, st] of states) {
      db.prepare(
        `INSERT INTO question_state
           (profile_id, question_id, box, due_at, last_seen_at, times_seen, times_correct, last_was_misconception)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(profileId, questionId, st.box, st.dueAt, st.lastSeenAt, st.timesSeen, st.timesCorrect, st.lastWasMisconception);
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
