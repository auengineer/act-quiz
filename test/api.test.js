import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { createServer } from '../src/routes/api.js';
import { openDb } from '../src/db.js';
import { loadCatalog } from '../src/content/catalog.js';
import { loadBank } from '../src/content/loader.js';
import { WEIGHTS } from '../src/scheduler.js';

let server, base, catalog, bank;
before(async () => {
  catalog = loadCatalog();
  bank = loadBank('content/questions', catalog);
  server = createServer({ db: openDb(':memory:'), bank, catalog });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

// Every route except GET /api/catalog, the profile CRUD endpoints, and the
// dev-reload route requires a resolved profile (an `actq_profile` cookie
// naming a real row) -- see src/routes/api.js's resolveProfileId. This is
// the one shared helper every profile-scoped test below builds on: create a
// throwaway profile against the server under test, then return fetch/post
// wrappers that always attach its cookie, so no test has to repeat the
// create-then-attach-cookie dance by hand.
//
// `baseUrl` defaults to the module-level shared server (`base`), but two
// tests below spin up their own server+db and pass their own base in.
// `namePrefix` plus an incrementing counter plus a random suffix keeps every
// created profile's name unique even though createProfile enforces
// case-insensitive uniqueness and this file's tests all share one database.
let profileCounter = 0;
async function withProfile(baseUrl = base, namePrefix = 'Profile') {
  profileCounter += 1;
  const name = `${namePrefix}-${profileCounter}-${Math.random().toString(36).slice(2, 8)}`;
  const res = await fetch(baseUrl + '/api/profiles', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  assert.strictEqual(res.status, 201, `withProfile: expected 201 creating "${name}", got ${res.status}`);
  const profile = await res.json();
  const cookie = `actq_profile=${profile.id}`;
  const fetchAs = (path, opts = {}) => fetch(baseUrl + path, {
    ...opts,
    headers: { ...(opts.headers || {}), cookie },
  });
  const postAs = (path, body) => fetchAs(path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { profile, fetchAs, postAs };
}

test('GET /api/catalog returns domains, knowledge, and modes', async () => {
  const r = await fetch(base + '/api/catalog');
  assert.strictEqual(r.status, 200);
  const j = await r.json();
  assert.strictEqual(j.domains.length, 3);
  assert.ok(j.knowledge.length >= 10);
  assert.ok(j.bankCount > 0);
  assert.ok(Array.isArray(j.modes));
  assert.ok(j.defaultLengths.adaptive);

  // The catalog's knowledge Map is flat (areas and subtopics side by side, so
  // both are valid question tags), but this endpoint must send only the
  // top-level areas with their subtopics nested -- otherwise every subtopic
  // becomes a duplicate top-level row in the dashboard heatmap.
  for (const area of j.knowledge) {
    assert.ok(Array.isArray(area.subtopics), `${area.id} is missing its subtopics`);
    assert.strictEqual(area.parent, null, `${area.id} is a subtopic, not a top-level area`);
  }
  const subtopicIds = new Set(j.knowledge.flatMap((a) => a.subtopics.map((s) => s.id)));
  for (const area of j.knowledge) {
    assert.ok(!subtopicIds.has(area.id), `${area.id} appears as both a row and a subtopic`);
  }
});

test('a full session runs end to end over HTTP', async () => {
  const { fetchAs, postAs } = await withProfile();
  const created = await (await postAs('/api/sessions', { mode:'adaptive', count:2 })).json();
  assert.ok(created.id);
  assert.strictEqual(created.total, 2);

  const first = await (await fetchAs(`/api/sessions/${created.id}/next`)).json();
  assert.ok(first.question.stem);
  assert.strictEqual(first.index, 0);

  const answered = await (await postAs(`/api/sessions/${created.id}/answer`, {
    questionId: first.question.id, response: { choice: 0 },
    confidence: 'unsure', elapsedMs: 1200 })).json();
  assert.strictEqual(typeof answered.correct, 'boolean');
  assert.ok(answered.feedback);

  const second = await (await fetchAs(`/api/sessions/${created.id}/next`)).json();
  assert.strictEqual(second.index, 1);
  await postAs(`/api/sessions/${created.id}/answer`, {
    questionId: second.question.id, response: { choice: 0 },
    confidence: 'sure', elapsedMs: 900 });

  const done = await fetchAs(`/api/sessions/${created.id}/next`);
  assert.strictEqual(done.status, 204);

  const summary = await (await postAs(`/api/sessions/${created.id}/finish`, {})).json();
  assert.strictEqual(summary.total, 2);
});

test('RELEASE BLOCKER: the next-question payload contains no answer key', async () => {
  const { fetchAs, postAs } = await withProfile();
  const created = await (await postAs('/api/sessions',
    { mode:'adaptive', count: bank.length })).json();
  for (let i = 0; i < bank.length; i++) {
    const res = await fetchAs(`/api/sessions/${created.id}/next`);
    if (res.status === 204) break;
    const body = await res.text();
    assert.ok(!body.includes('rationale'), `rationale leaked at index ${i}`);
    assert.ok(!/"correct"\s*:/.test(body), `correct flag leaked at index ${i}`);
    assert.ok(!/"answer"\s*:/.test(body), `answer leaked at index ${i}`);
    assert.ok(!/"category"\s*:/.test(body), `category leaked at index ${i}`);
    const q = JSON.parse(body).question;
    await postAs(`/api/sessions/${created.id}/answer`, { questionId: q.id,
      response: { choice: 0 }, confidence: 'unsure', elapsedMs: 100 });
  }
});

test('rejects an unknown mode with 400 and a message', async () => {
  const { postAs } = await withProfile();
  const r = await postAs('/api/sessions', { mode:'telepathy', count:5 });
  assert.strictEqual(r.status, 400);
  assert.ok((await r.json()).error);
});

test('rejects bad counts with 400', async () => {
  const { postAs } = await withProfile();
  for (const count of [0, -1, 5000, 2.5]) {
    const r = await postAs('/api/sessions', { mode:'adaptive', count });
    assert.strictEqual(r.status, 400, `count=${count} should be 400`);
  }
});

test('count defaults to the mode default when omitted', async () => {
  const { postAs } = await withProfile();
  const r = await (await postAs('/api/sessions', { mode:'adaptive' })).json();
  assert.ok(r.total > 0);
});

test('rejects malformed JSON with 400, not 500', async () => {
  const { fetchAs } = await withProfile();
  const r = await fetchAs('/api/sessions', {
    method:'POST', headers:{ 'content-type':'application/json' }, body:'{oops' });
  assert.strictEqual(r.status, 400);
});

test('rejects an invalid confidence with 400', async () => {
  const { fetchAs, postAs } = await withProfile();
  const s = await (await postAs('/api/sessions', { mode:'adaptive', count:1 })).json();
  const q = await (await fetchAs(`/api/sessions/${s.id}/next`)).json();
  const r = await postAs(`/api/sessions/${s.id}/answer`, { questionId:q.question.id,
    response:{ choice:0 }, confidence:'maybe', elapsedMs:100 });
  assert.strictEqual(r.status, 400);
});

test('returns 404 for an unknown session and an unknown route', async () => {
  const { fetchAs } = await withProfile();
  assert.strictEqual((await fetchAs('/api/sessions/99999/next')).status, 404);
  assert.strictEqual((await fetch(base + '/api/nope')).status, 404);
});

test('GET /api/stats/overview returns the dashboard payload', async () => {
  const { fetchAs } = await withProfile();
  const j = await (await fetchAs('/api/stats/overview')).json();
  for (const k of ['scores','quadrants','coverage','weakest','trend'])
    assert.ok(k in j, `missing ${k}`);
  assert.ok(Array.isArray(j.trend));
  assert.ok(Array.isArray(j.scores.sections), 'scores carries a per-section breakdown');
});

test('GET /api/stats/axis validates the axis name', async () => {
  const { fetchAs } = await withProfile();
  assert.strictEqual((await fetchAs('/api/stats/axis/exam')).status, 200);
  assert.strictEqual((await fetchAs('/api/stats/axis/knowledge')).status, 200);
  assert.strictEqual((await fetchAs('/api/stats/axis/bogus')).status, 400);
});

test('GET /api/questions filters and includes rationales plus history', async () => {
  const { fetchAs } = await withProfile();
  const domain = bank[0].domain;
  const r = await fetchAs(`/api/questions?domain=${domain}`);
  assert.strictEqual(r.status, 200);
  const j = await r.json();
  assert.ok(j.questions.length > 0);
  for (const q of j.questions) assert.strictEqual(q.domain, domain);
  assert.ok('history' in j.questions[0], 'browse entries carry attempt history');
});

test('GET /api/questions rejects an unknown filter value with 400', async () => {
  const { fetchAs } = await withProfile();
  assert.strictEqual((await fetchAs('/api/questions?domain=bogus')).status, 400);
});

test('POST /api/flags records a flag', async () => {
  const { postAs } = await withProfile();
  const r = await postAs('/api/flags', { questionId: bank[0].id, reason:'dose looks wrong' });
  assert.strictEqual(r.status, 201);
});

test('POST /api/flags rejects a non-string reason with 400, not 500', async () => {
  const { postAs } = await withProfile();
  for (const reason of [{}, [], true, 42]) {
    const r = await postAs('/api/flags', { questionId: bank[0].id, reason });
    assert.strictEqual(r.status, 400, `reason=${JSON.stringify(reason)} should be 400, not a 500`);
  }
  // null and omitted are still fine -- "no reason given" is a valid state.
  assert.strictEqual((await postAs('/api/flags', { questionId: bank[0].id, reason: null })).status, 201);
  assert.strictEqual((await postAs('/api/flags', { questionId: bank[0].id })).status, 201);
});

test('POST /api/admin/rebuild-state succeeds and preserves coverage', async () => {
  const { fetchAs, postAs } = await withProfile();
  const before = await (await fetchAs('/api/stats/overview')).json();
  assert.strictEqual((await postAs('/api/admin/rebuild-state', {})).status, 200);
  const after = await (await fetchAs('/api/stats/overview')).json();
  assert.deepStrictEqual(after.coverage, before.coverage);
});

test('POST /api/sessions/drill creates a session over exact question ids', async () => {
  const { fetchAs, postAs } = await withProfile();
  const ids = [bank[0].id, bank[1].id];
  const r = await postAs('/api/sessions/drill', { questionIds: ids });
  assert.strictEqual(r.status, 200);
  const j = await r.json();
  assert.strictEqual(j.total, 2);
  assert.strictEqual(j.mode, 'drill');

  const first = await (await fetchAs(`/api/sessions/${j.id}/next`)).json();
  assert.ok(ids.includes(first.question.id));
  // Drills are not mock mode, so feedback must NOT be suppressed.
  const answered = await (await postAs(`/api/sessions/${j.id}/answer`, {
    questionId: first.question.id, response: { choice: 0 },
    confidence: 'sure', elapsedMs: 500 })).json();
  assert.ok(answered.feedback, 'drill sessions should return feedback, unlike mock sessions');
});

test('POST /api/sessions/drill rejects an empty or unknown id list', async () => {
  const { postAs } = await withProfile();
  assert.strictEqual((await postAs('/api/sessions/drill', { questionIds: [] })).status, 400);
  assert.strictEqual((await postAs('/api/sessions/drill', { questionIds: ['nope-not-real'] })).status, 400);
  assert.strictEqual((await postAs('/api/sessions/drill', {})).status, 400);
});

test('GET /api/flags lists open flags with source, and resolving removes it from the open list', async () => {
  const { fetchAs, postAs } = await withProfile();
  const flagRes = await postAs('/api/flags', { questionId: bank[0].id, reason: 'unit test reason' });
  assert.strictEqual(flagRes.status, 201);

  const listed = await (await fetchAs('/api/flags')).json();
  const mine = listed.flags.find((f) => f.questionId === bank[0].id && f.reason === 'unit test reason');
  assert.ok(mine, 'flag should be listed as open');
  assert.ok(mine.source, 'flag should carry the question\'s _source path');
  assert.strictEqual(mine.stem, bank[0].stem);

  const resolveRes = await postAs(`/api/flags/${mine.id}/resolve`, {});
  assert.strictEqual(resolveRes.status, 200);

  const afterList = await (await fetchAs('/api/flags')).json();
  assert.ok(!afterList.flags.some((f) => f.id === mine.id), 'resolved flag should no longer be open');
});

test('POST /api/flags/:id/resolve 404s for an unknown flag id', async () => {
  const { postAs } = await withProfile();
  assert.strictEqual((await postAs('/api/flags/999999/resolve', {})).status, 404);
});

test('GET /api/stats/axis accepts an optional window override and rejects an invalid one', async () => {
  const { fetchAs } = await withProfile();
  assert.strictEqual((await fetchAs('/api/stats/axis/exam?window=5')).status, 200);
  assert.strictEqual((await fetchAs('/api/stats/axis/exam?window=0')).status, 400);
  assert.strictEqual((await fetchAs('/api/stats/axis/exam?window=abc')).status, 400);
});

test('GET /api/settings returns scheduler.js defaults on a fresh database', async () => {
  const db = openDb(':memory:');
  const s = createServer({ db, bank, catalog });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${s.address().port}`;
  try {
    const { fetchAs } = await withProfile(b);
    const r = await fetchAs('/api/settings');
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.deepStrictEqual(j.weights, WEIGHTS);
    assert.strictEqual(j.window, 20);
  } finally {
    s.close();
  }
});

test('POST /api/settings saves weights and window, and GET reads them back', async () => {
  const { fetchAs, postAs } = await withProfile();
  const r1 = await postAs('/api/settings', { weights: { overdue: 2.5, jitter: 0 }, window: 40 });
  assert.strictEqual(r1.status, 200);
  const saved = await r1.json();
  assert.strictEqual(saved.weights.overdue, 2.5);
  assert.strictEqual(saved.weights.jitter, 0);
  assert.strictEqual(saved.window, 40);
  // Untouched weights keep their previous (default) value.
  assert.strictEqual(saved.weights.weakness, WEIGHTS.weakness);

  const r2 = await fetchAs('/api/settings');
  assert.strictEqual(r2.status, 200);
  const roundTripped = await r2.json();
  assert.deepStrictEqual(roundTripped, saved);
});

test('POST /api/settings rejects invalid input with 400', async () => {
  const { postAs } = await withProfile();
  assert.strictEqual(
    (await postAs('/api/settings', { weights: { overdue: -1 } })).status, 400,
    'a negative weight must be rejected');
  assert.strictEqual(
    (await postAs('/api/settings', { window: 'lots' })).status, 400,
    'a non-numeric window must be rejected');
  assert.strictEqual(
    (await postAs('/api/settings', { weights: { notARealWeight: 1 } })).status, 400,
    'an unknown weight key must be rejected');
  assert.strictEqual(
    (await postAs('/api/settings', { bogusTopLevelField: 1 })).status, 400,
    'an unknown top-level field must be rejected');
});

test('POST /api/settings rejects a window below 5', async () => {
  // The UI's number input enforces min="5" (public/views/settings.js), but
  // the server previously allowed down to 1. A window under 5 caps every
  // tag's attempt total below the sufficiency bar app-wide, so the server
  // must enforce the same floor as the client.
  const { postAs } = await withProfile();
  for (const window of [1, 2, 3, 4, 0, -1]) {
    const r = await postAs('/api/settings', { window });
    assert.strictEqual(r.status, 400, `window=${window} should be rejected`);
  }
  assert.strictEqual((await postAs('/api/settings', { window: 5 })).status, 200,
    '5 is the floor and must still be accepted');
});

test('serves static files and refuses path traversal', async () => {
  assert.strictEqual((await fetch(base + '/')).status, 200);
  for (const p of ['/../package.json', '/../../Windows/win.ini', '/..%2fpackage.json']) {
    const r = await fetch(base + p);
    assert.ok(r.status === 400 || r.status === 404, `${p} gave ${r.status}`);
  }
});

// Dev-mode live reload (npm run dev / node --watch server.js). The `server`
// used throughout this file is constructed without a `dev` flag, same as
// production, so it doubles as the "dev mode off" case here -- the important
// assertion is that the SSE channel does not exist at all (a 404, not a
// disabled handler) unless dev mode was explicitly turned on.
test('dev mode OFF (default): /api/dev/reload 404s and /api/catalog reports dev: false', async () => {
  const r = await fetch(base + '/api/dev/reload');
  assert.strictEqual(r.status, 404);

  const catalog = await (await fetch(base + '/api/catalog')).json();
  assert.strictEqual(catalog.dev, false);
});

// Deliberately does NOT fetch /api/dev/reload here even with dev mode on --
// that's a long-lived SSE stream and would hang the test suite (see the
// task's own warning). Status codes and the catalog flag are enough to
// prove the wiring: createServer({ dev: true, ... }) turns the flag on.
test('dev mode ON: /api/catalog reports dev: true', async () => {
  const db = openDb(':memory:');
  const s = createServer({ db, bank, catalog, dev: true });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${s.address().port}`;
  try {
    const j = await (await fetch(b + '/api/catalog')).json();
    assert.strictEqual(j.dev, true);
  } finally {
    s.close();
  }
});
