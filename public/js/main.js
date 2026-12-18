/**
 * Point d'entrée : crée les modèles (médiathèque, lecteur, réseau),
 * gère les réglages, la navigation (#/library, #/peer/<id>, #/settings)
 * et les actions transverses (ajout de dossier, import d'un son).
 */
import { Emitter } from './core/emitter.js';
import { db } from './core/db.js';
import { Library, supportsFolderAccess } from './core/library.js';
import { openFolderPicker } from './ui/folderPicker.js';
import { Player } from './core/player.js';
import { Network } from './core/network.js';
import { Playlists } from './core/playlists.js';
import { safeFileName } from './core/protocol.js';
import { plural } from './core/format.js';
import { replace } from './ui/dom.js';
import { toast } from './ui/components.js';
import { mountSidebar } from './ui/sidebar.js';
import { mountPlayerBar } from './ui/playerBar.js';
import { showOnboarding } from './ui/onboarding.js';
import { libraryView } from './ui/views/libraryView.js';
import { peerView } from './ui/views/peerView.js';
import { playlistView } from './ui/views/playlistView.js';
import { settingsView } from './ui/views/settingsView.js';

class App extends Emitter {
  library = new Library();
  player = new Player(this.library);
  network = new Network(this.library);
  playlists = new Playlists(this.library);

  /** Le serveur Node de cette page relaie vers le broker MQTT (voir server/tunnel.js). */
  tunnelUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/mqtt`;
  settings = { name: '', sharing: true, peerId: randomPeerId(), onboarded: false };
  /** Infos du broker affichées dans les réglages (renseignées au démarrage du réseau). */
  broker = { host: '', port: 0 };
  route = { name: 'library', params: {} };

  /** Imports en cours ou terminés, par « idPair:idMorceau ». */
  imports = new Map();

  #view = null;

  toast = toast;
  importKey = (peerId, trackId) => `${peerId}:${trackId}`;

  async start() {
    const { signalingUrl, ...saved } = (await db.get('kv', 'settings')) ?? {}; // « signalingUrl » : ancien réglage WebRTC
    this.settings = { ...this.settings, ...saved };
    await db.set('kv', 'settings', this.settings); // mémorise l'identifiant de pair généré au premier lancement

    await this.playlists.init();
    await this.library.detectServerFs(); // avant l'affichage : les messages d'accueil en dépendent

    mountSidebar(this);
    mountPlayerBar(this);
    window.addEventListener('hashchange', () => this.#route());
    // Fichiers ajoutés dans un dossier pendant que l'application était en arrière-plan.
    let lastScan = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || Date.now() - lastScan < 30_000) return;
      lastScan = Date.now();
      this.library.scanAll();
    });
    this.#route();
    this.#bindGlobalEvents();

    await this.player.init();
    this.library
      .init()
      .then(() => this.#autoGrantOnFirstClick())
      .catch((error) => toast(`Chargement de la médiathèque impossible : ${error.message}`, 'error'));

    if (!this.settings.onboarded) await showOnboarding(this);
    this.reconnect();
  }

  /* -------------------------------------------------------------- Réglages */

  async updateSettings(patch) {
    const previous = this.settings;
    this.settings = { ...previous, ...patch };
    await db.set('kv', 'settings', this.settings);
    this.emit('settings', this.settings);

    if (!this.settings.onboarded) return;
    if (patch.name !== undefined && patch.name !== previous.name) this.network.setName(this.settings.name);
    if (patch.sharing !== undefined && patch.sharing !== previous.sharing) this.reconnect();
  }

  /** (Re)connecte au broker MQTT, ou se déconnecte si le partage est désactivé. */
  async reconnect() {
    this.network.stop();
    if (!this.settings.sharing) return;
    try {
      const [{ mqtt, broker }, { connect }] = await Promise.all([
        fetch('/api/config').then((r) => r.json()),
        import('/vendor/mqtt.js'),
      ]);
      this.broker = broker;
      this.emit('settings', this.settings);
      if (!this.settings.sharing) return; // désactivé pendant le chargement
      await this.network.start(
        { id: this.settings.peerId, name: this.settings.name, tunnelUrl: this.tunnelUrl, ...mqtt },
        connect,
      );
    } catch (error) {
      toast(`Connexion au broker MQTT impossible : ${error.message}`, 'error', 8000);
    }
  }

  /* ---------------------------------------------------------------- Actions */

  async addFolder() {
    try {
      let location;
      if (supportsFolderAccess) location = await this.library.addFolder();
      else if (this.library.serverFs) {
        const path = await openFolderPicker(); // Firefox, Safari : le serveur lit le dossier
        if (!path) return;
        location = await this.library.addServerFolder(path);
      } else location = await this.library.addFiles(await pickFilesFallback());
      if (!location) return;
      const count = this.library.countTracks(location.id);
      if (count > 0) toast(`« ${location.name} » ajouté : ${plural(count, 'titre trouvé', 'titres trouvés')}.`, 'success');
      else toast(`Aucun fichier audio dans « ${location.name} ». Vérifiez que c'est bien le bon dossier (MP3, FLAC, OGG, WAV, M4A…).`, 'error', 9000);
    } catch (error) {
      if (error.name !== 'AbortError') toast(error.message, 'error');
    }
  }

  /**
   * Les dossiers sont mémorisés, mais Chrome redemande l'accès à chaque session.
   * Le navigateur exige un geste de l'utilisateur : on réutilise donc le premier
   * clic, où qu'il soit, pour afficher la demande (au lieu d'obliger à chercher le bouton).
   */
  #autoGrantOnFirstClick() {
    if (this.library.pendingLocations.length === 0) return;
    const handler = () => {
      document.removeEventListener('pointerdown', handler, true);
      if (this.library.pendingLocations.length > 0) this.grantAccess();
    };
    document.addEventListener('pointerdown', handler, true);
  }

  async grantAccess() {
    try {
      await this.library.grantAccess();
    } catch (error) {
      toast(`Autorisation impossible : ${error.message}`, 'error');
    }
  }

  /** Importe un son d'une médiathèque distante dans la médiathèque locale. */
  async importTrack(peer, track, { quiet = false } = {}) {
    if (!peer) return;
    const key = this.importKey(peer.id, track.id);
    if (this.imports.get(key)?.state === 'progress') return;
    if (this.library.fingerprints.has(track.fingerprint)) {
      if (!quiet) toast(`« ${track.title} » est déjà dans votre médiathèque.`, 'info');
      return;
    }

    const notify = () => this.emit('import', { peerId: peer.id, trackId: track.id });
    const setJob = (job) => {
      this.imports.set(key, job);
      notify();
    };

    try {
      await this.library.prepareImport(); // demande d'écriture : doit suivre le clic immédiatement
    } catch (error) {
      toast(error.message, 'error');
      return;
    }

    setJob({ state: 'progress', progress: 0 });
    let lastUpdate = 0;
    try {
      const { blob, name } = await peer.requestFile(track.id, (received, total) => {
        const now = performance.now();
        if (now - lastUpdate < 120) return; // limite les redessins
        lastUpdate = now;
        setJob({ state: 'progress', progress: total ? received / total : 0 });
      });
      setJob({ state: 'progress', progress: 1 });
      await this.library.importFile(blob, safeFileName(name || track.fileName), track.fingerprint);
      setJob({ state: 'done' });
      if (!quiet) toast(`« ${track.title} » a été ajouté à votre médiathèque.`, 'success');
    } catch (error) {
      setJob({ state: 'error' });
      toast(`Import de « ${track.title} » échoué : ${error.message}`, 'error', 6000);
    }
  }

  /* ------------------------------------------------------------- Navigation */

  #route() {
    const [, name = 'library', param] = location.hash.split('/');
    const routes = {
      library: () => libraryView(this),
      settings: () => settingsView(this),
      peer: () => peerView(this, { id: decodeURIComponent(param ?? '') }),
      playlist: () => playlistView(this, { id: decodeURIComponent(param ?? '') }),
    };
    if (!routes[name]) {
      location.hash = '#/library';
      return;
    }

    this.route = { name, params: ['peer', 'playlist'].includes(name) ? { id: decodeURIComponent(param ?? '') } : {} };
    this.#view?.destroy();
    this.#view = routes[name]();

    const main = document.getElementById('main');
    replace(main, this.#view.el);
    main.scrollTop = 0;
    document.getElementById('app').classList.remove('nav-open');
    this.emit('route', this.route);
  }

  /* ------------------------------------------------------ Événements globaux */

  #bindGlobalEvents() {
    this.player.on('error', (message) => toast(message, 'error'));
    this.network.on('upload', ({ peer, track }) => toast(`${peer.name} a importé « ${track.title} ».`));

    // Menu mobile : fermeture en cliquant à côté.
    const appEl = document.getElementById('app');
    const scrim = document.getElementById('scrim');
    new MutationObserver(() => (scrim.hidden = !appEl.classList.contains('nav-open'))).observe(appEl, {
      attributes: true,
      attributeFilter: ['class'],
    });
    scrim.addEventListener('click', () => appEl.classList.remove('nav-open'));

    // Raccourcis clavier : Espace = lecture/pause, « / » = recherche, Alt+←/→ = précédent/suivant.
    document.addEventListener('keydown', (event) => {
      const typing = event.target.closest('input, textarea, [contenteditable]');
      if (typing) return;
      if (event.code === 'Space' && !event.target.closest('button, a')) {
        event.preventDefault();
        this.player.toggle();
      } else if (event.key === '/') {
        event.preventDefault();
        document.querySelector('[data-search]')?.focus();
      } else if (event.altKey && event.key === 'ArrowRight') {
        this.player.next();
      } else if (event.altKey && event.key === 'ArrowLeft') {
        this.player.previous();
      }
    });
  }
}

function randomPeerId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Navigateurs sans File System Access API : sélection de dossier via <input>. */
function pickFilesFallback() {
  return new Promise((resolve, reject) => {
    const input = Object.assign(document.createElement('input'), { type: 'file', multiple: true });
    input.webkitdirectory = true;
    input.addEventListener('change', () => resolve(input.files));
    input.addEventListener('cancel', () => reject(new DOMException('Annulé', 'AbortError')));
    input.click();
  });
}

new App().start().catch((error) => {
  console.error(error);
  toast(`Erreur au démarrage : ${error.message}`, 'error', 10_000);
});
