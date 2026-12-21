use super::*;
use percent_encoding::percent_decode_str;
use std::{
    hash::{DefaultHasher, Hasher},
    io::{Seek, Write},
};

pub struct MediaScope {
    store: Attachments,
    cwd: PathBuf,
    brain: Option<PathBuf>,
    session: String,
}

// References never enter Store::entries: discard() owns and deletes those files.
pub(super) struct LocalImage {
    session: Option<String>,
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
        let p = path.strip_prefix('/').unwrap_or(path);
        let [b'A'..=b'Z' | b'a'..=b'z', b':', b'/' | b'\\', ..] = *p.as_bytes() else {
            return None;
        };
        if p[2..].contains(':') {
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
    storage::check_local_dir(path.parent()?).ok()?;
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
    pub fn scope(&self, cwd: &Path, dir: &Path, session: &str) -> MediaScope {
        let session = crate::acp::session_key(session);
        let brain = Uuid::parse_str(&session)
            .ok()
            .map(|_| dir.join("brain").join(&session));
        MediaScope {
            store: self.clone(),
            cwd: cwd.into(),
            brain,
            session,
        }
    }

    pub fn revoke_session(&self, session: &str) -> Result<()> {
        let session = crate::acp::session_key(session);
        let mut store = self.lock();
        // An update may still be doing file I/O outside the Hub lock.
        store.revoked.insert(session.clone());
        store
            .local_images
            .retain(|_, image| image.session.as_ref() != Some(&session));
        store.discard_where(|e| e.session.as_ref() == Some(&session))
    }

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
}

impl MediaScope {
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
        storage::check_local_dir(path.parent()?).ok()?;
        let meta = fs::symlink_metadata(&path).ok()?;
        if !meta.is_file() || storage::is_link(&meta) {
            return None;
        }
        let canonical = path.canonicalize().ok()?;
        let root = self.store.lock().root.clone();
        if ![Some(&self.cwd), self.brain.as_ref(), Some(&root)]
            .into_iter()
            .flatten()
            .any(|dir| {
                storage::check_local_dir(dir).is_ok()
                    && dir
                        .canonicalize()
                        .is_ok_and(|dir| canonical.starts_with(dir))
            })
        {
            return None;
        }
        let (image, stat) = inspect(&path)?;
        let mut store = self.store.lock();
        if stat.links != 1 || store.revoked.contains(&self.session) {
            return None;
        }
        let expires = SystemTime::now() + LINK;
        if let Some((id, local)) = store.local_images.iter_mut().find(|(_, l)| {
            l.session.as_ref() == Some(&self.session) && l.path == path && l.stat == stat
        }) {
            local.expires = expires;
            return Some(image_info(id, &image.name, image.mime, alt));
        }
        let id = crate::id();
        store.local_images.insert(
            id.clone(),
            LocalImage {
                session: Some(self.session.clone()),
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
        let mut hash = DefaultHasher::new();
        hash.write(&bytes);
        let hash = hash.finish();
        let mut store = self.store.lock();
        if store.revoked.contains(&self.session) {
            return None;
        }
        store.verify(None).ok()?;
        for (id, entry) in &mut store.entries {
            if entry.state != State::Released
                || entry.session.as_ref() != Some(&self.session)
                || entry.info.size != size
                || !matches!(entry.info.kind, "image" | "")
                || entry.image_hash.is_some_and(|old| old != hash)
                || entry.expires.is_none_or(|end| end <= SystemTime::now())
            {
                continue;
            }
            let Some(stat) = matching_file(entry, &bytes) else {
                continue;
            };
            entry.image_hash = Some(hash);
            entry.identity = Some(stat);
            entry.info.kind = "image";
            entry.info.mime_type = mime;
            entry.expires = Some(SystemTime::now() + LINK);
            if entry.info.name.is_empty() {
                entry.info.name = safe_basename(entry.file.as_ref()?.file_name()?.to_str()?);
            }
            return Some(image_info(id, &entry.info.name, mime, alt));
        }
        if store.bytes + size > 500 * MIB {
            return None;
        }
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
            session: Some(self.session.clone()),
            image_hash: Some(hash),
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
            entry.mark_sent()?;
            Ok(())
        };
        let result = write();
        store.bytes += size;
        store.entries.insert(id.clone(), entry);
        if result.is_err() {
            let _ = store.discard(&id);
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
        let mut fence = None;
        for line in text.lines() {
            let trimmed = line.trim_start();
            let marker = trimmed.as_bytes().first().copied();
            if let Some(ch @ (b'`' | b'~')) = marker {
                let len = trimmed.bytes().take_while(|&b| b == ch).count();
                if let Some((start, count)) = fence {
                    if start == ch && len >= count && trimmed[len..].trim().is_empty() {
                        fence = None;
                    }
                    continue;
                } else if len >= 3 {
                    fence = Some((ch, len));
                    continue;
                }
            }
            if fence.is_some() {
                continue;
            }
            for caps in TARGET.captures_iter(line) {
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

// A hash match is only a hint. Recheck file identity and compare the contents,
// including for sent files recovered after a restart.
fn matching_file(entry: &Entry, bytes: &[u8]) -> Option<Stat> {
    storage::check_dir(&entry.dir).ok()?;
    let mut file = storage::open_regular(entry.file.as_ref()?).ok()?;
    let stat = storage::stat(&file).ok()?;
    if stat.links != 1
        || stat.size != bytes.len() as u64
        || entry.identity.is_some_and(|old| old != stat)
    {
        return None;
    }
    let mut buf = [0; 8192];
    for chunk in bytes.chunks(buf.len()) {
        file.read_exact(&mut buf[..chunk.len()]).ok()?;
        if &buf[..chunk.len()] != chunk {
            return None;
        }
    }
    (storage::stat(&file).ok()? == stat).then_some(stat)
}
