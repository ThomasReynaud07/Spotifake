/**
 * Réseau BitRuisseau via le broker MQTT (protocole de la classe, voir protocol.js).
 *
 *  Navigateur ──WebSocket──► serveur Node ──TCP──► broker MQTT ◄── autres nœuds
 *             (tunnel /mqtt, voir server/tunnel.js)
 *
 * Tout passe par un seul topic. On s'annonce régulièrement (il n'y a pas de message de
 * départ) et un nœud qui ne s'annonce plus pendant PEER_TIMEOUT est considéré parti.
 *
 * Événements émis :
 *  - « status »  : 'offline' | 'connecting' | 'online'
 *  - « peers »   : la liste ou l'état des pairs a changé
 *  - « catalog » (peer) : le catalogue d'un pair a été (re)reçu
 *  - « upload »  ({ peer, track }) : un pair vient de télécharger un de nos sons
 */
import { Emitter } from './emitter.js';
import { TOPIC, FileAssembler, fileMessages, fromMedia, isValidFileName, makeEnvelope, parseEnvelope, personalTopic, toMedia } from './protocol.js';

const ANNOUNCE_INTERVAL = 10_000;
const PEER_TIMEOUT = 45_000;
const INACTIVITY_TIMEOUT = 30_000;
const CATALOG_DEBOUNCE = 1200;

export class Network extends Emitter {
  /** @type {'offline'|'connecting'|'online'} */
  status = 'offline';
  /** @type {Map<string, RemotePeer>} */
  peers = new Map();
  id = '';
  error = '';

  #client = null;
  #name = '';
  #timers = [];
  #catalogTimer = null;

  constructor(library) {
    super();
    this.library = library;
    // Quand la médiathèque change, on le fait savoir (regroupé pendant une analyse).
    library.on('change', () => {
      clearTimeout(this.#catalogTimer);
      this.#catalogTimer = setTimeout(() => this.#announce(), CATALOG_DEBOUNCE);
    });
  }

  get peerList() {
    return [...this.peers.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  }

  /**
   * @param {{ id: string, name: string, tunnelUrl: string, username: string, password: string }} options
   * @param {Function} connect  `mqtt.connect` (injectable pour les tests)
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
    });
    this.#client = client;

    client.on('connect', () => {
      this.error = '';
      client.subscribe([TOPIC, personalTopic(id)], { qos: 1 });
      this.#announce();
      this.#send('catalog-request', '*', {}); // qui est là, et que partagent-ils ?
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
        this.#onMessage(payload);
      } catch (error) {
        console.warn('Message MQTT ignoré', error);
      }
    });

    this.#timers = [setInterval(() => this.#announce(), ANNOUNCE_INTERVAL), setInterval(() => this.#sweep(), 5000)];
  }

  /** Quitte : il n'existe pas de message de départ, les autres nous oublieront après un silence. */
  stop() {
    clearTimeout(this.#catalogTimer);
    this.#timers.forEach(clearInterval);
    this.#timers = [];
    const client = this.#client;
    this.#client = null;
    client?.end(false);
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
    this.#setStatus('offline');
    this.emit('peers');
  }

  setName(name) {
    this.#name = name;
    this.#announce();
  }

  /** Envoie un message du protocole et attend l'accusé du broker (QoS 1). */
  send(type, to, payload, topic = TOPIC) {
    return new Promise((resolve, reject) => {
      if (!this.#client?.connected) return reject(new Error('Non connecté au broker.'));
      const message = makeEnvelope({ from: this.id, to, type, payload });
      this.#client.publish(topic, JSON.stringify(message), { qos: 1, retain: false }, (error) => (error ? reject(error) : resolve()));
    });
  }

  #send(type, to, payload) {
    this.send(type, to, payload).catch(() => {}); // hors ligne : la prochaine annonce rattrapera
  }

  #announce() {
    this.#send('announce-presence', '*', { name: this.#name.slice(0, 100), count: this.library.tracks.size });
  }

  /* ------------------------------- Réception ------------------------------- */

  #onMessage(raw) {
    const message = parseEnvelope(raw, this.id);
    if (!message) return;
    const { from, type, payload } = message;

    switch (type) {
      case 'announce-presence':
        this.#onPresence(from, payload);
        break;
      case 'catalog-request':
        this.#send('catalog-response', from, { media: toMedia(this.library.publicCatalog()) });
        break;
      case 'catalog-response': {
        const tracks = fromMedia(payload);
        if (!tracks) break;
        const peer = this.#touch(from, from);
        peer.setCatalog(tracks);
        break;
      }
      case 'file-request':
        if (isValidFileName(payload.name)) this.#sendFile(from, payload.name, payload.direct === true);
        break;
      case 'file-response':
      case 'file-chunk':
        this.peers.get(from)?.onFileMessage(type, payload);
        break;
    }
    if (this.peers.has(from)) this.peers.get(from).lastSeen = Date.now();
  }

  #onPresence(id, { name, count }) {
    const known = this.peers.has(id);
    const peer = this.#touch(id, typeof name === 'string' && name.trim() ? name : id);
    const announced = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : peer.trackCount;
    const changed = !known || announced !== peer.announcedCount;
    peer.name = String(name ?? '').trim().slice(0, 40) || peer.name;
    peer.announcedCount = announced;
    if (!peer.catalog) peer.trackCount = announced;
    this.emit('peers');
    // Nouveau venu, ou sa médiathèque a changé : on relit son catalogue.
    if (changed) this.#send('catalog-request', id, {});
  }

  /** Retrouve (ou crée) un pair et note qu'il vient de se manifester. */
  #touch(id, name) {
    let peer = this.peers.get(id);
    if (!peer) {
      peer = new RemotePeer(this, id, String(name).slice(0, 40));
      this.peers.set(id, peer);
    }
    peer.lastSeen = Date.now();
    return peer;
  }

  #sweep() {
    const now = Date.now();
    let removed = false;
    for (const [id, peer] of this.peers) {
      if (now - peer.lastSeen > PEER_TIMEOUT) {
        peer.close();
        this.peers.delete(id);
        removed = true;
      }
    }
    if (removed) this.emit('peers');
  }

  /* -------------------------------- Envoi ---------------------------------- */

  /** Un fichier introuvable ne reçoit aucune réponse (spécification). */
  async #sendFile(to, name, direct) {
    try {
      const track = this.library.trackList.find((t) => t.fileName === name);
      if (!track) return;
      const topic = direct ? personalTopic(to) : TOPIC;
      const file = await this.library.getFile(track.id);
      for await (const { type, payload } of fileMessages(name, file)) await this.send(type, to, payload, topic);
      const peer = this.peers.get(to);
      if (peer) this.emit('upload', { peer, track });
    } catch {
      /* envoi interrompu : le demandeur abandonnera au bout de 30 s */
    }
  }

  #setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.emit('status', status);
  }
}

/* -------------------------------------------------------------------------- */

/** Un autre nœud vu à travers le broker : catalogue et téléchargements. */
export class RemotePeer {
  /** 'connected' tant qu'il s'annonce, 'disconnected' une fois oublié. */
  state = 'connected';
  /** @type {Array|null} catalogue distant (null tant qu'il n'est pas reçu) */
  catalog = null;
  trackCount = 0;
  announcedCount = null;
  lastSeen = Date.now();

  #transfers = new Map(); // nom de fichier → transfert en cours

  constructor(network, id, name) {
    this.network = network;
    this.id = id;
    this.name = name || 'Anonyme';
  }

  setCatalog(catalog) {
    this.catalog = catalog;
    this.trackCount = catalog.length;
    this.network.emit('catalog', this);
    this.network.emit('peers');
  }

  close() {
    this.state = 'disconnected';
    for (const transfer of [...this.#transfers.values()]) transfer.reject(new Error(`${this.name} s'est déconnecté.`));
  }

  /**
   * Télécharge un son du pair (identifié par son nom de fichier).
   * @param {string} name
   * @param {(received: number, total: number) => void} [onProgress]
   * @returns {Promise<{ blob: Blob, name: string }>}
   */
  requestFile(name, onProgress) {
    if (this.#transfers.has(name)) return Promise.reject(new Error('Ce son est déjà en cours de téléchargement.'));
    return new Promise((resolve, reject) => {
      let timer;
      const armTimeout = () => {
        clearTimeout(timer);
        timer = setTimeout(() => transfer.reject(new Error(`${this.name} n'a pas répondu (fichier introuvable ou nœud occupé).`)), INACTIVITY_TIMEOUT);
      };
      const settle = (fn) => (value) => {
        clearTimeout(timer);
        this.#transfers.delete(name);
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
      this.#transfers.set(name, transfer);
      this.network.send('file-request', this.id, { name, direct: true }).then(armTimeout, (error) => transfer.reject(error));
    });
  }

  onFileMessage(type, payload) {
    const transfer = typeof payload.name === 'string' ? this.#transfers.get(payload.name) : null;
    if (!transfer) return;
    try {
      const result = transfer.assembler.push(type, payload);
      transfer.onActivity();
      if (result.done) transfer.resolve({ blob: new Blob(result.parts, { type: mimeFromName(payload.name) }), name: payload.name });
    } catch (error) {
      transfer.reject(error);
    }
  }
}

function mimeFromName(name) {
  const ext = name.split('.').pop()?.toLowerCase();
  return { mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac' }[ext] ?? 'application/octet-stream';
}
