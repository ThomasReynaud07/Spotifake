//! Lecture des métadonnées d'un fichier audio côté serveur (titre, artiste, durée, pochette).
//!
//! Rendu : { title?, artist?, album?, year?, duration? (secondes), cover? (JPEG carré 300 px en base64) }.
//! Les champs absents sont omis : la page applique ses propres solutions de repli (nom du fichier).

use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::jpeg::JpegEncoder, imageops::FilterType};
use lofty::{file::TaggedFileExt, prelude::*, probe::Probe};
use serde_json::{json, Map, Value};
use std::path::Path;

const COVER_SIZE: u32 = 300;

pub fn read(path: &Path) -> Value {
    let mut out = Map::new();
    let Ok(tagged) = Probe::open(path).and_then(|probe| probe.read()) else { return Value::Object(out) };

    let duration = tagged.properties().duration().as_secs_f64();
    if duration > 0.0 {
        out.insert("duration".into(), json!((duration * 1000.0).round() / 1000.0));
    }

    if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
        let mut put = |key: &str, value: Option<String>| {
            if let Some(v) = value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
                out.insert(key.into(), json!(v));
            }
        };
        put("title", tag.title().map(|v| v.into_owned()));
        put("artist", tag.artist().map(|v| v.into_owned()));
        put("album", tag.album().map(|v| v.into_owned()));
        if let Some(year) = tag.year().filter(|y| (1800..=2999).contains(y)) {
            out.insert("year".into(), json!(year));
        }
        if let Some(cover) = tag.pictures().first().and_then(|picture| thumbnail(picture.data())) {
            out.insert("cover".into(), json!(STANDARD.encode(cover)));
        }
    }
    Value::Object(out)
}

/// Miniature carrée JPEG, centrée (même rendu que la page) ; None si l'image est illisible.
pub fn thumbnail(data: &[u8]) -> Option<Vec<u8>> {
    let image = image::load_from_memory(data).ok()?;
    let side = image.width().min(image.height());
    let cropped = image.crop_imm((image.width() - side) / 2, (image.height() - side) / 2, side, side);
    let small = cropped.resize_exact(COVER_SIZE, COVER_SIZE, FilterType::Triangle).to_rgb8();
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 85).encode_image(&small).ok()?;
    Some(jpeg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fichier_illisible_donne_un_objet_vide() {
        let path = std::env::temp_dir().join(format!("spk-meta-{}.mp3", std::process::id()));
        std::fs::write(&path, b"pas de l'audio").unwrap();
        assert_eq!(read(&path), json!({}));
        let _ = std::fs::remove_file(&path);
        assert_eq!(read(Path::new("/n/existe/pas.mp3")), json!({}));
    }

    #[test]
    fn miniature_carree_en_jpeg() {
        let img = image::RgbImage::from_fn(40, 20, |x, _| image::Rgb([(x * 6) as u8, 80, 200]));
        let mut png = Vec::new();
        image::DynamicImage::ImageRgb8(img).write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        let jpeg = thumbnail(&png).unwrap();
        let decoded = image::load_from_memory(&jpeg).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (COVER_SIZE, COVER_SIZE));
        assert!(thumbnail(b"nope").is_none());
    }
}
