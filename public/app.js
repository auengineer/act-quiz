// App shell: a small hash router. Session state lives in-memory in
// `appState` for the lifetime of the page (there is no server-side "resume
// this session" endpoint) and is handed to each view as part of its
// context object.
//
// Routes: #/ (home), #/quiz, #/summary/:id, #/dashboard, #/browse,
// #/flags, #/settings.

import { el } from './lib/dom.js';
import { api } from './lib/api.js';
import { icon } from './lib/icons.js';
import { renderHome } from './views/home.js';
import { renderQuiz } from './views/quiz.js';
import { renderSummary } from './views/summary.js';
import { renderDashboard } from './views/dashboard.js';
import { renderBrowse } from './views/browse.js';
import { renderFlags } from './views/flags.js';
import { renderSettings } from './views/settings.js';
import { renderProfiles } from './views/profiles.js';

const appRoot = document.getElementById('app');

const appState = {
  session: null, // { id, mode, total } from the most recently created session
  summary: null, // { sessionId, data } cached from the last finishSession() call
  mockDeadline: null, // epoch ms; anchors the mock-exam countdown across remounts
  mockSessionId: null,
  profile: null, // { id, name, color, ... } the active profile, set by the boot
                 // sequence below and kept current by the profile picker --
                 // drives the header chip (renderProfileChip) on every view.
};

function navigate(hash) {
  if (window.location.hash === hash) {
    router();
  } else {
    window.location.hash = hash;
  }
}

const NAV_LINKS = [
  ['#/', 'Home', 'home'],
  ['#/dashboard', 'Dashboard', 'dashboard'],
  ['#/browse', 'Browse', 'browse'],
  ['#/flags', 'Flags', 'flag'],
  ['#/settings', 'Settings', 'settings'],
];

function renderNav(currentHash) {
  const nav = el('nav', { class: 'main-nav', 'aria-label': 'Main navigation' });
  NAV_LINKS.forEach(([href, label, iconName]) => {
    nav.appendChild(
      el('a', { href, class: href === currentHash ? 'nav-link active' : 'nav-link' }, [
        icon(iconName, { size: 20, className: 'nav-icon' }),
        el('span', { class: 'nav-label' }, [label]),
      ])
    );
  });
  return nav;
}

const ROUTES = [
  {
    pattern: /^#\/$/,
    handler: (root) => renderHome(root, { navigate, appState }),
  },
  {
    pattern: /^#\/quiz$/,
    handler: (root) => {
      if (!appState.session) {
        navigate('#/');
        return;
      }
      renderQuiz(root, { navigate, appState });
    },
  },
  {
    pattern: /^#\/summary\/([^/]+)$/,
    handler: (root, match) => renderSummary(root, { navigate, appState, sessionId: match[1] }),
  },
  {
    pattern: /^#\/dashboard$/,
    handler: (root) => renderDashboard(root, { navigate, appState }),
  },
  {
    pattern: /^#\/browse$/,
    handler: (root) => renderBrowse(root),
  },
  {
    pattern: /^#\/flags$/,
    handler: (root) => renderFlags(root),
  },
  {
    pattern: /^#\/settings$/,
    handler: (root) => renderSettings(root, { navigate }),
  },
  {
    pattern: /^#\/profiles$/,
    handler: (root) => renderProfiles(root, { navigate, appState }),
  },
];

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

// Small profile indicator that lives OUTSIDE #app, in the static header
// markup in index.html (so it survives router()'s clear(appRoot) on every
// navigation) -- this repaints it from appState.profile on every route
// change instead. Renders nothing when appState.profile is null (before the
// boot sequence below has resolved one, or on the picker's own first-run
// screen where there is nothing active yet).
function renderProfileChip() {
  const host = document.getElementById('profile-chip');
  if (!host) return;
  clear(host);
  const profile = appState.profile;
  if (!profile) return;

  const chip = el('button', { type: 'button', class: 'profile-chip' }, [
    el('span', { class: 'profile-chip-dot', style: `background-color: ${profile.color}` }),
    el('span', { class: 'profile-chip-name' }, [profile.name]),
  ]);
  chip.addEventListener('click', () => navigate('#/profiles'));
  host.appendChild(chip);
}

function router() {
  const hash = window.location.hash || '#/';
  clear(appRoot);
  // The picker is a deliberately full-screen, chrome-free "who's studying"
  // step -- see public/views/profiles.js -- so it skips the main nav rather
  // than looking like just another tab of the app. The quiz view skips it
  // too: on mobile the nav collapses into a bottom bar, and mid-question the
  // full width of that bar is handed instead to the quiz's own bottom-
  // anchored action (submit / confidence / next) so a one-handed answer
  // never competes with nav real estate. The header brand link (which still
  // routes home, and still trips the mock-exam abandon guard) remains the
  // way out.
  const showNav = hash !== '#/profiles' && hash !== '#/quiz';
  if (showNav) {
    appRoot.appendChild(renderNav(hash));
  }
  document.body.classList.toggle('has-bottom-nav', showNav);
  document.body.classList.toggle('is-quiz-route', hash === '#/quiz');

  const contentHost = el('div', { class: 'route-content' });
  appRoot.appendChild(contentHost);

  renderProfileChip();

  for (const route of ROUTES) {
    const match = hash.match(route.pattern);
    if (match) {
      route.handler(contentHost, match);
      return;
    }
  }

  contentHost.appendChild(el('p', {}, ['Page not found.']));
  contentHost.appendChild(el('a', { href: '#/' }, ['Return home']));
}

// Dev-mode live reload: subscribes to the SSE channel at /api/dev/reload
// ONLY when the server reports dev: true from /api/catalog (see
// src/routes/api.js -- the route itself is 404 in production, so this must
// never open an EventSource unless the flag says the endpoint exists).
//
// The browser's EventSource has built-in reconnect-on-drop behavior, which
// is exactly what a `node --watch` restart looks like from here: the
// connection drops, EventSource retries on its own, and 'open' fires again
// once the restarted server accepts a new connection. So the only state
// this needs to track is "did we ever see a first successful open" --
// `everConnected` -- to distinguish "just connected for the first time"
// (do nothing) from "reconnected after a drop" (the file-watch restart
// actually happened -- reload the page to pick up the change).
async function setupDevReload() {
  let catalog;
  try {
    catalog = await api.getCatalog();
  } catch {
    return; // server unreachable at startup; nothing to subscribe to
  }
  if (!catalog.dev) return;

  let everConnected = false;
  const source = new EventSource('/api/dev/reload');
  source.addEventListener('open', () => {
    if (everConnected) {
      location.reload();
      return;
    }
    everConnected = true;
  });
  // No manual reconnect logic on 'error': EventSource retries automatically
  // (per spec) after the connection drops, which is all this needs.
}

window.addEventListener('hashchange', router);

// The profile gate: runs before any hash-based routing decision below. Three
// rules, matching the brief's boot-sequence contract exactly (see
// src/routes/api.js's resolveProfileId for the server-side half of this):
//   1. No profiles at all (fresh database) -> the picker, in its first-run
//      state (public/views/profiles.js renders that itself off an empty
//      list -- nothing special is passed down for it).
//   2. activeId is null (no cookie) -> the picker.
//   3. activeId does not match any profile actually in the list (a stale
//      cookie -- deleted from another tab, or a rebuilt database; note
//      GET /api/profiles' activeId is only "did the cookie parse as an
//      integer", NOT "does it name a real row", so this membership check is
//      load-bearing, not redundant) -> the picker.
// Otherwise the resolved profile is stashed on appState (for the header
// chip) and normal routing proceeds.
//
// Returns true if the picker was engaged (caller should stop, this function
// already navigated) -- false if a normal profile was resolved (or the
// profiles endpoint was unreachable, in which case the existing per-view
// error banners take over exactly as before this feature existed).
async function ensureProfile() {
  let data;
  try {
    data = await api.getProfiles();
  } catch {
    return false; // server unreachable -- fall through to normal routing/banners
  }

  const { profiles, activeId } = data;
  const active = activeId !== null ? profiles.find((p) => p.id === activeId) : undefined;

  if (profiles.length === 0 || !active) {
    appState.profile = null;
    navigate('#/profiles');
    return true;
  }

  appState.profile = active;
  return false;
}

// On a bare page load (no hash at all -- not even an explicit "#/"), land
// on the dashboard once at least one session has finished, otherwise on
// the mode-picker home screen. An explicit "#/" (e.g. clicking the Home
// nav link) always goes to the mode picker; this only affects the very
// first render of a fresh page load.
async function bootstrap() {
  if (await ensureProfile()) return; // routed to the picker; nothing more to do

  if (window.location.hash) {
    router();
    return;
  }
  let target = '#/';
  try {
    const overview = await api.getStatsOverview();
    if (overview.trend && overview.trend.length > 0) target = '#/dashboard';
  } catch {
    // fall back to the mode picker
  }
  if (window.location.hash) {
    router(); // the user navigated while this fetch was in flight
  } else {
    window.location.hash = target; // triggers router() via 'hashchange'
  }
}

bootstrap();
setupDevReload();
