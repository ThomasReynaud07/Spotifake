/**
 * Réseau via le broker MQTT.
 *
 *  Navigateur ──WebSocket──► serveur Node ──TCP──► broker MQTT ◄── autres pairs
 *             (tunnel /mqtt, voir server/tunnel.js)
 *
 * Chaque pair annonce sa présence et son catalogue (messages « retenus » : un
 * nouvel arrivant les reçoit immédiatement), puis les sons sont envoyés par
 * morceaux d'un pair à l'autre à travers le broker. Voir protocol.js.
 *
 * Événements émis :
 *  - « status »  : 'offline' | 'connecting' | 'online'
 *  - « peers »   : la liste ou l'état des pairs a changé
 *  - « catalog » (peer) : le catalogue d'un pair a été (re)reçu
 *  - « cover »   (peer, trackId) : une pochette distante est arrivée
 *  - « upload »  ({ peer, track }) : un pair vient de télécharger un de nos sons
 */
import { Emitter } from './emitter.js';
import {
  CHUNK_SIZE, FRAME, FileAssembler, decodeFrame, encodeFrame, isSafeId, parseCatalog, parsePresence, parseTopic, topics,
} from './protocol.js';

const INACTIVITY_TIMEOUT = 30_000;
const CATALOG_DEBOUNCE = 1200;
const IN_FLIGHT_CHUNKS = 8;

export class Network extends Emitter {
  /** @type {'offline'|'connecting'|'online'} */
  status = 'offline';
  /** @type {Map<string, RemotePeer>} */
  peers = new Map();
  id = '';
  error = '';

  #client = null;
  #name = '';
  #catalogTimer = null;
  #orphanCatalogs = new Map(); // catalogue reçu avant la présence de son propriétaire

  constructor(library) {
    super();
    this.library = library;
    // Quand la médiathèque change, on republie le catalogue (regroupé pendant une analyse).
    library.on('change', () => {
      clearTimeout(this.#catalogTimer);
      this.#catalogTimer = setTimeout(() => this.#publishCatalog(), CATALOG_DEBOUNCE);
    });
  }

  get peerList() {
    return [...this.peers.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  }

  /**
   * @param {{ id: string, name: string, tunnelUrl: string, username: string, password: string }} options
   * @param {(options: object) => object} connect  `mqtt.connect` (injectable pour les tests)
   */
  async start({ id, name, tunnelUrl, username, password }, connect) {
    this.stop();
    this.id = id;
    this.#name = name;
    this.error = '';
    this.#setStatus('connecting');

    const client = connect(tunnelUrl, {
      clientId: `spotifake-${id}`,
      username,
      password,
      keepalive: 30,
      reconnectPeriod: 2000,
      connectTimeout: 10_000,
      clean: true,
      // Testament : si la connexion tombe brutalement, le broker annonce notre départ.
      will: { topic: topics.presence(id), payload: '', retain: true, qos: 1 },
    });
    this.#client = client;

    client.on('connect', () => {
      this.error = '';
      client.subscribe([topics.allPresence, topics.allCatalogs, topics.inbox(id)], { qos: 1 });
      this.#publishPresence();
      this.#publishCatalog();
      this.#setStatus('online');
    });
    client.on('reconnect', () => this.#setStatus('connecting'));
    client.on('offline', () => this.#setStatus('connecting'));
    client.on('error', (error) => {
      this.error = error.message;
      this.emit('status', this.status);
    });
    client.on('message', (topic, payload) => {
      try {
        this.#onMessage(topic, payload);
      } catch (error) {
        console.warn(`Message MQTT ignoré (${topic})`, error);
      }
    });
  }

  /** Quitte proprement : efface notre présence et notre catalogue sur le broker. */
  stop() {
    clearTimeout(this.#catalogTimer);
    const client = this.#client;
    this.#client = null;
    if (client) {
      if (client.connected) {
        client.publish(topics.presence(this.id), '', { retain: true, qos: 1 });
        client.publish(topics.catalog(this.id), '', { retain: true, qos: 1 });
      }
      client.end(false);
    }
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
    this.#orphanCatalogs.clear();
    this.#setStatus('offline');
    this.emit('peers');
  }

  setName(name) {
    this.#name = name;
    this.#publishPresence();
  }

  /** Publie un message et attend l'accusé du broker. */
  publish(topic, payload, { retain = false, qos = 1 } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.#client?.connected) return reject(new Error('Non connecté au broker.'));
      this.#client.publish(topic, payload, { retain, qos }, (error) => (error ? reject(error) : resolve()));
    });
  }

  /* ------------------------------ Publication ------------------------------ */

  #publishPresence() {
    if (!this.#client?.connected) return;
    const payload = JSON.stringify({ name: this.#name, trackCount: this.library.tracks.size });
    this.#client.publish(topics.presence(this.id), payload, { retain: true, qos: 1 });
  }

  #publishCatalog() {
    if (!this.#client?.connected) return;
    this.#publishPresence();
    this.#client.publish(topics.catalog(this.id), JSON.stringify({ tracks: this.library.publicCatalog() }), { retain: true, qos: 1 });
  }

  /* ------------------------------- Réception ------------------------------- */

  #onMessage(topic, payload) {
    const info = parseTopic(topic);
    if (!info) return;

    switch (info.kind) {
      case 'presence':
        if (info.id !== this.id && isSafeId(info.id)) this.#onPresence(info.id, parsePresence(payload));
        break;
      case 'catalog':
        if (info.id !== this.id && isSafeId(info.id)) this.#onCatalog(info.id, parseCatalog(payload));
        break;
      case 'request':
        this.#onRequest(payload);
        break;
      case 'cover':
        this.peers.get(info.from)?.onCover(payload);
        break;
      case 'file':
        this.peers.get(info.from)?.onFileFrame(info.req, payload);
        break;
    }
  }

  #onPresence(id, presence) {
    if (!presence) {
      this.peers.get(id)?.close();
      this.peers.delete(id);
      this.#orphanCatalogs.delete(id);
    } else {
      let peer = this.peers.get(id);
      if (!peer) {
        peer = new RemotePeer(this, id, presence);
        this.peers.set(id, peer);
        const orphan = this.#orphanCatalogs.get(id);
        if (orphan) peer.setCatalog(orphan);
        this.#orphanCatalogs.delete(id);
      } else {
        peer.name = presence.name;
        if (!peer.catalog) peer.trackCount = presence.trackCount;
      }
    }
    this.emit('peers');
  }

  #onCatalog(id, catalog) {
    const peer = this.peers.get(id);
    if (!catalog) return;
    if (peer) peer.setCatalog(catalog);
    else this.#orphanCatalogs.set(id, catalog);
  }

  /** Demandes d'autres pairs (fichiers, pochettes). */
  #onRequest(payload) {
    let message;
    try {
      message = JSON.parse(new TextDecoder().decode(payload));
    } catch {
      return;
    }
    if (!isSafeId(message?.from) || message.from === this.id) return;
    if (message.t === 'get-covers') this.#sendCovers(message.from, message.ids);
    else if (message.t === 'get-file' && isSafeId(message.req)) this.#sendFile(message.from, String(message.id), message.req);
  }

  async #sendCovers(to, ids) {
    if (!Array.isArray(ids)) return;
    for (const id of ids.slice(0, 2000)) {
      const track = this.library.tracks.get(String(id));
      if (!track?.cover) continue;
      try {
        await this.publish(topics.cover(to, this.id), JSON.stringify({ id: track.id, data: await blobToDataUrl(track.cover) }), { qos: 0 });
      } catch {
        return;
      }
    }
  }

  async #sendFile(to, trackId, req) {
    const topic = topics.file(to, this.id, req);
    const peer = this.peers.get(to);
    try {
      const track = this.library.tracks.get(trackId);
      if (!track) throw new Error("Ce morceau n'est plus disponible.");
      const file = await this.library.getFile(trackId);

      await this.publish(topic, encodeFrame(FRAME.HEADER, { name: track.fileName, size: file.size, type: track.type }));
      const inFlight = new Set();
      let seq = 0;
      for (let offset = 0; offset < file.size; offset += CHUNK_SIZE, seq++) {
        const data = new Uint8Array(await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer());
        const sent = this.publish(topic, encodeFrame(FRAME.CHUNK, { seq, data })).finally(() => inFlight.delete(sent));
        inFlight.add(sent);
        if (inFlight.size >= IN_FLIGHT_CHUNKS) await Promise.race(inFlight);
      }
      await Promise.all(inFlight);
      await this.publish(topic, encodeFrame(FRAME.END, seq));
      if (peer) this.emit('upload', { peer, track });
    } catch (error) {
      this.publish(topic, encodeFrame(FRAME.ERROR, { message: error.message })).catch(() => {});
    }
  }

  #setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.emit('status', status);
  }
}

/* -------------------------------------------------------------------------- */

/** Un autre pair vu à travers le broker : catalogue, pochettes et téléchargements. */
export class RemotePeer {
  /** 'connected' tant que sa présence est annoncée, 'disconnected' une fois parti. */
  state = 'connected';
  /** @type {Array|null} catalogue distant (null tant qu'il n'est pas reçu) */
  catalog = null;
  /** @type {Map<string, string>} pochettes reçues (data-URL) */
  covers = new Map();

  #transfers = new Map();
  #coversRequested = false;

  constructor(network, id, { name, trackCount }) {
    this.network = network;
    this.id = id;
    this.name = name;
    this.trackCount = trackCount;
  }

  setCatalog(catalog) {
    this.catalog = catalog;
    this.trackCount = catalog.length;
    this.#coversRequested = false;
    this.network.emit('catalog', this);
    this.network.emit('peers');
  }

  close() {
    this.state = 'disconnected';
    for (const transfer of [...this.#transfers.values()]) transfer.reject(new Error(`${this.name} s'est déconnecté.`));
  }

  #request(message) {
    return this.network.publish(topics.request(this.id), JSON.stringify({ ...message, from: this.network.id }));
  }

  /** Demande toutes les pochettes du catalogue (une seule fois par catalogue reçu). */
  requestCovers() {
    if (this.#coversRequested || !this.catalog) return;
    const ids = this.catalog.filter((t) => t.hasCover && !this.covers.has(t.id)).map((t) => t.id);
    if (ids.length === 0) return;
    this.#coversRequested = true;
    this.#request({ t: 'get-covers', ids }).catch(() => (this.#coversRequested = false));
  }

  onCover(payload) {
    try {
      const { id, data } = JSON.parse(new TextDecoder().decode(payload));
      if (typeof data === 'string' && data.startsWith('data:image/jpeg') && data.length < 300_000) {
        this.covers.set(String(id), data);
        this.network.emit('cover', this, String(id));
      }
    } catch {
      /* pochette illisible : ignorée */
    }
  }

  /**
   * Télécharge un son du pair.
   * @param {string} trackId
   * @param {(received: number, total: number) => void} [onProgress]
   * @returns {Promise<{ blob: Blob, name: string }>}
   */
  requestFile(trackId, onProgress) {
    const req = randomId(8);
    return new Promise((resolve, reject) => {
      let timer;
      const armTimeout = () => {
        clearTimeout(timer);
        timer = setTimeout(() => transfer.reject(new Error(`${this.name} ne répond plus.`)), INACTIVITY_TIMEOUT);
      };
      const settle = (fn) => (value) => {
        clearTimeout(timer);
        this.#transfers.delete(req);
        fn(value);
      };
      const assembler = new FileAssembler();
      const transfer = {
        assembler,
        resolve: settle(resolve),
        reject: settle(reject),
        onActivity: () => {
          armTimeout();
          onProgress?.(assembler.received, assembler.size);
        },
      };

      this.#transfers.set(req, transfer);
      this.#request({ t: 'get-file', id: trackId, req }).then(armTimeout, (error) => transfer.reject(error));
    });
  }

  onFileFrame(req, payload) {
    const transfer = this.#transfers.get(req);
    const frame = decodeFrame(payload);
    if (!transfer || !frame) return;
    try {
      const result = transfer.assembler.push(frame);
      transfer.onActivity();
      if (result.done) transfer.resolve({ blob: result.blob, name: result.name });
    } catch (error) {
      transfer.reject(error);
    }
  }
}

function randomId(bytes = 12) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
