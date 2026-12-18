//! Conversion « lien YouTube → MP3 » en local, avec yt-dlp et ffmpeg installés sur la machine.
//!
//!  GET  /api/yt/status           outils disponibles et dossier de destination
//!  POST /api/yt/convert { url }  démarre une conversion → { id, folderId, folderName }
//!  GET  /api/yt/jobs/{id}        progression : running | done | error
//!
//! Réservé à la machine locale (comme /api/fs). Le MP3 est écrit dans le dossier
//! « ~/Music/Spotifake/YouTube », enregistré automatiquement comme dossier de la médiathèque.
//! À n'utiliser que pour du contenu que vous avez le droit de copier : les conditions d'utilisation
//! de YouTube et le droit d'auteur restent de votre responsabilité.

use crate::fsapi::{local_only, ApiError, FsState};
use axum::{
    extract::{Path as UrlPath, State},
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
};

#[derive(Clone, Serialize)]
pub struct Job {
    state: &'static str,
    percent: f32,
    step: &'static str,
    title: Option<String>,
    /// Chemin du MP3 relatif au dossier de destination.
    file: Option<String>,
    error: Option<String>,
    #[serde(rename = "folderId")]
    folder_id: String,
}

pub struct YtState {
    fs: Arc<FsState>,
    music_dir: PathBuf,
    jobs: Mutex<HashMap<String, Job>>,
    counter: AtomicU64,
}

pub fn state(fs: Arc<FsState>) -> Arc<YtState> {
    let music_dir = fs.home.join("Music").join("Spotifake").join("YouTube");
    Arc::new(YtState { fs, music_dir, jobs: Mutex::new(HashMap::new()), counter: AtomicU64::new(1) })
}

pub fn router(state: Arc<YtState>) -> Router {
    Router::new()
        .route("/status", get(status))
        .route("/convert", post(convert))
        .route("/jobs/{id}", get(job))
        .layer(axum::middleware::from_fn(local_only))
        .with_state(state)
}

/* ----------------------------------------------------------------- Outils */

/// Cherche un exécutable dans le PATH puis dans les dossiers usuels (le serveur peut être lancé
/// sans le PATH de Homebrew).
pub fn find_tool(name: &str) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(PathBuf::from(home).join(".local/bin"));
    }
    dirs.into_iter().map(|d| d.join(name)).find(|p| p.is_file())
}

/// Seuls les liens YouTube sont acceptés (https, domaines connus) : pas d'URL arbitraire.
pub fn validate_url(input: &str) -> Result<String, &'static str> {
    let url = url::Url::parse(input.trim()).map_err(|_| "Ce n’est pas un lien valide.")?;
    if url.scheme() != "https" {
        return Err("Le lien doit commencer par https://");
    }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    if !matches!(host.as_str(), "youtube.com" | "www.youtube.com" | "m.youtube.com" | "music.youtube.com" | "youtu.be") {
        return Err("Seuls les liens YouTube (youtube.com, youtu.be) sont acceptés.");
    }
    Ok(url.to_string())
}

/// « download:  42.3% » → 42.3
pub fn parse_progress(line: &str) -> Option<f32> {
    line.strip_prefix("download:")?.trim().trim_end_matches('%').trim().parse().ok()
}

/* ----------------------------------------------------------------- Routes */

async fn status(State(state): State<Arc<YtState>>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "ytdlp": find_tool("yt-dlp").is_some(),
        "ffmpeg": find_tool("ffmpeg").is_some(),
        "dir": state.music_dir,
    }))
}

#[derive(Deserialize)]
struct ConvertBody {
    url: Option<String>,
}

async fn convert(State(state): State<Arc<YtState>>, Json(body): Json<ConvertBody>) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    let url = validate_url(&body.url.unwrap_or_default()).map_err(|m| ApiError::new(StatusCode::BAD_REQUEST, m))?;
    let ytdlp = find_tool("yt-dlp").ok_or_else(|| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "yt-dlp n’est pas installé (brew install yt-dlp)."))?;
    let ffmpeg = find_tool("ffmpeg").ok_or_else(|| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "ffmpeg n’est pas installé (brew install ffmpeg)."))?;

    let folder = state.fs.ensure_folder(&state.music_dir).await?;
    let id = state.counter.fetch_add(1, Ordering::Relaxed).to_string();
    let job = Job { state: "running", percent: 0.0, step: "Téléchargement", title: None, file: None, error: None, folder_id: folder.id.clone() };
    state.jobs.lock().unwrap().insert(id.clone(), job);

    tokio::spawn(run(state.clone(), id.clone(), ytdlp, ffmpeg, folder.path.clone(), url));
    Ok((StatusCode::ACCEPTED, Json(serde_json::json!({ "id": id, "folderId": folder.id, "folderName": folder.name }))))
}

async fn job(State(state): State<Arc<YtState>>, UrlPath(id): UrlPath<String>) -> Result<Json<Job>, ApiError> {
    state.jobs.lock().unwrap().get(&id).cloned().map(Json).ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Conversion inconnue."))
}

/* ------------------------------------------------------------ Exécution */

fn update(state: &YtState, id: &str, change: impl FnOnce(&mut Job)) {
    if let Some(job) = state.jobs.lock().unwrap().get_mut(id) {
        change(job);
    }
}

async fn run(state: Arc<YtState>, id: String, ytdlp: PathBuf, ffmpeg: PathBuf, dir: PathBuf, url: String) {
    let template = dir.join("%(title).120B.%(ext)s");
    let mut command = Command::new(ytdlp);
    command
        .args(["--no-playlist", "--newline", "--progress", "--no-warnings", "--progress-template", "download:%(progress._percent_str)s"])
        .args(["--print", "pre_process:TITLE:%(title)s", "--print", "after_move:FILE:%(filepath)s"])
        .args(["-x", "--audio-format", "mp3", "--audio-quality", "0", "--embed-metadata", "--embed-thumbnail", "--convert-thumbnails", "jpg"])
        .arg("--ffmpeg-location")
        .arg(ffmpeg.parent().unwrap_or(Path::new("/")))
        .arg("-o")
        .arg(&template)
        .arg("--") // l'URL ne peut jamais être prise pour une option
        .arg(&url)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return fail(&state, &id, format!("Impossible de lancer yt-dlp : {error}")),
    };
    let stdout = child.stdout.take().expect("stdout");
    let stderr = child.stderr.take().expect("stderr");

    let errors = tokio::spawn(async move {
        let mut last = String::new();
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if !line.trim().is_empty() {
                last = line;
            }
        }
        last
    });

    let mut lines = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if let Some(percent) = parse_progress(&line) {
            update(&state, &id, |job| {
                job.percent = percent.clamp(0.0, 100.0);
                job.step = if percent >= 100.0 { "Conversion en MP3" } else { "Téléchargement" };
            });
        } else if let Some(title) = line.strip_prefix("TITLE:") {
            update(&state, &id, |job| job.title = Some(title.trim().to_string()));
        } else if let Some(path) = line.strip_prefix("FILE:") {
            let relative = Path::new(path.trim()).strip_prefix(&dir).map(|p| p.to_string_lossy().into_owned()).ok();
            update(&state, &id, |job| job.file = relative);
        }
    }

    let status = child.wait().await;
    let last_error = errors.await.unwrap_or_default();
    match status {
        Ok(s) if s.success() => update(&state, &id, |job| {
            job.state = "done";
            job.percent = 100.0;
            job.step = "Terminé";
        }),
        _ => fail(&state, &id, if last_error.is_empty() { "La conversion a échoué.".into() } else { last_error.trim_start_matches("ERROR: ").to_string() }),
    }
}

fn fail(state: &YtState, id: &str, message: String) {
    update(state, id, |job| {
        job.state = "error";
        job.error = Some(message);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seuls_les_liens_youtube_sont_acceptes() {
        assert!(validate_url("https://www.youtube.com/watch?v=jNQXAC9IVRw").is_ok());
        assert!(validate_url("https://youtu.be/jNQXAC9IVRw").is_ok());
        assert!(validate_url("https://music.youtube.com/watch?v=x").is_ok());
        assert!(validate_url("http://www.youtube.com/watch?v=x").is_err(), "http refusé");
        assert!(validate_url("https://evil.example/youtube.com").is_err());
        assert!(validate_url("https://youtube.com.evil.example/watch").is_err());
        assert!(validate_url("--exec=rm -rf /").is_err());
        assert!(validate_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn progression() {
        assert_eq!(parse_progress("download:  42.3%"), Some(42.3));
        assert_eq!(parse_progress("download:100%"), Some(100.0));
        assert_eq!(parse_progress("TITLE:abc"), None);
    }
}
