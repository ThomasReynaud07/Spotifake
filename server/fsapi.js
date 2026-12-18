/**
 * API « dossiers » : le serveur lit lui-même les dossiers de musique.
 *
 * Pourquoi : Firefox et Safari n'offrent pas l'accès à un dossier depuis la page (File System
 * Access API). Le serveur tourne sur la machine de l'utilisateur : il peut lister et lire les
 * fichiers, et la page ne parle plus qu'en HTTP vers localhost.
 *
 *  GET    /api/fs/status
 *  GET    /api/fs/browse?path=            sous-dossiers d'un dossier (sélecteur de dossier)
 *  GET    /api/fs/folders                 dossiers enregistrés
 *  POST   /api/fs/folders   { path }      enregistre un dossier
 *  DELETE /api/fs/folders/:id             le retire (les fichiers ne sont pas touchés)
 *  GET    /api/fs/files?folder=:id        fichiers audio (récursif)
 *  GET    /api/fs/file?folder=:id&path=   un fichier (requêtes Range acceptées)
 *  POST   /api/fs/import?folder=:id&name= enregistre un son reçu dans <dossier>/Importés/
 *
 * Sécurité : le serveur écoute sur toutes les interfaces, mais cette API ne répond qu'à la
 * machine locale (adresse source ET nom d'hôte), refuse les requêtes d'une autre origine, ne sert
 * que des fichiers audio situés dans un dossier enregistré (liens symboliques résolus) et ne
 * suit pas les liens symboliques lors du parcours.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync, writeFileSync } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

export const IMPORT_SUBFOLDER = 'Importés';
const AUDIO_MIME = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  weba: 'audio/webm',
};

const extOf = (name) => name.split('.').pop().toLowerCase();
export const isAudioName = (name) => !name.startsWith('.') && name.includes('.') && extOf(name) in AUDIO_MIME;

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Requête venant bien de cette machine (et non d'un autre ordinateur du réseau ou d'une page tierce). */
export function isLocalRequest(req) {
  if (!LOOPBACK.has(req.socket.remoteAddress ?? '')) return false;
  const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
  if (!LOCAL_HOSTS.has(host)) return false; // protège du « DNS rebinding »
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const idOf = (path) => createHash('sha1').update(path).digest('hex').slice(0, 12);

/** Chemin relatif (« a/b.mp3 ») → absolu, ou null s'il sort du dossier. */
export function insideRoot(root, relative) {
  const target = resolve(root, ...String(relative).split('/'));
  return target === root || target.startsWith(root + sep) ? target : null;
}

/** Nom libre dans un dossier : « a.mp3 », puis « a (1).mp3 », « a (2).mp3 »… */
async function availableName(dir, name) {
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 0; n < 1000; n++) {
    const candidate = n === 0 ? name : `${stem} (${n})${ext}`;
    try {
      await stat(join(dir, candidate));
    } catch {
      return candidate;
    }
  }
  throw new HttpError(409, 'Trop de fichiers du même nom.');
}

export function createFsApi({ storeFile, home = homedir() }) {
  /** @type {{ id: string, name: string, path: string }[]} */
  let folders = [];
  try {
    folders = JSON.parse(readFileSync(storeFile, 'utf8')).folders ?? [];
  } catch {
    /* premier lancement */
  }
  const save = () => writeFileSync(storeFile, JSON.stringify({ folders }, null, 2));
  const folderOf = (id) => {
    const folder = folders.find((f) => f.id === id);
    if (!folder) throw new HttpError(404, 'Dossier inconnu.');
    return folder;
  };

  const json = (res, status, body) =>
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));

  async function readJson(req) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024) throw new HttpError(413, 'Requête trop grande.');
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      throw new HttpError(400, 'JSON invalide.');
    }
  }

  async function* walk(root, relative = '') {
    let entries;
    try {
      entries = await readdir(join(root, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) yield* walk(root, rel);
      else if (entry.isFile() && isAudioName(entry.name)) yield rel;
    }
  }

  /* ------------------------------------------------------------ Routes */

  async function browse(url) {
    const path = resolve(url.searchParams.get('path') || home);
    let entries;
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch {
      throw new HttpError(404, 'Dossier illisible.');
    }
    const dirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => ({ name: e.name, path: join(path, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }));
    const parent = dirname(path);
    return { path, parent: parent === path ? null : parent, home, dirs };
  }

  async function addFolder(req) {
    const { path } = await readJson(req);
    if (typeof path !== 'string' || !path) throw new HttpError(400, 'Chemin manquant.');
    let real;
    try {
      real = await realpath(resolve(path));
      if (!(await stat(real)).isDirectory()) throw new Error();
    } catch {
      throw new HttpError(400, 'Ce dossier n’existe pas.');
    }
    if (folders.some((f) => f.path === real)) throw new HttpError(409, `« ${basename(real)} » fait déjà partie de votre médiathèque.`);
    const folder = { id: idOf(real), name: basename(real) || real, path: real };
    folders.push(folder);
    save();
    return folder;
  }

  async function listFiles(url) {
    const folder = folderOf(url.searchParams.get('folder'));
    const files = [];
    for await (const path of walk(folder.path)) {
      try {
        const info = await stat(join(folder.path, path));
        files.push({ path, name: basename(path), size: info.size, mtime: Math.floor(info.mtimeMs) });
      } catch {
        /* disparu entre-temps */
      }
    }
    return files;
  }

  async function sendFile(req, res, url) {
    const folder = folderOf(url.searchParams.get('folder'));
    const relative = url.searchParams.get('path') ?? '';
    const target = insideRoot(folder.path, relative);
    if (!target || !isAudioName(basename(target))) throw new HttpError(403, 'Fichier refusé.');
    let real;
    let info;
    try {
      real = await realpath(target);
      info = await stat(real);
    } catch {
      throw new HttpError(404, 'Fichier introuvable.');
    }
    // Un lien symbolique ne doit pas permettre de sortir du dossier enregistré.
    if (!real.startsWith(folder.path + sep) || !info.isFile()) throw new HttpError(403, 'Fichier refusé.');

    const headers = {
      'Content-Type': AUDIO_MIME[extOf(target)],
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
      'Last-Modified': info.mtime.toUTCString(),
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    let start = 0;
    let end = info.size - 1;
    let status = 200;
    if (range && (range[1] || range[2])) {
      if (range[1] === '') {
        start = Math.max(0, info.size - Number(range[2])); // « les N derniers octets »
      } else {
        start = Number(range[1]);
        if (range[2]) end = Math.min(end, Number(range[2]));
      }
      if (start > end || start >= info.size) {
        return res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end();
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
    }
    headers['Content-Length'] = info.size === 0 ? 0 : end - start + 1;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || info.size === 0) return res.end();
    const handle = await open(real, 'r');
    const stream = handle.createReadStream({ start, end, autoClose: true });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }

  async function importFile(req, url) {
    const folder = folderOf(url.searchParams.get('folder'));
    const name = String(url.searchParams.get('name') ?? '');
    if (!name || /[/\\\u0000]/.test(name) || name.startsWith('.') || !isAudioName(name)) throw new HttpError(400, 'Nom de fichier invalide.');
    const { mkdir } = await import('node:fs/promises');
    const dir = join(folder.path, IMPORT_SUBFOLDER);
    await mkdir(dir, { recursive: true });
    const finalName = await availableName(dir, name);
    const target = join(dir, finalName);
    try {
      await pipeline(req, createWriteStream(target, { flags: 'wx' }));
    } catch (error) {
      const { rm } = await import('node:fs/promises');
      await rm(target, { force: true });
      throw error;
    }
    const info = await stat(target);
    return { path: `${IMPORT_SUBFOLDER}/${finalName}`, name: finalName, size: info.size, mtime: Math.floor(info.mtimeMs) };
  }

  /** Traite la requête si elle vise /api/fs/. Retourne false sinon. */
  async function handle(req, res, url) {
    if (!url.pathname.startsWith('/api/fs/')) return false;
    try {
      if (!isLocalRequest(req)) throw new HttpError(403, 'Cette API n’est disponible que sur la machine qui exécute Spotifake.');
      const route = url.pathname.slice('/api/fs/'.length);
      const method = req.method;

      if (route === 'status' && method === 'GET') json(res, 200, { enabled: true, home });
      else if (route === 'browse' && method === 'GET') json(res, 200, await browse(url));
      else if (route === 'folders' && method === 'GET') json(res, 200, folders);
      else if (route === 'folders' && method === 'POST') json(res, 201, await addFolder(req));
      else if (route.startsWith('folders/') && method === 'DELETE') {
        const folder = folderOf(decodeURIComponent(route.slice('folders/'.length)));
        folders = folders.filter((f) => f !== folder);
        save();
        json(res, 200, { ok: true });
      } else if (route === 'files' && method === 'GET') json(res, 200, await listFiles(url));
      else if (route === 'file' && (method === 'GET' || method === 'HEAD')) await sendFile(req, res, url);
      else if (route === 'import' && method === 'POST') json(res, 201, await importFile(req, url));
      else throw new HttpError(404, 'Route inconnue.');
    } catch (error) {
      if (res.headersSent) return res.destroy(), true;
      const status = error instanceof HttpError ? error.status : 500;
      json(res, status, { error: error instanceof HttpError ? error.message : 'Erreur du serveur.' });
    }
    return true;
  }

  return { handle, get folders() { return folders; } };
}
