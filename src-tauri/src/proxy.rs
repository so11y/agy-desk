use crate::{assets::CSP, AppState, Error, RemoteClient, Result};
use axum::{
    body::Body,
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        ConnectInfo, FromRequestParts, Request, State,
    },
    http::{header::*, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyStream, StreamBody};
use hyper_util::{
    client::legacy::{connect::HttpConnector, Client},
    rt::TokioExecutor,
};
use percent_encoding::percent_decode_str;
use regex::Regex;
use serde_json::{json, Value};
use std::{
    future::Future,
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::time::timeout;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{self, client::IntoClientRequest, protocol::frame::coding::CloseCode},
};

pub type HttpClient = Client<HttpConnector, Body>;

pub fn client() -> HttpClient {
    let mut connector = HttpConnector::new();
    connector.set_nodelay(true);
    Client::builder(TokioExecutor::new()).build(connector)
}

pub fn router(state: Arc<AppState>) -> Router {
    Router::new().fallback(handle).with_state(state)
}

pub fn desktop_router(state: Arc<AppState>) -> Router {
    Router::new().fallback(handle_desktop).with_state(state)
}

pub async fn serve(listener: std::net::TcpListener, state: Arc<AppState>) -> io::Result<()> {
    let listener = tokio::net::TcpListener::from_std(listener)?;
    let mut shutdown = state.shutdown.subscribe();
    axum::serve(
        listener,
        router(state).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let _ = shutdown.wait_for(|v| *v).await;
    })
    .await
}

pub async fn serve_desktop(
    listener: std::net::TcpListener,
    state: Arc<AppState>,
) -> io::Result<()> {
    let listener = tokio::net::TcpListener::from_std(listener)?;
    let mut shutdown = state.shutdown.subscribe();
    axum::serve(
        listener,
        desktop_router(state).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let _ = shutdown.wait_for(|v| *v).await;
    })
    .await
}

fn json_response(status: StatusCode, data: Value) -> Response {
    (
        status,
        [
            (CACHE_CONTROL, "no-store"),
            (CONTENT_TYPE, "application/json; charset=utf-8"),
        ],
        Json(data),
    )
        .into_response()
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        json_response(
            StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            json!({"ok": false, "error": self.message}),
        )
    }
}

fn header<'a>(headers: &'a HeaderMap, k: &str) -> &'a str {
    headers.get(k).and_then(|v| v.to_str().ok()).unwrap_or("")
}

fn decode(s: &str) -> Option<String> {
    if s.as_bytes().iter().enumerate().any(|(i, c)| {
        *c == b'%'
            && !s
                .as_bytes()
                .get(i + 1..i + 3)
                .is_some_and(|b| b.iter().all(u8::is_ascii_hexdigit))
    }) {
        return None;
    }
    percent_decode_str(s)
        .decode_utf8()
        .ok()
        .map(|s| s.into_owned())
}

fn cookie_token(headers: &HeaderMap) -> Option<String> {
    header(headers, "cookie")
        .split(';')
        .find_map(|part| part.trim().strip_prefix("agy_up_token="))
        .and_then(decode)
}

fn strip_gateway_cookie(headers: &HeaderMap) -> Option<String> {
    let raw = header(headers, "cookie");
    if raw.is_empty() {
        return None;
    }
    let kept: Vec<_> = raw
        .split(';')
        .map(str::trim)
        .filter(|part| !part.is_empty() && !part.starts_with("agy_up_token="))
        .collect();
    (!kept.is_empty()).then(|| kept.join("; "))
}

fn is_hop_by_hop(name: &HeaderName, connection_tokens: &[String]) -> bool {
    let lower = name.as_str();
    matches!(
        lower,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailers"
            | "transfer-encoding"
            | "upgrade"
    ) || connection_tokens.iter().any(|t| t == lower)
}

fn connection_header_tokens(headers: &HeaderMap) -> Vec<String> {
    headers
        .get_all(CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

fn is_websocket_upgrade(headers: &HeaderMap) -> bool {
    header(headers, "upgrade").eq_ignore_ascii_case("websocket")
        && connection_header_tokens(headers)
            .iter()
            .any(|t| t == "upgrade")
}

fn remote_client(peer: IpAddr, headers: &HeaderMap, public: bool) -> Option<RemoteClient> {
    if !peer.is_loopback() {
        return (!peer.is_unspecified()).then_some(RemoteClient::Ip(peer));
    }
    // Forwarding headers are hints for the device count only.
    let forwarded = header(headers, "x-forwarded-for");
    if let Some(ip) = forwarded
        .split(',')
        .next()
        .and_then(|s| s.trim().parse::<IpAddr>().ok())
        .map(|ip| ip.to_canonical())
        .filter(|ip| !ip.is_loopback() && !ip.is_unspecified())
    {
        return Some(RemoteClient::Ip(ip));
    }
    public.then_some(RemoteClient::PublicTunnel)
}

struct Context {
    client: Option<RemoteClient>,
    version: u64,
    authenticated: bool,
    is_desktop: bool,
    secure: bool,
}

impl Context {
    fn wait_for_close(
        &self,
        state: &AppState,
    ) -> impl Future<Output = Option<CloseFrame>> + Send + 'static {
        let mut rotation = state.tunnel.rotation.subscribe();
        let mut shutdown = state.shutdown.subscribe();
        let (version, is_desktop) = (self.version, self.is_desktop);
        async move {
            tokio::select! {
                _ = shutdown.wait_for(|v| *v) => None,
                _ = rotation.wait_for(|v| *v != version), if !is_desktop => Some(CloseFrame {
                    code: 4001,
                    reason: "pairing rotated".into(),
                }),
            }
        }
    }

    fn check(&self, state: &AppState) -> Result<()> {
        if !self.is_desktop && self.version != state.tunnel.version() {
            return Err(Error::new(401, "配对码已刷新"));
        }
        if *state.shutdown.borrow() {
            return Err(Error::new(503, "正在关闭"));
        }
        Ok(())
    }

    fn cookie(&self, token: &str) -> String {
        format!(
            "agy_up_token={token}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax{}",
            if self.secure { "; Secure" } else { "" }
        )
    }

    fn hub_csrf_cookie(&self, csrf: &str) -> String {
        format!(
            "csrfToken={csrf}; Path=/; SameSite=Lax{}",
            if self.secure { "; Secure" } else { "" }
        )
    }

    fn desktop(state: &AppState, req: &Request) -> Result<Self> {
        let uri = req.uri();
        if uri.scheme().is_some()
            || uri.authority().is_some()
            || !uri.path().starts_with('/')
            || uri.path().starts_with("//")
            || uri
                .path_and_query()
                .is_some_and(|p| p.as_str().contains('\\'))
        {
            return Err(Error::bad("无效请求路径"));
        }
        let headers = req.headers();
        let peer = req
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|a| a.0.ip().to_canonical())
            .unwrap_or(Ipv4Addr::UNSPECIFIED.into());
        if !peer.is_loopback() {
            return Err(Error::new(403, "仅允许本机访问"));
        }
        let expected_host = format!("127.0.0.1:{}", state.desktop_port);
        let host = header(headers, "host").to_ascii_lowercase();
        if headers.get_all(HOST).iter().count() != 1 || host != expected_host {
            return Err(Error::new(403, "无效主机"));
        }
        let has_origin = headers.contains_key(ORIGIN);
        if has_origin {
            let origin = header(headers, "origin");
            if headers.get_all(ORIGIN).iter().count() != 1
                || origin != format!("http://{expected_host}")
            {
                return Err(Error::new(403, "来源不受信任"));
            }
        }
        let unsafe_method = !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS);
        if (unsafe_method || headers.contains_key(UPGRADE)) && !has_origin {
            return Err(Error::new(403, "缺少可信来源"));
        }
        let ctx = Self {
            client: None,
            version: state.tunnel.version(),
            authenticated: true,
            is_desktop: true,
            secure: false,
        };
        ctx.check(state)?;
        Ok(ctx)
    }

    fn new(state: &AppState, req: &Request) -> Result<Self> {
        let uri = req.uri();
        if uri.scheme().is_some()
            || uri.authority().is_some()
            || !uri.path().starts_with('/')
            || uri.path().starts_with("//")
            || uri
                .path_and_query()
                .is_some_and(|p| p.as_str().contains('\\'))
        {
            return Err(Error::bad("无效请求路径"));
        }
        let headers = req.headers();
        let peer = req
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|a| a.0.ip().to_canonical())
            .unwrap_or(Ipv4Addr::UNSPECIFIED.into());
        let host = header(headers, "host").to_ascii_lowercase();
        let suffix = if state.port == 80 {
            String::new()
        } else {
            format!(":{}", state.port)
        };
        let local = ["localhost", "127.0.0.1", "[::1]"]
            .iter()
            .any(|h| host == format!("{h}{suffix}"));
        let lan = state
            .ips
            .lock()
            .unwrap()
            .iter()
            .any(|ip| host == format!("{ip}{suffix}"));
        let public = state.tunnel.public_url();
        let public_host = public
            .as_ref()
            .is_some_and(|url| url == &format!("https://{host}"));
        if headers.get_all(HOST).iter().count() != 1 || !(local || lan || public_host) {
            return Err(Error::new(403, "无效主机"));
        }
        let has_origin = headers.contains_key(ORIGIN);
        if has_origin {
            let origin = header(headers, "origin");
            let local_ok = (local || lan) && origin == format!("http://{host}");
            let proxy_ok = public.as_deref() == Some(origin)
                && (public_host
                    || peer == Ipv4Addr::LOCALHOST && local
                    || peer == std::net::Ipv6Addr::LOCALHOST && local);
            if headers.get_all(ORIGIN).iter().count() != 1 || !(local_ok || proxy_ok) {
                return Err(Error::new(403, "来源不受信任"));
            }
        }
        let bearer = header(headers, "authorization")
            .strip_prefix("Bearer ")
            .map(str::trim)
            .filter(|t| !t.is_empty());
        let candidate = bearer.map(str::to_owned).or_else(|| cookie_token(headers));
        let version = candidate
            .as_deref()
            .and_then(|token| state.tunnel.verify_token(token));
        let unsafe_method = !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS);
        if (unsafe_method || headers.contains_key(UPGRADE))
            && !has_origin
            && !(bearer.is_some() && version.is_some())
        {
            return Err(Error::new(403, "缺少可信来源"));
        }
        let secure = header(headers, "x-forwarded-proto") == "https" || public_host;
        let public_origin = public.as_deref() == Some(header(headers, "origin"));
        let ctx = Self {
            client: remote_client(peer, headers, secure || public_origin),
            version: version.unwrap_or_else(|| state.tunnel.version()),
            authenticated: version.is_some(),
            is_desktop: false,
            secure,
        };
        ctx.check(state)?;
        Ok(ctx)
    }
}

fn pair_asset_response(state: &AppState, path: &str) -> Option<Response> {
    let asset = state.assets.get(path)?;
    let mut response = (
        [
            (CONTENT_TYPE, asset.content_type),
            (X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (CACHE_CONTROL, asset.cache),
            (REFERRER_POLICY, "no-referrer"),
        ],
        asset.bytes.clone(),
    )
        .into_response();
    if path == "/__agy_up/pair" {
        response
            .headers_mut()
            .insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP));
    }
    Some(response)
}

fn wants_html(method: &Method, path: &str, headers: &HeaderMap) -> bool {
    *method == Method::GET
        && (path == "/"
            || header(headers, "accept").contains("text/html")
            || header(headers, "sec-fetch-mode") == "navigate")
}

fn query_param(uri: &Uri, key: &str) -> Option<String> {
    url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

fn rewrite_referer(raw: &str, hub_origin: &str) -> Option<HeaderValue> {
    let parsed = url::Url::parse(raw).ok()?;
    let mut rewritten = format!("{hub_origin}{}", parsed.path());
    if let Some(q) = parsed.query() {
        rewritten.push('?');
        rewritten.push_str(q);
    }
    HeaderValue::from_str(&rewritten).ok()
}

fn rewrite_location(raw: &str, hub_origin: &str) -> String {
    if let Some(rest) = raw.strip_prefix(hub_origin) {
        if rest.is_empty() {
            "/".into()
        } else {
            rest.into()
        }
    } else {
        raw.into()
    }
}

fn strip_cookie_domain(raw: &str) -> String {
    raw.split(';')
        .filter(|part| {
            let trimmed = part.trim();
            !trimmed
                .get(..7)
                .is_some_and(|p| p.eq_ignore_ascii_case("domain="))
        })
        .collect::<Vec<_>>()
        .join(";")
}

async fn handle_desktop(State(state): State<Arc<AppState>>, req: Request) -> Result<Response> {
    let ctx = Context::desktop(&state, &req)?;
    let Some((hub_port, hub_csrf)) = state.hub.target() else {
        return Err(Error::new(
            503,
            "Antigravity Hub 正在启动或未运行，请稍候重试",
        ));
    };
    if *req.method() == Method::GET && is_websocket_upgrade(req.headers()) {
        return proxy_websocket(state, req, ctx, hub_port).await;
    }
    proxy_http(&state, &ctx, req, hub_port, hub_csrf.as_deref()).await
}

async fn handle(State(state): State<Arc<AppState>>, req: Request) -> Result<Response> {
    let ctx = Context::new(&state, &req)?;
    let path = req.uri().path().to_owned();
    let method = req.method().clone();

    // 1. Pairing static assets under dedicated /__agy_up/ prefix (never collides with agy --hub)
    if method == Method::GET && path.starts_with("/__agy_up/assets/") {
        if let Some(resp) = pair_asset_response(&state, &path) {
            return Ok(resp);
        }
        return Err(Error::new(404, "Not Found"));
    }

    // 2. Pairing POST endpoint
    if method == Method::POST && path == "/__agy_up/pair" {
        let content = header(req.headers(), "content-type")
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        if !content.eq_ignore_ascii_case("application/json") {
            return Err(Error::new(415, "需要 application/json"));
        }
        let bytes = axum::body::to_bytes(req.into_body(), 16 * 1024)
            .await
            .map_err(|_| Error::new(413, "请求体过大"))?;
        let data: Value =
            serde_json::from_slice(&bytes).map_err(|_| Error::bad("无效的 JSON 请求体"))?;
        let token = data["token"].as_str().unwrap_or("").trim();
        if state.tunnel.verify_token(token).is_none() {
            return Err(Error::new(401, "配对码无效或已刷新"));
        }
        let mut response = json_response(StatusCode::OK, json!({"ok": true}));
        response
            .headers_mut()
            .insert(SET_COOKIE, ctx.cookie(token).parse().unwrap());
        return Ok(response);
    }

    // 3. QR link landing: GET /?token=<valid> -> set HttpOnly cookie and redirect to /
    if method == Method::GET && path == "/" {
        if let Some(token) = query_param(req.uri(), "token") {
            if state.tunnel.verify_token(&token).is_some() {
                let mut resp = (
                    StatusCode::FOUND,
                    [
                        (LOCATION, "/".to_owned()),
                        (CACHE_CONTROL, "no-store".into()),
                        (REFERRER_POLICY, "no-referrer".into()),
                        (SET_COOKIE, ctx.cookie(&token)),
                    ],
                )
                    .into_response();
                if let Some((_, Some(csrf))) = state.hub.target() {
                    if let Ok(val) = HeaderValue::from_str(&ctx.hub_csrf_cookie(&csrf)) {
                        resp.headers_mut().append(SET_COOKIE, val);
                    }
                }
                return Ok(resp);
            }
        }
    }

    // 4. Require authentication for everything forwarded to agy --hub
    if !ctx.authenticated {
        if wants_html(&method, &path, req.headers()) {
            if let Some(resp) = pair_asset_response(&state, "/__agy_up/pair") {
                return Ok(resp);
            }
        }
        return Err(Error::new(401, "未配对或配对已失效，请重新扫码连接"));
    }

    // Record authenticated remote client activity
    if let Some(client) = ctx.client {
        state.record_client(client);
    }

    let Some((hub_port, hub_csrf)) = state.hub.target() else {
        return Err(Error::new(
            503,
            "Antigravity Hub 正在启动或未运行，请稍候重试",
        ));
    };

    // 5. WebSocket upgrade proxy
    if method == Method::GET && is_websocket_upgrade(req.headers()) {
        return proxy_websocket(state, req, ctx, hub_port).await;
    }

    // 6. Standard + streaming HTTP proxy to 127.0.0.1:<hub_port>
    proxy_http(&state, &ctx, req, hub_port, hub_csrf.as_deref()).await
}

async fn proxy_http(
    state: &AppState,
    ctx: &Context,
    req: Request,
    hub_port: u16,
    hub_csrf: Option<&str>,
) -> Result<Response> {
    let hub_host = format!("127.0.0.1:{hub_port}");
    let hub_origin = format!("http://{hub_host}");
    let bootstrap = req.method() == Method::GET && req.uri().path() == "/" && hub_csrf.is_some();
    let pq = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/");
    let upstream_uri: Uri = format!("{hub_origin}{pq}")
        .parse()
        .map_err(|_| Error::bad("无效的转发路径"))?;

    let (parts, body) = req.into_parts();
    let conn_tokens = connection_header_tokens(&parts.headers);
    let mut out_req = axum::http::Request::builder()
        .method(parts.method)
        .uri(upstream_uri);

    let out_headers = out_req.headers_mut().unwrap();
    for (name, value) in &parts.headers {
        if is_hop_by_hop(name, &conn_tokens)
            || *name == HOST
            || *name == ORIGIN
            || *name == REFERER
            || *name == COOKIE
            || *name == AUTHORIZATION
            || (bootstrap && *name == ACCEPT_ENCODING)
        {
            continue;
        }
        out_headers.append(name.clone(), value.clone());
    }
    out_headers.insert(HOST, HeaderValue::from_str(&hub_host).unwrap());
    if parts.headers.contains_key(ORIGIN) {
        out_headers.insert(ORIGIN, HeaderValue::from_str(&hub_origin).unwrap());
    }
    if let Some(referer) = parts
        .headers
        .get(REFERER)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| rewrite_referer(raw, &hub_origin))
    {
        out_headers.insert(REFERER, referer);
    }
    if let Some(cookie) = strip_gateway_cookie(&parts.headers) {
        if let Ok(val) = HeaderValue::from_str(&cookie) {
            out_headers.insert(COOKIE, val);
        }
    }

    let upstream_req = out_req
        .body(body)
        .map_err(|_| Error::new(500, "构造转发请求失败"))?;
    let upstream_resp = state
        .proxy_client
        .request(upstream_req)
        .await
        .map_err(|e| Error::new(502, format!("连接本地 Antigravity Hub 失败：{e}")))?;

    let (resp_parts, resp_body) = upstream_resp.into_parts();
    let is_plain_html = bootstrap
        && resp_parts.status == StatusCode::OK
        && !resp_parts.headers.contains_key(CONTENT_ENCODING)
        && header(&resp_parts.headers, "content-type")
            .split(';')
            .next()
            .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/html"));
    let inject_csrf = is_plain_html.then_some(hub_csrf).flatten();

    let resp_conn_tokens = connection_header_tokens(&resp_parts.headers);
    let mut builder = Response::builder().status(resp_parts.status);
    let headers = builder.headers_mut().unwrap();
    for (name, value) in &resp_parts.headers {
        if is_hop_by_hop(name, &resp_conn_tokens)
            || (inject_csrf.is_some() && *name == CONTENT_LENGTH)
        {
            continue;
        }
        if ctx.is_desktop && *name == CONTENT_SECURITY_POLICY {
            if let Ok(raw) = value.to_str() {
                let rewritten = raw.replacen(
                    "frame-ancestors ",
                    "frame-ancestors http://tauri.localhost https://tauri.localhost tauri://localhost ",
                    1,
                );
                if let Ok(v) = HeaderValue::from_str(&rewritten) {
                    headers.append(CONTENT_SECURITY_POLICY, v);
                    continue;
                }
            }
        }
        if *name == LOCATION {
            if let Ok(raw) = value.to_str() {
                let rewritten = rewrite_location(raw, &hub_origin);
                if let Ok(v) = HeaderValue::from_str(&rewritten) {
                    headers.append(LOCATION, v);
                    continue;
                }
            }
        }
        if *name == SET_COOKIE {
            if let Ok(raw) = value.to_str() {
                let cleaned = strip_cookie_domain(raw);
                if let Ok(v) = HeaderValue::from_str(&cleaned) {
                    headers.append(SET_COOKIE, v);
                    continue;
                }
            }
        }
        headers.append(name.clone(), value.clone());
    }

    if let Some(csrf) = inject_csrf {
        if let Ok(v) = HeaderValue::from_str(&ctx.hub_csrf_cookie(csrf)) {
            headers.append(SET_COOKIE, v);
        }
        let raw_bytes = axum::body::to_bytes(Body::new(resp_body), 2 * 1024 * 1024)
            .await
            .map_err(|e| Error::new(502, format!("读取 Hub 页面失败：{e}")))?;
        ctx.check(state)?;
        let body = if let Ok(mut html) = String::from_utf8(raw_bytes.to_vec()) {
            static CONFIG_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
                Regex::new(r#"\bwindow\.__APP_CONFIG__[ \t]*=[ \t]*\{[^;\r\n<]*?"csrfToken":("")"#)
                    .unwrap()
            });
            if let Some(captures) = CONFIG_TOKEN.captures(&html) {
                let range = captures.get(1).unwrap().range();
                html.replace_range(range, &serde_json::to_string(csrf).unwrap());
            }
            if ctx.is_desktop && html.contains("</head>") {
                const DESKTOP_SHELL_HEAD_INJECT: &str = concat!(
                    "<style>",
                    ".agy-inset-shell > div.absolute.right-0.z-50 { padding-right: var(--agy-up-right, 126px) !important; }",
                    "</style>",
                    "<script>(function(){",
                    "var lt=0,lx=0,ly=0,drag=null;",
                    "function clr(){drag=null;}",
                    "window.addEventListener('message',function(e){",
                    "if(e.source!==window.parent||!e.data||e.data.type!=='agy-up-inset')return;",
                    "var r=Number(e.data.right);",
                    "if(Number.isFinite(r)&&r>=80&&r<=600){",
                    "document.documentElement.style.setProperty('--agy-up-right',Math.round(r)+'px');}",
                    "});",
                    "window.addEventListener('mousedown',function(e){",
                    "if(e.button!==0||e.clientY>40)return;",
                    "var t=e.target;",
                    "if(t&&t.closest&&t.closest('button,a,input,textarea,select,label,[role=\"button\"],[role=\"menuitem\"],[contenteditable]'))return;",
                    "var now=Date.now();",
                    "if(e.detail===2||(now-lt<350&&Math.abs(e.screenX-lx)<6&&Math.abs(e.screenY-ly)<6)){",
                    "lt=0;drag=null;window.parent.postMessage({type:'agy-up-maximize'},'*');return;}",
                    "lt=now;lx=e.screenX;ly=e.screenY;drag={x:e.screenX,y:e.screenY};",
                    "});",
                    "window.addEventListener('mousemove',function(e){",
                    "if(!drag)return;",
                    "if((e.buttons&1)===0){drag=null;return;}",
                    "if(Math.abs(e.screenX-drag.x)>=4||Math.abs(e.screenY-drag.y)>=4){",
                    "drag=null;lt=0;window.parent.postMessage({type:'agy-up-drag'},'*');}",
                    "});",
                    "window.addEventListener('mouseup',clr);",
                    "window.addEventListener('blur',clr);",
                    "window.parent.postMessage({type:'agy-up-ready'},'*');",
                    "})();</script></head>"
                );
                html = html.replacen("</head>", DESKTOP_SHELL_HEAD_INJECT, 1);
            }
            Body::from(html)
        } else {
            Body::from(raw_bytes)
        };
        return builder
            .body(body)
            .map_err(|_| Error::new(500, "构造转发响应失败"));
    }

    let frames = BodyStream::new(resp_body).take_until(ctx.wait_for_close(state));
    builder
        .body(Body::new(StreamBody::new(frames)))
        .map_err(|_| Error::new(500, "构造转发响应失败"))
}

async fn proxy_websocket(
    state: Arc<AppState>,
    req: Request,
    ctx: Context,
    hub_port: u16,
) -> Result<Response> {
    let (mut parts, _) = req.into_parts();
    let pq = parts
        .uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/")
        .to_owned();
    let cookie = strip_gateway_cookie(&parts.headers);
    let protocols: Vec<String> = parts
        .headers
        .get_all(SEC_WEBSOCKET_PROTOCOL)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    let proto_header = (!protocols.is_empty()).then(|| protocols.join(", "));

    let mut ws = WebSocketUpgrade::from_request_parts(&mut parts, &())
        .await
        .map_err(|_| Error::bad("无效的 WebSocket 请求"))?;

    let hub_host = format!("127.0.0.1:{hub_port}");
    let ws_url = format!("ws://{hub_host}{pq}");
    let mut upstream_req = ws_url
        .into_client_request()
        .map_err(|_| Error::bad("无效的 WebSocket 转发地址"))?;
    upstream_req
        .headers_mut()
        .insert(HOST, HeaderValue::from_str(&hub_host).unwrap());
    upstream_req.headers_mut().insert(
        ORIGIN,
        HeaderValue::from_str(&format!("http://{hub_host}")).unwrap(),
    );
    if let Some(c) = cookie {
        if let Ok(val) = HeaderValue::from_str(&c) {
            upstream_req.headers_mut().insert(COOKIE, val);
        }
    }
    if let Some(p) = proto_header {
        if let Ok(val) = HeaderValue::from_str(&p) {
            upstream_req
                .headers_mut()
                .insert(SEC_WEBSOCKET_PROTOCOL, val);
        }
    }

    let (upstream, response) = connect_async(upstream_req)
        .await
        .map_err(|e| Error::new(502, format!("连接本地 Hub WebSocket 失败：{e}")))?;
    if let Some(protocol) = response.headers().get(SEC_WEBSOCKET_PROTOCOL) {
        let protocol = protocol
            .to_str()
            .map_err(|_| Error::new(502, "无效的 Hub WebSocket 子协议"))?;
        ws = ws.protocols([protocol.to_owned()]);
    }

    Ok(ws.on_upgrade(move |client_ws| bridge_ws(state, client_ws, upstream, ctx)))
}

fn to_tungstenite(msg: Message) -> tungstenite::Message {
    match msg {
        Message::Text(t) => tungstenite::Message::Text(t.as_str().into()),
        Message::Binary(b) => tungstenite::Message::Binary(b),
        Message::Ping(p) => tungstenite::Message::Ping(p),
        Message::Pong(p) => tungstenite::Message::Pong(p),
        Message::Close(c) => {
            tungstenite::Message::Close(c.map(|frame| tungstenite::protocol::CloseFrame {
                code: CloseCode::from(frame.code),
                reason: frame.reason.as_str().into(),
            }))
        }
    }
}

fn from_tungstenite(msg: tungstenite::Message) -> Option<Message> {
    match msg {
        tungstenite::Message::Text(t) => Some(Message::Text(t.as_str().into())),
        tungstenite::Message::Binary(b) => Some(Message::Binary(b)),
        tungstenite::Message::Ping(p) => Some(Message::Ping(p)),
        tungstenite::Message::Pong(p) => Some(Message::Pong(p)),
        tungstenite::Message::Close(c) => Some(Message::Close(c.map(|frame| CloseFrame {
            code: frame.code.into(),
            reason: frame.reason.as_str().into(),
        }))),
        tungstenite::Message::Frame(_) => None,
    }
}

async fn bridge_ws(
    state: Arc<AppState>,
    client_ws: WebSocket,
    upstream_ws: tokio_tungstenite::WebSocketStream<
        impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    >,
    ctx: Context,
) {
    const CLOSE_TIMEOUT: Duration = Duration::from_millis(500);
    let _guard = ctx.client.map(|client| state.track_ws(client));
    let (mut c_tx, mut c_rx) = client_ws.split();
    let (mut u_tx, mut u_rx) = upstream_ws.split();

    // Race both forwarding loops, including blocked writes, against revocation.
    tokio::select! {
        biased;
        frame = ctx.wait_for_close(&state) => {
            let _ = timeout(CLOSE_TIMEOUT, c_tx.send(Message::Close(frame))).await;
        }
        _ = async {
            while let Some(Ok(msg)) = c_rx.next().await {
                let msg = to_tungstenite(msg);
                if msg.is_close() {
                    let _ = timeout(CLOSE_TIMEOUT, u_tx.send(msg)).await;
                    break;
                }
                if u_tx.send(msg).await.is_err() {
                    break;
                }
            }
        } => {}
        _ = async {
            while let Some(Ok(msg)) = u_rx.next().await {
                let Some(msg) = from_tungstenite(msg) else { continue };
                if matches!(msg, Message::Close(_)) {
                    let _ = timeout(CLOSE_TIMEOUT, c_tx.send(msg)).await;
                    break;
                }
                if c_tx.send(msg).await.is_err() {
                    break;
                }
            }
        } => {}
    }
    let _ = timeout(CLOSE_TIMEOUT, u_tx.close()).await;
}

#[cfg(test)]
mod tests;
