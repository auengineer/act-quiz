// Settings view (#/settings).
//
// Persistence split:
//   - Default quiz length is a pure client-side UI preference (which radio
//     button the home screen's length picker starts on) with no server-side
//     behavior to stay in sync with, so it stays in localStorage.
//   - Scheduler weights and the accuracy window are real inputs to
//     server-side behavior -- question selection (src/scheduler.js,
//     src/sessions.js's createSession) and weakness scoring -- so they are
//     persisted through GET/POST /api/settings (src/routes/api.js,
//     src/settings.js) instead. Every session created after saving here
//     actually uses these values; there is no split between what this
//     screen shows and what the engine does.

import { el } from '../lib/dom.js';
import { api } from '../lib/api.js';

const STORAGE_KEY = 'actquiz:settings';
export const LENGTH_OPTIONS = [10, 20, 30, 50];

// Mirrors src/scheduler.js's WEIGHTS export. Duplicated rather than
// imported because that module lives under src/ and is a server module
// (imports stats.js/leitner.js) never intended to be loaded in the browser;
// used here only as a client-side fallback/reset default, never as the
// value actually sent to the server.
export const DEFAULT_WEIGHTS = {
  overdue: 1.0, weakness: 1.2, unseen: 0.8, misconception: 1.5, jitter: 0.3, recency: 1.2,
};

const DEFAULT_SETTINGS = { defaultLength: 20 };

export function loadSettings() {
  let parsed = null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  parsed = parsed && typeof parsed === 'object' ? parsed : {};

  return {
    defaultLength: LENGTH_OPTIONS.includes(parsed.defaultLength)
      ? parsed.defaultLength
      : DEFAULT_SETTINGS.defaultLength,
  };
}

function saveLocalSettings(settings) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

function field(labelText, control) {
  return el('div', { class: 'settings-field' }, [
    el('label', {}, [labelText]),
    control,
  ]);
}

export async function renderSettings(root, ctx = {}) {
  const { navigate } = ctx;
  const localSettings = loadSettings();

  root.appendChild(el('h1', {}, ['Settings']));

  // -- Default quiz length ------------------------------------------------
  const lengthFieldset = el('fieldset', {}, [el('legend', {}, ['Default quiz length'])]);
  const lengthStatus = el('span', { class: 'save-status', 'aria-live': 'polite' }, ['']);
  LENGTH_OPTIONS.forEach((n) => {
    const id = `set-length-${n}`;
    const radio = el('input', {
      type: 'radio',
      name: 'set-length',
      id,
      value: String(n),
      checked: localSettings.defaultLength === n ? true : undefined,
      onchange: () => {
        localSettings.defaultLength = n;
        saveLocalSettings(localSettings);
        lengthStatus.textContent = 'Saved.';
      },
    });
    lengthFieldset.appendChild(
      el('div', { class: 'length-option' }, [radio, el('label', { for: id }, [String(n)])])
    );
  });
  lengthFieldset.appendChild(
    el('p', { class: 'hint' }, [
      'Used as the starting length whenever you pick a mode on the home screen (mock exams stay fixed at 100).',
    ])
  );
  lengthFieldset.appendChild(lengthStatus);
  root.appendChild(lengthFieldset);

  // -- Server-backed settings (scheduler weights + accuracy window) -------
  const loadingStatus = el('p', { class: 'status' }, ['Loading scheduler settings…']);
  root.appendChild(loadingStatus);

  let serverSettings;
  try {
    serverSettings = await api.getSettings();
  } catch {
    return; // failure banner already shown by lib/api.js
  }
  loadingStatus.remove();

  // -- Accuracy window ------------------------------------------------------
  const windowFieldset = el('fieldset', {}, [el('legend', {}, ['Accuracy window'])]);
  windowFieldset.appendChild(
    el('p', { class: 'hint' }, [
      'How many of your most recent attempts on a topic count toward its accuracy. Affects both ' +
      'heatmaps (exam sections and knowledge areas), the estimated score, the weakest-topics list, ' +
      'and the adaptive scheduler\'s weakness scoring.',
    ])
  );
  const windowStatus = el('span', { class: 'save-status', 'aria-live': 'polite' }, ['']);
  const windowInput = el('input', {
    type: 'number', min: '5', max: '100', step: '1', value: String(serverSettings.window),
  });
  windowInput.addEventListener('change', () => {
    const v = Number(windowInput.value);
    if (!Number.isInteger(v) || v < 5 || v > 100) {
      windowStatus.textContent = 'Enter a whole number between 5 and 100.';
      return;
    }
    windowStatus.textContent = 'Saving…';
    api.saveSettings({ window: v })
      .then((updated) => {
        serverSettings = updated;
        windowStatus.textContent = 'Saved.';
      })
      .catch(() => {
        windowStatus.textContent = 'Save failed.';
      });
  });
  windowFieldset.appendChild(field('Recent attempts to include', windowInput));
  windowFieldset.appendChild(windowStatus);
  root.appendChild(windowFieldset);

  // -- Scheduler weights ------------------------------------------------------
  const weightsFieldset = el('fieldset', {}, [el('legend', {}, ['Scheduler weights'])]);
  weightsFieldset.appendChild(
    el('p', { class: 'hint' }, [
      'How strongly the adaptive scheduler favors overdue items, weak topics, unseen questions, and ' +
      'past misconceptions, versus random jitter -- and how strongly "recency" penalizes a question ' +
      'you just answered, so it does not immediately crowd out everything else. Takes effect on the ' +
      'next session you start.',
    ])
  );
  const weightInputs = {};
  const weightsStatus = el('span', { class: 'save-status', 'aria-live': 'polite' }, ['']);
  Object.keys(DEFAULT_WEIGHTS).forEach((key) => {
    const id = `weight-${key}`;
    const input = el('input', {
      type: 'number', step: '0.1', min: '0', id, value: String(serverSettings.weights[key]),
    });
    input.addEventListener('change', () => {
      const v = Number(input.value);
      if (!Number.isFinite(v) || v < 0) {
        weightsStatus.textContent = 'Weights must be non-negative numbers.';
        return;
      }
      weightsStatus.textContent = 'Saving…';
      api.saveSettings({ weights: { [key]: v } })
        .then((updated) => {
          serverSettings = updated;
          weightsStatus.textContent = 'Saved.';
        })
        .catch(() => {
          weightsStatus.textContent = 'Save failed.';
        });
    });
    weightInputs[key] = input;
    weightsFieldset.appendChild(field(key, input));
  });
  const resetBtn = el('button', { type: 'button', class: 'flag-btn' }, ['Reset to defaults']);
  resetBtn.addEventListener('click', () => {
    weightsStatus.textContent = 'Saving…';
    api.saveSettings({ weights: DEFAULT_WEIGHTS })
      .then((updated) => {
        serverSettings = updated;
        Object.entries(DEFAULT_WEIGHTS).forEach(([key, value]) => {
          weightInputs[key].value = String(value);
        });
        weightsStatus.textContent = 'Reset to defaults.';
      })
      .catch(() => {
        weightsStatus.textContent = 'Reset failed.';
      });
  });
  weightsFieldset.appendChild(resetBtn);
  weightsFieldset.appendChild(weightsStatus);
  root.appendChild(weightsFieldset);

  // -- Export ------------------------------------------------------
  const exportFieldset = el('fieldset', {}, [el('legend', {}, ['Export data'])]);
  exportFieldset.appendChild(
    el('p', { class: 'hint' }, [
      'Downloads every recorded attempt (for questions still in the current bank) as JSON.',
    ])
  );
  const exportStatus = el('span', { class: 'save-status', 'aria-live': 'polite' }, ['']);
  const exportBtn = el('button', { type: 'button', class: 'flag-btn' }, ['Export all attempts as JSON']);
  exportBtn.addEventListener('click', async () => {
    exportBtn.disabled = true;
    exportStatus.textContent = 'Preparing export…';
    try {
      const data = await api.getQuestions({});
      const attempts = [];
      data.questions.forEach((q) => {
        (q.history || []).forEach((h) => {
          attempts.push({ questionId: q.id, domain: q.domain, ...h });
        });
      });
      const blob = new Blob([JSON.stringify(attempts, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = el('a', { href: url, download: `actquiz-attempts-${Date.now()}.json` });
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      exportStatus.textContent = `Exported ${attempts.length} attempt(s).`;
    } catch {
      exportStatus.textContent = 'Export failed.';
    } finally {
      exportBtn.disabled = false;
    }
  });
  exportFieldset.appendChild(exportBtn);
  exportFieldset.appendChild(exportStatus);
  root.appendChild(exportFieldset);

  // -- Rebuild question state ------------------------------------------------------
  const rebuildFieldset = el('fieldset', {}, [el('legend', {}, ['Maintenance'])]);
  rebuildFieldset.appendChild(
    el('p', { class: 'hint' }, [
      'Recomputes every question\'s scheduling state (its Leitner box and due date) by replaying your ' +
      'full answer history from the beginning. This cannot lose data: your attempts are stored ' +
      'append-only and are never modified by this action -- only the derived scheduling state is ' +
      'rebuilt from them.',
    ])
  );
  const rebuildStatus = el('span', { class: 'save-status', 'aria-live': 'polite' }, ['']);
  const rebuildBtn = el('button', { type: 'button', class: 'flag-btn' }, ['Rebuild question state']);
  rebuildBtn.addEventListener('click', async () => {
    rebuildBtn.disabled = true;
    rebuildStatus.textContent = 'Rebuilding…';
    try {
      await api.rebuildState();
      rebuildStatus.textContent = 'Done. Scheduling state rebuilt from your answer history.';
    } catch {
      rebuildStatus.textContent = 'Rebuild failed.';
    } finally {
      rebuildBtn.disabled = false;
    }
  });
  rebuildFieldset.appendChild(rebuildBtn);
  rebuildFieldset.appendChild(rebuildStatus);
  root.appendChild(rebuildFieldset);

  // -- Danger zone: reset progress (Task P5) -------------------------------
  //
  // getSettings() above already succeeded, which means resolveProfileId
  // (src/routes/api.js) already accepted this browser's profile cookie --
  // there IS a valid active profile at this point, or lib/api.js's global
  // 400 handler would already have routed away to #/profiles and this
  // function would have returned before reaching here. GET /api/profiles is
  // fetched again here (a public, always-available route, unlike the
  // profile-scoped ones) purely to read that profile's id/name/color for
  // display -- this view is never handed appState directly, so it cannot
  // just read appState.profile the way public/app.js's header chip does.
  let activeProfile = null;
  try {
    const profilesData = await api.getProfiles();
    activeProfile = profilesData.profiles.find((p) => p.id === profilesData.activeId) || null;
  } catch {
    activeProfile = null;
  }

  if (activeProfile) {
    const dangerFieldset = el('fieldset', { class: 'danger-zone' }, [el('legend', {}, ['Danger zone'])]);
    dangerFieldset.appendChild(
      el('p', { class: 'hint' }, [
        `Resetting progress for "${activeProfile.name}" permanently clears your answer history, ` +
        'scheduling state (Leitner boxes and due dates), and session history. Flagged questions and ' +
        'your saved settings (scheduler weights, accuracy window) are kept. There is no backup -- ' +
        'this cannot be undone.',
      ])
    );

    const confirmField = field(
      `Type "${activeProfile.name}" to confirm`,
      el('input', { type: 'text', id: 'reset-confirm-name', autocomplete: 'off' })
    );
    const confirmInput = confirmField.querySelector('input');
    dangerFieldset.appendChild(confirmField);

    const resetStatus = el('span', { class: 'save-status', 'aria-live': 'polite' }, ['']);
    const resetBtn = el('button', { type: 'button', class: 'danger-btn', disabled: true }, ['Reset progress']);

    confirmInput.addEventListener('input', () => {
      resetBtn.disabled = confirmInput.value.trim() !== activeProfile.name;
    });

    resetBtn.addEventListener('click', async () => {
      resetBtn.disabled = true;
      confirmInput.disabled = true;
      resetStatus.textContent = 'Resetting…';
      try {
        await api.resetStats(activeProfile.id);
        resetStatus.textContent = 'Progress reset. Returning to your dashboard…';
        setTimeout(() => {
          if (typeof navigate === 'function') navigate('#/dashboard');
        }, 1200);
      } catch {
        resetStatus.textContent = 'Reset failed. Nothing was cleared.';
        confirmInput.disabled = false;
        resetBtn.disabled = confirmInput.value.trim() !== activeProfile.name;
      }
    });

    dangerFieldset.appendChild(resetBtn);
    dangerFieldset.appendChild(resetStatus);
    root.appendChild(dangerFieldset);
  }
}
