//! Serveur Spotifake :
//!  - sert les fichiers statiques de l'application (dossier public/),
//!  - expose /api/config (identifiants du broker MQTT, jamais dans le dépôt),
//!  - API /api/fs/* : lecture des dossiers de musique par le serveur (fsapi.rs),
//!  - API /api/yt/* : conversion YouTube → MP3 en local (youtube.rs),
//!  - tunnel WebSocket /mqtt vers le broker MQTT (tunnel.rs).
//!
//! Usage : `npm start` (ou `cargo run --release`) puis ouvrir http://localhost:3000

mod config;
mod fsapi;
mod meta;
mod statics;
mod tunnel;
mod youtube;

use axum::{extract::State, routing::get, Json, Router};
use std::net::{IpAddr, SocketAddr};

async fn api_config(State(mqtt): State<config::Mqtt>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "broker": { "host": mqtt.host, "port": mqtt.port },
        "mqtt": { "username": mqtt.username, "password": mqtt.password },
    }))
}

pub fn build_app(config: &config::Config) -> Router {
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let fs = fsapi::FsState::new(config.root.join("folders.local.json"), home);
    let yt = youtube::state(fs.clone());

    Router::new()
        .route("/api/config", get(api_config).with_state(config.mqtt.clone()))
        .route("/mqtt", get(tunnel::handler).with_state(config.mqtt.clone()))
        .nest("/api/fs", fsapi::router(fs))
        .nest("/api/yt", youtube::router(yt))
        .fallback_service(get(statics::serve).with_state(config.root.join("public")))
}

#[tokio::main]
async fn main() {
    let config = config::load();
    let app = build_app(&config);

    let ip: IpAddr = config.host.parse().unwrap_or_else(|_| "0.0.0.0".parse().unwrap());
    let listener = match tokio::net::TcpListener::bind(SocketAddr::new(ip, config.port)).await {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("Impossible d'écouter sur {}:{} : {error}", config.host, config.port);
            std::process::exit(1);
        }
    };

    println!("\n  Spotifake est lancé 🎧\n");
    println!("  Application   http://localhost:{}", config.port);
    println!(
        "  Broker MQTT   {}:{}{}",
        config.mqtt.host,
        config.mqtt.port,
        if config.mqtt.username.is_empty() { "  ⚠ identifiants manquants (config.local.json)" } else { "" }
    );
    for (tool, hint) in [("yt-dlp", "brew install yt-dlp"), ("ffmpeg", "brew install ffmpeg")] {
        if youtube::find_tool(tool).is_none() {
            println!("  YouTube → MP3 indisponible : {tool} absent ({hint})");
        }
    }
    println!();

    axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await.expect("serveur");
}
