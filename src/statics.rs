//! Fichiers statiques de l'application (dossier /public).

use axum::{
    body::Body,
    extract::State,
    http::{header, StatusCode, Uri},
    response::Response,
};
use std::path::{Component, Path, PathBuf};

pub fn mime_of(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "ttf" => "font/ttf",
        "woff2" => "font/woff2",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "webmanifest" => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

/// Chemin demandé → fichier de `public`, sans jamais pouvoir en sortir (« .. », chemins absolus).
pub fn resolve(public: &Path, request_path: &str) -> Option<PathBuf> {
    let mut path = public.to_path_buf();
    for component in Path::new(request_path.trim_start_matches('/')).components() {
        match component {
            Component::Normal(part) => path.push(part),
            Component::CurDir => {}
            _ => return None,
        }
    }
    if request_path.ends_with('/') || request_path.is_empty() {
        path.push("index.html");
    }
    Some(path)
}

pub async fn serve(State(public): State<PathBuf>, uri: Uri) -> Response {
    let decoded = percent_decode(uri.path());
    let reply = |status: StatusCode, body: &'static str| {
        Response::builder().status(status).header(header::CONTENT_TYPE, "text/plain; charset=utf-8").body(Body::from(body)).unwrap()
    };
    let Some(path) = resolve(&public, &decoded) else { return reply(StatusCode::FORBIDDEN, "Forbidden") };
    match tokio::fs::read(&path).await {
        Ok(bytes) => Response::builder()
            .header(header::CONTENT_TYPE, mime_of(&path))
            .header(header::CACHE_CONTROL, "no-cache")
            .body(Body::from(bytes))
            .unwrap(),
        Err(_) => reply(StatusCode::NOT_FOUND, "Not found"),
    }
}

/// Décodage « %xx » d'un chemin d'URL (UTF-8, invalide → conservé tel quel).
pub fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push(high * 16 + low);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn impossible_de_sortir_de_public() {
        let public = Path::new("/srv/public");
        assert_eq!(resolve(public, "/css/style.css"), Some(PathBuf::from("/srv/public/css/style.css")));
        assert_eq!(resolve(public, "/"), Some(PathBuf::from("/srv/public/index.html")));
        assert_eq!(resolve(public, "/../server.js"), None);
        assert_eq!(resolve(public, "/a/../../etc/passwd"), None);
    }

    #[test]
    fn decode_les_pourcentages() {
        assert_eq!(percent_decode("/a%20b/%C3%A9.mp3"), "/a b/é.mp3");
        assert_eq!(percent_decode("/%2e%2e/x"), "/../x");
        assert_eq!(percent_decode("/100%"), "/100%");
    }
}
