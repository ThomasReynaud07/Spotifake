//! Configuration du serveur.
//!
//! Les identifiants du broker MQTT ne sont PAS dans le dépôt : ils viennent de
//! `config.local.json` (ignoré par git, modèle : config.example.json) ou des
//! variables d'environnement MQTT_HOST, MQTT_PORT, MQTT_USER, MQTT_PASS.

use serde::Deserialize;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Default, Deserialize)]
struct LocalMqtt {
    host: Option<String>,
    port: Option<u16>,
    username: Option<String>,
    password: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct LocalConfig {
    mqtt: Option<LocalMqtt>,
}

#[derive(Clone, Debug)]
pub struct Mqtt {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub host: String,
    pub port: u16,
    pub root: PathBuf,
    pub mqtt: Mqtt,
}

/// `env` est injectable pour les tests.
pub fn load_with(root: &Path, env: impl Fn(&str) -> Option<String>, local_json: Option<&str>) -> Config {
    let local: LocalConfig = local_json.and_then(|text| serde_json::from_str(text).ok()).unwrap_or_default();
    let mqtt = local.mqtt.unwrap_or_default();
    let non_empty = |key: &str| env(key).filter(|v| !v.is_empty());
    Config {
        host: non_empty("HOST").unwrap_or_else(|| "0.0.0.0".into()),
        port: non_empty("PORT").and_then(|v| v.parse().ok()).unwrap_or(3000),
        root: root.to_path_buf(),
        mqtt: Mqtt {
            host: non_empty("MQTT_HOST").or(mqtt.host).unwrap_or_else(|| "mqtt.blue.section-inf.ch".into()),
            port: non_empty("MQTT_PORT").and_then(|v| v.parse().ok()).or(mqtt.port).unwrap_or(1883),
            username: env("MQTT_USER").or(mqtt.username).unwrap_or_default(),
            password: env("MQTT_PASS").or(mqtt.password).unwrap_or_default(),
        },
    }
}

pub fn load() -> Config {
    let root = std::env::var("SPOTIFAKE_ROOT").map(PathBuf::from).unwrap_or_else(|_| std::env::current_dir().expect("dossier courant"));
    let local = std::fs::read_to_string(root.join("config.local.json")).ok();
    load_with(&root, |key| std::env::var(key).ok(), local.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn les_variables_d_environnement_priment_sur_le_fichier_local() {
        let local = r#"{"mqtt":{"host":"fichier","port":1884,"username":"u","password":"p"}}"#;
        let env = |k: &str| match k {
            "MQTT_HOST" => Some("env-host".to_string()),
            "PORT" => Some("4000".to_string()),
            _ => None,
        };
        let cfg = load_with(Path::new("."), env, Some(local));
        assert_eq!(cfg.mqtt.host, "env-host");
        assert_eq!(cfg.mqtt.port, 1884);
        assert_eq!(cfg.mqtt.username, "u");
        assert_eq!(cfg.port, 4000);
    }

    #[test]
    fn valeurs_par_defaut_sans_fichier() {
        let cfg = load_with(Path::new("."), |_| None, None);
        assert_eq!(cfg.mqtt.host, "mqtt.blue.section-inf.ch");
        assert_eq!(cfg.mqtt.port, 1883);
        assert_eq!(cfg.port, 3000);
        assert_eq!(cfg.host, "0.0.0.0");
        assert_eq!(cfg.mqtt.username, "");
    }
}
