use super::*;
impl Attachments {
    pub(crate) fn handle_count(&self) -> usize {
        Arc::strong_count(&self.0)
    }
}
fn setup() -> (tempfile::TempDir, Attachments) {
    let dir = crate::fixture();
    let store = Attachments::new(dir.path().join("store")).unwrap();
    (dir, store)
}
async fn put(store: &Attachments, name: &str, bytes: &[u8]) -> Attachment {
    let mut u = store.begin(name, "s", "client".into()).unwrap();
    u.write(bytes).await.unwrap();
    let a = u.finish().await.unwrap();
    u.commit();
    a
}
fn ids(files: &[Attachment]) -> Vec<String> {
    files.iter().map(|f| f.id.clone()).collect()
}

#[test]
fn win32_device_ads_controls_and_utf16_cap() {
    for name in ["CON", "prn.txt", "Aux", "com1.dat", "LPT9", "COM²"] {
        assert_eq!(safe_basename(name), format!("_{name}"));
    }
    assert_eq!(safe_basename("NUL .csv"), "_NUL.csv");
    assert_eq!(safe_basename("a:b:c?\0<>.txt ."), "bc.txt");
    assert_eq!(safe_basename("../..\\foo\\hello.txt"), "hello.txt");
    assert_eq!(safe_basename(" .\u{202e}..\u{0001}"), "attachment.bin");
    let prefix = "x".repeat(115);
    assert_eq!(
        safe_basename(&format!("{prefix}📎.txt")),
        format!("{prefix}�.txt")
    );
}

#[test]
fn actual_magic_precedes_extensions() {
    for (bytes, mime) in [
        (&b"\x89PNG\r\n\x1a\n"[..], "image/png"),
        (b"\xff\xd8\xff", "image/jpeg"),
        (b"RIFF....WEBP", "image/webp"),
        (b"GIF89a", "image/gif"),
        (b"GIF87a", "image/gif"),
        (b"RIFF....WAVE", "audio/wav"),
        (b"fLaC", "audio/flac"),
        (b"OggS....OpusHead", "audio/ogg"),
        (b"OggSvorbis", "audio/ogg"),
        (b"....ftypM4A ", "audio/mp4"),
        (b"\xff\xf1", "audio/aac"),
        (b"ID3", "audio/mpeg"),
        (b"\xff\xfb", "audio/mpeg"),
        (b"%PDF-", "application/pdf"),
        (b"OggSvideo", "application/octet-stream"),
    ] {
        assert_eq!(sniff_file(bytes, "x.md", false), mime);
    }
    assert_eq!(sniff_file(b"text", "PHOTO.PNG", true), "text/plain");
}

#[tokio::test]
async fn streaming_text_boundary_invalid_utf8_and_nul() {
    let (_dir, store) = setup();
    let mut u = store.begin("x.md", "s", "client".into()).unwrap();
    u.write(&[0xe4, 0xbd]).await.unwrap();
    u.write(&[0xa0]).await.unwrap();
    assert_eq!(u.finish().await.unwrap().mime_type, "text/markdown");
    u.commit();
    for bytes in [&[0xe4, 0xbd][..], &[0xff], b"a\0"] {
        assert_eq!(put(&store, "x.json", bytes).await.kind, "file");
    }
}
#[tokio::test]
async fn capability_budget_resources_native_and_private_links() {
    let (dir, store) = setup();
    let files = [
        put(&store, "a.png", b"GIF89a").await,
        put(&store, "b.wav", b"fLaC").await,
        put(&store, "c.txt", b"text").await,
        put(&store, "doc", b"%PDF-").await,
        put(&store, "a #1", b"\0").await,
    ];
    {
        let mut s = store.lock();
        let claimed = s
            .claim(
                &ids(&files),
                "s",
                &json!({"image":true,"audio":true,"embeddedContext":true}),
            )
            .unwrap();
        let blocks = s.build_prompt_blocks(&claimed).unwrap();
        assert_eq!(blocks[0]["type"], "image");
        assert_eq!(blocks[0]["data"], STANDARD.encode(b"GIF89a"));
        assert_eq!(blocks[1]["type"], "audio");
        assert_eq!(blocks[2]["resource"]["text"], "text");
        assert_eq!(blocks[3]["resource"]["blob"], STANDARD.encode(b"%PDF-"));
        assert_eq!(blocks[4]["type"], "resource_link");
        let uri = Url::parse(blocks[4]["uri"].as_str().unwrap()).unwrap();
        assert_eq!(fs::read(uri.to_file_path().unwrap()).unwrap(), b"\0");
        assert!(s.entries[&files[4].id].dir.join(".sent").exists());
        s.release(&files, true);
        assert_eq!(s.bytes, 7);
        let image = &s.entries[&files[0].id];
        assert!(image.dir.join(".sent").exists());
        assert!(image.expires.unwrap() > SystemTime::now() + LINK - Duration::from_secs(10));
        assert!(
            s.entries[&files[4].id].expires.unwrap()
                > SystemTime::now() + LINK - Duration::from_secs(10)
        );
    }
    let restored = Attachments::new(dir.path().join("store")).unwrap();
    let mut s = restored.lock();
    assert_eq!(s.bytes, 7);
    s.entries.get_mut(&files[0].id).unwrap().expires = Some(SystemTime::UNIX_EPOCH);
    assert_eq!(
        s.claim(&[files[4].id.clone()], "s", &Value::Null)
            .unwrap_err()
            .status,
        409
    );
    let entry = s.entries.get_mut(&files[4].id).unwrap();
    assert!(entry.expires.unwrap() > SystemTime::now() + DRAFT);
    entry.expires = Some(SystemTime::UNIX_EPOCH);
    s.sweep();
    assert_eq!(s.bytes, 0);
}

#[tokio::test]
async fn aggregate_inline_context_falls_back_to_links() {
    let (_dir, store) = setup();
    let files = [
        put(&store, "a", &vec![b'a'; 128 * 1024]).await,
        put(&store, "b", b"b").await,
        put(&store, "c", b"GIF89a").await,
        put(&store, "d", b"ID3").await,
        put(&store, "e", b"%PDF-").await,
    ];
    {
        let mut s = store.lock();
        s.entries.get_mut(&files[2].id).unwrap().info.size = 5 * MIB;
        s.entries.get_mut(&files[3].id).unwrap().info.size = 4 * MIB;
        s.claim(
            &ids(&files),
            "s",
            &json!({"image":true,"audio":true,"embeddedContext":true}),
        )
        .unwrap();
        // 5 MiB image exceeds the 4 MiB inline budget and falls back to resource_link,
        // while the 4 MiB audio fits and consumes the remaining budget so the PDF also links.
        assert_eq!(
            files.each_ref().map(|f| s.entries[&f.id].link),
            [false, true, true, false, true]
        );
    }

    let mut small_images = Vec::new();
    for i in 0..6 {
        small_images.push(put(&store, &format!("p{i}.gif"), b"GIF89a").await);
    }
    let mut s = store.lock();
    s.claim(&ids(&small_images), "s", &json!({"image":true}))
        .unwrap();
    assert_eq!(
        small_images
            .iter()
            .map(|f| s.entries[&f.id].link)
            .collect::<Vec<_>>(),
        vec![false, false, false, false, true, true]
    );
}

#[tokio::test]
async fn atomic_claim_rejects_all_stale_ids_and_tampering() {
    let (_dir, store) = setup();
    let a = put(&store, "a", b"abc").await;
    let b = put(&store, "b", b"abc").await;
    let mut s = store.lock();
    s.entries.get_mut(&a.id).unwrap().expires = Some(SystemTime::UNIX_EPOCH);
    assert_eq!(
        s.claim(
            &[a.id.clone(), b.id.clone(), "unknown".into()],
            "s",
            &Value::Null
        )
        .unwrap_err()
        .expired_ids,
        [a.id.clone(), "unknown".into()]
    );
    assert_eq!(
        s.claim(&[b.id.clone(), b.id.clone()], "s", &Value::Null)
            .unwrap_err()
            .status,
        400
    );
    assert_eq!(
        s.claim(std::slice::from_ref(&b.id), "other", &Value::Null)
            .unwrap_err()
            .status,
        409
    );
    let files = s
        .claim(std::slice::from_ref(&b.id), "s", &Value::Null)
        .unwrap();
    let file = s.entries[&b.id].file.as_ref().unwrap();
    fs::write(file, b"changed").unwrap();
    assert!(s.build_prompt_blocks(&files).is_err());
    s.release(&files, false);
    s.sweep();
    assert_eq!(s.bytes, 0);
}

#[tokio::test]
async fn client_start_active_byte_and_message_limits() {
    let (_dir, store) = setup();
    let begin = || store.begin("a", "s", "peer".into());
    let slots: Vec<_> = (0..4).map(|_| begin().unwrap()).collect();
    assert_eq!(begin().err().unwrap().status, 429);
    drop(slots);
    for _ in 4..60 {
        drop(begin().unwrap());
    }
    assert_eq!(begin().err().unwrap().status, 429);
    let mut other = store.begin("a", "s", "other".into()).unwrap();
    other.write(b"a").await.unwrap();
    assert_eq!(
        other
            .write(&vec![0; 10 * MIB as usize])
            .await
            .unwrap_err()
            .status,
        413
    );
    drop(other);
    assert_eq!(store.lock().bytes, 0);
    let mut u = store.begin("a", "s", "other".into()).unwrap();
    store.lock().bytes = 500 * MIB;
    assert_eq!(u.write(b"x").await.unwrap_err().status, 413);
    store.lock().bytes = 0;
    drop(u);
    let files = [
        put(&store, "a", b"x").await,
        put(&store, "b", b"x").await,
        put(&store, "c", b"x").await,
    ];
    let mut twenty = Vec::with_capacity(20);
    for i in 0..20 {
        twenty.push(put(&store, &format!("f{i}.txt"), b"x").await);
    }
    let mut s = store.lock();
    for f in &files {
        s.entries.get_mut(&f.id).unwrap().info.size = 8 * MIB;
    }
    assert_eq!(
        s.claim(&ids(&files), "s", &Value::Null).unwrap_err().status,
        413
    );
    assert_eq!(s.claim(&ids(&twenty), "s", &Value::Null).unwrap().len(), 20);
    assert_eq!(
        s.claim(&vec!["x".into(); 21], "s", &Value::Null)
            .unwrap_err()
            .status,
        413
    );
}

#[tokio::test]
async fn restart_isolates_debris_and_root_replacement() {
    let (dir, store) = setup();
    let root = dir.path().join("store");
    let a = put(&store, "a", b"abc").await;
    let malformed = root.join(crate::id());
    fs::create_dir(&malformed).unwrap();
    fs::write(malformed.join("x"), "x").unwrap();
    fs::write(malformed.join("y"), "y").unwrap();
    let nested = root.join(crate::id());
    fs::create_dir(&nested).unwrap();
    fs::create_dir(nested.join("bad")).unwrap();
    let restored = Attachments::new(root.clone()).unwrap();
    assert_eq!(restored.lock().bytes, 3);
    assert!(restored.lock().remove(&a.id, "s").is_err());
    fs::rename(&root, dir.path().join("old")).unwrap();
    fs::create_dir(&root).unwrap();
    assert_eq!(store.begin("a", "s", "x".into()).err().unwrap().status, 503);
    assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
}

#[tokio::test]
async fn previews_require_registered_raster_and_expire_with_sent_files() {
    let (tmp, store) = setup();
    let scope = store.scope(tmp.path(), tmp.path(), "s");
    for data in [b"<svg/>".as_slice(), b"hello"] {
        assert!(scope
            .register_image(&json!({"mimeType":"image/png","data":STANDARD.encode(data)}))
            .is_none());
    }
    let image = put(&store, "a.gif", b"GIF89a").await;
    assert!(store.open_image(&image.id).is_none());
    let files = store
        .lock()
        .claim(std::slice::from_ref(&image.id), "s", &json!({"image":true}))
        .unwrap();
    store.lock().build_prompt_blocks(&files).unwrap();
    store.lock().release(&files, true);
    assert_eq!(store.open_image(&image.id).unwrap().mime, "image/gif");
    let path = {
        let mut s = store.lock();
        let e = s.entries.get_mut(&image.id).unwrap();
        e.expires = Some(SystemTime::UNIX_EPOCH);
        let path = e.file.clone().unwrap();
        s.sweep();
        path
    };
    assert!(!path.exists());
    assert!(store.open_image(&image.id).is_none());
}

#[test]
fn local_markdown_is_read_only_deduplicated_and_checked_again_on_open() {
    let (tmp, store) = setup();
    let file = tmp.path().join("测 试.PNG");
    fs::write(&file, b"\x89PNG\r\n\x1a\n").unwrap();
    let uri = Url::from_file_path(&file).unwrap().to_string();
    let native = file.to_str().unwrap();
    let slash = native.replace('\\', "/");
    let encoded = slash.replace(' ', "%20");
    let mut targets = vec![native, &slash, &encoded, &uri];
    #[cfg(windows)]
    let leading = format!("/{slash}");
    #[cfg(windows)]
    targets.push(&leading);
    let text = targets
        .iter()
        .map(|p| format!("![a](<{p}>)"))
        .collect::<Vec<_>>()
        .join("\n");
    let mut b = json!({"text":text});
    let scope = store.scope(tmp.path(), tmp.path(), "s");
    scope.map_markdown(&mut b);
    assert_eq!(b["text"], text);
    let url = b["media"][&uri]["url"].as_str().unwrap();
    for target in targets {
        assert_eq!(b["media"][target]["url"], url);
    }
    let mut links = json!({"text":format!("[label]({uri}) {uri} file://server/share/a.png ![x](https://host/a.png)")});
    scope.map_markdown(&mut links);
    assert_eq!(links["media"].as_object().unwrap().len(), 1);
    let id = url.strip_prefix("/api/media/").unwrap();
    assert_eq!(store.open_image(id).unwrap().mime, "image/png");
    fs::write(&file, b"<svg/>").unwrap();
    assert!(store.open_image(id).is_none());
    let mut s = store.lock();
    s.local_images.get_mut(id).unwrap().expires = SystemTime::UNIX_EPOCH;
    s.sweep();
    assert!(s.local_images.is_empty());
    assert_eq!(fs::read(file).unwrap(), b"<svg/>");
}

#[test]
fn local_images_stay_inside_the_workspace_session_brain_or_attachment_root() {
    let (tmp, store) = setup();
    let cwd = tmp.path().join("work");
    let dir = tmp.path().join("agy-desk");
    let session = crate::id();
    let scope = store.scope(&cwd, &dir, &session);
    let make_image = |root: PathBuf| {
        fs::create_dir_all(&root).unwrap();
        let path = root.join("image.gif");
        fs::write(&path, b"GIF89a").unwrap();
        Url::from_file_path(path).unwrap().to_string()
    };
    let workspace = make_image(cwd.clone());
    let brain = make_image(dir.join("brain").join(&session));
    let owned = make_image(tmp.path().join("store"));
    let other = make_image(dir.join("brain").join(crate::id()));
    let outside = make_image(tmp.path().join("work-other"));
    let mut block = json!({"text":format!("````md\n![a]({workspace})\n```\n{workspace}\n````\n~~~text\n{brain}\n~~~\n![a]({other}) {outside}\n![ok]({owned})")});
    scope.map_markdown(&mut block);
    assert_eq!(block["media"].as_object().unwrap().len(), 1);
    assert!(block["media"][&owned]["url"].is_string());
    assert_eq!(store.lock().local_images.len(), 1);
    for uri in [workspace, brain, owned] {
        assert!(scope.register_image(&json!({"uri":uri})).is_some());
    }
    for uri in [other, outside, "file://server/share/x.gif".into()] {
        assert!(scope.register_image(&json!({"uri":uri})).is_none());
    }
    let traversal = cwd.join("..").join("work-other").join("image.gif");
    assert!(scope.register_image(&json!({"uri":traversal})).is_none());
}

#[test]
fn inline_images_reuse_exact_bytes_before_quota_and_revoke_per_session() {
    let (tmp, store) = setup();
    let session = crate::id();
    let scope = store.scope(tmp.path(), tmp.path(), &session);
    let other = store.scope(tmp.path(), tmp.path(), "other");
    let image = json!({"data":STANDARD.encode(b"GIF89a"),"alt":"first"});
    let first = scope.register_image(&image).unwrap();
    let id = first["id"].as_str().unwrap();
    store.lock().bytes = 500 * MIB;
    let same = scope
        .register_image(&json!({"data":"R0lGODlh","alt":"again"}))
        .unwrap();
    assert_eq!(same["id"], id);
    assert_eq!(same["alt"], "again");
    assert_eq!(store.lock().entries.len(), 1);
    store.lock().bytes = 6;
    // Force the same candidate set as a hash collision on equal-length files.
    store.lock().entries.get_mut(id).unwrap().image_hash = None;
    let distinct = scope
        .register_image(&json!({"data":STANDARD.encode(b"GIF87a")}))
        .unwrap();
    assert_ne!(distinct["id"], id);
    let separate = other.register_image(&image).unwrap();
    let separate = separate["id"].as_str().unwrap();
    assert_ne!(separate, id);
    assert_eq!(store.lock().bytes, 18);
    let file = tmp.path().join("shared.gif");
    fs::write(&file, b"GIF89a").unwrap();
    let local = scope.register_image(&json!({"uri":file})).unwrap();
    let other_local = other.register_image(&json!({"uri":file})).unwrap();
    store.revoke_session(&session.to_uppercase()).unwrap();
    assert_eq!(store.lock().bytes, 6);
    assert!(store.open_image(id).is_none());
    assert!(store.open_image(local["id"].as_str().unwrap()).is_none());
    assert!(store.open_image(separate).is_some());
    assert!(store
        .open_image(other_local["id"].as_str().unwrap())
        .is_some());
    assert!(scope.register_image(&image).is_none());
    assert!(scope.register_image(&json!({"uri":file})).is_none());
    assert!(file.exists());
}

#[tokio::test]
async fn sent_ownership_survives_restart_and_revocation_invalidates_an_upload() {
    let (tmp, store) = setup();
    let session = crate::id();
    let data = json!({"data":"R0lGODlh"});
    let first = store
        .scope(tmp.path(), tmp.path(), &session)
        .register_image(&data)
        .unwrap();
    drop(store);
    let store = Attachments::new(tmp.path().join("store")).unwrap();
    let scope = store.scope(tmp.path(), tmp.path(), &session);
    assert_eq!(scope.register_image(&data).unwrap()["id"], first["id"]);
    assert_eq!(store.lock().bytes, 6);
    let mut uploading = store.begin("new.gif", &session, "peer".into()).unwrap();
    store.revoke_session(&session).unwrap();
    assert!(uploading.write(b"GIF89a").await.is_err());
    assert!(uploading.finish().await.is_err());
    drop(uploading);
    store.lock().sweep();
    assert_eq!(store.lock().bytes, 0);
    assert_eq!(fs::read_dir(tmp.path().join("store")).unwrap().count(), 0);
}
