// Profile picker (#/profiles): a full-screen, streaming-service-style
// "who's studying" screen. It is the one screen the boot sequence
// (public/app.js) can always fall back to -- see its comment for the three
// resolution rules this view has to serve: no profiles at all (first run),
// no cookie, or a cookie naming a profile that no longer exists.

import { el } from '../lib/dom.js';
import { api } from '../lib/api.js';

// Mirrors src/profiles.js's DEFAULT_PROFILE_COLORS. Duplicated rather than
// imported because that module lives under src/ (server-only) and no HTTP
// endpoint currently returns the palette -- same convention as
// public/views/settings.js's DEFAULT_WEIGHTS mirroring src/scheduler.js's
// WEIGHTS. If the two ever drift, src/profiles.js remains the source of
// truth (the server always has final say on a submitted color; see
// createProfile in src/profiles.js).
const PROFILE_COLORS = [
  '#e63946', '#f4a261', '#e9c46a', '#2a9d8f', '#264653', '#6a4c93', '#1d7a9c', '#3a7d44',
];

// Mirrors src/profiles.js's NAME_MIN_LENGTH/NAME_MAX_LENGTH -- client-side
// pre-validation only, so the user gets instant feedback; the server remains
// the authority (a 409 duplicate name, for example, can only ever be caught
// there and is surfaced verbatim below, never swallowed).
const NAME_MIN = 1;
const NAME_MAX = 30;

function initial(name) {
  const trimmed = (name || '').trim();
  return trimmed ? trimmed[0].toUpperCase() : '?';
}

function isLastProfileError(message) {
  return /cannot delete the last remaining profile/i.test(message || '');
}

export async function renderProfiles(root, ctx) {
  const { navigate, appState } = ctx;

  root.appendChild(el('h1', {}, ['Choose a profile']));
  const loading = el('p', { class: 'status' }, ['Loading profiles…']);
  root.appendChild(loading);

  let data;
  try {
    data = await api.getProfiles();
  } catch {
    return; // failure banner already shown by lib/api.js
  }
  loading.remove();

  let profiles = data.profiles;
  let editing = false;
  let mode = 'grid'; // 'grid' | 'create'

  const body = el('div', { class: 'profiles-body' });
  root.appendChild(body);

  function goHome(profile) {
    appState.profile = profile;
    navigate('#/');
  }

  async function selectAndEnter(profile) {
    try {
      const selected = await api.selectProfile(profile.id);
      goHome(selected);
    } catch {
      // failure banner already shown by lib/api.js
    }
  }

  function renderTile(p) {
    const isActive = !!(appState.profile && appState.profile.id === p.id);
    const swatch = el('div', {
      class: 'profile-swatch', style: `background-color: ${p.color}`,
    }, [initial(p.name)]);
    const tile = el('button', {
      type: 'button',
      class: isActive ? 'profile-tile profile-tile-active' : 'profile-tile',
      'aria-current': isActive ? 'true' : undefined,
    }, [
      swatch,
      el('span', { class: 'profile-tile-name' }, [p.name]),
      isActive ? el('span', { class: 'profile-tile-active-label' }, ['Active']) : null,
    ].filter(Boolean));
    tile.addEventListener('click', () => selectAndEnter(p));
    return tile;
  }

  function renderEditTile(p) {
    const wrap = el('div', { class: 'profile-tile profile-tile-edit' });
    const swatch = el('div', {
      class: 'profile-swatch', style: `background-color: ${p.color}`,
    }, [initial(p.name)]);
    wrap.appendChild(swatch);

    const nameInput = el('input', {
      type: 'text', value: p.name, maxlength: String(NAME_MAX), 'aria-label': `Name for ${p.name}`,
    });
    wrap.appendChild(nameInput);

    const errorMsg = el('p', { class: 'form-error', hidden: true });
    const statusMsg = el('p', { class: 'save-status', hidden: true });

    const actions = el('div', { class: 'profile-edit-actions' });

    const saveBtn = el('button', { type: 'button', class: 'flag-btn' }, ['Save']);
    saveBtn.addEventListener('click', async () => {
      const name = nameInput.value.trim();
      errorMsg.hidden = true;
      statusMsg.hidden = true;
      if (name === p.name) return;
      if (name.length < NAME_MIN || name.length > NAME_MAX) {
        errorMsg.textContent = `Name must be ${NAME_MIN}-${NAME_MAX} characters.`;
        errorMsg.hidden = false;
        return;
      }
      saveBtn.disabled = true;
      try {
        const updated = await api.renameProfile(p.id, name);
        Object.assign(p, updated);
        if (appState.profile && appState.profile.id === p.id) appState.profile = updated;
        statusMsg.textContent = 'Renamed.';
        statusMsg.hidden = false;
      } catch (err) {
        errorMsg.textContent = err.message;
        errorMsg.hidden = false;
      } finally {
        saveBtn.disabled = false;
      }
    });

    const deleteBtn = el('button', { type: 'button', class: 'danger-btn' }, ['Delete']);
    deleteBtn.addEventListener('click', async () => {
      const ok = window.confirm(`Delete the profile "${p.name}"? This cannot be undone.`);
      if (!ok) return;
      deleteBtn.disabled = true;
      errorMsg.hidden = true;
      try {
        await api.deleteProfile(p.id);
        profiles = profiles.filter((x) => x.id !== p.id);
        if (appState.profile && appState.profile.id === p.id) appState.profile = null;
        render();
      } catch (err) {
        deleteBtn.disabled = false;
        if (isLastProfileError(err.message)) {
          errorMsg.textContent = 'At least one profile must exist. Create another profile before deleting this one.';
        } else {
          errorMsg.textContent = err.message;
        }
        errorMsg.hidden = false;
      }
    });

    actions.appendChild(saveBtn);
    actions.appendChild(deleteBtn);
    wrap.appendChild(actions);
    wrap.appendChild(errorMsg);
    wrap.appendChild(statusMsg);
    return wrap;
  }

  function renderAddTile() {
    const swatch = el('div', { class: 'profile-swatch profile-swatch-add' }, ['+']);
    const tile = el('button', { type: 'button', class: 'profile-tile' }, [
      swatch,
      el('span', { class: 'profile-tile-name' }, ['Add profile']),
    ]);
    tile.addEventListener('click', () => {
      mode = 'create';
      render();
    });
    return tile;
  }

  function renderCreateForm({ firstRun }) {
    const wrap = el('div', { class: 'panel profile-create-form' });
    wrap.appendChild(el('h2', {}, [firstRun ? 'Create the first profile' : 'New profile']));

    const nameField = el('div', { class: 'settings-field' }, [
      el('label', { for: 'new-profile-name' }, ['Name']),
      el('input', { type: 'text', id: 'new-profile-name', maxlength: String(NAME_MAX), autocomplete: 'off' }),
    ]);
    const nameInput = nameField.querySelector('input');
    wrap.appendChild(nameField);

    wrap.appendChild(el('p', { class: 'hint' }, ['Color']));
    const swatchRow = el('div', { class: 'color-picker' });
    let selectedColor = PROFILE_COLORS[profiles.length % PROFILE_COLORS.length];
    const swatchButtons = [];
    PROFILE_COLORS.forEach((color) => {
      const btn = el('button', {
        type: 'button',
        class: color === selectedColor ? 'color-swatch-btn selected' : 'color-swatch-btn',
        style: `background-color: ${color}`,
        'aria-label': `Color ${color}`,
      });
      btn.addEventListener('click', () => {
        selectedColor = color;
        swatchButtons.forEach((b) => b.classList.remove('selected'));
        btn.classList.add('selected');
      });
      swatchButtons.push(btn);
      swatchRow.appendChild(btn);
    });
    wrap.appendChild(swatchRow);

    const errorMsg = el('p', { class: 'form-error', hidden: true });
    wrap.appendChild(errorMsg);

    const actions = el('div', { class: 'profile-form-actions' });
    const createBtn = el('button', { type: 'button', class: 'start-btn' }, ['Create profile']);
    createBtn.addEventListener('click', async () => {
      const name = nameInput.value.trim();
      errorMsg.hidden = true;
      if (name.length < NAME_MIN || name.length > NAME_MAX) {
        errorMsg.textContent = `Name must be ${NAME_MIN}-${NAME_MAX} characters.`;
        errorMsg.hidden = false;
        return;
      }
      createBtn.disabled = true;
      try {
        const created = await api.createProfile({ name, color: selectedColor });
        await selectAndEnter(created);
      } catch (err) {
        errorMsg.textContent = err.message;
        errorMsg.hidden = false;
        createBtn.disabled = false;
      }
    });
    actions.appendChild(createBtn);

    if (!firstRun) {
      const cancelBtn = el('button', { type: 'button', class: 'flag-btn' }, ['Cancel']);
      cancelBtn.addEventListener('click', () => {
        mode = 'grid';
        render();
      });
      actions.appendChild(cancelBtn);
    }
    wrap.appendChild(actions);

    return wrap;
  }

  function render() {
    body.textContent = '';
    const firstRun = profiles.length === 0;

    if (firstRun || mode === 'create') {
      if (firstRun) {
        body.appendChild(el('p', { class: 'lede' }, [
          'No profiles exist yet. Create the first one to get started -- everyone who uses this ' +
          'device can have their own progress.',
        ]));
      }
      body.appendChild(renderCreateForm({ firstRun }));
      return;
    }

    const toolbar = el('div', { class: 'profiles-toolbar' });
    const editBtn = el('button', { type: 'button', class: 'flag-btn' }, [editing ? 'Done' : 'Edit']);
    editBtn.addEventListener('click', () => {
      editing = !editing;
      render();
    });
    toolbar.appendChild(editBtn);
    body.appendChild(toolbar);

    const grid = el('div', { class: 'profile-grid' });
    profiles.forEach((p) => {
      grid.appendChild(editing ? renderEditTile(p) : renderTile(p));
    });
    if (!editing) grid.appendChild(renderAddTile());
    body.appendChild(grid);
  }

  render();
}
