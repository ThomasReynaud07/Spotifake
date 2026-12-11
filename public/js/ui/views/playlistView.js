/**
 * Vue d'une playlist : lecture, réorganisation par glisser-déposer,
 * retrait de morceaux, modification du nom / de la description / de l'image.
 */
import { h, icon, replace } from '../dom.js';
import { artwork, emptyState, hueOf, menuButton, stickyToolbar } from '../components.js';
import { createTrackTable } from '../trackTable.js';
import { formatTotalDuration, plural } from '../../core/format.js';
import { makeThumbnail } from '../../core/image.js';
import { openPlaylistDialog } from '../playlistUi.js';

export function playlistView(app, { id }) {
  const { library, player, playlists } = app;
  const getPlaylist = () => playlists.get(id);

  const table = createTrackTable({
    label: 'Morceaux de la playlist',
    getCover: (track) => library.coverUrl(track.id),
    onPlay: (track, visible) => player.playList(visible.map((t) => t.id), track.id),
    manualOrder: true,
    compactAction: true,
    onReorder: (trackId, ontoId) => playlists.moveTrack(id, trackId, ontoId),
    renderAction: (track) =>
      h(
        'button',
        {
          class: 'icon-btn',
          title: 'Retirer de la playlist',
          'aria-label': `Retirer ${track.title} de la playlist`,
          onClick: (event) => {
            event.stopPropagation();
            playlists.removeTrack(id, track.id);
          },
        },
        icon('close'),
      ),
  });

  const playAll = (shuffle) => {
    const ids = table.visible.map((t) => t.id);
    if (ids.length === 0) return;
    if (player.shuffle !== shuffle) player.toggleShuffle();
    player.playList(ids, shuffle ? ids[Math.floor(Math.random() * ids.length)] : ids[0]);
  };

  /* ------------------------------------------------------------ Structure */

  const heroArt = h('div');
  const heroTitle = h('h1', { class: 'hero-title' });
  const heroDesc = h('p', { class: 'hero-desc' });
  const heroMeta = h('div', { class: 'hero-meta' });
  const hero = h(
    'header',
    { class: 'hero' },
    menuButton(),
    heroArt,
    h('div', { class: 'hero-text' }, h('div', { class: 'eyebrow' }, 'Playlist'), heroTitle, heroDesc, heroMeta),
  );

  const btnPlay = h('button', { class: 'play-btn', 'aria-label': 'Tout lire', onClick: () => playAll(false) }, icon('play'));
  const btnShuffle = h('button', { class: 'icon-btn', 'aria-label': 'Lecture aléatoire', title: 'Lecture aléatoire', onClick: () => playAll(true) }, icon('shuffle'));
  const toolbar = h(
    'div',
    { class: 'toolbar' },
    btnPlay,
    btnShuffle,
    h(
      'label',
      { class: 'search' },
      icon('search'),
      h('input', {
        type: 'search',
        placeholder: 'Rechercher dans la playlist…',
        'aria-label': 'Rechercher dans la playlist',
        'data-search': '',
        onInput: (event) => table.setQuery(event.target.value),
      }),
    ),
    h('div', { class: 'spacer' }),
    h('button', { class: 'btn small', onClick: () => openPlaylistDialog(app, getPlaylist()) }, icon('edit'), h('span', { class: 'btn-label' }, 'Modifier')),
  );

  const notices = h('div');
  const content = h('div');
  const el = h('section', { class: 'view' }, hero, toolbar, notices, content);

  const filePicker = h('input', { type: 'file', accept: 'image/*', hidden: true });
  filePicker.addEventListener('change', async () => {
    const file = filePicker.files[0];
    filePicker.value = '';
    if (!file) return;
    const thumb = await makeThumbnail(file);
    if (thumb) await playlists.setCover(id, thumb);
    else app.toast('Cette image est illisible.', 'error');
  });

  /* ---------------------------------------------------------------- Rendu */

  function render() {
    const playlist = getPlaylist();
    if (!playlist) {
      location.hash = '#/library'; // playlist supprimée
      return;
    }
    const { tracks, missing } = playlists.resolve(id);
    const duration = tracks.reduce((sum, t) => sum + (t.duration || 0), 0);

    hero.style.setProperty('--hue', hueOf(id));
    // Cliquer sur l'image permet d'en choisir une nouvelle.
    const cover = artwork({ url: playlists.coverUrl(id), seed: id });
    replace(
      heroArt,
      h(
        'button',
        { class: 'hero-art editable', title: 'Changer l’image de la playlist', 'aria-label': 'Changer l’image de la playlist', onClick: () => filePicker.click() },
        cover,
        h('span', { class: 'cover-hint' }, icon('image'), 'Changer l’image'),
      ),
      filePicker,
    );
    heroTitle.textContent = playlist.name;
    heroDesc.textContent = playlist.description;
    heroDesc.hidden = !playlist.description;
    replace(
      heroMeta,
      h('span', {}, plural(tracks.length, 'titre')),
      tracks.length > 0 && h('span', {}, formatTotalDuration(duration)),
    );
    document.title = `${playlist.name} · Spotifake`;

    btnPlay.disabled = btnShuffle.disabled = tracks.length === 0;
    replace(
      notices,
      missing > 0 &&
        h(
          'div',
          { class: 'banner info' },
          icon('info'),
          h('p', {}, `${plural(missing, 'titre est indisponible', 'titres sont indisponibles')} (fichier déplacé, dossier retiré ou accès non autorisé). Ils reviendront dès que les fichiers seront retrouvés.`),
        ),
    );

    if (tracks.length === 0) {
      replace(
        content,
        emptyState({
          iconName: 'listMusic',
          title: 'Cette playlist est vide',
          text: 'Dans « Ma médiathèque », cliquez sur le bouton « Ajouter à une playlist » à droite d’un titre.',
          actions: [h('a', { class: 'btn primary', href: '#/library' }, 'Aller à ma médiathèque')],
        }),
      );
    } else {
      if (table.el.parentElement !== content) replace(content, table.el);
      table.setTracks(tracks);
      table.setPlaying(player.current?.id, !player.isPlaying);
    }
  }

  render();

  const cleanups = [
    playlists.on('change', render),
    library.on('change', render),
    player.on('track', () => table.setPlaying(player.current?.id, !player.isPlaying)),
    player.on('state', () => table.setPlaying(player.current?.id, !player.isPlaying)),
    stickyToolbar(el, toolbar),
  ];
  return { el, destroy: () => cleanups.forEach((fn) => fn()) };
}
