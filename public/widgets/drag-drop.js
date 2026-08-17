// drag_drop widget: category columns as drop targets plus an unassigned
// pool. Items are shuffled for display. Every item must also be placeable by
// keyboard: focus an item, press a number key for the target category
// (categories are numbered in their column headers). Backspace/Delete
// returns a focused, already-placed item to the pool.
//
// getResponse() reports { authoredItemIndex: categoryId }. isComplete() is
// true once the pool is empty.

import { el, shuffleIndexed } from '../lib/dom.js';

export function render(question, container) {
  const listeners = [];
  const categories = question.categories;
  const shuffledItems = shuffleIndexed(question.items, question.id); // [{item, index}]
  const placements = new Map(); // authoredIndex -> categoryId

  function fireChange() {
    for (const cb of listeners) cb();
  }

  function placeItem(authoredIndex, categoryId) {
    placements.set(authoredIndex, categoryId);
    renderAll(authoredIndex);
    fireChange();
  }

  function unplaceItem(authoredIndex) {
    placements.delete(authoredIndex);
    renderAll(authoredIndex);
    fireChange();
  }

  function makeItemNode(authoredIndex, text) {
    return el(
      'div',
      {
        class: 'dd-item',
        tabindex: '0',
        draggable: 'true',
        role: 'button',
        'aria-label': `${text}. Press a number key to assign a category, or Backspace to return it to the pool.`,
        'data-index': String(authoredIndex),
        ondragstart: (e) => {
          e.dataTransfer.setData('text/plain', String(authoredIndex));
        },
        onkeydown: (e) => {
          const num = Number(e.key);
          if (Number.isInteger(num) && num >= 1 && num <= categories.length) {
            e.preventDefault();
            placeItem(authoredIndex, categories[num - 1].id);
          } else if (e.key === 'Backspace' || e.key === 'Delete') {
            e.preventDefault();
            unplaceItem(authoredIndex);
          }
        },
      },
      [text]
    );
  }

  const poolItemsHost = el('div', { class: 'dd-pool-items' });
  const pool = el('div', { class: 'dd-pool' }, [
    el('h3', { class: 'dd-heading' }, ['Unassigned']),
    poolItemsHost,
  ]);
  pool.addEventListener('dragover', (e) => e.preventDefault());
  pool.addEventListener('drop', (e) => {
    e.preventDefault();
    const idx = Number(e.dataTransfer.getData('text/plain'));
    if (Number.isInteger(idx)) unplaceItem(idx);
  });

  const columnsHost = el('div', { class: 'dd-columns' });

  function renderAll(focusIndex) {
    poolItemsHost.textContent = '';
    columnsHost.textContent = '';

    const columnItemHosts = new Map(); // categoryId -> host element

    categories.forEach((cat, ci) => {
      const itemsHost = el('div', { class: 'dd-column-items' });
      columnItemHosts.set(cat.id, itemsHost);
      const column = el(
        'div',
        {
          class: 'dd-column',
          ondragover: (e) => e.preventDefault(),
          ondrop: (e) => {
            e.preventDefault();
            const idx = Number(e.dataTransfer.getData('text/plain'));
            if (Number.isInteger(idx)) placeItem(idx, cat.id);
          },
        },
        [el('h3', { class: 'dd-heading' }, [`${ci + 1}. ${cat.label}`]), itemsHost]
      );
      columnsHost.appendChild(column);
    });

    let focusNode = null;
    shuffledItems.forEach(({ item, index }) => {
      const node = makeItemNode(index, item.text);
      if (index === focusIndex) focusNode = node;
      const catId = placements.get(index);
      if (catId && columnItemHosts.has(catId)) {
        columnItemHosts.get(catId).appendChild(node);
      } else {
        poolItemsHost.appendChild(node);
      }
    });

    if (focusNode) focusNode.focus();
  }

  container.appendChild(
    el('p', { class: 'hint' }, [
      'Drag each item into a category, or focus an item and press its category number. Backspace returns a placed item to the pool.',
    ])
  );
  container.appendChild(pool);
  container.appendChild(columnsHost);

  renderAll(null);

  return {
    getResponse() {
      const placementsOut = {};
      for (const [authoredIndex, categoryId] of placements) {
        placementsOut[authoredIndex] = categoryId;
      }
      return { placements: placementsOut };
    },
    isComplete() {
      return placements.size === question.items.length;
    },
    onChange(cb) {
      listeners.push(cb);
    },
  };
}
