use crate::{job::ChildJob, Changes, Error, Result};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    net::{Ipv4Addr, TcpListener},
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::watch,
    time::{sleep, timeout},
};

#[derive(Clone)]
pub struct HubProcess {
    changes: Changes,
    inner: Arc<Mutex<Inner>>,
}

struct Inner {
    status: &'static str,
    port: Option<u16>,
    csrf_token: Option<String>,
    error: Option<String>,
    generation: u64,
    stop: watch::Sender<bool>,
}

fn free_loopback_port() -> Result<u16> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .map_err(|e| Error::new(500, format!("无法分配本地端口：{e}")))?;
    Ok(listener
        .local_addr()
        .map_err(|e| Error::new(500, format!("无法获取本地端口：{e}")))?
        .port())
}

fn discovery_file(port: u16) -> Option<PathBuf> {
    dirs::home_dir().map(|home| {
        home.join(".gemini")
            .join("antigravity-cli")
            .join("daemon")
            .join(format!("hub_{port}.json"))
    })
}

fn read_hub_csrf_token(port: u16, expected_pid: Option<u32>) -> Option<String> {
    let path = discovery_file(port)?;
    let raw = std::fs::read_to_string(path).ok()?;
    let data: Value = serde_json::from_str(&raw).ok()?;
    hub_csrf_token(&data, port, expected_pid)
}

fn hub_csrf_token(data: &Value, port: u16, expected_pid: Option<u32>) -> Option<String> {
    if data["httpPort"].as_u64() != Some(u64::from(port))
        || expected_pid.is_some_and(|pid| data["pid"].as_u64() != Some(u64::from(pid)))
    {
        return None;
    }
    data["csrfToken"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

async fn probe_ready(port: u16) -> bool {
    let Ok(Ok(mut stream)) = timeout(
        Duration::from_millis(800),
        TcpStream::connect((Ipv4Addr::LOCALHOST, port)),
    )
    .await
    else {
        return false;
    };
    let req = format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if timeout(Duration::from_millis(800), stream.write_all(req.as_bytes()))
        .await
        .is_err()
    {
        return false;
    }
    let mut buf = [0u8; 64];
    match timeout(Duration::from_millis(800), stream.read(&mut buf)).await {
        Ok(Ok(n)) if n >= 12 => {
            let head = String::from_utf8_lossy(&buf[..n]);
            head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
}

fn extract_error_line(stderr: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(stderr);
    text.lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| crate::clip(line, 200))
}

impl HubProcess {
    pub fn new(changes: Changes) -> Self {
        Self {
            changes,
            inner: Arc::new(Mutex::new(Inner {
                status: "stopped",
                port: None,
                csrf_token: None,
                error: None,
                generation: 0,
                stop: watch::channel(false).0,
            })),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap()
    }

    fn notify(&self) {
        self.changes.send_replace("hub");
    }

    pub fn target(&self) -> Option<(u16, Option<String>)> {
        let s = self.lock();
        (s.status == "running")
            .then_some(s.port)
            .flatten()
            .map(|p| (p, s.csrf_token.clone()))
    }

    pub fn snapshot(&self) -> Value {
        let s = self.lock();
        let url = s
            .port
            .filter(|_| s.status == "running")
            .map(|p| format!("http://127.0.0.1:{p}/"));
        json!({
            "status": s.status,
            "port": s.port,
            "url": url,
            "error": s.error,
        })
    }

    #[cfg(test)]
    pub(crate) fn set_mock_port(&self, port: Option<u16>) {
        let mut s = self.lock();
        s.port = port;
        s.csrf_token = port.map(|_| "mock-csrf-token".into());
        s.status = if port.is_some() { "running" } else { "stopped" };
        s.error = None;
    }

    pub fn stop(&self) {
        let mut s = self.lock();
        s.generation += 1;
        s.stop.send_replace(true);
        s.stop = watch::channel(false).0;
        s.status = "stopped";
        s.port = None;
        s.csrf_token = None;
        s.error = None;
        drop(s);
        self.notify();
    }

    fn readiness_timeout(&self, generation: u64) {
        let mut s = self.lock();
        if s.generation != generation || s.status != "starting" {
            return;
        }
        // Retire the exit handler before waking the supervisor to drop its ChildJob.
        s.generation += 1;
        s.stop.send_replace(true);
        s.status = "error";
        s.port = None;
        s.csrf_token = None;
        s.error = Some("agy --hub 启动超时，请确认已运行 agy login 且版本 >= 1.6.1".into());
        drop(s);
        self.notify();
    }

    pub fn start(&self, agy: Option<PathBuf>) -> Result<()> {
        let path = agy.ok_or_else(|| {
            let msg = "未在本机找到 agy.exe，请先安装并登录 Antigravity CLI";
            let mut s = self.lock();
            s.status = "error";
            s.port = None;
            s.csrf_token = None;
            s.error = Some(msg.into());
            drop(s);
            self.notify();
            Error::bad(msg)
        })?;
        let port = free_loopback_port()?;
        if let Some(stale) = discovery_file(port) {
            let _ = std::fs::remove_file(stale);
        }
        let port_str = port.to_string();
        let (mut child, job) = ChildJob::spawn(&path, &["--hub", "--hub-port", &port_str], None)
            .map_err(|e| {
                let msg = format!("启动 agy --hub 失败：{e}");
                let mut s = self.lock();
                s.status = "error";
                s.port = None;
                s.csrf_token = None;
                s.error = Some(msg.clone());
                drop(s);
                self.notify();
                Error::new(500, msg)
            })?;
        let child_pid = child.id();

        let (generation, mut stop) = {
            let mut s = self.lock();
            s.generation += 1;
            s.stop.send_replace(true);
            s.stop = watch::channel(false).0;
            s.status = "starting";
            s.port = Some(port);
            s.csrf_token = None;
            s.error = None;
            (s.generation, s.stop.subscribe())
        };
        self.notify();

        let hub = self.clone();
        let mut stdout = child.stdout.take();
        let mut stderr = child.stderr.take();
        tokio::spawn(async move {
            let _job = job;
            let stderr_buf = Arc::new(Mutex::new(VecDeque::<u8>::with_capacity(8192)));
            if let Some(mut out) = stdout.take() {
                tokio::spawn(async move {
                    let _ = tokio::io::copy(&mut out, &mut tokio::io::sink()).await;
                });
            }
            if let Some(mut err) = stderr.take() {
                let buf = stderr_buf.clone();
                tokio::spawn(async move {
                    let mut chunk = [0u8; 2048];
                    while let Ok(n) = err.read(&mut chunk).await {
                        if n == 0 {
                            break;
                        }
                        let mut guard = buf.lock().unwrap();
                        guard.extend(&chunk[..n]);
                        let overflow = guard.len().saturating_sub(8192);
                        if overflow > 0 {
                            guard.drain(..overflow);
                        }
                    }
                });
            }

            let readiness = hub.clone();
            let mut ready_stop = stop.clone();
            let probe = tokio::spawn(async move {
                let mut http_ready = false;
                for _ in 0..120 {
                    if *ready_stop.borrow() {
                        return;
                    }
                    if !http_ready {
                        http_ready = probe_ready(port).await;
                    }
                    if http_ready {
                        if let Some(csrf) = read_hub_csrf_token(port, child_pid) {
                            let changed = {
                                let mut s = readiness.lock();
                                if s.generation == generation && s.status == "starting" {
                                    s.status = "running";
                                    s.csrf_token = Some(csrf);
                                    s.error = None;
                                    true
                                } else {
                                    false
                                }
                            };
                            if changed {
                                readiness.notify();
                            }
                            return;
                        }
                    }
                    tokio::select! {
                        _ = ready_stop.changed() => return,
                        _ = sleep(Duration::from_millis(250)) => {}
                    }
                }
                readiness.readiness_timeout(generation);
            });

            let exit = tokio::select! {
                _ = stop.changed() => {
                    probe.abort();
                    return;
                }
                res = child.wait() => res,
            };
            probe.abort();
            let detail = {
                let mut guard = stderr_buf.lock().unwrap();
                extract_error_line(guard.make_contiguous())
            };
            let code = exit.ok().and_then(|s| s.code()).unwrap_or(-1);
            let msg = match detail {
                Some(line) => format!("agy --hub 已退出 ({code})：{line}"),
                None => format!("agy --hub 已退出 (code={code})"),
            };
            let changed = {
                let mut s = hub.lock();
                if s.generation == generation {
                    s.status = "error";
                    s.port = None;
                    s.csrf_token = None;
                    s.error = Some(msg);
                    true
                } else {
                    false
                }
            };
            if changed {
                hub.notify();
            }
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_requires_matching_numeric_pid_when_child_is_known() {
        let mut data = json!({"httpPort": 4321, "csrfToken": "token"});
        assert_eq!(hub_csrf_token(&data, 4321, None).as_deref(), Some("token"));
        assert_eq!(hub_csrf_token(&data, 4321, Some(42)), None);
        for pid in [json!("42"), json!(null), json!(43)] {
            data["pid"] = pid;
            assert_eq!(hub_csrf_token(&data, 4321, Some(42)), None);
        }
        data["pid"] = json!(42);
        assert_eq!(
            hub_csrf_token(&data, 4321, Some(42)).as_deref(),
            Some("token")
        );
    }

    #[test]
    fn timeout_stops_only_the_pending_job_and_retires_its_exit_handler() {
        let hub = HubProcess::new(watch::channel("state").0);
        let stop = {
            let mut s = hub.lock();
            s.generation = 2;
            s.status = "starting";
            s.port = Some(4321);
            s.stop.subscribe()
        };
        hub.readiness_timeout(1);
        assert!(!*stop.borrow());
        hub.readiness_timeout(2);
        assert!(*stop.borrow());
        let s = hub.lock();
        assert_ne!(s.generation, 2);
        assert_eq!(s.status, "error");
        assert_eq!(s.port, None);
        assert!(s.error.as_deref().unwrap().contains("启动超时"));
    }
}
