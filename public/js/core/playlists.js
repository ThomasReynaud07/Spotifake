/**
 * Playlists : listes de morceaux nommées, avec description et image de couverture.
 *
 * Une playlist ne copie aucun fichier : elle mémorise, pour chaque morceau, son
 * identifiant et son empreinte. Si le fichier a changé d'identifiant (déplacé, ou
 * importé depuis un pair), on le retrouve grâce à l'empreinte.
 * Persistance : IndexedDB (magasin « kv », clé « playlists »).
 *
 * Événement émis : « change » (liste ou contenu modifié).
 */
import { Emitter } from './emitter.js';
import { db } from './db.js';

export const MAX_NAME = 60;
export const MAX_DESCRIPTION = 200;

/**
 * @typedef {Object} Playlist
 * @property {string} id
 * @property {string} name
 * @property {string} description
 * @property {Blob|null} cover   image personnalisée (miniature JPEG)
 * @property {{ id: string, fp: string }[]} items
 */

/** Retrouve les morceaux d'une playlist. Retourne { tracks, missing } (indisponibles = fichier absent). */
export function resolveItems(items, tracksById, tracksByFingerprint) {
  const tracks = [];
  const seen = new Set();
  let missing = 0;
  for (const { id, fp } of items) {
    const track = tracksById.get(id) ?? tracksByFingerprint.get(fp);
    if (!track) missing++;
    else if (!seen.has(track.id)) {
      seen.add(track.id);
      tracks.push(track);
    }
  }
  return { tracks, missing };
}

/** Déplace un élément (copie ; indices bornés). */
export function moveItem(items, from, to) {
  if (from === to || from < 0 || from >= items.length) return items;
  const copy = [...items];
  const [item] = copy.splice(from, 1);
  copy.splice(Math.max(0, Math.min(to, copy.length)), 0, item);
  return copy;
}

export function cleanName(name) {
  return String(name ?? '').trim().replace(/\s+/g, ' ').slice(0, MAX_NAME);
}

export class Playlists extends Emitter {
  /** @type {Playlist[]} */
  list = [];
  #coverUrls = new Map();

  constructor(library) {
    super();
    this.library = library;
  }

  async init() {
    this.list = (await db.get('kv', 'playlists')) ?? [];
  }

  get(id) {
    return this.list.find((p) => p.id === id) ?? null;
  }

  async create(name, tracks = []) {
    const playlist = { id: uid(), name: cleanName(name) || 'Nouvelle playlist', description: '', cover: null, items: [] };
    this.list.push(playlist);
    this.#addItems(playlist, tracks);
    await this.#save();
    return playlist;
  }

  async update(id, { name, description }) {
    const playlist = this.get(id);
    if (!playlist) return;
    if (name !== undefined) playlist.name = cleanName(name) || playlist.name;
    if (description !== undefined) playlist.description = String(description).trim().slice(0, MAX_DESCRIPTION);
    await this.#save();
  }

  /** @param {Blob|null} blob image déjà réduite, ou null pour retirer l'image */
  async setCover(id, blob) {
    const playlist = this.get(id);
    if (!playlist) return;
    playlist.cover = blob;
    this.#revokeCover(id);
    await this.#save();
  }

  async remove(id) {
    this.list = this.list.filter((p) => p.id !== id);
    this.#revokeCover(id);
    await this.#save();
  }

  /** Ajoute des morceaux (les doublons sont ignorés). Retourne le nombre ajouté. */
  async addTracks(id, tracks) {
    const playlist = this.get(id);
    if (!playlist) return 0;
    const added = this.#addItems(playlist, tracks);
    if (added > 0) await this.#save();
    return added;
  }

  async removeTrack(id, trackId) {
    const playlist = this.get(id);
    if (!playlist) return;
    const { tracks } = this.resolve(id);
    const target = tracks.find((t) => t.id === trackId);
    playlist.items = playlist.items.filter((item) => item.id !== trackId && item.fp !== target?.fingerprint);
    await this.#save();
  }

  /** Déplace le morceau `trackId` à la place de `ontoId` (ou en fin de liste si null). */
  async moveTrack(id, trackId, ontoId) {
    const playlist = this.get(id);
    if (!playlist) return;
    const index = (trackIdOrFp) => playlist.items.findIndex((item) => item.id === trackIdOrFp);
    const from = index(trackId);
    if (from < 0) return;
    const to = ontoId === null ? playlist.items.length - 1 : index(ontoId);
    if (to < 0) return;
    playlist.items = moveItem(playlist.items, from, to);
    await this.#save();
  }

  /** Morceaux disponibles de la playlist, dans l'ordre. */
  resolve(id) {
    const playlist = this.get(id);
    if (!playlist) return { tracks: [], missing: 0 };
    const byFingerprint = new Map();
    for (const track of this.library.tracks.values()) byFingerprint.set(track.fingerprint, track);
    return resolveItems(playlist.items, this.library.tracks, byFingerprint);
  }

  /** Playlists contenant ce morceau (pour cocher le menu « Ajouter à une playlist »). */
  containing(track) {
    return this.list.filter((p) => p.items.some((item) => item.id === track.id || item.fp === track.fingerprint));
  }

  /** URL de l'image personnalisée, sinon celle du premier morceau qui en a une, sinon null. */
  coverUrl(id) {
    const playlist = this.get(id);
    if (!playlist) return null;
    if (playlist.cover) {
      if (!this.#coverUrls.has(id)) this.#coverUrls.set(id, URL.createObjectURL(playlist.cover));
      return this.#coverUrls.get(id);
    }
    for (const track of this.resolve(id).tracks) {
      const url = this.library.coverUrl(track.id);
      if (url) return url;
    }
    return null;
  }

  /* ------------------------------- Interne -------------------------------- */

  #addItems(playlist, tracks) {
    const known = new Set(playlist.items.map((item) => item.fp));
    let added = 0;
    for (const track of tracks) {
      if (known.has(track.fingerprint)) continue;
      known.add(track.fingerprint);
      playlist.items.push({ id: track.id, fp: track.fingerprint });
      added++;
    }
    return added;
  }

  #revokeCover(id) {
    const url = this.#coverUrls.get(id);
    if (url) URL.revokeObjectURL(url);
    this.#coverUrls.delete(id);
  }

  async #save() {
    await db.set('kv', 'playlists', this.list);
    this.emit('change');
  }
}

function uid() {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
}
