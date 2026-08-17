import { test } from 'node:test';
import assert from 'node:assert';
import { scoreQuestion, selectSet, makeRng, buildContext, WEIGHTS } from '../src/scheduler.js';
import { openDb } from '../src/db.js';
import { createSession, submitAnswer } from '../src/sessions.js';

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;
const noJitter = () => 0;

// A fresh openDb(':memory:') always runs migration v2 immediately, which
// auto-creates exactly one "Default" profile before anything else exists in
// the db -- so it deterministically gets id 1. buildContext/createSession/
// submitAnswer all take profileId as a REQUIRED parameter now; PID captures
// that deterministic value instead of re-querying it in every test.
const PID = 1;

const q = (id, over = {}) => ({
  id, domain: 'math', job_task: 'jt1',
  knowledge: ['algebra'], type: 'multiple_choice', ...over });

function ctxOf({ states = {}, accuracies = {} } = {}) {
  return { states: new Map(Object.entries(states)),
           accuracies: new Map(Object.entries(accuracies)) };
}

test('WEIGHTS exposes all six tunable coefficients', () => {
  assert.deepStrictEqual(WEIGHTS,
    { overdue: 1.0, weakness: 1.2, unseen: 0.8, misconception: 1.5, jitter: 0.3, recency: 1.2 });
});

test('makeRng is deterministic for a given seed and differs across seeds', () => {
  const a = makeRng(42), b = makeRng(42), c = makeRng(43);
  const seqA = [a(), a(), a()];
  assert.deepStrictEqual(seqA, [b(), b(), b()]);
  assert.notDeepStrictEqual(seqA, [c(), c(), c()]);
  for (const v of seqA) assert.ok(v >= 0 && v < 1, `${v} out of range`);
});

test('an unseen question scores its unseen weight', () => {
  assert.strictEqual(scoreQuestion(q('a'), ctxOf(), NOW, noJitter), WEIGHTS.unseen);
});

test('a misconception outranks a merely-overdue question', () => {
  const ctx = ctxOf({ states: {
    m: { box: 0, dueAt: NOW,         lastWasMisconception: 1, timesSeen: 3 },
    o: { box: 1, dueAt: NOW - 1*DAY, lastWasMisconception: 0, timesSeen: 3 } } });
  assert.ok(scoreQuestion(q('m'), ctx, NOW, noJitter)
          > scoreQuestion(q('o'), ctx, NOW, noJitter));
});

test('overdueness scales with lateness and caps at 2', () => {
  const mk = (late) => ctxOf({ states: {
    a: { box: 1, dueAt: NOW - late, lastWasMisconception: 0, timesSeen: 1 } } });
  const s1 = scoreQuestion(q('a'), mk(1 * DAY), NOW, noJitter);
  const s2 = scoreQuestion(q('a'), mk(9 * DAY), NOW, noJitter);
  assert.ok(s2 > s1);
  assert.ok(s2 <= WEIGHTS.overdue * 2 + 1e-9, `overdueness must cap at 2, got ${s2}`);
});

test('a due box-0 question scores the cap, not Infinity', () => {
  const ctx = ctxOf({ states: {
    a: { box: 0, dueAt: NOW - 1000, lastWasMisconception: 0, timesSeen: 2 } } });
  const s = scoreQuestion(q('a'), ctx, NOW, noJitter);
  assert.ok(Number.isFinite(s), `score must be finite, got ${s}`);
  assert.strictEqual(s, WEIGHTS.overdue * 2);
});

test('a question not yet due contributes no overdueness', () => {
  const ctx = ctxOf({ states: {
    a: { box: 2, dueAt: NOW + 5*DAY, lastWasMisconception: 0, timesSeen: 2 } } });
  assert.strictEqual(scoreQuestion(q('a'), ctx, NOW, noJitter), 0);
});

test('weakness uses the question\'s WEAKEST tag across both axes', () => {
  const ctx = ctxOf({
    states: { a: { box: 2, dueAt: NOW + DAY, lastWasMisconception: 0, timesSeen: 5 } },
    accuracies: {
      'exam:math': { accuracy: 0.9, sufficient: true },
      'exam:jt1':                { accuracy: 0.9, sufficient: true },
      'knowledge:algebra':    { accuracy: 0.2, sufficient: true },
    } });
  assert.ok(Math.abs(scoreQuestion(q('a'), ctx, NOW, noJitter) - WEIGHTS.weakness * 0.8) < 1e-9,
    'must reflect the 0.2-accuracy tag, not the 0.9 ones');
});

test('tags with insufficient data do not count as weakness', () => {
  const ctx = ctxOf({
    states: { a: { box: 2, dueAt: NOW + DAY, lastWasMisconception: 0, timesSeen: 5 } },
    accuracies: { 'knowledge:algebra': { accuracy: 0.1, sufficient: false } } });
  assert.strictEqual(scoreQuestion(q('a'), ctx, NOW, noJitter), 0,
    'an unmeasured topic is not evidence of weakness');
});

test('weakness resolves tags on the correct AXIS, not by bare name', () => {
  // A tag string can name BOTH a section and a knowledge area (the shipped
  // catalog avoids that by convention, not by construction -- see stats.js).
  // A question in the 'reading' SECTION must read the exam-axis entry, not the
  // knowledge-axis one, even though both keys carry the same bare tag.
  const readingQ = q('ops', { domain: 'reading', job_task: 'jt-reading',
                          knowledge: ['algebra'] });
  const ctx = ctxOf({
    states: { ops: { box: 2, dueAt: NOW + DAY, lastWasMisconception: 0, timesSeen: 9 } },
    accuracies: {
      'exam:reading':      { accuracy: 0.9, sufficient: true },
      'knowledge:reading': { accuracy: 0.1, sufficient: true },
      'exam:jt-ops':          { accuracy: 0.9, sufficient: true },
      'knowledge:algebra': { accuracy: 0.9, sufficient: true },
    } });
  const score = scoreQuestion(readingQ, ctx, NOW, noJitter);
  assert.ok(Math.abs(score - WEIGHTS.weakness * 0.1) < 1e-9,
    `must use exam:reading (0.9), not knowledge:reading (0.1); got ${score}`);
});

test('selectSet returns the requested count, highest scoring, without repeats', () => {
  const bank = [q('seen1'), q('seen2'), q('new1'), q('new2')];
  const ctx = ctxOf({ states: {
    seen1: { box: 3, dueAt: NOW + 9*DAY, lastWasMisconception: 0, timesSeen: 4 },
    seen2: { box: 3, dueAt: NOW + 9*DAY, lastWasMisconception: 0, timesSeen: 4 } } });
  const picked = selectSet(bank, ctx, { count: 2, now: NOW, rng: noJitter });
  assert.strictEqual(picked.length, 2);
  assert.deepStrictEqual(picked.map(p => p.id).sort(), ['new1', 'new2']);
});

test('selectSet honours a filter', () => {
  const bank = [q('a'), q('b', { domain: 'reading' })];
  const picked = selectSet(bank, ctxOf(), {
    count: 5, now: NOW, rng: noJitter, filter: x => x.domain === 'reading' });
  assert.deepStrictEqual(picked.map(p => p.id), ['b']);
});

test('selectSet returns fewer than requested rather than repeating', () => {
  const picked = selectSet([q('a')], ctxOf(), { count: 10, now: NOW, rng: noJitter });
  assert.strictEqual(picked.length, 1);
});

test('selectSet on an empty bank returns an empty array', () => {
  assert.deepStrictEqual(selectSet([], ctxOf(), { count: 5, now: NOW, rng: noJitter }), []);
});

test('equal scores break ties by id for stable ordering', () => {
  const bank = [q('zebra'), q('alpha'), q('mango')];
  const picked = selectSet(bank, ctxOf(), { count: 3, now: NOW, rng: noJitter });
  assert.deepStrictEqual(picked.map(p => p.id), ['alpha', 'mango', 'zebra']);
});

test('the same seed produces the same set twice', () => {
  const bank = Array.from({ length: 30 }, (_, i) => q(`q${i}`));
  const ids = () => selectSet(bank, ctxOf(), { count: 10, now: NOW, rng: makeRng(7) })
    .map(x => x.id);
  assert.deepStrictEqual(ids(), ids());
});

test('jitter breaks ties so repeat quizzes differ', () => {
  const bank = Array.from({ length: 30 }, (_, i) => q(`q${i}`));
  const a = selectSet(bank, ctxOf(), { count: 10, now: NOW, rng: makeRng(1) }).map(x => x.id);
  const b = selectSet(bank, ctxOf(), { count: 10, now: NOW, rng: makeRng(2) }).map(x => x.id);
  assert.notDeepStrictEqual(a, b);
});

test('scoreQuestion does not mutate the question or the context', () => {
  const ctx = ctxOf({ states: { a: { box: 1, dueAt: NOW, lastWasMisconception: 0, timesSeen: 1 } } });
  const question = q('a');
  const qBefore = JSON.stringify(question);
  const sBefore = JSON.stringify([...ctx.states]);
  scoreQuestion(question, ctx, NOW, noJitter);
  assert.strictEqual(JSON.stringify(question), qBefore);
  assert.strictEqual(JSON.stringify([...ctx.states]), sBefore);
});

test('buildContext translates snake_case DB columns to the camelCase the scorer reads', () => {
  const db = openDb(':memory:');
  db.prepare(`INSERT INTO question_state
    (profile_id, question_id, box, due_at, last_seen_at, times_seen, times_correct, last_was_misconception)
    VALUES (${PID}, 'a', 3, ${NOW - DAY}, ${NOW - DAY}, 7, 4, 1)`).run();
  const bank = [q('a')];
  const ctx = buildContext(db, PID, bank);
  const st = ctx.states.get('a');
  assert.ok(st, 'buildContext must load question_state rows');
  assert.strictEqual(st.box, 3);
  assert.strictEqual(st.dueAt, NOW - DAY);
  assert.strictEqual(st.timesSeen, 7);
  assert.strictEqual(st.lastWasMisconception, 1);
  assert.strictEqual(st.lastSeenAt, NOW - DAY);
  // The whole point: a real DB-backed context must score differently from an empty one.
  assert.notStrictEqual(
    scoreQuestion(q('a'), ctx, NOW, noJitter),
    scoreQuestion(q('a'), ctxOf(), NOW, noJitter));
});

test('buildContext accuracies are keyed so weakness() can actually find them', () => {
  // This is the integration test that catches a bare-tag lookup. The hand-built
  // ctxOf() fixtures above cannot: they are written in whatever format the
  // implementation happens to expect. Only a real allTagAccuracies result can
  // prove the two halves agree.
  const db = openDb(':memory:');
  const bank = [q('a', { domain: 'math', job_task: 'jt1',
                         knowledge: ['algebra'] })];
  db.prepare(`INSERT INTO sessions (id,profile_id,mode,config_json,started_at)
              VALUES (1,${PID},'adaptive','{}',1)`).run();
  const ins = db.prepare(`INSERT INTO attempts
    (profile_id,session_id,question_id,answered_at,correct,confidence,response_json,elapsed_ms)
    VALUES (${PID},1,'a',?,0,'unsure','{}',1000)`);
  for (let i = 0; i < 8; i++) ins.run(1000 + i);   // 8 wrong answers -> genuinely weak

  // Neutralize every other scoring term so weakness is the only possible
  // contributor: not due (overdueness = 0), seen (unseen = 0), no
  // misconception flag (misconception = 0), and last seen long enough ago
  // (3 days, past the 2-day recency window) that recency = 0 too.
  db.prepare(`INSERT INTO question_state
    (profile_id, question_id, box, due_at, last_seen_at, times_seen, times_correct, last_was_misconception)
    VALUES (${PID}, 'a', 3, ${NOW + DAY}, ${NOW - 3 * DAY}, 8, 0, 0)`).run();

  const ctx = buildContext(db, PID, bank);
  const score = scoreQuestion(bank[0], ctx, NOW, noJitter);
  // Laplace-smoothed accuracy for 0 correct / 8 total = (0+1)/(8+2) = 0.1,
  // sufficient (8 >= 5), so weakness = 1 - 0.1 = 0.9.
  assert.ok(Math.abs(score - WEIGHTS.weakness * 0.9) < 1e-9,
    'a question with 8 wrong answers must score exactly WEIGHTS.weakness * 0.9; ' +
    'a score of 0 means weakness() looked up keys that buildContext never produced');
});

test('buildContext requires profileId', () => {
  const db = openDb(':memory:');
  assert.throws(() => buildContext(db, undefined, [q('a')]), /profileId/);
});

// ---------------------------------------------------------------------------
// Coverage regression test.
//
// Before the recency penalty, a due box-0 item's overdueness sat permanently
// at the clamp ceiling (2.0), so a handful of failing questions recycled
// forever and the rest of the bank was starved: measured runs saw only
// 19/150 (12.7%) and 35/150 (23.3%) distinct questions drawn across 300
// attempts. This test simulates a run of the same shape (~300 attempts over
// ~15 sessions, one weak area answered wrong most of the time) against a
// synthetic ~100-question bank and asserts BOTH that coverage recovers AND
// that adaptation to the weak area survives -- the fix must not simply turn
// the scheduler into "unseen, then random".
//
// Session gaps average ~2 days (per the brief) but are deliberately bursty
// (mostly same-day-ish, occasionally a multi-day catch-up) rather than a
// rigid 48h metronome. This matters for the test's validity, not just
// realism: recency decays to exactly 0 at precisely a 2-day gap, so an
// evenly-spaced "every session exactly 2 days apart" simulation makes the
// new term silently inert (verified by hand: with a fixed 2-day cadence,
// disabling recency entirely -- WEIGHTS.recency = 0 -- produces the
// bit-for-bit IDENTICAL draw sequence, which would make this test pass for
// the wrong reason, or pass regardless of whether the fix even works).
// Confidence also isn't hardcoded to 'sure' on every wrong answer: doing so
// would flag every miss as a misconception, whose weight (1.5) alone keeps a
// failing item's score above recency's maximum possible subtraction (1.2)
// forever, which -- again verified by hand -- makes recency's contribution
// unable to change any selection. Right answers are 'sure', wrong ones
// 'unsure', which is both more realistic and lets the fix actually engage.
//
// Verified against 10 different seed combinations before picking this one:
// with recency active, distinct coverage was ALWAYS higher than with
// WEIGHTS.recency forced to 0 on the identical simulation (deltas ranged
// +2 to +44 questions), so this is not a threshold tuned to one lucky seed.
test('adaptive scheduler covers most of the bank over a simulated study period, while still favoring a weak area', () => {
  const db = openDb(':memory:');

  const WEAK_TAG = 'algebra';
  const WEAK_COUNT = 20;
  const OTHER_TAG_COUNT = 9;
  const OTHER_COUNT = 80;
  const BANK_SIZE = WEAK_COUNT + OTHER_COUNT; // 100

  const mcOptions = [
    { text: 'A', correct: true },
    { text: 'B', correct: false },
    { text: 'C', correct: false },
    { text: 'D', correct: false },
  ];

  const bank = [];
  for (let i = 0; i < WEAK_COUNT; i++) {
    bank.push({
      id: `weak${i}`, type: 'multiple_choice',
      domain: 'cardio-domain', job_task: 'cardio-jt',
      knowledge: [WEAK_TAG], options: mcOptions,
    });
  }
  for (let i = 0; i < OTHER_COUNT; i++) {
    const g = i % OTHER_TAG_COUNT; // spreads the rest across 9 unrelated tags
    bank.push({
      id: `other${i}`, type: 'multiple_choice',
      domain: `domain-${g}`, job_task: `jt-${g}`,
      knowledge: [`topic-${g}`], options: mcOptions,
    });
  }
  assert.strictEqual(bank.length, BANK_SIZE);

  // Scheduler rng, answer-correctness rng, and session-gap rng are all
  // independently seeded so the whole simulation is deterministic.
  const schedulerRng = makeRng(20260813);
  const answerRng = makeRng(9001);
  const gapRng = makeRng(4242);

  const seenIds = new Set();
  let totalAttempts = 0;
  let weakAttempts = 0;
  let now = NOW;

  const SESSIONS = 15;
  const PER_SESSION = 20;

  for (let session = 0; session < SESSIONS; session++) {
    const s = createSession(db, PID, bank, null,
      { mode: 'adaptive', count: PER_SESSION, now, rng: schedulerRng });

    for (const qid of s.questionIds) {
      const question = bank.find((b) => b.id === qid);
      const isWeak = question.knowledge.includes(WEAK_TAG);
      // Weak area: wrong ~85% of the time. Everything else: right ~75%.
      const correct = isWeak ? answerRng() >= 0.85 : answerRng() < 0.75;

      submitAnswer(db, PID, bank, s.id, {
        questionId: qid,
        response: correct ? { choice: 0 } : { choice: 1 },
        confidence: correct ? 'sure' : 'unsure', elapsedMs: 1000, now,
      });

      seenIds.add(qid);
      totalAttempts++;
      if (isWeak) weakAttempts++;
    }

    // ~80% same-day-ish gaps (0.05-0.3d), ~20% multi-day catch-up (8-10d);
    // averages to roughly 2 days/session as specified, without ever landing
    // exactly on the 2-day mark that would zero out every recency term.
    now += (gapRng() < 0.8 ? 0.05 + gapRng() * 0.25 : 8 + gapRng() * 2) * DAY;
  }

  assert.strictEqual(totalAttempts, SESSIONS * PER_SESSION);

  const distinctSeen = seenIds.size;
  const weakShareOfBank = WEAK_COUNT / BANK_SIZE;       // 20%
  const weakShareOfDraws = weakAttempts / totalAttempts;

  // Coverage improved: the pre-fix scheduler yielded roughly 19-35 distinct
  // questions out of 150 (12.7%-23.3%) on real-world runs of this shape.
  assert.ok(distinctSeen >= 45,
    `coverage regression: only ${distinctSeen}/${BANK_SIZE} distinct questions were drawn ` +
    `across ${totalAttempts} attempts over ${SESSIONS} sessions (${(100 * distinctSeen / BANK_SIZE).toFixed(1)}%; need >= 45).`);

  // Adaptation survived: the weak area (20% of the bank) must still be drawn
  // at a materially higher rate than its share -- the fix must stop the
  // starvation without flattening the scheduler into "seen once, forget it".
  assert.ok(weakShareOfDraws > weakShareOfBank * 1.5,
    `weak-area draws were ${(weakShareOfDraws * 100).toFixed(1)}% of all draws, not materially ` +
    `above its ${(weakShareOfBank * 100).toFixed(1)}% share of the bank -- adaptation to weakness ` +
    `did not survive the recency fix.`);
});
