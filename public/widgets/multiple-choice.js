// multiple_choice widget: four radio-style options, shuffled for display,
// keyboard 1-4 selects. getResponse() always reports the AUTHORED option
// index, never the on-screen position -- see shuffleIndexed in lib/dom.js.
//
// "Enter submits" is handled for free: the widget lives inside a <form> in
// quiz.js, and pressing Enter while a radio input is focused triggers the
// form's native submit event. No widget-side code needed for that part.

import { el, shuffleIndexed } from '../lib/dom.js';

export function render(question, container) {
  const listeners = [];
  let selected = null; // authored option index, or null

  const shuffled = shuffleIndexed(question.options, question.id);
  const rows = []; // { authoredIndex, radio, row }

  function fireChange() {
    for (const cb of listeners) cb();
  }

  function select(authoredIndex) {
    selected = authoredIndex;
    for (const row of rows) {
      const isSelected = row.authoredIndex === authoredIndex;
      row.radio.checked = isSelected;
      row.row.classList.toggle('selected', isSelected);
    }
    fireChange();
  }

  const list = el('div', { class: 'option-list', role: 'radiogroup', 'aria-label': 'Answer options' });

  shuffled.forEach(({ item, index }, displayPos) => {
    const inputId = `mc-${question.id}-${displayPos}`;
    const radio = el('input', {
      type: 'radio',
      name: `mc-${question.id}`,
      id: inputId,
      onchange: () => select(index),
    });
    const row = el('div', { class: 'option-row' }, [
      radio,
      el('label', { for: inputId, class: 'option' }, [
        el('span', { class: 'option-key', 'aria-hidden': 'true' }, [String(displayPos + 1)]),
        el('span', { class: 'option-text' }, [item.text]),
      ]),
    ]);
    rows.push({ authoredIndex: index, radio, row });
    list.appendChild(row);
  });

  container.appendChild(list);

  // Number-key shortcuts (1-4). Attached at document level so the shortcut
  // works even before the user has clicked/tabbed into an option; guarded by
  // container.isConnected so a stale listener from a previous question (this
  // widget contract has no unmount hook) becomes a harmless no-op once its
  // container leaves the DOM.
  function keyHandler(e) {
    if (!container.isConnected) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const pos = Number(e.key) - 1;
    if (Number.isInteger(pos) && pos >= 0 && pos < shuffled.length) {
      select(shuffled[pos].index);
    }
  }
  document.addEventListener('keydown', keyHandler);

  return {
    getResponse() {
      return { choice: selected };
    },
    isComplete() {
      return selected !== null;
    },
    onChange(cb) {
      listeners.push(cb);
    },
  };
}
