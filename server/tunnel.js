/**
 * Tunnel WebSocket → TCP vers le broker MQTT.
 *
 * Le broker n'accepte que du MQTT « brut » (port 1883) et un navigateur ne sait
 * pas ouvrir de socket TCP. Ce tunnel relaie donc, octet pour octet, ce que le
 * navigateur envoie en WebSocket vers le broker, et inversement. Le serveur ne
 * lit ni ne modifie les paquets MQTT : la librairie `mqtt` du navigateur parle
 * directement au broker.
 *
 * La destination est fixée par la configuration : ce n'est pas un proxy ouvert.
 */
import { connect } from 'node:net';
import { WebSocketServer } from 'ws';

const MAX_MESSAGE = 16 * 1024 * 1024;
const HIGH_WATER_MARK = 4 * 1024 * 1024;

export function attachTunnel(server, { path, target, createConnection = connect }) {
  const wss = new WebSocketServer({ server, path, maxPayload: MAX_MESSAGE });

  wss.on('connection', (ws) => {
    const socket = createConnection({ host: target.host, port: target.port });
    const pending = [];
    let open = false;

    socket.on('connect', () => {
      open = true;
      for (const data of pending.splice(0)) socket.write(data);
    });
    socket.on('data', (data) => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(data);
      // Contrôle de flux : on suspend le broker tant que le navigateur n'a pas écoulé ses données.
      if (ws.bufferedAmount > HIGH_WATER_MARK) {
        socket.pause();
        const resume = setInterval(() => {
          if (ws.readyState !== ws.OPEN || ws.bufferedAmount < HIGH_WATER_MARK / 4) {
            clearInterval(resume);
            socket.resume();
          }
        }, 50);
      }
    });
    socket.on('close', () => ws.close());
    socket.on('error', () => ws.close(1011, 'Broker injoignable'));

    ws.on('message', (data) => (open ? socket.write(data) : pending.push(data)));
    ws.on('close', () => socket.destroy());
    ws.on('error', () => socket.destroy());
  });

  return wss;
}
