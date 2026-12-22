use crate::{job::ChildJob, storage, Changes, Error, Result};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use image::{ImageFormat, Rgb, RgbImage};
use qrcode::{Color, QrCode};
use rand::RngCore;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    fs,
    io::{self, Cursor},
    net::{IpAddr, Ipv4Addr},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex, MutexGuard},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    sync::watch,
    time::timeout,
};

const PAIRING: &str = "agy-up-pairing.json";
const TUNNEL: &str = "agy-up-tunnel.json";
const PREFS: &str = "agy-up-prefs.json";
const MISSING: &str = "未检测到内置 devtunnel.exe";
const EXPIRED: &str = "隧道登录已过期，请重新登录";
const CANCELLED: &str = "隧道操作已取消";
const OUTPUT_LIMIT: u64 = 1024 * 1024;

#[cfg(test)]
mod tests;

fn token() -> String {
    let mut bytes = [0; 24];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn is_fake_ip_tun(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    // RFC 2544 benchmarking range, commonly used by Clash/Mihomo/Sing-box Fake-IP TUN adapters.
    a == 198 && (b == 18 || b == 19)
}

fn ip_rank(ip: Ipv4Addr) -> u8 {
    let [a, b, _, _] = ip.octets();
    if a == 192 && b == 168 {
        0
    } else if a == 10 {
        1
    } else if a == 172 && (16..=31).contains(&b) {
        2
    } else if a == 100 && (64..=127).contains(&b) {
        // CGNAT / Tailscale / virtual mesh interfaces
        4
    } else {
        3
    }
}

fn select_interfaces(raw: Vec<(String, IpAddr)>) -> Vec<Ipv4Addr> {
    static VIRTUAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)vEthernet|WSL|Hyper-V|VMware|VirtualBox|Loopback|Tailscale|Clash|Mihomo|FlClash|Meta|Sing-?Box|Wintun|WireGuard|ZeroTier|Docker|Npcap|Radmin|Hamachi|utun|\btun\b|\btap\b|VPN",
        )
        .unwrap()
    });
    let mut addresses = Vec::new();
    for (name, ip) in raw {
        if let IpAddr::V4(ip) = ip {
            if !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_unspecified()
                && !is_fake_ip_tun(ip)
            {
                addresses.push((VIRTUAL.is_match(&name), ip_rank(ip), ip));
            }
        }
    }
    addresses.sort_by_key(|(virtual_net, rank, _)| (*virtual_net, *rank));
    addresses.into_iter().map(|(_, _, ip)| ip).collect()
}

pub fn interfaces() -> Vec<Ipv4Addr> {
    select_interfaces(local_ip_address::list_afinet_netifas().unwrap_or_default())
}

pub fn qr_png(url: &str) -> Result<Vec<u8>> {
    let code = QrCode::new(url).map_err(|_| Error::bad("二维码生成失败"))?;
    let size = code.width() as u32;
    let scale = 280 / (size + 4);
    let margin = (280 - size * scale) / 2;
    let mut img = RgbImage::from_pixel(280, 280, Rgb([255, 255, 255]));
    for y in 0..size * scale {
        for x in 0..size * scale {
            if code[((x / scale) as usize, (y / scale) as usize)] == Color::Dark {
                img.put_pixel(x + margin, y + margin, Rgb([17, 19, 24]));
            }
        }
    }
    let mut bytes = Cursor::new(Vec::new());
    img.write_to(&mut bytes, ImageFormat::Png)
        .map_err(|_| Error::bad("二维码生成失败"))?;
    Ok(bytes.into_inner())
}
pub fn qr_data_url(url: &str) -> Result<String> {
    Ok(format!(
        "data:image/png;base64,{}",
        STANDARD.encode(qr_png(url)?)
    ))
}

fn parse_json(s: &str) -> Value {
    let parse = || serde_json::from_str(s.get(s.find('{')?..=s.rfind('}')?)?).ok();
    parse().unwrap_or_default()
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

fn extract_devtunnel_public_url(line: &str, port: u16) -> Option<String> {
    static URL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)https://([a-z0-9-]+)\.[a-z0-9-]+\.devtunnels\.ms").unwrap()
    });
    URL.captures_iter(line).find_map(|c| {
        let m = c.get(0)?;
        let valid = line[m.end()..]
            .chars()
            .next()
            .is_none_or(|ch| ch.is_whitespace() || "/|,)".contains(ch));
        let url = m.as_str().to_ascii_lowercase();
        (valid && !url.contains("-inspect.") && c[1].ends_with(&format!("-{port}"))).then_some(url)
    })
}
fn has_dedicated_port(t: &Value, port: u16) -> bool {
    let Some([p]) = t["ports"].as_array().map(Vec::as_slice) else {
        return false;
    };
    let number = p["portNumber"]
        .as_u64()
        .or_else(|| text(&p["portNumber"]).parse().ok());
    if number != Some(port as u64) || !text(&p["protocol"]).eq_ignore_ascii_case("http") {
        return false;
    }
    let desc = if text(&p["headerOptionDescription"]).is_empty() {
        text(&t["headerOptionDescription"])
    } else {
        text(&p["headerOptionDescription"])
    };
    [
        ("host", "isHostHeaderUnchanged"),
        ("origin", "isOriginHeaderUnchanged"),
    ]
    .into_iter()
    .all(|(name, flag)| {
        for level in [p, &p["options"], t, &t["options"]] {
            if !level[flag].is_null() {
                return level[flag] == true;
            }
            let field = &level[format!("{name}Header")];
            if !field.is_null() {
                return text(field).eq_ignore_ascii_case("unchanged");
            }
        }
        Regex::new(&format!(r"(?i)\b{name}\s*:\s*unchanged\b"))
            .unwrap()
            .is_match(desc)
    })
}

fn device_code(s: &str) -> Option<(String, String)> {
    static URL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)https://\S+device\S*").unwrap());
    static CODE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)enter\s+the\s+code[:\s]+([A-Z0-9-]{4,20})").unwrap());
    let url = URL.find(s)?.as_str().trim_end_matches(['.', ',', ';']);
    Some((url.into(), CODE.captures(s)?[1].into()))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Auth {
    status: &'static str,
    logged_in: bool,
    #[serde(skip)]
    account: Option<String>,
    provider: Option<String>,
    verification_url: Option<String>,
    user_code: Option<String>,
    error: Option<String>,
    #[serde(skip)]
    token_expired: bool,
}
impl Auth {
    fn new(status: &'static str) -> Self {
        Self {
            status,
            logged_in: status == "logged_in",
            account: None,
            provider: None,
            verification_url: None,
            user_code: None,
            error: None,
            token_expired: false,
        }
    }
    fn expired() -> Self {
        Self {
            token_expired: true,
            error: Some(EXPIRED.into()),
            ..Self::new("logged_out")
        }
    }
    fn failed(e: impl Into<String>) -> Self {
        Self {
            error: Some(e.into()),
            ..Self::new("error")
        }
    }
}
static TOKEN_EXPIRED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)token\s+refresh\s+failed|(?:token|login)\s+(?:has\s+)?expired|expired\s+token")
        .unwrap()
});
static LOGGED_OUT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)not\s+logged\s+in").unwrap());
fn auth_rejected(raw: &str) -> bool {
    static UNAUTHORIZED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)unauthorized|login\s+required|\b401\b").unwrap());
    TOKEN_EXPIRED.is_match(raw) || LOGGED_OUT.is_match(raw) || UNAUTHORIZED.is_match(raw)
}
fn parse_auth(raw: &str, success: bool) -> Auth {
    static LOGGED_IN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)logged\s+in(?:\s+as\s+(\S+)(?:\s+using\s+([^.\r\n]+))?)?").unwrap()
    });
    if TOKEN_EXPIRED.is_match(raw) || !success && auth_rejected(raw) {
        return Auth::expired();
    }
    let v = parse_json(raw);
    if success && (LOGGED_OUT.is_match(raw) || v["loggedIn"] == false) {
        return Auth::new("logged_out");
    }
    let status = if v.is_null() { raw } else { text(&v["status"]) };
    let caps = LOGGED_IN.captures(status);
    let field = |keys: &[&str], index: usize| {
        keys.iter()
            .find_map(|k| v[*k].as_str().filter(|s| !s.is_empty()))
            .or_else(|| caps.as_ref()?.get(index).map(|m| m.as_str().trim()))
            .map(str::to_owned)
    };
    let account = field(&["username", "userName", "account", "user", "email"], 1);
    let provider = field(&["provider", "accountType"], 2);
    if success && (account.is_some() || v.is_object() && caps.is_some()) {
        Auth {
            account,
            provider,
            ..Auth::new("logged_in")
        }
    } else {
        Auth::failed("无法确认隧道登录状态")
    }
}

#[derive(Clone)]
pub struct Tunnel {
    port: u16,
    dir: PathBuf,
    changes: Changes,
    inner: Arc<Mutex<Inner>>,
    pub rotation: watch::Sender<u64>,
}
struct Inner {
    version: u64,
    token: String,
    mode: &'static str,
    status: &'static str,
    public: Option<String>,
    lan: String,
    auth: Auth,
    error: Option<String>,
    generation: u64,
    stop: watch::Sender<bool>,
}
impl Inner {
    fn reset(&mut self) {
        self.generation += 1;
        self.stop.send_replace(true);
        self.stop = watch::channel(false).0;
        self.mode = "lan";
        self.status = "idle";
        self.public = None;
        self.error = None;
        if matches!(self.auth.status, "logging_in" | "checking") {
            self.auth = Auth::new("logged_out");
        }
    }
    fn pairing(&self) -> String {
        format!(
            "{}/?token={}",
            self.public.as_ref().unwrap_or(&self.lan),
            self.token
        )
    }
}

struct Output {
    ok: bool,
    stdout: String,
    stderr: String,
}
impl Output {
    fn json(&self) -> Value {
        parse_json(&self.stdout)
    }
    fn check_auth(self) -> Result<Self> {
        if (auth_rejected(&self.stderr) || auth_rejected(&self.stdout))
            && (!self.ok || !self.json()["error"].is_null())
        {
            return Err(Error::new(401, EXPIRED));
        }
        Ok(self)
    }
    fn error_detail(&self) -> Option<String> {
        let json = self.json();
        if let Some(msg) = json["error"].as_str().filter(|s| !s.trim().is_empty()) {
            return Some(crate::clip(msg.trim(), 160));
        }
        for raw in [&self.stderr, &self.stdout] {
            if let Some(line) = raw.lines().map(str::trim).find(|l| !l.is_empty()) {
                return Some(crate::clip(line, 160));
            }
        }
        None
    }
}

fn parse_tunnel_list(out: &Output) -> Result<Vec<Value>> {
    let result = out.json();
    if !out.ok || !result["error"].is_null() {
        let msg = match out.error_detail() {
            Some(detail) => format!("无法获取当前账号的隧道列表：{detail}"),
            None => "无法获取当前账号的隧道列表".into(),
        };
        return Err(Error::bad(msg));
    }
    if let Some(list) = result["tunnels"].as_array() {
        return Ok(list.clone());
    }
    // Brand-new accounts with zero tunnels return `{"warning":"No tunnels found."}` with exit 0.
    if result.is_object()
        || out.stdout.trim().is_empty()
        || out.stdout.to_ascii_lowercase().contains("no tunnels found")
    {
        return Ok(vec![]);
    }
    Err(Error::bad("无法获取当前账号的隧道列表"))
}
impl Tunnel {
    pub fn new(port: u16, dir: PathBuf, ip: Ipv4Addr) -> Result<Self> {
        let path = dir.join(PAIRING);
        let saved = storage::read_json(&path)?;
        let token = match saved
            .as_ref()
            .and_then(|v| v["token"].as_str())
            .filter(|s| {
                s.len() == 32
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
            }) {
            Some(t) => t.into(),
            None if saved.is_some() => {
                return Err(Error::bad("配对配置无效，请检查 agy-up-pairing.json"))
            }
            None => {
                let t = token();
                storage::save_json(&path, &json!({"token":t}))?;
                t
            }
        };
        let inner = Inner {
            version: 1,
            token,
            mode: "lan",
            status: "idle",
            public: None,
            lan: format!("http://{ip}:{port}"),
            auth: Auth::new("unknown"),
            error: None,
            generation: 0,
            stop: watch::channel(false).0,
        };
        Ok(Self {
            port,
            dir,
            inner: Arc::new(Mutex::new(inner)),
            changes: watch::channel(()).0,
            rotation: watch::channel(1).0,
        })
    }
    pub fn with_changes(mut self, changes: Changes) -> Self {
        self.changes = changes;
        self
    }
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap()
    }
    fn current(&self, op: u64) -> Result<MutexGuard<'_, Inner>> {
        let s = self.lock();
        if op != s.generation {
            return Err(Error::conflict(CANCELLED));
        }
        Ok(s)
    }
    fn notify(&self) {
        self.changes.send_replace(());
    }
    pub fn set_ip(&self, ip: Ipv4Addr) {
        let mut s = self.lock();
        let lan = format!("http://{ip}:{}", self.port);
        if s.lan != lan {
            s.lan = lan;
            self.notify();
        }
    }
    pub fn snapshot(&self) -> Value {
        let s = self.lock();
        json!({
            "mode": s.mode,
            "status": s.status,
            "pairingUrl": s.pairing(),
            "error": s.error,
            "devtunnelAuth": s.auth,
        })
    }
    pub fn pairing_url(&self) -> String {
        self.lock().pairing()
    }
    pub fn public_url(&self) -> Option<String> {
        self.lock().public.clone()
    }
    pub fn verify_token(&self, candidate: &str) -> Option<u64> {
        let s = self.lock();
        bool::from(s.token.as_bytes().ct_eq(candidate.as_bytes())).then_some(s.version)
    }
    pub fn version(&self) -> u64 {
        self.lock().version
    }
    pub fn rotate_token(&self) -> Result<()> {
        let mut s = self.lock();
        let fresh = token();
        storage::save_json(&self.dir.join(PAIRING), &json!({"token":fresh}))?;
        s.token = fresh;
        s.version += 1;
        self.rotation.send_replace(s.version);
        self.notify();
        Ok(())
    }
    pub fn stop(&self) {
        self.lock().reset();
        self.notify();
    }

    pub fn switch_to_lan(&self) -> Result<u64> {
        let mut s = self.lock();
        s.reset();
        self.notify();
        storage::save_json(&self.dir.join(PREFS), &json!({"mode":"lan"}))?;
        Ok(s.generation)
    }

    fn mark_running(&self, s: &mut Inner, url: String) {
        if s.status != "running" {
            s.error = storage::save_json(&self.dir.join(PREFS), &json!({"mode":"devtunnel"}))
                .err()
                .map(|e| format!("无法保存公网模式：{e}"));
        }
        s.public = Some(url);
        s.status = "running";
        self.notify();
    }

    // A cancelled operation drops its job, including any blocked CLI command.
    async fn output(&self, path: &Path, op: u64, args: &[&str], seconds: u64) -> Result<Output> {
        let (mut child, _job, mut stop) = {
            let s = self.current(op)?;
            let (child, job) = ChildJob::spawn(path, args)?;
            (child, job, s.stop.subscribe())
        };
        let run = async {
            let mut stdout = vec![];
            let mut stderr = vec![];
            let mut out = child.stdout.take().unwrap().take(OUTPUT_LIMIT + 1);
            let mut err = child.stderr.take().unwrap().take(OUTPUT_LIMIT + 1);
            let (code, _, _) = tokio::try_join!(
                child.wait(),
                out.read_to_end(&mut stdout),
                err.read_to_end(&mut stderr)
            )?;
            if stdout.len() > OUTPUT_LIMIT as usize || stderr.len() > OUTPUT_LIMIT as usize {
                return Err(Error::bad("隧道命令输出过长"));
            }
            Ok(Output {
                ok: code.success(),
                stdout: String::from_utf8_lossy(&stdout).into(),
                stderr: String::from_utf8_lossy(&stderr).into(),
            })
        };
        let output = tokio::select! {
            _=stop.changed()=>return Err(Error::conflict(CANCELLED)),
            result=timeout(Duration::from_secs(seconds),run)=>result.map_err(|_|Error::new(504,"隧道命令超时"))??,
        };
        drop(self.current(op)?);
        Ok(output)
    }

    pub async fn restore_on_startup(&self, path: Option<PathBuf>) -> Result<()> {
        self.check_devtunnel_auth(path.as_deref(), 0).await?;
        if let Some(path) = path {
            self.restore_after_auth(path).await?;
        }
        Ok(())
    }

    async fn restore_after_auth(&self, path: PathBuf) -> Result<()> {
        let prefs = storage::read_json(&self.dir.join(PREFS)).unwrap_or_default();
        if prefs.is_some_and(|p| p["mode"] == "devtunnel") && self.current(0)?.auth.logged_in {
            // Keep the startup generation so any user action supersedes this launch.
            self.launch(path, 0).await?;
        }
        Ok(())
    }

    async fn check_devtunnel_auth(&self, path: Option<&Path>, op: u64) -> Result<()> {
        self.current(op)?.auth = Auth::new("checking");
        self.notify();
        let auth = if let Some(path) = path {
            match self.output(path, op, &["user", "show", "-j"], 12).await {
                Ok(out) => parse_auth(&format!("{}\n{}", out.stdout, out.stderr), out.ok),
                Err(e) => Auth::failed(e.message),
            }
        } else {
            Auth::failed(MISSING)
        };
        let mut s = self.current(op)?;
        s.auth = auth;
        self.notify();
        if s.auth.status == "error" {
            return Err(Error::bad(s.auth.error.clone().unwrap()));
        }
        Ok(())
    }
    pub async fn logout_devtunnel(&self, path: Option<PathBuf>) -> Result<()> {
        let op = self.switch_to_lan()?;
        let path = path.ok_or_else(|| Error::bad(MISSING))?;
        if !self
            .output(&path, op, &["user", "logout", "-j"], 10)
            .await?
            .ok
        {
            return Err(Error::bad("隧道退出登录失败"));
        }
        self.check_devtunnel_auth(Some(&path), op).await?;
        let s = self.current(op)?;
        if s.auth.status != "logged_out" {
            return Err(Error::bad("隧道仍处于登录状态"));
        }
        if let Err(e) = fs::remove_file(self.dir.join(TUNNEL)) {
            if e.kind() != io::ErrorKind::NotFound {
                return Err(e.into());
            }
        }
        Ok(())
    }

    pub async fn start_devtunnel(
        &self,
        discover: impl FnOnce() -> Option<PathBuf>,
        github: bool,
    ) -> Result<()> {
        let op = {
            let mut s = self.lock();
            if s.auth.status == "logging_in" || s.status == "starting" {
                return Err(Error::conflict("隧道正在启动"));
            }
            s.reset();
            s.mode = "devtunnel";
            s.status = "starting";
            s.auth = Auth::new("checking");
            self.notify();
            s.generation
        };
        let Some(path) = discover() else {
            self.current(op)?.auth = Auth::failed(MISSING);
            return self.fail(op, Error::bad(MISSING));
        };
        if let Err(err) = self.check_devtunnel_auth(Some(&path), op).await {
            return self.fail(op, err);
        }
        let auth = self.current(op)?.auth.clone();
        if auth.logged_in {
            return self.launch(path, op).await;
        }
        if auth.token_expired {
            let _ = self.output(&path, op, &["user", "logout"], 10).await;
        }
        {
            let mut s = self.current(op)?;
            s.status = "idle";
        }
        self.login_devtunnel(path, op, github)
    }
    fn fail(&self, op: u64, err: Error) -> Result<()> {
        let mut s = self.current(op)?;
        if err.status == 401 {
            s.auth = Auth::expired();
        }
        s.status = "error";
        s.mode = "lan";
        s.public = None;
        s.error = Some(err.message.clone());
        self.notify();
        Err(err)
    }

    fn login_devtunnel(&self, path: PathBuf, op: u64, github: bool) -> Result<()> {
        let mut s = self.current(op)?;
        let provider = if github { "GitHub" } else { "Microsoft" };
        let flag = if github { "--github" } else { "--entra" };
        let (mut child, job) = match ChildJob::spawn(&path, &["user", "login", flag, "-d"]) {
            Ok(pair) => pair,
            Err(e) => {
                s.auth = Auth::failed(e.to_string());
                self.notify();
                return Err(e.into());
            }
        };
        let mut stop = s.stop.subscribe();
        s.auth = Auth {
            provider: Some(provider.into()),
            ..Auth::new("logging_in")
        };
        self.notify();
        let tunnel = self.clone();
        tokio::spawn(async move {
            let _job = job;
            let mut out = child.stdout.take().unwrap();
            let mut err = child.stderr.take().unwrap();
            let login = async {
                let mut buf = [0; 4096];
                let mut errbuf = [0; 4096];
                let mut data = VecDeque::new();
                let (mut stdout, mut stderr) = (true, true);
                loop {
                    let bytes = tokio::select! {
                        n=out.read(&mut buf),if stdout=>{let n=n?;stdout=n!=0;&buf[..n]},
                        n=err.read(&mut errbuf),if stderr=>{let n=n?;stderr=n!=0;&errbuf[..n]},
                        status=child.wait()=>return Ok::<_,Error>(status?.success()),
                    };
                    data.extend(bytes.iter().copied());
                    data.drain(..data.len().saturating_sub(8192));
                    if let Some((url, code)) =
                        device_code(&String::from_utf8_lossy(data.make_contiguous()))
                    {
                        let mut s = tunnel.current(op)?;
                        s.auth.user_code = Some(code);
                        s.auth.verification_url = Some(url);
                        tunnel.notify();
                    }
                }
            };
            let result = tokio::select! {
                _=stop.changed()=>return,
                result=timeout(Duration::from_secs(300),login)=>result.unwrap_or_else(|_|Err(Error::bad("隧道登录超时，请重试"))),
            };
            drop(child);
            drop(_job);
            let ok = match result {
                Ok(ok) => ok,
                Err(e) => {
                    if let Ok(mut s) = tunnel.current(op) {
                        s.auth = Auth::failed(e.message);
                        tunnel.notify();
                    }
                    return;
                }
            };
            if tunnel.check_devtunnel_auth(Some(&path), op).await.is_err() {
                return;
            }
            {
                let Ok(mut s) = tunnel.current(op) else {
                    return;
                };
                if !s.auth.logged_in {
                    if !ok && !s.auth.token_expired {
                        s.auth.error = Some(format!("{provider}账号登录未完成或已取消，请重试"));
                        tunnel.notify();
                    }
                    return;
                }
            }
            let _ = tunnel.launch(path, op).await;
        });
        Ok(())
    }

    async fn show(&self, path: &Path, op: u64, id: &str) -> Result<Option<Value>> {
        let out = self
            .output(path, op, &["show", id, "-j"], 15)
            .await?
            .check_auth()?;
        let t = out.json()["tunnel"].take();
        let anonymous = t["accessControl"].as_array().is_some_and(|list| {
            list.iter()
                .any(|ac| text(&ac["type"]).eq_ignore_ascii_case("anonymous"))
        });
        Ok(
            (out.ok && anonymous && t["tunnelId"] == id && has_dedicated_port(&t, self.port))
                .then_some(t),
        )
    }

    async fn ensure_persistent_devtunnel(
        &self,
        path: &Path,
        op: u64,
    ) -> Result<(String, Option<String>)> {
        let auth = self.current(op)?.auth.clone();
        let account = auth
            .account
            .ok_or_else(|| Error::bad("无法确认当前隧道账号"))?;
        let label = format!("agy-up-p{}", self.port);
        let saved = storage::read_json(&self.dir.join(TUNNEL))?.unwrap_or_default();
        let out = self
            .output(path, op, &["list", "-j"], 15)
            .await?
            .check_auth()?;
        let list = parse_tunnel_list(&out)?;
        // A public ID can be readable after an account switch. Only use IDs
        // enumerated for the current account, with an exact port-specific label.
        let mut candidates: Vec<_> = list
            .iter()
            .filter_map(|t| {
                let id = t["tunnelId"].as_str().filter(|s| !s.is_empty())?;
                if !t["labels"].as_array()?.iter().any(|v| *v == label) {
                    return None;
                }
                if saved["tunnelId"] == id
                    && (saved["account"] != account
                        || saved["provider"].as_str() != auth.provider.as_deref()
                        || saved["port"] != self.port)
                {
                    return None;
                }
                Some(id)
            })
            .collect();
        candidates.sort_by_key(|id| saved["tunnelId"] != **id);
        let mut found = None;
        for id in candidates {
            found = self.show(path, op, id).await?;
            if found.is_some() {
                break;
            }
        }
        let tunnel = if let Some(t) = found {
            t
        } else {
            let created = self
                .output(
                    path,
                    op,
                    &[
                        "create",
                        "--allow-anonymous",
                        "--expiration",
                        "30d",
                        "--host-header",
                        "unchanged",
                        "--origin-header",
                        "unchanged",
                        "-l",
                        &label,
                        "-j",
                    ],
                    20,
                )
                .await?
                .check_auth()?;
            let v = created.json();
            let id = v["tunnel"]["tunnelId"]
                .as_str()
                .filter(|id| created.ok && !id.is_empty())
                .ok_or_else(|| match created.error_detail() {
                    Some(detail) => Error::bad(format!("创建固定公网隧道失败：{detail}")),
                    None => Error::bad("创建固定公网隧道失败"),
                })?;
            let port = self
                .output(
                    path,
                    op,
                    &[
                        "port",
                        "create",
                        id,
                        "-p",
                        &self.port.to_string(),
                        "--protocol",
                        "http",
                        "--host-header",
                        "unchanged",
                        "--origin-header",
                        "unchanged",
                        "-j",
                    ],
                    20,
                )
                .await?
                .check_auth()?;
            if !port.ok {
                return Err(match port.error_detail() {
                    Some(detail) => Error::bad(format!("配置隧道端口失败：{detail}")),
                    None => Error::bad("配置隧道端口失败"),
                });
            }
            self.show(path, op, id)
                .await?
                .ok_or_else(|| Error::bad("无法确认隧道端口和请求头配置"))?
        };
        let id = text(&tunnel["tunnelId"]).to_owned();
        let uri = extract_devtunnel_public_url(text(&tunnel["ports"][0]["portUri"]), self.port);
        let s = self.current(op)?;
        if s.auth.account.as_deref() != Some(&account) || s.auth.provider != auth.provider {
            return Err(Error::conflict(CANCELLED));
        }
        storage::save_json(
            &self.dir.join(TUNNEL),
            &json!({"tunnelId":id,"account":account,"provider":auth.provider,"port":self.port}),
        )?;
        Ok((id, uri))
    }
    async fn watch_startup(&self, op: u64, mut stop: watch::Receiver<bool>) {
        if timeout(Duration::from_secs(45), stop.changed())
            .await
            .is_ok()
        {
            return;
        }
        if let Ok(mut s) = self.current(op) {
            if s.status == "starting" {
                s.reset();
                s.status = "error";
                s.error = Some("公网隧道启动超时，请重试".into());
                self.notify();
            }
        }
    }
    async fn launch(&self, path: PathBuf, op: u64) -> Result<()> {
        {
            let mut s = self.current(op)?;
            s.mode = "devtunnel";
            s.status = "starting";
            s.error = None;
            self.notify();
        }
        let (id, uri) = match self.ensure_persistent_devtunnel(&path, op).await {
            Ok(v) => v,
            Err(e) => return self.fail(op, e),
        };
        let s = self.current(op)?;
        let (mut child, job) = match ChildJob::spawn(&path, &["host", &id]) {
            Ok(pair) => pair,
            Err(e) => {
                drop(s);
                return self.fail(op, e.into());
            }
        };
        let mut stop = s.stop.subscribe();
        let watcher = self.clone();
        let cancel = stop.clone();
        tokio::spawn(async move { watcher.watch_startup(op, cancel).await });
        let tunnel = self.clone();
        tokio::spawn(async move {
            let _job = job;
            let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
            let mut stderr = BufReader::new(child.stderr.take().unwrap()).lines();
            let (mut out, mut err) = (true, true);
            let mut expired = false;
            while out || err {
                let line = tokio::select! {
                    _=stop.changed()=>return,
                    line=stdout.next_line(),if out=>{out=matches!(line,Ok(Some(_)));line},
                    line=stderr.next_line(),if err=>{err=matches!(line,Ok(Some(_)));line},
                };
                if let Ok(Some(line)) = line {
                    let Ok(mut s) = tunnel.current(op) else {
                        return;
                    };
                    let clean = crate::clip(line.trim(), 1024);
                    if clean.is_empty() {
                        continue;
                    }
                    let lower = clean.to_ascii_lowercase();
                    expired |= auth_rejected(&clean);
                    let url = extract_devtunnel_public_url(&clean, tunnel.port).or_else(|| {
                        uri.clone()
                            .filter(|_| lower.contains("ready to accept connections"))
                    });
                    if let Some(url) = url {
                        tunnel.mark_running(&mut s, url);
                    }
                }
            }
            let status = tokio::select! {_=stop.changed()=>return,status=child.wait()=>status};
            let Ok(mut s) = tunnel.current(op) else {
                return;
            };
            s.reset();
            if expired {
                s.auth = Auth::expired();
                s.error = Some(EXPIRED.into());
            } else if !status.as_ref().is_ok_and(|s| s.success()) {
                let code = status.ok().and_then(|v| v.code()).unwrap_or(-1);
                s.error = Some(format!("公网隧道已退出 (code={code})"));
            }
            if s.error.is_some() {
                s.status = "error";
            }
            tunnel.notify();
        });
        Ok(())
    }
}
