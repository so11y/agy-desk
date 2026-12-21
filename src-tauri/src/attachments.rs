use crate::{
    storage::{self, Identity, Stat},
    Error, Result,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex, MutexGuard},
    time::{Duration, Instant, SystemTime},
};
use tokio::io::AsyncWriteExt;
use url::Url;
use uuid::Uuid;

const MIB: u64 = 1024 * 1024;
const INLINE_MEDIA_BUDGET: u64 = 4 * MIB;
const INLINE_MEDIA_MAX_FILES: usize = 4;
const DRAFT: Duration = Duration::from_secs(30 * 60);
const LINK: Duration = Duration::from_secs(24 * 60 * 60);

mod media;
pub use media::MediaScope;

#[cfg(test)]
mod tests;

pub fn safe_basename(value: &str) -> String {
    static DEVICE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)").unwrap()
    });
    let mut raw = value
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("");
    if raw.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && raw.as_bytes().get(1) == Some(&b':')
    {
        raw = &raw[2..];
    }
    let cleaned: String = raw
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(c,
        '<'|'>'|':'|'"'|'/'|'\\'|'|'|'?'|'*'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
        .collect();
    let name = cleaned.trim_matches([' ', '.']);
    if name.is_empty() {
        return "attachment.bin".into();
    }
    let (stem, ext) = name.split_at(name.rfind('.').unwrap_or(name.len()));
    let ext = crate::clip(ext, 24);
    let ext = ext.trim_end_matches([' ', '.']);
    let prefix = if DEVICE.is_match(name) { "_" } else { "" };
    let stem = crate::clip(&format!("{prefix}{stem}"), 120 - ext.encode_utf16().count());
    format!("{}{ext}", stem.trim_end_matches([' ', '.']))
}

fn raster(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if b.starts_with(b"\xff\xd8\xff") {
        return Some("image/jpeg");
    }
    if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        return Some("image/webp");
    }
    if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    None
}

fn sniff_file(b: &[u8], name: &str, utf8: bool) -> &'static str {
    if let Some(mime) = raster(b) {
        return mime;
    }
    if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WAVE") {
        return "audio/wav";
    }
    if b.starts_with(b"%PDF-") {
        return "application/pdf";
    }
    if b.starts_with(b"fLaC") {
        return "audio/flac";
    }
    if b.starts_with(b"OggS")
        && (b.windows(8).any(|w| w == b"OpusHead") || b.windows(6).any(|w| w == b"vorbis"))
    {
        return "audio/ogg";
    }
    if b.get(4..12) == Some(b"ftypM4A ") {
        return "audio/mp4";
    }
    if matches!(b,[255,x,..] if x&0xf6==0xf0) {
        return "audio/aac";
    }
    if b.starts_with(b"ID3") || matches!(b,[255,x,..] if x&0xe6==0xe2) {
        return "audio/mpeg";
    }
    if !utf8 {
        return "application/octet-stream";
    }
    match Path::new(name)
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase()
        .as_str()
    {
        "json" => "application/json",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "js" | "mjs" => "text/javascript",
        "ts" => "text/typescript",
        "py" => "text/x-python",
        "xml" => "application/xml",
        "css" => "text/css",
        _ => "text/plain",
    }
}

pub fn kind(mime: &str) -> &'static str {
    match mime {
        "application/pdf" => "pdf",
        "application/json" | "application/xml" => "text",
        m if m.starts_with("text/") => "text",
        m if m.starts_with("image/") => "image",
        m if m.starts_with("audio/") => "audio",
        _ => "file",
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub mime_type: &'static str,
    pub kind: &'static str,
}
#[derive(PartialEq, Eq)]
enum State {
    Uploading,
    Ready,
    Queued,
    InUse,
    Released,
}
struct Entry {
    info: Attachment,
    session: Option<String>,
    image_hash: Option<u64>,
    dir: PathBuf,
    file: Option<PathBuf>,
    identity: Option<Stat>,
    state: State,
    expires: Option<SystemTime>,
    link: bool,
}
impl Entry {
    fn mark_sent(&self) -> io::Result<()> {
        let mut marker = storage::exclusive(&self.dir.join(".sent"))?;
        if let Some(id) = self
            .session
            .as_deref()
            .and_then(|s| Uuid::parse_str(s).ok())
        {
            io::Write::write_all(&mut marker, id.as_bytes())?;
        }
        Ok(())
    }
}
#[derive(Default)]
struct Usage {
    active: u8,
    starts: VecDeque<Instant>,
}

#[derive(Clone)]
pub struct Attachments(Arc<Mutex<Store>>);
pub struct Store {
    root: PathBuf,
    root_id: Identity,
    entries: HashMap<String, Entry>,
    local_images: HashMap<String, media::LocalImage>,
    revoked: HashSet<String>,
    clients: HashMap<String, Usage>,
    bytes: u64,
}

impl Attachments {
    pub fn new(root: PathBuf) -> Result<Self> {
        storage::ensure_dir(&root).map_err(|_| Error::new(503, "附件目录不能是链接或联接点"))?;
        let mut store = Store {
            root_id: storage::dir_id(&root)?,
            root,
            entries: HashMap::new(),
            local_images: HashMap::new(),
            revoked: HashSet::new(),
            clients: HashMap::new(),
            bytes: 0,
        };
        store.restore()?;
        store.sweep();
        Ok(Self(Arc::new(Mutex::new(store))))
    }
    pub fn lock(&self) -> MutexGuard<'_, Store> {
        self.0.lock().unwrap()
    }

    pub fn begin(&self, name: &str, session: &str, client: String) -> Result<Upload> {
        let mut store = self.lock();
        let session = crate::acp::session_key(session);
        if store.revoked.contains(&session) {
            return Err(Error::conflict("会话已删除"));
        }
        let usage = store.clients.entry(client.clone()).or_default();
        usage.prune();
        if usage.active >= 4 || usage.starts.len() >= 60 {
            return Err(Error::new(429, "上传过于频繁，请稍后重试"));
        }
        usage.starts.push_back(Instant::now());
        store.verify(None)?;
        let id = crate::id();
        let name = safe_basename(name);
        let dir = store.root.join(&id);
        fs::create_dir(&dir)?;
        let file = dir.join(&name);
        let entry = Entry {
            info: Attachment {
                id: id.clone(),
                name,
                size: 0,
                mime_type: "",
                kind: "",
            },
            dir,
            file: None,
            session: Some(session),
            image_hash: None,
            state: State::Uploading,
            identity: None,
            expires: None,
            link: false,
        };
        let result = store
            .verify(Some(&entry))
            .and_then(|_| Ok(storage::exclusive(&file)?));
        let handle = match result {
            Ok(f) => f,
            Err(e) => {
                let _ = fs::remove_dir(entry.dir);
                return Err(e);
            }
        };
        let mut entry = entry;
        entry.file = Some(file);
        store.entries.insert(id.clone(), entry);
        store.clients.get_mut(&client).unwrap().active += 1;
        drop(store);
        let mut upload = Upload {
            store: self.clone(),
            client,
            id,
            handle: None,
            identity: None,
            header: Vec::new(),
            utf8_tail: Some(Vec::new()),
            committed: false,
        };
        upload.identity = Some(storage::stat(&handle)?.id);
        upload.handle = Some(tokio::fs::File::from_std(handle));
        Ok(upload)
    }
}
impl Usage {
    fn prune(&mut self) {
        while self
            .starts
            .front()
            .is_some_and(|t| t.elapsed().as_secs() >= 60)
        {
            self.starts.pop_front();
        }
    }
}

// The guard owns both the active slot and all charged bytes until the HTTP
// response has been consumed. Dropping a body or cancelling a write rolls back.
pub struct Upload {
    store: Attachments,
    client: String,
    id: String,
    handle: Option<tokio::fs::File>,
    identity: Option<Identity>,
    header: Vec<u8>,
    utf8_tail: Option<Vec<u8>>,
    committed: bool,
}
impl Upload {
    pub async fn write(&mut self, chunk: &[u8]) -> Result<()> {
        {
            let mut store = self.store.lock();
            let n = chunk.len() as u64;
            let entry = store
                .entries
                .get(&self.id)
                .filter(|e| e.state == State::Uploading)
                .ok_or_else(|| Error::conflict("上传已失效"))?;
            if entry.info.size + n > 10 * MIB {
                return Err(Error::new(413, "单个附件不能超过 10 MiB"));
            }
            if store.bytes + n > 500 * MIB {
                return Err(Error::new(413, "附件暂存空间不足"));
            }
            store.entries.get_mut(&self.id).unwrap().info.size += n;
            store.bytes += n;
        }
        self.header
            .extend_from_slice(&chunk[..chunk.len().min(128 - self.header.len())]);
        if let Some(mut tail) = self.utf8_tail.take() {
            if !chunk.contains(&0) {
                tail.extend_from_slice(chunk);
                match std::str::from_utf8(&tail) {
                    Ok(_) => self.utf8_tail = Some(Vec::new()),
                    Err(e) if e.error_len().is_none() => {
                        self.utf8_tail = Some(tail[e.valid_up_to()..].to_vec())
                    }
                    _ => {}
                }
            }
        }
        self.handle.as_mut().unwrap().write_all(chunk).await?;
        Ok(())
    }
    pub async fn finish(&mut self) -> Result<Attachment> {
        let mut handle = self.handle.take().unwrap();
        handle.flush().await?;
        drop(handle.into_std().await);
        let mut store = self.store.lock();
        let entry = store
            .entries
            .get(&self.id)
            .filter(|e| e.state == State::Uploading)
            .ok_or_else(|| Error::conflict("上传已失效"))?;
        store.verify(Some(entry))?;
        let e = store.entries.get_mut(&self.id).unwrap();
        let info = storage::stat(&storage::open_regular(e.file.as_ref().unwrap())?)?;
        if Some(info.id) != self.identity || info.links != 1 || info.size != e.info.size {
            return Err(Error::conflict("附件文件已变更"));
        }
        e.identity = Some(info);
        e.info.mime_type = sniff_file(
            &self.header,
            &e.info.name,
            self.utf8_tail.as_ref().is_some_and(Vec::is_empty),
        );
        e.info.kind = kind(e.info.mime_type);
        e.state = State::Ready;
        e.expires = Some(SystemTime::now() + DRAFT);
        Ok(e.info.clone())
    }
    pub fn commit(mut self) {
        self.committed = true;
    }
}
impl Drop for Upload {
    fn drop(&mut self) {
        drop(self.handle.take());
        let mut store = self.store.lock();
        store.clients.get_mut(&self.client).unwrap().active -= 1;
        if !self.committed
            && store
                .entries
                .get(&self.id)
                .is_some_and(|e| matches!(e.state, State::Uploading | State::Ready))
        {
            let _ = store.discard(&self.id);
        }
    }
}

impl Store {
    fn verify(&self, e: Option<&Entry>) -> Result<()> {
        if storage::dir_id(&self.root).ok() != Some(self.root_id) {
            return Err(Error::new(503, "附件目录已变更"));
        }
        if let Some(entry) = e {
            storage::check_dir(&entry.dir)
                .map_err(|_| Error::new(503, "附件目录不能是链接或联接点"))?;
        }
        Ok(())
    }

    // Recover ownership for cleanup. Old draft IDs never regain access.
    fn restore(&mut self) -> Result<()> {
        for item in fs::read_dir(&self.root)?.flatten() {
            let id = item.file_name().to_string_lossy().into_owned();
            if id.len() != 36 || Uuid::parse_str(&id).is_err() {
                continue;
            }
            if let Ok(entry) = Self::restore_entry(item.path(), id.clone()) {
                self.bytes += entry.info.size;
                self.entries.insert(id, entry);
            }
        }
        Ok(())
    }
    fn restore_entry(dir: PathBuf, id: String) -> io::Result<Entry> {
        storage::check_dir(&dir)?;
        let mut expires = fs::symlink_metadata(&dir)?.modified()? + DRAFT;
        let mut file = None;
        let mut size = 0;
        let mut session = None;
        for item in fs::read_dir(&dir)? {
            let item = item?;
            let path = item.path();
            let m = fs::symlink_metadata(&path)?;
            if !m.is_file() || storage::is_link(&m) {
                return Err(io::Error::other("无效文件"));
            }
            if item.file_name() == ".sent" {
                expires = m.modified()? + LINK;
                if m.len() == 16 {
                    let mut bytes = [0; 16];
                    storage::open_regular(&path)?.read_exact(&mut bytes)?;
                    session = Some(Uuid::from_bytes(bytes).to_string());
                }
            } else if file.is_some() {
                return Err(io::Error::other("附件目录异常"));
            } else {
                size = m.len();
                file = Some(path);
            }
        }
        Ok(Entry {
            dir,
            file,
            session,
            image_hash: None,
            state: State::Released,
            identity: None,
            expires: Some(expires),
            link: false,
            info: Attachment {
                id,
                name: String::new(),
                size,
                mime_type: "",
                kind: "",
            },
        })
    }
    pub fn sweep(&mut self) {
        let now = SystemTime::now();
        self.local_images.retain(|_, image| image.expires > now);
        let _ = self.discard_where(|e| e.expires.is_some_and(|t| t <= now));
        self.clients.retain(|_, c| {
            c.prune();
            c.active > 0 || !c.starts.is_empty()
        });
    }
    fn discard_where(&mut self, predicate: impl Fn(&Entry) -> bool) -> Result<()> {
        let ids: Vec<_> = self
            .entries
            .values()
            .filter(|e| predicate(e))
            .map(|e| e.info.id.clone())
            .collect();
        let mut result = Ok(());
        for id in ids {
            result = result.and(self.discard(&id));
        }
        result
    }
    fn discard(&mut self, id: &str) -> Result<()> {
        let Some(mut e) = self.entries.remove(id) else {
            return Ok(());
        };
        let remove = || -> Result<()> {
            self.verify(None)?;
            match storage::check_dir(&e.dir) {
                Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
                res => res?,
            }
            for p in e.file.iter().cloned().chain([e.dir.join(".sent")]) {
                if let Err(err) = fs::remove_file(p) {
                    if err.kind() != io::ErrorKind::NotFound {
                        return Err(err.into());
                    }
                }
            }
            fs::remove_dir(&e.dir)?;
            Ok(())
        };
        let result = remove();
        if result.is_ok() {
            self.bytes -= e.info.size;
        } else {
            e.state = State::Released;
            e.expires = Some(SystemTime::UNIX_EPOCH);
            self.entries.insert(id.into(), e);
        }
        result
    }
    pub fn clear_drafts(&mut self, session: &str) {
        let session = crate::acp::session_key(session);
        let _ =
            self.discard_where(|e| e.state == State::Ready && e.session.as_ref() == Some(&session));
    }
    pub fn remove(&mut self, id: &str, session: &str) -> Result<()> {
        if !self
            .entries
            .get(id)
            .is_some_and(|e| e.state == State::Ready && e.session.as_deref() == Some(session))
        {
            return Err(Error::new(404, "附件不存在或已发送"));
        }
        self.discard(id)
    }

    pub fn claim(
        &mut self,
        ids: &[String],
        session: &str,
        caps: &Value,
    ) -> Result<Vec<Attachment>> {
        if ids.len() > 20 {
            return Err(Error::new(413, "每条消息最多 20 个附件"));
        }
        if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
            return Err(Error::bad("附件重复"));
        }
        let now = SystemTime::now();
        let expired: Vec<_> = ids
            .iter()
            .filter(|id| {
                !self.entries.get(*id).is_some_and(|e| {
                    e.state == State::Ready
                        && e.session.as_deref() == Some(session)
                        && e.expires.is_some_and(|t| t > now)
                })
            })
            .cloned()
            .collect();
        if !expired.is_empty() {
            let mut err = Error::conflict("附件已失效，请重新上传");
            err.code = Some("ATTACHMENT_EXPIRED");
            err.expired_ids = expired;
            return Err(err);
        }
        let files: Vec<_> = ids.iter().map(|id| self.entries[id].info.clone()).collect();
        if files.iter().map(|f| f.size).sum::<u64>() > 20 * MIB {
            return Err(Error::new(413, "附件总大小不能超过 20 MiB"));
        }
        let native = |f: &Attachment| matches!(f.kind, "image" | "audio") && caps[f.kind] == true;
        // Keep inline media within a small budget so long multi-image sessions
        // do not exhaust the upstream 24 MiB request media cap; excess files fall
        // back to local resource_link entries.
        let mut media = INLINE_MEDIA_BUDGET;
        let mut media_slots = INLINE_MEDIA_MAX_FILES;
        let mut text = 128 * 1024;
        for f in &files {
            let e = self.entries.get_mut(&f.id).unwrap();
            e.state = State::Queued;
            e.expires = None;
            let inline = if native(f) || (caps["embeddedContext"] == true && f.kind == "pdf") {
                if media_slots > 0 && f.size <= media {
                    media -= f.size;
                    media_slots -= 1;
                    true
                } else {
                    false
                }
            } else if caps["embeddedContext"] == true && f.kind == "text" && f.size <= text {
                text -= f.size;
                true
            } else {
                false
            };
            e.link = !inline;
        }
        Ok(files)
    }

    pub fn build_prompt_blocks(&mut self, files: &[Attachment]) -> Result<Vec<Value>> {
        let mut blocks = Vec::with_capacity(files.len());
        for f in files {
            let e = self
                .entries
                .get(&f.id)
                .filter(|e| e.state == State::Queued)
                .ok_or_else(|| Error::conflict("附件已失效"))?;
            self.verify(Some(e))?;
            let path = e.file.as_ref().unwrap();
            let mut file = storage::open_regular(path)?;
            let verify = |handle: &fs::File| -> Result<()> {
                let stat = storage::stat(handle)?;
                if stat.links != 1 || Some(stat) != e.identity {
                    return Err(Error::conflict("附件文件已变更"));
                }
                Ok(())
            };
            verify(&file)?;
            let uri = Url::from_file_path(path)
                .map_err(|_| Error::bad("无效的附件路径"))?
                .to_string();
            if e.link || f.kind == "image" {
                e.mark_sent()?;
            }
            let block = if e.link {
                json!({"type":"resource_link","name":f.name,"uri":uri,"size":f.size,"mimeType":f.mime_type})
            } else {
                let mut data = Vec::with_capacity(f.size as usize);
                (&mut file).take(f.size + 1).read_to_end(&mut data)?;
                verify(&file)?;
                if data.len() as u64 != f.size {
                    return Err(Error::conflict("附件文件已变更"));
                }
                match f.kind {
                    "image" | "audio" => {
                        json!({"type":f.kind,"mimeType":f.mime_type,"data":STANDARD.encode(data)})
                    }
                    "text" => {
                        let text = String::from_utf8(data)
                            .map_err(|_| Error::conflict("附件文件已变更"))?;
                        json!({"type":"resource","resource":{"uri":uri,"mimeType":f.mime_type,"text":text}})
                    }
                    _ => {
                        json!({"type":"resource","resource":{"uri":uri,"mimeType":f.mime_type,"blob":STANDARD.encode(data)}})
                    }
                }
            };
            self.entries.get_mut(&f.id).unwrap().state = State::InUse;
            blocks.push(block);
        }
        Ok(blocks)
    }
    pub fn release(&mut self, files: &[Attachment], sent: bool) {
        for f in files {
            let Some(e) = self.entries.get(&f.id) else {
                continue;
            };
            if e.state == State::Released {
                continue;
            }
            if sent && (e.link || e.info.kind == "image") {
                let now = SystemTime::now();
                if self.verify(Some(e)).is_ok() {
                    let marker = e.dir.join(".sent");
                    if fs::symlink_metadata(&marker)
                        .is_ok_and(|m| m.is_file() && !storage::is_link(&m))
                    {
                        let _ = fs::OpenOptions::new()
                            .write(true)
                            .open(marker)
                            .and_then(|f| f.set_modified(now));
                    }
                }
                let entry = self.entries.get_mut(&f.id).unwrap();
                entry.state = State::Released;
                entry.expires = Some(now + LINK);
            } else {
                let _ = self.discard(&f.id);
            }
        }
    }
}
