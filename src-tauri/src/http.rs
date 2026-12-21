use crate::{acp::Change, assets::CSP, AppState, Error, Result};
use axum::{
    body::{Body, Bytes},
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        ConnectInfo, FromRequestParts, Request, State,
    },
    http::{header::*, HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    Json, Router,
};
use futures_util::{stream, StreamExt};
use http_body_util::BodyExt;
use percent_encoding::percent_decode_str;
use serde_json::{json, Value};
use std::{
    convert::Infallible,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{atomic::Ordering, Arc},
    time::Duration,
};
use tokio::io::AsyncReadExt;
use tokio::time::{interval, timeout};

pub fn router(state: Arc<AppState>) -> Router {
    Router::new().fallback(handle).with_state(state)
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
use std::io;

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
        let mut body = json!({"ok":false,"error":self.message});
        if let Some(code) = self.code {
            body["code"] = code.into();
        }
        if !self.expired_ids.is_empty() {
            body["expiredIds"] = self.expired_ids.into();
        }
        json_response(StatusCode::from_u16(self.status).unwrap(), body)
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
        .find_map(|part| part.trim().strip_prefix("agy_desk_token="))
        .and_then(decode)
}
fn val<'a>(body: &'a Value, key: &str) -> &'a str {
    body[key].as_str().unwrap_or("")
}

struct Context {
    peer: IpAddr,
    version: u64,
    authenticated: bool,
    secure: bool,
}
impl Context {
    fn check(&self, state: &AppState) -> Result<()> {
        if self.version != state.tunnel.version() {
            return Err(Error::new(401, "配对码已刷新"));
        }
        if *state.shutdown.borrow() {
            return Err(Error::new(503, "正在关闭"));
        }
        Ok(())
    }
    fn cookie(&self, token: &str) -> String {
        format!(
            "agy_desk_token={token}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax{}",
            if self.secure { "; Secure" } else { "" }
        )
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
        if (req.method() == Method::POST || headers.contains_key(UPGRADE) || uri.path() == "/ws")
            && !has_origin
            && !(bearer.is_some() && version.is_some())
        {
            return Err(Error::new(403, "缺少可信来源"));
        }
        let ctx = Self {
            peer,
            version: version.unwrap_or_else(|| state.tunnel.version()),
            authenticated: version.is_some(),
            secure: header(headers, "x-forwarded-proto") == "https" || public_host,
        };
        ctx.check(state)?;
        Ok(ctx)
    }
}

fn static_response(state: &AppState, uri: &Uri, ctx: &Context) -> Option<Response> {
    let path = uri.path();
    if path == "/" {
        if let Some((_, token)) = url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
            .find(|(k, _)| k == "token")
        {
            if state.tunnel.verify_token(&token).is_some() {
                return Some(
                    (
                        StatusCode::FOUND,
                        [
                            (LOCATION, "/".to_owned()),
                            (CACHE_CONTROL, "no-store".into()),
                            (REFERRER_POLICY, "no-referrer".into()),
                            (SET_COOKIE, ctx.cookie(&token)),
                        ],
                    )
                        .into_response(),
                );
            }
        }
    }
    let asset = state.assets.get(path)?;
    let mut response = (
        [
            (CONTENT_TYPE, asset.content_type),
            (X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (CACHE_CONTROL, asset.cache),
        ],
        asset.bytes.clone(),
    )
        .into_response();
    if path == "/" {
        response
            .headers_mut()
            .insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
        response
            .headers_mut()
            .insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP));
    }
    Some(response)
}

async fn handle(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let upload = req.method() == Method::POST && req.uri().path() == "/api/attachments/upload";
    match process(state, req).await {
        Ok(response) => response,
        Err(err) => {
            let mut response = err.into_response();
            if upload {
                response
                    .headers_mut()
                    .insert(CONNECTION, HeaderValue::from_static("close"));
            }
            response
        }
    }
}

async fn process(state: Arc<AppState>, req: Request) -> Result<Response> {
    let ctx = Context::new(&state, &req)?;
    let get = req.method() == Method::GET;
    let post = req.method() == Method::POST;
    if get {
        if let Some(response) = static_response(&state, req.uri(), &ctx) {
            return Ok(response);
        }
    }
    let (mut parts, body) = req.into_parts();
    let path = parts.uri.path();
    let pair = post && path == "/api/auth/pair";
    if !pair && !ctx.authenticated {
        return Err(Error::new(401, "需要扫码或输入配对码后访问"));
    }
    if ["/api/admin/", "/api/tunnel/", "/api/pairing/"]
        .iter()
        .any(|p| path.starts_with(p))
        || matches!(path, "/api/health" | "/api/qr" | "/api/qr.png")
    {
        return Err(Error::new(403, "仅允许桌面管理端操作"));
    }
    if get && path.starts_with("/api/media/") {
        return serve_image(&state, &ctx, &parts.uri).await;
    }
    if get && path == "/ws" {
        let ws = WebSocketUpgrade::from_request_parts(&mut parts, &())
            .await
            .map_err(|_| Error::bad("无效的 WebSocket 请求"))?;
        return Ok(ws
            .max_message_size(1024)
            .max_frame_size(1024)
            .on_upgrade(move |socket| socket_loop(state, socket, ctx.version)));
    }
    let content = header(&parts.headers, "content-type")
        .split(';')
        .next()
        .unwrap_or("")
        .trim();
    if post && path == "/api/attachments/upload" {
        return upload(&state, ctx, &parts.headers, content, body).await;
    }
    let mut status = StatusCode::OK;
    if post {
        if !content.eq_ignore_ascii_case("application/json") {
            return Err(Error::new(415, "需要 application/json"));
        }
        let bytes = axum::body::to_bytes(body, 2 * 1024 * 1024)
            .await
            .map_err(|_| Error::new(413, "请求体过大"))?;
        let data: Value = if bytes.is_empty() {
            json!({})
        } else {
            serde_json::from_slice(&bytes).map_err(|_| Error::bad("无效的 JSON 请求体"))?
        };
        if !data.is_object() {
            return Err(Error::bad("需要 JSON 对象"));
        }
        ctx.check(&state)?;
        let get = |k: &str| val(&data, k);
        let hub = &state.hub;
        match path {
            "/api/auth/pair" => {
                if state.tunnel.verify_token(get("token")).is_none() {
                    return Err(Error::new(401, "配对码无效或已刷新"));
                }
                let mut response = json_response(status, json!({"ok":true}));
                response
                    .headers_mut()
                    .insert(SET_COOKIE, ctx.cookie(get("token")).parse().unwrap());
                return Ok(response);
            }
            "/api/attachments/remove" => {
                let session = hub.session();
                state.attachments.lock().remove(get("id"), &session)?;
                return Ok(json_response(status, json!({"ok":true})));
            }
            "/api/agents/agy/connect" => {
                hub.change(Change::Connect(state.discover(true).agy, get("cwd").into()))
                    .await?
            }
            "/api/agents/agy/disconnect" => hub.disconnect()?,
            "/api/session/new" => hub.change(Change::New(get("cwd").into())).await?,
            "/api/session/load" => {
                hub.change(Change::Load {
                    session: get("sessionId").into(),
                    cwd: get("cwd").into(),
                    title: get("title").into(),
                })
                .await?
            }
            "/api/session/config" => {
                hub.change(Change::Config {
                    session: get("sessionId").into(),
                    config: get("configId").into(),
                    value: get("value").into(),
                })
                .await?
            }
            "/api/session/archive" => hub.archive(get("sessionId"), data["archived"] != false)?,
            "/api/session/delete" => hub.delete_session(get("sessionId")).await?,
            "/api/session/approval-policy" => hub.policy(get("policy"), false)?,
            "/api/settings" => hub.policy(get("defaultApprovalPolicy"), true)?,
            "/api/projects/add" if data["switchNow"] == true && hub.connected() => {
                hub.change(Change::New(get("cwd").into())).await?
            }
            "/api/projects/add" | "/api/projects/remove" => {
                hub.project(get("cwd"), path.ends_with("/add"))?
            }
            "/api/chat/prompt" => {
                hub.prompt(&data)?;
                status = StatusCode::ACCEPTED;
            }
            "/api/chat/queue/remove" => hub.remove_queued(get("id"))?,
            "/api/chat/cancel" => hub.cancel(data.get("turnId"))?,
            _ => {
                if let Some(id) = path
                    .strip_prefix("/api/permissions/")
                    .filter(|s| !s.is_empty() && !s.contains('/'))
                {
                    if !data["optionId"].is_null() && !data["optionId"].is_string() {
                        return Err(Error::bad("无效的审批选项"));
                    }
                    hub.resolve_permission(id, data["optionId"].as_str())?;
                } else {
                    return Err(Error::new(404, "Not Found"));
                }
            }
        }
    } else if !get || path != "/api/state" {
        return Err(Error::new(404, "Not Found"));
    }
    ctx.check(&state)?;
    Ok(json_response(
        status,
        json!({"ok":true,"snapshot":state.snapshot(false)}),
    ))
}

async fn serve_image(state: &AppState, ctx: &Context, uri: &Uri) -> Result<Response> {
    ctx.check(state)?;
    let id = uri.path()["/api/media/".len()..].to_owned();
    let store = state.attachments.clone();
    let image = tokio::task::spawn_blocking(move || store.open_image(&id))
        .await
        .map_err(|_| Error::new(500, "图片读取失败"))?;
    ctx.check(state)?;
    let image = image.ok_or_else(|| Error::new(404, "图片不存在或已过期"))?;
    let mut response = Response::builder()
        .header(CONTENT_TYPE, image.mime)
        .header(CONTENT_LENGTH, image.size)
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(CACHE_CONTROL, "private, no-store");
    if url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .any(|(key, value)| key == "download" && value == "1")
    {
        let ext = &image.mime[6..];
        let mut name = image.name;
        let suffix = name
            .rsplit('.')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if suffix != ext && !(ext == "jpeg" && suffix == "jpg") {
            name.push('.');
            name.push_str(ext);
        }
        let encoded =
            percent_encoding::utf8_percent_encode(&name, percent_encoding::NON_ALPHANUMERIC);
        response = response.header(
            CONTENT_DISPOSITION,
            format!("attachment; filename=\"image.{ext}\"; filename*=UTF-8''{encoded}"),
        );
    }
    let file = tokio::fs::File::from_std(image.file).take(image.size);
    let chunks = stream::try_unfold(file, |mut file| async move {
        let mut buf = Vec::with_capacity(64 * 1024);
        let n = file.read_buf(&mut buf).await?;
        Ok::<_, std::io::Error>((n > 0).then_some((buf, file)))
    });
    Ok(response.body(Body::from_stream(chunks)).unwrap())
}

async fn upload(
    state: &AppState,
    ctx: Context,
    headers: &HeaderMap,
    content: &str,
    mut body: Body,
) -> Result<Response> {
    let session = header(headers, "x-session-id");
    let generation = state.hub.upload_generation(session)?;
    let check = || -> Result<()> {
        ctx.check(state)?;
        if state.hub.upload_generation(session)? != generation {
            return Err(Error::conflict("会话已切换，请重新上传"));
        }
        Ok(())
    };
    if !content.eq_ignore_ascii_case("application/octet-stream") {
        return Err(Error::new(415, "需要 application/octet-stream"));
    }
    let name =
        decode(header(headers, "x-upload-name")).ok_or_else(|| Error::bad("无效的文件名"))?;
    let mut upload = state
        .attachments
        .begin(&name, session, format!("remote:{}", ctx.peer))?;
    while let Some(frame) = timeout(Duration::from_secs(30), body.frame())
        .await
        .map_err(|_| Error::new(408, "上传超时，请重试"))?
    {
        check()?;
        let frame = frame.map_err(|_| Error::bad("上传已中断"))?;
        if let Some(bytes) = frame.data_ref() {
            upload.write(bytes).await?;
        }
    }
    check()?;
    let attachment = upload.finish().await?;
    check()?;
    let bytes =
        Bytes::from(serde_json::to_vec(&json!({"ok":true,"attachment":attachment})).unwrap());
    // Keep ownership through the last body poll, including disconnects between
    // staging the file and starting the response.
    let stream = stream::unfold((Some(bytes), upload), |(bytes, upload)| async move {
        if let Some(bytes) = bytes {
            Some((Ok::<_, Infallible>(bytes), (None, upload)))
        } else {
            upload.commit();
            None
        }
    });
    Ok((
        StatusCode::CREATED,
        [
            (CONTENT_TYPE, "application/json; charset=utf-8"),
            (CACHE_CONTROL, "no-store"),
        ],
        Body::from_stream(stream),
    )
        .into_response())
}

struct Client(Arc<AppState>);
impl Drop for Client {
    fn drop(&mut self) {
        self.0.clients.fetch_sub(1, Ordering::SeqCst);
        self.0.changes.send_replace("clients");
    }
}

async fn socket_loop(state: Arc<AppState>, mut socket: WebSocket, version: u64) {
    let mut rotation = state.tunnel.rotation.subscribe();
    let mut shutdown = state.shutdown.subscribe();
    let mut frames = state.frames.subscribe();
    let _client = Client(state.clone());
    state.clients.fetch_add(1, Ordering::SeqCst);
    state.changes.send_replace("snapshot");
    let mut timer = interval(Duration::from_secs(25));
    timer.tick().await;
    let mut alive = true;
    loop {
        if *rotation.borrow_and_update() != version {
            let close = CloseFrame {
                code: 4001,
                reason: "Token rotated".into(),
            };
            let _ = timeout(
                Duration::from_secs(2),
                socket.send(Message::Close(Some(close))),
            )
            .await;
            break;
        }
        if *shutdown.borrow() {
            break;
        }
        let message = tokio::select! {
            biased;
            _=rotation.changed()=>continue,
            _=shutdown.changed()=>break,
            _=timer.tick()=>{
                if !alive{break}
                alive=false;
                if !matches!(timeout(Duration::from_secs(5),socket.send(Message::Ping(Bytes::new()))).await,Ok(Ok(()))){break}
                Message::Text(r#"{"type":"heartbeat"}"#.into())
            }
            incoming=socket.next()=>{
                match incoming{
                    Some(Ok(Message::Pong(_)))=>alive=true,
                    Some(Ok(Message::Close(_)))|Some(Err(_))|None=>break,
                    _=>{}
                }
                continue
            }
            result=frames.changed()=>{
                if result.is_err(){break}
                let Some(frame)=frames.borrow_and_update().clone()else{continue};
                Message::Text(frame)
            }
        };
        if state.tunnel.version() != version {
            continue;
        }
        if !matches!(
            timeout(Duration::from_secs(5), socket.send(message)).await,
            Ok(Ok(()))
        ) {
            break;
        }
    }
}

#[cfg(test)]
mod tests;
