/**
 * Éléments d'interface des playlists, partagés entre les vues :
 *  - openPlaylistMenu : petit menu « Ajouter à une playlist »
 *  - openPlaylistDialog : fenêtre de création / modification (nom, description, image)
 */
import { h, icon, replace } from './dom.js';
import { artwork } from './components.js';
import { makeThumbnail } from '../core/image.js';
import { MAX_DESCRIPTION, MAX_NAME } from '../core/playlists.js';
import { plural } from '../core/format.js';

const overlayRoot = () => document.getElementById('overlay-root');

/** Pochette d'une playlist : image choisie, sinon pochette d'un morceau, sinon dégradé. */
export function playlistArt(app, playlist, className = '') {
  return artwork({ url: app.playlists.coverUrl(playlist.id), seed: playlist.id, className });
}

/* ------------------------------------------------------------------ Menu */

/**
 * @param {Object} app
 * @param {HTMLElement} anchor  bouton qui a ouvert le menu
 * @param {Array} tracks        morceaux à ajouter
 */
export function openPlaylistMenu(app, anchor, tracks) {
  closePopovers();
  const { playlists } = app;
  const single = tracks.length === 1 ? tracks[0] : null;
  const containing = single ? new Set(playlists.containing(single).map((p) => p.id)) : new Set();

  const add = async (playlist) => {
    close();
    const added = await playlists.addTracks(playlist.id, tracks);
    app.toast(
      added > 0
        ? `${plural(added, 'titre ajouté', 'titres ajoutés')} à « ${playlist.name} ».`
        : `Déjà dans « ${playlist.name} ».`,
      added > 0 ? 'success' : 'info',
    );
  };

  const menu = h(
    'div',
    { class: 'popover', role: 'menu', 'aria-label': 'Ajouter à une playlist' },
    h('div', { class: 'popover-title' }, 'Ajouter à une playlist'),
    h(
      'button',
      {
        class: 'menu-item',
        role: 'menuitem',
        onClick: async () => {
          close();
          const playlist = await openPlaylistDialog(app, null, tracks);
          if (playlist) app.toast(`« ${playlist.name} » créée avec ${plural(tracks.length, 'titre')}.`, 'success');
        },
      },
      icon('plus'),
      h('span', { class: 'grow' }, 'Nouvelle playlist…'),
    ),
    playlists.list.length > 0 && h('div', { class: 'popover-sep' }),
    playlists.list.map((playlist) =>
      h(
        'button',
        { class: 'menu-item', role: 'menuitem', onClick: () => add(playlist) },
        icon('listMusic'),
        h('span', { class: 'grow' }, playlist.name),
        containing.has(playlist.id) && h('span', { class: 'on', title: 'Déjà dans cette playlist' }, icon('check')),
      ),
    ),
  );
  menu.dataset.popover = '';
  document.body.append(menu);

  // Positionnement sous le bouton, sans déborder de l'écran.
  const rect = anchor.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8));
  const below = rect.bottom + 6;
  const top = below + menu.offsetHeight > innerHeight - 8 ? Math.max(8, rect.top - menu.offsetHeight - 6) : below;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.querySelector('button')?.focus();

  const onPointer = (event) => !menu.contains(event.target) && close();
  const onKey = (event) => event.key === 'Escape' && (close(), anchor.focus());
  function close() {
    menu.remove();
    document.removeEventListener('pointerdown', onPointer, true);
    document.removeEventListener('keydown', onKey);
    document.getElementById('main').removeEventListener('scroll', close);
  }
  // Après le clic courant, sinon le menu se refermerait aussitôt.
  setTimeout(() => {
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey);
    document.getElementById('main').addEventListener('scroll', close, { once: true });
  });
}

function closePopovers() {
  document.querySelectorAll('[data-popover]').forEach((el) => el.remove());
}

/* ---------------------------------------------------------------- Fenêtre */

/**
 * Crée (playlist = null) ou modifie une playlist.
 * @param {Array} [initialTracks] morceaux ajoutés à la création
 * @returns {Promise<Object|null>} la playlist enregistrée, ou null si annulé / supprimée
 */
export function openPlaylistDialog(app, playlist, initialTracks = []) {
  const { playlists } = app;
  const editing = Boolean(playlist);

  return new Promise((resolve) => {
    let coverBlob = playlist?.cover ?? null;
    let coverChanged = false;
    let previewUrl = null;

    const nameInput = h('input', { class: 'input', id: 'pl-name', maxlength: MAX_NAME, value: playlist?.name ?? '', placeholder: 'Ma playlist', required: true });
    const descInput = h('textarea', { class: 'textarea', id: 'pl-desc', maxlength: MAX_DESCRIPTION, placeholder: 'Une description (facultatif)' });
    descInput.value = playlist?.description ?? '';

    const preview = h('div');
    const fileInput = h('input', { type: 'file', accept: 'image/*', hidden: true });
    const btnRemoveCover = h('button', { class: 'btn small ghost', type: 'button' }, icon('trash'), 'Retirer l’image');

    function renderPreview() {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = coverBlob ? URL.createObjectURL(coverBlob) : null;
      replace(preview, artwork({ url: previewUrl ?? (editing && !coverChanged ? playlists.coverUrl(playlist.id) : null), seed: playlist?.id ?? nameInput.value }));
      btnRemoveCover.hidden = !coverBlob;
    }

    fileInput.addEventListener('change', async () => {
      const file = fileInput.files[0];
      fileInput.value = '';
      if (!file) return;
      const thumb = await makeThumbnail(file);
      if (!thumb) return app.toast('Cette image est illisible.', 'error');
      coverBlob = thumb;
      coverChanged = true;
      renderPreview();
    });
    btnRemoveCover.addEventListener('click', () => {
      coverBlob = null;
      coverChanged = true;
      renderPreview();
    });

    const overlay = h('div', { class: 'overlay modal' });
    const finish = (value) => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      resolve(value);
    };
    const onKey = (event) => event.key === 'Escape' && finish(null);

    const form = h(
      'form',
      {
        class: 'dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'pl-title',
        onSubmit: async (event) => {
          event.preventDefault();
          if (!nameInput.value.trim()) return nameInput.focus();
          let saved = playlist;
          if (editing) await playlists.update(playlist.id, { name: nameInput.value, description: descInput.value });
          else {
            saved = await playlists.create(nameInput.value, initialTracks);
            await playlists.update(saved.id, { description: descInput.value });
          }
          if (coverChanged) await playlists.setCover(saved.id, coverBlob);
          finish(playlists.get(saved.id));
        },
      },
      h('h2', { id: 'pl-title' }, editing ? 'Modifier la playlist' : 'Nouvelle playlist'),
      h(
        'div',
        { class: 'dialog-body' },
        h(
          'div',
          { class: 'cover-edit' },
          preview,
          h('button', { class: 'btn small', type: 'button', onClick: () => fileInput.click() }, icon('image'), 'Choisir une image'),
          btnRemoveCover,
          fileInput,
        ),
        h(
          'div',
          { class: 'fields' },
          h('div', { class: 'field' }, h('label', { for: 'pl-name' }, 'Nom'), nameInput),
          h('div', { class: 'field' }, h('label', { for: 'pl-desc' }, 'Description'), descInput),
        ),
      ),
      h(
        'div',
        { class: 'dialog-actions' },
        editing &&
          h(
            'button',
            {
              class: 'btn danger',
              type: 'button',
              onClick: async () => {
                if (!confirm(`Supprimer la playlist « ${playlist.name} » ?\nVos fichiers ne seront pas supprimés.`)) return;
                await playlists.remove(playlist.id);
                finish(null);
                app.toast(`« ${playlist.name} » a été supprimée.`);
                if (app.route.name === 'playlist') location.hash = '#/library';
              },
            },
            icon('trash'),
            'Supprimer',
          ),
        h('div', { class: 'spacer' }),
        h('button', { class: 'btn ghost', type: 'button', onClick: () => finish(null) }, 'Annuler'),
        h('button', { class: 'btn primary', type: 'submit' }, editing ? 'Enregistrer' : 'Créer'),
      ),
    );

    overlay.append(form);
    overlay.addEventListener('pointerdown', (event) => event.target === overlay && finish(null));
    overlayRoot().append(overlay);
    document.addEventListener('keydown', onKey);
    renderPreview();
    nameInput.focus();
    nameInput.select();
  });
}
