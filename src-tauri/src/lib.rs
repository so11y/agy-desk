mod assets;
mod discovery;
mod hub;
mod job;
mod proxy;
mod storage;
mod tunnel;

use discovery::Discovery;
use hub::HubProcess;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io,
    net::{IpAddr, Ipv4Addr, TcpListener},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::watch;
use tunnel::Tunnel;

const CLIENT_TTL: Duration = Duration::from_secs(300);

type Changes = watch::Sender<()>;
type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
struct Error {
    status: u16,
    message: String,
}
impl Error {
    fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
    fn bad(message: impl Into<String>) -> Self {
        Self::new(400, message)
    }
    fn conflict(message: impl Into<String>) -> Self {
        Self::new(409, message)
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.message.fmt(f)
    }
}
impl std::error::Error for Error {}
impl From<io::Error> for Error {
    fn from(err: io::Error) -> Self {
        Self::new(500, err.to_string())
    }
}

fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn clip(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_owned();
    }
    String::from_utf16_lossy(&s.encode_utf16().take(max).collect::<Vec<_>>())
}

#[cfg(test)]
fn fixture() -> tempfile::TempDir {
    tempfile::tempdir_in(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("target")).unwrap()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum RemoteClient {
    Ip(IpAddr),
    PublicTunnel,
}

struct WsGuard {
    state: Arc<AppState>,
    client: RemoteClient,
}
impl Drop for WsGuard {
    fn drop(&mut self) {
        let mut ws = self.state.ws_clients.lock().unwrap();
        if let Some(count) = ws.get_mut(&self.client) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                ws.remove(&self.client);
            }
        }
        drop(ws);
        self.state.changes.send_replace(());
    }
}

struct AppState {
    port: u16,
    desktop_port: u16,
    resources: PathBuf,
    discovery: Mutex<Discovery>,
    assets: assets::Assets,
    hub: HubProcess,
    tunnel: Tunnel,
    proxy_client: proxy::HttpClient,
    ips: Mutex<Vec<Ipv4Addr>>,
    instance: String,
    revision: Mutex<u64>,
    http_clients: Mutex<HashMap<RemoteClient, Instant>>,
    ws_clients: Mutex<HashMap<RemoteClient, usize>>,
    changes: Changes,
    shutdown: watch::Sender<bool>,
}

impl AppState {
    fn new(port: u16, desktop_port: u16, resources: PathBuf, dir: PathBuf) -> Result<Arc<Self>> {
        let changes = watch::channel(()).0;
        let assets = assets::load()?;
        let ips = tunnel::interfaces();
        let ip = ips.first().copied().unwrap_or(Ipv4Addr::LOCALHOST);
        let tunnel = Tunnel::new(port, dir, ip)?.with_changes(changes.clone());
        let hub = HubProcess::new(changes.clone());
        Ok(Arc::new(Self {
            port,
            desktop_port,
            discovery: Mutex::new(Discovery::find(&resources)),
            resources,
            assets,
            hub,
            tunnel,
            proxy_client: proxy::client(),
            ips: Mutex::new(ips),
            instance: id(),
            revision: Mutex::new(0),
            http_clients: Mutex::new(HashMap::new()),
            ws_clients: Mutex::new(HashMap::new()),
            changes,
            shutdown: watch::channel(false).0,
        }))
    }

    fn desktop_frame_url(&self) -> String {
        format!("http://127.0.0.1:{}/?hostTheme=light", self.desktop_port)
    }

    fn discover(&self, refresh: bool) -> Discovery {
        if refresh {
            let result = Discovery::find(&self.resources);
            *self.discovery.lock().unwrap() = result.clone();
            return result;
        }
        self.discovery.lock().unwrap().clone()
    }

    fn record_client(&self, client: RemoteClient) {
        let now = Instant::now();
        let notify = {
            let mut map = self.http_clients.lock().unwrap();
            map.retain(|_, seen| now.saturating_duration_since(*seen) < CLIENT_TTL);
            let prev_len = map.len();
            map.insert(client, now);
            map.len() != prev_len
        };
        if notify {
            self.changes.send_replace(());
        }
    }

    fn track_ws(self: &Arc<Self>, client: RemoteClient) -> WsGuard {
        {
            let mut ws = self.ws_clients.lock().unwrap();
            *ws.entry(client).or_insert(0) += 1;
        }
        self.changes.send_replace(());
        WsGuard {
            state: self.clone(),
            client,
        }
    }

    fn remote_count(&self) -> usize {
        let now = Instant::now();
        let mut active = HashSet::new();
        {
            let mut http = self.http_clients.lock().unwrap();
            http.retain(|_, seen| now.saturating_duration_since(*seen) < CLIENT_TTL);
            active.extend(http.keys().copied());
        }
        {
            let ws = self.ws_clients.lock().unwrap();
            active.extend(ws.keys().copied());
        }
        active.len()
    }

    fn snapshot(&self) -> Value {
        let mut revision = self.revision.lock().unwrap();
        *revision += 1;
        let discovery = self.discover(false);
        let mut hub = self.hub.snapshot();
        if let Some(obj) = hub.as_object_mut() {
            let frame = if obj.get("status").and_then(Value::as_str) == Some("running") {
                Value::String(self.desktop_frame_url())
            } else {
                Value::Null
            };
            obj.insert("frameUrl".into(), frame);
        }
        json!({
            "instanceId": self.instance,
            "revision": *revision,
            "agyPath": discovery.agy,
            "devtunnelAvailable": discovery.devtunnel.is_some(),
            "hub": hub,
            "clients": { "remote": self.remote_count() },
            "tunnel": self.tunnel.snapshot(),
        })
    }

    fn rotate(&self) -> Result<()> {
        self.tunnel.rotate_token()?;
        self.http_clients.lock().unwrap().clear();
        self.changes.send_replace(());
        Ok(())
    }

    fn stop(&self) {
        if self.shutdown.send_replace(true) {
            return;
        }
        self.hub.stop();
        self.tunnel.stop();
    }

    async fn events(self: Arc<Self>, mut on_desktop: impl FnMut(Value) + Send + 'static) {
        let mut changes = self.changes.subscribe();
        let mut shutdown = self.shutdown.subscribe();
        on_desktop(self.snapshot());
        loop {
            tokio::select! {
                _ = shutdown.changed() => break,
                res = changes.changed() => if res.is_err() { break },
            }
            on_desktop(self.snapshot());
        }
    }

    async fn maintain(self: Arc<Self>) {
        let mut shutdown = self.shutdown.subscribe();
        let mut ticks = tokio::time::interval(Duration::from_secs(60));
        ticks.tick().await;
        loop {
            tokio::select! {
                _ = shutdown.changed() => break,
                _ = ticks.tick() => {
                    let ips = tunnel::interfaces();
                    self.tunnel.set_ip(ips.first().copied().unwrap_or(Ipv4Addr::LOCALHOST));
                    *self.ips.lock().unwrap() = ips;
                    self.discover(true);
                    self.changes.send_replace(());
                }
            }
        }
    }
}

type Desktop<'a> = State<'a, Arc<AppState>>;
type CommandResult<T = Value> = std::result::Result<T, String>;

#[tauri::command]
fn get_desktop_snapshot(state: Desktop<'_>) -> CommandResult {
    Ok(state.snapshot())
}
#[tauri::command]
fn get_qr_data_url(state: Desktop<'_>) -> CommandResult<String> {
    tunnel::qr_data_url(&state.tunnel.pairing_url()).map_err(|e| e.message)
}
#[tauri::command]
async fn restart_hub(state: Desktop<'_>) -> CommandResult {
    let agy = state.discover(true).agy;
    state.hub.start(agy).map_err(|e| e.message)?;
    Ok(state.snapshot())
}
#[tauri::command]
fn rotate_pairing(state: Desktop<'_>) -> CommandResult {
    state.rotate().map_err(|e| e.message)?;
    Ok(state.snapshot())
}
#[tauri::command]
async fn start_devtunnel(state: Desktop<'_>, provider: Option<String>) -> CommandResult {
    let github = provider
        .as_deref()
        .is_some_and(|p| p.eq_ignore_ascii_case("github"));
    state
        .tunnel
        .start_devtunnel(|| state.discover(true).devtunnel, github)
        .await
        .map_err(|e| e.message)?;
    Ok(state.snapshot())
}
#[tauri::command]
fn stop_tunnel(state: Desktop<'_>) -> CommandResult {
    state.tunnel.switch_to_lan().map_err(|e| e.message)?;
    Ok(state.snapshot())
}
#[tauri::command]
async fn logout_devtunnel(state: Desktop<'_>) -> CommandResult {
    state
        .tunnel
        .logout_devtunnel(state.discover(true).devtunnel)
        .await
        .map_err(|e| e.message)?;
    Ok(state.snapshot())
}

fn setup(app: &mut tauri::App) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let port: u16 = std::env::var("AGY_UP_PORT")
        .unwrap_or_else(|_| "3188".into())
        .parse()
        .ok()
        .filter(|p| *p > 0)
        .ok_or("无效的网关端口")?;
    // Reserve the gateway port and a loopback-only desktop iframe bridge port.
    let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, port))?;
    listener.set_nonblocking(true)?;
    let desktop_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let desktop_port = desktop_listener.local_addr()?.port();
    desktop_listener.set_nonblocking(true)?;
    let home = dirs::home_dir().ok_or("无法定位用户目录")?;
    let state = AppState::new(
        port,
        desktop_port,
        app.path().resource_dir()?,
        home.join(".gemini/agy-up"),
    )?;
    app.manage(state.clone());

    WebviewWindowBuilder::new(app, "main", WebviewUrl::App("desktop.html".into()))
        .title("Agy Up")
        .inner_size(1280.0, 820.0)
        .min_inner_size(900.0, 600.0)
        .decorations(false)
        .shadow(true)
        .resizable(true)
        .center()
        .disable_drag_drop_handler()
        .background_color(tauri::window::Color(0xFF, 0xFF, 0xFF, 0xFF))
        .build()?;

    let handle_for_events = app.handle().clone();
    tauri::async_runtime::spawn(state.clone().events(move |snapshot| {
        let _ = handle_for_events.emit_to("main", "desktop-snapshot", &snapshot);
    }));

    // Auto-start `agy --hub` inside Tokio runtime after events subscriber is attached.
    let state_for_hub = state.clone();
    tauri::async_runtime::spawn(async move {
        let _ = state_for_hub.hub.start(state_for_hub.discover(false).agy);
    });

    tauri::async_runtime::spawn(state.clone().maintain());
    let path = state.discover(false).devtunnel;
    let tunnel = state.tunnel.clone();
    tauri::async_runtime::spawn(async move {
        let _ = tunnel.restore_on_startup(path).await;
    });
    let desktop_state = state.clone();
    tauri::async_runtime::spawn(async move {
        let _ = proxy::serve_desktop(desktop_listener, desktop_state).await;
    });
    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = proxy::serve(listener, state).await {
            eprintln!("网关已停止 {e}");
            handle.exit(1);
        }
    });
    Ok(())
}

fn updater_enabled(config: Option<&Value>) -> bool {
    config
        .and_then(|v| v["pubkey"].as_str())
        .is_some_and(|key| !key.trim().is_empty())
}

pub fn run() {
    let mut context = tauri::generate_context!();
    context.config_mut().build.dev_url = None;
    if context.assets().get(&"desktop.html".into()).is_none() {
        context.set_assets(Box::new(assets::Web));
    }
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init());
    if updater_enabled(context.config().plugins.0.get("updater")) {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    let app = builder
        .setup(setup)
        .invoke_handler(tauri::generate_handler![
            get_desktop_snapshot,
            get_qr_data_url,
            restart_hub,
            rotate_pairing,
            start_devtunnel,
            stop_tunnel,
            logout_devtunnel
        ])
        .build(context)
        .expect("无法初始化 Agy Up");
    app.run(|handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(state) = handle.try_state::<Arc<AppState>>() {
                state.stop();
            }
        }
    });
}
