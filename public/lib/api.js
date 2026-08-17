// Thin fetch wrapper over the HTTP API in src/routes/api.js. JSON in, JSON
// out, throws on non-2xx using the server's `error` message, and surfaces
// every failure as a visible banner (#error-banner in index.html) instead of
// a silent console.error -- a network hiccup should never look like the app
// just did nothing.
//
// 204 (no content) is a real, expected response (GET /sessions/:id/next when
// the session is finished) and is handled explicitly, not treated as an
// error.

function banner() {
  return document.getElementById('error-banner');
}

function showError(message) {
  const b = banner();
  if (b) {
    b.textContent = message;
    b.hidden = false;
  }
}

function clearError() {
  const b = banner();
  if (b) {
    b.hidden = true;
    b.textContent = '';
  }
}

// The three exact messages resolveProfileId (src/routes/api.js) throws, all
// as HttpError(400) -- "no profile cookie at all", "cookie value isn't an
// integer", and "cookie names a profile that no longer exists" (deleted,
// perhaps from another tab, or a rebuilt database). Every one of those means
// the same thing to the client: stop whatever this request was doing and
// send the user back to the profile picker, rather than showing an error
// banner they cannot act on.
//
// Deliberately narrow: this must NOT match every 400. Profile CRUD
// validation failures (a duplicate/too-long name, a missing color, an
// unknown settings field, a bad session count, ...) are genuine user
// mistakes and still need to surface as an error banner like any other 400 --
// see the brief's explicit warning against treating all 400s as profile
// errors.
const PROFILE_COOKIE_ERROR = /^(?:No profile selected\.|Invalid profile cookie value|Profile \d+ does not exist\.)/;

function isProfileCookieError(status, data) {
  if (status !== 400) return false;
  const message = data && data.error;
  return typeof message === 'string' && PROFILE_COOKIE_ERROR.test(message);
}

async function request(method, path, body) {
  clearError();

  let res;
  try {
    const init = { method, headers: {} };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    res = await fetch(path, init);
  } catch (err) {
    const message = `Could not reach the server: ${err.message}`;
    showError(message);
    throw new Error(message);
  }

  if (res.status === 204) return null;

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const message = (data && data.error) || `Request failed (${res.status}).`;

    if (isProfileCookieError(res.status, data)) {
      // No banner: this is not a user mistake to explain, it's a stale
      // cookie -- route straight back to the picker instead. Guarded so a
      // request that fires while the picker is already open (or mid
      // navigation to it) doesn't stack redundant hash assignments.
      if (window.location.hash !== '#/profiles') {
        window.location.hash = '#/profiles';
      }
      throw new Error(message);
    }

    showError(message);
    throw new Error(message);
  }

  return data;
}

export const api = {
  getCatalog: () => request('GET', '/api/catalog'),
  createSession: (body) => request('POST', '/api/sessions', body),
  next: (sessionId) => request('GET', `/api/sessions/${encodeURIComponent(sessionId)}/next`),
  answer: (sessionId, body) =>
    request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/answer`, body),
  finish: (sessionId) => request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/finish`, {}),
  flag: (body) => request('POST', '/api/flags', body),

  // -- Tasks 15/16 additions -------------------------------------------
  getStatsOverview: () => request('GET', '/api/stats/overview'),
  getStatsAxis: (axis, opts = {}) => {
    const qs = opts.window ? `?window=${encodeURIComponent(opts.window)}` : '';
    return request('GET', `/api/stats/axis/${encodeURIComponent(axis)}${qs}`);
  },
  getQuestions: (filters = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined && value !== null && value !== '') params.set(key, value);
    }
    const qs = params.toString();
    return request('GET', `/api/questions${qs ? `?${qs}` : ''}`);
  },
  drillSession: (questionIds) => request('POST', '/api/sessions/drill', { questionIds }),
  getFlags: () => request('GET', '/api/flags'),
  resolveFlag: (id) => request('POST', `/api/flags/${encodeURIComponent(id)}/resolve`, {}),
  rebuildState: () => request('POST', '/api/admin/rebuild-state', {}),

  getSettings: () => request('GET', '/api/settings'),
  saveSettings: (body) => request('POST', '/api/settings', body),

  // -- Profiles (Tasks P3/P5) -------------------------------------------
  getProfiles: () => request('GET', '/api/profiles'),
  createProfile: (body) => request('POST', '/api/profiles', body),
  selectProfile: (id) => request('POST', `/api/profiles/${encodeURIComponent(id)}/select`, {}),
  renameProfile: (id, name) => request('PATCH', `/api/profiles/${encodeURIComponent(id)}`, { name }),
  deleteProfile: (id) => request('DELETE', `/api/profiles/${encodeURIComponent(id)}`, {}),
  resetStats: (id) => request('POST', `/api/profiles/${encodeURIComponent(id)}/reset-stats`, {}),
};
