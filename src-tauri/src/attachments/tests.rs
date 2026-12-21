use super::*;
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
        assert_eq!(s.bytes, 1);
        assert!(
            s.entries[&files[4].id].expires.unwrap()
                > SystemTime::now() + LINK - Duration::from_secs(10)
        );
    }
    let restored = Attachments::new(dir.path().join("store")).unwrap();
    let mut s = restored.lock();
    assert_eq!(s.bytes, 1);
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
    let mut s = store.lock();
    s.entries.get_mut(&files[2].id).unwrap().info.size = 9 * MIB;
    s.entries.get_mut(&files[3].id).unwrap().info.size = 8 * MIB;
    assert_eq!(
        s.claim(&ids(&files), "s", &json!({"image":true}))
            .unwrap_err()
            .status,
        413
    );
    s.claim(
        &ids(&files),
        "s",
        &json!({"audio":true,"embeddedContext":true}),
    )
    .unwrap();
    assert_eq!(
        files.each_ref().map(|f| s.entries[&f.id].link),
        [false, true, true, false, true]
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
    assert_eq!(
        s.claim(&ids(&twenty), "s", &Value::Null).unwrap().len(),
        20
    );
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
