//! API « dossiers » : le serveur lit lui-même les dossiers de musique.
//!
//! Firefox et Safari n'offrent pas l'accès à un dossier depuis la page ; le serveur, lui, tourne
//! sur la machine de l'utilisateur. La page ne parle plus qu'en HTTP vers localhost.
//!
//!  GET    /api/fs/status
//!  GET    /api/fs/browse?path=            sous-dossiers d'un dossier (sélecteur de dossier)
//!  GET    /api/fs/folders                 dossiers enregistrés
//!  POST   /api/fs/folders   { path }      enregistre un dossier
//!  DELETE /api/fs/folders/{id}            le retire (les fichiers ne sont pas touchés)
//!  GET    /api/fs/files?folder=           fichiers audio (récursif)
//!  GET    /api/fs/file?folder=&path=      un fichier (requêtes Range acceptées)
//!  GET    /api/fs/meta?folder=&path=      titre, artiste, durée, pochette… lus par le serveur
//!  POST   /api/fs/import?folder=&name=    enregistre un son reçu dans <dossier>/Importés/
//!
//! Sécurité : le serveur écoute sur toutes les interfaces, mais cette API (et celle de YouTube)
//! ne répond qu'à la machine locale (adresse source ET nom d'hôte ET origine), ne sert que des
//! fichiers audio situés dans un dossier enregistré (liens symboliques résolus) et ne suit pas
//! les liens symboliques lors du parcours.

use crate::meta;
use axum::{
    body::Body,
    extract::{ConnectInfo, Path as UrlPath, Query, Request, State},
    http::{header, HeaderMap, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;

pub const IMPORT_SUBFOLDER: &str = "Importés";
const AUDIO_EXTENSIONS: [(&str, &str); 9] = [
    ("mp3", "audio/mpeg"),
    ("flac", "audio/flac"),
    ("ogg", "audio/ogg"),
    ("oga", "audio/ogg"),
    ("opus", "audio/ogg"),
    ("wav", "audio/wav"),
    ("m4a", "audio/mp4"),
    ("aac", "audio/aac"),
    ("weba", "audio/webm"),
];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
}

#[derive(Serialize, Deserialize, Default)]
struct Store {
    folders: Vec<Folder>,
}

pub struct FsState {
    store_file: PathBuf,
    pub home: PathBuf,
    folders: RwLock<Vec<Folder>>,
    meta_cache: Mutex<HashMap<String, serde_json::Value>>,
}

impl FsState {
    pub fn new(store_file: PathBuf, home: PathBuf) -> Arc<Self> {
        let folders = std::fs::read_to_string(&store_file)
            .ok()
            .and_then(|text| serde_json::from_str::<Store>(&text).ok())
            .map(|store| store.folders)
            .unwrap_or_default();
        Arc::new(Self { store_file, home, folders: RwLock::new(folders), meta_cache: Mutex::new(HashMap::new()) })
    }

    fn save(&self, folders: &[Folder]) {
        let text = serde_json::to_string_pretty(&Store { folders: folders.to_vec() }).unwrap_or_default();
        let _ = std::fs::write(&self.store_file, text);
    }

    pub fn folders(&self) -> Vec<Folder> {
        self.folders.read().unwrap().clone()
    }

    fn folder(&self, id: &str) -> Result<Folder, ApiError> {
        self.folders.read().unwrap().iter().find(|f| f.id == id).cloned().ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Dossier inconnu."))
    }

    /// Enregistre un dossier (le crée au besoin si `create`). Erreur 409 s'il existe déjà.
    pub async fn add_folder(&self, path: &Path, create: bool) -> Result<Folder, ApiError> {
        if create {
            let _ = tokio::fs::create_dir_all(path).await;
        }
        let real = tokio::fs::canonicalize(path).await.map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "Ce dossier n’existe pas."))?;
        if !tokio::fs::metadata(&real).await.map(|m| m.is_dir()).unwrap_or(false) {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, "Ce dossier n’existe pas."));
        }
        let name = real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| real.to_string_lossy().into_owned());
        let mut folders = self.folders.write().unwrap();
        if folders.iter().any(|f| f.path == real) {
            return Err(ApiError::new(StatusCode::CONFLICT, format!("« {name} » fait déjà partie de votre médiathèque.")));
        }
        let folder = Folder { id: id_of(&real), name, path: real };
        folders.push(folder.clone());
        self.save(&folders);
        Ok(folder)
    }

    /// Dossier déjà enregistré pour ce chemin, ou nouvel enregistrement.
    pub async fn ensure_folder(&self, path: &Path) -> Result<Folder, ApiError> {
        match self.add_folder(path, true).await {
            Ok(folder) => Ok(folder),
            Err(error) if error.status == StatusCode::CONFLICT => {
                let real = tokio::fs::canonicalize(path).await.map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "Ce dossier n’existe pas."))?;
                self.folders().into_iter().find(|f| f.path == real).ok_or(error)
            }
            Err(error) => Err(error),
        }
    }
}

fn id_of(path: &Path) -> String {
    let digest = Sha1::digest(path.to_string_lossy().as_bytes());
    digest.iter().take(6).map(|b| format!("{b:02x}")).collect()
}

/* ------------------------------------------------------------------ Erreurs */

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
}

impl ApiError {
    pub fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, [(header::CACHE_CONTROL, "no-store")], Json(serde_json::json!({ "error": self.message }))).into_response()
    }
}

type ApiResult<T> = Result<T, ApiError>;

/* ----------------------------------------------------- Requête locale seulement */

fn hostname(host: &str) -> &str {
    if let Some(end) = host.strip_prefix('[').and_then(|rest| rest.find(']')) {
        return &host[..end + 2]; // « [::1] »
    }
    host.split(':').next().unwrap_or(host)
}

fn is_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback()),
    }
}

/// La requête vient bien de cette machine (et non d'un autre ordinateur du réseau ou d'une page tierce).
pub fn is_local_request(peer: &SocketAddr, headers: &HeaderMap) -> bool {
    if !is_loopback(peer.ip()) {
        return false;
    }
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    if !matches!(hostname(host), "localhost" | "127.0.0.1" | "[::1]") {
        return false; // protège du « DNS rebinding »
    }
    if let Some(origin) = headers.get(header::ORIGIN) {
        let origin = origin.to_str().unwrap_or("");
        let origin_host = origin.split("://").nth(1).unwrap_or("");
        if origin_host != host {
            return false;
        }
    }
    true
}

pub async fn local_only(ConnectInfo(peer): ConnectInfo<SocketAddr>, request: Request, next: Next) -> Response {
    if !is_local_request(&peer, request.headers()) {
        return ApiError::new(StatusCode::FORBIDDEN, "Cette API n’est disponible que sur la machine qui exécute Spotifake.").into_response();
    }
    next.run(request).await
}

/* ------------------------------------------------------------------- Chemins */

pub fn is_audio_name(name: &str) -> bool {
    !name.starts_with('.') && name.contains('.') && mime_of(name).is_some()
}

pub fn mime_of(name: &str) -> Option<&'static str> {
    let ext = name.rsplit('.').next()?.to_ascii_lowercase();
    AUDIO_EXTENSIONS.iter().find(|(e, _)| *e == ext).map(|(_, mime)| *mime)
}

/// Chemin relatif (« a/b.mp3 ») → absolu, ou None s'il sort du dossier.
pub fn inside_root(root: &Path, relative: &str) -> Option<PathBuf> {
    let mut target = root.to_path_buf();
    for part in relative.split('/') {
        match part {
            "" | "." => {}
            ".." => return None,
            part if part.contains('\\') || part.contains('\0') => return None,
            part => target.push(part),
        }
    }
    Some(target)
}

/// Nom libre dans un dossier : « a.mp3 », puis « a (1).mp3 », « a (2).mp3 »…
async fn available_name(dir: &Path, name: &str) -> ApiResult<String> {
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name, ""),
    };
    for n in 0..1000 {
        let candidate = if n == 0 { name.to_string() } else { format!("{stem} ({n}){ext}") };
        if tokio::fs::metadata(dir.join(&candidate)).await.is_err() {
            return Ok(candidate);
        }
    }
    Err(ApiError::new(StatusCode::CONFLICT, "Trop de fichiers du même nom."))
}

/* -------------------------------------------------------------------- Routes */

pub fn router(state: Arc<FsState>) -> Router {
    Router::new()
        .route("/status", get(status))
        .route("/browse", get(browse))
        .route("/folders", get(list_folders).post(add_folder))
        .route("/folders/{id}", delete(remove_folder))
        .route("/files", get(list_files))
        .route("/file", get(send_file))
        .route("/meta", get(file_meta))
        .route("/import", post(import_file))
        .layer(axum::middleware::from_fn(local_only))
        .with_state(state)
}

async fn status(State(state): State<Arc<FsState>>) -> Json<serde_json::Value> {
    Json(serde_json::json!({ "enabled": true, "home": state.home }))
}

#[derive(Deserialize)]
struct BrowseQuery {
    path: Option<String>,
}

async fn browse(State(state): State<Arc<FsState>>, Query(query): Query<BrowseQuery>) -> ApiResult<Json<serde_json::Value>> {
    let path = match query.path.filter(|p| !p.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => state.home.clone(),
    };
    if !path.is_absolute() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "Chemin absolu attendu."));
    }
    let mut entries = tokio::fs::read_dir(&path).await.map_err(|_| ApiError::new(StatusCode::NOT_FOUND, "Dossier illisible."))?;
    let mut dirs = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        if entry.file_type().await.map(|t| t.is_dir()).unwrap_or(false) {
            dirs.push(serde_json::json!({ "name": name, "path": entry.path() }));
        }
    }
    dirs.sort_by_key(|d| d["name"].as_str().unwrap_or("").to_lowercase());
    Ok(Json(serde_json::json!({ "path": path, "parent": path.parent(), "home": state.home, "dirs": dirs })))
}

async fn list_folders(State(state): State<Arc<FsState>>) -> Json<Vec<Folder>> {
    Json(state.folders())
}

#[derive(Deserialize)]
struct AddFolderBody {
    path: Option<String>,
}

async fn add_folder(State(state): State<Arc<FsState>>, Json(body): Json<AddFolderBody>) -> ApiResult<(StatusCode, Json<Folder>)> {
    let path = body.path.filter(|p| !p.is_empty()).ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "Chemin manquant."))?;
    Ok((StatusCode::CREATED, Json(state.add_folder(Path::new(&path), false).await?)))
}

async fn remove_folder(State(state): State<Arc<FsState>>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<serde_json::Value>> {
    state.folder(&id)?;
    let mut folders = state.folders.write().unwrap();
    folders.retain(|f| f.id != id);
    state.save(&folders);
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
struct FileQuery {
    folder: String,
    path: Option<String>,
    name: Option<String>,
}

#[derive(Serialize)]
struct FileEntry {
    path: String,
    name: String,
    size: u64,
    mtime: u64,
}

fn walk(root: &Path, relative: &str, out: &mut Vec<FileEntry>) {
    let Ok(entries) = std::fs::read_dir(root.join(relative)) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else { continue };
        if name.starts_with('.') || kind.is_symlink() {
            continue;
        }
        let rel = if relative.is_empty() { name.clone() } else { format!("{relative}/{name}") };
        if kind.is_dir() {
            walk(root, &rel, out);
        } else if kind.is_file() && is_audio_name(&name) {
            if let Ok(info) = entry.metadata() {
                out.push(FileEntry { path: rel, name, size: info.len(), mtime: mtime_ms(&info) });
            }
        }
    }
}

fn mtime_ms(info: &std::fs::Metadata) -> u64 {
    info.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

async fn list_files(State(state): State<Arc<FsState>>, Query(query): Query<FileQuery>) -> ApiResult<Json<Vec<FileEntry>>> {
    let folder = state.folder(&query.folder)?;
    let files = tokio::task::spawn_blocking(move || {
        let mut files = Vec::new();
        walk(&folder.path, "", &mut files);
        files.sort_by(|a, b| a.path.cmp(&b.path));
        files
    })
    .await
    .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "Erreur du serveur."))?;
    Ok(Json(files))
}

/// Fichier audio d'un dossier enregistré : chemin réel vérifié (liens symboliques compris).
async fn resolve_audio(folder: &Folder, relative: &str) -> ApiResult<(PathBuf, std::fs::Metadata)> {
    let refused = || ApiError::new(StatusCode::FORBIDDEN, "Fichier refusé.");
    let target = inside_root(&folder.path, relative).ok_or_else(refused)?;
    if !target.file_name().map(|n| is_audio_name(&n.to_string_lossy())).unwrap_or(false) {
        return Err(refused());
    }
    let real = tokio::fs::canonicalize(&target).await.map_err(|_| ApiError::new(StatusCode::NOT_FOUND, "Fichier introuvable."))?;
    // Un lien symbolique ne doit pas permettre de sortir du dossier enregistré.
    if !real.starts_with(&folder.path) {
        return Err(refused());
    }
    let info = tokio::fs::metadata(&real).await.map_err(|_| ApiError::new(StatusCode::NOT_FOUND, "Fichier introuvable."))?;
    if !info.is_file() {
        return Err(refused());
    }
    Ok((real, info))
}

/// « bytes=a-b », « bytes=a- », « bytes=-n » → (début, fin incluse). None = non satisfaisable.
pub fn parse_range(header: &str, size: u64) -> Option<(u64, u64)> {
    let spec = header.strip_prefix("bytes=")?;
    let (from, to) = spec.split_once('-')?;
    if size == 0 {
        return None;
    }
    let (start, end) = match (from.is_empty(), to.is_empty()) {
        (true, true) => return None,
        (true, false) => (size.saturating_sub(to.parse().ok()?), size - 1), // « les N derniers octets »
        (false, true) => (from.parse().ok()?, size - 1),
        (false, false) => (from.parse().ok()?, to.parse::<u64>().ok()?.min(size - 1)),
    };
    (start <= end && start < size).then_some((start, end))
}

async fn send_file(State(state): State<Arc<FsState>>, Query(query): Query<FileQuery>, headers: HeaderMap) -> ApiResult<Response> {
    let folder = state.folder(&query.folder)?;
    let (real, info) = resolve_audio(&folder, query.path.as_deref().unwrap_or("")).await?;
    let size = info.len();
    let mime = mime_of(&real.to_string_lossy()).unwrap_or("application/octet-stream");

    let mut builder = Response::builder().header(header::CONTENT_TYPE, mime).header(header::ACCEPT_RANGES, "bytes").header(header::CACHE_CONTROL, "no-cache");
    let (status, start, end) = match headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        Some(range) => match parse_range(range, size) {
            Some((start, end)) => {
                builder = builder.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
                (StatusCode::PARTIAL_CONTENT, start, end)
            }
            None => {
                return Ok(Response::builder().status(StatusCode::RANGE_NOT_SATISFIABLE).header(header::CONTENT_RANGE, format!("bytes */{size}")).body(Body::empty()).unwrap());
            }
        },
        None => (StatusCode::OK, 0, size.saturating_sub(1)),
    };
    if size == 0 {
        return Ok(builder.status(status).header(header::CONTENT_LENGTH, 0).body(Body::empty()).unwrap());
    }
    let mut file = tokio::fs::File::open(&real).await.map_err(|_| ApiError::new(StatusCode::NOT_FOUND, "Fichier introuvable."))?;
    file.seek(std::io::SeekFrom::Start(start)).await.map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "Lecture impossible."))?;
    let length = end - start + 1;
    let body = Body::from_stream(ReaderStream::with_capacity(file.take(length), 256 * 1024));
    Ok(builder.status(status).header(header::CONTENT_LENGTH, length).body(body).unwrap())
}

async fn file_meta(State(state): State<Arc<FsState>>, Query(query): Query<FileQuery>) -> ApiResult<Json<serde_json::Value>> {
    let folder = state.folder(&query.folder)?;
    let (real, info) = resolve_audio(&folder, query.path.as_deref().unwrap_or("")).await?;
    let key = format!("{}|{}|{}", real.display(), info.len(), mtime_ms(&info));
    if let Some(hit) = state.meta_cache.lock().unwrap().get(&key) {
        return Ok(Json(hit.clone()));
    }
    let value = tokio::task::spawn_blocking(move || meta::read(&real))
        .await
        .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "Erreur du serveur."))?;
    state.meta_cache.lock().unwrap().insert(key, value.clone());
    Ok(Json(value))
}

async fn import_file(State(state): State<Arc<FsState>>, Query(query): Query<FileQuery>, request: Request) -> ApiResult<(StatusCode, Json<serde_json::Value>)> {
    let folder = state.folder(&query.folder)?;
    let name = query.name.unwrap_or_default();
    let bad = |m: &str| ApiError::new(StatusCode::BAD_REQUEST, m);
    if name.is_empty() || name.contains(['/', '\\', '\0']) || name.starts_with('.') || !is_audio_name(&name) {
        return Err(bad("Nom de fichier invalide."));
    }
    let dir = folder.path.join(IMPORT_SUBFOLDER);
    tokio::fs::create_dir_all(&dir).await.map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "Dossier d’import inaccessible."))?;
    let final_name = available_name(&dir, &name).await?;
    let target = dir.join(&final_name);

    let write = async {
        let mut file = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&target).await?;
        let mut stream = request.into_body().into_data_stream();
        while let Some(chunk) = stream.next().await {
            file.write_all(&chunk.map_err(std::io::Error::other)?).await?;
        }
        file.flush().await
    };
    if write.await.is_err() {
        let _ = tokio::fs::remove_file(&target).await;
        return Err(ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "Écriture impossible."));
    }
    let info = tokio::fs::metadata(&target).await.map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "Écriture impossible."))?;
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({ "path": format!("{IMPORT_SUBFOLDER}/{final_name}"), "name": final_name, "size": info.len(), "mtime": mtime_ms(&info) })),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::connect_info::MockConnectInfo;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    fn headers(host: &str, origin: Option<&str>) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, host.parse().unwrap());
        if let Some(o) = origin {
            h.insert(header::ORIGIN, o.parse().unwrap());
        }
        h
    }

    #[test]
    fn seuls_les_fichiers_audio_visibles_sont_reconnus() {
        assert!(is_audio_name("a.MP3") && is_audio_name("x.flac"));
        assert!(!is_audio_name("notes.txt") && !is_audio_name(".cache.mp3") && !is_audio_name("mp3"));
    }

    #[test]
    fn inside_root_refuse_de_sortir() {
        let root = Path::new("/m");
        assert_eq!(inside_root(root, "a/b.mp3"), Some(PathBuf::from("/m/a/b.mp3")));
        assert_eq!(inside_root(root, "../etc/passwd"), None);
        assert_eq!(inside_root(root, "a/../../x.mp3"), None);
    }

    #[test]
    fn requete_locale_seulement() {
        let local: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        let lan: SocketAddr = "192.168.1.20:5000".parse().unwrap();
        let v6: SocketAddr = "[::1]:5000".parse().unwrap();
        assert!(is_local_request(&local, &headers("localhost:3000", None)));
        assert!(is_local_request(&v6, &headers("[::1]:3000", Some("http://[::1]:3000"))));
        assert!(!is_local_request(&lan, &headers("localhost:3000", None)), "autre ordinateur");
        assert!(!is_local_request(&local, &headers("evil.example:3000", None)), "DNS rebinding");
        assert!(!is_local_request(&local, &headers("localhost:3000", Some("http://evil.example"))), "origine tierce");
    }

    #[test]
    fn plages_d_octets() {
        assert_eq!(parse_range("bytes=10-19", 4000), Some((10, 19)));
        assert_eq!(parse_range("bytes=3990-", 4000), Some((3990, 3999)));
        assert_eq!(parse_range("bytes=-50", 4000), Some((3950, 3999)));
        assert_eq!(parse_range("bytes=0-99999", 4000), Some((0, 3999)));
        assert_eq!(parse_range("bytes=9000-", 4000), None);
        assert_eq!(parse_range("bytes=5-2", 4000), None);
        assert_eq!(parse_range("items=1-2", 4000), None);
    }

    async fn call(app: &Router, method: &str, uri: &str, body: Vec<u8>, range: Option<&str>) -> (StatusCode, HeaderMap, Vec<u8>) {
        let mut request = axum::http::Request::builder().method(method).uri(uri).header(header::HOST, "localhost:3000");
        if let Some(r) = range {
            request = request.header(header::RANGE, r);
        }
        if method == "POST" && uri.starts_with("/folders") {
            request = request.header(header::CONTENT_TYPE, "application/json");
        }
        let response = app.clone().oneshot(request.body(Body::from(body)).unwrap()).await.unwrap();
        let (parts, body) = response.into_parts();
        (parts.status, parts.headers, body.collect().await.unwrap().to_bytes().to_vec())
    }

    #[tokio::test]
    async fn api_dossiers_liste_lecture_import_et_protections() {
        let root = std::env::temp_dir().join(format!("spk-{}", std::process::id()));
        let music = root.join("musique");
        std::fs::create_dir_all(music.join("sub")).unwrap();
        let bytes: Vec<u8> = (0..4000).map(|i| (i % 251) as u8).collect();
        std::fs::write(music.join("a.mp3"), &bytes).unwrap();
        std::fs::write(music.join("sub/b.flac"), &bytes).unwrap();
        std::fs::write(music.join("notes.txt"), "x").unwrap();
        std::fs::write(root.join("secret.mp3"), "secret").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("secret.mp3"), music.join("lien.mp3")).unwrap();

        let state = FsState::new(root.join("folders.json"), root.clone());
        let app = router(state).layer(MockConnectInfo("127.0.0.1:9000".parse::<SocketAddr>().unwrap()));

        let json = |b: &[u8]| serde_json::from_slice::<serde_json::Value>(b).unwrap();
        let body = serde_json::to_vec(&serde_json::json!({ "path": music })).unwrap();
        let (status, _, added) = call(&app, "POST", "/folders", body.clone(), None).await;
        assert_eq!(status, StatusCode::CREATED);
        let id = json(&added)["id"].as_str().unwrap().to_string();
        assert_eq!(json(&added)["name"], "musique");
        assert_eq!(call(&app, "POST", "/folders", body, None).await.0, StatusCode::CONFLICT, "doublon refusé");
        let missing = serde_json::to_vec(&serde_json::json!({ "path": root.join("nexiste-pas") })).unwrap();
        assert_eq!(call(&app, "POST", "/folders", missing, None).await.0, StatusCode::BAD_REQUEST);

        let (_, _, files) = call(&app, "GET", &format!("/files?folder={id}"), vec![], None).await;
        let paths: Vec<_> = json(&files).as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap().to_string()).collect();
        assert_eq!(paths, ["a.mp3", "sub/b.flac"], "ni txt, ni lien symbolique");

        let (status, _, full) = call(&app, "GET", &format!("/file?folder={id}&path=a.mp3"), vec![], None).await;
        assert_eq!((status, full), (StatusCode::OK, bytes.clone()));
        let (status, headers, part) = call(&app, "GET", &format!("/file?folder={id}&path=a.mp3"), vec![], Some("bytes=10-19")).await;
        assert_eq!(status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(headers[header::CONTENT_RANGE], "bytes 10-19/4000");
        assert_eq!(part, bytes[10..20]);
        assert_eq!(call(&app, "GET", &format!("/file?folder={id}&path=a.mp3"), vec![], Some("bytes=9000-")).await.0, StatusCode::RANGE_NOT_SATISFIABLE);

        for path in ["../secret.mp3", "lien.mp3", "notes.txt", "%2Fetc%2Fhosts"] {
            let (status, _, _) = call(&app, "GET", &format!("/file?folder={id}&path={path}"), vec![], None).await;
            assert!(status == StatusCode::FORBIDDEN || status == StatusCode::NOT_FOUND, "{path} → {status}");
            assert_ne!(status, StatusCode::OK, "{path}");
        }

        let (status, _, saved) = call(&app, "POST", &format!("/import?folder={id}&name=Re%C3%A7u.mp3"), bytes.clone(), None).await;
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(json(&saved)["path"], "Importés/Reçu.mp3");
        let (_, _, again) = call(&app, "POST", &format!("/import?folder={id}&name=Re%C3%A7u.mp3"), bytes.clone(), None).await;
        assert_eq!(json(&again)["name"], "Reçu (1).mp3", "nom libre");
        assert_eq!(call(&app, "POST", &format!("/import?folder={id}&name=..%2Fx.mp3"), bytes, None).await.0, StatusCode::BAD_REQUEST);

        assert_eq!(call(&app, "DELETE", &format!("/folders/{id}"), vec![], None).await.0, StatusCode::OK);
        let (_, _, list) = call(&app, "GET", "/folders", vec![], None).await;
        assert_eq!(json(&list), serde_json::json!([]));

        // Un autre ordinateur du réseau est refusé.
        let outsider = router(FsState::new(root.join("autre.json"), root.clone())).layer(MockConnectInfo("192.168.1.9:9000".parse::<SocketAddr>().unwrap()));
        assert_eq!(call(&outsider, "GET", "/status", vec![], None).await.0, StatusCode::FORBIDDEN);
        let _ = std::fs::remove_dir_all(&root);
    }
}
