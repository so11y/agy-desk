use axum::body::Bytes;
use regex::Regex;
use rust_embed::RustEmbed;
use serde::Deserialize;
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    io,
};
use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};

#[derive(RustEmbed)]
#[folder = "../web/dist/"]
pub struct Web;

// Cargo builds without tauri/custom-protocol would otherwise target devUrl.
// Only local trusted desktop webviews read through this Tauri asset provider.
impl<R: tauri::Runtime> tauri::Assets<R> for Web {
    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        let path = key.as_ref().strip_prefix('/')?;
        if !matches!(path, "desktop.html" | "pairing.html" | "loading.html")
            && !path.starts_with("assets/")
        {
            return None;
        }
        if path.contains("..") || path.contains(['\\', ':']) {
            return None;
        }
        Web::get(path).map(|file| file.data)
    }
    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(Web::iter().filter_map(|path| Web::get(&path).map(|file| (path, file.data))))
    }
    fn csp_hashes(&self, _: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

pub const CSP: &str = concat!(
    "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; ",
    "script-src 'self'; style-src 'self'; img-src 'self' data:"
);

pub struct Asset {
    pub bytes: Bytes,
    pub content_type: &'static str,
    pub cache: &'static str,
}

pub type Assets = HashMap<String, Asset>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Chunk {
    file: String,
    #[serde(default)]
    imports: Vec<String>,
    #[serde(default)]
    dynamic_imports: Vec<String>,
    #[serde(default)]
    css: Vec<String>,
    #[serde(default)]
    assets: Vec<String>,
}

fn read(name: &str) -> io::Result<Bytes> {
    let f = Web::get(name).ok_or_else(|| io::Error::other(format!("缺少网页资源 {name}")))?;
    Ok(match f.data {
        Cow::Borrowed(b) => Bytes::from_static(b),
        Cow::Owned(b) => Bytes::from(b),
    })
}

/// Loads only the remote pairing gate HTML and its assets under `/__agy_up/`.
pub fn load() -> io::Result<Assets> {
    let manifest: HashMap<String, Chunk> = serde_json::from_slice(&read(".vite/manifest.json")?)?;
    let mut map = Assets::new();
    let html = String::from_utf8(read("pair.html")?.to_vec())
        .map_err(|_| io::Error::other("pair.html 编码无效"))?
        .replace("\"/assets/", "\"/__agy_up/assets/");
    map.insert(
        "/__agy_up/pair".into(),
        Asset {
            bytes: Bytes::from(html),
            content_type: "text/html; charset=utf-8",
            cache: "no-store",
        },
    );
    let mut pending = vec!["pair.html"];
    let mut seen = HashSet::new();
    let mut names = vec!["assets/icon.png"];
    while let Some(key) = pending.pop() {
        if !seen.insert(key) {
            continue;
        }
        if matches!(key, "desktop.html" | "pairing.html" | "loading.html") {
            return Err(io::Error::other("远程配对页不能引用桌面入口"));
        }
        let chunk = manifest
            .get(key)
            .ok_or_else(|| io::Error::other(format!("缺少资源索引 {key}")))?;
        pending.extend(
            chunk
                .imports
                .iter()
                .chain(&chunk.dynamic_imports)
                .map(String::as_str),
        );
        names.push(&chunk.file);
        names.extend(chunk.css.iter().chain(&chunk.assets).map(String::as_str));
    }
    let valid =
        Regex::new(r"^assets/(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$")
            .unwrap();
    let hashed = Regex::new(r"-[a-zA-Z0-9_-]{8,}\.[a-z0-9]+$").unwrap();
    for name in names {
        if !valid.is_match(name)
            || name.contains("..")
            || name.starts_with("assets/desktop-")
            || name.starts_with("assets/pairing-")
        {
            return Err(io::Error::other("无效的静态资源路径"));
        }
        let content_type = match name.rsplit('.').next().unwrap() {
            "js" | "mjs" => "text/javascript; charset=utf-8",
            "css" => "text/css; charset=utf-8",
            "svg" => "image/svg+xml; charset=utf-8",
            "png" => "image/png",
            "woff2" => "font/woff2",
            "ico" => "image/x-icon",
            _ => return Err(io::Error::other("未知资源类型")),
        };
        let cache = if hashed.is_match(name) {
            "public, max-age=31536000, immutable"
        } else {
            "no-store"
        };
        map.insert(
            format!("/__agy_up/{name}"),
            Asset {
                bytes: read(name)?,
                content_type,
                cache,
            },
        );
    }
    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_pair_page_only_exposes_isolated_prefix() {
        let map = load().unwrap();
        assert_eq!(map["/__agy_up/pair"].cache, "no-store");
        assert!(map.contains_key("/__agy_up/assets/icon.png"));
        for key in map.keys() {
            assert!(key.starts_with("/__agy_up/"), "{key}");
            assert!(!key.contains("desktop"), "{key}");
            assert!(!key.contains("pairing"), "{key}");
        }
        assert!(<Web as tauri::Assets<tauri::Wry>>::get(&Web, &"desktop.html".into()).is_some());
        assert!(<Web as tauri::Assets<tauri::Wry>>::get(&Web, &"pairing.html".into()).is_some());
        assert!(<Web as tauri::Assets<tauri::Wry>>::get(&Web, &"loading.html".into()).is_some());
    }
}
