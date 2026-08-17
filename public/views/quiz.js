// Quiz view (#/quiz): drives one full session -- fetch next question, mount
// the widget for its type, prompt for confidence before sending the answer,
// reveal every rationale (skipped entirely in mock mode, where feedback is
// null), then advance. On 204 from `next`, finishes the session and routes
// to #/summary/:id.
//
// This file intentionally contains no grading logic of its own: it only
// collects a response object from a widget and hands it to the server. The
// only "decisions" here are UI sequencing (which phase to show next), never
// correctness.

import { el, shuffleIndexed } from '../lib/dom.js';
import { api } from '../lib/api.js';
import * as multipleChoice from '../widgets/multiple-choice.js';
import * as multipleResponse from '../widgets/multiple-response.js';
import * as buildList from '../widgets/build-list.js';
import * as dragDrop from '../widgets/drag-drop.js';
import * as optionsTable from '../widgets/options-table.js';

const WIDGETS = {
  multiple_choice: multipleChoice,
  multiple_response: multipleResponse,
  build_list: buildList,
  drag_drop: dragDrop,
  options_table: optionsTable,
};

// ---------------------------------------------------------------------------
// Reveal-phase rendering: one function per item type, all reusing the same
// seeded shuffle the question used at render time so the reveal order
// matches what the user actually saw (feedback.rationales comes back in
// AUTHORED order from the server; shuffleIndexed with the same question id
// and the same array length reproduces the identical permutation).
// ---------------------------------------------------------------------------

function pickRow({ text, rationale, isUserChoice, isCorrectAnswer }) {
  const badges = [];
  if (isCorrectAnswer) {
    badges.push(el('span', { class: 'badge badge-correct' }, ['✓ Correct answer']));
  }
  if (isUserChoice && !isCorrectAnswer) {
    badges.push(el('span', { class: 'badge badge-wrong' }, ['✗ Your answer']));
  } else if (isUserChoice && isCorrectAnswer) {
    badges.push(el('span', { class: 'badge badge-your-correct' }, ['✓ Your answer']));
  }
  const classes = ['rationale-row'];
  if (isCorrectAnswer) classes.push('is-correct');
  if (isUserChoice && !isCorrectAnswer) classes.push('is-wrong-pick');
  return el('div', { class: classes.join(' ') }, [
    el('div', { class: 'rationale-row-head' }, [
      el('span', { class: 'rationale-text' }, [text]),
      el('div', { class: 'badge-row' }, badges),
    ]),
    el('p', { class: 'rationale-body' }, [rationale]),
  ]);
}

function assignmentRow({ text, rationale, isCorrect, correctLabel, userLabel }) {
  const badge = el('span', { class: `badge ${isCorrect ? 'badge-your-correct' : 'badge-wrong'}` }, [
    isCorrect ? '✓ Correct' : '✗ Incorrect',
  ]);
  const detail = isCorrect
    ? `Correct: ${correctLabel}`
    : `Correct: ${correctLabel} — you chose: ${userLabel}`;
  const classes = ['rationale-row', isCorrect ? 'is-correct' : 'is-wrong-pick'];
  return el('div', { class: classes.join(' ') }, [
    el('div', { class: 'rationale-row-head' }, [
      el('span', { class: 'rationale-text' }, [text]),
      el('div', { class: 'badge-row' }, [el('span', { class: 'rationale-extra' }, [detail]), badge]),
    ]),
    el('p', { class: 'rationale-body' }, [rationale]),
  ]);
}

function renderMultipleChoiceFeedback(question, response, feedback) {
  const wrap = el('div', { class: 'rationale-list' });
  shuffleIndexed(feedback.rationales, question.id).forEach(({ item, index }) => {
    wrap.appendChild(
      pickRow({
        text: item.text,
        rationale: item.rationale,
        isUserChoice: response.choice === index,
        isCorrectAnswer: item.correct === true,
      })
    );
  });
  return wrap;
}

function renderMultipleResponseFeedback(question, response, feedback) {
  const chosen = Array.isArray(response.choices) ? response.choices : [];
  const wrap = el('div', { class: 'rationale-list' });
  shuffleIndexed(feedback.rationales, question.id).forEach(({ item, index }) => {
    wrap.appendChild(
      pickRow({
        text: item.text,
        rationale: item.rationale,
        isUserChoice: chosen.includes(index),
        isCorrectAnswer: item.correct === true,
      })
    );
  });
  return wrap;
}

function renderBuildListFeedback(question, response, feedback) {
  const wrap = el('div', { class: 'rationale-list build-feedback' });

  wrap.appendChild(el('h3', {}, ['Correct order']));
  const correctList = el('ol', { class: 'feedback-order correct-order' });
  question.steps.forEach((s) => correctList.appendChild(el('li', {}, [s.text])));
  wrap.appendChild(correctList);

  wrap.appendChild(el('h3', {}, ['Your order']));
  const userList = el('ol', { class: 'feedback-order user-order' });
  (response.order || []).forEach((authoredIndex) => {
    const step = question.steps[authoredIndex];
    userList.appendChild(el('li', {}, [step ? step.text : '(unrecognized step)']));
  });
  wrap.appendChild(userList);

  const rationaleText = feedback.rationales[0] && feedback.rationales[0].rationale;
  if (rationaleText) wrap.appendChild(el('p', { class: 'rationale-body' }, [rationaleText]));

  return wrap;
}

function renderDragDropFeedback(question, response, feedback) {
  const catLabel = new Map(question.categories.map((c) => [c.id, c.label]));
  const placements = response.placements || {};
  const wrap = el('div', { class: 'rationale-list' });
  shuffleIndexed(feedback.rationales, question.id).forEach(({ item, index }) => {
    const userCat = placements[index];
    const isCorrect = userCat === item.category;
    wrap.appendChild(
      assignmentRow({
        text: item.text,
        rationale: item.rationale,
        isCorrect,
        correctLabel: catLabel.get(item.category) || item.category,
        userLabel: catLabel.get(userCat) || userCat || '(not placed)',
      })
    );
  });
  return wrap;
}

function renderOptionsTableFeedback(question, response, feedback) {
  const colLabel = new Map(question.columns.map((c) => [c.id, c.label]));
  const answers = response.answers || {};
  const wrap = el('div', { class: 'rationale-list' });
  shuffleIndexed(feedback.rationales, question.id).forEach(({ item, index }) => {
    const userCol = answers[index];
    const isCorrect = userCol === item.answer;
    wrap.appendChild(
      assignmentRow({
        text: item.text,
        rationale: item.rationale,
        isCorrect,
        correctLabel: colLabel.get(item.answer) || item.answer,
        userLabel: colLabel.get(userCol) || userCol || '(no answer)',
      })
    );
  });
  return wrap;
}

// Exported so summary.js can reuse the exact same per-type rationale
// rendering for a session's missed-question list, rather than duplicating
// it: finishSession()'s `missed` entries carry the same
// { question (redacted), response, rationales, reference } shape that
// submitAnswer()'s live feedback does, so the same renderer works for both.
export const FEEDBACK_RENDERERS = {
  multiple_choice: renderMultipleChoiceFeedback,
  multiple_response: renderMultipleResponseFeedback,
  build_list: renderBuildListFeedback,
  drag_drop: renderDragDropFeedback,
  options_table: renderOptionsTableFeedback,
};

// ---------------------------------------------------------------------------
// Main view
// ---------------------------------------------------------------------------

// Real enhanced-ACT section timing, in the order the sections are
// administered. The mock draws its questions section-blocked in this same
// order (see src/blueprint.js), so walking these in order as the section
// changes gives an accurate per-section pace target.
//
// The TOTAL of these is the hard countdown. The per-section allowance is
// shown but NOT enforced: running past English's 35 minutes here eats into
// your Math time exactly as it would on test day, which is the pressure the
// simulation is meant to reproduce. Hard-stopping each section instead would
// need the server to track section boundaries and refuse late answers, which
// is a real change to the grading contract for a study tool where nobody is
// being scored but you.
const MOCK_SECTIONS = [
  { id: 'english', name: 'English', minutes: 35, questions: 50 },
  { id: 'math', name: 'Mathematics', minutes: 50, questions: 45 },
  { id: 'reading', name: 'Reading', minutes: 40, questions: 36 },
];
const MOCK_DURATION_MS = MOCK_SECTIONS.reduce((a, s) => a + s.minutes, 0) * 60 * 1000; // 125 min

function formatClock(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function renderQuiz(root, ctx) {
  const { navigate, appState } = ctx;
  const session = appState.session;
  const isMock = session.mode === 'mock';

  // Mock-mode extras: a persistent disclaimer banner, a 2-hour countdown
  // that survives a guard-triggered remount of this view (anchored in
  // appState, not a view-local variable -- see onHashChange below), and a
  // confirm-before-abandon guard on both a hard reload/close (beforeunload)
  // and a soft in-app navigation away from #/quiz (hashchange).
  let guardActive = isMock;
  let timerInterval = null;
  let timerEl = null;
  let sectionEl = null;
  // The section the user is currently in, tracked from each question's own
  // `domain` as it arrives (renderQuestion below). Held here rather than
  // derived from the question index because a mock built from a bank that ran
  // short in one section would make index-based section boundaries lie.
  let currentSectionId = null;

  if (isMock) {
    if (appState.mockSessionId !== session.id || !appState.mockDeadline) {
      appState.mockDeadline = Date.now() + MOCK_DURATION_MS;
      appState.mockSessionId = session.id;
    }

    root.appendChild(
      el('div', { class: 'mock-banner', role: 'note' }, [
        'Simulation only. This is a fixed-form practice test, not a real ACT, and your result here does ' +
        'not predict your score on test day.',
      ])
    );
    sectionEl = el('div', { class: 'mock-section', 'aria-live': 'polite' }, ['']);
    timerEl = el('div', { class: 'mock-timer', 'aria-live': 'polite' }, ['']);
    root.appendChild(sectionEl);
    root.appendChild(timerEl);

    updateTimer();
    timerInterval = setInterval(updateTimer, 1000);
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('hashchange', onHashChange);
  }

  // Shows which section you are in and how much of the whole 125 minutes
  // *should* be left by the time you finish it. Compared against the single
  // real countdown, that turns an abstract "you have 41 minutes" into the
  // actionable "you are 6 minutes behind pace going into Reading".
  function updateSectionPace() {
    if (!sectionEl) return;
    const idx = MOCK_SECTIONS.findIndex((s) => s.id === currentSectionId);
    if (idx === -1) {
      sectionEl.textContent = '';
      return;
    }
    const section = MOCK_SECTIONS[idx];
    // Time that should remain on the total clock when this section ends.
    const budgetAfterMs = MOCK_SECTIONS.slice(idx + 1)
      .reduce((a, s) => a + s.minutes, 0) * 60 * 1000;
    const remaining = appState.mockDeadline - Date.now();
    const drift = remaining - budgetAfterMs;
    const pace = drift >= 0
      ? `${formatClock(drift)} left for this section at ACT pace`
      : `${formatClock(-drift)} behind ACT pace`;
    sectionEl.textContent =
      `${section.name} — ${section.questions} questions, ${section.minutes} minutes on the real test. ${pace}.`;
    sectionEl.classList.toggle('is-behind', drift < 0);
  }

  const shell = el('div', { class: 'quiz-shell' });
  root.appendChild(shell);

  loadNext();

  function updateTimer() {
    const remaining = appState.mockDeadline - Date.now();
    if (remaining <= 0) {
      timerEl.textContent = 'Time expired -- submitting your exam…';
      if (sectionEl) sectionEl.textContent = '';
      clearInterval(timerInterval);
      timeExpired();
      return;
    }
    timerEl.textContent = `Time remaining: ${formatClock(remaining)}`;
    updateSectionPace();
  }

  async function timeExpired() {
    disableGuard();
    let summary;
    try {
      summary = await api.finish(session.id);
    } catch {
      return;
    }
    appState.summary = { sessionId: session.id, data: summary };
    appState.mockDeadline = null;
    navigate(`#/summary/${session.id}`);
  }

  function disableGuard() {
    guardActive = false;
    window.removeEventListener('beforeunload', onBeforeUnload);
    window.removeEventListener('hashchange', onHashChange);
    if (timerInterval) clearInterval(timerInterval);
  }

  function onBeforeUnload(e) {
    if (!guardActive) return;
    e.preventDefault();
    e.returnValue = '';
  }

  // Fires AFTER app.js's own hashchange listener has already re-rendered
  // the new view (that listener was registered first, at page load, so it
  // always runs first). If the user declines to abandon, this reverts the
  // hash back to #/quiz, which fires router() again and remounts this view
  // fresh -- the server-side session state is untouched either way, so
  // resuming just re-fetches the current question via loadNext().
  function onHashChange() {
    if (!guardActive) return;
    if (window.location.hash === '#/quiz') return;
    const ok = window.confirm(
      'Abandon this mock exam in progress? The timer keeps running and this attempt will not be finished.'
    );
    if (ok) {
      disableGuard();
    } else {
      window.removeEventListener('hashchange', onHashChange);
      window.location.hash = '#/quiz';
    }
  }

  async function loadNext() {
    shell.textContent = '';
    shell.appendChild(el('p', { class: 'status' }, ['Loading next question…']));
    let result;
    try {
      result = await api.next(session.id);
    } catch {
      return; // banner already shown
    }

    if (result === null) {
      disableGuard();
      shell.textContent = '';
      shell.appendChild(el('p', { class: 'status' }, ['Finishing session…']));
      let summary;
      try {
        summary = await api.finish(session.id);
      } catch {
        return;
      }
      appState.summary = { sessionId: session.id, data: summary };
      if (isMock) appState.mockDeadline = null;
      navigate(`#/summary/${session.id}`);
      return;
    }

    renderQuestion(result);
  }

  function renderQuestion({ question, index, total }) {
    shell.textContent = '';
    const startedAt = Date.now();

    if (isMock && question.domain !== currentSectionId) {
      currentSectionId = question.domain;
      updateSectionPace();
    }

    const progress = el('p', { class: 'progress' }, [`Question ${index + 1} of ${total}`]);
    const stem = el('p', { class: 'stem' }, [question.stem]);

    const flagStatus = el('span', { class: 'flag-status', 'aria-live': 'polite' }, ['']);
    const flagBtn = el('button', { type: 'button', class: 'flag-btn' }, ['Flag this question']);
    flagBtn.addEventListener('click', async () => {
      const reason = window.prompt('Why are you flagging this question? (optional)');
      if (reason === null) return; // user cancelled
      try {
        await api.flag({ questionId: question.id, reason: reason.trim() === '' ? null : reason.trim() });
        flagStatus.textContent = 'Flagged. Thank you.';
      } catch {
        // failure banner already shown by lib/api.js
      }
    });

    const bodyHost = el('div', { class: 'body-host' });

    shell.appendChild(progress);
    shell.appendChild(stem);
    shell.appendChild(el('div', { class: 'flag-row' }, [flagBtn, flagStatus]));
    shell.appendChild(bodyHost);

    showWidgetPhase();

    function showWidgetPhase() {
      bodyHost.textContent = '';

      const widgetHost = el('div', { class: 'widget-host' });
      const widgetModule = WIDGETS[question.type];
      if (!widgetModule) {
        bodyHost.appendChild(
          el('p', { class: 'form-error' }, [`Unsupported question type: ${question.type}`])
        );
        return;
      }
      const widget = widgetModule.render(question, widgetHost);

      const submitBtn = el('button', { type: 'submit', class: 'submit-btn' }, ['Submit answer']);
      submitBtn.disabled = !widget.isComplete();
      widget.onChange(() => {
        submitBtn.disabled = !widget.isComplete();
      });

      const actionBar = el('div', { class: 'quiz-actionbar' }, [submitBtn]);
      const form = el('form', { class: 'quiz-form' }, [widgetHost, actionBar]);
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!widget.isComplete()) return;
        const response = widget.getResponse();
        const elapsedMs = Date.now() - startedAt;
        showConfidencePhase(response, elapsedMs);
      });

      bodyHost.appendChild(form);
    }

    function showConfidencePhase(response, elapsedMs) {
      bodyHost.textContent = '';

      const confidentBtn = el('button', { type: 'button', class: 'confident-btn' }, ['I was confident']);
      const unsureBtn = el('button', { type: 'button', class: 'unsure-btn' }, ["I wasn't sure"]);
      confidentBtn.addEventListener('click', () => doSubmit('sure'));
      unsureBtn.addEventListener('click', () => doSubmit('unsure'));

      bodyHost.appendChild(
        el('div', { class: 'confidence-prompt', role: 'group', 'aria-label': 'How confident were you?' }, [
          el('p', {}, ['How confident were you in your answer?']),
        ])
      );
      bodyHost.appendChild(
        el('div', { class: 'quiz-actionbar confidence-buttons' }, [confidentBtn, unsureBtn])
      );

      async function doSubmit(confidence) {
        bodyHost.textContent = '';
        bodyHost.appendChild(el('p', { class: 'status' }, ['Submitting…']));

        let result;
        try {
          result = await api.answer(session.id, {
            questionId: question.id,
            response,
            confidence,
            elapsedMs,
          });
        } catch {
          return;
        }

        if (result.feedback === null) {
          // Mock mode: no reveal, straight to the next question.
          await loadNext();
          return;
        }

        showRevealPhase(response, result);
      }
    }

    function showRevealPhase(response, { correct, feedback }) {
      bodyHost.textContent = '';

      const banner = el('div', { class: `reveal-banner ${correct ? 'correct' : 'incorrect'}` }, [
        el('span', { class: 'reveal-icon', 'aria-hidden': 'true' }, [correct ? '✓' : '✗']),
        el('span', { class: 'reveal-label' }, [correct ? 'Correct' : 'Incorrect']),
      ]);

      const renderFeedback = FEEDBACK_RENDERERS[question.type];
      const body = renderFeedback
        ? renderFeedback(question, response, feedback)
        : el('p', {}, ['No feedback available for this item type.']);

      const nextBtn = el('button', { type: 'button', class: 'next-btn' }, ['Next question']);
      nextBtn.addEventListener('click', () => loadNext());

      bodyHost.appendChild(banner);
      bodyHost.appendChild(body);
      if (feedback.reference) {
        bodyHost.appendChild(el('p', { class: 'reference' }, [`Reference: ${feedback.reference}`]));
      }
      bodyHost.appendChild(el('div', { class: 'quiz-actionbar' }, [nextBtn]));
    }
  }
}
