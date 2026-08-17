// options_table widget: rows down, columns across, one radio per row. Rows
// are shuffled for display. On viewports under 600px the table collapses to
// stacked cards -- purely via CSS (styles.css uses the `data-label`
// attribute set on each cell plus a media query), so there is no
// viewport-detection logic in this widget.
//
// getResponse() reports { authoredRowIndex: columnId }. isComplete() is true
// once every row has an answer.

import { el, shuffleIndexed } from '../lib/dom.js';

export function render(question, container) {
  const listeners = [];
  const columns = question.columns;
  const shuffledRows = shuffleIndexed(question.rows, question.id); // [{item, index}]
  const answers = new Map(); // authoredRowIndex -> columnId

  function fireChange() {
    for (const cb of listeners) cb();
  }

  const table = el('table', { class: 'options-table' });
  const headRow = el('tr', {}, [
    el('th', { class: 'row-head-col', scope: 'col' }, ['']),
    ...columns.map((c) => el('th', { scope: 'col' }, [c.label])),
  ]);
  table.appendChild(el('thead', {}, [headRow]));

  const tbody = el('tbody');

  shuffledRows.forEach(({ item, index }, displayPos) => {
    const groupName = `ot-${question.id}-${displayPos}`;
    const cells = columns.map((col) => {
      const inputId = `${groupName}-${col.id}`;
      const radio = el('input', {
        type: 'radio',
        name: groupName,
        id: inputId,
        'aria-label': `${item.text} — ${col.label}`,
        onchange: () => {
          answers.set(index, col.id);
          fireChange();
        },
      });
      return el('td', { 'data-label': col.label, class: 'ot-cell' }, [radio]);
    });

    const row = el('tr', {}, [
      el('th', { scope: 'row', class: 'row-label' }, [item.text]),
      ...cells,
    ]);
    tbody.appendChild(row);
  });

  table.appendChild(tbody);
  container.appendChild(table);

  return {
    getResponse() {
      const answersOut = {};
      for (const [rowIndex, columnId] of answers) {
        answersOut[rowIndex] = columnId;
      }
      return { answers: answersOut };
    },
    isComplete() {
      return answers.size === question.rows.length;
    },
    onChange(cb) {
      listeners.push(cb);
    },
  };
}
