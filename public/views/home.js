// Home view (#/): mode picker + length picker, starts a session and routes
// to #/quiz. Length is fixed at 100 for mock mode per the brief.

import { el } from '../lib/dom.js';
import { api } from '../lib/api.js';
import { loadSettings } from './settings.js';

const MODE_LABELS = {
  adaptive: 'Adaptive — spaced repetition picks what you see next',
  blueprint: 'Blueprint — matches the ACT’s English / Math / Reading mix',
  targeted: 'Targeted — practice a broad mix of questions',
  mistakes: 'Mistakes — questions you got wrong last time',
  mock: 'Mock exam — a full 131-question English / Math / Reading sitting',
};

const LENGTH_OPTIONS = [10, 20, 30, 50];

export async function renderHome(root, ctx) {
  const { navigate, appState } = ctx;

  root.appendChild(el('h1', {}, ['ACT Quiz']));
  const loading = el('p', { class: 'status' }, ['Loading catalog…']);
  root.appendChild(loading);

  let catalog;
  try {
    catalog = await api.getCatalog();
  } catch {
    return; // failure banner already shown by lib/api.js
  }
  loading.remove();

  root.appendChild(
    el('p', { class: 'lede' }, [`${catalog.bankCount} questions in the bank.`])
  );

  // The user's saved default (Settings > Default quiz length) takes
  // priority over the server's per-mode default when both apply.
  const savedDefaultLength = loadSettings().defaultLength;

  let selectedMode = catalog.modes.includes('adaptive') ? 'adaptive' : catalog.modes[0];
  let selectedLength = savedDefaultLength ?? catalog.defaultLengths[selectedMode] ?? 20;

  const lengthFieldset = el('fieldset', { class: 'length-picker' });

  function renderLengthOptions() {
    lengthFieldset.textContent = '';
    lengthFieldset.appendChild(el('legend', {}, ['Length']));
    if (selectedMode === 'mock') {
      // The server owns this number (sessions.js DEFAULT_LENGTHS.mock, which
      // is 50 + 45 + 36); read it from the catalog rather than restating it,
      // so the two can never disagree about what "full length" means.
      selectedLength = catalog.defaultLengths.mock;
      lengthFieldset.appendChild(
        el('p', { class: 'hint' }, [
          `Mock exams are fixed at ${selectedLength} questions — English 50, Math 45, Reading 36, ` +
          'in that order, the same as a real sitting.',
        ])
      );
      return;
    }
    selectedLength = savedDefaultLength ?? catalog.defaultLengths[selectedMode] ?? 20;
    LENGTH_OPTIONS.forEach((n) => {
      const id = `length-${n}`;
      const radio = el('input', {
        type: 'radio',
        name: 'length',
        id,
        value: String(n),
        checked: n === selectedLength ? true : undefined,
        onchange: () => {
          selectedLength = n;
        },
      });
      lengthFieldset.appendChild(
        el('div', { class: 'length-option' }, [radio, el('label', { for: id }, [String(n)])])
      );
    });
  }

  const modeFieldset = el('fieldset', { class: 'mode-picker' }, [el('legend', {}, ['Mode'])]);
  catalog.modes.forEach((mode) => {
    const id = `mode-${mode}`;
    const radio = el('input', {
      type: 'radio',
      name: 'mode',
      id,
      value: mode,
      checked: mode === selectedMode ? true : undefined,
      onchange: () => {
        selectedMode = mode;
        renderLengthOptions();
      },
    });
    const label = el('label', { for: id }, [MODE_LABELS[mode] || mode]);
    modeFieldset.appendChild(el('div', { class: 'mode-option' }, [radio, label]));
  });

  renderLengthOptions();

  const errorMsg = el('p', { class: 'form-error', hidden: true });
  const startBtn = el('button', { type: 'button', class: 'start-btn' }, ['Start session']);

  startBtn.addEventListener('click', async () => {
    startBtn.disabled = true;
    errorMsg.hidden = true;
    try {
      const body = { mode: selectedMode };
      if (selectedMode !== 'mock') body.count = selectedLength;
      const session = await api.createSession(body);
      appState.session = session;
      appState.summary = null;
      navigate('#/quiz');
    } catch (err) {
      errorMsg.textContent = err.message;
      errorMsg.hidden = false;
    } finally {
      startBtn.disabled = false;
    }
  });

  root.appendChild(modeFieldset);
  root.appendChild(lengthFieldset);
  root.appendChild(errorMsg);
  root.appendChild(startBtn);
}
