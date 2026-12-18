/**
 * Protocole BitRuisseau (classe) : un seul topic, une enveloppe commune.
 *
 *  topic  elchoco/bitruisseau   (QoS 1, jamais retenu)
 *  { v, id, from, to, ts, type, payload }
 *
 *  type               de → à                 payload
 *  announce-presence  nœud → * ou nœud       { name, count? }
 *  catalog-request    nœud → * ou nœud       {}
 *  catalog-response   nœud → demandeur       { media: [{ name, title, artist, year, duration, size }] }
 *  file-request       demandeur → nœud       { name, direct? }
 *  file-response      nœud → demandeur       { name, size, data }               (fichier ≤ ~760 Kio, base64)
 *  file-chunk         nœud → demandeur       { name, size, index, count, data } (morceaux de 512 Kio)
 *
 * Contrat BitRuisseau v2 (l'enveloppe garde v = 1) : pas de limite de taille de fichier ; si
 * « direct » est vrai, le fichier est publié sur le topic personnel `elchoco/bitruisseau/<demandeur>`
 * (au lieu du topic commun) pour ne pas encombrer les autres abonnés. Les gros fichiers sont lus
 * et écrits morceau par morceau, sans être chargés en entier en mémoire.
 *
 * Il n'y a ni message de départ ni message d'erreur : un nœud qui ne s'annonce plus
 * est considéré parti, et un fichier introuvable ne reçoit pas de réponse.
 * Unités : duration en millisecondes, size en octets, year = 0 si inconnue.
 */
import { trackFingerprint } from './format.js';

export const TOPIC = 'elchoco/bitruisseau';
/** Topic personnel d'un nœud : y arrivent les fichiers qu'il a demandés avec « direct ». */
export const personalTopic = (id) => `${TOPIC}/${id}`;
/** Version de l'enveloppe : la section BitRuisseau du contrat garde v = 1 (même pour son contrat v2). */
export const PROTOCOL_VERSION = 1;
export const ACCEPTED_VERSIONS = [1, 2, 3];

export const MAX_CATALOG = 1000;
export const SINGLE_MESSAGE_MAX = 760 * 1024;
export const CHUNK_SIZE = 524_288;
const MAX_CATALOG_BYTES = 900 * 1024; // le broker refuse au-delà de 1 Mio

const text = (value, max = 200) => String(value ?? '').slice(0, max);

/* -------------------------------- Enveloppe ------------------------------- */

export function makeEnvelope({ from, to = '*', type, payload = {} }) {
  return { v: PROTOCOL_VERSION, id: crypto.randomUUID(), from, to, ts: new Date().toISOString(), type, payload };
}

/** Lit un message du topic. Retourne null s'il est invalide, de moi, ou adressé à un autre nœud. */
export function parseEnvelope(raw, me) {
  let message;
  try {
    message = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
  } catch {
    return null;
  }
  if (!message || typeof message !== 'object') return null;
  const { v, from, to, type, payload } = message;
  if (!ACCEPTED_VERSIONS.includes(v)) return null;
  if (typeof from !== 'string' || from === '' || from.length > 100 || from === me) return null;
  if (typeof to !== 'string' || (to !== '*' && to !== me)) return null;
  if (typeof type !== 'string' || !payload || typeof payload !== 'object') return null;
  return { v, from, to, type, payload };
}

/* --------------------------------- Catalogue ------------------------------- */

/** Morceaux locaux → liste « media » (≤ 1000 entrées, noms valides et uniques, message < 1 Mio). */
export function toMedia(tracks) {
  const media = [];
  const names = new Set();
  let bytes = 0;
  for (const track of tracks) {
    if (media.length >= MAX_CATALOG || !isValidFileName(track.fileName) || !(track.size > 0) || names.has(track.fileName)) continue;
    const entry = {
      name: track.fileName,
      title: track.title,
      artist: track.artist,
      year: track.year ?? 0,
      duration: Math.round((track.duration || 0) * 1000),
      size: track.size,
    };
    bytes += JSON.stringify(entry).length + 1;
    if (bytes > MAX_CATALOG_BYTES) break;
    names.add(track.fileName);
    media.push(entry);
  }
  return media;
}

/** Catalogue reçu → morceaux affichables (rien n'est cru sur parole). `id` = nom du fichier, qui sert à le demander. */
export function fromMedia(payload) {
  if (!Array.isArray(payload?.media)) return null;
  const tracks = [];
  const names = new Set();
  for (const raw of payload.media.slice(0, MAX_CATALOG)) {
    const name = typeof raw?.name === 'string' ? raw.name : '';
    if (!isValidFileName(name) || names.has(name)) continue;
    names.add(name);
    const size = Number.isFinite(raw?.size) && raw.size >= 0 ? Math.floor(raw.size) : 0;
    const title = text(raw?.title) || name.replace(/\.[^.]+$/, '');
    const artist = text(raw?.artist);
    tracks.push({
      id: name,
      title,
      artist,
      album: '',
      year: Number.isFinite(raw?.year) && raw.year > 0 ? Math.floor(raw.year) : null,
      duration: Number.isFinite(raw?.duration) && raw.duration > 0 ? raw.duration / 1000 : null,
      size,
      type: mimeOf(name),
      fileName: safeFileName(name),
      hasCover: false,
      fingerprint: trackFingerprint({ size, title, artist }),
    });
  }
  return tracks;
}

function mimeOf(name) {
  const ext = name.split('.').pop()?.toLowerCase();
  const map = { mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', weba: 'audio/webm' };
  return map[ext] ?? 'application/octet-stream';
}

/** Nom de fichier du contrat : non vide, ≤ 255 caractères, sans séparateur de dossier, ni « . » ni « .. ». */
export function isValidFileName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 && !/[/\\]/.test(name) && name !== '.' && name !== '..';
}

/** Empêche un pair malveillant d'imposer un chemin (« ../../ ») ou un nom invalide. */
export function safeFileName(name) {
  const cleaned = String(name ?? '')
    .replace(/[/\\?%*:|"<>\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 150);
  return cleaned || 'son-importe';
}

/* ---------------------------------- Fichiers -------------------------------- */

export function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function base64ToBytes(data) {
  if (typeof data !== 'string') throw new Error('Données de fichier invalides.');
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Messages à envoyer pour un fichier (Blob ou octets) : un file-response, ou des file-chunk dans l'ordre.
 * Générateur asynchrone : chaque morceau n'est lu qu'au moment de l'envoi, le fichier n'est jamais
 * chargé en entier en mémoire.
 */
export async function* fileMessages(name, source) {
  const blob = source instanceof Blob ? source : new Blob([source]);
  const size = blob.size;
  const read = async (start, end) => new Uint8Array(await blob.slice(start, end).arrayBuffer());
  if (size <= SINGLE_MESSAGE_MAX) {
    yield { type: 'file-response', payload: { name, size, data: bytesToBase64(await read(0, size)) } };
    return;
  }
  const count = Math.ceil(size / CHUNK_SIZE);
  for (let index = 0; index < count; index++) {
    const data = bytesToBase64(await read(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE));
    yield { type: 'file-chunk', payload: { name, size, index, count, data } };
  }
}

/**
 * Réassemble la réponse à une demande de fichier. Lève une Error si elle est incohérente.
 * Les morceaux restent séparés (pas de copie en un seul gros tampon) : `done.parts` va dans un Blob.
 */
export class FileAssembler {
  #chunks = new Map();
  #count = null;
  received = 0;
  size = 0;

  /** @returns {{ done: false } | { done: true, parts: Uint8Array[] }} */
  push(type, payload) {
    const size = payload.size;
    if (!Number.isInteger(size) || size < 0) throw new Error('Taille de fichier invalide.');
    if (this.size && this.size !== size) throw new Error('Taille incohérente entre les morceaux.');
    this.size = size;

    if (type === 'file-response') {
      const bytes = base64ToBytes(payload.data);
      this.received = bytes.length;
      return this.#finish([bytes]);
    }

    const { index, count } = payload;
    if (!Number.isInteger(count) || count < 1 || count !== Math.ceil(size / CHUNK_SIZE)) throw new Error('Nombre de morceaux invalide.');
    if (this.#count !== null && this.#count !== count) throw new Error('Nombre de morceaux incohérent.');
    if (!Number.isInteger(index) || index < 0 || index >= count) throw new Error('Numéro de morceau invalide.');
    this.#count = count;
    if (!this.#chunks.has(index)) {
      const bytes = base64ToBytes(payload.data);
      if (bytes.length > CHUNK_SIZE) throw new Error('Morceau trop grand.');
      this.#chunks.set(index, bytes);
      this.received += bytes.length;
    }
    if (this.#chunks.size < count) return { done: false };
    return this.#finish([...Array(count).keys()].map((i) => this.#chunks.get(i)));
  }

  #finish(parts) {
    if (parts.reduce((sum, p) => sum + p.length, 0) !== this.size) throw new Error('Transfert incomplet.');
    return { done: true, parts };
  }
}
