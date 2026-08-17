// build_list widget: steps shown in shuffled display order (the authored
// order IS the answer, so showing it unshuffled would hand the user the
// answer outright). Reorderable via up/down buttons AND drag -- up/down is
// required, not optional polish, because drag-only ordering is unusable on a
// phone and inaccessible by keyboard.
//
// getResponse() reports the user's chosen sequence as AUTHORED step indices.
// isComplete() is always true: every step starts placed, there is nothing to
// "complete."

import { el, shuffleIndexedNonIdentity } from '../lib/dom.js';

export function render(question, container) {
  const listeners = [];
  // Authored order IS the answer for this item type, so a plain seeded
  // shuffle isn't good enough: it is deterministic per question id, and an
  // identity result would permanently hand this question's answer to every
  // user. shuffleIndexedNonIdentity guarantees a non-identity order.
  const shuffled = shuffleIndexedNonIdentity(question.steps, question.id);
  let order = shuffled.map(({ index }) => index); // authored indices, current order
  let dragFromPos = null;

  function fireChange() {
    for (const cb of listeners) cb();
  }

  function stepText(authoredIndex) {
    return question.steps[authoredIndex].text;
  }

  function moveTo(fromPos, toPos) {
    if (fromPos === toPos || fromPos < 0 || toPos < 0 || toPos >= order.length) return;
    const [moved] = order.splice(fromPos, 1);
    order.splice(toPos, 0, moved);
    renderList();
    fireChange();
  }

  const list = el('ol', { class: 'build-list' });

  function renderList() {
    list.textContent = '';
    order.forEach((authoredIndex, pos) => {
      const upBtn = el(
        'button',
        {
          type: 'button',
          class: 'move-btn move-up',
          'aria-label': 'Move step up',
          disabled: pos === 0 ? true : undefined,
          onclick: () => moveTo(pos, pos - 1),
        },
        ['↑']
      );
      const downBtn = el(
        'button',
        {
          type: 'button',
          class: 'move-btn move-down',
          'aria-label': 'Move step down',
          disabled: pos === order.length - 1 ? true : undefined,
          onclick: () => moveTo(pos, pos + 1),
        },
        ['↓']
      );

      const item = el(
        'li',
        {
          class: 'build-item',
          draggable: 'true',
          ondragstart: () => {
            dragFromPos = pos;
          },
          ondragover: (e) => e.preventDefault(),
          ondrop: (e) => {
            e.preventDefault();
            if (dragFromPos === null) return;
            moveTo(dragFromPos, pos);
            dragFromPos = null;
          },
        },
        [
          el('span', { class: 'build-handle', 'aria-hidden': 'true' }, ['☰']),
          el('span', { class: 'build-position' }, [String(pos + 1)]),
          el('span', { class: 'build-text' }, [stepText(authoredIndex)]),
          el('div', { class: 'build-controls' }, [upBtn, downBtn]),
        ]
      );
      list.appendChild(item);
    });
  }

  renderList();
  container.appendChild(
    el('p', { class: 'hint' }, ['Use the up/down buttons, or drag, to put the steps in order.'])
  );
  container.appendChild(list);

  return {
    getResponse() {
      return { order: [...order] };
    },
    isComplete() {
      return true;
    },
    onChange(cb) {
      listeners.push(cb);
    },
  };
}
