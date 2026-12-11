/**
 * Configuration du serveur.
 *
 * Les identifiants du broker MQTT ne sont PAS dans le dépôt : ils viennent de
 * `config.local.json` (ignoré par git, modèle : config.example.json) ou des
 * variables d'environnement MQTT_HOST, MQTT_PORT, MQTT_USER, MQTT_PASS.
 */
import { readFileSync } from 'node:fs';

function readLocalConfig() {
  try {
    return JSON.parse(readFileSync(new URL('../config.local.json', import.meta.url), 'utf8'));
  } catch {
    return {};
  }
}

export function loadConfig(env = process.env, local = readLocalConfig()) {
  const mqtt = local.mqtt ?? {};
  return {
    port: Number(env.PORT) || 3000,
    host: env.HOST || '0.0.0.0',
    mqtt: {
      host: env.MQTT_HOST || mqtt.host || 'mqtt.blue.section-inf.ch',
      port: Number(env.MQTT_PORT || mqtt.port) || 1883,
      username: env.MQTT_USER ?? mqtt.username ?? '',
      password: env.MQTT_PASS ?? mqtt.password ?? '',
    },
  };
}
