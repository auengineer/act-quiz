// THE LEAK DETECTOR.
//
// The user chose a single shared database with a `profile_id` column over
// one database file per profile. That choice buys future cross-profile
// comparison, at the cost of one specific risk: every query in every
// function that touches user data must remember its `profile_id` filter.
// Drop the filter on any one of them and two people's answer history blends
// together -- silently. No exception is thrown, no page looks broken, the
// numbers just quietly become wrong.
//
// This file is the thing that would actually catch that. Two profiles are
// seeded with DELIBERATELY OPPOSITE answer patterns -- Alice is confidently
// right about algebra, Bob is confidently wrong about it (and right about
// something else) -- so that any blending between them is arithmetically
// obvious rather than a coincidence that might average out unnoticed. Every
// public function that reads or writes user data is then exercised "as
// Alice" and asserted to see only Alice's numbers, then critical ones are
// repeated "as Bob" to catch a filter that happens to work in only one
// direction.

import { test } from 'node:test';
import assert from 'node:assert';
import { openDb } from '../src/db.js';
import { loadCatalog } from '../src/content/catalog.js';
import { createProfile } from '../src/profiles.js';
import {
  createSession, nextQuestion, submitAnswer, finishSession, rebuildQuestionState,
} from '../src/sessions.js';
import {
  tagAccuracy, allTagAccuracies, quadrantCounts, coverage, domainAccuracies, weakestTags,
} from '../src/stats.js';
import { estimateScores } from '../src/scoring.js';
import { buildContext, makeRng, WEIGHTS } from '../src/scheduler.js';
import { getSettings, saveSettings } from '../src/settings.js';

const catalog = loadCatalog();
const DOMAIN = 'math';
const JT = catalog.domains.get(DOMAIN).jobTasks[0].id;
const NOW = 1_700_000_000_000;

function mcQuestion(id, knowledge) {
  return {
    id, type: 'multiple_choice', domain: DOMAIN, job_task: JT,
    knowledge: [knowledge],
    options: [{ text: 'Right', correct: true }, { text: 'Wrong', correct: false }],
  };
}

// Alice (profile A): 6 algebra questions, ALL answered correctly and
// confidently, across 2 sessions -- plus one unrelated 'geometry' question she
// gets wrong, so her own mistakes-mode pool has genuine content of its own
// (distinct from Bob's) rather than trivially being empty.
const A_ALGEBRA = ['a-algebra-1', 'a-algebra-2', 'a-algebra-3', 'a-algebra-4', 'a-algebra-5', 'a-algebra-6'];
const A_GEOMETRY = ['a-geometry-1'];

// Bob (profile B): 5 DIFFERENT algebra questions, ALL answered wrong and
// confidently (his declared weak area, and a "misconception" quadrant
// sample), plus 5 statistics-and-probability questions all answered correctly (his
// declared strong, different knowledge area) -- across 3 sessions, a
// different count than Alice's 2, with entirely different question ids.
const B_ALGEBRA = ['b-algebra-1', 'b-algebra-2', 'b-algebra-3', 'b-algebra-4', 'b-algebra-5'];
const B_STATS = ['b-stats-1', 'b-stats-2', 'b-stats-3', 'b-stats-4', 'b-stats-5'];

const bank = [
  ...A_ALGEBRA.map((id) => mcQuestion(id, 'algebra')),
  ...A_GEOMETRY.map((id) => mcQuestion(id, 'geometry')),
  ...B_ALGEBRA.map((id) => mcQuestion(id, 'algebra')),
  ...B_STATS.map((id) => mcQuestion(id, 'statistics-and-probability')),
];
const bankById = new Map(bank.map((q) => [q.id, q]));

// Builds a session pinned to an EXPLICIT question set, bypassing the
// adaptive scheduler's scoring entirely (the same trick api.js's
// handleDrillSession uses) -- this test needs to control precisely which
// ids land in which profile's history, not exercise question selection.
function drillSession(db, profileId, questionIds, now) {
  const configJson = JSON.stringify({ mode: 'targeted', filters: null, questionIds });
  const result = db.prepare(
    `INSERT INTO sessions (profile_id, mode, config_json, started_at) VALUES (?, 'targeted', ?, ?)`
  ).run(profileId, configJson, now);
  return { id: Number(result.lastInsertRowid), questionIds };
}

function answer(db, profileId, sessionId, questionId, { correct, confidence, now }) {
  const q = bankById.get(questionId);
  const choice = q.options.findIndex((o) => o.correct === correct);
  return submitAnswer(db, profileId, bank, sessionId, {
    questionId, response: { choice }, confidence, elapsedMs: 1000, now,
  });
}

// Fresh two-profile fixture with the opposite answer patterns described
// above. Built from scratch inside every test (rather than shared at module
// scope) so no test can see another test's mutations -- several of the
// checks below (finishSession, rebuildQuestionState) mutate the db.
function buildFixture() {
  const db = openDb(':memory:');
  const profileA = createProfile(db, { name: 'Alice', color: '#e63946' }, NOW);
  const profileB = createProfile(db, { name: 'Bob', color: '#1d7a9c' }, NOW);

  const aSession1 = drillSession(db, profileA.id, A_ALGEBRA.slice(0, 3), NOW);
  aSession1.questionIds.forEach((qid, i) =>
    answer(db, profileA.id, aSession1.id, qid, { correct: true, confidence: 'sure', now: NOW + i }));
  const aSession2 = drillSession(db, profileA.id, A_ALGEBRA.slice(3), NOW + 1000);
  aSession2.questionIds.forEach((qid, i) =>
    answer(db, profileA.id, aSession2.id, qid, { correct: true, confidence: 'sure', now: NOW + 1000 + i }));
  const aSession3 = drillSession(db, profileA.id, A_GEOMETRY, NOW + 1500);
  aSession3.questionIds.forEach((qid, i) =>
    answer(db, profileA.id, aSession3.id, qid, { correct: false, confidence: 'unsure', now: NOW + 1500 + i }));

  const bSession1 = drillSession(db, profileB.id, B_ALGEBRA.slice(0, 2), NOW + 2000);
  bSession1.questionIds.forEach((qid, i) =>
    answer(db, profileB.id, bSession1.id, qid, { correct: false, confidence: 'sure', now: NOW + 2000 + i }));
  const bSession2 = drillSession(db, profileB.id, B_ALGEBRA.slice(2), NOW + 3000);
  bSession2.questionIds.forEach((qid, i) =>
    answer(db, profileB.id, bSession2.id, qid, { correct: false, confidence: 'sure', now: NOW + 3000 + i }));
  const bSession3 = drillSession(db, profileB.id, B_STATS, NOW + 4000);
  bSession3.questionIds.forEach((qid, i) =>
    answer(db, profileB.id, bSession3.id, qid, { correct: true, confidence: 'sure', now: NOW + 4000 + i }));

  return {
    db, profileA, profileB,
    aSessions: { s1: aSession1, s2: aSession2, s3: aSession3 },
    bSessions: { s1: bSession1, s2: bSession2, s3: bSession3 },
  };
}

// A's true numbers, computed by hand from the fixture above (not derived
// from the functions under test), so every assertion below has an
// independently-known expected value: 7 attempts total (6 algebra
// correct + 1 geometry wrong), Laplace accuracy on algebra (6+1)/(6+2).
const A_ALGEBRA_ACCURACY = 7 / 8;
const A_TOTAL_ATTEMPTS = 7;
const B_ALGEBRA_ACCURACY = 1 / 7;
const B_TOTAL_ATTEMPTS = 10;

test('tagAccuracy(algebra) as Alice reflects ONLY her 6 correct answers, never Bob\'s 5 wrong ones', () => {
  const { db, profileA } = buildFixture();
  const s = tagAccuracy(db, profileA.id, bank, 'algebra');
  assert.strictEqual(s.total, 6,
    `expected total=6 (Alice's own algebra attempts only), got ${s.total}`);
  assert.strictEqual(s.correct, 6,
    `expected correct=6 (Alice got every one right), got ${s.correct}`);
  assert.strictEqual(s.accuracy, A_ALGEBRA_ACCURACY,
    `expected accuracy=${A_ALGEBRA_ACCURACY} (Laplace 7/8), got ${s.accuracy} -- ` +
    `a value near 0.5 or lower would mean Bob's wrong answers leaked in`);
});

test('allTagAccuracies as Alice: every entry\'s total is bounded by her own 7 attempts, never Bob\'s', () => {
  const { db, profileA } = buildFixture();
  const all = allTagAccuracies(db, profileA.id, bank);
  for (const [key, entry] of all) {
    assert.ok(entry.total <= A_TOTAL_ATTEMPTS,
      `tag ${key}: expected total <= ${A_TOTAL_ATTEMPTS} (Alice's whole attempt count), got ${entry.total}`);
  }
  const domainEntry = all.get('exam:' + DOMAIN);
  assert.strictEqual(domainEntry.total, A_TOTAL_ATTEMPTS,
    `expected the domain entry to total exactly Alice's ${A_TOTAL_ATTEMPTS} attempts, got ${domainEntry.total}`);
  const statsEntry = all.get('knowledge:statistics-and-probability');
  assert.strictEqual(statsEntry.total, 0,
    `expected 0 (Alice never touched Bob's statistics-and-probability questions), got ${statsEntry.total}`);
});

test('quadrantCounts as Alice equals her own totals exactly, not the combined total', () => {
  const { db, profileA } = buildFixture();
  const counts = quadrantCounts(db, profileA.id);
  const expected = { mastered: 6, fragile: 0, 'known-gap': 1, misconception: 0 };
  assert.deepStrictEqual(counts, expected,
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(counts)} -- ` +
    `a mastered count of 11 or a nonzero misconception count would mean Bob's attempts leaked in`);
});

test('coverage as Alice counts only the 7 questions she attempted, not Bob\'s 10', () => {
  const { db, profileA } = buildFixture();
  const c = coverage(db, profileA.id, bank);
  assert.strictEqual(c.seen, 7, `expected seen=7 (Alice's distinct questions), got ${c.seen}`);
  assert.strictEqual(c.total, bank.length, `expected total=${bank.length} (whole bank), got ${c.total}`);
});

test('per-section accuracy as Alice is computed from her attempts alone', () => {
  const { db, profileA } = buildFixture();
  const stats = domainAccuracies(db, profileA.id, bank, catalog).get(DOMAIN);
  assert.strictEqual(stats.total, 7,
    `expected total=7 (Alice's own attempts), got ${stats.total} -- ` +
    `17 here would mean Bob's 10 attempts were blended into the pool`);
  assert.strictEqual(stats.correct, 6, `expected correct=6, got ${stats.correct}`);
});

test('the estimated score as Alice is computed from her attempts alone', () => {
  const { db, profileA } = buildFixture();
  const section = estimateScores(db, profileA.id, bank, catalog).sections
    .find((x) => x.id === DOMAIN);
  assert.strictEqual(section.total, 7, `expected total=7, got ${section.total}`);
  assert.strictEqual(section.percentCorrect, 6 / 7,
    `expected raw 6/7 (NOT Laplace-smoothed -- see scoring.js), got ${section.percentCorrect}`);
  // Only one of the three sections has any data, so there must be no composite.
  assert.strictEqual(estimateScores(db, profileA.id, bank, catalog).composite, null,
    'a composite must not be produced from a single section');
});

test('weakestTags as Alice: algebra (Bob\'s declared weak area) does NOT read as weak for her', () => {
  const { db, profileA } = buildFixture();
  const weak = weakestTags(db, profileA.id, bank, 10);
  const algebra = weak.find((w) => w.tag === 'algebra');
  assert.ok(algebra, 'expected a sufficient-data algebra entry for Alice');
  assert.ok(algebra.accuracy > 0.8,
    `expected Alice's algebra accuracy > 0.8 (she got all 6 right), got ${algebra.accuracy} -- ` +
    `a low value here would mean Bob's wrong algebra answers dragged her accuracy down`);
});

test('buildContext as Alice: states and accuracies reflect only her own history', () => {
  const { db, profileA } = buildFixture();
  const ctx = buildContext(db, profileA.id, bank);
  const stateKeys = [...ctx.states.keys()].sort();
  const expectedKeys = [...A_ALGEBRA, ...A_GEOMETRY].sort();
  assert.deepStrictEqual(stateKeys, expectedKeys,
    `expected question_state keys ${JSON.stringify(expectedKeys)}, got ${JSON.stringify(stateKeys)} -- ` +
    `any b-* id here would mean Bob's question_state rows leaked into Alice's context`);

  const algebraAcc = ctx.accuracies.get('knowledge:algebra');
  assert.strictEqual(algebraAcc.total, 6,
    `expected Alice's algebra accuracy total=6 in buildContext's accuracies map, got ${algebraAcc.total}`);
});

test('createSession mistakes mode as Alice draws only HER wrong question, never Bob\'s 5 wrong algebra ones', () => {
  const { db, profileA } = buildFixture();
  const s = createSession(db, profileA.id, bank, catalog,
    { mode: 'mistakes', count: 10, now: NOW + 9000, rng: makeRng(1) });
  assert.deepStrictEqual(s.questionIds, A_GEOMETRY,
    `expected exactly Alice's own mistake ${JSON.stringify(A_GEOMETRY)}, got ${JSON.stringify(s.questionIds)} -- ` +
    `any b-algebra-* id here would mean Bob's mistakes leaked into Alice's mistakes-mode pool`);
});

test('nextQuestion / submitAnswer / finishSession as Alice cannot see or mutate Bob\'s session', () => {
  const { db, profileA, bSessions } = buildFixture();
  const bSessionId = bSessions.s1.id;

  assert.throws(() => nextQuestion(db, profileA.id, bank, bSessionId), /not found/i,
    `Alice must not be able to read Bob's session ${bSessionId}`);
  assert.throws(() => submitAnswer(db, profileA.id, bank, bSessionId, {
    questionId: B_ALGEBRA[0], response: { choice: 0 }, confidence: 'sure', elapsedMs: 1, now: NOW + 9000,
  }), /not found/i, `Alice must not be able to answer into Bob's session ${bSessionId}`);
  assert.throws(() => finishSession(db, profileA.id, bank, bSessionId, NOW + 9000), /not found/i,
    `Alice must not be able to finish Bob's session ${bSessionId}`);

  const stillOpen = db.prepare('SELECT ended_at FROM sessions WHERE id = ?').get(bSessionId);
  assert.strictEqual(stillOpen.ended_at, null,
    `expected Bob's session ${bSessionId} to remain un-finished (ended_at=null), got ${stillOpen.ended_at} -- ` +
    `Alice's rejected finishSession call must not have mutated it`);
});

test('getSettings as Alice never sees a weight Bob saved', () => {
  const { db, profileA, profileB } = buildFixture();
  saveSettings(db, profileB.id, { misconception: 9.99 });
  const settingsA = getSettings(db, profileA.id);
  assert.strictEqual(settingsA.weights.misconception, WEIGHTS.misconception,
    `expected Alice's misconception weight to still be the default ${WEIGHTS.misconception} ` +
    `(she never saved anything), got ${settingsA.weights.misconception} -- ` +
    `9.99 here would mean Bob's saved setting leaked into Alice's`);
});

test('a flag Bob raises is not listed for Alice', () => {
  const { db, profileA, profileB } = buildFixture();
  db.prepare('INSERT INTO flags (profile_id, question_id, created_at, reason) VALUES (?, ?, ?, ?)')
    .run(profileB.id, 'b-algebra-1', NOW, 'confusing wording');

  const flagsForA = db.prepare('SELECT * FROM flags WHERE profile_id = ?').all(profileA.id);
  assert.strictEqual(flagsForA.length, 0,
    `expected 0 flags for Alice, got ${flagsForA.length} -- Bob's flag leaked into her list`);

  const flagsForB = db.prepare('SELECT * FROM flags WHERE profile_id = ?').all(profileB.id);
  assert.strictEqual(flagsForB.length, 1, `expected 1 flag for Bob, got ${flagsForB.length}`);
});

// ---------------------------------------------------------------------------
// Repeat the critical ones as Bob, to catch a filter that happens to work in
// only one direction (e.g. WHERE profile_id = ? bound to the wrong variable,
// or hardcoded to whichever profile happened to be seeded first).
// ---------------------------------------------------------------------------

test('tagAccuracy(algebra) as Bob reflects ONLY his 5 wrong answers, never Alice\'s 6 correct ones', () => {
  const { db, profileB } = buildFixture();
  const s = tagAccuracy(db, profileB.id, bank, 'algebra');
  assert.strictEqual(s.total, 5, `expected total=5 (Bob's own algebra attempts only), got ${s.total}`);
  assert.strictEqual(s.correct, 0, `expected correct=0 (Bob got every one wrong), got ${s.correct}`);
  assert.strictEqual(s.accuracy, B_ALGEBRA_ACCURACY,
    `expected accuracy=${B_ALGEBRA_ACCURACY} (Laplace 1/7), got ${s.accuracy} -- ` +
    `a higher value would mean Alice's correct answers leaked in and improved Bob's score`);
});

test('quadrantCounts as Bob equals his own totals exactly, not the combined total', () => {
  const { db, profileB } = buildFixture();
  const counts = quadrantCounts(db, profileB.id);
  const expected = { mastered: 5, fragile: 0, 'known-gap': 0, misconception: 5 };
  assert.deepStrictEqual(counts, expected,
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(counts)}`);
});

test('coverage as Bob counts only the 10 questions he attempted, not Alice\'s 7', () => {
  const { db, profileB } = buildFixture();
  const c = coverage(db, profileB.id, bank);
  assert.strictEqual(c.seen, 10, `expected seen=10 (Bob's distinct questions), got ${c.seen}`);
});

test('per-section accuracy as Bob is computed from his attempts alone', () => {
  const { db, profileB } = buildFixture();
  const stats = domainAccuracies(db, profileB.id, bank, catalog).get(DOMAIN);
  assert.strictEqual(stats.total, 10,
    `expected total=10 (Bob's own attempts), got ${stats.total} -- ` +
    `17 here would mean Alice's 7 attempts were blended into the pool`);
  assert.strictEqual(stats.correct, 5, `expected correct=5, got ${stats.correct}`);
});

test('weakestTags as Bob: algebra genuinely ranks as HIS weakest, not diluted by Alice\'s perfect record', () => {
  const { db, profileB } = buildFixture();
  const weak = weakestTags(db, profileB.id, bank, 10);
  assert.strictEqual(weak[0].tag, 'algebra',
    `expected Bob's weakest tag to be "algebra", got "${weak[0].tag}"`);
  assert.ok(weak[0].accuracy < 0.2,
    `expected Bob's algebra accuracy < 0.2 (he got all 5 wrong), got ${weak[0].accuracy} -- ` +
    `a value pulled toward 0.5+ would mean Alice's correct answers leaked in`);
});

test('buildContext as Bob: states and accuracies reflect only his own history', () => {
  const { db, profileB } = buildFixture();
  const ctx = buildContext(db, profileB.id, bank);
  const stateKeys = [...ctx.states.keys()].sort();
  const expectedKeys = [...B_ALGEBRA, ...B_STATS].sort();
  assert.deepStrictEqual(stateKeys, expectedKeys,
    `expected question_state keys ${JSON.stringify(expectedKeys)}, got ${JSON.stringify(stateKeys)} -- ` +
    `any a-* id here would mean Alice's question_state rows leaked into Bob's context`);
});

test('createSession mistakes mode as Bob draws exactly his 5 wrong algebra questions, never Alice\'s', () => {
  const { db, profileB } = buildFixture();
  const s = createSession(db, profileB.id, bank, catalog,
    { mode: 'mistakes', count: 10, now: NOW + 9000, rng: makeRng(1) });
  assert.deepStrictEqual([...s.questionIds].sort(), [...B_ALGEBRA].sort(),
    `expected exactly Bob's own mistakes ${JSON.stringify(B_ALGEBRA)}, got ${JSON.stringify(s.questionIds)}`);
});

test('nextQuestion / submitAnswer / finishSession as Bob cannot see or mutate Alice\'s session', () => {
  const { db, profileB, aSessions } = buildFixture();
  const aSessionId = aSessions.s1.id;

  assert.throws(() => nextQuestion(db, profileB.id, bank, aSessionId), /not found/i,
    `Bob must not be able to read Alice's session ${aSessionId}`);
  assert.throws(() => submitAnswer(db, profileB.id, bank, aSessionId, {
    questionId: A_ALGEBRA[0], response: { choice: 0 }, confidence: 'sure', elapsedMs: 1, now: NOW + 9000,
  }), /not found/i, `Bob must not be able to answer into Alice's session ${aSessionId}`);
  assert.throws(() => finishSession(db, profileB.id, bank, aSessionId, NOW + 9000), /not found/i,
    `Bob must not be able to finish Alice's session ${aSessionId}`);
});

// ---------------------------------------------------------------------------
// rebuildQuestionState: a rebuild scoped to Alice must leave Bob's rows
// completely untouched. A rebuild that wipes the WHOLE table and replays
// only one profile's attempts is a realistic and destructive mistake -- this
// is the regression that guards against it.
// ---------------------------------------------------------------------------

test('rebuildQuestionState(db, profileA, bank) leaves Bob\'s question_state rows completely untouched', () => {
  const { db, profileA, profileB } = buildFixture();

  const bBefore = db.prepare(
    'SELECT * FROM question_state WHERE profile_id = ? ORDER BY question_id').all(profileB.id);
  assert.strictEqual(bBefore.length, 10, `precondition: expected Bob to have 10 question_state rows, got ${bBefore.length}`);
  const totalBefore = db.prepare('SELECT COUNT(*) c FROM question_state').get().c;

  rebuildQuestionState(db, profileA.id, bank);

  const bAfter = db.prepare(
    'SELECT * FROM question_state WHERE profile_id = ? ORDER BY question_id').all(profileB.id);
  assert.deepStrictEqual(bAfter, bBefore,
    `expected Bob's ${bBefore.length} question_state rows to be byte-identical after rebuilding ` +
    `Alice's state; before=${JSON.stringify(bBefore)} after=${JSON.stringify(bAfter)}`);

  const totalAfter = db.prepare('SELECT COUNT(*) c FROM question_state').get().c;
  assert.strictEqual(totalAfter, totalBefore,
    `expected total question_state row count to stay ${totalBefore} (Alice's 7 + Bob's 10), ` +
    `got ${totalAfter} -- a lower count would mean the rebuild wiped rows outside profile A's scope`);
});
