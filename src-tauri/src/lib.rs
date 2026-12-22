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
use subtle::ConstantTimeEq;
use tauri::{
    webview::WebviewBuilder, window::WindowBuilder, AppHandle, Emitter, Manager, PhysicalPosition,
    PhysicalSize, State, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tokio::sync::watch;
use tunnel::Tunnel;

const TOOLBAR_HEIGHT: f64 = 36.0;
const CLIENT_TTL: Duration = Duration::from_secs(300);

type Changes = watch::Sender<&'static str>;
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

struct WsGuard {
    state: Arc<AppState>,
    peer: IpAddr,
}
impl Drop for WsGuard {
    fn drop(&mut self) {
        let mut ws = self.state.ws_clients.lock().unwrap();
        if let Some(count) = ws.get_mut(&self.peer) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                ws.remove(&self.peer);
            }
        }
        drop(ws);
        self.state.changes.send_replace("clients");
    }
}

struct AppState {
    port: u16,
    resources: PathBuf,
    discovery: Mutex<Discovery>,
    assets: assets::Assets,
    hub: HubProcess,
    tunnel: Tunnel,
    proxy_client: proxy::HttpClient,
    ips: Mutex<Vec<Ipv4Addr>>,
    instance: String,
    desktop_token: String,
    revision: Mutex<u64>,
    http_clients: Mutex<HashMap<IpAddr, Instant>>,
    ws_clients: Mutex<HashMap<IpAddr, usize>>,
    pairing_closed_at: Mutex<Option<Instant>>,
    changes: Changes,
    shutdown: watch::Sender<bool>,
}

impl AppState {
    fn new(port: u16, resources: PathBuf, dir: PathBuf) -> Result<Arc<Self>> {
        let changes = watch::channel("state").0;
        let assets = assets::load()?;
        let tunnel = Tunnel::new(port, dir)?.with_changes(changes.clone());
        let hub = HubProcess::new(changes.clone());
        Ok(Arc::new(Self {
            port,
            discovery: Mutex::new(Discovery::find(&resources)),
            resources,
            assets,
            hub,
            tunnel,
            proxy_client: proxy::client(),
            ips: Mutex::new(tunnel::interfaces()),
            instance: id(),
            desktop_token: id(),
            revision: Mutex::new(0),
            http_clients: Mutex::new(HashMap::new()),
            ws_clients: Mutex::new(HashMap::new()),
            pairing_closed_at: Mutex::new(None),
            changes,
            shutdown: watch::channel(false).0,
        }))
    }

    fn verify_desktop_token(&self, token: &str) -> bool {
        self.desktop_token.as_bytes().ct_eq(token.as_bytes()).into()
    }

    fn desktop_hub_url(&self) -> String {
        format!(
            "http://127.0.0.1:{}/?desktop={}",
            self.port, self.desktop_token
        )
    }

    fn discover(&self, refresh: bool) -> Discovery {
        if refresh {
            let result = Discovery::find(&self.resources);
            *self.discovery.lock().unwrap() = result.clone();
            return result;
        }
        self.discovery.lock().unwrap().clone()
    }

    fn record_client(&self, peer: IpAddr) {
        if peer.is_loopback() || peer.is_unspecified() {
            return;
        }
        let now = Instant::now();
        let notify = {
            let mut map = self.http_clients.lock().unwrap();
            map.retain(|_, seen| now.saturating_duration_since(*seen) < CLIENT_TTL);
            let prev_len = map.len();
            map.insert(peer, now);
            map.len() != prev_len
        };
        if notify {
            self.changes.send_replace("clients");
        }
    }

    fn track_ws(self: &Arc<Self>, peer: IpAddr) -> Option<WsGuard> {
        if peer.is_loopback() || peer.is_unspecified() {
            return None;
        }
        {
            let mut ws = self.ws_clients.lock().unwrap();
            *ws.entry(peer).or_insert(0) += 1;
        }
        self.changes.send_replace("clients");
        Some(WsGuard {
            state: self.clone(),
            peer,
        })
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
        json!({
            "instanceId": self.instance,
            "revision": *revision,
            "agyPath": discovery.agy,
            "devtunnelAvailable": discovery.devtunnel.is_some(),
            "hub": self.hub.snapshot(),
            "clients": { "remote": self.remote_count() },
            "tunnel": self.tunnel.snapshot(true),
        })
    }

    fn rotate(&self) -> Result<()> {
        self.tunnel.rotate_token()?;
        self.http_clients.lock().unwrap().clear();
        self.changes.send_replace("clients");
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
                    if let Some(&first) = ips.first() {
                        self.tunnel.set_ip(first);
                    }
                    *self.ips.lock().unwrap() = ips;
                    self.discover(true);
                    self.changes.send_replace("discovery");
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
async fn reload_hub(app: AppHandle, state: Desktop<'_>) -> CommandResult<()> {
    if let (Some(_), Some(wv)) = (state.hub.target(), app.get_webview("hub")) {
        let url = state
            .desktop_hub_url()
            .parse()
            .map_err(|e: url::ParseError| e.to_string())?;
        wv.navigate(url).map_err(|e| e.to_string())?;
    }
    Ok(())
}
#[tauri::command]
async fn open_pairing_window(app: AppHandle, state: Desktop<'_>) -> CommandResult<()> {
    if let Some(win) = app.get_webview_window("pairing") {
        let _ = win.close();
        return Ok(());
    }
    if let Some(closed_at) = *state.pairing_closed_at.lock().unwrap() {
        if closed_at.elapsed() < Duration::from_millis(250) {
            return Ok(());
        }
    }
    let pop_w = 336.0;
    let pop_h = 240.0;
    let mut builder =
        WebviewWindowBuilder::new(&app, "pairing", WebviewUrl::App("pairing.html".into()))
            .title("扫码连接")
            .inner_size(pop_w, pop_h)
            .decorations(false)
            .shadow(true)
            .resizable(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .background_color(tauri::window::Color(0xFF, 0xFF, 0xFF, 0xFF));

    if let Some(main_win) = app.get_window("main") {
        if let (Ok(pos), Ok(size)) = (main_win.outer_position(), main_win.outer_size()) {
            let scale = main_win.scale_factor().unwrap_or(1.0);
            let x = (pos.x as f64 / scale) + (size.width as f64 / scale) - pop_w - 16.0;
            let y = (pos.y as f64 / scale) + TOOLBAR_HEIGHT + 6.0;
            builder = builder.position(x.max(8.0), y.max(8.0));
        }
    }

    let win = builder.build().map_err(|e| e.to_string())?;
    let win_ref = win.clone();
    let state_ref = state.inner().clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Focused(false) = event {
            if !state_ref.tunnel.is_logging_in() {
                *state_ref.pairing_closed_at.lock().unwrap() = Some(Instant::now());
                let w = win_ref.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = w.close();
                });
            }
        }
    });
    Ok(())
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
        .start_devtunnel(state.discover(true).devtunnel, github)
        .await
        .map_err(|e| e.message)?;
    Ok(state.snapshot())
}
#[tauri::command]
fn stop_tunnel(state: Desktop<'_>) -> CommandResult {
    state.tunnel.stop();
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

fn layout_child_webviews(window: &tauri::Window, size: PhysicalSize<u32>, scale: f64) {
    let bar_h = (TOOLBAR_HEIGHT * scale).round().max(1.0) as u32;
    let bar_h = bar_h.min(size.height);
    let hub_h = size.height.saturating_sub(bar_h);
    let app = window.app_handle();
    if let Some(toolbar) = app.get_webview("toolbar") {
        let _ = toolbar.set_position(PhysicalPosition::new(0i32, 0i32));
        let _ = toolbar.set_size(PhysicalSize::new(size.width, bar_h));
    }
    if let Some(hub) = app.get_webview("hub") {
        let _ = hub.set_position(PhysicalPosition::new(0i32, bar_h as i32));
        let _ = hub.set_size(PhysicalSize::new(size.width, hub_h));
    }
}

fn setup(app: &mut tauri::App) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let port: u16 = std::env::var("AGY_UP_PORT")
        .unwrap_or_else(|_| "3188".into())
        .parse()
        .ok()
        .filter(|p| *p > 0)
        .ok_or("无效的网关端口")?;
    // Reserve the port before creating or rotating any persisted state.
    let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, port))?;
    listener.set_nonblocking(true)?;
    let home = dirs::home_dir().ok_or("无法定位用户目录")?;
    let state = AppState::new(
        port,
        app.path().resource_dir()?,
        home.join(".gemini/agy-up"),
    )?;
    app.manage(state.clone());

    // Build main native window with two isolated child webviews:
    // - "toolbar" (trusted, top 40px, Tauri capabilities enabled)
    // - "hub" (untrusted agy --hub web UI, zero Tauri capabilities)
    let main_win = WindowBuilder::new(app, "main")
        .title("Agy Up")
        .inner_size(1280.0, 820.0)
        .min_inner_size(900.0, 600.0)
        .decorations(false)
        .shadow(true)
        .resizable(true)
        .center()
        .background_color(tauri::window::Color(0xFF, 0xFF, 0xFF, 0xFF))
        .build()?;

    let size = main_win.inner_size()?;
    let scale = main_win.scale_factor().unwrap_or(1.0);
    let bar_h = (TOOLBAR_HEIGHT * scale).round().max(1.0) as u32;
    let hub_h = size.height.saturating_sub(bar_h);

    main_win.add_child(
        WebviewBuilder::new("toolbar", WebviewUrl::App("desktop.html".into())),
        PhysicalPosition::new(0i32, 0i32),
        PhysicalSize::new(size.width, bar_h),
    )?;
    main_win.add_child(
        WebviewBuilder::new("hub", WebviewUrl::App("loading.html".into())),
        PhysicalPosition::new(0i32, bar_h as i32),
        PhysicalSize::new(size.width, hub_h),
    )?;

    let win_ref = main_win.clone();
    let app_for_close = app.handle().clone();
    main_win.on_window_event(move |event| match event {
        WindowEvent::Resized(new_size) => {
            let scale = win_ref.scale_factor().unwrap_or(1.0);
            layout_child_webviews(&win_ref, *new_size, scale);
        }
        WindowEvent::ScaleFactorChanged {
            scale_factor,
            new_inner_size,
            ..
        } => {
            layout_child_webviews(&win_ref, *new_inner_size, *scale_factor);
        }
        WindowEvent::CloseRequested { .. } => {
            app_for_close.exit(0);
        }
        _ => {}
    });

    let handle_for_events = app.handle().clone();
    let desktop_hub_url = state.desktop_hub_url();
    let mut navigated_url: Option<String> = None;
    tauri::async_runtime::spawn(state.clone().events(move |snapshot| {
        if let Some(url_str) = snapshot["hub"]["url"].as_str() {
            if navigated_url.as_deref() != Some(url_str) {
                if let (Ok(parsed), Some(wv)) = (
                    desktop_hub_url.parse::<url::Url>(),
                    handle_for_events.get_webview("hub"),
                ) {
                    if wv.navigate(parsed).is_ok() {
                        navigated_url = Some(url_str.to_owned());
                    }
                }
            }
        } else if navigated_url.is_some() {
            navigated_url = None;
        }
        let _ = handle_for_events.emit_to("toolbar", "desktop-snapshot", &snapshot);
        let _ = handle_for_events.emit_to("pairing", "desktop-snapshot", &snapshot);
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
        let _ = tunnel.check_devtunnel_auth(path.as_deref(), 0).await;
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
            reload_hub,
            open_pairing_window,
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
