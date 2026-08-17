// multiple_response widget: checkboxes, shuffled for display. isComplete()
// requires at least two selections -- that is the most we can enforce
// without knowing the real answer count, which is redacted until after
// submit. Deliberately does NOT block submission when the checked count
// looks "wrong" (e.g. only one, or all of them): the real exam gives no such
// help, and blocking would teach a habit the exam does not support.

import { el, shuffleIndexed } from '../lib/dom.js';

export function render(question, container) {
  const listeners = [];
  const selected = new Set(); // authored option indices

  const shuffled = shuffleIndexed(question.options, question.id);

  function fireChange() {
    for (const cb of listeners) cb();
  }

  const hint = el('p', { class: 'hint' }, ['Select 2 or 3.']);
  const list = el('div', { class: 'option-list', role: 'group', 'aria-label': 'Answer options' });

  shuffled.forEach(({ item, index }, displayPos) => {
    const inputId = `mr-${question.id}-${displayPos}`;
    const checkbox = el('input', {
      type: 'checkbox',
      id: inputId,
      onchange: (e) => {
        if (e.target.checked) selected.add(index);
        else selected.delete(index);
        e.target.closest('.option-row')?.classList.toggle('selected', e.target.checked);
        fireChange();
      },
    });
    const row = el('div', { class: 'option-row' }, [
      checkbox,
      el('label', { for: inputId, class: 'option' }, [el('span', { class: 'option-text' }, [item.text])]),
    ]);
    list.appendChild(row);
  });

  container.appendChild(hint);
  container.appendChild(list);

  return {
    getResponse() {
      return { choices: [...selected] };
    },
    isComplete() {
      return selected.size >= 2;
    },
    onChange(cb) {
      listeners.push(cb);
    },
  };
}
