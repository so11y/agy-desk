use crate::{
    attachments::{kind, safe_basename, Attachment, MediaScope},
    clip, id, now,
};
use percent_encoding::percent_decode_str;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use std::{path::Path, sync::LazyLock};
use url::Url;

pub const MAX_TEXT: usize = 128_000;
pub const MAX_QUEUE: usize = 20;
pub const MAX_QUEUE_BYTES: usize = 256 * 1024;

pub fn string<'a>(v: &'a Value, default: &'a str) -> &'a str {
    v.as_str().filter(|s| !s.is_empty()).unwrap_or(default)
}

pub fn normalized(raw: &str) -> String {
    let raw = raw.trim();
    let file_path = raw
        .get(..7)
        .filter(|prefix| prefix.eq_ignore_ascii_case("file://"))
        .and_then(|_| Url::parse(raw).ok()?.to_file_path().ok());
    let mut path = file_path.as_ref().and_then(|p| p.to_str()).unwrap_or(raw);
    if matches!(path.as_bytes(), [b'/', b'a'..=b'z' | b'A'..=b'Z', b':', ..]) {
        path = &path[1..]
    }
    if path.is_empty() {
        return String::new();
    }
    let mut path = std::path::absolute(path)
        .unwrap_or_else(|_| path.into())
        .to_string_lossy()
        .into_owned();
    if path.len() > 3 && path.ends_with(['\\', '/']) {
        path.pop();
    }
    path
}

pub fn key(p: &str) -> String {
    if cfg!(windows) {
        p.to_lowercase()
    } else {
        p.into()
    }
}
pub fn label(p: &str) -> &str {
    Path::new(p)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(p)
}

pub fn preview(v: &Value, limit: usize) -> String {
    if v.is_null() {
        return String::new();
    }
    let text = match v.as_str() {
        Some(t) => t.to_owned(),
        None => serde_json::to_string_pretty(v).unwrap_or_default(),
    };
    let text = text.trim();
    let len = text.encode_utf16().count();
    if len <= limit {
        text.into()
    } else {
        format!("{}\n...（已截断，共 {len} 字符）", clip(text, limit))
    }
}

fn tool_output(items: &Value) -> String {
    let mut chunks = Vec::new();
    for item in items.as_array().into_iter().flatten() {
        match item["type"].as_str() {
            Some("content") if item["content"]["type"] == "text" => {
                chunks.push(string(&item["content"]["text"], "").to_owned())
            }
            Some("text") => chunks.push(string(&item["text"], "").to_owned()),
            Some("diff") => {
                let mut s = "[diff]".to_owned();
                for (key, prefix, cap) in [
                    ("path", " ", 512),
                    ("oldText", "\n- ", 400),
                    ("newText", "\n+ ", 800),
                ] {
                    if let Some(t) = item[key].as_str().filter(|s| !s.is_empty()) {
                        s += prefix;
                        s += &clip(t, cap);
                    }
                }
                chunks.push(s);
            }
            _ => {}
        }
    }
    preview(&Value::String(chunks.join("\n\n")), 4000)
}

pub fn normalize_options(options: &Value) -> Vec<Value> {
    options
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|opt| {
            let mut flat = Vec::new();
            for group in opt["options"].as_array()? {
                for choice in group["options"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or(std::slice::from_ref(group))
                {
                    if choice["value"].is_string() {
                        flat.push(choice.clone())
                    }
                }
            }
            let mut opt = opt.clone();
            opt["options"] = Value::Array(flat);
            Some(opt)
        })
        .collect()
}

pub fn allow_once(options: &Value) -> Option<&str> {
    options.as_array()?.iter().find_map(|o| {
        o["optionId"]
            .as_str()
            .filter(|s| !s.is_empty() && string(&o["kind"], "").eq_ignore_ascii_case("allow_once"))
    })
}

fn replay_attachment(content: &Value) -> Value {
    static MIME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_.+-]+/[a-zA-Z0-9_.+-]+$").unwrap());
    let source = content
        .get("resource")
        .filter(|v| v.is_object())
        .unwrap_or(content);
    let mime = source["mimeType"]
        .as_str()
        .filter(|s| s.len() <= 100 && MIME.is_match(s))
        .unwrap_or("application/octet-stream");
    let kind = match content["type"].as_str() {
        Some("image") => "image",
        Some("audio") => "audio",
        _ => kind(mime),
    };
    let fallback = match kind {
        "image" => "图片",
        "audio" => "音频",
        "pdf" => "PDF",
        "text" => "文本",
        _ => "文件",
    };
    let uri = source["uri"]
        .as_str()
        .and_then(|s| Url::parse(s).ok())
        .filter(|u| u.scheme() == "file");
    let filename = uri
        .as_ref()
        .and_then(|u| u.path_segments()?.next_back())
        .and_then(|s| percent_decode_str(s).decode_utf8().ok());
    let name = string(
        &source["name"],
        filename
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback),
    );
    json!({"id":id(),"name":safe_basename(name),"mimeType":mime,"kind":kind,
        "size":source["size"].as_u64().filter(|n|*n<=9_007_199_254_740_991)})
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub role: &'static str,
    pub text: String,
    pub blocks: Vec<Value>,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub streaming: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub replayed: bool,
    #[serde(skip)]
    replay_user_ordinal: Option<usize>,
    #[serde(skip)]
    bytes: Option<usize>,
    #[serde(skip)]
    text_units: usize,
    #[serde(skip)]
    thought_units: usize,
}
impl Message {
    fn new(role: &'static str) -> Self {
        Self {
            id: id(),
            role,
            text: String::new(),
            blocks: vec![],
            created_at: now(),
            attachments: None,
            streaming: None,
            stop_reason: None,
            error: None,
            truncated: false,
            replayed: false,
            replay_user_ordinal: None,
            bytes: None,
            text_units: 0,
            thought_units: 0,
        }
    }
    pub fn finish_media(&mut self, media: &MediaScope) {
        for block in self.blocks.iter_mut().filter(|b| b["type"] == "text") {
            media.map_markdown(block);
        }
    }
    pub fn finish_thoughts(&mut self) {
        for b in &mut self.blocks {
            if b["type"] == "thought" && b["finishedAt"].is_null() {
                b["finishedAt"] = now().into();
            }
        }
    }
    fn chunk(&mut self, text: &str, thought: bool) {
        if !thought {
            self.finish_thoughts()
        }
        let remaining = if thought {
            64_000 - self.thought_units
        } else {
            MAX_TEXT - self.text_units
        };
        let ty = if thought { "thought" } else { "text" };
        let merge = self.blocks.last().is_some_and(|block| block["type"] == ty);
        if remaining == 0 || (!merge && self.blocks.len() >= 128) {
            self.truncated = true;
            return;
        }
        let t = clip(text, remaining);
        self.truncated |= t != text;
        if thought {
            self.thought_units += t.encode_utf16().count();
        } else {
            self.text.push_str(&t);
            self.text_units += t.encode_utf16().count();
        }
        if let Some(Value::String(prev)) = self
            .blocks
            .last_mut()
            .filter(|b| b["type"] == ty)
            .and_then(|b| b.get_mut("text"))
        {
            prev.push_str(&t);
        } else {
            let mut block = json!({"id":id(),"type":ty,"text":t});
            if thought {
                block["startedAt"] = now().into();
                block["finishedAt"] = Value::Null;
            }
            self.blocks.push(block);
        }
    }
    fn plan(&mut self, u: &Value) {
        let Some(items) = u["entries"].as_array() else {
            return;
        };
        let entries:Vec<_>=items.iter().take(100).map(|e|json!({
            "content":clip(string(&e["content"],""),512),"status":string(&e["status"],"pending")
        })).collect();
        if let Some(plan) = self.blocks.iter_mut().find(|b| b["type"] == "plan") {
            plan["entries"] = Value::Array(entries)
        } else if self.blocks.len() < 128 {
            self.blocks
                .push(json!({"id":format!("plan-{}",self.id),"type":"plan","entries":entries}))
        } else {
            self.truncated = true
        }
    }
    fn tool(&mut self, u: &Value, images: Option<Vec<Value>>) {
        self.finish_thoughts();
        let tool_id = u["toolCallId"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(id);
        let index = self
            .blocks
            .iter()
            .position(|b| b["type"] == "tool" && b["id"] == tool_id)
            .unwrap_or(self.blocks.len());
        if index >= 128 {
            self.truncated = true;
            return;
        }
        if index == self.blocks.len() {
            self.blocks.push(json!({"id":tool_id,"type":"tool","title":clip(string(&u["name"],"工具调用"),512),
                "name":"","kind":"other","status":"pending","locations":[],"inputPreview":"","outputPreview":"",
                "startedAt":now(),"finishedAt":null}));
        }
        let b = &mut self.blocks[index];
        for (k, n) in [
            ("title", 512),
            ("name", 256),
            ("kind", 128),
            ("status", 128),
        ] {
            if let Some(v) = u[k].as_str().filter(|v| !v.is_empty()) {
                b[k] = clip(v, n).into();
            }
        }
        if matches!(b["status"].as_str(), Some("completed" | "failed")) && b["finishedAt"].is_null()
        {
            b["finishedAt"] = now().into();
        }
        if let Some(locations) = u["locations"].as_array() {
            b["locations"] = locations
                .iter()
                .take(8)
                .filter_map(|l| {
                    let p = l["path"].as_str()?;
                    Some(clip(
                        &match l["line"].as_u64().filter(|n| *n > 0) {
                            Some(n) => format!("{p}:{n}"),
                            None => p.into(),
                        },
                        512,
                    ))
                })
                .collect::<Vec<_>>()
                .into();
        }
        if !u["rawInput"].is_null() {
            b["inputPreview"] = preview(&u["rawInput"], 3000).into();
        }
        let has_image = images.is_some();
        if let Some(images) = images.filter(|i| !i.is_empty()) {
            b["images"] = images.into();
        }
        let output = tool_output(&u["content"]);
        if !output.is_empty() {
            b["outputPreview"] = output.into();
        } else if !has_image && !u["rawOutput"].is_null() {
            b["outputPreview"] = preview(&u["rawOutput"], 4000).into();
        }
    }
}

#[derive(Default)]
pub struct PreparedMedia {
    image: Option<Value>,
    tool_images: Option<Vec<Value>>,
    markdown: Option<Value>,
}

impl PreparedMedia {
    // Called on the ordered ACP reader, outside the Hub mutex. Only the
    // registered descriptions, never image payloads, enter the history.
    pub fn prepare(u: &Value, media: &MediaScope, markdown: Option<Value>) -> Self {
        let mut result = Self::default();
        let c = &u["content"];
        match u["sessionUpdate"].as_str() {
            Some("user_message_chunk" | "agent_message_chunk")
                if c["type"] == "image"
                    || c["mimeType"]
                        .as_str()
                        .is_some_and(|m| m.starts_with("image/"))
                    || c["resource"]["mimeType"]
                        .as_str()
                        .is_some_and(|m| m.starts_with("image/")) =>
            {
                result.image = media.register_image(c.get("resource").unwrap_or(c));
            }
            Some("tool_call" | "tool_call_update") => {
                for item in c.as_array().into_iter().flatten() {
                    let image = if item["type"] == "content" {
                        &item["content"]
                    } else {
                        item
                    };
                    if image["type"] == "image" {
                        let images = result.tool_images.get_or_insert_with(Vec::new);
                        if let Some(image) = media.register_image(image) {
                            images.push(image);
                        }
                    }
                }
            }
            _ => {
                if let Some(mut block) = markdown {
                    media.map_markdown(&mut block);
                    result.markdown = Some(block);
                }
            }
        }
        result
    }
}

#[derive(Default)]
pub struct SessionBuffer {
    pub messages: Vec<Message>,
    pub options: Vec<Value>,
    pub title: String,
    pub(super) replay_user_id: Value,
    pub(super) replay_user_count: usize,
}
impl SessionBuffer {
    pub fn trim_history(&mut self) {
        let mut bytes = 0;
        let len = self.messages.len();
        for (i, msg) in self.messages.iter_mut().enumerate().rev() {
            bytes += msg
                .bytes
                .unwrap_or_else(|| serde_json::to_vec(msg).unwrap().len());
            if i + 2 < len && (bytes > 2_000_000 || len - i > 120) {
                self.messages.drain(..=i);
                break;
            }
        }
    }
    fn seal_last(&mut self) {
        if let Some(last) = self.messages.last_mut() {
            last.bytes = Some(serde_json::to_vec(last).unwrap().len());
        }
    }
    pub fn start(&mut self, text: &str, files: &[Attachment]) {
        if self.messages.is_empty() && self.title == "新对话" {
            self.title = clip(
                if text.is_empty() {
                    &files[0].name
                } else {
                    text
                },
                24,
            );
        }
        self.seal_last();
        let mut user = Message::new("user");
        user.text = text.into();
        user.attachments = Some(files.iter().map(|f| json!(f)).collect());
        self.messages.push(user);
        self.assistant(true);
        self.trim_history();
    }
    // Called after build_prompt_blocks has verified the files and marked them InUse.
    pub fn publish_previews(&mut self) {
        let Some(files) = self
            .messages
            .iter_mut()
            .rev()
            .nth(1)
            .and_then(|m| m.attachments.as_mut())
        else {
            return;
        };
        for file in files.iter_mut().filter(|f| f["kind"] == "image") {
            if let Some(id) = file["id"].as_str() {
                file["previewUrl"] = format!("/api/media/{id}").into();
            }
        }
    }
    fn assistant(&mut self, live: bool) -> &mut Message {
        if self.messages.last().is_none_or(|m| m.role != "assistant") {
            self.seal_last();
            let mut msg = Message::new("assistant");
            msg.streaming = Some(live);
            msg.stop_reason = Some(Value::Null);
            self.messages.push(msg);
        }
        self.messages.last_mut().unwrap()
    }
    fn replay_user(&mut self, u: &Value, image: Option<Value>) {
        let c = &u["content"];
        let is_text = c["type"] == "text";
        if !matches!(
            c["type"].as_str(),
            Some("text" | "audio" | "image" | "resource" | "resource_link")
        ) || is_text && string(&c["text"], "").is_empty()
        {
            return;
        }
        let mid = &u["messageId"];
        if self.messages.last().is_none_or(|m| !m.replayed)
            || (!mid.is_null() && *mid != self.replay_user_id)
        {
            self.seal_last();
            let mut msg = Message::new("user");
            msg.replayed = true;
            msg.replay_user_ordinal = Some(self.replay_user_count);
            self.replay_user_count += 1;
            msg.attachments = Some(vec![]);
            self.messages.push(msg);
            self.replay_user_id = mid.clone();
        }
        let msg = self.messages.last_mut().unwrap();
        if is_text {
            let t = clip(string(&c["text"], ""), MAX_TEXT - msg.text_units);
            msg.text_units += t.encode_utf16().count();
            msg.text += &t;
        } else if let Some(files) = msg.attachments.as_mut().filter(|a| a.len() < 20) {
            let mut item = replay_attachment(c);
            if item["kind"] == "image" {
                if let Some(img) = image {
                    item["previewUrl"] = img["url"].clone();
                    item["mimeType"] = img["mimeType"].clone();
                    if item["name"] == "图片" {
                        item["name"] = img["name"].clone();
                    }
                }
            }
            files.push(item)
        }
        self.trim_history();
    }

    pub fn hydrate_replayed_user_media(&mut self, dir: &Path, session: &str, media: &MediaScope) {
        if uuid::Uuid::parse_str(session).is_err() {
            return;
        }
        let path = dir
            .join("brain")
            .join(session)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        if crate::storage::check_local_dir(path.parent().unwrap()).is_err() {
            return;
        }
        let Ok(file) = crate::storage::open_regular(&path) else {
            return;
        };
        let reader = std::io::BufReader::new(file);
        let mut users = self
            .messages
            .iter_mut()
            .filter(|m| m.replay_user_ordinal.is_some())
            .peekable();
        let mut ordinal = 0;
        for line in std::io::BufRead::lines(reader).map_while(std::result::Result::ok) {
            let Ok(entry) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if entry["type"] != "USER_INPUT" {
                continue;
            }
            let Some(next) = users.peek() else { break };
            let index = ordinal;
            ordinal += 1;
            if next.replay_user_ordinal != Some(index) {
                continue;
            }
            let msg = users.next().unwrap();
            let Some(items) = entry["media"].as_array() else {
                continue;
            };
            let files = msg.attachments.get_or_insert_with(Vec::new);
            let positions: Vec<_> = files
                .iter()
                .enumerate()
                .filter_map(|(i, file)| (file["kind"] == "image").then_some(i))
                .collect();
            let mut positions = positions.into_iter();
            for item in items {
                let Some(uri) = item["uri"].as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                let mime = item["mime_type"]
                    .as_str()
                    .or_else(|| item["mimeType"].as_str())
                    .unwrap_or("image/png");
                if !mime.starts_with("image/") {
                    continue;
                }
                let existing = positions.next();
                if existing.is_some_and(|i| !string(&files[i]["previewUrl"], "").is_empty()) {
                    continue;
                }
                if existing.is_none() && files.len() >= 20 {
                    break;
                }
                let Some(img) = media.register_image(&json!({"uri": uri, "mimeType": mime})) else {
                    continue;
                };
                let url = img["url"].as_str().unwrap_or("");
                if url.is_empty() || files.iter().any(|f| f["previewUrl"] == url) {
                    continue;
                }
                msg.bytes = None;
                if let Some(i) = existing {
                    files[i]["previewUrl"] = url.into();
                    files[i]["mimeType"] = img["mimeType"].clone();
                    if files[i]["name"] == "图片" {
                        files[i]["name"] = img["name"].clone();
                    }
                    continue;
                }
                files.push(json!({
                    "id": img["id"],
                    "name": img["name"],
                    "mimeType": img["mimeType"],
                    "kind": "image",
                    "previewUrl": url
                }));
            }
        }
    }

    pub fn markdown_snapshot(&self, u: &Value) -> Option<Value> {
        let content = &u["content"];
        if u["sessionUpdate"] != "agent_message_chunk" || content["type"] != "text" {
            return None;
        }
        let text = content["text"].as_str()?;
        let msg = self.messages.last().filter(|m| m.role == "assistant");
        let block = msg
            .and_then(|m| m.blocks.last())
            .filter(|b| b["type"] == "text");
        let prev = block.and_then(|b| b["text"].as_str()).unwrap_or("");
        if !text.contains([')', '\n', '>', '.'])
            && !prev.as_bytes()[prev.len().saturating_sub(5)..].contains(&b'.')
        {
            return None;
        }
        let mut block = block.cloned().unwrap_or_else(|| json!({"text":""}));
        let remaining = MAX_TEXT - msg.map_or(0, |m| m.text_units);
        if let Value::String(full) = &mut block["text"] {
            full.push_str(&clip(text, remaining));
        }
        Some(block)
    }

    pub fn apply_update(
        &mut self,
        u: &Value,
        replay: bool,
        busy: bool,
        media: PreparedMedia,
    ) -> Option<&'static str> {
        let kind = u["sessionUpdate"].as_str()?;
        let c = &u["content"];
        match kind {
            "config_option_update" if u["configOptions"].is_array() => {
                self.options = normalize_options(&u["configOptions"]);
                return Some("config_changed");
            }
            "current_mode_update" if u["currentModeId"].is_string() => {
                if let Some(mode) = self.options.iter_mut().find(|opt| opt["id"] == "mode") {
                    mode["currentValue"] = u["currentModeId"].clone()
                }
                return Some("config_changed");
            }
            "session_info_update" if u["title"].is_string() => {
                self.title = clip(string(&u["title"], &self.title), 256);
                return Some("session_info");
            }
            "user_message_chunk" if replay => self.replay_user(u, media.image),
            _ if !replay && !busy => return None,
            "agent_message_chunk" | "agent_thought_chunk" if c["type"] == "text" => {
                let text = c["text"].as_str().filter(|s| !s.is_empty())?;
                let msg = self.assistant(busy);
                msg.chunk(text, kind == "agent_thought_chunk");
                if let Some(mut block) = media.markdown {
                    if let Some(last) = msg
                        .blocks
                        .last_mut()
                        .filter(|b| b["type"] == "text" && b["text"] == block["text"])
                    {
                        if let Some(map) = block.as_object_mut().unwrap().remove("media") {
                            last["media"] = map;
                        } else {
                            last.as_object_mut().unwrap().remove("media");
                        }
                    }
                }
            }
            "agent_message_chunk" if c["type"] == "image" => {
                let msg = self.assistant(busy);
                if msg.blocks.len() >= 128 {
                    msg.truncated = true;
                } else if let Some(mut image) = media.image {
                    msg.finish_thoughts();
                    // Repeated local references share a URL but need distinct block keys.
                    image["id"] = id().into();
                    image["type"] = "image".into();
                    msg.blocks.push(image);
                }
            }
            "plan" if u["entries"].is_array() => self.assistant(busy).plan(u),
            "tool_call" | "tool_call_update" => self.assistant(busy).tool(u, media.tool_images),
            _ => return None,
        }
        Some("update")
    }
}
