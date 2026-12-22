use super::*;
use crate::{fixture, AppState};
use axum::{
    extract::{
        ws::{Message as AxumWsMsg, WebSocketUpgrade},
        Request as AxumRequest,
    },
    http::{header, HeaderMap, StatusCode},
    routing::{any, get},
    Router,
};
use futures_util::{SinkExt, StreamExt};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use tokio::net::TcpListener;
use tokio_tungstenite::{connect_async, tungstenite};

async fn spawn_mock_hub() -> u16 {
    let app = Router::new()
        .route(
            "/echo",
            any(|req: AxumRequest| async move {
                let host = req
                    .headers()
                    .get(header::HOST)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                let origin = req
                    .headers()
                    .get(header::ORIGIN)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                let referer = req
                    .headers()
                    .get(header::REFERER)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                let cookie = req
                    .headers()
                    .get(header::COOKIE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                let body = axum::body::to_bytes(req.into_body(), 64 * 1024)
                    .await
                    .unwrap();
                let payload = json!({
                    "host": host,
                    "origin": origin,
                    "referer": referer,
                    "cookie": cookie,
                    "body": String::from_utf8_lossy(&body),
                });
                (
                    StatusCode::OK,
                    [
                        (header::CONTENT_TYPE, "application/json"),
                        (
                            header::SET_COOKIE,
                            "hub_sid=abc; Path=/; Domain=127.0.0.1; HttpOnly",
                        ),
                    ],
                    payload.to_string(),
                )
            }),
        )
        .route(
            "/redirect",
            get(|headers: HeaderMap| async move {
                let host = headers
                    .get(header::HOST)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("127.0.0.1");
                (
                    StatusCode::FOUND,
                    [(header::LOCATION, format!("http://{host}/next?a=1"))],
                )
            }),
        )
        .route(
            "/stream",
            get(|| async move {
                let stream = futures_util::stream::iter(vec![
                    Ok::<_, io::Error>(axum::body::Bytes::from_static(b"chunk-1\n")),
                    Ok::<_, io::Error>(axum::body::Bytes::from_static(b"chunk-2\n")),
                ]);
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "text/event-stream")],
                    Body::from_stream(stream),
                )
            }),
        )
        .route(
            "/ws",
            get(|ws: WebSocketUpgrade, headers: HeaderMap| async move {
                let cookie = headers
                    .get(header::COOKIE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                ws.on_upgrade(move |mut socket| async move {
                    let _ = socket
                        .send(AxumWsMsg::Text(format!("cookie:{cookie}").into()))
                        .await;
                    while let Some(Ok(msg)) = socket.next().await {
                        match msg {
                            AxumWsMsg::Text(t) => {
                                let _ = socket
                                    .send(AxumWsMsg::Text(format!("echo:{t}").into()))
                                    .await;
                            }
                            AxumWsMsg::Binary(b) => {
                                let _ = socket.send(AxumWsMsg::Binary(b)).await;
                            }
                            AxumWsMsg::Close(_) => break,
                            _ => {}
                        }
                    }
                })
            }),
        )
        .fallback(|| async {
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                    (
                        header::CONTENT_SECURITY_POLICY,
                        "frame-ancestors 'self' http://localhost:*",
                    ),
                ],
                "<html><script>window.__APP_CONFIG__={\"csrfToken\":\"\"};</script>hub-ok</html>",
            )
        });

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    port
}

async fn spawn_proxy(
    hub_port: Option<u16>,
) -> (tempfile::TempDir, Arc<AppState>, u16, u16, String) {
    let dir = fixture();
    let std_listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = std_listener.local_addr().unwrap().port();
    std_listener.set_nonblocking(true).unwrap();
    let desktop_listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let desktop_port = desktop_listener.local_addr().unwrap().port();
    desktop_listener.set_nonblocking(true).unwrap();
    let state = AppState::new(
        port,
        desktop_port,
        dir.path().to_path_buf(),
        dir.path().to_path_buf(),
    )
    .unwrap();
    state.hub.set_mock_port(hub_port);
    let token = state
        .tunnel
        .pairing_url()
        .split("?token=")
        .nth(1)
        .unwrap()
        .to_owned();
    let serve_state = state.clone();
    tokio::spawn(async move {
        let _ = serve(std_listener, serve_state).await;
    });
    let desk_state = state.clone();
    tokio::spawn(async move {
        let _ = serve_desktop(desktop_listener, desk_state).await;
    });
    (dir, state, port, desktop_port, token)
}

async fn send_raw(
    port: u16,
    req: axum::http::Request<Body>,
) -> axum::http::Response<hyper::body::Incoming> {
    let _ = port;
    client().request(req).await.unwrap()
}

#[tokio::test]
async fn pairing_gate_and_host_origin_checks() {
    let hub_port = spawn_mock_hub().await;
    let (_dir, state, port, _desktop_port, token) = spawn_proxy(Some(hub_port)).await;
    let base = format!("http://127.0.0.1:{port}");

    // 1. Rejects untrusted Host
    let bad_host = axum::http::Request::builder()
        .method(Method::GET)
        .uri(format!("{base}/"))
        .header(HOST, "evil.example.com")
        .body(Body::empty())
        .unwrap();
    let resp = send_raw(port, bad_host).await;
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 2. Unauthenticated browser navigation gets pairing page with strict CSP
    let unauth_nav = axum::http::Request::builder()
        .method(Method::GET)
        .uri(format!("{base}/"))
        .header(HOST, format!("127.0.0.1:{port}"))
        .header(ACCEPT, "text/html")
        .body(Body::empty())
        .unwrap();
    let resp = send_raw(port, unauth_nav).await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get(CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok()),
        Some(CSP)
    );
    let html = String::from_utf8(
        axum::body::to_bytes(Body::new(resp.into_body()), 64 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(html.contains("/__agy_up/assets/"));

    // 3. Unauthenticated API call returns 401
    let unauth_api = axum::http::Request::builder()
        .method(Method::GET)
        .uri(format!("{base}/echo"))
        .header(HOST, format!("127.0.0.1:{port}"))
        .header(ACCEPT, "application/json")
        .body(Body::empty())
        .unwrap();
    let resp = send_raw(port, unauth_api).await;
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

    // 4. QR landing GET /?token=<valid> sets HttpOnly cookie + csrfToken and redirects to /
    let qr_req = axum::http::Request::builder()
        .method(Method::GET)
        .uri(format!("{base}/?token={token}"))
        .header(HOST, format!("127.0.0.1:{port}"))
        .body(Body::empty())
        .unwrap();
    let resp = send_raw(port, qr_req).await;
    assert_eq!(resp.status(), StatusCode::FOUND);
    assert_eq!(
        resp.headers().get(LOCATION).and_then(|v| v.to_str().ok()),
        Some("/")
    );
    let cookies: Vec<_> = resp
        .headers()
        .get_all(SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();
    assert!(cookies
        .iter()
        .any(|c| c.starts_with(&format!("agy_up_token={token};")) && c.contains("HttpOnly")));
    assert!(cookies
        .iter()
        .any(|c| c.starts_with("csrfToken=mock-csrf-token;")));

    // 5. POST /__agy_up/pair rejects missing Origin, accepts valid Origin + token
    let post_no_origin = axum::http::Request::builder()
        .method(Method::POST)
        .uri(format!("{base}/__agy_up/pair"))
        .header(HOST, format!("127.0.0.1:{port}"))
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(json!({"token": token}).to_string()))
        .unwrap();
    let resp = send_raw(port, post_no_origin).await;
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    let post_ok = axum::http::Request::builder()
        .method(Method::POST)
        .uri(format!("{base}/__agy_up/pair"))
        .header(HOST, format!("127.0.0.1:{port}"))
        .header(ORIGIN, format!("http://127.0.0.1:{port}"))
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(json!({"token": token}).to_string()))
        .unwrap();
    let resp = send_raw(port, post_ok).await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(resp.headers().contains_key(SET_COOKIE));

    state.stop();
}

#[tokio::test]
async fn proxies_http_headers_streaming_redirects_and_injects_csrf() {
    let hub_port = spawn_mock_hub().await;
    let (_dir, state, port, _desktop_port, token) = spawn_proxy(Some(hub_port)).await;
    let lan_ip = Ipv4Addr::new(192, 168, 50, 10);
    state.ips.lock().unwrap().push(lan_ip);
    let base = format!("http://127.0.0.1:{port}");
    let lan_host = format!("{lan_ip}:{port}");

    // Authenticated POST with LAN Host/Origin/Referer and mixed cookies
    let req = axum::http::Request::builder()
        .method(Method::POST)
        .uri(format!("{base}/echo"))
        .header(HOST, &lan_host)
        .header(ORIGIN, format!("http://{lan_host}"))
        .header(REFERER, format!("http://{lan_host}/chat/123?x=1"))
        .header(COOKIE, format!("agy_up_token={token}; hub_pref=dark"))
        .body(Body::from("hello-hub"))
        .unwrap();
    let resp = send_raw(port, req).await;
    assert_eq!(resp.status(), StatusCode::OK);
    let sc = resp
        .headers()
        .get(SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap()
        .to_owned();
    assert!(!sc.to_ascii_lowercase().contains("domain="));
    assert!(sc.contains("hub_sid=abc"));

    let bytes = axum::body::to_bytes(Body::new(resp.into_body()), 64 * 1024)
        .await
        .unwrap();
    let echoed: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(echoed["host"], format!("127.0.0.1:{hub_port}"));
    assert_eq!(echoed["origin"], format!("http://127.0.0.1:{hub_port}"));
    assert_eq!(
        echoed["referer"],
        format!("http://127.0.0.1:{hub_port}/chat/123?x=1")
    );
    assert_eq!(echoed["cookie"], "hub_pref=dark");
    assert_eq!(echoed["body"], "hello-hub");

    // Loopback Location rewrite
    let redir_req = axum::http::Request::builder()
        .method(Method::GET)
        .uri(format!("{base}/redirect"))
        .header(HOST, format!("127.0.0.1:{port}"))
        .header(COOKIE, format!("agy_up_token={token}"))
        .body(Body::empty())
        .unwrap();
    let resp = send_raw(port, redir_req).await;
    assert_eq!(resp.status(), StatusCode::FOUND);
    assert_eq!(
        resp.headers().get(LOCATION).and_then(|v| v.to_str().ok()),
        Some("/next?a=1")
    );

    // Streaming response passthrough
    let stream_req = axum::http::Request::builder()
        .method(Method::GET)
        .uri(format!("{base}/stream"))
        .header(HOST, format!("127.0.0.1:{port}"))
        .header(COOKIE, format!("agy_up_token={token}"))
        .body(Body::empty())
        .unwrap();
    let resp = send_raw(port, stream_req).await;
    assert_eq!(resp.status(), StatusCode::OK);
    let body = axum::body::to_bytes(Body::new(resp.into_body()), 64 * 1024)
        .await
        .unwrap();
    assert_eq!(&body[..], b"chunk-1\nchunk-2\n");

    // HTML proxy injects hub csrfToken into __APP_CONFIG__ and Set-Cookie
    let html_req = axum::http::Request::builder()
        .method(Method::GET)
        .uri(format!("{base}/"))
        .header(HOST, &lan_host)
        .header(COOKIE, format!("agy_up_token={token}"))
        .body(Body::empty())
        .unwrap();
    let resp = send_raw(port, html_req).await;
    assert_eq!(resp.status(), StatusCode::OK);
    let cookies: Vec<_> = resp
        .headers()
        .get_all(SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();
    assert!(cookies
        .iter()
        .any(|c| c.starts_with("csrfToken=mock-csrf-token;")));
    let html = String::from_utf8(
        axum::body::to_bytes(Body::new(resp.into_body()), 64 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(html.contains("\"csrfToken\":\"mock-csrf-token\""));

    // Desktop loopback bridge requires no gateway cookie, injects csrfToken, rewrites frame-ancestors, and survives pairing rotation
    state.rotate().unwrap();
    let desk_req = axum::http::Request::builder()
        .method(Method::GET)
        .uri(format!("http://127.0.0.1:{_desktop_port}/?hostTheme=light"))
        .header(HOST, format!("127.0.0.1:{_desktop_port}"))
        .body(Body::empty())
        .unwrap();
    let resp = send_raw(_desktop_port, desk_req).await;
    assert_eq!(resp.status(), StatusCode::OK);
    let csp = resp
        .headers()
        .get(CONTENT_SECURITY_POLICY)
        .and_then(|v| v.to_str().ok())
        .unwrap();
    assert!(csp.contains("http://tauri.localhost"));
    let desk_html = String::from_utf8(
        axum::body::to_bytes(Body::new(resp.into_body()), 64 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(desk_html.contains("\"csrfToken\":\"mock-csrf-token\""));

    // Desktop bridge rejects untrusted Origin on POST
    let bad_desk_post = axum::http::Request::builder()
        .method(Method::POST)
        .uri(format!("http://127.0.0.1:{_desktop_port}/echo"))
        .header(HOST, format!("127.0.0.1:{_desktop_port}"))
        .header(ORIGIN, "https://evil.example.com")
        .body(Body::from("x"))
        .unwrap();
    let resp = send_raw(_desktop_port, bad_desk_post).await;
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    state.stop();
}

#[tokio::test]
async fn proxies_websocket_and_kicks_on_pairing_rotation() {
    let hub_port = spawn_mock_hub().await;
    let (_dir, state, port, _desktop_port, token) = spawn_proxy(Some(hub_port)).await;

    let mut req = format!("ws://127.0.0.1:{port}/ws")
        .into_client_request()
        .unwrap();
    req.headers_mut().insert(
        ORIGIN,
        HeaderValue::from_str(&format!("http://127.0.0.1:{port}")).unwrap(),
    );
    req.headers_mut().insert(
        COOKIE,
        HeaderValue::from_str(&format!("agy_up_token={token}; keep=1")).unwrap(),
    );

    let (mut ws, _) = connect_async(req).await.unwrap();
    let first = ws.next().await.unwrap().unwrap();
    assert_eq!(first, tungstenite::Message::Text("cookie:keep=1".into()));

    ws.send(tungstenite::Message::Text("ping-hub".into()))
        .await
        .unwrap();
    let reply = ws.next().await.unwrap().unwrap();
    assert_eq!(reply, tungstenite::Message::Text("echo:ping-hub".into()));

    state.rotate().unwrap();
    let kicked = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    match kicked {
        tungstenite::Message::Close(Some(frame)) => {
            assert_eq!(u16::from(frame.code), 4001);
        }
        other => panic!("expected Close 4001, got {other:?}"),
    }

    state.stop();
}

#[test]
fn tracks_and_resets_remote_clients() {
    let dir = fixture();
    let state = AppState::new(
        3188,
        3189,
        dir.path().to_path_buf(),
        dir.path().to_path_buf(),
    )
    .unwrap();
    assert_eq!(state.remote_count(), 0);
    state.record_client(IpAddr::V4(Ipv4Addr::LOCALHOST));
    assert_eq!(state.remote_count(), 0);
    let phone = SocketAddr::from(([192, 168, 1, 88], 55555)).ip();
    state.record_client(phone);
    assert_eq!(state.remote_count(), 1);
    state.rotate().unwrap();
    assert_eq!(state.remote_count(), 0);
}
