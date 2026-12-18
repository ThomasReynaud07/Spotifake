/**
 * Serveur Spotifake :
 *  - sert les fichiers statiques de l'application (dossier /public),
 *  - expose /api/config (identifiants du broker MQTT, jamais dans le dépôt),
 *  - API /api/fs/* : lecture des dossiers de musique par le serveur (voir fsapi.js),
 *  - tunnel WebSocket /mqtt vers le broker MQTT (voir tunnel.js).
 *
 * Usage : `npm start` puis ouvrir http://localhost:3000
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { createFsApi } from './fsapi.js';
import { attachTunnel } from './tunnel.js';

const config = loadConfig();
const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const fsApi = createFsApi({ storeFile: fileURLToPath(new URL('../folders.local.json', import.meta.url)) });
const MQTT_LIB = fileURLToPath(new URL('../node_modules/mqtt/dist/mqtt.esm.js', import.meta.url));

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

const send = (res, status, type, body) => res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache' }).end(body);

const server = createServer(async (req, res) => {
  try {
    if (await fsApi.handle(req, res, new URL(req.url, 'http://localhost'))) return;
    let pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);

    if (pathname === '/api/config') {
      const { host, port, username, password } = config.mqtt;
      return send(res, 200, MIME_TYPES['.json'], JSON.stringify({ broker: { host, port }, mqtt: { username, password } }));
    }
    if (pathname === '/vendor/mqtt.js') return send(res, 200, MIME_TYPES['.js'], await readFile(MQTT_LIB));

    if (pathname.endsWith('/')) pathname += 'index.html';

    // normalize() supprime les « .. » : impossible de sortir de /public.
    const filePath = join(PUBLIC_DIR, normalize(pathname));
    if (!filePath.startsWith(PUBLIC_DIR.replace(/[\\/]$/, '') + sep)) {
      return send(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
    }
    send(res, 200, MIME_TYPES[extname(filePath)] ?? 'application/octet-stream', await readFile(filePath));
  } catch {
    send(res, 404, 'text/plain; charset=utf-8', 'Not found');
  }
});

attachTunnel(server, { path: '/mqtt', target: config.mqtt });

server.listen(config.port, config.host, () => {
  const lanAddresses = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);

  console.log('\n  Spotifake est lancé 🎧\n');
  console.log(`  Application   http://localhost:${config.port}`);
  for (const ip of lanAddresses) console.log(`  Sur le réseau http://${ip}:${config.port}`);
  console.log(`  Broker MQTT   ${config.mqtt.host}:${config.mqtt.port}${config.mqtt.username ? '' : '  ⚠ identifiants manquants (config.local.json)'}\n`);
});
