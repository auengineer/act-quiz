// Browse view (#/browse): filter the bank by section, reporting category,
// knowledge area, item type, and difficulty; each row expands to the full
// question, every rationale, the reference, and the user's personal attempt
// history. This is a review surface, so -- unlike the quiz view -- the answer
// key is expected and GET /api/questions returns it deliberately.

import { el } from '../lib/dom.js';
import { api } from '../lib/api.js';

const ITEM_TYPES = [
  ['multiple_choice', 'Multiple choice'],
  ['multiple_response', 'Multiple response'],
  ['build_list', 'Build list'],
  ['drag_drop', 'Drag and drop'],
  ['options_table', 'Options table'],
];
const DIFFICULTIES = [['1', 'Easier'], ['2', 'Medium'], ['3', 'Harder']];

function keyRow({ text, rationale, correct, extra }) {
  const classes = ['rationale-row'];
  if (correct) classes.push('is-correct');
  return el('div', { class: classes.join(' ') }, [
    el('div', { class: 'rationale-row-head' }, [
      el('span', { class: 'rationale-text' }, [text]),
      el('div', { class: 'badge-row' }, [
        extra ? el('span', { class: 'rationale-extra' }, [extra]) : null,
        correct ? el('span', { class: 'badge badge-correct' }, ['✓ Correct']) : null,
      ]),
    ]),
    el('p', { class: 'rationale-body' }, [rationale]),
  ]);
}

function renderAnswerKey(q) {
  const wrap = el('div', { class: 'rationale-list' });
  switch (q.type) {
    case 'multiple_choice':
    case 'multiple_response':
      (q.options || []).forEach((o) => {
        wrap.appendChild(keyRow({ text: o.text, rationale: o.rationale, correct: o.correct === true }));
      });
      break;
    case 'build_list': {
      wrap.appendChild(el('h4', {}, ['Correct order']));
      const ol = el('ol', { class: 'feedback-order' });
      (q.steps || []).forEach((s) => ol.appendChild(el('li', {}, [s.text])));
      wrap.appendChild(ol);
      if (q.rationale) wrap.appendChild(el('p', { class: 'rationale-body' }, [q.rationale]));
      break;
    }
    case 'drag_drop': {
      const catLabel = new Map((q.categories || []).map((c) => [c.id, c.label]));
      (q.items || []).forEach((i) => {
        wrap.appendChild(
          keyRow({ text: i.text, rationale: i.rationale, correct: true, extra: `Category: ${catLabel.get(i.category) || i.category}` })
        );
      });
      break;
    }
    case 'options_table': {
      const colLabel = new Map((q.columns || []).map((c) => [c.id, c.label]));
      (q.rows || []).forEach((r) => {
        wrap.appendChild(
          keyRow({ text: r.text, rationale: r.rationale, correct: true, extra: `Answer: ${colLabel.get(r.answer) || r.answer}` })
        );
      });
      break;
    }
    default:
      wrap.appendChild(el('p', {}, [`No rationale renderer for item type "${q.type}".`]));
  }
  return wrap;
}

function renderHistory(history) {
  if (!history || history.length === 0) {
    return el('p', { class: 'hint' }, ['You have not answered this question yet.']);
  }
  const list = el('ul', { class: 'history-list' });
  history.forEach((h) => {
    const when = new Date(h.answeredAt).toLocaleString();
    const outcome = h.correct ? 'Correct' : 'Incorrect';
    const conf = h.confidence === 'sure' ? 'confident' : 'unsure';
    list.appendChild(
      el('li', {}, [`${when} — ${outcome}, ${conf} (session #${h.sessionId}, ${Math.round(h.elapsedMs / 1000)}s)`])
    );
  });
  return list;
}

function renderRow(q) {
  const row = el('div', { class: 'browse-row' });
  const toggleBtn = el('button', {
    type: 'button', class: 'browse-toggle', 'aria-expanded': 'false',
  }, ['▸ ', q.stem.split('\n')[0]]);
  const meta = el('span', { class: 'browse-meta' }, [`${q.domain} · ${q.type}`]);
  const head = el('div', { class: 'browse-row-head' }, [toggleBtn, meta]);
  row.appendChild(head);

  const detail = el('div', { class: 'browse-detail' });
  detail.hidden = true;
  row.appendChild(detail);

  let built = false;
  toggleBtn.addEventListener('click', () => {
    const expanded = toggleBtn.getAttribute('aria-expanded') === 'true';
    toggleBtn.setAttribute('aria-expanded', String(!expanded));
    detail.hidden = expanded;
    if (!built) {
      built = true;
      detail.appendChild(el('p', { class: 'stem' }, [q.stem]));
      detail.appendChild(renderAnswerKey(q));
      if (q.reference) detail.appendChild(el('p', { class: 'reference' }, [`Reference: ${q.reference}`]));
      detail.appendChild(el('h4', {}, ['Your attempt history']));
      detail.appendChild(renderHistory(q.history));
    }
  });

  return row;
}

function optionSelect(id, labelText, opts) {
  const select = el('select', { id }, [
    el('option', { value: '' }, ['All']),
    ...opts.map(([value, text]) => el('option', { value }, [text])),
  ]);
  return { label: el('label', { for: id }, [labelText]), select };
}

export async function renderBrowse(root) {
  root.appendChild(el('h1', {}, ['Browse questions']));

  const status = el('p', { class: 'status' }, ['Loading catalog…']);
  root.appendChild(status);

  let catalog;
  try {
    catalog = await api.getCatalog();
  } catch {
    return;
  }
  status.remove();

  const filters = {};
  const domainOpt = optionSelect('browse-domain', 'Section', catalog.domains.map((d) => [d.id, d.name]));
  // Reporting-category names are full sentences in the catalog (they are
  // ACT's own wording, kept verbatim). Truncating them to the first clause
  // keeps the <select> usable without editing the catalog into something
  // that no longer matches the published category descriptions.
  const jobTasks = catalog.domains.flatMap((d) =>
    d.jobTasks.map((t) => [t.id, `${d.name} — ${t.name.split(' — ')[0]}`])
  );
  const jobTaskOpt = optionSelect('browse-job-task', 'Reporting category', jobTasks);
  // Both catalog levels are offered, subtopics indented under their area, so
  // a filter can be as broad as "Geometry" or as narrow as "Circles".
  const knowledgeOptions = catalog.knowledge.flatMap((a) => [
    [a.id, a.name],
    ...(a.subtopics || []).map((s) => [s.id, `    ${s.name}`]),
  ]);
  const knowledgeOpt = optionSelect('browse-knowledge', 'Knowledge area', knowledgeOptions);
  const typeOpt = optionSelect('browse-type', 'Item type', ITEM_TYPES);
  const difficultyOpt = optionSelect('browse-difficulty', 'Difficulty', DIFFICULTIES);

  const form = el('form', { class: 'browse-filters' }, [
    el('div', { class: 'settings-field' }, [domainOpt.label, domainOpt.select]),
    el('div', { class: 'settings-field' }, [jobTaskOpt.label, jobTaskOpt.select]),
    el('div', { class: 'settings-field' }, [knowledgeOpt.label, knowledgeOpt.select]),
    el('div', { class: 'settings-field' }, [typeOpt.label, typeOpt.select]),
    el('div', { class: 'settings-field' }, [difficultyOpt.label, difficultyOpt.select]),
  ]);
  root.appendChild(form);

  const resultStatus = el('p', { class: 'status' }, ['']);
  const resultsHost = el('div', { class: 'browse-results' });
  root.appendChild(resultStatus);
  root.appendChild(resultsHost);

  const fields = [
    ['domain', domainOpt.select],
    ['job_task', jobTaskOpt.select],
    ['knowledge', knowledgeOpt.select],
    ['type', typeOpt.select],
    ['difficulty', difficultyOpt.select],
  ];

  async function refresh() {
    fields.forEach(([key, select]) => {
      if (select.value) filters[key] = select.value; else delete filters[key];
    });
    resultStatus.textContent = 'Loading…';
    resultsHost.textContent = '';
    let data;
    try {
      data = await api.getQuestions(filters);
    } catch {
      resultStatus.textContent = '';
      return;
    }
    if (data.questions.length === 0) {
      resultStatus.textContent = 'No questions match these filters.';
      return;
    }
    resultStatus.textContent = `${data.questions.length} question(s).`;
    data.questions.forEach((q) => resultsHost.appendChild(renderRow(q)));
  }

  fields.forEach(([, select]) => select.addEventListener('change', refresh));

  await refresh();
}
