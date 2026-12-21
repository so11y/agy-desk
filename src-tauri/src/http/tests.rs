use super::*;
use axum::http::request::Builder;
use tower::ServiceExt;

struct Fixture {
    _tmp: tempfile::TempDir,
    state: Arc<AppState>,
    token: String,
}
impl Fixture {
    fn new() -> Self {
        let tmp = crate::fixture();
        let root = tmp.path();
        let state = AppState::new(
            3188,
            root.into(),
            root.join("agy-desk"),
            root.join("files"),
            root.to_string_lossy().into_owned(),
        )
        .unwrap();
        let token = state
            .tunnel
            .pairing_url()
            .split("?token=")
            .last()
            .unwrap()
            .to_string();
        Self {
            _tmp: tmp,
            state,
            token,
        }
    }
    async fn call(&self, builder: Builder, body: impl Into<Body>) -> Response {
        router(self.state.clone())
            .oneshot(builder.body(body.into()).unwrap())
            .await
            .unwrap()
    }
    fn get(&self, path: &str) -> Builder {
        Request::get(path).header(HOST, "localhost:3188")
    }
    fn post(&self, path: &str) -> Builder {
        Request::post(path)
            .header(HOST, "localhost:3188")
            .header(CONTENT_TYPE, "application/json")
    }
    fn bearer(&self) -> String {
        format!("Bearer {}", self.token)
    }
    fn upload(&self) -> Builder {
        Request::post("/api/attachments/upload")
            .header(HOST, "localhost:3188")
            .header(AUTHORIZATION, self.bearer())
            .header(CONTENT_TYPE, "application/octet-stream")
            .header("x-session-id", "s")
            .header("x-upload-name", "..%5C%E4%BD%A0.txt")
    }
    fn count(&self) -> usize {
        std::fs::read_dir(self._tmp.path().join("files"))
            .unwrap()
            .count()
    }
}
async fn data(r: Response) -> Value {
    let bytes = r.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn literal_assets_only_and_exact_csp() {
    let f = Fixture::new();
    let r = f.call(f.get("/"), "").await;
    assert_eq!(r.status(), 200);
    assert_eq!(r.headers()[CONTENT_SECURITY_POLICY], CSP);
    assert_eq!(r.headers()[CACHE_CONTROL], "no-store");
    assert_eq!(r.headers()[X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(r.headers()[REFERRER_POLICY], "no-referrer");
    for path in [
        "/desktop.html",
        "/.vite/manifest.json",
        "/index.html",
        "/assets/%67emini.svg",
        "/assets/../desktop.html",
    ] {
        assert_eq!(
            f.call(f.get(path).header(AUTHORIZATION, f.bearer()), "")
                .await
                .status(),
            404
        );
    }
    for path in crate::assets::Web::iter().filter(|s| s.starts_with("assets/desktop-")) {
        assert_eq!(
            f.call(
                f.get(&format!("/{path}")).header(AUTHORIZATION, f.bearer()),
                ""
            )
            .await
            .status(),
            404
        );
    }
    let hashed = f.state.assets.keys().find(|s| s.ends_with(".js")).unwrap();
    let r = f.call(f.get(hashed), "").await;
    assert_eq!(
        r.headers()[CACHE_CONTROL],
        "public, max-age=31536000, immutable"
    );
}

#[tokio::test]
async fn host_origin_and_csrf_are_independent_of_pairing() {
    let f = Fixture::new();
    assert_eq!(
        f.call(Request::get("/").header(HOST, "bad.test:3188"), "")
            .await
            .status(),
        403
    );
    assert_eq!(f.call(f.get("/api/state"), "").await.status(), 401);
    assert_eq!(
        f.call(
            f.get("/api/state")
                .header(AUTHORIZATION, f.bearer())
                .header(ORIGIN, "http://127.0.0.1:3188"),
            ""
        )
        .await
        .status(),
        403
    );
    assert_eq!(f.call(f.post("/api/auth/pair"), "{}").await.status(), 403);
    assert_eq!(
        f.call(
            f.post("/api/auth/pair")
                .header(ORIGIN, "http://localhost:3188"),
            "{}"
        )
        .await
        .status(),
        401
    );
    let cookie = format!("agy_desk_token={}", f.token);
    assert_eq!(
        f.call(f.post("/api/settings").header(COOKIE, &cookie), "{}")
            .await
            .status(),
        403
    );
    assert_eq!(
        f.call(
            f.get("/ws")
                .header(COOKIE, &cookie)
                .header(UPGRADE, "websocket"),
            ""
        )
        .await
        .status(),
        403
    );
    let r = f
        .call(
            f.post("/api/settings").header(AUTHORIZATION, f.bearer()),
            r#"{"defaultApprovalPolicy":"turbo"}"#,
        )
        .await;
    let state = data(r).await;
    assert_eq!(state["snapshot"]["agy"]["approvalPolicy"], "ask");
    assert_eq!(state["snapshot"]["agy"]["defaultApprovalPolicy"], "turbo");
    assert_eq!(
        f.call(
            f.post("/api/settings").header(AUTHORIZATION, f.bearer()),
            "[]"
        )
        .await
        .status(),
        400
    );
    assert_eq!(
        f.call(f.get("/api/qr").header(COOKIE, cookie), "")
            .await
            .status(),
        403
    );
}

#[tokio::test]
async fn pairing_redirect_cookie_snapshot_and_rotation() {
    let f = Fixture::new();
    let r = f.call(f.get(&format!("/?token={}", f.token)), "").await;
    assert_eq!(r.status(), 302);
    assert_eq!(r.headers()[LOCATION], "/");
    assert!(r.headers()[SET_COOKIE]
        .to_str()
        .unwrap()
        .ends_with("HttpOnly; SameSite=Lax"));
    let r = f
        .call(
            f.post("/api/auth/pair")
                .header(ORIGIN, "http://localhost:3188")
                .header("x-forwarded-proto", "https"),
            json!({"token":f.token}).to_string(),
        )
        .await;
    let cookie = r.headers()[SET_COOKIE].to_str().unwrap();
    assert!(cookie.ends_with("HttpOnly; SameSite=Lax; Secure"));
    let r = f.call(f.get("/api/state").header(COOKIE, cookie), "").await;
    let v = data(r).await;
    let snap = &v["snapshot"];
    assert_eq!(snap["tunnel"], json!({"mode":"lan","status":"idle"}));
    assert!(!v.to_string().contains("pairingUrl"));
    assert!(snap.get("tunnelTools").is_none());
    assert!(snap.get("agents").is_none());
    for key in ["sessions", "agentInfo", "appDataDir"] {
        assert!(snap["agy"].get(key).is_none());
    }
    assert_eq!(snap["agy"]["sessionTitle"], "新对话");
    for k in [
        "error",
        "cwd",
        "account",
        "tier",
        "activeTurnId",
        "messages",
        "pendingPermissions",
        "status",
        "configOptions",
        "approvalPolicy",
        "defaultApprovalPolicy",
        "projects",
        "archivedSessions",
        "queuedPrompts",
        "sessionId",
        "promptCapabilities",
    ] {
        assert!(snap["agy"].get(k).is_some(), "missing {k}");
    }
    let desktop = f.state.snapshot(true);
    assert!(desktop["tunnel"]["pairingUrl"]
        .as_str()
        .unwrap()
        .contains(&f.token));
    assert!(desktop["devtunnelAvailable"].is_boolean());
    assert!(desktop.get("agyPath").is_some());
    assert!(desktop["tunnel"].get("logs").is_none());
    let agy = desktop["agy"].as_object().unwrap();
    assert_eq!(agy.len(), 6);
    for k in [
        "status",
        "error",
        "tier",
        "account",
        "cwd",
        "pendingPermissions",
    ] {
        assert!(agy.contains_key(k));
    }
    assert_eq!(snap["instanceId"], desktop["instanceId"]);
    assert!(desktop["revision"].as_u64() > snap["revision"].as_u64());
    f.state.rotate().unwrap();
    assert_eq!(
        f.call(f.get("/api/state").header(AUTHORIZATION, f.bearer()), "")
            .await
            .status(),
        401
    );
}

#[tokio::test]
async fn binary_upload_remove_and_expired_ids() {
    let f = Fixture::new();
    assert_eq!(f.call(f.upload(), "").await.status(), 409);
    let _rx = f.state.hub.mock_connected();
    let r = f.call(f.upload(), vec![b'x'; 2 * 1024 * 1024 + 1]).await;
    assert_eq!(r.status(), 201);
    let v = data(r).await;
    let a = &v["attachment"];
    assert_eq!(a["size"], 2 * 1024 * 1024 + 1);
    assert_eq!(a["name"], "你.txt");
    assert_eq!(a.as_object().unwrap().len(), 5);
    assert_eq!(f.count(), 1);
    let r = f
        .call(
            f.post("/api/attachments/remove")
                .header(AUTHORIZATION, f.bearer()),
            json!({"id":a["id"]}).to_string(),
        )
        .await;
    assert_eq!(data(r).await, json!({"ok":true}));
    assert_eq!(f.count(), 0);
    let ids = json!([a["id"], "missing"]);
    let r = f
        .call(
            f.post("/api/chat/prompt").header(AUTHORIZATION, f.bearer()),
            json!({"sessionId":"s","attachmentIds":ids}).to_string(),
        )
        .await;
    assert_eq!(r.status(), 409);
    let v = data(r).await;
    assert_eq!(v["code"], "ATTACHMENT_EXPIRED");
    assert_eq!(v["expiredIds"], ids);
    let r = f
        .call(
            f.post("/api/chat/prompt").header(AUTHORIZATION, f.bearer()),
            r#"{"text":"hello"}"#,
        )
        .await;
    assert_eq!(r.status(), 202);
    assert_eq!(data(r).await["snapshot"]["agy"]["status"], "busy");
    f.state.stop();
}

#[tokio::test]
async fn oversized_interrupted_and_abandoned_uploads_are_released() {
    let f = Fixture::new();
    let _rx = f.state.hub.mock_connected();
    let r = f.call(f.upload(), vec![0; 10 * 1024 * 1024 + 1]).await;
    assert_eq!(r.status(), 413);
    assert_eq!(r.headers()[CONNECTION], "close");
    assert_eq!(f.count(), 0);
    let stream = stream::iter([
        Ok(Bytes::from_static(b"part")),
        Err(io::Error::other("disconnect")),
    ]);
    let r = f.call(f.upload(), Body::from_stream(stream)).await;
    assert_eq!(r.status(), 400);
    let r = f.call(f.upload(), "test").await;
    assert_eq!(r.status(), 201);
    drop(r);
    f.state.attachments.lock().sweep();
    assert_eq!(f.count(), 0);
}

#[tokio::test]
async fn ws_real_upgrade_rotation_closes_with_4001() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let f = Fixture::new();
    let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let addr = listener.local_addr().unwrap();
    listener.set_nonblocking(true).unwrap();
    let events = tokio::spawn(f.state.clone().events(|desktop| {
        assert!(desktop["tunnel"]["pairingUrl"].is_string());
    }));
    let task = tokio::spawn(serve(listener, f.state.clone()));
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    stream.write_all(format!("GET /ws HTTP/1.1\r\nHost: localhost:3188\r\nAuthorization: {}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",f.bearer()).as_bytes()).await.unwrap();
    timeout(Duration::from_secs(5), async {
        let mut bytes = vec![];
        while !bytes.ends_with(b"\r\n\r\n") {
            bytes.push(stream.read_u8().await.unwrap());
        }
        assert!(bytes.starts_with(b"HTTP/1.1 101"));
        assert_eq!(stream.read_u8().await.unwrap(), 0x81);
        let len = match stream.read_u8().await.unwrap() {
            126 => stream.read_u16().await.unwrap() as usize,
            127 => stream.read_u64().await.unwrap() as usize,
            n => n as usize,
        };
        let mut data = vec![0; len];
        stream.read_exact(&mut data).await.unwrap();
        let frame: Value = serde_json::from_slice(&data).unwrap();
        assert_eq!(frame["snapshot"]["clients"]["remote"], 1);
        assert!(frame["snapshot"].get("tunnelTools").is_none());
        assert!(!frame.to_string().contains(&f.token));
        f.state.rotate().unwrap();
        assert_eq!(stream.read_u8().await.unwrap(), 0x88);
        assert!(stream.read_u8().await.unwrap() >= 2);
        assert_eq!(stream.read_u16().await.unwrap(), 4001);
    })
    .await
    .unwrap();
    drop(stream);
    f.state.stop();
    task.await.unwrap().unwrap();
    events.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn idle_upload_times_out_and_releases_all_slots() {
    let f = Fixture::new();
    let _rx = f.state.hub.mock_connected();
    for _ in 0..5 {
        let body = Body::from_stream(stream::pending::<std::io::Result<Bytes>>());
        assert_eq!(f.call(f.upload(), body).await.status(), 408);
        assert_eq!(f.count(), 0);
    }
}

#[test]
fn concurrent_desktop_and_web_snapshots_follow_sample_order() {
    let f = Fixture::new();
    let mut samples = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..4)
            .map(|i| {
                let state = f.state.clone();
                scope.spawn(move || {
                    (0..32)
                        .map(|_| {
                            state.clients.fetch_add(1, Ordering::SeqCst);
                            let snap = state.snapshot(i % 2 == 0);
                            (
                                snap["revision"].as_u64().unwrap(),
                                snap["clients"]["remote"].as_u64().unwrap(),
                            )
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        workers
            .into_iter()
            .flat_map(|worker| worker.join().unwrap())
            .collect::<Vec<_>>()
    });
    samples.sort_unstable();
    assert!(samples
        .windows(2)
        .all(|pair| pair[0].0 < pair[1].0 && pair[0].1 <= pair[1].1));
}

#[tokio::test]
async fn media_requires_current_pairing_and_registered_id() {
    let f = Fixture::new();
    let image = f
        .state
        .attachments
        .scope(std::path::Path::new(""), std::path::Path::new(""), "s")
        .register_image(&json!({"data":"R0lGODlh","name":"测试.gif"}))
        .unwrap();
    let path = image["url"].as_str().unwrap();
    let get = |p| {
        f.get(p)
            .header(COOKIE, format!("agy_desk_token={}", f.token))
    };
    assert_eq!(f.call(f.get(path), "").await.status(), 401);
    for unknown in ["/api/media/unknown", "/api/media/..%2Fsecret.png"] {
        assert_eq!(f.call(get(unknown), "").await.status(), 404);
    }
    let response = f.call(get(path), "").await;
    assert_eq!(response.status(), 200);
    assert!(!response.headers().contains_key(CONTENT_DISPOSITION));
    assert_eq!(response.headers()[CONTENT_TYPE], "image/gif");
    assert_eq!(response.headers()[CACHE_CONTROL], "private, no-store");
    assert_eq!(response.headers()[X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(
        response.into_body().collect().await.unwrap().to_bytes(),
        &b"GIF89a"[..]
    );
    let download = format!("{path}?other=2&download=1");
    let r = f.call(get(&download), "").await;
    assert!(r.headers()[CONTENT_DISPOSITION]
        .to_str()
        .unwrap()
        .starts_with("attachment; filename=\"image.gif\"; filename*=UTF-8''%E6%B5%8B"));
    f.state.rotate().unwrap();
    assert_eq!(f.call(get(path), "").await.status(), 401);
}
