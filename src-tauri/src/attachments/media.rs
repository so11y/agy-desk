use super::*;
use percent_encoding::percent_decode_str;
use std::io::{Seek, Write};

// References never enter Store::entries: discard() owns and deletes those files.
pub(super) struct LocalImage {
    path: PathBuf,
    stat: Stat,
    pub(super) expires: SystemTime,
}

pub struct OpenImage {
    pub file: fs::File,
    pub size: u64,
    pub mime: &'static str,
    pub name: String,
}

fn local_path(raw: &str) -> Option<PathBuf> {
    let raw = if raw
        .get(..7)
        .is_some_and(|s| s.eq_ignore_ascii_case("file://"))
    {
        let path = &raw[7..];
        if !path.starts_with('/') {
            return None;
        }
        path
    } else {
        raw
    };
    let decoded = percent_decode_str(raw).decode_utf8().ok()?;
    let path = decoded.as_ref();
    if path.starts_with("//") || path.starts_with('\\') || path.chars().any(char::is_control) {
        return None;
    }
    #[cfg(windows)]
    let path = {
        use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
        let p = path.strip_prefix('/').unwrap_or(path);
        let [drive @ (b'A'..=b'Z' | b'a'..=b'z'), b':', b'/' | b'\\', ..] = *p.as_bytes() else {
            return None;
        };
        if p[2..].contains(':') {
            return None;
        }
        let root = [drive as u16, 58, 92, 0];
        // SAFETY: root is a NUL-terminated drive root. Reject mapped network drives.
        if !matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3 | 5 | 6) {
            return None;
        }
        p
    };
    let path = Path::new(path);
    if !path.is_absolute()
        || path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return None;
    }
    Some(path.to_owned())
}

fn inspect(path: &Path) -> Option<(OpenImage, Stat)> {
    // Walk from the root down, so even an intermediate junction is rejected.
    let parents: Vec<_> = path.ancestors().skip(1).collect();
    for parent in parents.iter().rev() {
        storage::check_dir(parent).ok()?;
    }
    let mut file = storage::open_regular(path).ok()?;
    let stat = storage::stat(&file).ok()?;
    let mut header = [0; 12];
    let n = file.read(&mut header).ok()?;
    let mime = raster(&header[..n])?;
    file.rewind().ok()?;
    let name = safe_basename(path.file_name()?.to_str()?);
    Some((
        OpenImage {
            file,
            size: stat.size,
            mime,
            name,
        },
        stat,
    ))
}

fn image_info(id: &str, name: &str, mime: &str, alt: &str) -> Value {
    json!({"id":id,"url":format!("/api/media/{id}"),"name":name,
           "mimeType":mime,"alt":crate::clip(alt,512)})
}

impl Attachments {
    pub fn open_image(&self, id: &str) -> Option<OpenImage> {
        let now = SystemTime::now();
        let (path, expected) = {
            let store = self.lock();
            if let Some(local) = store.local_images.get(id) {
                if local.expires <= now {
                    return None;
                }
                (local.path.clone(), local.stat)
            } else {
                let e = store.entries.get(id)?;
                if !matches!(e.state, State::InUse | State::Released)
                    || e.info.kind != "image"
                    || e.expires.is_some_and(|t| t <= now)
                {
                    return None;
                }
                store.verify(Some(e)).ok()?;
                (e.file.clone()?, e.identity?)
            }
        };
        let (image, stat) = inspect(&path)?;
        (stat == expected).then_some(image)
    }

    fn register_local(&self, raw: &str, alt: &str, markdown: bool) -> Option<Value> {
        let path = local_path(raw)?;
        if markdown
            && !matches!(
                path.extension()?.to_str()?.to_ascii_lowercase().as_str(),
                "jpg" | "jpeg" | "png" | "gif" | "webp"
            )
        {
            return None;
        }
        let (image, stat) = inspect(&path)?;
        let mut store = self.lock();
        let expires = SystemTime::now() + LINK;
        if let Some((id, local)) = store
            .local_images
            .iter_mut()
            .find(|(_, l)| l.path == path && l.stat == stat)
        {
            local.expires = expires;
            return Some(image_info(id, &image.name, image.mime, alt));
        }
        let id = crate::id();
        store.local_images.insert(
            id.clone(),
            LocalImage {
                path,
                stat,
                expires,
            },
        );
        Some(image_info(&id, &image.name, image.mime, alt))
    }

    pub fn register_image(&self, content: &Value) -> Option<Value> {
        let alt = content["alt"].as_str().unwrap_or_default();
        let Some(data) = content["data"].as_str().filter(|s| !s.is_empty()) else {
            return self.register_local(content["uri"].as_str()?, alt, false);
        };
        let bytes = STANDARD.decode(data).ok()?;
        let mime = raster(&bytes)?;
        let size = bytes.len() as u64;
        let mut store = self.lock();
        if store.bytes + size > 500 * MIB {
            return None;
        }
        store.verify(None).ok()?;
        let id = crate::id();
        let fallback = format!("image.{}", &mime[6..]);
        let name = safe_basename(
            content["name"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(&fallback),
        );
        let dir = store.root.join(&id);
        fs::create_dir(&dir).ok()?;
        let path = dir.join(&name);
        let mut entry = Entry {
            info: Attachment {
                id: id.clone(),
                name: name.clone(),
                size,
                mime_type: mime,
                kind: "image",
            },
            session: String::new(),
            dir,
            file: None,
            identity: None,
            state: State::Released,
            expires: Some(SystemTime::now() + LINK),
            link: false,
        };
        let mut write = || -> Result<()> {
            store.verify(Some(&entry))?;
            let mut file = storage::exclusive(&path)?;
            entry.file = Some(path.clone());
            file.write_all(&bytes)?;
            drop(file);
            entry.identity = Some(storage::stat(&storage::open_regular(&path)?)?);
            storage::exclusive(&entry.dir.join(".sent"))?;
            Ok(())
        };
        let result = write();
        store.bytes += size;
        store.entries.insert(id.clone(), entry);
        if result.is_err() {
            store.discard(&id);
            return None;
        }
        Some(image_info(&id, &name, mime, alt))
    }

    pub fn map_markdown(&self, block: &mut Value) {
        static TARGET: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
            r#"(?i)(?:!\[[^\]\r\n]*\]|\[[^\]\r\n]*\])\(\s*(?:<([^<>\r\n]+)>|([^\s<>()]+))\s*\)|\b(file://[^\s<>"'，。；、）)\]]+)"#
        ).unwrap()
        });
        let Some(text) = block["text"].as_str() else {
            return;
        };
        let mut media = serde_json::Map::new();
        for caps in TARGET.captures_iter(text) {
            let raw = caps.iter().skip(1).flatten().next().unwrap().as_str();
            let raw = if caps.get(3).is_some() {
                raw.trim_end_matches(['.', ',', ';', '!'])
            } else {
                raw
            };
            if !caps[0].starts_with('!')
                && !raw
                    .get(..7)
                    .is_some_and(|s| s.eq_ignore_ascii_case("file://"))
            {
                continue;
            }
            if media.contains_key(raw) {
                continue;
            }
            if let Some(registered) = block["media"].get(raw) {
                media.insert(raw.into(), registered.clone());
            } else if let Some(img) = self.register_local(raw, "", true) {
                media.insert(raw.into(), json!({"url":img["url"],"name":img["name"]}));
            }
        }
        if media.is_empty() {
            if let Some(obj) = block.as_object_mut() {
                obj.remove("media");
            }
        } else {
            block["media"] = Value::Object(media);
        }
    }
}
