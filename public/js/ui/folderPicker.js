/**
 * Sélecteur de dossier alimenté par le serveur (/api/fs/browse), pour les navigateurs
 * qui ne peuvent pas ouvrir eux-mêmes un dossier (Firefox, Safari).
 * Retourne le chemin choisi, ou null si l'utilisateur annule.
 */
import { h, icon, replace } from './dom.js';

export function openFolderPicker() {
  return new Promise((resolve) => {
    let current = null;
    const pathLine = h('code', { class: 'picker-path' });
    const list = h('div', { class: 'picker-list', role: 'listbox', 'aria-label': 'Sous-dossiers' });
    const choose = h('button', { class: 'btn primary', type: 'button' }, 'Choisir ce dossier');
    const up = h('button', { class: 'btn small ghost', type: 'button' }, icon('arrowUp'), 'Dossier parent');
    const home = h('button', { class: 'btn small ghost', type: 'button' }, 'Dossier personnel');

    const overlay = h('div', { class: 'overlay modal' });
    const finish = (value) => {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      resolve(value);
    };
    const onKey = (event) => event.key === 'Escape' && finish(null);

    async function load(path) {
      try {
        const response = await fetch(`/api/fs/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`);
        const data = await response.json();
        if (!response.ok) throw new Error(data.error);
        current = data;
        pathLine.textContent = data.path;
        up.disabled = !data.parent;
        choose.disabled = false;
        replace(
          list,
          data.dirs.length === 0
            ? h('p', { class: 'picker-empty' }, 'Aucun sous-dossier ici.')
            : data.dirs.map((dir) =>
                h('button', { class: 'menu-item', type: 'button', role: 'option', onClick: () => load(dir.path) }, icon('folder'), h('span', { class: 'grow' }, dir.name)),
              ),
        );
        list.scrollTop = 0;
      } catch (error) {
        replace(list, h('p', { class: 'picker-empty' }, `Impossible de lire ce dossier : ${error.message}`));
        choose.disabled = true;
      }
    }

    up.addEventListener('click', () => current?.parent && load(current.parent));
    home.addEventListener('click', () => load(current?.home));
    choose.addEventListener('click', () => current && finish(current.path));

    overlay.append(
      h(
        'div',
        { class: 'dialog picker', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'picker-title' },
        h('h2', { id: 'picker-title' }, 'Choisir un dossier'),
        h('p', { class: 'hint' }, 'Naviguez jusqu’au dossier qui contient votre musique (les sous-dossiers sont inclus).'),
        h('div', { class: 'picker-bar' }, up, home),
        pathLine,
        list,
        h('div', { class: 'dialog-actions' }, h('span', { class: 'spacer' }), h('button', { class: 'btn ghost', type: 'button', onClick: () => finish(null) }, 'Annuler'), choose),
      ),
    );
    overlay.addEventListener('mousedown', (event) => event.target === overlay && finish(null));
    document.addEventListener('keydown', onKey);
    document.getElementById('overlay-root').append(overlay);
    choose.disabled = true;
    load(null);
  });
}
