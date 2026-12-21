mod oauth;
mod types;
use crate::{
    attachments::{Attachment, Attachments},
    clip, id,
    job::ChildJob,
    now, storage, Changes, Error, Result,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot},
    time::{sleep, timeout},
};
use types::*;

const PROJECTS: &str = "agy-desk-projects.json";
const ARCHIVED: &str = "agy-desk-archived.json";
const DELETED: &str = "agy-desk-deleted.json";
const SETTINGS: &str = "agy-desk-settings.json";

pub(crate) fn session_key(id: &str) -> String {
    uuid::Uuid::parse_str(id).map_or_else(|_| id.to_owned(), |uuid| uuid.to_string())
}

#[derive(Clone)]
pub struct Hub(Arc<Mutex<Inner>>);
pub enum Change {
    Connect(Option<PathBuf>, String),
    New(String),
    Load {
        session: String,
        cwd: String,
        title: String,
    },
    Config {
        session: String,
        config: String,
        value: String,
    },
}
struct Queued {
    id: String,
    text: String,
    files: Vec<Attachment>,
    created: i64,
}
struct Turn {
    id: String,
    files: Vec<Attachment>,
    cancelling: bool,
    dispatched: bool,
}
struct Permission {
    rpc_id: Value,
    summary: Value,
}
struct Rpc {
    tx: mpsc::UnboundedSender<Value>,
    pending: HashMap<u64, oneshot::Sender<Result<Value>>>,
    seq: u64,
    task: Option<tokio::task::AbortHandle>,
}
struct Ticket {
    id: u64,
    generation: u64,
    reply: oneshot::Receiver<Result<Value>>,
}
struct Replay {
    request: u64,
    session: Option<String>,
    cwd: String,
    stage: SessionBuffer,
    pending: Option<Vec<Value>>,
}
struct Inner {
    changes: Changes,
    attachments: Attachments,
    dir: PathBuf,
    default_cwd: String,
    cwd: String,
    branch: Option<String>,
    projects: Vec<String>,
    app_projects: Vec<String>,
    archived: HashSet<String>,
    deleted: HashSet<String>,
    default_policy: String,
    policy: String,
    status: &'static str,
    error: Option<String>,
    caps: Value,
    tier: Value,
    account: Value,
    session: Option<String>,
    sessions: Vec<Value>,
    history: SessionBuffer,
    replay: Option<Replay>,
    transitioning: bool,
    generation: u64,
    list_seq: u64,
    rpc: Option<Rpc>,
    turn: Option<Turn>,
    queue: VecDeque<Queued>,
    permissions: Vec<Permission>,
}

impl Hub {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0.lock().unwrap()
    }
    pub fn new(
        dir: PathBuf,
        default_cwd: String,
        attachments: Attachments,
        changes: Changes,
    ) -> Result<Self> {
        let default_cwd = normalized(&default_cwd);
        let mut seen = HashSet::new();
        let read_strings = |name: &str| -> Result<Vec<String>> {
            let Some(value) = storage::read_json(&dir.join(name))? else {
                return Ok(vec![]);
            };
            serde_json::from_value::<Vec<String>>(value)
                .map_err(|_| Error::bad(format!("配置格式无效：{name}")))
        };
        let projects: Vec<_> = read_strings(PROJECTS)?
            .iter()
            .filter(|p| !p.is_empty())
            .map(|p| normalized(p))
            .filter(|p| Path::new(p).is_dir() && seen.insert(key(p)))
            .collect();
        let initial_cwd = if !default_cwd.is_empty() && Path::new(&default_cwd).is_dir() {
            default_cwd.clone()
        } else {
            projects.first().unwrap_or(&default_cwd).clone()
        };
        let archived = read_strings(ARCHIVED)?
            .iter()
            .map(|id| session_key(id))
            .collect();
        let deleted = read_strings(DELETED)?
            .iter()
            .map(|id| session_key(id))
            .collect();
        let settings = storage::read_json(&dir.join(SETTINGS))?;
        let policy = match settings
            .as_ref()
            .map(|v| v["defaultApprovalPolicy"].as_str())
        {
            None | Some(Some("ask")) => "ask",
            Some(Some("turbo")) => "turbo",
            _ => return Err(Error::bad("默认审批配置无效")),
        };
        let account = oauth::profile(&dir);
        let branch = crate::discovery::git_branch(Path::new(&initial_cwd));
        Ok(Self(Arc::new(Mutex::new(Inner {
            changes,
            attachments,
            dir,
            default_cwd: initial_cwd.clone(),
            cwd: initial_cwd,
            branch,
            projects,
            app_projects: vec![],
            archived,
            deleted,
            default_policy: policy.into(),
            policy: policy.into(),
            status: "disconnected",
            error: None,
            caps: Value::Null,
            tier: Value::Null,
            account,
            session: None,
            sessions: vec![],
            history: SessionBuffer {
                title: "新对话".into(),
                ..Default::default()
            },
            replay: None,
            transitioning: false,
            generation: 0,
            list_seq: 0,
            rpc: None,
            turn: None,
            queue: VecDeque::new(),
            permissions: vec![],
        }))))
    }
    pub fn snapshot(&self) -> Value {
        self.lock().snapshot()
    }
    pub fn desktop_snapshot(&self) -> Value {
        let s = self.lock();
        let pending: Vec<_> = s.permissions.iter().map(|p| &p.summary).collect();
        json!({"status":s.status,"error":s.error,"account":s.account,"tier":s.tier,
            "cwd":s.cwd,"pendingPermissions":pending})
    }
    pub fn refresh_account(&self) {
        let (dir, cwd, generation) = {
            let s = self.lock();
            (s.dir.clone(), s.cwd.clone(), s.generation)
        };
        let account = oauth::profile(&dir);
        let branch = crate::discovery::git_branch(Path::new(&cwd));
        let mut s = self.lock();
        if generation == s.generation {
            let mut changed = false;
            if s.account != account {
                s.account = account;
                changed = true;
            }
            if s.cwd == cwd && s.branch != branch {
                s.branch = branch;
                changed = true;
            }
            if changed {
                s.notify("account");
            }
        }
    }
    pub fn sync_projects(&self, dirs: Vec<String>) {
        let mut seen = HashSet::new();
        let dirs: Vec<_> = dirs
            .into_iter()
            .map(|dir| normalized(&dir))
            .filter(|p| !p.is_empty() && seen.insert(key(p)) && Path::new(p).is_dir())
            .collect();
        let mut s = self.lock();
        if s.app_projects == dirs {
            return;
        }
        s.app_projects = dirs;
        if let Some(preferred) = s
            .app_projects
            .first()
            .or_else(|| s.projects.first())
            .cloned()
            .or_else(|| dirs::home_dir().map(|p| p.to_string_lossy().into_owned()))
        {
            s.default_cwd = preferred.clone();
            if s.session.is_none() && !s.transitioning && s.cwd != preferred {
                s.cwd = preferred;
                s.branch = None;
            }
        }
        s.notify("projects_changed");
    }
    pub fn connected(&self) -> bool {
        self.lock().status == "connected"
    }
    pub fn session(&self) -> String {
        self.lock().session.clone().unwrap_or_default()
    }
    pub fn upload_generation(&self, session: &str) -> Result<u64> {
        let s = self.lock();
        if session.is_empty() || s.session.as_deref() != Some(session) || s.transitioning {
            return Err(Error::conflict("会话已切换，请重新上传"));
        }
        Ok(s.generation)
    }
    pub fn disconnect(&self) -> Result<()> {
        let mut s = self.lock();
        if s.transitioning {
            return Err(Error::conflict("会话正在切换，请稍后再试"));
        }
        s.cleanup(None);
        Ok(())
    }
    pub fn shutdown(&self) {
        self.lock().cleanup(None)
    }
    pub fn project(&self, path: &str, add: bool) -> Result<()> {
        let mut s = self.lock();
        if add {
            let cwd = s.resolve(path)?;
            s.pin(&cwd)?;
        } else {
            let remove = key(&normalized(path));
            let mut projects = s.projects.clone();
            projects.retain(|p| key(p) != remove);
            storage::save_json(&s.dir.join(PROJECTS), &json!(projects))?;
            s.projects = projects;
        }
        s.notify("projects_changed");
        Ok(())
    }
    pub fn archive(&self, session: &str, archived: bool) -> Result<()> {
        if session.is_empty() {
            return Err(Error::bad("无效的会话 ID"));
        }
        let mut s = self.lock();
        let session = session_key(session);
        if s.transitioning || s.deleted.contains(&session) {
            return Err(Error::conflict("会话正在切换或已删除"));
        }
        if archived
            && s.turn.is_some()
            && s.session
                .as_deref()
                .is_some_and(|id| session_key(id) == session)
        {
            return Err(Error::conflict("正在运行的会话暂不可归档"));
        }
        let mut ids = s.archived.clone();
        if archived {
            ids.insert(session);
        } else {
            ids.remove(&session);
        }
        storage::save_json(&s.dir.join(ARCHIVED), &json!(ids))?;
        s.archived = ids;
        s.notify("sessions");
        Ok(())
    }
    pub async fn delete_session(&self, session: &str) -> Result<()> {
        let session = uuid::Uuid::parse_str(session)
            .map_err(|_| Error::bad("无效的会话 ID"))?
            .to_string();
        let (dir, attachments) = {
            let mut s = self.lock();
            if s.transitioning {
                return Err(Error::conflict("正在切换会话，请稍候"));
            }
            if s.turn.is_some()
                && s.session
                    .as_deref()
                    .is_some_and(|id| session_key(id) == session)
            {
                return Err(Error::conflict("正在运行的会话暂不可删除"));
            }
            s.transitioning = true;
            (s.dir.clone(), s.attachments.clone())
        };
        // The teardown must finish even if the HTTP client disconnects.
        let hub = self.clone();
        tokio::task::spawn_blocking(move || {
            let result = remove_session_files(&dir, &session)
                .map_err(Error::from)
                .and_then(|()| attachments.revoke_session(&session));
            let mut s = hub.lock();
            s.transitioning = false;
            result?;
            let mut archived = s.archived.clone();
            archived.retain(|id| session_key(id) != session);
            if archived != s.archived {
                storage::save_json(&s.dir.join(ARCHIVED), &json!(archived))?;
                s.archived = archived;
            }
            let mut deleted = s.deleted.clone();
            deleted.retain(|id| session_key(id) != session);
            deleted.insert(session.clone());
            storage::save_json(&s.dir.join(DELETED), &json!(deleted))?;
            s.deleted = deleted;
            s.sessions
                .retain(|v| session_key(string(&v["sessionId"], "")) != session);
            if s.session
                .as_deref()
                .is_some_and(|id| session_key(id) == session)
            {
                s.session = None;
                s.policy = s.default_policy.clone();
                s.history = SessionBuffer {
                    title: "新对话".into(),
                    ..Default::default()
                };
            }
            s.notify("sessions");
            Ok(())
        })
        .await
        .map_err(|_| {
            self.lock().transitioning = false;
            Error::new(500, "删除会话失败")
        })?
    }
    pub fn policy(&self, policy: &str, persist: bool) -> Result<()> {
        if !matches!(policy, "ask" | "turbo") {
            return Err(Error::bad("无效的授权模式"));
        }
        let mut s = self.lock();
        if persist {
            storage::save_json(
                &s.dir.join(SETTINGS),
                &json!({"defaultApprovalPolicy":policy}),
            )?;
            s.default_policy = policy.into();
            s.notify("config_changed");
            return Ok(());
        }
        if s.session.is_none() || s.transitioning {
            return Err(Error::conflict("请先连接并等待会话切换完成"));
        }
        s.policy = policy.into();
        if policy == "turbo" {
            for i in (0..s.permissions.len()).rev() {
                if let Some(option) =
                    allow_once(&s.permissions[i].summary["options"]).map(str::to_owned)
                {
                    let p = s.permissions.remove(i);
                    s.respond(p.rpc_id, Some(&option));
                }
            }
        }
        s.notify("config_changed");
        Ok(())
    }
    pub fn resolve_permission(&self, id: &str, option: Option<&str>) -> Result<()> {
        let mut s = self.lock();
        let i = s
            .permissions
            .iter()
            .position(|p| p.summary["id"] == id)
            .ok_or_else(|| Error::new(404, "审批已失效"))?;
        if let Some(option) = option {
            if !s.permissions[i].summary["options"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["optionId"] == option)
            {
                return Err(Error::bad("无效的审批选项"));
            }
        }
        let p = s.permissions.remove(i);
        s.respond(p.rpc_id, option);
        s.notify("permission_resolved");
        Ok(())
    }
}

impl Inner {
    fn notify(&self, kind: &'static str) {
        self.changes.send_replace(kind);
    }
    fn resolve(&self, requested: &str) -> Result<String> {
        let path = if requested.is_empty() && self.rpc.is_none() {
            self.default_cwd.clone()
        } else if requested.is_empty() {
            self.cwd.clone()
        } else {
            normalized(requested)
        };
        if Path::new(&path).is_dir() {
            Ok(path)
        } else if requested.is_empty() {
            Ok(self.default_cwd.clone())
        } else {
            Err(Error::bad(format!("工作目录不存在：{requested}")))
        }
    }
    fn pin(&mut self, path: &str) -> Result<()> {
        if !self
            .projects
            .iter()
            .chain(&self.app_projects)
            .any(|p| key(p) == key(path))
        {
            let mut projects = self.projects.clone();
            projects.insert(0, path.into());
            storage::save_json(&self.dir.join(PROJECTS), &json!(projects))?;
            self.projects = projects;
        }
        Ok(())
    }
    fn snapshot(&self) -> Value {
        let active = key(&self.cwd);
        let mut groups = HashMap::new();
        let mut archived = Vec::new();
        let group = |cwd: &str, pinned: bool| json!({"cwd":cwd,"name":label(cwd),"pinned":pinned,"active":key(cwd)==active,"sessions":[]});
        let app_order: HashMap<_, _> = self
            .app_projects
            .iter()
            .enumerate()
            .map(|(index, path)| (key(path), index))
            .collect();
        for path in self
            .projects
            .iter()
            .chain(&self.app_projects)
            .chain([&self.cwd])
        {
            groups.insert(key(path), group(path, true));
        }
        for item in &self.sessions {
            let sid = session_key(string(&item["sessionId"], ""));
            if self.deleted.contains(&sid) {
                continue;
            }
            let cwd = string(&item["cwd"], &self.cwd);
            let k = key(cwd);
            if self.archived.contains(&sid) {
                let mut a = item.clone();
                a["projectName"] = label(cwd).into();
                archived.push(a);
            } else {
                groups.entry(k).or_insert_with(|| group(cwd, false))["sessions"]
                    .as_array_mut()
                    .unwrap()
                    .push(item.clone());
            }
        }
        if let Some(session) = self
            .session
            .as_ref()
            .filter(|s| !self.archived.contains(&session_key(s)))
        {
            let list = groups.get_mut(&active).unwrap()["sessions"]
                .as_array_mut()
                .unwrap();
            if !list
                .iter()
                .any(|v| session_key(string(&v["sessionId"], "")) == session_key(session))
            {
                list.insert(
                    0,
                    json!({
                        "sessionId": session, "title": self.history.title,
                        "cwd": self.cwd, "updatedAt": chrono::Utc::now().to_rfc3339(),
                    }),
                );
            }
        }
        let mut projects: Vec<_> = groups.into_values().collect();
        let rank = |p: &Value| {
            app_order
                .get(&key(string(&p["cwd"], "")))
                .copied()
                .unwrap_or(usize::MAX)
        };
        projects.sort_by(|a, b| {
            b["active"]
                .as_bool()
                .cmp(&a["active"].as_bool())
                .then_with(|| rank(a).cmp(&rank(b)))
                .then_with(|| {
                    b["sessions"][0]["updatedAt"]
                        .as_str()
                        .cmp(&a["sessions"][0]["updatedAt"].as_str())
                })
                .then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
        });
        archived.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
        let queued: Vec<_> = self.queue.iter().map(|q| {
            json!({"id": q.id, "text": clip(&q.text, 240), "createdAt": q.created, "attachments": q.files})
        }).collect();
        let pending: Vec<_> = self.permissions.iter().map(|p| &p.summary).collect();
        let pc = &self.caps["promptCapabilities"];
        json!({"status":self.status,"error":self.error,
            "account":self.account,"tier":self.tier,
            "sessionId":self.session,"activeTurnId":self.turn.as_ref().map(|t|&t.id),
            "sessionTitle":self.history.title,"cwd":self.cwd,"branch":self.branch,"configOptions":self.history.options,
            "promptCapabilities":{"image":pc["image"]==true,"audio":pc["audio"]==true,"embeddedContext":pc["embeddedContext"]==true},
            "approvalPolicy":self.policy,"defaultApprovalPolicy":self.default_policy,
            "queuedPrompts":queued,"projects":projects,"archivedSessions":archived,
            "messages":self.history.messages,"pendingPermissions":pending})
    }

    fn begin_rpc(&mut self, method: &str, params: Value) -> Result<Ticket> {
        let rpc = self
            .rpc
            .as_mut()
            .ok_or_else(|| Error::conflict("连接已失效"))?;
        rpc.seq += 1;
        let id = rpc.seq;
        let (tx, reply) = oneshot::channel();
        rpc.tx
            .send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .map_err(|_| Error::conflict("连接已失效"))?;
        rpc.pending.insert(id, tx);
        Ok(Ticket {
            id,
            generation: self.generation,
            reply,
        })
    }
    fn send(&self, v: Value) -> bool {
        self.rpc.as_ref().is_some_and(|r| r.tx.send(v).is_ok())
    }
    fn respond(&self, rpc_id: Value, choice: Option<&str>) {
        let outcome = match choice {
            Some(option) => json!({"outcome":"selected","optionId":option}),
            None => json!({"outcome":"cancelled"}),
        };
        self.send(json!({"jsonrpc":"2.0","id":rpc_id,"result":{"outcome":outcome}}));
    }
    fn clear_permissions(&mut self) {
        for p in std::mem::take(&mut self.permissions) {
            self.respond(p.rpc_id, None);
        }
    }
    fn clear_queue(&mut self) {
        for q in self.queue.drain(..) {
            self.attachments.lock().release(&q.files, false);
        }
    }
    fn cleanup(&mut self, err: Option<String>) {
        self.generation += 1;
        self.list_seq += 1;
        if let Some(turn) = self.turn.take() {
            self.attachments
                .lock()
                .release(&turn.files, turn.dispatched)
        }
        if let Some(session) = &self.session {
            self.attachments.lock().clear_drafts(session);
        }
        self.clear_queue();
        self.clear_permissions();
        if let Some(task) = self.rpc.take().and_then(|r| r.task) {
            task.abort();
        }
        self.session = None;
        self.policy.clone_from(&self.default_policy);
        self.replay = None;
        self.sessions.clear();
        self.history = SessionBuffer {
            title: "新对话".into(),
            ..Default::default()
        };
        self.caps = Value::Null;
        self.tier = Value::Null;
        self.status = if err.is_some() {
            "error"
        } else {
            "disconnected"
        };
        self.error = err;
        self.notify("disconnected");
    }
}

impl Hub {
    // Keep reading notifications (especially permission requests) while a
    // large attachment is still draining to the agent's stdin.
    async fn exchange(
        &self,
        generation: u64,
        mut input: impl tokio::io::AsyncWrite + Unpin,
        output: impl tokio::io::AsyncRead + Unpin,
        mut rx: mpsc::UnboundedReceiver<Value>,
    ) -> String {
        let write = async {
            while let Some(v) = rx.recv().await {
                let mut bytes = serde_json::to_vec(&v).unwrap();
                bytes.push(b'\n');
                if input.write_all(&bytes).await.is_err() {
                    break;
                }
            }
        };
        let read = async {
            let mut lines = BufReader::new(output).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(packet) = serde_json::from_str::<Value>(&line) {
                    if packet["method"] == "session/update" {
                        let hub = self.clone();
                        // Keep ordered updates, including local image I/O, off the runtime.
                        if tokio::task::spawn_blocking(move || hub.receive(generation, packet))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    } else {
                        self.receive(generation, packet);
                    }
                }
            }
        };
        tokio::select! {
            _ = read => "ACP 连接已关闭".into(),
            _ = write => "ACP 写入失败".into(),
        }
    }

    fn spawn_agent(&self, s: &mut Inner, path: &Path, cwd: &str) -> Result<()> {
        let (mut child, job) =
            ChildJob::spawn(path, &["acp", "--app-data-dir", "agy-desk"], Some(cwd))?;
        let input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let (tx, rx) = mpsc::unbounded_channel::<Value>();
        let generation = s.generation;
        let hub = self.clone();
        let task = tokio::spawn(async move {
            let _job = job;
            let drain = async {
                let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
                std::future::pending::<()>().await;
            };
            let msg = tokio::select! {
                error = hub.exchange(generation, input, output, rx) => error,
                _=drain=>unreachable!(),
                code=child.wait()=>format!("agy 进程已退出 (code={})",code.ok().and_then(|v|v.code()).unwrap_or(-1)),
            };
            let mut state = hub.lock();
            if state.generation == generation {
                state.cleanup(Some(msg));
            }
        });
        s.rpc = Some(Rpc {
            tx,
            pending: HashMap::new(),
            seq: 0,
            task: Some(task.abort_handle()),
        });
        Ok(())
    }
    fn receive(&self, generation: u64, mut packet: Value) {
        let mut s = self.lock();
        if packet["jsonrpc"] != "2.0" || s.generation != generation || s.rpc.is_none() {
            return;
        }
        let params = &packet["params"];
        let rpc_id = packet["id"].clone();
        match packet["method"].as_str() {
            Some("session/update") => {
                let Some(session) = params["sessionId"].as_str().map(session_key) else {
                    return;
                };
                let u = &params["update"];
                let replay = s.replay.as_ref().map(|r| r.request);
                let turn = s.turn.as_ref().map(|t| t.id.clone());
                let (cwd, markdown) = if let Some(r) = &mut s.replay {
                    if r.session.as_ref() != Some(&session) {
                        return;
                    }
                    if let Some(pending) = &mut r.pending {
                        pending.push(packet["params"]["update"].take());
                        return;
                    }
                    (r.cwd.clone(), None)
                } else if s.session.as_ref() == Some(&session) {
                    (s.cwd.clone(), s.history.markdown_snapshot(u))
                } else {
                    return;
                };
                let scope = s.attachments.scope(Path::new(&cwd), &s.dir, &session);
                drop(s);
                let prepared = if replay.is_some()
                    || turn.is_some() && u["sessionUpdate"] != "user_message_chunk"
                {
                    PreparedMedia::prepare(u, &scope, markdown)
                } else {
                    PreparedMedia::default()
                };
                let mut s = self.lock();
                if s.generation != generation || s.rpc.is_none() {
                    return;
                }
                if let Some(request) = replay {
                    if let Some(r) = s
                        .replay
                        .as_mut()
                        .filter(|r| r.request == request && r.session.as_ref() == Some(&session))
                    {
                        if let Some(pending) = &mut r.pending {
                            pending.push(packet["params"]["update"].take());
                        } else {
                            r.stage.apply_update(u, true, false, prepared);
                        }
                    }
                } else if s.replay.is_none()
                    && s.session.as_ref() == Some(&session)
                    && s.turn.as_ref().map(|t| &t.id) == turn.as_ref()
                {
                    if let Some(kind) = s.history.apply_update(u, false, turn.is_some(), prepared) {
                        s.notify(kind);
                    }
                }
            }
            Some("session/request_permission") if !rpc_id.is_null() => {
                if s.turn.as_ref().is_none_or(|t| t.cancelling)
                    || params["sessionId"].as_str() != s.session.as_deref()
                    || s.permissions.len() >= 16
                {
                    s.respond(rpc_id, None);
                    return;
                }
                let options = Value::Array(
                    params["options"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|o| {
                            o["optionId"]
                                .as_str()
                                .is_some_and(|id| !id.trim().is_empty())
                        })
                        .map(
                            |o| json!({"optionId":o["optionId"],"name":o["name"],"kind":o["kind"]}),
                        )
                        .collect(),
                );
                if options.as_array().is_none_or(Vec::is_empty) {
                    s.respond(rpc_id, None);
                    return;
                }
                if s.policy == "turbo" {
                    if let Some(choice) = allow_once(&options) {
                        s.respond(rpc_id, Some(choice));
                        return;
                    }
                }
                let tc = &params["toolCall"];
                let id = id();
                let summary = json!({"id":id,"sessionId":s.session,"title":string(&tc["title"],"需要确认操作权限"),
                    "kind":string(&tc["kind"],"other"),"rawInput":(!tc["rawInput"].is_null()).then(||preview(&tc["rawInput"],8000)),
                    "options":options,"createdAt":now()});
                s.permissions.push(Permission { rpc_id, summary });
                s.notify("permission_requested");
                let weak = Arc::downgrade(&self.0);
                tokio::spawn(async move {
                    sleep(Duration::from_secs(300)).await;
                    if let Some(hub) = weak.upgrade() {
                        let _ = Hub(hub).resolve_permission(&id, None);
                    }
                });
            }
            Some("$/cancel_request") => {
                if let Some(i) = s
                    .permissions
                    .iter()
                    .position(|p| p.rpc_id == params["requestId"])
                {
                    let p = s.permissions.remove(i);
                    s.respond(p.rpc_id, None);
                    s.notify("permission_resolved");
                }
            }
            Some(_) => {
                if !rpc_id.is_null() {
                    s.send(json!({"jsonrpc":"2.0","id":rpc_id,"error":{"code":-32601,"message":"Method not found"}}));
                }
            }
            None => {
                if let Some(tx) = rpc_id
                    .as_u64()
                    .and_then(|id| s.rpc.as_mut()?.pending.remove(&id))
                {
                    let result = if !packet["error"].is_null() {
                        Err(Error::bad(string(
                            &packet["error"]["message"],
                            "ACP 请求失败",
                        )))
                    } else if packet.get("result").is_none() {
                        Err(Error::bad("无效的 ACP 响应"))
                    } else {
                        Ok(packet["result"].take())
                    };
                    // Buffer before waking transition(), including the first
                    // notification immediately after a session/new reply.
                    if let (Ok(reply), Some(r)) =
                        (&result, s.replay.as_mut().filter(|r| rpc_id == r.request))
                    {
                        if r.session.is_none() {
                            r.session = reply["sessionId"].as_str().map(session_key);
                        }
                        r.pending = Some(Vec::new());
                    }
                    let _ = tx.send(result);
                }
            }
        }
    }
    async fn wait(&self, ticket: Ticket, seconds: u64) -> Result<Value> {
        let result = timeout(Duration::from_secs(seconds), ticket.reply).await;
        let mut s = self.lock();
        if ticket.generation != s.generation || s.rpc.is_none() {
            return Err(Error::conflict("连接已失效"));
        }
        match result {
            Ok(reply) => reply.map_err(|_| Error::conflict("连接已失效"))?,
            Err(_) => {
                s.rpc.as_mut().unwrap().pending.remove(&ticket.id);
                s.send(json!({"jsonrpc":"2.0","method":"$/cancel_request","params":{"requestId":ticket.id}}));
                let mut e = Error::new(504, "ACP 请求超时");
                e.code = Some("ACP_TIMEOUT");
                Err(e)
            }
        }
    }

    // Keep the transition alive even if a browser closes while awaiting the reply.
    pub async fn change(&self, op: Change) -> Result<()> {
        let hub = self.clone();
        tokio::spawn(async move {
            let (generation, connecting) = {
                let mut s = hub.lock();
                if s.transitioning {
                    return Err(Error::conflict("会话正在切换，请稍后再试"));
                }
                let connecting = matches!(op, Change::Connect(..));
                if connecting {
                    if s.rpc.is_some() {
                        return Err(Error::conflict("已有连接"));
                    }
                    s.generation += 1;
                } else if s.rpc.is_none()
                    || (matches!(op, Change::Config { .. }) && s.session.is_none())
                    || s.turn.is_some()
                    || s.status != "connected"
                {
                    return Err(Error::conflict("请先连接并等待当前操作结束"));
                }
                if let Change::Load { session, .. } = &op {
                    let target = session_key(session);
                    if s.deleted.contains(&target) {
                        return Err(Error::conflict("会话已删除"));
                    }
                }
                s.transitioning = true;
                (s.generation, connecting)
            };
            let result = hub.transition(op, generation).await;
            let mut s = hub.lock();
            if let Err(e) = &result {
                if connecting && generation == s.generation && s.status == "connecting" {
                    s.cleanup(Some(format!("连接 agy acp 失败: {}", e.message)));
                }
            }
            s.transitioning = false;
            s.replay = None;
            result
        })
        .await
        .map_err(|_| Error::bad("会话切换失败"))?
    }

    async fn transition(&self, op: Change, generation: u64) -> Result<()> {
        let mut init = None;
        let mut load_id = None;
        let mut title = String::from("新对话");
        let mut method = "session/new";
        let cwd = match op {
            Change::Connect(path, cwd) => {
                let path = path.ok_or_else(|| {
                    Error::bad("未在本机找到 agy.exe，请先安装并登录 Antigravity CLI")
                })?;
                let (cwd, ticket) = {
                    let mut s = self.lock();
                    let cwd = s.resolve(&cwd)?;
                    oauth::sync(&s.dir)?;
                    s.account = oauth::profile(&s.dir);
                    s.status = "connecting";
                    s.error = None;
                    s.notify("state");
                    self.spawn_agent(&mut s, &path, &cwd)?;
                    let ticket = s.begin_rpc(
                        "initialize",
                        json!({
                            "protocolVersion": 1,
                            "clientCapabilities": {},
                            "clientInfo": {"name": "agy-desk", "version": env!("CARGO_PKG_VERSION")}
                        }),
                    )?;
                    (cwd, ticket)
                };
                init = Some(self.wait(ticket, 30).await?);
                cwd
            }
            Change::Config {
                session,
                config,
                value,
            } => {
                let ticket = {
                    let mut s = self.lock();
                    if s.session.as_deref() != Some(session.as_str()) {
                        return Err(Error::conflict("会话已切换，请重新选择配置"));
                    }
                    if !s.history.options.iter().any(|c| {
                        c["id"] == config
                            && c["options"]
                                .as_array()
                                .is_some_and(|a| a.iter().any(|o| o["value"] == value))
                    }) {
                        return Err(Error::bad("无效的配置选项"));
                    }
                    let params = json!({"sessionId":s.session,"configId":config,"value":value});
                    s.begin_rpc("session/set_config_option", params)?
                };
                let reply = self.wait(ticket, 30).await?;
                let mut s = self.lock();
                if s.generation != generation {
                    return Err(Error::conflict("连接已失效"));
                }
                if reply["configOptions"].is_array() {
                    s.history.options = normalize_options(&reply["configOptions"])
                } else if let Some(opt) = s.history.options.iter_mut().find(|o| o["id"] == config) {
                    opt["currentValue"] = value.into();
                }
                s.notify("config_changed");
                return Ok(());
            }
            Change::New(cwd) => self.lock().resolve(&cwd)?,
            Change::Load {
                session,
                cwd,
                title: requested,
            } => {
                if session.is_empty() {
                    return Err(Error::bad("无效的会话 ID"));
                }
                let session = session_key(&session);
                let s = self.lock();
                let cwd = s.resolve(&cwd)?;
                title = if !requested.is_empty() {
                    requested
                } else {
                    s.sessions
                        .iter()
                        .find(|v| v["sessionId"] == session)
                        .and_then(|v| v["title"].as_str())
                        .map(str::to_owned)
                        .unwrap_or_else(|| clip(&session, 12))
                };
                load_id = Some(session);
                method = "session/load";
                cwd
            }
        };
        let mut params = json!({"cwd":cwd,"mcpServers":[]});
        if let Some(session) = &load_id {
            params["sessionId"] = session.clone().into();
        }
        let ticket = {
            let mut s = self.lock();
            let ticket = s.begin_rpc(method, params)?;
            s.replay = Some(Replay {
                request: ticket.id,
                session: load_id.clone(),
                cwd: cwd.clone(),
                stage: SessionBuffer::default(),
                pending: None,
            });
            ticket
        };
        let reply = self.wait(ticket, 30).await?;
        let session = load_id
            .or_else(|| {
                reply["sessionId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(session_key)
            })
            .ok_or_else(|| Error::bad("无效的会话 ID"))?;
        let (mut stage, dir, media) = {
            let mut s = self.lock();
            if s.generation != generation {
                return Err(Error::conflict("连接已失效"));
            }
            if let Some(init) = init {
                s.caps = init["agentCapabilities"].clone();
            }
            let stage = std::mem::take(&mut s.replay.as_mut().unwrap().stage);
            let media = s.attachments.scope(Path::new(&cwd), &s.dir, &session);
            (stage, s.dir.clone(), media)
        };
        if stage.title.is_empty() {
            stage.title = title;
        }
        if reply["configOptions"].is_array() {
            stage.options = normalize_options(&reply["configOptions"]);
        }
        let is_load = method == "session/load";
        let hub = self.clone();
        tokio::task::spawn_blocking(move || {
            let branch = crate::discovery::git_branch(Path::new(&cwd));
            let mut hydrate = is_load;
            let mut s = loop {
                if hydrate {
                    stage.hydrate_replayed_user_media(&dir, &session, &media);
                }
                for msg in &mut stage.messages {
                    msg.finish_media(&media);
                }
                stage.trim_history();
                let mut s = hub.lock();
                if s.generation != generation {
                    return Err(Error::conflict("连接已失效"));
                }
                let pending = std::mem::take(s.replay.as_mut().unwrap().pending.as_mut().unwrap());
                if pending.is_empty() {
                    break s;
                }
                drop(s);
                let updates: Vec<_> = pending
                    .into_iter()
                    .map(|update| {
                        let prepared = PreparedMedia::prepare(&update, &media, None);
                        (update, prepared)
                    })
                    .collect();
                let s = hub.lock();
                if s.generation != generation {
                    return Err(Error::conflict("连接已失效"));
                }
                hydrate = false;
                for (update, prepared) in updates {
                    hydrate |= is_load && update["sessionUpdate"] == "user_message_chunk";
                    stage.apply_update(&update, true, false, prepared);
                }
            };
            s.replay = None;
            s.tier = reply["_meta"]["antigravity"]["tier"].clone();
            let pin_error = s.pin(&cwd).err();
            s.policy = s.default_policy.clone();
            s.clear_queue();
            if let Some(old) = s.session.as_ref().filter(|p| **p != session) {
                s.attachments.lock().clear_drafts(old);
            }
            s.history = stage;
            s.cwd = cwd;
            s.branch = branch;
            s.session = Some(session);
            s.status = "connected";
            s.error = pin_error.map(|err| format!("已切换会话，但项目目录保存失败：{err}"));
            s.notify("session_changed");
            hub.refresh(&mut s);
            Ok(())
        })
        .await
        .map_err(|_| Error::new(500, "加载会话媒体失败"))?
    }

    fn refresh(&self, s: &mut Inner) {
        s.list_seq += 1;
        let seq = s.list_seq;
        let cwd = s.cwd.clone();
        let hub = self.clone();
        tokio::spawn(async move {
            let mut seen = HashSet::new();
            let mut sessions = Vec::new();
            let mut cursor = String::new();
            for _ in 0..20 {
                let mut params = json!({"cwd":cwd});
                if !cursor.is_empty() {
                    params["cursor"] = cursor.clone().into();
                }
                let ticket = {
                    let mut s = hub.lock();
                    if s.list_seq != seq {
                        return;
                    }
                    let Ok(ticket) = s.begin_rpc("session/list", params) else {
                        return;
                    };
                    ticket
                };
                let Ok(reply) = hub.wait(ticket, 5).await else {
                    return;
                };
                let Some(list) = reply["sessions"].as_array() else {
                    return;
                };
                for item in list {
                    if sessions.len() >= 500 || seen.len() >= 2000 {
                        break;
                    }
                    let Some(id) = item["sessionId"].as_str() else {
                        continue;
                    };
                    let id = session_key(id);
                    if !seen.insert(id.clone())
                        || key(&normalized(string(&item["cwd"], &cwd))) != key(&cwd)
                    {
                        continue;
                    }
                    let title = clip(string(&item["title"], &clip(&id, 8)), 256);
                    sessions.push(json!({"sessionId":id,"title":title,"cwd":cwd,"updatedAt":string(&item["updatedAt"],"")}));
                }
                let next = string(&reply["nextCursor"], "");
                if list.is_empty()
                    || next.is_empty()
                    || next == cursor
                    || sessions.len() >= 500
                    || seen.len() >= 2000
                {
                    break;
                }
                cursor = next.into();
            }
            sessions.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
            let mut s = hub.lock();
            if s.list_seq == seq {
                s.sessions
                    .retain(|v| key(string(&v["cwd"], "")) != key(&cwd));
                sessions.retain(|v| !s.deleted.contains(string(&v["sessionId"], "")));
                s.sessions.extend(sessions);
                s.notify("sessions");
            }
        });
    }
}

impl Hub {
    /// Validation, claim and reservation share a single lock with cancellation.
    pub fn prompt(&self, body: &Value) -> Result<()> {
        let mut s = self.lock();
        if body
            .get("sessionId")
            .is_some_and(|v| v.as_str() != s.session.as_deref())
        {
            return Err(Error::conflict("会话已切换，请确认后再发送"));
        }
        let text = string(&body["text"], "").trim();
        let ids: Vec<String> = match body.get("attachmentIds") {
            None => vec![],
            Some(v) => v
                .as_array()
                .and_then(|a| {
                    a.iter()
                        .map(|id| id.as_str().filter(|s| !s.is_empty()).map(str::to_owned))
                        .collect()
                })
                .ok_or_else(|| Error::bad("无效的附件列表"))?,
        };
        if text.is_empty() && ids.is_empty() {
            return Err(Error::bad("请输入内容或添加附件"));
        }
        if text.encode_utf16().count() > MAX_TEXT {
            return Err(Error::new(413, "消息过长"));
        }
        if s.transitioning {
            return Err(Error::conflict("正在切换会话"));
        }
        if s.rpc.is_none() || s.session.is_none() {
            return Err(Error::conflict("请先连接 Antigravity"));
        }
        if let Some(turn) = &s.turn {
            if turn.cancelling {
                return Err(Error::conflict("正在停止当前回复，请稍候"));
            }
            if s.queue.len() >= MAX_QUEUE {
                return Err(Error::conflict("排队消息已达上限（20 条）"));
            }
            if text.len() + s.queue.iter().map(|q| q.text.len()).sum::<usize>() > MAX_QUEUE_BYTES {
                return Err(Error::new(413, "排队消息总大小不能超过 256 KiB"));
            }
        } else if s.status != "connected" {
            return Err(Error::conflict("请先连接并等待当前操作结束"));
        }
        let files = s.attachments.lock().claim(
            &ids,
            s.session.as_deref().unwrap(),
            &s.caps["promptCapabilities"],
        )?;
        let queued = Queued {
            id: id(),
            text: text.into(),
            files,
            created: now(),
        };
        if s.turn.is_some() {
            s.queue.push_back(queued);
            s.notify("queue_changed");
        } else {
            self.start(&mut s, queued)
        }
        Ok(())
    }
    pub fn remove_queued(&self, id: &str) -> Result<()> {
        let mut s = self.lock();
        let i = s
            .queue
            .iter()
            .position(|q| q.id == id)
            .ok_or_else(|| Error::new(404, "排队消息已执行或不存在"))?;
        let q = s.queue.remove(i).unwrap();
        s.attachments.lock().release(&q.files, false);
        s.notify("queue_changed");
        Ok(())
    }
    pub fn cancel(&self, expected: Option<&Value>) -> Result<()> {
        let mut s = self.lock();
        if expected.is_some_and(|v| s.turn.as_ref().is_none_or(|t| *v != t.id)) {
            return Err(Error::conflict("当前回复已结束"));
        }
        let Some(t) = s.turn.as_mut().filter(|t| !t.cancelling) else {
            return Ok(());
        };
        t.cancelling = true;
        let dispatched = t.dispatched;
        let id = t.id.clone();
        s.clear_queue();
        s.clear_permissions();
        s.notify("cancelling");
        let ok = !dispatched
            || s.send(
                json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":s.session}}),
            );
        let hub = self.clone();
        tokio::spawn(async move {
            if ok {
                sleep(Duration::from_secs(8)).await;
            }
            let mut s = hub.lock();
            if s.turn.as_ref().is_some_and(|t| t.id == id) {
                s.cleanup(Some("停止失败或超时，已断开，请重新连接".into()))
            }
        });
        Ok(())
    }
    fn start(&self, s: &mut Inner, q: Queued) {
        s.history.start(&q.text, &q.files);
        let id = id();
        s.turn = Some(Turn {
            id: id.clone(),
            files: q.files.clone(),
            cancelling: false,
            dispatched: false,
        });
        s.status = "busy";
        s.error = None;
        s.notify("prompt_started");
        let hub = self.clone();
        let attachments = s.attachments.clone();
        tokio::spawn(async move {
            let result = hub.dispatch(&id, attachments, q).await;
            let has_text = hub
                .lock()
                .history
                .messages
                .last()
                .is_some_and(|m| !m.text.is_empty());
            if has_text {
                tokio::task::spawn_blocking(move || hub.finish(&id, result));
            } else {
                hub.finish(&id, result);
            }
        });
    }
    async fn dispatch(&self, id: &str, attachments: Attachments, q: Queued) -> Result<Value> {
        let mut blocks = Vec::new();
        if !q.text.is_empty() {
            blocks.push(json!({"type":"text","text":q.text}));
        }
        if !q.files.is_empty() {
            let files = q.files;
            let extra =
                tokio::task::spawn_blocking(move || attachments.lock().build_prompt_blocks(&files))
                    .await
                    .map_err(|_| Error::bad("附件读取失败"))??;
            blocks.extend(extra);
        }
        let ticket = {
            let mut s = self.lock();
            let Some(t) = s.turn.as_mut().filter(|t| t.id == id && !t.cancelling) else {
                return Ok(json!({"stopReason":"cancelled"}));
            };
            t.dispatched = true;
            if t.files.iter().any(|f| f.kind == "image") {
                s.history.publish_previews();
                s.notify("update");
            }
            let params = json!({"sessionId":s.session,"prompt":blocks});
            s.begin_rpc("session/prompt", params)?
        };
        self.wait(ticket, 30 * 60).await
    }
    fn finish(&self, id: &str, result: Result<Value>) {
        let mut s = self.lock();
        if s.turn.as_ref().is_none_or(|t| t.id != id) {
            return;
        }
        let mut text_blocks: Vec<_> = s
            .history
            .messages
            .last()
            .unwrap()
            .blocks
            .iter()
            .enumerate()
            .filter(|(_, b)| b["type"] == "text")
            .map(|(i, b)| (i, b.clone()))
            .collect();
        if !text_blocks.is_empty() {
            let media =
                s.attachments
                    .scope(Path::new(&s.cwd), &s.dir, s.session.as_deref().unwrap());
            drop(s);
            for (_, block) in &mut text_blocks {
                media.map_markdown(block);
            }
            s = self.lock();
            if s.turn.as_ref().is_none_or(|t| t.id != id) {
                return;
            }
        }
        let t = s.turn.take().unwrap();
        s.attachments.lock().release(&t.files, t.dispatched);
        s.clear_permissions();
        let msg = s.history.messages.last_mut().unwrap();
        for (i, block) in text_blocks {
            if msg.blocks[i]["text"] == block["text"] {
                msg.blocks[i] = block;
            }
        }
        msg.streaming = Some(false);
        msg.finish_thoughts();
        let failed = result.is_err();
        let normal = match result {
            Ok(v) => {
                let reason = string(&v["stopReason"], "unknown");
                msg.stop_reason = Some(reason.into());
                !t.cancelling && reason == "end_turn"
            }
            Err(e) if e.code == Some("ACP_TIMEOUT") => {
                s.cleanup(Some("生成超时，请重新连接".into()));
                return;
            }
            Err(e) => {
                msg.error = Some(if !t.dispatched {
                    "附件读取失败，请重新上传".into()
                } else if !t.files.is_empty() {
                    "发送附件失败，请检查文件格式或重试".into()
                } else {
                    e.message
                });
                false
            }
        };
        s.history.trim_history();
        s.status = "connected";
        s.notify(if failed {
            "prompt_error"
        } else {
            "prompt_finished"
        });
        self.refresh(&mut s);
        // Only deletion of a different session can overlap a running turn.
        if normal && s.rpc.is_some() {
            if let Some(q) = s.queue.pop_front() {
                self.start(&mut s, q);
            }
        } else {
            s.clear_queue()
        }
    }

    #[cfg(test)]
    pub(crate) fn mock_connected(&self) -> mpsc::UnboundedReceiver<Value> {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut s = self.lock();
        s.status = "connected";
        s.session = Some("s".into());
        s.rpc = Some(Rpc {
            tx,
            pending: HashMap::new(),
            seq: 0,
            task: None,
        });
        rx
    }
}

fn remove_session_files(dir: &Path, id: &str) -> std::io::Result<()> {
    fn if_present(result: std::io::Result<()>) -> std::io::Result<()> {
        match result {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }
    if_present(storage::check_dir(dir))?;
    let conv = dir.join("conversations");
    if_present(storage::check_dir(&conv))?;
    for ext in [".db", ".db-wal", ".db-shm"] {
        if_present(std::fs::remove_file(conv.join(format!("{id}{ext}"))))?;
    }
    let ann = dir.join("annotations");
    if_present(storage::check_dir(&ann))?;
    if_present(std::fs::remove_file(ann.join(format!("{id}.pbtxt"))))?;
    let brain = dir.join("brain");
    let session_brain = brain.join(id);
    if_present(storage::check_dir(&brain))?;
    if_present(storage::check_dir(&session_brain))?;
    if_present(std::fs::remove_dir_all(session_brain))
}
#[cfg(test)]
mod tests;
