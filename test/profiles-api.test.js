// HTTP-layer coverage for the profile endpoints and, most importantly, for
// profile RESOLUTION -- the cookie -> profileId translation that every
// other route depends on. test/profiles.test.js already covers profiles.js
// itself (the data layer) and test/isolation.test.js already proves stats
// and sessions functions never blend two profiles' data together when
// called directly. Neither of those exercises the HTTP layer in front of
// them, so neither would catch resolveProfileId (src/routes/api.js)
// resolving the WRONG profile id from a cookie -- a completely separate
// failure mode, invisible from below, that would still let one person's
// answers land in another person's history.
//
// Every test here opens its own fresh in-memory database (via freshServer),
// rather than sharing one across the whole file, so tests that care about
// exact profile counts (the "last remaining profile" 409, the duplicate-name
// 409) never have to account for profiles created by earlier tests.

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

// Opens a fresh :memory: db + server for one test, and registers its
// teardown with node:test's per-test `t.after` so nothing needs a manual
// try/finally at every call site.
async function freshServer(t) {
  const db = openDb(':memory:');
  const server = createServer({ db, bank, catalog });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  return { db, base };
}

const cookieFor = (id) => `actq_profile=${id}`;

async function createProfileHttp(base, name, color) {
  const res = await fetch(base + '/api/profiles', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(color ? { name, color } : { name }),
  });
  assert.strictEqual(res.status, 201, `expected 201 creating profile "${name}", got ${res.status}`);
  return res.json();
}

// Runs a drill session (an explicit question-id set, bypassing the adaptive
// scheduler entirely -- same trick test/isolation.test.js and
// handleDrillSession use) as the given profile, answering every question
// either all-correct-confident ("mastered") or all-wrong-confident
// ("misconception") so the resulting quadrant counts are unambiguous.
async function answerBatch(base, cookie, ids, { correct }) {
  const headers = { 'content-type': 'application/json', cookie };
  const created = await (await fetch(base + '/api/sessions/drill', {
    method: 'POST', headers, body: JSON.stringify({ questionIds: ids }),
  })).json();
  for (let i = 0; i < ids.length; i++) {
    const next = await (await fetch(`${base}/api/sessions/${created.id}/next`, { headers })).json();
    const q = bankById.get(next.question.id);
    const choice = q.options.findIndex((o) => o.correct === correct);
    await fetch(`${base}/api/sessions/${created.id}/answer`, {
      method: 'POST', headers,
      body: JSON.stringify({
        questionId: next.question.id, response: { choice }, confidence: 'sure', elapsedMs: 500,
      }),
    });
  }
}

// ---------------------------------------------------------------------------
// Full CRUD
// ---------------------------------------------------------------------------

test('profile CRUD: create, list, select, rename, delete', async (t) => {
  const { base } = await freshServer(t);

  const created = await createProfileHttp(base, 'Casey');
  assert.ok(Number.isInteger(created.id));
  assert.strictEqual(created.name, 'Casey');
  assert.ok(typeof created.color === 'string' && created.color.length > 0,
    'a colour should be picked from the palette when none is given');
  assert.strictEqual(created.lastUsedAt, null);

  const listed = await (await fetch(base + '/api/profiles')).json();
  assert.ok(listed.profiles.some((p) => p.id === created.id), 'created profile should be listed');
  assert.strictEqual(listed.activeId, null, 'no cookie sent -- activeId should be null');

  const selectRes = await fetch(`${base}/api/profiles/${created.id}/select`, { method: 'POST' });
  assert.strictEqual(selectRes.status, 200);
  const setCookie = selectRes.headers.get('set-cookie');
  assert.ok(setCookie && setCookie.includes(`actq_profile=${created.id}`),
    `expected a Set-Cookie naming profile ${created.id}, got "${setCookie}"`);
  const selected = await selectRes.json();
  assert.strictEqual(selected.id, created.id);
  assert.ok(Number.isInteger(selected.lastUsedAt), 'select must touch lastUsedAt');

  const listedAfterSelect = await (await fetch(base + '/api/profiles', {
    headers: { cookie: cookieFor(created.id) },
  })).json();
  assert.strictEqual(listedAfterSelect.activeId, created.id);

  const renameRes = await fetch(`${base}/api/profiles/${created.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Casey Renamed' }),
  });
  assert.strictEqual(renameRes.status, 200);
  const renamed = await renameRes.json();
  assert.strictEqual(renamed.name, 'Casey Renamed');
  assert.strictEqual(renamed.id, created.id);

  const deleteRes = await fetch(`${base}/api/profiles/${created.id}`, {
    method: 'DELETE', headers: { cookie: cookieFor(created.id) },
  });
  assert.strictEqual(deleteRes.status, 200);

  const listedAfterDelete = await (await fetch(base + '/api/profiles')).json();
  assert.ok(!listedAfterDelete.profiles.some((p) => p.id === created.id),
    'deleted profile should no longer be listed');
});

test('PATCH /api/profiles/:id and DELETE /api/profiles/:id 404 for an unknown or malformed id', async (t) => {
  const { base } = await freshServer(t);
  for (const id of ['999999', 'not-a-number']) {
    const renameRes = await fetch(`${base}/api/profiles/${id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Ghost' }),
    });
    assert.strictEqual(renameRes.status, 404, `PATCH /api/profiles/${id} should 404`);

    const deleteRes = await fetch(`${base}/api/profiles/${id}`, { method: 'DELETE' });
    assert.strictEqual(deleteRes.status, 404, `DELETE /api/profiles/${id} should 404`);
  }
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

test('POST /api/profiles rejects a duplicate name (case-insensitively) with 409', async (t) => {
  const { base } = await freshServer(t);
  await createProfileHttp(base, 'Taken');
  const dup = await fetch(base + '/api/profiles', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'TAKEN' }),
  });
  assert.strictEqual(dup.status, 409);
  assert.ok((await dup.json()).error);
});

test('POST /api/profiles rejects an empty or 31-character name with 400', async (t) => {
  const { base } = await freshServer(t);
  const empty = await fetch(base + '/api/profiles', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '' }),
  });
  assert.strictEqual(empty.status, 400);

  const tooLong = await fetch(base + '/api/profiles', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'x'.repeat(31) }),
  });
  assert.strictEqual(tooLong.status, 400);

  const exactlyThirty = await fetch(base + '/api/profiles', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'x'.repeat(30) }),
  });
  assert.strictEqual(exactlyThirty.status, 201, '30 characters is the ceiling and must still be accepted');
});

test('DELETE the last remaining profile is rejected with 409', async (t) => {
  const { base } = await freshServer(t);
  const listed = await (await fetch(base + '/api/profiles')).json();
  assert.strictEqual(listed.profiles.length, 1, 'a fresh db should start with exactly the Default profile');
  const only = listed.profiles[0];

  const res = await fetch(`${base}/api/profiles/${only.id}`, { method: 'DELETE' });
  assert.strictEqual(res.status, 409);
  assert.ok((await res.json()).error);

  const stillThere = await (await fetch(base + '/api/profiles')).json();
  assert.strictEqual(stillThere.profiles.length, 1, 'the last profile must survive the rejected delete');
});

test('deleting the currently-active profile clears the cookie', async (t) => {
  const { base } = await freshServer(t);
  const extra = await createProfileHttp(base, 'Temp');

  const deleteRes = await fetch(`${base}/api/profiles/${extra.id}`, {
    method: 'DELETE', headers: { cookie: cookieFor(extra.id) },
  });
  assert.strictEqual(deleteRes.status, 200);
  const setCookie = deleteRes.headers.get('set-cookie');
  assert.ok(setCookie, 'expected a Set-Cookie header clearing the profile cookie');
  assert.ok(/actq_profile=;/.test(setCookie) && /Max-Age=0/.test(setCookie),
    `expected the cookie to be cleared (empty value, Max-Age=0), got "${setCookie}"`);
});

test('deleting a profile that is NOT the active one leaves the cookie alone', async (t) => {
  const { base } = await freshServer(t);
  const active = await createProfileHttp(base, 'Active');
  const other = await createProfileHttp(base, 'Other');

  const deleteRes = await fetch(`${base}/api/profiles/${other.id}`, {
    method: 'DELETE', headers: { cookie: cookieFor(active.id) },
  });
  assert.strictEqual(deleteRes.status, 200);
  assert.strictEqual(deleteRes.headers.get('set-cookie'), null,
    'deleting a profile other than the active one must not touch the cookie');
});

// ---------------------------------------------------------------------------
// Resolution: the rules that keep one profile's data from leaking into
// another's over HTTP.
// ---------------------------------------------------------------------------

test('a request with no profile cookie is rejected with 400 (a session and a stats endpoint)', async (t) => {
  const { base } = await freshServer(t);

  const sessionRes = await fetch(base + '/api/sessions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'adaptive', count: 1 }),
  });
  assert.strictEqual(sessionRes.status, 400, 'POST /api/sessions with no cookie must 400, not default to a profile');
  assert.ok((await sessionRes.json()).error);

  const statsRes = await fetch(base + '/api/stats/overview');
  assert.strictEqual(statsRes.status, 400, 'GET /api/stats/overview with no cookie must 400, not default to a profile');
  assert.ok((await statsRes.json()).error);
});

test('a cookie naming a deleted profile is rejected with 400, never silently falls back to another profile', async (t) => {
  const { base } = await freshServer(t);

  // The Default profile (created by the v2 migration) is the "first"
  // profile in this database -- exactly what a buggy silent fallback would
  // reach for. Give it distinctive, unambiguous stats data so a fallback
  // would be caught by inspecting the response body, then prove the
  // deleted-profile cookie gets a flat 400 instead.
  const listed = await (await fetch(base + '/api/profiles')).json();
  const defaultProfile = listed.profiles[0];
  await answerBatch(
    base, cookieFor(defaultProfile.id),
    MC_QUESTIONS.slice(0, 5).map((q) => q.id),
    { correct: true },
  );

  const doomed = await createProfileHttp(base, 'Doomed');
  const deleteRes = await fetch(`${base}/api/profiles/${doomed.id}`, { method: 'DELETE' });
  assert.strictEqual(deleteRes.status, 200);

  const staleRes = await fetch(base + '/api/stats/overview', { headers: { cookie: cookieFor(doomed.id) } });
  assert.strictEqual(staleRes.status, 400,
    'a cookie naming a deleted profile must 400, never silently fall back to the Default profile');
  const body = await staleRes.json();
  assert.ok(body.error, 'expected an error body, not a stats payload');
  assert.ok(!('quadrants' in body) && !('coverage' in body),
    `response must not carry ANY stats data (e.g. leaked from the Default profile), got ${JSON.stringify(body)}`);
});

// ---------------------------------------------------------------------------
// THE test that matters most: two profiles, deliberately different
// accuracy, isolation proven over the HTTP layer itself -- not just the data
// layer underneath it (test/isolation.test.js already covers that). A
// resolveProfileId that picked the wrong id (e.g. always the first profile,
// or the two swapped) would pass every data-layer isolation test and still
// fail this one.
// ---------------------------------------------------------------------------

test('isolation over HTTP: two profiles answering with different accuracy get their own, differing stats', async (t) => {
  const { base } = await freshServer(t);
  const alice = await createProfileHttp(base, 'Alice');
  const bob = await createProfileHttp(base, 'Bob');

  const aliceIds = MC_QUESTIONS.slice(0, 5).map((q) => q.id);
  const bobIds = MC_QUESTIONS.slice(5, 10).map((q) => q.id);
  assert.strictEqual(new Set([...aliceIds, ...bobIds]).size, 10, 'precondition: 10 distinct question ids');

  // Alice: 5/5 correct and confident -- every attempt lands in "mastered".
  await answerBatch(base, cookieFor(alice.id), aliceIds, { correct: true });
  // Bob: 5/5 wrong and confident -- every attempt lands in "misconception".
  await answerBatch(base, cookieFor(bob.id), bobIds, { correct: false });

  const aliceOverview = await (await fetch(base + '/api/stats/overview', {
    headers: { cookie: cookieFor(alice.id) },
  })).json();
  const bobOverview = await (await fetch(base + '/api/stats/overview', {
    headers: { cookie: cookieFor(bob.id) },
  })).json();

  assert.deepStrictEqual(aliceOverview.quadrants, { mastered: 5, fragile: 0, 'known-gap': 0, misconception: 0 },
    `Alice's quadrants must reflect only her 5 correct answers, got ${JSON.stringify(aliceOverview.quadrants)}`);
  assert.deepStrictEqual(bobOverview.quadrants, { mastered: 0, fragile: 0, 'known-gap': 0, misconception: 5 },
    `Bob's quadrants must reflect only his 5 wrong answers, got ${JSON.stringify(bobOverview.quadrants)}`);
  assert.notDeepStrictEqual(aliceOverview.quadrants, bobOverview.quadrants,
    'the two profiles must NOT see the same numbers -- that would mean the HTTP layer blended them');

  assert.strictEqual(aliceOverview.coverage.seen, 5, `expected Alice to have seen exactly her 5 questions`);
  assert.strictEqual(bobOverview.coverage.seen, 5, `expected Bob to have seen exactly his 5 questions`);

  // Same check from GET /api/questions' per-question history, which is a
  // separate query path (questionHistory in src/routes/api.js) from
  // /api/stats/overview -- both must resolve the same profile correctly.
  const aliceQuestions = await (await fetch(`${base}/api/questions`, {
    headers: { cookie: cookieFor(alice.id) },
  })).json();
  const aliceFirstQ = aliceQuestions.questions.find((q) => q.id === aliceIds[0]);
  assert.strictEqual(aliceFirstQ.history.length, 1, `Alice should see exactly 1 attempt on ${aliceIds[0]}`);
  assert.strictEqual(aliceFirstQ.history[0].correct, true, `Alice's own attempt on ${aliceIds[0]} was correct`);

  const bobViewOfAliceQuestion = await (await fetch(`${base}/api/questions`, {
    headers: { cookie: cookieFor(bob.id) },
  })).json();
  const bobViewOfAliceFirstQ = bobViewOfAliceQuestion.questions.find((q) => q.id === aliceIds[0]);
  assert.strictEqual(bobViewOfAliceFirstQ.history.length, 0,
    `Bob must not see Alice's attempt history on ${aliceIds[0]} -- he never answered it`);
});
