// Summary view (#/summary/:id): shows the finishSession() result that
// quiz.js already fetched and stashed on appState.summary. There is no
// separate "get past session summary" endpoint, so a direct/refreshed
// navigation to this URL (summary data not in memory) shows a fallback
// rather than guessing.

import { el } from '../lib/dom.js';
import { api } from '../lib/api.js';
import { FEEDBACK_RENDERERS } from './quiz.js';

const QUADRANT_LABELS = {
  mastered: 'Mastered (confident and correct)',
  fragile: 'Fragile (correct but unsure)',
  'known-gap': 'Known gap (unsure and wrong)',
  misconception: 'Misconception (confident but wrong)',
};

function formatElapsed(ms) {
  const totalSec = Math.round(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

export async function renderSummary(root, ctx) {
  const { navigate, appState, sessionId } = ctx;

  root.appendChild(el('h1', {}, ['Session Summary']));

  const stored = appState.summary;
  const summary = stored && String(stored.sessionId) === String(sessionId) ? stored.data : null;

  if (!summary) {
    root.appendChild(
      el('p', {}, ['Summary data for this session is not available (the page may have been reloaded).'])
    );
    root.appendChild(el('a', { href: '#/' }, ['Return home']));
    return;
  }

  // Domain names read better than raw ids; catalog is a nice-to-have here,
  // so a failed fetch just falls back to ids rather than blocking the view.
  let domainNames = new Map();
  try {
    const catalog = await api.getCatalog();
    domainNames = new Map(catalog.domains.map((d) => [d.id, d.name]));
  } catch {
    // fall back to raw ids below
  }

  if (appState.session && appState.session.mode === 'mock') {
    root.appendChild(
      el('div', { class: 'mock-banner', role: 'note' }, [
        'Simulation only. This is a fixed-form practice test, not a real ACT, and your result here does ' +
        'not predict your score on test day.',
      ])
    );
  }

  const pct = summary.total > 0 ? Math.round((summary.correct / summary.total) * 100) : 0;
  root.appendChild(
    el('p', { class: 'summary-score' }, [`${summary.correct} / ${summary.total} correct (${pct}%)`])
  );
  root.appendChild(
    el('p', { class: 'summary-elapsed' }, [`Total time: ${formatElapsed(summary.elapsedMs)}`])
  );

  // Estimated score for THIS sitting. Only shown when the server actually
  // produced one (every section in the session cleared the 5-attempt bar), so
  // a 10-question adaptive drill quietly shows the section breakdown below
  // and no score at all, rather than a composite invented from two answers.
  const scores = summary.scores;
  if (scores && scores.composite !== null) {
    root.appendChild(
      el('div', { class: 'panel score-panel' }, [
        el('h2', {}, ['Estimated score for this session']),
        el('p', { class: 'composite-value' }, [String(scores.composite)]),
        el('p', { class: 'composite-label hint' }, ['Estimated composite']),
        el('div', { class: 'score-sections' }, scores.sections.map((s) =>
          el('div', { class: 'score-section' }, [
            el('span', { class: 'score-section-name' }, [domainNames.get(s.id) || s.id]),
            el('span', { class: 'score-section-value' }, [String(s.scale)]),
            el('span', { class: 'score-section-detail' }, [`${s.correct} of ${s.total}`]),
          ])
        )),
        el('p', { class: 'readiness-caption hint' }, [
          'Estimated using an approximation of the ACT scale. The real test converts raw scores with a ' +
          'table published for each individual form, so treat this as a ballpark, not a score.',
        ]),
      ])
    );
  }

  root.appendChild(el('h2', {}, ['By section']));
  const domainList = el('ul', { class: 'domain-breakdown' });
  Object.entries(summary.byDomain).forEach(([domain, stat]) => {
    const name = domainNames.get(domain) || domain;
    const domainPct = stat.total > 0 ? Math.round((stat.correct / stat.total) * 100) : 0;
    domainList.appendChild(el('li', {}, [`${name}: ${stat.correct} / ${stat.total} (${domainPct}%)`]));
  });
  root.appendChild(domainList);

  root.appendChild(el('h2', {}, ['Confidence quadrants']));
  const quadList = el('ul', { class: 'quadrant-breakdown' });
  Object.entries(summary.byQuadrant).forEach(([quadrant, count]) => {
    quadList.appendChild(el('li', {}, [`${QUADRANT_LABELS[quadrant] || quadrant}: ${count}`]));
  });
  root.appendChild(quadList);

  if (summary.missed && summary.missed.length > 0) {
    root.appendChild(el('h2', {}, ['Missed questions']));

    const drillBtn = el('button', { type: 'button', class: 'start-btn' }, [
      `Drill these ${summary.missed.length} question(s)`,
    ]);
    const drillError = el('p', { class: 'form-error', hidden: true });
    drillBtn.addEventListener('click', async () => {
      drillBtn.disabled = true;
      drillError.hidden = true;
      try {
        const ids = summary.missed.map((m) => m.question.id);
        const drillSession = await api.drillSession(ids);
        appState.session = drillSession;
        appState.summary = null;
        navigate('#/quiz');
      } catch (err) {
        drillError.textContent = err.message;
        drillError.hidden = false;
        drillBtn.disabled = false;
      }
    });
    root.appendChild(drillBtn);
    root.appendChild(drillError);

    const missedList = el('div', { class: 'missed-list' });
    summary.missed.forEach((m) => {
      const wrap = el('div', { class: 'missed-question' });
      wrap.appendChild(el('p', { class: 'stem' }, [m.question.stem]));

      const renderFn = FEEDBACK_RENDERERS[m.question.type];
      const body = renderFn
        ? renderFn(m.question, m.response, { rationales: m.rationales, reference: m.reference })
        : el('p', {}, ['No rationale available for this item type.']);
      wrap.appendChild(body);

      if (m.reference) {
        wrap.appendChild(el('p', { class: 'reference' }, [`Reference: ${m.reference}`]));
      }
      missedList.appendChild(wrap);
    });
    root.appendChild(missedList);
  }

  const homeBtn = el('button', { type: 'button', class: 'start-btn' }, ['Start another session']);
  homeBtn.addEventListener('click', () => navigate('#/'));
  root.appendChild(homeBtn);
}
