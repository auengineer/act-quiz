import { test } from 'node:test';
import assert from 'node:assert';
import { openDb } from '../src/db.js';
import { loadCatalog } from '../src/content/catalog.js';
import { scaledScore, estimateScores, MIN_SCALE, MAX_SCALE, MIN_ATTEMPTS } from '../src/scoring.js';

const catalog = loadCatalog();
const PID = 1; // openDb(':memory:') always auto-creates exactly one profile, id 1.

const bank = [...catalog.domains.values()].map((d) => ({
  id: `q-${d.id}`, domain: d.id, job_task: d.jobTasks[0].id,
  knowledge: ['algebra'], difficulty: 2, type: 'multiple_choice',
}));

function seed(attempts) {
  const db = openDb(':memory:');
  db.prepare(
    `INSERT INTO sessions (id, profile_id, mode, config_json, started_at) VALUES (1, ?, 'adaptive', '{}', 1)`
  ).run(PID);
  const ins = db.prepare(
    `INSERT INTO attempts (profile_id, session_id, question_id, answered_at, correct, confidence, response_json, elapsed_ms)
     VALUES (?, 1, ?, ?, ?, 'sure', '{}', 100)`
  );
  attempts.forEach((a, i) => ins.run(PID, a.qid, 1_700_000_000_000 + i, a.correct ? 1 : 0));
  return db;
}

const rep = (n, a) => Array.from({ length: n }, () => a);

// ---------------------------------------------------------------------------
// The conversion curve
// ---------------------------------------------------------------------------

test('scaledScore spans the full 1-36 range at the extremes', () => {
  assert.strictEqual(scaledScore(0), MIN_SCALE);
  assert.strictEqual(scaledScore(1), MAX_SCALE);
});

test('scaledScore is monotonic across the whole domain', () => {
  let prev = -Infinity;
  for (let p = 0; p <= 1.0001; p += 0.01) {
    const s = scaledScore(Math.min(1, p));
    assert.ok(s >= prev, `not monotonic at ${p.toFixed(2)}: ${s} followed ${prev}`);
    prev = s;
  }
});

test('scaledScore never leaves the 1-36 range', () => {
  for (let p = 0; p <= 1.0001; p += 0.005) {
    const s = scaledScore(Math.min(1, p));
    assert.ok(s >= MIN_SCALE && s <= MAX_SCALE, `${s} out of range at ${p}`);
    assert.strictEqual(s, Math.round(s), 'scale scores are whole numbers');
  }
});

test('scaledScore clamps rather than extrapolating outside 0..1', () => {
  assert.strictEqual(scaledScore(-0.5), MIN_SCALE);
  assert.strictEqual(scaledScore(2), MAX_SCALE);
});

test('scaledScore lands in plausible territory at familiar accuracies', () => {
  // Not exact -- see scoring.js's header on why an exact table cannot exist --
  // but a curve that put 50% correct at a 30 would be plainly broken.
  assert.ok(scaledScore(0.5) >= 17 && scaledScore(0.5) <= 21, scaledScore(0.5));
  assert.ok(scaledScore(0.75) >= 23 && scaledScore(0.75) <= 27, scaledScore(0.75));
  assert.ok(scaledScore(0.9) >= 29 && scaledScore(0.9) <= 33, scaledScore(0.9));
});

test('the top of the curve is steeper than the middle', () => {
  // The defining shape of a real ACT conversion table: near-perfect raw scores
  // are worth several scale points each, mid-range ones far less. A curve that
  // lost this would flatten the difference between a 32 and a 36.
  const midSlope = scaledScore(0.60) - scaledScore(0.55);
  const topSlope = scaledScore(0.98) - scaledScore(0.93);
  assert.ok(topSlope > midSlope, `top slope ${topSlope} should exceed mid slope ${midSlope}`);
});

test('scaledScore rejects a non-finite input rather than returning a number', () => {
  assert.throws(() => scaledScore(NaN), /finite/);
  assert.throws(() => scaledScore(undefined), /finite/);
});

// ---------------------------------------------------------------------------
// estimateScores
// ---------------------------------------------------------------------------

test('a profile with no history gets no scores at all', () => {
  const r = estimateScores(seed([]), PID, bank, catalog);
  assert.strictEqual(r.composite, null);
  assert.strictEqual(r.sufficient, false);
  assert.strictEqual(r.sections.length, catalog.domains.size);
  for (const s of r.sections) {
    assert.strictEqual(s.scale, null, `${s.id} invented a score from nothing`);
    assert.strictEqual(s.percentCorrect, null);
  }
});

// The single most important honesty property in this module. Laplace-smoothed
// accuracy would report 50% (and a scale score around 19) for a section with
// zero evidence; raw accuracy reports nothing.
test('section scores use RAW accuracy, never the Laplace-smoothed value', () => {
  const r = estimateScores(seed(rep(5, { qid: 'q-math', correct: true })), PID, bank, catalog);
  const math = r.sections.find((s) => s.id === 'math');
  assert.strictEqual(math.percentCorrect, 1, 'smoothing would report 6/7, not 5/5');
  assert.strictEqual(math.scale, MAX_SCALE);
});

test('a section under the attempt bar gets no score', () => {
  const attempts = rep(MIN_ATTEMPTS - 1, { qid: 'q-math', correct: true });
  const math = estimateScores(seed(attempts), PID, bank, catalog).sections
    .find((s) => s.id === 'math');
  assert.strictEqual(math.total, MIN_ATTEMPTS - 1);
  assert.strictEqual(math.scale, null, 'four attempts must not produce a score');
  assert.strictEqual(math.sufficient, false);
});

test('a section exactly AT the attempt bar gets a score', () => {
  const attempts = rep(MIN_ATTEMPTS, { qid: 'q-math', correct: true });
  const math = estimateScores(seed(attempts), PID, bank, catalog).sections
    .find((s) => s.id === 'math');
  assert.strictEqual(math.sufficient, true);
  assert.ok(math.scale !== null);
});

test('no composite is produced while any section is still short of data', () => {
  const attempts = [
    ...rep(10, { qid: 'q-english', correct: true }),
    ...rep(10, { qid: 'q-math', correct: true }),
    ...rep(2, { qid: 'q-reading', correct: true }), // under the bar
  ];
  const r = estimateScores(seed(attempts), PID, bank, catalog);
  assert.strictEqual(r.composite, null,
    'a composite averaged over only the sections that happen to have data would be a fabrication');
  assert.strictEqual(r.scoredSections, 2);
  assert.strictEqual(r.totalSections, 3);
});

test('a composite appears once every section clears the bar', () => {
  const attempts = bank.flatMap((q) => rep(10, { qid: q.id, correct: true }));
  const r = estimateScores(seed(attempts), PID, bank, catalog);
  assert.strictEqual(r.sufficient, true);
  assert.strictEqual(r.composite, MAX_SCALE, 'all correct in every section is a 36');
});

test('the composite is the mean of the section scores, rounded half up', () => {
  // English 10/10 (36), Math 5/10 (19-ish), Reading 8/10 (27-ish). Whatever the
  // curve returns, the composite must be exactly the rounded mean of the three.
  const attempts = [
    ...rep(10, { qid: 'q-english', correct: true }),
    ...rep(5, { qid: 'q-math', correct: true }), ...rep(5, { qid: 'q-math', correct: false }),
    ...rep(8, { qid: 'q-reading', correct: true }), ...rep(2, { qid: 'q-reading', correct: false }),
  ];
  const r = estimateScores(seed(attempts), PID, bank, catalog);
  const mean = r.sections.reduce((a, s) => a + s.scale, 0) / r.sections.length;
  assert.strictEqual(r.composite, Math.round(mean));
});

test('sections come back in catalog order, whatever order the attempts arrived in', () => {
  const attempts = [
    ...rep(6, { qid: 'q-reading', correct: true }),
    ...rep(6, { qid: 'q-english', correct: false }),
    ...rep(6, { qid: 'q-math', correct: true }),
  ];
  const r = estimateScores(seed(attempts), PID, bank, catalog);
  assert.deepStrictEqual(r.sections.map((s) => s.id), [...catalog.domains.keys()]);
});

test('estimateScores honors the accuracy window', () => {
  // 20 wrong then 6 right on the same question. Unwindowed that is 6/26; with
  // a window of 6 it is 6/6, and the two must produce visibly different scores.
  const attempts = [
    ...rep(20, { qid: 'q-math', correct: false }),
    ...rep(6, { qid: 'q-math', correct: true }),
  ];
  const db = seed(attempts);
  const wide = estimateScores(db, PID, bank, catalog, { window: 100 }).sections
    .find((s) => s.id === 'math');
  const narrow = estimateScores(db, PID, bank, catalog, { window: 6 }).sections
    .find((s) => s.id === 'math');
  assert.strictEqual(narrow.percentCorrect, 1);
  assert.ok(wide.percentCorrect < 0.3);
  assert.ok(narrow.scale > wide.scale);
});
