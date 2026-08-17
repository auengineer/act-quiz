import { test } from 'node:test';
import assert from 'node:assert';
import { openDb } from '../src/db.js';
import { loadCatalog } from '../src/content/catalog.js';
import { loadBank } from '../src/content/loader.js';
import { makeRng } from '../src/scheduler.js';
import { correctResponse } from '../src/grading.js';
import { saveSettings } from '../src/settings.js';
import { createSession, nextQuestion, submitAnswer, finishSession,
         rebuildQuestionState, MODES, DEFAULT_LENGTHS } from '../src/sessions.js';

const catalog = loadCatalog();
const bank = loadBank('content/questions', catalog);
const NOW = 1_700_000_000_000;
const fresh = () => openDb(':memory:');
const qById = (id) => bank.find(q => q.id === id);

// Every session/stats/settings function now takes profileId as a REQUIRED
// parameter (see src/sessions.js). fresh() always returns a brand-new
// :memory: db, whose migration v2 auto-creates exactly one "Default"
// profile before anything else exists in it -- so that profile deterministically
// gets id 1 every time. PID captures that value instead of re-querying it
// (or threading it through every helper's return value) in every test below.
const PID = 1;

function answerAll(db, s, { wrongIds = [] } = {}) {
  s.questionIds.forEach((id, i) => {
    const q = qById(id);
    submitAnswer(db, PID, bank, s.id, {
      questionId: id,
      response: wrongIds.includes(id) ? { choice: -1 } : correctResponse(q),
      confidence: 'sure', elapsedMs: 1000, now: NOW + i,
    });
  });
}

test('MODES and DEFAULT_LENGTHS match the spec', () => {
  assert.deepStrictEqual(MODES, ['adaptive','blueprint','targeted','mistakes','mock']);
  assert.strictEqual(DEFAULT_LENGTHS.adaptive, 20);
  // 50 English + 45 Math + 36 Reading -- one full enhanced-ACT sitting.
  assert.strictEqual(DEFAULT_LENGTHS.mock, 131);
});

test('a full-length mock draws the exact ACT section counts, in order', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog,
    { mode: 'mock', now: NOW, rng: makeRng(7) });
  assert.strictEqual(s.questionIds.length, DEFAULT_LENGTHS.mock);

  const domains = s.questionIds.map((id) => qById(id).domain);
  const counts = {};
  for (const d of domains) counts[d] = (counts[d] ?? 0) + 1;
  assert.deepStrictEqual(counts, { english: 50, math: 45, reading: 36 });

  const blocks = [];
  for (const d of domains) if (blocks[blocks.length - 1] !== d) blocks.push(d);
  assert.deepStrictEqual(blocks, ['english', 'math', 'reading'],
    'the sections must arrive as contiguous blocks, in administration order');
});

// The ACT is entirely multiple choice; the other four item types in this app
// are drill formats. Serving one inside a "mock exam" would misrepresent the
// test being simulated, so exam-shaped modes filter the pool.
test('exam-shaped modes serve only multiple_choice items', () => {
  const db = fresh();
  for (const mode of ['mock', 'blueprint']) {
    const s = createSession(db, PID, bank, catalog,
      { mode, count: mode === 'mock' ? undefined : 40, now: NOW, rng: makeRng(11) });
    for (const id of s.questionIds) {
      assert.strictEqual(qById(id).type, 'multiple_choice',
        `${mode} mode served a ${qById(id).type} item (${id})`);
    }
  }
});

test('practice modes still draw the drill item types', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog,
    { mode: 'adaptive', count: 200, now: NOW, rng: makeRng(12) });
  const types = new Set(s.questionIds.map((id) => qById(id).type));
  assert.ok(types.size > 1,
    `adaptive mode drew only ${[...types]} -- drill formats must remain reachable`);
});

test('creating a session draws the full set upfront', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:5, now:NOW, rng:makeRng(1) });
  assert.strictEqual(s.questionIds.length, 5);
  assert.strictEqual(new Set(s.questionIds).size, 5);
  assert.strictEqual(s.total, 5);
  const row = db.prepare('SELECT config_json FROM sessions WHERE id = ?').get(s.id);
  assert.deepStrictEqual(JSON.parse(row.config_json).questionIds, s.questionIds);
});

test('RELEASE BLOCKER: served questions never leak the answer key', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog,
    { mode:'adaptive', count:bank.length, now:NOW, rng:makeRng(1) });
  // Walk the whole session so every item type is exercised.
  for (let i = 0; i < bank.length; i++) {
    const nq = nextQuestion(db, PID, bank, s.id);
    assert.ok(nq, `expected a question at index ${i}`);
    const json = JSON.stringify(nq.question);
    assert.ok(!json.includes('rationale'), `rationale leaked in ${nq.question.id}`);
    assert.ok(!/"correct"\s*:/.test(json), `correct flag leaked in ${nq.question.id}`);
    assert.ok(!/"answer"\s*:/.test(json), `options_table answer leaked in ${nq.question.id}`);
    assert.ok(!/"category"\s*:/.test(json), `drag_drop category leaked in ${nq.question.id}`);
    submitAnswer(db, PID, bank, s.id, { questionId: nq.question.id, response: { choice: 0 },
      confidence:'unsure', elapsedMs:1000, now: NOW + i });
  }
});

test('redaction preserves everything the UI legitimately needs', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:1, now:NOW, rng:makeRng(1) });
  const { question } = nextQuestion(db, PID, bank, s.id);
  for (const f of ['id','type','stem','domain','job_task','knowledge','difficulty'])
    assert.ok(question[f] !== undefined, `redaction stripped required field ${f}`);
});

test('nextQuestion reports index and total, and returns null when done', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:2, now:NOW, rng:makeRng(1) });
  const first = nextQuestion(db, PID, bank, s.id);
  assert.strictEqual(first.index, 0);
  assert.strictEqual(first.total, 2);
  answerAll(db, s);
  assert.strictEqual(nextQuestion(db, PID, bank, s.id), null);
});

test('a correct answer records an attempt and returns feedback', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:1, now:NOW, rng:makeRng(1) });
  const q = qById(s.questionIds[0]);
  const r = submitAnswer(db, PID, bank, s.id, { questionId:q.id, response:correctResponse(q),
    confidence:'sure', elapsedMs:5000, now:NOW });
  assert.strictEqual(r.correct, true);
  assert.ok(r.feedback, 'practice modes return feedback immediately');
  assert.strictEqual(typeof r.feedback.reference, 'string');
  assert.ok(r.feedback.reference.length > 0, 'feedback must carry a non-empty reference');
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM attempts').get().c, 1);
});

test('answering updates question_state via the Leitner rules', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:1, now:NOW, rng:makeRng(1) });
  const q = qById(s.questionIds[0]);
  submitAnswer(db, PID, bank, s.id, { questionId:q.id, response:correctResponse(q),
    confidence:'sure', elapsedMs:1000, now:NOW });
  const st = db.prepare('SELECT * FROM question_state WHERE question_id = ?').get(q.id);
  assert.strictEqual(st.box, 1);
  assert.strictEqual(st.times_seen, 1);
  assert.strictEqual(st.times_correct, 1);
  assert.strictEqual(st.last_was_misconception, 0);
});

test('a confidently wrong answer sets the misconception flag', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:1, now:NOW, rng:makeRng(1) });
  const id = s.questionIds[0];
  submitAnswer(db, PID, bank, s.id, { questionId:id, response:{ choice:-1 },
    confidence:'sure', elapsedMs:1000, now:NOW });
  const st = db.prepare('SELECT * FROM question_state WHERE question_id = ?').get(id);
  assert.strictEqual(st.last_was_misconception, 1);
  assert.strictEqual(st.box, 0);
  assert.strictEqual(st.times_correct, 0);
});

test('mock mode withholds feedback until the session is finished', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'mock', count:3, now:NOW, rng:makeRng(1) });
  const q = qById(s.questionIds[0]);
  const r = submitAnswer(db, PID, bank, s.id, { questionId:q.id, response:correctResponse(q),
    confidence:'sure', elapsedMs:1000, now:NOW });
  assert.strictEqual(r.feedback, null);
  assert.strictEqual(typeof r.correct, 'boolean');
});

test('rejects an answer for a question not in the session', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:1, now:NOW, rng:makeRng(1) });
  const other = bank.find(x => !s.questionIds.includes(x.id));
  assert.throws(() => submitAnswer(db, PID, bank, s.id, { questionId:other.id,
    response:{}, confidence:'sure', elapsedMs:1, now:NOW }), /not in this session/i);
});

test('rejects answering the same question twice', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:2, now:NOW, rng:makeRng(1) });
  const q = qById(s.questionIds[0]);
  const args = { questionId:q.id, response:correctResponse(q),
                 confidence:'sure', elapsedMs:1, now:NOW };
  submitAnswer(db, PID, bank, s.id, args);
  assert.throws(() => submitAnswer(db, PID, bank, s.id, args), /already answered/i);
});

test('rejects an invalid confidence value and records nothing', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:1, now:NOW, rng:makeRng(1) });
  assert.throws(() => submitAnswer(db, PID, bank, s.id, { questionId:s.questionIds[0],
    response:{}, confidence:'maybe', elapsedMs:1, now:NOW }), /confidence/i);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM attempts').get().c, 0,
    'a rejected answer must not leave a partial attempt row');
});

test('rejects unknown modes and out-of-range counts', () => {
  const db = fresh();
  const mk = (o) => () => createSession(db, PID, bank, catalog,
    { mode:'adaptive', count:5, now:NOW, rng:makeRng(1), ...o });
  assert.throws(mk({ mode:'telepathy' }));
  assert.throws(mk({ count:0 }));
  assert.throws(mk({ count:-1 }));
  assert.throws(mk({ count:501 }));
  assert.throws(mk({ count:2.5 }));
});

test('finishSession summarises score, domain breakdown, quadrants, and missed items', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:3, now:NOW, rng:makeRng(1) });
  answerAll(db, s, { wrongIds: [s.questionIds[0]] });
  const sum = finishSession(db, PID, bank, s.id, NOW + 999);
  assert.strictEqual(sum.total, 3);
  assert.strictEqual(sum.correct, 2);
  assert.ok(Math.abs(sum.accuracy - 2/3) < 1e-9);
  assert.strictEqual(sum.missed.length, 1);
  assert.strictEqual(sum.missed[0].question.id, s.questionIds[0]);
  assert.ok(sum.missed[0].rationales, 'missed items must carry rationales');
  assert.ok(sum.missed[0].correctResponse, 'missed items must carry the correct response');
  assert.strictEqual(typeof sum.missed[0].reference, 'string');
  assert.ok(sum.missed[0].reference.length > 0, 'missed items must carry a non-empty reference');
  assert.ok(sum.byDomain);
  assert.ok(sum.byQuadrant);
  assert.ok(db.prepare('SELECT ended_at FROM sessions WHERE id = ?').get(s.id).ended_at);
});

test('finishSession byQuadrant counts only this session', () => {
  const db = fresh();
  const s1 = createSession(db, PID, bank, catalog, { mode:'adaptive', count:2, now:NOW, rng:makeRng(1) });
  answerAll(db, s1);
  const s2 = createSession(db, PID, bank, catalog, { mode:'adaptive', count:2, now:NOW, rng:makeRng(2) });
  answerAll(db, s2);
  const sum = finishSession(db, PID, bank, s2.id, NOW + 999);
  const totalQuadrant = Object.values(sum.byQuadrant).reduce((a, b) => a + b, 0);
  assert.strictEqual(totalQuadrant, 2, 'must not include the first session\'s attempts');
});

test('mistakes mode selects only questions whose latest attempt was wrong', () => {
  const db = fresh();
  const s1 = createSession(db, PID, bank, catalog, { mode:'adaptive', count:3, now:NOW, rng:makeRng(1) });
  const missedId = s1.questionIds[0];
  answerAll(db, s1, { wrongIds: [missedId] });
  const s2 = createSession(db, PID, bank, catalog, { mode:'mistakes', count:10, now:NOW, rng:makeRng(2) });
  assert.deepStrictEqual(s2.questionIds, [missedId]);
});

test('mistakes mode drops a question once it is answered correctly again', () => {
  const db = fresh();
  const s1 = createSession(db, PID, bank, catalog, { mode:'adaptive', count:2, now:NOW, rng:makeRng(1) });
  const missedId = s1.questionIds[0];
  answerAll(db, s1, { wrongIds: [missedId] });
  const s2 = createSession(db, PID, bank, catalog, { mode:'mistakes', count:10, now:NOW, rng:makeRng(2) });
  answerAll(db, s2);   // now answered correctly
  const s3 = createSession(db, PID, bank, catalog, { mode:'mistakes', count:10, now:NOW+5000, rng:makeRng(3) });
  assert.ok(!s3.questionIds.includes(missedId), 'a corrected mistake must leave the mistakes pool');
});

test('targeted mode respects a domain filter', () => {
  const db = fresh();
  const domain = bank[0].domain;
  const s = createSession(db, PID, bank, catalog, {
    mode:'targeted', count:5, filters:{ domain }, now:NOW, rng:makeRng(1) });
  assert.ok(s.questionIds.length > 0);
  for (const id of s.questionIds) assert.strictEqual(qById(id).domain, domain);
});

test('targeted mode respects a knowledge filter', () => {
  const db = fresh();
  const area = bank[0].knowledge[0];
  const s = createSession(db, PID, bank, catalog, {
    mode:'targeted', count:10, filters:{ knowledge: area }, now:NOW, rng:makeRng(1) });
  assert.ok(s.questionIds.length > 0);
  for (const id of s.questionIds) assert.ok(qById(id).knowledge.includes(area));
});

test('rebuildQuestionState reproduces state exactly from attempts', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:4, now:NOW, rng:makeRng(1) });
  answerAll(db, s, { wrongIds: [s.questionIds[1]] });
  const before = db.prepare('SELECT * FROM question_state ORDER BY question_id').all();
  assert.ok(before.length > 0, 'precondition: state must exist to be rebuilt');
  db.prepare('DELETE FROM question_state WHERE profile_id = ?').run(PID);
  rebuildQuestionState(db, PID, bank);
  const after = db.prepare('SELECT * FROM question_state ORDER BY question_id').all();
  assert.deepStrictEqual(after, before);
});

test('createSession honours saved scheduler weights, not just the hardcoded defaults', () => {
  const db = fresh();

  // A tiny two-question bank so the two candidates are the ENTIRE pool --
  // no other bank noise to out-score them. Shape matches what
  // buildContext/selectSet/scoreQuestion actually read (domain, job_task,
  // knowledge, difficulty, id); nothing else about these questions matters
  // for this test.
  const tinyBank = [
    { id: 'misconception-q', type: 'multiple_choice', domain: 'math',
      job_task: 'jt1', knowledge: ['algebra'] },
    { id: 'unseen-q', type: 'multiple_choice', domain: 'math',
      job_task: 'jt1', knowledge: ['algebra'] },
  ];

  // misconception-q has been seen and was last answered confidently wrong;
  // it is NOT due (dueAt in the future), so overdueness = 0. It was last
  // seen 3 days ago (past the 2-day recency window), so recency = 0 too --
  // otherwise the recency penalty from just having answered it would itself
  // suppress it, confounding this test's sanity check below. unseen-q has
  // no question_state row at all, so it is genuinely unseen. Neither has
  // any attempts, so weakness = 0 for both -- the only two terms that can
  // possibly differ between them are misconception and unseen.
  db.prepare(`INSERT INTO question_state
      (profile_id, question_id, box, due_at, last_seen_at, times_seen, times_correct, last_was_misconception)
    VALUES (${PID}, 'misconception-q', 1, ${NOW + 30 * 86_400_000}, ${NOW - 3 * 86_400_000}, 3, 0, 1)`).run();

  // Default weights: misconception (1.5) beats unseen (0.8) even at max
  // jitter (0.3), so the default ordering puts misconception-q first.
  const defaultOrder = createSession(db, PID, tinyBank, catalog,
    { mode: 'adaptive', count: 2, now: NOW, rng: makeRng(1) });
  assert.strictEqual(defaultOrder.questionIds[0], 'misconception-q',
    'sanity check: default weights must favor the misconception question');

  // Now flip it: zero out misconception entirely and make unseen dominate
  // everything else. This is the opposite of the default ordering above --
  // if createSession still ignored saved settings, misconception-q would
  // still come first.
  saveSettings(db, PID, { misconception: 0, unseen: 100 });

  const tunedOrder = createSession(db, PID, tinyBank, catalog,
    { mode: 'adaptive', count: 2, now: NOW, rng: makeRng(1) });
  assert.strictEqual(tunedOrder.questionIds[0], 'unseen-q',
    'saved weights must actually drive selection: unseen-q must now be picked first');
});

test('createSession honours the saved accuracy window for weakness scoring', () => {
  const db = fresh();

  // Two questions on entirely separate tags (own domain/job_task/knowledge)
  // so each one's computed weakness is driven purely by its own attempt
  // history, never blended with the other's.
  const tinyBank = [
    { id: 'q-a', type: 'multiple_choice', domain: 'domain-a', job_task: 'jt-a',
      knowledge: ['topic-a'] },
    { id: 'q-b', type: 'multiple_choice', domain: 'domain-b', job_task: 'jt-b',
      knowledge: ['topic-b'] },
  ];

  db.prepare(`INSERT INTO sessions (id, profile_id, mode, config_json, started_at) VALUES (1,${PID},'adaptive','{}',1)`).run();
  const ins = db.prepare(`INSERT INTO attempts
    (profile_id, session_id, question_id, answered_at, correct, confidence, response_json, elapsed_ms)
    VALUES (${PID}, 1, ?, ?, ?, 'unsure', '{}', 100)`);

  // q-a: struggled long ago (15 wrong), recently mastered (last 5 correct).
  // q-b: the mirror image -- used to be solid (15 correct), now recently
  // struggling (last 5 wrong). Timestamps increase with i, so higher i is
  // more recent.
  for (let i = 0; i < 15; i++) ins.run('q-a', NOW + i, 0);  // old, wrong
  for (let i = 15; i < 20; i++) ins.run('q-a', NOW + i, 1); // recent, correct
  for (let i = 0; i < 15; i++) ins.run('q-b', NOW + i, 1);  // old, correct
  for (let i = 15; i < 20; i++) ins.run('q-b', NOW + i, 0); // recent, wrong

  // Both already seen (unseen = 0), not due (overdueness = 0), never
  // flagged a misconception -- weakness is the only term that can differ.
  for (const id of ['q-a', 'q-b']) {
    db.prepare(`INSERT INTO question_state
        (profile_id, question_id, box, due_at, last_seen_at, times_seen, times_correct, last_was_misconception)
      VALUES (${PID}, ?, 2, ?, ?, 20, 10, 0)`).run(id, NOW + 30 * 86_400_000, NOW);
  }

  // Default window (20, unset): considers the full 20-attempt history.
  // q-a's wrong-heavy history reads weak; q-b's correct-heavy history
  // reads fine.
  const wide = createSession(db, PID, tinyBank, catalog, { mode: 'adaptive', count: 2, now: NOW, rng: makeRng(1) });
  assert.strictEqual(wide.questionIds[0], 'q-a',
    'sanity check: the default (wide) window must call q-a the weak one');

  // A saved window of 5 sees only the most recent 5 attempts on each --
  // q-a's now-correct recent run, and q-b's now-wrong recent run -- which
  // flips which question reads as weak. This only happens if createSession
  // actually threads the saved window into buildContext.
  saveSettings(db, PID, { window: 5 });
  const narrow = createSession(db, PID, tinyBank, catalog, { mode: 'adaptive', count: 2, now: NOW, rng: makeRng(1) });
  assert.strictEqual(narrow.questionIds[0], 'q-b',
    'a saved window of 5 must flip the ranking: q-b is the weak one in its RECENT attempts');
});

test('nextQuestion skips a question that has been removed from the bank since the session was created', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:2, now:NOW, rng:makeRng(1) });
  const missingId = s.questionIds[0];
  const trimmedBank = bank.filter((q) => q.id !== missingId);

  // Simulate a server restart after the bank changed (flag -> edit YAML ->
  // restart) while a browser tab still holds this session id: the first
  // question in the session's frozen list is no longer in the reloaded
  // bank. This must not throw a TypeError out of redactQuestion(undefined).
  const result = nextQuestion(db, PID, trimmedBank, s.id);
  assert.ok(result, 'must skip the missing question and still return the next real one');
  assert.strictEqual(result.question.id, s.questionIds[1],
    'the missing question must be skipped, not served');
});

test('nextQuestion returns null (not a crash) when every remaining question was removed from the bank', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:1, now:NOW, rng:makeRng(1) });
  const trimmedBank = bank.filter((q) => q.id !== s.questionIds[0]);
  assert.strictEqual(nextQuestion(db, PID, trimmedBank, s.id), null);
});

test('finishSession handles an attempt on a question later removed from the bank', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:2, now:NOW, rng:makeRng(1) });
  // Answer both questions (one wrong) while the bank still has them...
  answerAll(db, s, { wrongIds: [s.questionIds[0]] });
  // ...then simulate the missed question having since been removed from
  // the bank (flag -> edit YAML -> restart) before finishSession runs.
  const trimmedBank = bank.filter((q) => q.id !== s.questionIds[0]);

  const sum = finishSession(db, PID, trimmedBank, s.id, NOW + 999);
  assert.strictEqual(sum.total, 2, 'attempts are historical facts and must still be counted');
  assert.strictEqual(sum.correct, 1);
  assert.strictEqual(sum.missed.length, 1);
  assert.strictEqual(sum.missed[0].question.id, s.questionIds[0],
    'the missed entry must still name the missing question id');
  assert.strictEqual(sum.missed[0].correctResponse, null,
    'no answer key is available for a question no longer in the bank');
});

test('saveSettings rejects a window below 5, matching the UI\'s enforced floor', () => {
  const db = fresh();
  for (const window of [1, 2, 3, 4]) {
    assert.throws(() => saveSettings(db, PID, { window }), /window/i,
      `window=${window} must be rejected`);
  }
  assert.doesNotThrow(() => saveSettings(db, PID, { window: 5 }));
});

test('rebuildQuestionState is idempotent', () => {
  const db = fresh();
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:3, now:NOW, rng:makeRng(1) });
  answerAll(db, s);
  rebuildQuestionState(db, PID, bank);
  const once = db.prepare('SELECT * FROM question_state ORDER BY question_id').all();
  rebuildQuestionState(db, PID, bank);
  assert.deepStrictEqual(
    db.prepare('SELECT * FROM question_state ORDER BY question_id').all(), once);
});

test('createSession, nextQuestion, submitAnswer, finishSession, and rebuildQuestionState all require profileId', () => {
  const db = fresh();
  assert.throws(() => createSession(db, undefined, bank, catalog, { mode:'adaptive', count:1, now:NOW, rng:makeRng(1) }), /profileId/);
  const s = createSession(db, PID, bank, catalog, { mode:'adaptive', count:1, now:NOW, rng:makeRng(1) });
  assert.throws(() => nextQuestion(db, undefined, bank, s.id), /profileId/);
  assert.throws(() => submitAnswer(db, undefined, bank, s.id, {
    questionId: s.questionIds[0], response:{}, confidence:'sure', elapsedMs:1, now:NOW }), /profileId/);
  assert.throws(() => finishSession(db, undefined, bank, s.id, NOW), /profileId/);
  assert.throws(() => rebuildQuestionState(db, undefined, bank), /profileId/);
});
