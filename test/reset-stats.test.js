// HTTP-layer coverage for POST /api/profiles/:id/reset-stats. Mirrors the
// conventions in test/profiles-api.test.js (freshServer per test, cookieFor,
// createProfileHttp, answerBatch) since this route lives right alongside
// the profile endpoints tested there.
//
// The test that matters most is 'reset leaves a second profile's data
// completely untouched': every other assertion here could pass while a
// resolveProfileId-shaped bug (or a missing profile_id filter on the DELETE
// statements) silently wipes someone else's progress too.

import { test } from 'node:test';
import assert from 'node:assert';
import { createServer } from '../src/routes/api.js';
import { openDb } from '../src/db.js';
import { loadCatalog } from '../src/content/catalog.js';
import { loadBank } from '../src/content/loader.js';

const catalog = loadCatalog();
const bank = loadBank('content/questions', catalog);
const bankById = new Map(bank.map((q) => [q.id, q]));
const MC_QUESTIONS = bank.filter((q) => q.type === 'multiple_choice');

async function freshServer(t) {
  const db = openDb(':memory:');
  const server = createServer({ db, bank, catalog });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  return { db, base };
}

const cookieFor = (id) => `actq_profile=${id}`;

async function createProfileHttp(base, name) {
  const res = await fetch(base + '/api/profiles', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  assert.strictEqual(res.status, 201, `expected 201 creating profile "${name}", got ${res.status}`);
  return res.json();
}

// Same drill-session trick used throughout the profile/isolation tests: an
// explicit question-id set, bypassing the adaptive scheduler, answered
// all-correct-confident so attempts/question_state both get populated
// unambiguously.
async function answerBatch(base, cookie, ids) {
  const headers = { 'content-type': 'application/json', cookie };
  const created = await (await fetch(base + '/api/sessions/drill', {
    method: 'POST', headers, body: JSON.stringify({ questionIds: ids }),
  })).json();
  for (let i = 0; i < ids.length; i++) {
    const next = await (await fetch(`${base}/api/sessions/${created.id}/next`, { headers })).json();
    const q = bankById.get(next.question.id);
    const choice = q.options.findIndex((o) => o.correct === true);
    await fetch(`${base}/api/sessions/${created.id}/answer`, {
      method: 'POST', headers,
      body: JSON.stringify({
        questionId: next.question.id, response: { choice }, confidence: 'sure', elapsedMs: 500,
      }),
    });
  }
  await fetch(`${base}/api/sessions/${created.id}/finish`, { method: 'POST', headers, body: '{}' });
}

async function flagOne(base, cookie, questionId) {
  const res = await fetch(base + '/api/flags', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ questionId, reason: 'test flag' }),
  });
  assert.strictEqual(res.status, 201);
}

async function saveWindowSetting(base, cookie, window) {
  const res = await fetch(base + '/api/settings', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ window }),
  });
  assert.strictEqual(res.status, 200);
}

function counts(db, profileId) {
  const c = (table) =>
    db.prepare(`SELECT COUNT(*) c FROM ${table} WHERE profile_id = ?`).get(profileId).c;
  return {
    attempts: c('attempts'),
    sessions: c('sessions'),
    question_state: c('question_state'),
    flags: c('flags'),
    settings: c('settings'),
  };
}

test('reset clears attempts, sessions, and question_state for the calling profile', async (t) => {
  const { db, base } = await freshServer(t);
  const p = await createProfileHttp(base, 'Reset Me');
  const cookie = cookieFor(p.id);
  await answerBatch(base, cookie, MC_QUESTIONS.slice(0, 5).map((q) => q.id));

  const before = counts(db, p.id);
  assert.ok(before.attempts >= 5, `expected attempts before reset, got ${before.attempts}`);
  assert.ok(before.sessions >= 1, `expected sessions before reset, got ${before.sessions}`);
  assert.ok(before.question_state >= 5, `expected question_state rows before reset, got ${before.question_state}`);

  const res = await fetch(`${base}/api/profiles/${p.id}/reset-stats`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}',
  });
  assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${await res.text()}`);

  const after = counts(db, p.id);
  assert.strictEqual(after.attempts, 0, 'attempts should be empty after reset');
  assert.strictEqual(after.sessions, 0, 'sessions should be empty after reset');
  assert.strictEqual(after.question_state, 0, 'question_state should be empty after reset');
});

test('reset leaves that profile\'s flags and settings rows intact', async (t) => {
  const { db, base } = await freshServer(t);
  const p = await createProfileHttp(base, 'Keeps Flags');
  const cookie = cookieFor(p.id);
  const ids = MC_QUESTIONS.slice(0, 3).map((q) => q.id);
  await answerBatch(base, cookie, ids);
  await flagOne(base, cookie, ids[0]);
  await saveWindowSetting(base, cookie, 30);

  const before = counts(db, p.id);
  assert.strictEqual(before.flags, 1);
  assert.ok(before.settings >= 1);

  const res = await fetch(`${base}/api/profiles/${p.id}/reset-stats`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}',
  });
  assert.strictEqual(res.status, 200);

  const after = counts(db, p.id);
  assert.strictEqual(after.attempts, 0);
  assert.strictEqual(after.flags, before.flags, 'flags must survive a reset');
  assert.strictEqual(after.settings, before.settings, 'settings must survive a reset');

  const settingsRes = await fetch(base + '/api/settings', { headers: { cookie } });
  const settingsBody = await settingsRes.json();
  assert.strictEqual(settingsBody.window, 30, 'the saved accuracy window must still read back after reset');
});

// THE test that matters most.
test('reset leaves a second profile\'s data completely untouched', async (t) => {
  const { db, base } = await freshServer(t);
  const alice = await createProfileHttp(base, 'Alice');
  const bob = await createProfileHttp(base, 'Bob');
  const aliceCookie = cookieFor(alice.id);
  const bobCookie = cookieFor(bob.id);

  const aliceIds = MC_QUESTIONS.slice(0, 5).map((q) => q.id);
  const bobIds = MC_QUESTIONS.slice(5, 9).map((q) => q.id);
  assert.strictEqual(new Set([...aliceIds, ...bobIds]).size, 9, 'precondition: distinct question ids');

  await answerBatch(base, aliceCookie, aliceIds);
  await answerBatch(base, bobCookie, bobIds);
  await flagOne(base, bobCookie, bobIds[0]);
  await saveWindowSetting(base, bobCookie, 45);

  const bobBefore = counts(db, bob.id);
  assert.ok(bobBefore.attempts >= 4, 'precondition: Bob has attempts before Alice resets');
  assert.ok(bobBefore.question_state >= 4, 'precondition: Bob has question_state before Alice resets');
  assert.strictEqual(bobBefore.flags, 1, 'precondition: Bob has a flag before Alice resets');
  assert.ok(bobBefore.settings >= 1, 'precondition: Bob has settings before Alice resets');

  const resetRes = await fetch(`${base}/api/profiles/${alice.id}/reset-stats`, {
    method: 'POST', headers: { cookie: aliceCookie, 'content-type': 'application/json' }, body: '{}',
  });
  assert.strictEqual(resetRes.status, 200);

  const aliceAfter = counts(db, alice.id);
  assert.strictEqual(aliceAfter.attempts, 0, 'Alice\'s attempts should be gone');
  assert.strictEqual(aliceAfter.sessions, 0, 'Alice\'s sessions should be gone');
  assert.strictEqual(aliceAfter.question_state, 0, 'Alice\'s question_state should be gone');

  const bobAfter = counts(db, bob.id);
  assert.deepStrictEqual(bobAfter, bobBefore,
    `Bob's rows must be completely unchanged by Alice's reset, before=${JSON.stringify(bobBefore)} ` +
    `after=${JSON.stringify(bobAfter)}`);

  // Confirm over the HTTP surface too, not just raw row counts: Bob's own
  // attempt-history view of one of his questions must still show his attempt.
  const bobQuestions = await (await fetch(`${base}/api/questions`, { headers: { cookie: bobCookie } })).json();
  const bobFirstQ = bobQuestions.questions.find((q) => q.id === bobIds[0]);
  assert.strictEqual(bobFirstQ.history.length, 1, 'Bob must still see his own attempt history after Alice\'s reset');
});

test('resetting with an :id that does not match the cookie\'s profile is rejected with 403', async (t) => {
  const { base } = await freshServer(t);
  const alice = await createProfileHttp(base, 'Alice2');
  const bob = await createProfileHttp(base, 'Bob2');

  const res = await fetch(`${base}/api/profiles/${bob.id}/reset-stats`, {
    method: 'POST', headers: { cookie: cookieFor(alice.id), 'content-type': 'application/json' }, body: '{}',
  });
  assert.strictEqual(res.status, 403, `expected 403 resetting another profile's stats, got ${res.status}`);
  assert.ok((await res.json()).error);
});

test('reset without a profile cookie is rejected with 400', async (t) => {
  const { base } = await freshServer(t);
  const p = await createProfileHttp(base, 'NoCookie');

  const res = await fetch(`${base}/api/profiles/${p.id}/reset-stats`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.strictEqual(res.status, 400, `expected 400 with no cookie, got ${res.status}`);
  assert.ok((await res.json()).error);
});

test('stats read back as empty after a reset: coverage.seen is 0 and no score survives', async (t) => {
  const { base } = await freshServer(t);
  const p = await createProfileHttp(base, 'StatsCheck');
  const cookie = cookieFor(p.id);
  await answerBatch(base, cookie, MC_QUESTIONS.slice(0, 6).map((q) => q.id));

  const before = await (await fetch(base + '/api/stats/overview', { headers: { cookie } })).json();
  assert.ok(before.coverage.seen > 0, 'precondition: coverage.seen should be nonzero before reset');

  const resetRes = await fetch(`${base}/api/profiles/${p.id}/reset-stats`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}',
  });
  assert.strictEqual(resetRes.status, 200);

  const after = await (await fetch(base + '/api/stats/overview', { headers: { cookie } })).json();
  assert.strictEqual(after.coverage.seen, 0, `expected coverage.seen 0 after reset, got ${after.coverage.seen}`);
  assert.strictEqual(after.scores.composite, null,
    `expected no composite after reset, got ${after.scores.composite}`);
  for (const section of after.scores.sections)
    assert.strictEqual(section.scale, null,
      `expected ${section.id} to have no score after reset, got ${section.scale}`);
});
