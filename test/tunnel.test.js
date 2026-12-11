import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { WebSocket } from 'ws';
import { attachTunnel } from '../server/tunnel.js';
import { loadConfig } from '../server/config.js';

test('le tunnel relaie les octets dans les deux sens', async () => {
  // Faux « broker » : renvoie en majuscules ce qu'il reçoit.
  const broker = createTcpServer((socket) => socket.on('data', (d) => socket.write(d.toString().toUpperCase())));
  await new Promise((r) => broker.listen(0, '127.0.0.1', r));
  const http = createServer();
  const wss = attachTunnel(http, { path: '/mqtt', target: { host: '127.0.0.1', port: broker.address().port } });
  await new Promise((r) => http.listen(0, '127.0.0.1', r));

  const ws = new WebSocket(`ws://127.0.0.1:${http.address().port}/mqtt`, 'mqtt');
  const reply = await new Promise((resolve, reject) => {
    ws.on('open', () => ws.send(Buffer.from('bonjour')));
    ws.on('message', (data) => resolve(data.toString()));
    ws.on('error', reject);
  });
  assert.equal(reply, 'BONJOUR');

  ws.close();
  wss.close();
  http.close();
  broker.close();
});

test('la configuration lit les variables d’environnement avant le fichier local', () => {
  const config = loadConfig({ MQTT_USER: 'env' }, { mqtt: { username: 'fichier', password: 'pw', port: 1884 } });
  assert.equal(config.mqtt.username, 'env');
  assert.equal(config.mqtt.password, 'pw');
  assert.equal(config.mqtt.port, 1884);
  assert.equal(config.mqtt.host, 'mqtt.blue.section-inf.ch');
});
