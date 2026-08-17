// Reusable two-level heatmap: a top-level row per domain/knowledge-area,
// expandable to its job-tasks/subtopics. Used twice on the dashboard (exam
// axis, knowledge axis) with the same code, so the two heatmaps can never
// drift out of sync on the one rule that matters here: a cell backed by
// fewer than 5 attempts is never painted a colour on the accuracy scale.
// It renders visibly neutral -- grey means "unknown", never "average" -- per
// the insufficient-data rule in the Task 15/16 brief.

import { el } from './dom.js';

const MIN_SUFFICIENT = 5;

const BUCKETS = [
  { max: 0.5, cls: 'hm-poor' },
  { max: 0.7, cls: 'hm-fair' },
  { max: 0.85, cls: 'hm-good' },
  { max: 1.001, cls: 'hm-great' },
];

function bucketClass(accuracy) {
  for (const b of BUCKETS) {
    if (accuracy <= b.max) return b.cls;
  }
  return 'hm-great';
}

// A stat is "sufficient" only when the server said so (>= MIN_SUFFICIENT
// attempts within its accuracy window). Absence of any stat at all (a tag
// with zero attempts) is the same "unknown" case, not a special one.
function renderCell(stat) {
  const total = stat ? stat.total : 0;
  const sufficient = !!(stat && stat.sufficient);

  const classes = ['hm-cell'];
  classes.push(sufficient ? bucketClass(stat.accuracy) : 'hm-insufficient');

  const valueText = sufficient ? `${Math.round(stat.accuracy * 100)}%` : 'Not enough data';
  return el('div', { class: classes.join(' ') }, [
    el('span', { class: 'hm-value' }, [valueText]),
    el('span', { class: 'hm-count' }, [`n=${total}`]),
  ]);
}

// rows: [{ id, name, children?: [{ id, name }] }]
// statsByTag: Map<tagId, { accuracy, total, sufficient }>
export function renderHeatmap(container, { title, caption, rows, statsByTag }) {
  container.textContent = '';
  container.appendChild(el('h3', {}, [title]));
  if (caption) container.appendChild(el('p', { class: 'hint' }, [caption]));

  const list = el('div', { class: 'heatmap' });

  rows.forEach((row) => {
    const stat = statsByTag.get(row.id);
    const hasChildren = Array.isArray(row.children) && row.children.length > 0;

    const toggle = hasChildren
      ? el('button', {
          type: 'button',
          class: 'hm-toggle',
          'aria-expanded': 'false',
          'aria-label': `Expand ${row.name}`,
        }, ['▸'])
      : el('span', { class: 'hm-toggle-spacer', 'aria-hidden': 'true' }, ['']);

    const rowEl = el('div', { class: 'hm-row' }, [
      el('div', { class: 'hm-row-main' }, [
        toggle,
        el('span', { class: 'hm-label' }, [row.name]),
        renderCell(stat),
      ]),
    ]);

    if (hasChildren) {
      const childWrap = el('div', { class: 'hm-children' });
      childWrap.hidden = true;
      row.children.forEach((child) => {
        const childStat = statsByTag.get(child.id);
        childWrap.appendChild(
          el('div', { class: 'hm-row hm-child-row' }, [
            el('span', { class: 'hm-label' }, [child.name]),
            renderCell(childStat),
          ])
        );
      });
      rowEl.appendChild(childWrap);

      toggle.addEventListener('click', () => {
        const expanded = toggle.getAttribute('aria-expanded') === 'true';
        toggle.setAttribute('aria-expanded', String(!expanded));
        toggle.textContent = expanded ? '▸' : '▾';
        childWrap.hidden = expanded;
      });
    }

    list.appendChild(rowEl);
  });

  container.appendChild(list);
}

export { MIN_SUFFICIENT };
