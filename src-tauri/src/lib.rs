mod acp;
mod assets;
mod attachments;
mod discovery;
mod http;
mod job;
mod storage;
mod tunnel;

use acp::{Change, Hub};
use attachments::Attachments;
use discovery::Discovery;
use serde_json::{json, Value};
use std::{
    io,
    net::{Ipv4Addr, TcpListener},
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{Emitter, Manager, State};
use tokio::sync::watch;
use tunnel::Tunnel;

type Changes = watch::Sender<&'static str>;
type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
struct Error {
    status: u16,
    message: String,
    code: Option<&'static str>,
    expired_ids: Vec<String>,
}
impl Error {
    fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
            code: None,
            expired_ids: vec![],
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
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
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

struct AppState {
    port: u16,
    resources: PathBuf,
    discovery: Mutex<Discovery>,
    assets: assets::Assets,
    hub: Hub,
    attachments: Attachments,
    tunnel: Tunnel,
    ips: Mutex<Vec<Ipv4Addr>>,
    instance: String,
    revision: Mutex<u64>,
    clients: AtomicUsize,
    changes: Changes,
    frames: watch::Sender<Option<axum::extract::ws::Utf8Bytes>>,
    shutdown: watch::Sender<bool>,
}

impl AppState {
    fn new(
        port: u16,
        resources: PathBuf,
        dir: PathBuf,
        root: PathBuf,
        cwd: String,
    ) -> Result<Arc<Self>> {
        let changes = watch::channel("state").0;
        let assets = assets::load()?;
        let attachments = Attachments::new(root)?;
        let tunnel = Tunnel::new(port, dir.clone())?.with_changes(changes.clone());
        let hub = Hub::new(dir, cwd, attachments.clone(), changes.clone())?;
        Ok(Arc::new(Self {
            port,
            discovery: Mutex::new(Discovery::find(&resources)),
            resources,
            assets,
            hub,
            attachments,
            tunnel,
            ips: Mutex::new(tunnel::interfaces()),
            instance: id(),
            revision: Mutex::new(0),
            clients: AtomicUsize::new(0),
            changes,
            frames: watch::channel(None).0,
            shutdown: watch::channel(false).0,
        }))
    }
    fn discover(&self, refresh: bool) -> Discovery {
        if refresh {
            let result = Discovery::find(&self.resources);
            *self.discovery.lock().unwrap() = result.clone();
            return result;
        }
        self.discovery.lock().unwrap().clone()
    }
    fn snapshot(&self, desktop: bool) -> Value {
        // Hold the sequence lock through sampling so later revisions never sample first.
        let mut revision = self.revision.lock().unwrap();
        *revision += 1;
        let clients = self.clients.load(Ordering::SeqCst);
        let mut snapshot = json!({"instanceId":self.instance,"revision":*revision,
            "agy":if desktop {self.hub.desktop_snapshot()} else {self.hub.snapshot()},
            "clients":{"remote":clients},"tunnel":self.tunnel.snapshot(desktop)});
        if desktop {
            let discovery = self.discover(false);
            snapshot["agyPath"] = json!(discovery.agy);
            snapshot["devtunnelAvailable"] = json!(discovery.devtunnel.is_some());
        }
        snapshot
    }
    fn rotate(&self) -> Result<()> {
        self.tunnel.rotate_token()?;
        let session = self.hub.session();
        self.attachments.lock().clear_drafts(&session);
        Ok(())
    }
    fn stop(&self) {
        if self.shutdown.send_replace(true) {
            return;
        }
        self.tunnel.stop();
        self.hub.shutdown();
        self.attachments.lock().sweep();
    }
    async fn events(self: Arc<Self>, emit: impl Fn(Value)) {
        let mut changes = self.changes.subscribe();
        changes.mark_changed();
        let mut shutdown = self.shutdown.subscribe();
        loop {
            tokio::select! {
                _=shutdown.wait_for(|v|*v)=>break,
                _=changes.changed()=>{}
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
            let kind = *changes.borrow_and_update();
            if self.frames.receiver_count() > 0 {
                let frame = json!({"type":kind,"snapshot":self.snapshot(false)}).to_string();
                self.frames.send_replace(Some(frame.into()));
            }
            emit(self.snapshot(true));
        }
    }
    async fn maintain(self: Arc<Self>) {
        let mut shutdown = self.shutdown.subscribe();
        loop {
            tokio::select! {
                _=shutdown.wait_for(|v|*v)=>break,
                _=tokio::time::sleep(Duration::from_secs(60))=>{}
            }
            let state = self.clone();
            if let Err(err) = tokio::task::spawn_blocking(move || {
                state.hub.refresh_account();
                if let Some(home) = dirs::home_dir() {
                    let roaming = std::env::var_os("APPDATA")
                        .map(PathBuf::from)
                        .or_else(dirs::config_dir);
                    state.hub.sync_projects(discovery::app_workspace_projects(
                        &home,
                        roaming.as_deref(),
                    ));
                }
                state.discover(true);
                state.changes.send_replace("discovery");
                state.attachments.lock().sweep();
                let ips = tunnel::interfaces();
                state
                    .tunnel
                    .set_ip(ips.first().copied().unwrap_or(Ipv4Addr::LOCALHOST));
                *state.ips.lock().unwrap() = ips;
            })
            .await
            {
                eprintln!("网关维护失败 {err}");
            }
        }
    }
}

type Desktop<'a> = State<'a, Arc<AppState>>;
type CommandResult = std::result::Result<Value, String>;
impl From<Error> for String {
    fn from(e: Error) -> Self {
        e.message
    }
}

#[tauri::command]
fn get_desktop_snapshot(state: Desktop<'_>) -> Value {
    state.snapshot(true)
}
#[tauri::command]
async fn get_qr_data_url(state: Desktop<'_>) -> std::result::Result<String, String> {
    Ok(tunnel::qr_data_url(&state.tunnel.pairing_url())?)
}
#[tauri::command]
async fn connect_agy(state: Desktop<'_>, cwd: Option<String>) -> CommandResult {
    state
        .hub
        .change(Change::Connect(
            state.discover(true).agy,
            cwd.unwrap_or_default(),
        ))
        .await?;
    Ok(state.snapshot(true))
}
#[tauri::command]
fn disconnect_agy(state: Desktop<'_>) -> CommandResult {
    state.hub.disconnect()?;
    Ok(state.snapshot(true))
}
#[tauri::command]
async fn new_session(state: Desktop<'_>, cwd: Option<String>) -> CommandResult {
    state
        .hub
        .change(Change::New(cwd.unwrap_or_default()))
        .await?;
    Ok(state.snapshot(true))
}
#[tauri::command]
fn resolve_permission(state: Desktop<'_>, id: String, option_id: Option<String>) -> CommandResult {
    state.hub.resolve_permission(&id, option_id.as_deref())?;
    Ok(state.snapshot(true))
}
#[tauri::command]
fn rotate_pairing(state: Desktop<'_>) -> CommandResult {
    state.rotate()?;
    Ok(state.snapshot(true))
}
#[tauri::command]
async fn start_devtunnel(state: Desktop<'_>, provider: Option<String>) -> CommandResult {
    state
        .tunnel
        .start_devtunnel(
            state.discover(true).devtunnel,
            provider.as_deref() == Some("github"),
        )
        .await?;
    Ok(state.snapshot(true))
}
#[tauri::command]
fn stop_tunnel(state: Desktop<'_>) -> Value {
    state.tunnel.stop();
    state.snapshot(true)
}
#[tauri::command]
async fn logout_devtunnel(state: Desktop<'_>) -> CommandResult {
    state
        .tunnel
        .logout_devtunnel(state.discover(true).devtunnel)
        .await?;
    Ok(state.snapshot(true))
}

fn setup(app: &mut tauri::App) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let port = std::env::var("AGY_DESK_PORT")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "3188".into())
        .parse::<u16>()
        .ok()
        .filter(|p| *p > 0)
        .ok_or("无效的网关端口")?;
    // Reserve the port before creating or rotating any persisted state.
    let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, port))?;
    listener.set_nonblocking(true)?;
    let home = dirs::home_dir().ok_or("无法定位用户目录")?;
    let roaming = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .or_else(dirs::config_dir);
    let app_projects = discovery::app_workspace_projects(&home, roaming.as_deref());
    let cwd = std::env::var("AGY_DESK_CWD")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| app_projects.first().cloned())
        .unwrap_or_else(|| home.to_string_lossy().into_owned());
    let local = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(dirs::data_local_dir)
        .ok_or("无法定位附件目录")?;
    let state = AppState::new(
        port,
        app.path().resource_dir()?,
        home.join(".gemini/agy-desk"),
        local.join("AgyDesk/attachments"),
        cwd,
    )?;
    state.hub.sync_projects(app_projects);
    app.manage(state.clone());
    let window = app.handle().clone();
    tauri::async_runtime::spawn(state.clone().events(move |snapshot| {
        let _ = window.emit_to("main", "desktop-snapshot", snapshot);
    }));
    tauri::async_runtime::spawn(state.clone().maintain());
    let path = state.discover(false).devtunnel;
    let tunnel = state.tunnel.clone();
    tauri::async_runtime::spawn(async move {
        let _ = tunnel.check_devtunnel_auth(path.as_deref(), 0).await;
    });
    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = http::serve(listener, state).await {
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
    // Keep the console on the local Tauri origin even in a plain cargo build.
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
            connect_agy,
            disconnect_agy,
            new_session,
            resolve_permission,
            rotate_pairing,
            start_devtunnel,
            stop_tunnel,
            logout_devtunnel
        ])
        .build(context)
        .expect("无法初始化 Agy Desk");
    app.run(|handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(state) = handle.try_state::<Arc<AppState>>() {
                state.stop();
            }
        }
    });
}
