// Flag review view (#/flags). Not one of the three files the Task 15/16
// brief names explicitly (dashboard.js, browse.js, settings.js), but "Flag
// review" is its own subsection of Task 16 alongside Browse and Settings,
// and giving it its own file/route keeps it consistent with the
// one-file-per-view pattern the rest of public/views/ already uses.
//
// Questions live in YAML files, not the database, so there is no in-app
// "fix" action -- resolving a flag here just marks the DB row resolved.
// Actually correcting the question means a human edits the source file, so
// the whole point of this view is surfacing exactly where that file is,
// front and center.

import { el } from '../lib/dom.js';
import { api } from '../lib/api.js';

export async function renderFlags(root) {
  root.appendChild(el('h1', {}, ['Flag review']));
  root.appendChild(
    el('p', { class: 'hint' }, [
      'Flagged questions live in YAML source files, not the database. Resolving a flag here just ' +
      'marks it handled -- the actual fix means editing the source file shown below.',
    ])
  );

  const status = el('p', { class: 'status' }, ['Loading flags…']);
  root.appendChild(status);
  const list = el('div', { class: 'flag-list' });
  root.appendChild(list);

  async function refresh() {
    status.textContent = 'Loading flags…';
    list.textContent = '';
    let data;
    try {
      data = await api.getFlags();
    } catch {
      status.textContent = '';
      return;
    }
    if (data.flags.length === 0) {
      status.textContent = 'No open flags.';
      return;
    }
    status.textContent = `${data.flags.length} open flag(s).`;
    data.flags.forEach((f) => list.appendChild(renderFlagRow(f)));
  }

  function renderFlagRow(f) {
    const row = el('div', { class: 'flag-row-card' });
    row.appendChild(el('p', { class: 'stem' }, [f.stem || '(question no longer in the bank)']));
    row.appendChild(
      el('p', { class: 'flag-source' }, [
        el('strong', {}, ['Source: ']),
        f.source || '(unknown -- question not found in the current bank)',
      ])
    );
    row.appendChild(
      el('p', { class: 'hint' }, [`Question id: ${f.questionId}  ·  Flagged ${new Date(f.createdAt).toLocaleString()}`])
    );
    if (f.reason) {
      row.appendChild(el('p', {}, [el('strong', {}, ['Reason: ']), f.reason]));
    } else {
      row.appendChild(el('p', { class: 'hint' }, ['No reason given.']));
    }

    const resolveStatus = el('span', { class: 'save-status', 'aria-live': 'polite' }, ['']);
    const resolveBtn = el('button', { type: 'button', class: 'flag-btn' }, ['Mark resolved']);
    resolveBtn.addEventListener('click', async () => {
      resolveBtn.disabled = true;
      resolveStatus.textContent = 'Resolving…';
      try {
        await api.resolveFlag(f.id);
        await refresh();
      } catch {
        resolveStatus.textContent = 'Failed to resolve.';
        resolveBtn.disabled = false;
      }
    });
    row.appendChild(el('div', { class: 'flag-row-actions' }, [resolveBtn, resolveStatus]));

    return row;
  }

  await refresh();
}
