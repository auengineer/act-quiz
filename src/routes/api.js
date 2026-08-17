// HTTP surface over the headless quiz engine. This file adds almost no
// logic of its own: every decision (redaction, validation, scoring,
// scheduling) already lives in sessions.js / stats.js / blueprint.js. Routes
// here only translate HTTP <-> those calls, and pass their results through
// unchanged rather than reshaping them.

import { createServer as createHttpServer } from 'node:http';
import {
  HttpError, readJsonBody, sendJson, sendResult, serveStatic,
  parseCookies, serializeCookie,
} from '../http.js';
import {
  createSession, nextQuestion, submitAnswer, finishSession,
  rebuildQuestionState, MODES, DEFAULT_LENGTHS,
} from '../sessions.js';
import {
  allTagAccuracies, quadrantCounts, coverage, weakestTags,
} from '../stats.js';
import { estimateScores } from '../scoring.js';
import { jobTaskDomain, knowledgeAreas } from '../content/catalog.js';
import { getSettings, saveSettings } from '../settings.js';
import {
  listProfiles, getProfile, createProfile, renameProfile, deleteProfile, touchProfile,
  DEFAULT_PROFILE_COLORS,
} from '../profiles.js';

// The active profile travels as this cookie, holding the profile's integer
// id. See resolveProfileId below for the resolution rules (existing profile
// -> use it; missing or stale/deleted -> 400, NEVER a silent fallback to
// some "first" profile -- see the file-header rationale in profiles.js and
// test/isolation.test.js for why a silent fallback is the one failure this
// whole feature exists to prevent).
const PROFILE_COOKIE = 'actq_profile';
const PROFILE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365; // ~1 year, in seconds

// Kept local rather than imported from content/validate.js, which does not
// export them: these are the same closed vocabularies validate.js enforces
// at ingest time, reused here only to reject an unknown *filter value* with
// a 400 instead of silently returning an empty list.
const ITEM_TYPES = new Set(['multiple_choice', 'multiple_response', 'build_list', 'drag_drop', 'options_table']);
const DIFFICULTIES = new Set([1, 2, 3]);

// ---------------------------------------------------------------------------
// Error translation
// ---------------------------------------------------------------------------

// sessions.js and settings.js throw plain Errors for "not found" and "bad
// input" conditions, and nothing else -- neither module has a catch-all
// "something went wrong" throw. That closed, enumerated set of messages is
// what makes it safe to translate to an HTTP error here: "Session N not
// found." is a 404 (unknown session id), and the specific validation
// messages below are 400s (a user mistake, not a server bug).
//
// Previously this function treated ANY non-HttpError as a 400 and forwarded
// err.message verbatim. That meant a genuine bug elsewhere in the call
// stack (a TypeError from a null dereference, say) would be reported to the
// client as if it were a validation problem, complete with an internal
// error message it was never meant to see. Anything that does not match a
// known validation message now falls through unmodified and is caught by
// createServer's catch-all as a 500 with a generic body instead.
const KNOWN_VALIDATION_MESSAGE = new RegExp('^(?:' + [
  'createSession: unknown mode',
  'createSession: count must be',
  'submitAnswer: question .+ is not in this session\\.$',
  'submitAnswer: question .+ was already answered in this session\\.$',
  'submitAnswer: invalid confidence',
  'submitAnswer: question .+ not found in bank\\.$',
  'saveSettings: unknown setting',
  'saveSettings: ".+" must be a finite number',
  'saveSettings: "window" must be an integer >= 5',
  'saveSettings: ".+" must be a non-negative number',
].join('|') + ')');

function toHttpError(err) {
  if (err instanceof HttpError) return err;
  if (/^Session .+ not found\.$/.test(err.message)) {
    return new HttpError(404, err.message);
  }
  if (KNOWN_VALIDATION_MESSAGE.test(err.message)) {
    return new HttpError(400, err.message);
  }
  return err; // not a recognized validation error -- let it fall through to the 500 path
}

function parseSessionId(rawParam) {
  const decoded = decodeURIComponent(rawParam);
  const id = Number(decoded);
  if (!Number.isInteger(id)) {
    throw new HttpError(404, `Session ${decoded} not found.`);
  }
  return id;
}

// profiles.js's errors are the closed, "profiles: ..." prefixed set thrown
// by createProfile/renameProfile/deleteProfile/touchProfile -- translated
// here the same way toHttpError translates sessions.js/settings.js errors
// above. Order matters: the more specific patterns are checked before the
// generic "any profiles: message is a 400" fallback.
function toProfileHttpError(err) {
  if (err instanceof HttpError) return err;
  if (/^profiles: no profile with id/.test(err.message)) {
    return new HttpError(404, err.message);
  }
  if (/already exists/i.test(err.message)) {
    return new HttpError(409, err.message);
  }
  if (/cannot delete the last remaining profile/i.test(err.message)) {
    return new HttpError(409, err.message);
  }
  if (/^profiles:/.test(err.message)) {
    return new HttpError(400, err.message);
  }
  return err; // not a recognized profiles.js message -- 500 path
}

function parseProfileIdParam(rawParam) {
  const decoded = decodeURIComponent(rawParam);
  const id = Number(decoded);
  if (!Number.isInteger(id)) {
    throw new HttpError(404, `Profile ${decoded} not found.`);
  }
  return id;
}

// Resolves the profile every non-public route operates as. This is called
// exactly once, at the top of the handler chain (routeApi, below) --
// individual handlers never touch the cookie themselves.
//
// The THREE resolution rules, in order, are the single most important
// contract in this file:
//   1. Cookie present and names an existing profile -> use it.
//   2. Cookie present but names a profile that no longer exists (deleted,
//      or a stale cookie from a rebuilt database) -> 400. NEVER fall back
//      to the first/default profile -- that would silently write one
//      person's answers into another person's history.
//   3. No cookie at all -> 400, telling the client to select a profile.
function resolveProfileId(ctx, req) {
  const cookies = parseCookies(req);
  const raw = cookies[PROFILE_COOKIE];
  if (raw === undefined) {
    throw new HttpError(400, 'No profile selected. Select a profile first (see GET/POST /api/profiles).');
  }
  const id = Number(raw);
  if (!Number.isInteger(id)) {
    throw new HttpError(400, `Invalid profile cookie value "${raw}".`);
  }
  const profile = getProfile(ctx.db, id);
  if (!profile) {
    throw new HttpError(400, `Profile ${id} does not exist. Select a valid profile.`);
  }
  return id;
}

// ---------------------------------------------------------------------------
// Route handlers -- each returns { status, body? }
// ---------------------------------------------------------------------------

async function handleCatalog(ctx) {
  const { catalog, bank } = ctx;
  return {
    status: 200,
    body: {
      domains: [...catalog.domains.values()],
      // Top-level areas only, each already carrying its `subtopics`. The
      // catalog's knowledge Map is FLAT (areas and subtopics side by side, so
      // both are valid question tags -- see content/catalog.js), so sending
      // its raw values would give the dashboard heatmap a duplicate top-level
      // row for every subtopic in the catalog.
      knowledge: knowledgeAreas(catalog),
      bankCount: bank.length,
      modes: MODES,
      defaultLengths: DEFAULT_LENGTHS,
      // Lets public/app.js decide whether to open the dev-only SSE reload
      // channel below, without a second endpoint just for that flag.
      dev: !!ctx.dev,
    },
  };
}

// Targeted-mode filters arrive as JSON, where `difficulty` may legitimately
// be either 2 or "2" depending on which control built the request. Normalize
// through the same coercion GET /api/questions uses, so a targeted drill and
// a browse listing on the same filter can never disagree about what matches.
function normalizeSessionFilters(filters) {
  if (filters === undefined || filters === null) return filters;
  if (typeof filters !== 'object' || Array.isArray(filters)) {
    throw new HttpError(400, 'sessions: filters must be an object.');
  }
  const out = {};
  for (const [key, raw] of Object.entries(filters)) {
    if (raw === undefined) continue;
    if (!FILTER_KEYS.includes(key)) {
      throw new HttpError(400, `sessions: unknown filter "${key}". Expected one of ${FILTER_KEYS.join(', ')}.`);
    }
    out[key] = coerceFilterValue(key, raw);
  }
  return out;
}

async function handleCreateSession(ctx, req) {
  const body = await readJsonBody(req);
  let session;
  try {
    session = createSession(ctx.db, ctx.profileId, ctx.bank, ctx.catalog, {
      mode: body.mode, count: body.count, filters: normalizeSessionFilters(body.filters), now: Date.now(),
    });
  } catch (err) {
    throw toHttpError(err);
  }
  return { status: 200, body: { id: session.id, mode: session.mode, total: session.total } };
}

async function handleNext(ctx, req, url, m) {
  const sessionId = parseSessionId(m[1]);
  let result;
  try {
    result = nextQuestion(ctx.db, ctx.profileId, ctx.bank, sessionId);
  } catch (err) {
    throw toHttpError(err);
  }
  if (result === null) return { status: 204 };
  return { status: 200, body: result };
}

async function handleAnswer(ctx, req, url, m) {
  const sessionId = parseSessionId(m[1]);
  const body = await readJsonBody(req);
  let result;
  try {
    result = submitAnswer(ctx.db, ctx.profileId, ctx.bank, sessionId, {
      questionId: body.questionId,
      response: body.response,
      confidence: body.confidence,
      elapsedMs: body.elapsedMs,
      now: Date.now(),
    });
  } catch (err) {
    throw toHttpError(err);
  }
  return { status: 200, body: result };
}

async function handleFinish(ctx, req, url, m) {
  const sessionId = parseSessionId(m[1]);
  await readJsonBody(req); // drain the body even though finish takes no input
  let summary;
  try {
    summary = finishSession(ctx.db, ctx.profileId, ctx.bank, sessionId, Date.now());
  } catch (err) {
    throw toHttpError(err);
  }
  return { status: 200, body: summary };
}

// Per-session accuracy trend for finished sessions, ordered by start time.
// Not covered by stats.js (which is per-tag, not per-session), so this
// small aggregation lives here, directly against the two tables it needs.
// `profile_id` is filtered on `sessions` directly (not just joined through
// attempts) so a finished session with zero attempts still only ever shows
// up in its own profile's trend, never another profile's.
function sessionTrend(db, profileId) {
  const rows = db.prepare(
    `SELECT s.id AS sessionId, s.started_at AS startedAt,
            COUNT(a.id) AS total, COALESCE(SUM(a.correct), 0) AS correct
     FROM sessions s
     LEFT JOIN attempts a ON a.session_id = s.id AND a.profile_id = s.profile_id
     WHERE s.ended_at IS NOT NULL AND s.profile_id = ?
     GROUP BY s.id
     ORDER BY s.started_at ASC`
  ).all(profileId);
  return rows.map((r) => ({
    sessionId: r.sessionId, startedAt: r.startedAt, correct: r.correct, total: r.total,
  }));
}

async function handleStatsOverview(ctx) {
  const { db, bank, catalog, profileId } = ctx;
  // estimateScores() and weakestTags() default to a window of 20 like everything
  // else in stats.js, but now honor the user's saved accuracy window
  // (src/settings.js) the same way the dashboard heatmaps and the scheduler
  // already do, rather than being permanently pinned to 20.
  const { window } = getSettings(db, profileId);
  return {
    status: 200,
    body: {
      // Estimated 1-36 section and composite scores -- the ACT-native
      // replacement for a generic "percent ready" figure. Read
      // src/scoring.js's header before touching anything that displays these.
      scores: estimateScores(db, profileId, bank, catalog, { window }),
      quadrants: quadrantCounts(db, profileId),
      coverage: coverage(db, profileId, bank),
      weakest: weakestTags(db, profileId, bank, 5, { window }),
      trend: sessionTrend(db, profileId),
    },
  };
}

async function handleStatsAxis(ctx, req, url, m) {
  const axis = decodeURIComponent(m[1]);
  if (axis !== 'exam' && axis !== 'knowledge') {
    throw new HttpError(400, `Unknown axis "${axis}". Expected "exam" or "knowledge".`);
  }
  // Optional accuracy-window override (the Settings view's "accuracy
  // window" control) -- allTagAccuracies already accepts { window }, so
  // this is a thin passthrough, not new stats logic.
  const opts = {};
  const windowParam = url.searchParams.get('window');
  if (windowParam !== null) {
    const w = Number(windowParam);
    if (!Number.isInteger(w) || w < 1) {
      throw new HttpError(400, `Invalid window "${windowParam}": must be a positive integer.`);
    }
    opts.window = w;
  }
  const all = allTagAccuracies(ctx.db, ctx.profileId, ctx.bank, opts);
  const tags = [...all.values()].filter((entry) => entry.axis === axis);
  return { status: 200, body: { axis, tags } };
}

const FILTER_KEYS = ['domain', 'job_task', 'knowledge', 'type', 'difficulty'];

// Query-string values arrive as strings, but `difficulty` is a NUMBER in the
// bank (the content schema stores 1/2/3, not "1"/"2"/"3"). Without coercion
// the strict `q[key] !== value` comparison in matchesQuestionFilters below
// would never match anything and `?difficulty=2` would silently return an
// empty list -- the exact class of bug the isValidFilterValue 400s exist to
// prevent, just arriving one step later. Coercion happens once, here, so
// both the validity check and the comparison see the same typed value.
function coerceFilterValue(key, value) {
  if (key === 'difficulty') {
    const n = Number(value);
    return Number.isInteger(n) ? n : value;
  }
  return value;
}

function isValidFilterValue(catalog, key, value) {
  switch (key) {
    case 'domain': return catalog.domains.has(value);
    case 'job_task': return jobTaskDomain(catalog, value) != null;
    case 'knowledge': return catalog.knowledge.has(value);
    case 'type': return ITEM_TYPES.has(value);
    case 'difficulty': return DIFFICULTIES.has(value);
    default: return true;
  }
}

function matchesQuestionFilters(q, filters) {
  for (const key of Object.keys(filters)) {
    const value = filters[key];
    if (key === 'knowledge') {
      if (!Array.isArray(q.knowledge) || !q.knowledge.includes(value)) return false;
    } else if (q[key] !== value) {
      return false;
    }
  }
  return true;
}

function questionHistory(db, profileId, questionId) {
  const rows = db.prepare(
    `SELECT session_id, answered_at, correct, confidence, response_json, elapsed_ms
     FROM attempts WHERE question_id = ? AND profile_id = ? ORDER BY answered_at ASC, id ASC`
  ).all(questionId, profileId);
  return rows.map((r) => ({
    sessionId: r.session_id,
    answeredAt: r.answered_at,
    correct: !!r.correct,
    confidence: r.confidence,
    response: JSON.parse(r.response_json),
    elapsedMs: r.elapsed_ms,
  }));
}

// The browse/review view: the user has already answered these questions (or
// is browsing after the fact), so -- unlike nextQuestion -- the answer key
// is not secret here. Full raw bank entries (rationales included) plus each
// question's personal attempt history.
async function handleQuestions(ctx, req, url) {
  const filters = {};
  for (const key of FILTER_KEYS) {
    const raw = url.searchParams.get(key);
    if (raw === null) continue;
    const value = coerceFilterValue(key, raw);
    if (!isValidFilterValue(ctx.catalog, key, value)) {
      throw new HttpError(400, `Unknown ${key} "${raw}".`);
    }
    filters[key] = value;
  }

  const matched = ctx.bank.filter((q) => matchesQuestionFilters(q, filters));
  const questions = matched.map((q) => {
    const { _source, ...rest } = q;
    return { ...rest, history: questionHistory(ctx.db, ctx.profileId, q.id) };
  });

  return { status: 200, body: { questions } };
}

async function handleFlags(ctx, req) {
  const body = await readJsonBody(req);
  if (typeof body.questionId !== 'string' || body.questionId.trim() === '') {
    throw new HttpError(400, 'flags: questionId is required.');
  }
  if (body.reason !== undefined && body.reason !== null && typeof body.reason !== 'string') {
    throw new HttpError(400, 'flags: reason must be a string or null.');
  }
  ctx.db.prepare(
    'INSERT INTO flags (profile_id, question_id, created_at, reason) VALUES (?, ?, ?, ?)'
  ).run(ctx.profileId, body.questionId, Date.now(), body.reason ?? null);
  return { status: 201, body: { ok: true } };
}

// The Settings view's scheduler-weights and accuracy-window controls, now
// actually backing question selection (createSession loads these via
// src/settings.js) rather than being cosmetic. GET returns sensible
// defaults -- scheduler.js's WEIGHTS and window 20 -- on a fresh DB, so the
// client never has to special-case "nothing saved yet".
async function handleGetSettings(ctx) {
  return { status: 200, body: getSettings(ctx.db, ctx.profileId) };
}

async function handleSaveSettings(ctx, req) {
  const body = await readJsonBody(req);

  for (const key of Object.keys(body)) {
    if (key !== 'weights' && key !== 'window') {
      throw new HttpError(400, `settings: unknown field "${key}". Expected "weights" and/or "window".`);
    }
  }

  const updates = {};
  if (body.weights !== undefined) {
    if (typeof body.weights !== 'object' || body.weights === null || Array.isArray(body.weights)) {
      throw new HttpError(400, 'settings: "weights" must be an object.');
    }
    Object.assign(updates, body.weights);
  }
  if (body.window !== undefined) {
    updates.window = body.window;
  }

  let settings;
  try {
    settings = saveSettings(ctx.db, ctx.profileId, updates);
  } catch (err) {
    throw toHttpError(err);
  }
  return { status: 200, body: settings };
}

async function handleRebuildState(ctx, req) {
  await readJsonBody(req); // drain the body; this endpoint takes no input
  rebuildQuestionState(ctx.db, ctx.profileId, ctx.bank);
  return { status: 200, body: { ok: true } };
}

// Creates a session confined to an EXPLICIT set of question ids, bypassing
// the mode-based samplers in sessions.js entirely. Needed for two dashboard
// affordances that pick specific questions rather than a tag: "Drill these"
// on a session summary's missed list, and the misconception-quadrant drill.
// Neither is expressible through createSession's { mode, filters } shape
// (filters only ever match a single tag value per axis), and sessions.js is
// out of scope to extend for this task, so this route hand-builds the same
// `sessions` row shape createSession produces. nextQuestion/submitAnswer/
// finishSession all just read `config_json.questionIds` back out, so any
// row with that shape works identically regardless of how it was created.
// mode is stamped 'drill' (never 'mock') so submitAnswer still returns full
// feedback for these sessions.
async function handleDrillSession(ctx, req) {
  const body = await readJsonBody(req);
  const ids = body.questionIds;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new HttpError(400, 'sessions/drill: questionIds must be a non-empty array.');
  }
  const bankById = new Map(ctx.bank.map((q) => [q.id, q]));
  const unique = [...new Set(ids)];
  for (const id of unique) {
    if (typeof id !== 'string' || !bankById.has(id)) {
      throw new HttpError(400, `sessions/drill: unknown question id "${id}".`);
    }
  }
  const now = Date.now();
  const configJson = JSON.stringify({ mode: 'drill', filters: null, questionIds: unique });
  const result = ctx.db.prepare(
    `INSERT INTO sessions (profile_id, mode, config_json, started_at) VALUES (?, ?, ?, ?)`
  ).run(ctx.profileId, 'drill', configJson, now);
  return { status: 200, body: { id: Number(result.lastInsertRowid), mode: 'drill', total: unique.length } };
}

// Open (unresolved) flags for the Flag review view. Questions live in YAML
// files, not the DB, so "resolving" a flag means the user edits the source
// -- the view needs the question's `_source` path front and center, which is
// why this joins each flag row against ctx.bank (the one place `_source`
// still lives; handleQuestions strips it for the browse surface).
async function handleListFlags(ctx) {
  const bankById = new Map(ctx.bank.map((q) => [q.id, q]));
  const rows = ctx.db.prepare(
    `SELECT id, question_id, created_at, reason FROM flags WHERE resolved = 0 AND profile_id = ?
     ORDER BY created_at ASC, id ASC`
  ).all(ctx.profileId);
  const flags = rows.map((r) => {
    const q = bankById.get(r.question_id);
    return {
      id: r.id,
      questionId: r.question_id,
      reason: r.reason,
      createdAt: r.created_at,
      source: q ? q._source : null,
      stem: q ? q.stem : null,
      domain: q ? q.domain : null,
    };
  });
  return { status: 200, body: { flags } };
}

async function handleResolveFlag(ctx, req, url, m) {
  await readJsonBody(req);
  const id = Number(decodeURIComponent(m[1]));
  if (!Number.isInteger(id)) {
    throw new HttpError(404, `Flag ${m[1]} not found.`);
  }
  // `profile_id = ?` is part of the lookup itself (not checked after the
  // fact), same pattern as sessions.js's getSessionRow: a flag id that
  // belongs to a DIFFERENT profile comes back exactly like one that doesn't
  // exist, rather than leaking whether the id is real.
  const row = ctx.db.prepare('SELECT id FROM flags WHERE id = ? AND profile_id = ?').get(id, ctx.profileId);
  if (!row) {
    throw new HttpError(404, `Flag ${id} not found.`);
  }
  ctx.db.prepare('UPDATE flags SET resolved = 1 WHERE id = ?').run(id);
  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// Profile endpoints -- these, alongside GET /api/catalog and the dev-reload
// route, are the only routes that work WITHOUT a resolved profile (see the
// `public: true` flag on their ROUTES entries below and routeApi's use of
// it). Everything else in this file requires the cookie to already name a
// real profile before its handler ever runs.
// ---------------------------------------------------------------------------

async function handleListProfiles(ctx, req) {
  const cookies = parseCookies(req);
  const raw = cookies[PROFILE_COOKIE];
  const activeId = raw !== undefined && Number.isInteger(Number(raw)) ? Number(raw) : null;
  return { status: 200, body: { profiles: listProfiles(ctx.db), activeId } };
}

async function handleCreateProfile(ctx, req) {
  const body = await readJsonBody(req);
  if (typeof body.name !== 'string') {
    throw new HttpError(400, 'profiles: name is required and must be a string.');
  }
  if (body.color !== undefined && (typeof body.color !== 'string' || body.color.trim() === '')) {
    throw new HttpError(400, 'profiles: color must be a non-empty string.');
  }
  // Colour picked from the palette when omitted: cycles through
  // DEFAULT_PROFILE_COLORS by how many profiles already exist, so profiles
  // created in sequence get visibly different colours rather than all
  // landing on the same default.
  const color = body.color ?? DEFAULT_PROFILE_COLORS[listProfiles(ctx.db).length % DEFAULT_PROFILE_COLORS.length];

  let profile;
  try {
    profile = createProfile(ctx.db, { name: body.name, color }, Date.now());
  } catch (err) {
    throw toProfileHttpError(err);
  }
  return { status: 201, body: profile };
}

async function handleSelectProfile(ctx, req, url, m) {
  await readJsonBody(req); // drain the body; this endpoint takes no input
  const id = parseProfileIdParam(m[1]);
  const profile = getProfile(ctx.db, id);
  if (!profile) {
    throw new HttpError(404, `Profile ${id} not found.`);
  }
  touchProfile(ctx.db, id, Date.now());
  return {
    status: 200,
    body: getProfile(ctx.db, id),
    headers: { 'Set-Cookie': serializeCookie(PROFILE_COOKIE, String(id), { maxAge: PROFILE_COOKIE_MAX_AGE }) },
  };
}

async function handleRenameProfile(ctx, req, url, m) {
  const id = parseProfileIdParam(m[1]);
  const body = await readJsonBody(req);
  if (typeof body.name !== 'string') {
    throw new HttpError(400, 'profiles: name is required and must be a string.');
  }
  let profile;
  try {
    profile = renameProfile(ctx.db, id, body.name);
  } catch (err) {
    throw toProfileHttpError(err);
  }
  return { status: 200, body: profile };
}

async function handleDeleteProfile(ctx, req, url, m) {
  await readJsonBody(req); // drain the body; this endpoint takes no input
  const id = parseProfileIdParam(m[1]);
  try {
    deleteProfile(ctx.db, id);
  } catch (err) {
    throw toProfileHttpError(err);
  }

  // Deleting the currently-selected profile must also clear its cookie --
  // otherwise the client is left holding a dangling id that resolveProfileId
  // above would (correctly) reject with a 400 on the very next request,
  // rather than being sent back to the profile picker.
  const cookies = parseCookies(req);
  const activeRaw = cookies[PROFILE_COOKIE];
  const headers = {};
  if (activeRaw !== undefined && Number(activeRaw) === id) {
    headers['Set-Cookie'] = serializeCookie(PROFILE_COOKIE, '', { maxAge: 0 });
  }
  return { status: 200, body: { ok: true }, headers };
}

// Wipes one profile's ANSWER HISTORY -- attempts, sessions, question_state --
// while deliberately leaving flags and settings untouched (the user chose to
// keep flagged questions and their scheduler tuning; only progress resets).
// Same three-table subset deleteProfile touches, minus flags/settings/the
// profile row itself -- see profiles.js's deleteProfile for the sibling
// cascade this mirrors.
//
// The :id in the path is deliberately NOT trusted on its own: it must equal
// ctx.profileId (the profile the COOKIE resolved to, via resolveProfileId in
// routeApi below) or this 403s. Without that check, a crafted path could
// reset a profile that is not even the one currently in use on this
// browser -- resolveProfileId already stops a cookie from ever silently
// acting as the WRONG profile, but that alone would not stop the path
// parameter from being a different profile's id than the cookie names, which
// is exactly the case this check exists to catch.
async function handleResetStats(ctx, req, url, m) {
  await readJsonBody(req); // drain the body; this endpoint takes no input
  const id = parseProfileIdParam(m[1]);
  if (id !== ctx.profileId) {
    throw new HttpError(403, 'You may only reset progress for the profile you are currently using.');
  }

  ctx.db.exec('BEGIN');
  try {
    ctx.db.prepare('DELETE FROM attempts WHERE profile_id = ?').run(id);
    ctx.db.prepare('DELETE FROM sessions WHERE profile_id = ?').run(id);
    ctx.db.prepare('DELETE FROM question_state WHERE profile_id = ?').run(id);
    ctx.db.exec('COMMIT');
  } catch (err) {
    ctx.db.exec('ROLLBACK');
    throw err;
  }

  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// Dev-mode live reload (SSE)
// ---------------------------------------------------------------------------

// Holds a GET /api/dev/reload connection open as a Server-Sent Events
// stream. It never sends a real event -- the client only cares about the
// connection *dropping and re-establishing*, which is what happens when
// `node --watch` kills and restarts this process. A periodic comment line
// (":heartbeat") keeps intermediary proxies/timeouts from closing the
// connection on their own, so the client only sees a drop when the server
// actually restarts.
//
// This does not go through the { status, body } route-handler shape the
// rest of the router uses -- that shape assumes one write-and-end response,
// and this one holds the response open indefinitely and writes to it
// repeatedly, so it is handled directly in createServer() below instead.
const DEV_RELOAD_HEARTBEAT_MS = 15000;

function handleDevReload(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  res.write(':connected\n\n');

  const heartbeat = setInterval(() => {
    res.write(':heartbeat\n\n');
  }, DEV_RELOAD_HEARTBEAT_MS);
  heartbeat.unref(); // never keeps the process (or --watch's restart) alive on its own

  const cleanup = () => clearInterval(heartbeat);
  req.on('close', cleanup);
  res.on('close', cleanup);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

// `public: true` marks the routes that must work WITHOUT a resolved
// profile: catalog (read-only content, not user data), the profile CRUD
// endpoints themselves (chicken-and-egg -- you cannot select a profile
// through a route that requires one), and the dev-reload SSE route (handled
// entirely outside this table, in createServer below, but listed in spirit
// via the same exemption). Every other route is profile-scoped; routeApi
// resolves the cookie into ctx.profileId before calling any of them.
const ROUTES = [
  { method: 'GET', pattern: /^\/api\/catalog$/, handler: handleCatalog, public: true },
  { method: 'GET', pattern: /^\/api\/profiles$/, handler: handleListProfiles, public: true },
  { method: 'POST', pattern: /^\/api\/profiles$/, handler: handleCreateProfile, public: true },
  { method: 'POST', pattern: /^\/api\/profiles\/([^/]+)\/select$/, handler: handleSelectProfile, public: true },
  { method: 'PATCH', pattern: /^\/api\/profiles\/([^/]+)$/, handler: handleRenameProfile, public: true },
  { method: 'DELETE', pattern: /^\/api\/profiles\/([^/]+)$/, handler: handleDeleteProfile, public: true },
  // NOT public: requires the profile cookie (resolveProfileId), which is
  // exactly how the :id-vs-cookie check inside handleResetStats gets a
  // trustworthy ctx.profileId to compare against.
  { method: 'POST', pattern: /^\/api\/profiles\/([^/]+)\/reset-stats$/, handler: handleResetStats },
  { method: 'POST', pattern: /^\/api\/sessions$/, handler: handleCreateSession },
  { method: 'POST', pattern: /^\/api\/sessions\/drill$/, handler: handleDrillSession },
  { method: 'GET', pattern: /^\/api\/sessions\/([^/]+)\/next$/, handler: handleNext },
  { method: 'POST', pattern: /^\/api\/sessions\/([^/]+)\/answer$/, handler: handleAnswer },
  { method: 'POST', pattern: /^\/api\/sessions\/([^/]+)\/finish$/, handler: handleFinish },
  { method: 'GET', pattern: /^\/api\/stats\/overview$/, handler: handleStatsOverview },
  { method: 'GET', pattern: /^\/api\/stats\/axis\/([^/]+)$/, handler: handleStatsAxis },
  { method: 'GET', pattern: /^\/api\/settings$/, handler: handleGetSettings },
  { method: 'POST', pattern: /^\/api\/settings$/, handler: handleSaveSettings },
  { method: 'GET', pattern: /^\/api\/questions$/, handler: handleQuestions },
  { method: 'POST', pattern: /^\/api\/flags$/, handler: handleFlags },
  { method: 'GET', pattern: /^\/api\/flags$/, handler: handleListFlags },
  { method: 'POST', pattern: /^\/api\/flags\/([^/]+)\/resolve$/, handler: handleResolveFlag },
  { method: 'POST', pattern: /^\/api\/admin\/rebuild-state$/, handler: handleRebuildState },
];

async function routeApi(ctx, req, url) {
  for (const route of ROUTES) {
    if (route.method !== req.method) continue;
    const m = url.pathname.match(route.pattern);
    if (!m) continue;
    // Resolved exactly once, here, before any non-public handler runs --
    // see resolveProfileId's own comment for the three resolution rules and
    // why rule 2 (unknown/deleted profile) must never fall back silently.
    const routeCtx = route.public ? ctx : { ...ctx, profileId: resolveProfileId(ctx, req) };
    return route.handler(routeCtx, req, url, m);
  }
  throw new HttpError(404, `Unknown route: ${req.method} ${url.pathname}`);
}

export function createServer(ctx) {
  return createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      // Only wired up at all when ctx.dev is true. When it is false this
      // block is simply never reached, so the route falls through to the
      // normal /api/ handling below and comes back as a 404 "Unknown
      // route" -- indistinguishable from a route that was never defined,
      // per the requirement that this not exist (not just be disabled) in
      // production.
      if (ctx.dev && req.method === 'GET' && url.pathname === '/api/dev/reload') {
        handleDevReload(req, res);
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        const result = await routeApi(ctx, req, url);
        sendResult(res, result);
      } else if (req.method === 'GET' || req.method === 'HEAD') {
        await serveStatic(res, url.pathname);
      } else {
        throw new HttpError(404, `Unknown route: ${req.method} ${url.pathname}`);
      }
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
      } else {
        console.error(err);
        sendJson(res, 500, { error: 'internal error' });
      }
    }
  });
}
