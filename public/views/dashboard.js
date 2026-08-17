// Dashboard view (#/dashboard, and also the app's landing page once at
// least one session has finished -- see app.js's bootstrap()).
//
// Six components: two heatmaps, the confidence-quadrant panel (misconception
// count is the headline), the estimated 1-36 score, the trend chart, weakest
// five topics, and coverage. The insufficient-data rule is load-bearing here,
// not cosmetic: a section score only ever renders a number once that section
// clears 5 attempts and the composite only once every section has; heatmap
// cells under 5 attempts are handled entirely inside lib/heatmap.js; the
// weakest list says so plainly when the server has excluded everything as
// insufficient.

import { el } from '../lib/dom.js';
import { api } from '../lib/api.js';
import { renderHeatmap } from '../lib/heatmap.js';
import { loadSettings } from './settings.js';
import { icon } from '../lib/icons.js';

const AXIS_LABELS = { exam: 'Exam domain/job task', knowledge: 'Knowledge area' };

function buildCatalogIndex(catalog) {
  const domainNames = new Map();
  const jobTaskNames = new Map();
  const knowledgeNames = new Map();
  const subtopicNames = new Map();
  const domainIdSet = new Set();

  catalog.domains.forEach((d) => {
    domainNames.set(d.id, d.name);
    domainIdSet.add(d.id);
    (d.jobTasks || []).forEach((t) => jobTaskNames.set(t.id, t.name));
  });
  catalog.knowledge.forEach((a) => {
    knowledgeNames.set(a.id, a.name);
    (a.subtopics || []).forEach((s) => subtopicNames.set(s.id, s.name));
  });

  return { domainNames, jobTaskNames, knowledgeNames, subtopicNames, domainIdSet };
}

function labelForTag(idx, axis, tag) {
  if (axis === 'knowledge') return idx.knowledgeNames.get(tag) || idx.subtopicNames.get(tag) || tag;
  return idx.domainNames.get(tag) || idx.jobTaskNames.get(tag) || tag;
}

async function startDrill(questionIds, navigate, appState) {
  if (!questionIds.length) return;
  try {
    const session = await api.drillSession(questionIds);
    appState.session = session;
    appState.summary = null;
    navigate('#/quiz');
  } catch {
    // failure banner already shown by lib/api.js
  }
}

async function startTagDrill(entry, catalogIndex, navigate, appState) {
  const filters = {};
  if (entry.axis === 'knowledge') {
    filters.knowledge = entry.tag;
  } else if (catalogIndex.domainIdSet.has(entry.tag)) {
    filters.domain = entry.tag;
  } else {
    filters.job_task = entry.tag;
  }
  try {
    const count = loadSettings().defaultLength;
    const session = await api.createSession({ mode: 'targeted', count, filters });
    appState.session = session;
    appState.summary = null;
    navigate('#/quiz');
  } catch {
    // failure banner already shown by lib/api.js
  }
}

// -- The confidence matrix ------------------------------------------------
//
// The signature element. Four numbers the app already tracked as a flat
// list of "quadrant" counts are actually a 2x2 of correctness x confidence,
// and rendering that shape -- not a row of stat cards -- teaches what the
// numbers mean without a paragraph of explanation. The misconception cell
// (confident AND wrong) is the one alarm colour in the whole interface;
// every other cell, including the other three quadrants, stays deliberately
// quiet so it reads as the loudest thing on the page.
//
// Count-up animates the four numbers from 0 on first paint (skipped
// entirely under prefers-reduced-motion, per the brief's motion budget).

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function animateCount(node, target, duration = 700) {
  if (target <= 0 || prefersReducedMotion()) {
    node.textContent = String(target);
    return;
  }
  const start = performance.now();
  function tick(now) {
    const progress = Math.min(1, (now - start) / duration);
    // ease-out cubic -- quick climb, settles instead of overshooting.
    const eased = 1 - Math.pow(1 - progress, 3);
    node.textContent = String(Math.round(target * eased));
    if (progress < 1) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

function matrixCell({ key, label, count, iconName }) {
  const countEl = el('span', { class: 'cm-count' }, ['0']);
  const cell = el('div', { class: `cm-cell cm-${key}` }, [
    el('div', { class: 'cm-cell-head' }, [
      iconName ? icon(iconName, { size: 16, className: 'cm-cell-icon' }) : null,
    ].filter(Boolean)),
    countEl,
    el('span', { class: 'cm-cell-label' }, [label]),
  ]);
  return { cell, countEl };
}

function renderConfidenceMatrix(container, quadrants, misconceptionQuestions, onDrill) {
  container.textContent = '';
  container.appendChild(el('h2', { class: 'section-heading' }, ['Confidence matrix']));
  container.appendChild(
    el('p', { class: 'hint cm-intro' }, [
      'Every answer you have given, sorted by whether you were right and whether you felt sure.',
    ])
  );

  const mastered = matrixCell({ key: 'mastered', label: 'Mastered', count: quadrants.mastered || 0 });
  const misconception = matrixCell({
    key: 'misconception', label: 'Misconception', count: quadrants.misconception || 0, iconName: 'alert',
  });
  const fragile = matrixCell({ key: 'fragile', label: 'Fragile', count: quadrants.fragile || 0 });
  const knownGap = matrixCell({ key: 'known-gap', label: 'Known gap', count: quadrants['known-gap'] || 0 });

  // DOM order == visual reading order (top-left to bottom-right), so this
  // needs no CSS grid-area juggling: corner, then the two column axis
  // labels, then each row's axis label followed by its two cells.
  const grid = el(
    'div',
    { class: 'cm-grid', role: 'group', 'aria-label': 'Confidence matrix: rows are how confident you felt, columns are whether you were correct' },
    [
      el('div', { class: 'cm-corner', 'aria-hidden': 'true' }, []),
      el('div', { class: 'cm-axis cm-axis-col' }, ['Answered correctly']),
      el('div', { class: 'cm-axis cm-axis-col' }, ['Answered wrong']),
      el('div', { class: 'cm-axis cm-axis-row' }, ['Was confident']),
      mastered.cell,
      misconception.cell,
      el('div', { class: 'cm-axis cm-axis-row' }, ["Wasn't sure"]),
      fragile.cell,
      knownGap.cell,
    ]
  );
  container.appendChild(grid);

  animateCount(mastered.countEl, quadrants.mastered || 0);
  animateCount(misconception.countEl, quadrants.misconception || 0);
  animateCount(fragile.countEl, quadrants.fragile || 0);
  animateCount(knownGap.countEl, quadrants['known-gap'] || 0);

  container.appendChild(
    el('p', { class: 'cm-caption' }, [
      "Answered confidently, but wrong — the errors you can't feel.",
    ])
  );

  // The cell above counts *answers* (every attempt that landed in this
  // quadrant), consistent with the other three cells. The drill link
  // operates on *distinct questions* (each question's most recent attempt,
  // per the misconceptionQuestions definition above) -- a different,
  // equally correct count that can legitimately differ from the cell's.
  // The label says so explicitly ("behind these") rather than implying it
  // drills the cell's own number, so seeing 12 in the cell and then
  // drilling 8 questions doesn't read as a bug. Phrasing works unchanged
  // when the two counts happen to match.
  const questionCount = misconceptionQuestions.length;
  const drillLabel = questionCount > 0
    ? `Drill the ${questionCount} question${questionCount === 1 ? '' : 's'} behind these`
    : 'No misconceptions to drill yet';
  const drillLink = el('button', { type: 'button', class: 'cm-drill-link misconception-drill-btn' }, [drillLabel]);
  drillLink.disabled = misconceptionQuestions.length === 0;
  drillLink.addEventListener('click', onDrill);
  container.appendChild(drillLink);
}

// -- Estimated score ------------------------------------------------
//
// Replaces the generic "readiness percentage" a score-scaled exam has no use
// for. A student preparing for the ACT thinks in the 1-36 scale and in per-
// section scores, not in percent correct, so that is what this shows.
//
// The honesty rules here are the same ones the rest of the dashboard follows,
// and they are not cosmetic: a section under the 5-attempt bar shows the word
// "—" and its attempt count, never a number; the composite appears only once
// EVERY section has one. See src/scoring.js for why partial data produces no
// composite rather than an average of whatever happens to be available.

function sectionScoreCell(section) {
  const value = section.scale === null ? '—' : String(section.scale);
  const detail = section.scale === null
    ? `${section.total} of 5 attempts`
    : `${Math.round(section.percentCorrect * 100)}% over ${section.total}`;
  return el('div', { class: `score-section${section.scale === null ? ' is-insufficient' : ''}` }, [
    el('span', { class: 'score-section-name' }, [section.name]),
    el('span', { class: 'score-section-value' }, [value]),
    el('span', { class: 'score-section-detail' }, [detail]),
  ]);
}

function renderScores(container, scores) {
  container.textContent = '';
  container.appendChild(el('h2', {}, ['Estimated score']));

  if (scores.composite !== null) {
    container.appendChild(el('p', { class: 'composite-value' }, [String(scores.composite)]));
    container.appendChild(el('p', { class: 'composite-label hint' }, ['Estimated composite']));
  } else {
    container.appendChild(
      el('p', { class: 'composite-value composite-insufficient' }, ['—'])
    );
    container.appendChild(
      el('p', { class: 'hint' }, [
        `${scores.scoredSections} of ${scores.totalSections} sections have at least 5 attempts recorded. ` +
        'A composite needs every section to reach that bar before it will show a number.',
      ])
    );
  }

  container.appendChild(
    el('div', { class: 'score-sections' }, scores.sections.map(sectionScoreCell))
  );

  container.appendChild(
    el('p', { class: 'readiness-caption hint' }, [
      'Estimated from your recent accuracy in each section. The real ACT converts raw scores using a ' +
      'conversion table published with each individual test form, so this is an approximation of that ' +
      'scale — not an official ACT score, and not a prediction of what you would earn on test day.',
    ])
  );
}

// -- Trend ------------------------------------------------

function svgEl(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function renderTrend(container, trend) {
  container.textContent = '';
  container.appendChild(el('h2', {}, ['Accuracy trend']));

  const finished = (trend || []).filter((t) => t.total > 0);
  if (finished.length === 0) {
    container.appendChild(el('p', { class: 'hint' }, ['No completed sessions yet.']));
    return;
  }

  const w = 320;
  const h = 140;
  const pad = 26;
  const points = finished.map((t, i) => {
    const x = finished.length === 1 ? w / 2 : pad + (i / (finished.length - 1)) * (w - pad * 2);
    const acc = t.correct / t.total;
    const y = pad + (1 - acc) * (h - pad * 2);
    return { x, y, acc };
  });

  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, class: 'trend-chart', role: 'img' });
  svg.setAttribute(
    'aria-label',
    `Accuracy across ${finished.length} completed session(s); most recent ` +
    `${Math.round(points[points.length - 1].acc * 100)} percent.`
  );

  [0, 0.5, 1].forEach((frac) => {
    const y = pad + (1 - frac) * (h - pad * 2);
    svg.appendChild(svgEl('line', { x1: pad, x2: w - pad, y1: y, y2: y, class: 'trend-grid' }));
  });

  if (points.length > 1) {
    svg.appendChild(
      svgEl('polyline', { points: points.map((p) => `${p.x},${p.y}`).join(' '), class: 'trend-line' })
    );
  }
  points.forEach((p) => {
    svg.appendChild(svgEl('circle', { cx: p.x, cy: p.y, r: 3.5, class: 'trend-point' }));
  });

  container.appendChild(svg);
  container.appendChild(
    el('p', { class: 'hint' }, [`${finished.length} completed session(s) shown.`])
  );
  if (finished.length < 2) {
    container.appendChild(
      el('p', { class: 'hint' }, ['A trend line needs at least two completed sessions to show a direction.'])
    );
  }
}

// -- Weakest five topics ------------------------------------------------

function renderWeakest(container, weakest, catalogIndex, onDrill) {
  container.textContent = '';
  container.appendChild(el('h2', {}, ['Weakest five topics']));

  if (!weakest || weakest.length === 0) {
    container.appendChild(
      el('p', { class: 'hint' }, ['Not enough data yet to identify weak areas — answer more questions.'])
    );
    return;
  }

  const list = el('ul', { class: 'weakest-list' });
  weakest.forEach((w) => {
    const label = labelForTag(catalogIndex, w.axis, w.tag);
    const pct = Math.round(w.accuracy * 100);
    const btn = el('button', { type: 'button', class: 'drill-btn' }, ['Drill this topic']);
    btn.addEventListener('click', () => onDrill(w));
    list.appendChild(
      el('li', { class: 'weakest-item' }, [
        el('div', { class: 'weakest-info' }, [
          el('span', { class: 'weakest-label' }, [`${label} (${AXIS_LABELS[w.axis] || w.axis})`]),
          el('span', { class: 'weakest-stat' }, [`${pct}% accuracy over ${w.total} attempts`]),
        ]),
        btn,
      ])
    );
  });
  container.appendChild(list);
}

// -- Coverage ------------------------------------------------

function renderCoverage(container, coverage) {
  container.textContent = '';
  container.appendChild(el('h2', {}, ['Coverage']));
  const pct = Math.round(coverage.fraction * 100);
  container.appendChild(
    el('p', {}, [`${coverage.seen} of ${coverage.total} questions in the bank attempted at least once (${pct}%).`])
  );
}

// -- Main view ------------------------------------------------

export async function renderDashboard(root, ctx) {
  const { navigate, appState } = ctx;

  root.appendChild(el('h1', {}, ['Dashboard']));
  const status = el('p', { class: 'status' }, ['Loading your stats…']);
  root.appendChild(status);

  // The accuracy-window control (Settings) is now server-backed (GET
  // /api/settings), same place createSession reads it from for scheduler
  // weakness scoring -- so the heatmap and the scheduler agree on one
  // source of truth instead of a client-only copy.
  let overview, examAxis, knowledgeAxis, catalog, allQuestions, serverSettings;
  try {
    [overview, catalog, allQuestions, serverSettings] = await Promise.all([
      api.getStatsOverview(),
      api.getCatalog(),
      api.getQuestions({}),
      api.getSettings(),
    ]);
    // Both axes must be fetched with the same saved window as the
    // knowledge heatmap, readiness, and weakest -- otherwise this heatmap
    // and the others are computed on different sample sizes without any
    // indication of that on screen (see fix wave item 1).
    [examAxis, knowledgeAxis] = await Promise.all([
      api.getStatsAxis('exam', { window: serverSettings.window }),
      api.getStatsAxis('knowledge', { window: serverSettings.window }),
    ]);
  } catch {
    return; // failure banner already shown by lib/api.js
  }
  status.remove();

  const catalogIndex = buildCatalogIndex(catalog);
  const examStats = new Map(examAxis.tags.map((t) => [t.tag, t]));
  const knowledgeStats = new Map(knowledgeAxis.tags.map((t) => [t.tag, t]));

  // A question is a "current misconception" if the user's most recent
  // attempt on it was confident and wrong -- the same definition
  // question_state.last_was_misconception uses server-side (see
  // src/leitner.js's nextState), just computed here from the per-question
  // history that GET /api/questions already returns in chronological order.
  const misconceptionQuestions = (allQuestions.questions || []).filter((q) => {
    const history = q.history || [];
    if (history.length === 0) return false;
    const last = history[history.length - 1];
    return last.correct === false && last.confidence === 'sure';
  });

  // 1. The confidence matrix leads the dashboard -- the signature element,
  // see renderConfidenceMatrix above.
  const matrixHost = el('div', { class: 'panel confidence-matrix-panel' });
  root.appendChild(matrixHost);
  renderConfidenceMatrix(matrixHost, overview.quadrants, misconceptionQuestions, () =>
    startDrill(misconceptionQuestions.map((q) => q.id), navigate, appState)
  );

  // 2. Estimated 1-36 score
  const scoreHost = el('div', { class: 'panel score-panel' });
  root.appendChild(scoreHost);
  renderScores(scoreHost, overview.scores);

  // 3. Heatmaps
  const heatmapsWrap = el('div', { class: 'heatmaps-wrap' });
  const examHost = el('div', { class: 'heatmap-host' });
  const knowledgeHost = el('div', { class: 'heatmap-host' });
  heatmapsWrap.appendChild(examHost);
  heatmapsWrap.appendChild(knowledgeHost);
  root.appendChild(heatmapsWrap);

  renderHeatmap(examHost, {
    title: 'Exam sections',
    caption: 'Each section broken down by the reporting categories ACT scores it against.',
    rows: catalog.domains.map((d) => ({
      id: d.id, name: d.name, children: (d.jobTasks || []).map((t) => ({ id: t.id, name: t.name })),
    })),
    statsByTag: examStats,
  });
  renderHeatmap(knowledgeHost, {
    title: 'Knowledge areas',
    caption: 'What the questions are about, independent of how ACT scores them. Questions are tagged ' +
      'at both levels, so the subtopic cells fill in as you work.',
    rows: catalog.knowledge.map((a) => ({
      id: a.id, name: a.name, children: (a.subtopics || []).map((s) => ({ id: s.id, name: s.name })),
    })),
    statsByTag: knowledgeStats,
  });

  // 4. Weakest five topics
  const weakestHost = el('div', { class: 'panel' });
  root.appendChild(weakestHost);
  renderWeakest(weakestHost, overview.weakest, catalogIndex, (w) =>
    startTagDrill(w, catalogIndex, navigate, appState)
  );

  // 5. Trend
  const trendHost = el('div', { class: 'panel' });
  root.appendChild(trendHost);
  renderTrend(trendHost, overview.trend);

  // 6. Coverage
  const coverageHost = el('div', { class: 'panel' });
  root.appendChild(coverageHost);
  renderCoverage(coverageHost, overview.coverage);
}
