/**
 * Protocole MQTT de Spotifake (version 1).
 *
 * Le broker est partagé avec toute la classe : tout est rangé sous le préfixe
 * `spotifake/v1/` pour ne jamais se mélanger avec les autres projets.
 *
 *  Topic                               Contenu                                      Retenu
 *  ─────────────────────────────────── ──────────────────────────────────────────── ──────
 *  presence/<id>                       { name, trackCount }  (vide = hors ligne)    oui
 *  catalog/<id>                        { tracks: [ … ] }  catalogue partagé         oui
 *  to/<id>/req                         demandes adressées à <id> (JSON, voir ci-dessous)
 *  to/<id>/cover/<expéditeur>          { id, data }  pochette (data-URL JPEG)
 *  to/<id>/file/<expéditeur>/<req>     trames binaires d'un fichier (voir encodeFrame)
 *
 *  Demandes (to/<id>/req) :
 *    { t: 'get-covers', from, ids }     envoyer les pochettes de ces morceaux
 *    { t: 'get-file', from, id, req }   envoyer ce morceau
 *
 * « Hors ligne » : le broker publie lui-même un message vide sur presence/<id>
 * (testament MQTT) si la connexion tombe brutalement.
 */

export const ROOT = 'spotifake/v1';
export const CHUNK_SIZE = 48 * 1024;
export const MAX_CATALOG_TRACKS = 20_000;

export const topics = {
  presence: (id) => `${ROOT}/presence/${id}`,
  catalog: (id) => `${ROOT}/catalog/${id}`,
  request: (id) => `${ROOT}/to/${id}/req`,
  cover: (to, from) => `${ROOT}/to/${to}/cover/${from}`,
  file: (to, from, req) => `${ROOT}/to/${to}/file/${from}/${req}`,
  allPresence: `${ROOT}/presence/+`,
  allCatalogs: `${ROOT}/catalog/+`,
  inbox: (id) => `${ROOT}/to/${id}/#`,
};

/** Découpe un topic reçu : { kind, id, from, req } ou null s'il ne nous concerne pas. */
export function parseTopic(topic) {
  const parts = String(topic).split('/');
  if (parts.length < 4 || `${parts[0]}/${parts[1]}` !== ROOT) return null;
  const [, , kind, id, sub, from, req] = parts;
  if (kind === 'presence' || kind === 'catalog') return parts.length === 4 ? { kind, id } : null;
  if (kind === 'to') {
    if (sub === 'req' && parts.length === 5) return { kind: 'request', id };
    if (sub === 'cover' && parts.length === 6) return { kind: 'cover', id, from };
    if (sub === 'file' && parts.length === 7) return { kind: 'file', id, from, req };
  }
  return null;
}

/* ------------------------------ Trames de fichier ------------------------- */

export const FRAME = { HEADER: 0, CHUNK: 1, END: 2, ERROR: 3 };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Une trame = 1 octet de type, puis :
 *  HEADER : JSON { name, size, type }
 *  CHUNK  : numéro (uint32 gros-boutiste) + octets du fichier
 *  END    : nombre total de morceaux (uint32)
 *  ERROR  : JSON { message }
 */
export function encodeFrame(kind, body) {
  let payload;
  if (kind === FRAME.HEADER || kind === FRAME.ERROR) payload = encoder.encode(JSON.stringify(body));
  else if (kind === FRAME.END) payload = uint32(body);
  else payload = concat(uint32(body.seq), body.data);
  return concat(Uint8Array.of(kind), payload);
}

export function decodeFrame(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null;
  const kind = bytes[0];
  const rest = bytes.subarray(1);
  try {
    if (kind === FRAME.HEADER || kind === FRAME.ERROR) return { kind, ...JSON.parse(decoder.decode(rest)) };
    if (kind === FRAME.END && rest.length === 4) return { kind, count: readUint32(rest) };
    if (kind === FRAME.CHUNK && rest.length >= 4) return { kind, seq: readUint32(rest), data: rest.subarray(4) };
  } catch {
    /* trame illisible */
  }
  return null;
}

function uint32(n) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}
const readUint32 = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** Réassemble les morceaux d'un fichier (tolère l'ordre quelconque et les doublons). */
export class FileAssembler {
  #chunks = new Map();
  #header = null;
  #expected = null;
  received = 0;

  get size() {
    return this.#header?.size ?? 0;
  }

  /** Retourne { done: true, blob, name } à la dernière trame, { done: false } sinon. Lève une Error en cas d'échec. */
  push(frame) {
    switch (frame.kind) {
      case FRAME.HEADER:
        this.#header = { name: safeFileName(frame.name), size: Number(frame.size) || 0, type: String(frame.type || '') };
        return { done: false };
      case FRAME.CHUNK:
        if (!this.#chunks.has(frame.seq)) {
          this.#chunks.set(frame.seq, frame.data.slice());
          this.received += frame.data.length;
        }
        return this.#maybeFinish();
      case FRAME.END:
        this.#expected = frame.count;
        return this.#maybeFinish();
      case FRAME.ERROR:
        throw new Error(String(frame.message ?? 'Transfert refusé.'));
      default:
        return { done: false };
    }
  }

  #maybeFinish() {
    if (this.#expected === null || this.#chunks.size < this.#expected) return { done: false };
    if (!this.#header) throw new Error('En-tête de transfert manquant.');
    const parts = [];
    for (let seq = 0; seq < this.#expected; seq++) {
      if (!this.#chunks.has(seq)) throw new Error('Transfert incomplet.');
      parts.push(this.#chunks.get(seq));
    }
    const blob = new Blob(parts, { type: this.#header.type || 'application/octet-stream' });
    if (blob.size !== this.#header.size) throw new Error('Transfert incomplet.');
    return { done: true, blob, name: this.#header.name };
  }
}

/* ------------------------- Données reçues (jamais de confiance) ------------ */

const text = (value, max = 200) => String(value ?? '').slice(0, max);

/** Valide l'annonce de présence. Retourne null si le message est vide ou invalide (= hors ligne). */
export function parsePresence(payload) {
  if (!payload || payload.length === 0) return null;
  try {
    const raw = JSON.parse(typeof payload === 'string' ? payload : decoder.decode(payload));
    const trackCount = Number.isFinite(raw?.trackCount) ? Math.max(0, Math.floor(raw.trackCount)) : 0;
    return { name: text(raw?.name, 40).trim() || 'Anonyme', trackCount };
  } catch {
    return null;
  }
}

/** Valide un catalogue. Retourne null si illisible. */
export function parseCatalog(payload) {
  if (!payload || payload.length === 0) return null;
  try {
    const raw = JSON.parse(typeof payload === 'string' ? payload : decoder.decode(payload));
    if (!Array.isArray(raw?.tracks)) return null;
    return raw.tracks.slice(0, MAX_CATALOG_TRACKS).map(sanitizeRemoteTrack);
  } catch {
    return null;
  }
}

/** On ne fait pas confiance aux données d'un pair : types vérifiés, textes bornés. */
export function sanitizeRemoteTrack(raw) {
  const number = (value) => (Number.isFinite(value) && value >= 0 ? value : null);
  return {
    id: text(raw?.id, 64),
    title: text(raw?.title) || 'Sans titre',
    artist: text(raw?.artist),
    album: text(raw?.album),
    year: number(raw?.year),
    duration: number(raw?.duration),
    size: number(raw?.size) ?? 0,
    type: text(raw?.type, 64),
    fileName: safeFileName(raw?.fileName),
    hasCover: raw?.hasCover === true,
    fingerprint: text(raw?.fingerprint, 500),
  };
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

/** Identifiants de topic : on refuse tout ce qui contiendrait un séparateur ou un joker MQTT. */
export const isSafeId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
