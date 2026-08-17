import { test } from 'node:test';
import assert from 'node:assert';
import { openDb } from '../src/db.js';
import { loadCatalog } from '../src/content/catalog.js';
import { tagAccuracy, allTagAccuracies, quadrantCounts,
         coverage, domainAccuracies, weakestTags, tagKey } from '../src/stats.js';

const catalog = loadCatalog();
const JT = catalog.domains.get('math').jobTasks[0].id;
const READING_JT = catalog.domains.get('reading').jobTasks[0].id;

// The axis-collision tests below need a tag string that names BOTH a section
// (exam axis) and a knowledge area. The shipped catalog has no such collision
// -- it avoids one by naming convention -- but nothing in the schema prevents
// a future one, and stats.js is written to survive it. COLLIDING_TAG stands in
// for that case so the defence stays tested rather than theoretical.
const COLLIDING_TAG = 'reading';

const bank = [
  { id: 'q1', domain: 'math', job_task: JT,
    knowledge: ['algebra'], difficulty: 2, type: 'multiple_choice' },
  { id: 'q2', domain: 'math', job_task: JT,
    knowledge: ['geometry'], difficulty: 2, type: 'multiple_choice' },
  { id: 'q3', domain: 'reading', job_task: READING_JT,
    knowledge: [COLLIDING_TAG], difficulty: 2, type: 'multiple_choice' },
];

// A fresh openDb(':memory:') always runs migration v2 immediately, which
// auto-creates exactly one profile (the "Default" one) before any other row
// exists -- so it is always the first, and only, row in `profiles`, and
// always gets id 1. All the stats functions below now take profileId as a
// REQUIRED parameter (see stats.js), so every seeded db in this file needs
// one to pass; PID captures that one deterministic value instead of
// querying it out in every single test.
const PID = 1;

function seed(attempts) {
  const db = openDb(':memory:');
  db.prepare(`INSERT INTO sessions (id,profile_id,mode,config_json,started_at)
              VALUES (1,${PID},'adaptive','{}',1)`).run();
  const ins = db.prepare(`INSERT INTO attempts
    (profile_id,session_id,question_id,answered_at,correct,confidence,response_json,elapsed_ms)
    VALUES (${PID},1,?,?,?,?,'{}',1000)`);
  attempts.forEach((a, i) =>
    ins.run(a.qid, a.at ?? (1000 + i), a.correct ? 1 : 0, a.confidence ?? 'sure'));
  return db;
}
const rep = (n, o) => Array.from({ length: n }, () => o);

test('tagAccuracy applies Laplace smoothing', () => {
  const s = tagAccuracy(seed([{ qid: 'q1', correct: true }]), PID, bank, 'algebra');
  assert.strictEqual(s.total, 1);
  assert.strictEqual(s.correct, 1);
  assert.strictEqual(s.accuracy, 2 / 3);
});

test('a single wrong answer cannot drive accuracy to zero', () => {
  const s = tagAccuracy(seed([{ qid: 'q1', correct: false }]), PID, bank, 'algebra');
  assert.strictEqual(s.accuracy, 1 / 3);
});

test('an unseen tag reports no evidence either way', () => {
  const s = tagAccuracy(seed([]), PID, bank, 'algebra');
  assert.deepStrictEqual(s, { correct: 0, total: 0, accuracy: 0.5, sufficient: false });
});

test('sufficient flips at five attempts', () => {
  assert.strictEqual(
    tagAccuracy(seed(rep(4, { qid: 'q1', correct: true })), PID, bank, 'algebra').sufficient,
    false);
  assert.strictEqual(
    tagAccuracy(seed(rep(5, { qid: 'q1', correct: true })), PID, bank, 'algebra').sufficient,
    true);
});

test('accuracy honours the rolling window, keeping the MOST RECENT attempts', () => {
  const db = seed([
    ...rep(10, { qid: 'q1', correct: false }),
    ...rep(5,  { qid: 'q1', correct: true }),
  ]);
  const s = tagAccuracy(db, PID, bank, 'algebra', { window: 5 });
  assert.strictEqual(s.total, 5);
  assert.strictEqual(s.correct, 5, 'window must take the newest attempts, not the oldest');
});

test('domain accuracy aggregates every question in that domain', () => {
  const s = tagAccuracy(seed([
    { qid: 'q1', correct: true }, { qid: 'q2', correct: false },
  ]), PID, bank, 'math');
  assert.strictEqual(s.total, 2);
  assert.strictEqual(s.correct, 1);
});

test('job_task accuracy works as a tag', () => {
  const s = tagAccuracy(seed([{ qid: 'q1', correct: true }]), PID, bank, JT);
  assert.strictEqual(s.total, 1);
});

test('quadrantCounts classifies all four outcomes and zero-fills', () => {
  assert.deepStrictEqual(quadrantCounts(seed([
    { qid: 'q1', correct: true,  confidence: 'sure' },
    { qid: 'q1', correct: true,  confidence: 'unsure' },
    { qid: 'q2', correct: false, confidence: 'unsure' },
    { qid: 'q2', correct: false, confidence: 'sure' },
    { qid: 'q3', correct: false, confidence: 'sure' },
  ]), PID), { mastered: 1, fragile: 1, 'known-gap': 1, misconception: 2 });

  assert.deepStrictEqual(quadrantCounts(seed([]), PID),
    { mastered: 0, fragile: 0, 'known-gap': 0, misconception: 0 });
});

test('coverage counts distinct questions seen', () => {
  assert.deepStrictEqual(
    coverage(seed([{ qid: 'q1', correct: true }, { qid: 'q1', correct: true }]), PID, bank),
    { seen: 1, total: 3, fraction: 1 / 3 });
});

test('coverage ignores attempts for questions no longer in the bank', () => {
  const c = coverage(seed([
    { qid: 'q1', correct: true }, { qid: 'deleted-question', correct: true },
  ]), PID, bank);
  assert.strictEqual(c.seen, 1, 'a removed question must not inflate coverage');
});

test('domainAccuracies reports one entry per catalog section, in catalog order', () => {
  const acc = domainAccuracies(seed([]), PID, bank, catalog);
  assert.deepStrictEqual([...acc.keys()], [...catalog.domains.keys()]);
});

test('domainAccuracies reports no evidence for a section nothing has touched', () => {
  const acc = domainAccuracies(seed([{ qid: 'q1', correct: true }]), PID, bank, catalog);
  const english = acc.get('english');
  assert.strictEqual(english.total, 0, 'no question in this fixture is in the English section');
  assert.strictEqual(english.sufficient, false);
});

test('domainAccuracies attributes an attempt to the answered question\'s own section', () => {
  const acc = domainAccuracies(seed([
    ...rep(5, { qid: 'q1', correct: true }),   // math
    ...rep(3, { qid: 'q3', correct: false }),  // reading
  ]), PID, bank, catalog);

  assert.strictEqual(acc.get('math').total, 5);
  assert.strictEqual(acc.get('math').correct, 5);
  assert.strictEqual(acc.get('math').sufficient, true);

  assert.strictEqual(acc.get('reading').total, 3);
  assert.strictEqual(acc.get('reading').correct, 0);
  assert.strictEqual(acc.get('reading').sufficient, false, 'three attempts is under the bar of five');
});

test('domainAccuracies honors the accuracy window', () => {
  // Ten attempts, the six OLDEST of which are wrong. A window of 4 must see
  // only the four newest (all correct).
  const db = seed([
    ...rep(6, { qid: 'q1', correct: false }),
    ...rep(4, { qid: 'q1', correct: true }),
  ]);
  const windowed = domainAccuracies(db, PID, bank, catalog, { window: 4 }).get('math');
  assert.strictEqual(windowed.total, 4);
  assert.strictEqual(windowed.correct, 4);
});

test('allTagAccuracies covers domains, job tasks, and knowledge areas', () => {
  const all = allTagAccuracies(seed([{ qid: 'q1', correct: true }]), PID, bank);
  for (const [axis, tag] of [
    ['exam', 'math'], ['exam', COLLIDING_TAG], ['exam', JT], ['exam', READING_JT],
    ['knowledge', 'algebra'], ['knowledge', 'geometry'],
  ])
    assert.ok(all.has(tagKey(axis, tag)), `missing tag ${tagKey(axis, tag)}`);
});

test('allTagAccuracies keeps the reading section and reading knowledge area separate', () => {
  // q3 is the only question in the COLLIDING_TAG domain AND the only question
  // tagged with the COLLIDING_TAG knowledge area in this fixture, so on their
  // own these two entries would look identical even without a bug. Extend
  // the bank with a second-domain question that ALSO carries the
  // COLLIDING_TAG knowledge tag, so the two axes back genuinely different
  // question sets.
  const collidingBank = [...bank, {
    id: 'q4', domain: 'math', job_task: JT,
    knowledge: [COLLIDING_TAG], difficulty: 2, type: 'multiple_choice',
  }];
  const db = seed([{ qid: 'q3', correct: true }]); // only the reading-section question answered
  const all = allTagAccuracies(db, PID, collidingBank);

  const examEntry = all.get(tagKey('exam', COLLIDING_TAG));
  const knowledgeEntry = all.get(tagKey('knowledge', COLLIDING_TAG));
  assert.ok(examEntry, 'exam:reading entry missing');
  assert.ok(knowledgeEntry, 'knowledge:reading entry missing');
  assert.strictEqual(examEntry.axis, 'exam');
  assert.strictEqual(knowledgeEntry.axis, 'knowledge');
  // Both q3 and q4 carry the knowledge tag COLLIDING_TAG, but only q3 is in
  // the COLLIDING_TAG domain — the attempt on q3 must count for both, while
  // q4 (unanswered) must not inflate either.
  assert.strictEqual(examEntry.total, 1);
  assert.strictEqual(knowledgeEntry.total, 1);

  // Answer q4 (knowledge-only COLLIDING_TAG) and confirm it moves the
  // knowledge entry's total but NOT the exam-axis COLLIDING_TAG domain entry.
  const db2 = seed([{ qid: 'q3', correct: true }, { qid: 'q4', correct: true }]);
  const all2 = allTagAccuracies(db2, PID, collidingBank);
  assert.strictEqual(all2.get(tagKey('exam', COLLIDING_TAG)).total, 1,
    'a knowledge-axis-only question must not count toward the reading section');
  assert.strictEqual(all2.get(tagKey('knowledge', COLLIDING_TAG)).total, 2);
});

test('weakestTags returns only tags with sufficient data, weakest first', () => {
  const db = seed([
    ...rep(6, { qid: 'q1', correct: false }),  // algebra: weak, sufficient
    ...rep(6, { qid: 'q3', correct: true }),   // the reading section: strong, sufficient
    ...rep(2, { qid: 'q2', correct: false }),  // geometry: weak but INSUFFICIENT
  ]);
  const weak = weakestTags(db, PID, bank, 5);
  const tags = weak.map(w => w.tag);
  assert.ok(tags.includes('algebra'));
  assert.ok(!tags.includes('geometry'),
    'two attempts is not enough evidence to recommend study');
  for (let i = 1; i < weak.length; i++)
    assert.ok(weak[i].accuracy >= weak[i - 1].accuracy, 'must be ascending');
  for (const w of weak)
    assert.ok(w.axis === 'exam' || w.axis === 'knowledge', `bad axis ${w.axis}`);
});

test('weakestTags labels the two axes correctly', () => {
  const db = seed([...rep(6, { qid: 'q1', correct: false })]);
  const byTag = new Map(weakestTags(db, PID, bank, 20).map(w => [w.tag, w.axis]));
  assert.strictEqual(byTag.get('algebra'), 'knowledge');
  assert.strictEqual(byTag.get('math'), 'exam');
  assert.strictEqual(byTag.get(JT), 'exam');
});

test('weakestTags lists the reading section and reading knowledge area as separate entries', () => {
  const collidingBank = [...bank, {
    id: 'q4', domain: 'math', job_task: JT,
    knowledge: [COLLIDING_TAG], difficulty: 2, type: 'multiple_choice',
  }];
  const db = seed([
    ...rep(5, { qid: 'q3', correct: false }),
    ...rep(5, { qid: 'q4', correct: false }),
  ]);
  const weak = weakestTags(db, PID, collidingBank, 20);
  const examSection = weak.find(w => w.tag === COLLIDING_TAG && w.axis === 'exam');
  const knowledgeArea = weak.find(w => w.tag === COLLIDING_TAG && w.axis === 'knowledge');
  assert.ok(examSection, 'exam:reading entry missing');
  assert.ok(knowledgeArea, 'knowledge:reading entry missing');
  assert.strictEqual(examSection.total, 5, 'exam domain entry must only count q3');
  assert.strictEqual(knowledgeArea.total, 10, 'knowledge entry must count both q3 and q4');
});

test('per-section accuracy treats the reading section as untouched when only a knowledge-tagged question in another domain was answered', () => {
  const collidingBank = [...bank, {
    id: 'q4', domain: 'math', job_task: JT,
    knowledge: [COLLIDING_TAG], difficulty: 2, type: 'multiple_choice',
  }];
  const db = seed(rep(5, { qid: 'q4', correct: true }));

  const sectionStats = tagAccuracy(db, PID, collidingBank, COLLIDING_TAG, { axis: 'exam' });
  assert.strictEqual(sectionStats.total, 0,
    'a knowledge-tagged question in a different section must not count toward the reading section');

  const acc = domainAccuracies(db, PID, collidingBank, catalog);
  assert.strictEqual(acc.get('reading').total, 0,
    'the same collision must not leak into the per-section summary either');
  assert.strictEqual(acc.get('math').total, 5, 'the attempts belong to the section q4 is actually in');
});

test('tagAccuracy throws on an ambiguous tag and resolves correctly when an axis is given', () => {
  const collidingBank = [...bank, {
    id: 'q4', domain: 'math', job_task: JT,
    knowledge: [COLLIDING_TAG], difficulty: 2, type: 'multiple_choice',
  }];
  const db = seed([
    ...rep(5, { qid: 'q3', correct: true }),
    ...rep(3, { qid: 'q4', correct: true }),
  ]);

  assert.throws(() => tagAccuracy(db, PID, collidingBank, COLLIDING_TAG),
    /Ambiguous tag "reading"/);

  const examStats = tagAccuracy(db, PID, collidingBank, COLLIDING_TAG, { axis: 'exam' });
  const knowledgeStats = tagAccuracy(db, PID, collidingBank, COLLIDING_TAG, { axis: 'knowledge' });
  assert.strictEqual(examStats.total, 5, 'exam axis must only see the reading-section question');
  assert.strictEqual(knowledgeStats.total, 8, 'knowledge axis must see both reading-tagged questions');
  assert.notStrictEqual(examStats.total, knowledgeStats.total);
});

test('stats functions tolerate an empty bank without throwing', () => {
  const db = seed([]);
  assert.deepStrictEqual(coverage(db, PID, []), { seen: 0, total: 0, fraction: 0 });
  assert.doesNotThrow(() => allTagAccuracies(db, PID, []));
  assert.doesNotThrow(() => domainAccuracies(db, PID, [], catalog));
  assert.doesNotThrow(() => weakestTags(db, PID, [], 5));
});

test('every stats function requires profileId and rejects a missing one', () => {
  const db = seed([{ qid: 'q1', correct: true }]);
  assert.throws(() => tagAccuracy(db, undefined, bank, 'algebra'), /profileId/);
  assert.throws(() => allTagAccuracies(db, undefined, bank), /profileId/);
  assert.throws(() => quadrantCounts(db, undefined), /profileId/);
  assert.throws(() => coverage(db, undefined, bank), /profileId/);
  assert.throws(() => domainAccuracies(db, undefined, bank, catalog), /profileId/);
  assert.throws(() => weakestTags(db, undefined, bank), /profileId/);
});
