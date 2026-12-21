use super::*;
use crate::attachments::MediaScope;

impl SessionBuffer {
    fn update(&mut self, update: &Value, replay: bool, busy: bool, scope: &MediaScope) {
        let media = PreparedMedia::prepare(update, scope, self.markdown_snapshot(update));
        self.apply_update(update, replay, busy, media);
    }
}

#[tokio::test]
async fn ndjson_interleaves_split_updates_and_permission_with_prompt() {
    let (_tmp, h, rx) = setup();
    let (client, agent) = tokio::io::duplex(64);
    let (read, write) = tokio::io::split(client);
    let (from_hub, mut to_hub) = tokio::io::split(agent);
    let mut lines = BufReader::new(from_hub).lines();
    let transport = h.clone();
    let task = tokio::spawn(async move { transport.exchange(0, write, read, rx).await });
    timeout(Duration::from_secs(5), async {
        h.policy("turbo",false).unwrap();
        h.prompt(&json!({"text":"first\nsecond"})).unwrap();
        let line = lines.next_line().await.unwrap().unwrap();
        let rpc:Value = serde_json::from_str(&line).unwrap();
        assert_eq!(rpc["jsonrpc"], "2.0");
        assert_eq!(rpc["method"], "session/prompt");
        assert_eq!(rpc["params"]["prompt"][0]["text"], "first\nsecond");
        let update = json!({"jsonrpc":"2.0","method":"session/update","params":{
            "sessionId":"s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"收到"}}}});
        let permission = json!({"jsonrpc":"2.0","id":"ask","method":"session/request_permission","params":{
            "sessionId":"s","options":[{"optionId":"yes","kind":"allow_once"}]}});
        for chunk in format!("{update}\r\n{permission}\n").as_bytes().chunks(7){
            to_hub.write_all(chunk).await.unwrap();
        }
        let reply:Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(reply["id"],"ask");
        assert_eq!(reply["result"]["outcome"]["optionId"],"yes");
        let result = json!({"jsonrpc":"2.0","id":rpc["id"],"result":{"stopReason":"end_turn"}});
        to_hub.write_all(format!("{result}\n").as_bytes()).await.unwrap();
        let list:Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(list["method"],"session/list");
        assert_eq!(h.snapshot()["messages"][1]["text"],"收到");
        assert_eq!(h.snapshot()["status"],"connected");
    }).await.unwrap();
    h.shutdown();
    task.await.unwrap();
}

fn setup() -> (tempfile::TempDir, Hub, mpsc::UnboundedReceiver<Value>) {
    let tmp = crate::fixture();
    let attachments = Attachments::new(tmp.path().join("files")).unwrap();
    let hub = Hub::new(
        tmp.path().join("agy-desk"),
        tmp.path().to_string_lossy().into_owned(),
        attachments,
        tokio::sync::watch::channel("state").0,
    )
    .unwrap();
    let rx = hub.mock_connected();
    (tmp, hub, rx)
}
async fn next(rx: &mut mpsc::UnboundedReceiver<Value>, method: &str) -> Value {
    timeout(Duration::from_secs(3), async {
        loop {
            let v = rx.recv().await.unwrap();
            if v["method"] == method {
                return v;
            }
            assert_eq!(v["method"], "session/list");
        }
    })
    .await
    .unwrap()
}
fn reply(h: &Hub, request: &Value, result: Value) {
    h.receive(
        0,
        json!({"jsonrpc":"2.0","id":request["id"],"result":result}),
    );
}
fn update(h: &Hub, session: &str, update: Value) {
    h.receive(0,json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session,"update":update}}));
}

#[tokio::test]
async fn staged_replay_is_atomic_and_strips_payloads() {
    let (_tmp, hub, mut rx) = setup();
    for ok in [false, true] {
        let h = hub.clone();
        let load = tokio::spawn(async move {
            h.change(Change::Load {
                session: "saved".into(),
                cwd: String::new(),
                title: "fallback".into(),
            })
            .await
        });
        let req = next(&mut rx, "session/load").await;
        assert_eq!(req["params"]["mcpServers"], json!([]));
        for c in [
            json!({"type":"text","text":"hello "}),
            json!({"type":"image","mimeType":"image/jpeg","data":"PRIVATE"}),
            json!({"type":"resource","resource":{"uri":"file:///C:/a%20b.txt","mimeType":"text/plain","text":"PRIVATE"}}),
            json!({"type":"text","text":"world"}),
        ] {
            update(
                &hub,
                "saved",
                json!({"sessionUpdate":"user_message_chunk","content":c}),
            );
        }
        update(
            &hub,
            "saved",
            json!({"sessionUpdate":"user_message_chunk","messageId":"new","content":{"type":"audio","data":"PRIVATE"}}),
        );
        update(
            &hub,
            "saved",
            json!({"sessionUpdate":"session_info_update","title":"loaded"}),
        );
        update(
            &hub,
            "saved",
            json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"answer"}}),
        );
        assert_eq!(hub.snapshot()["messages"], json!([]));
        if !ok {
            hub.receive(
                0,
                json!({"jsonrpc":"2.0","id":req["id"],"error":{"message":"failed"}}),
            );
            assert!(load.await.unwrap().is_err());
            assert_eq!(hub.session(), "s");
            continue;
        }
        reply(&hub, &req, json!({}));
        load.await.unwrap().unwrap();
        let snap = hub.snapshot();
        let msgs = &snap["messages"];
        assert_eq!(snap["sessionTitle"], "loaded");
        assert_eq!(msgs.as_array().unwrap().len(), 3);
        assert_eq!(msgs[0]["text"], "hello world");
        assert_eq!(msgs[0]["attachments"][1]["name"], "a b.txt");
        assert_eq!(msgs[1]["attachments"][0]["name"], "音频");
        assert_eq!(msgs[2]["streaming"], false);
        assert!(!snap.to_string().contains("PRIVATE"));
    }
}

#[tokio::test]
async fn config_and_paged_listing() {
    let (_tmp, h, mut rx) = setup();
    let clone = h.clone();
    let task = tokio::spawn(async move { clone.change(Change::New(String::new())).await });
    let req = next(&mut rx, "session/new").await;
    let cwd = req["params"]["cwd"].clone();
    reply(
        &h,
        &req,
        json!({"sessionId":"new","_meta":{"antigravity":{"tier":{"name":"Pro"}}},"configOptions":[
        {"id":"mode","options":[{"value":"ask"},{"value":2},{"options":[{"value":"fast"}]}]},
        {"id":"approval","options":[{"value":"a"}]}]}),
    );
    task.await.unwrap().unwrap();
    let page = next(&mut rx, "session/list").await;
    assert_eq!(page["params"], json!({"cwd":cwd}));
    reply(
        &h,
        &page,
        json!({"sessions":[{"sessionId":"a","updatedAt":"2025"},{"sessionId":"other","cwd":"wrong"}],"nextCursor":"2"}),
    );
    let page = next(&mut rx, "session/list").await;
    assert_eq!(page["params"]["cursor"], "2");
    reply(
        &h,
        &page,
        json!({"sessions":[{"sessionId":"a"},{"sessionId":"b","updatedAt":"2026"}]}),
    );
    for session in ["", "old"] {
        let result = h
            .change(Change::Config {
                session: session.into(),
                config: "mode".into(),
                value: "fast".into(),
            })
            .await;
        assert_eq!(result.unwrap_err().status, 409);
    }
    let clone = h.clone();
    let task = tokio::spawn(async move {
        clone
            .change(Change::Config {
                session: "new".into(),
                config: "mode".into(),
                value: "fast".into(),
            })
            .await
    });
    let req = next(&mut rx, "session/set_config_option").await;
    assert_eq!(
        req["params"],
        json!({"sessionId":"new","configId":"mode","value":"fast"})
    );
    reply(&h, &req, json!({}));
    task.await.unwrap().unwrap();
    tokio::task::yield_now().await;
    let snap = h.snapshot();
    assert_eq!(snap["configOptions"].as_array().unwrap().len(), 2);
    assert_eq!(snap["configOptions"][0]["currentValue"], "fast");
    assert_eq!(
        snap["configOptions"][0]["options"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(snap["tier"]["name"], "Pro");
    let sessions = snap["projects"][0]["sessions"].as_array().unwrap();
    assert_eq!(
        sessions
            .iter()
            .map(|v| v["sessionId"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["new", "b", "a"]
    );
    assert!(snap.get("sessions").is_none());
    h.archive("b", true).unwrap();
    assert_eq!(h.snapshot()["archivedSessions"][0]["sessionId"], "b");
}

#[tokio::test]
async fn fifo_drains_only_after_end_turn_and_rejects_stale_cancel() {
    let (_tmp, h, mut rx) = setup();
    for text in ["one", "two", "three", "discard"] {
        h.prompt(&json!({"sessionId":"s","text":text})).unwrap();
    }
    let snap = h.snapshot();
    assert_eq!(snap["status"], "busy");
    assert_eq!(snap["queuedPrompts"].as_array().unwrap().len(), 3);
    assert!(h.archive("s", true).is_err());
    assert!(h.prompt(&json!({"sessionId":"old","text":"x"})).is_err());
    for text in ["one", "two", "three"] {
        let req = next(&mut rx, "session/prompt").await;
        assert_eq!(
            req["params"],
            json!({"sessionId":"s","prompt":[{"type":"text","text":text}]})
        );
        if text != "one" {
            assert!(h.cancel(Some(&snap["activeTurnId"])).is_err());
        }
        reply(
            &h,
            &req,
            json!({"stopReason":if text=="three"{"max_tokens"}else{"end_turn"}}),
        );
    }
    tokio::task::yield_now().await;
    assert_eq!(h.snapshot()["messages"].as_array().unwrap().len(), 6);
    assert_eq!(h.snapshot()["queuedPrompts"], json!([]));
    assert_eq!(h.snapshot()["status"], "connected");
}

#[tokio::test]
async fn queue_limits_use_utf8_bytes_and_full_text() {
    let (_tmp, h, mut rx) = setup();
    assert_eq!(
        h.prompt(&json!({"text":"😀".repeat(64_001)}))
            .unwrap_err()
            .status,
        413
    );
    h.prompt(&json!({"text":"first"})).unwrap();
    let queued = "你".repeat(87_381);
    h.prompt(&json!({"text":queued})).unwrap();
    assert_eq!(h.snapshot()["queuedPrompts"][0]["text"], "你".repeat(240));
    assert_eq!(h.prompt(&json!({"text":"ab"})).unwrap_err().status, 413);
    let req = next(&mut rx, "session/prompt").await;
    reply(&h, &req, json!({"stopReason":"end_turn"}));
    assert_eq!(
        next(&mut rx, "session/prompt").await["params"]["prompt"][0]["text"],
        queued
    );
    for _ in 0..20 {
        h.prompt(&json!({"text":"queued"})).unwrap();
    }
    assert_eq!(
        h.prompt(&json!({"text":"overflow"})).unwrap_err().status,
        409
    );
    h.cancel(None).unwrap();
    let cancel = next(&mut rx, "session/cancel").await;
    assert!(cancel.get("id").is_none());
    assert_eq!(cancel["params"], json!({"sessionId":"s"}));
    assert!(h.snapshot()["queuedPrompts"].as_array().unwrap().is_empty());
    h.shutdown();
}

#[tokio::test]
async fn queued_files_release_and_errors_hide_payload() {
    let (tmp, h, mut rx) = setup();
    let store = h.lock().attachments.clone();
    h.lock().caps =
        json!({"promptCapabilities":{"embeddedContext":true,"image":true,"unknown":true}});
    let mut files = vec![];
    for _ in 0..3 {
        let mut u = store.begin("note", "s", "test".into()).unwrap();
        u.write(b"PRIVATE").await.unwrap();
        let file = u.finish().await.unwrap();
        u.commit();
        h.prompt(&json!({"attachmentIds":[file.id]})).unwrap();
        files.push(file);
    }
    let snap = h.snapshot();
    assert_eq!(
        snap["promptCapabilities"],
        json!({"embeddedContext":true,"image":true,"audio":false})
    );
    let qid = snap["queuedPrompts"][0]["id"].as_str().unwrap();
    h.remove_queued(qid).unwrap();
    assert_eq!(h.remove_queued(qid).unwrap_err().status, 404);
    assert!(!tmp.path().join("files").join(&files[1].id).exists());
    let req = next(&mut rx, "session/prompt").await;
    assert_eq!(req["params"]["prompt"][0]["resource"]["text"], "PRIVATE");
    h.receive(
        0,
        json!({"jsonrpc":"2.0","id":req["id"],"error":{"message":"PRIVATE"}}),
    );
    tokio::task::yield_now().await;
    assert!(!h.snapshot().to_string().contains("PRIVATE"));
    assert_eq!(
        std::fs::read_dir(tmp.path().join("files")).unwrap().count(),
        0
    );
}

#[tokio::test]
async fn ask_turbo_and_request_cancellation() {
    let (tmp, h, mut rx) = setup();
    h.prompt(&json!({"text":"hi"})).unwrap();
    next(&mut rx, "session/prompt").await;
    let ask = |id: u64, kind: &str| {
        h.receive(0,json!({"jsonrpc":"2.0","method":"session/request_permission","id":id,
        "params":{"sessionId":"s","options":[{"optionId":"ok","name":"Allow once","kind":kind},{"optionId":"deny","kind":"reject_once"}]}}))
    };
    h.receive(
        0,
        json!({"jsonrpc":"2.0","method":"session/request_permission","id":9,
        "params":{"sessionId":"s","options":[{"optionId":" "},{"optionId":""}]}}),
    );
    assert_eq!(
        rx.recv().await.unwrap()["result"]["outcome"]["outcome"],
        "cancelled"
    );
    ask(10, "allow_always");
    ask(11, "allow_once");
    assert_eq!(h.lock().permissions.len(), 2);
    h.policy("turbo", true).unwrap();
    assert_eq!(h.snapshot()["approvalPolicy"], "ask");
    assert_eq!(h.lock().permissions.len(), 2);
    assert!(rx.try_recv().is_err());
    h.policy("turbo", false).unwrap();
    assert_eq!(
        storage::read_json(&tmp.path().join("agy-desk").join(SETTINGS))
            .unwrap()
            .unwrap()["defaultApprovalPolicy"],
        "turbo"
    );
    assert_eq!(
        rx.recv().await.unwrap(),
        json!({"jsonrpc":"2.0","id":11,"result":{"outcome":{"outcome":"selected","optionId":"ok"}}})
    );
    let id = h.snapshot()["pendingPermissions"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(h.resolve_permission(&id, Some("unknown")).is_err());
    h.resolve_permission(&id, Some("deny")).unwrap();
    assert_eq!(
        rx.recv().await.unwrap()["result"]["outcome"]["optionId"],
        "deny"
    );
    ask(12, "ALLOW_ONCE");
    assert_eq!(rx.recv().await.unwrap()["id"], 12);
    ask(13, "allow_once_more");
    h.receive(
        0,
        json!({"jsonrpc":"2.0","method":"$/cancel_request","params":{"requestId":13}}),
    );
    assert_eq!(
        rx.recv().await.unwrap()["result"]["outcome"]["outcome"],
        "cancelled"
    );
    assert_eq!(
        allow_once(&json!([{"optionId":"","kind":"allow_once"},{"optionId":"OK","kind":"allow"}])),
        None
    );
    h.shutdown();
}

#[test]
fn block_merging_preview_limits_and_history() {
    let dir = crate::fixture();
    let media =
        Attachments::new(dir.path().join("store"))
            .unwrap()
            .scope(dir.path(), dir.path(), "s");
    let mut b = SessionBuffer::default();
    for kind in [
        "agent_thought_chunk",
        "agent_message_chunk",
        "agent_message_chunk",
    ] {
        b.update(
            &json!({"sessionUpdate":kind,"content":{"type":"text","text":"x"}}),
            true,
            false,
            &media,
        );
    }
    b.update(&json!({"sessionUpdate":"tool_call","toolCallId":"t","locations":[{"path":"a","line":3}],"rawInput":{"test":1}}),true,false, &media);
    b.update(&json!({"sessionUpdate":"tool_call_update","toolCallId":"t","status":"completed","content":[{"type":"diff","path":"a","newText":"ok"}]}),true,false, &media);
    b.update(
        &json!({"sessionUpdate":"plan","entries":[{"content":"hello"}]}),
        true,
        false,
        &media,
    );
    let blocks = &b.messages[0].blocks;
    assert!(blocks[0]["finishedAt"].is_number());
    assert_eq!(blocks[1]["text"], "xx");
    assert_eq!(blocks[2]["locations"][0], "a:3");
    assert_eq!(blocks[2]["outputPreview"], "[diff] a\n+ ok");
    assert_eq!(blocks[3]["entries"][0]["status"], "pending");
    for _ in 0..65 {
        b.start("message", &[]);
    }
    assert_eq!(b.messages.len(), 120);
    for _ in 0..20 {
        b.start(&"x".repeat(MAX_TEXT), &[]);
    }
    assert!(b.messages.len() <= 32);
}

#[tokio::test]
async fn policy_resets_on_new_load_and_cleanup() {
    let (_tmp, h, mut rx) = setup();
    h.policy("turbo", true).unwrap();
    for (op, method) in [
        (Change::New(String::new()), "session/new"),
        (
            Change::Load {
                session: "saved".into(),
                cwd: String::new(),
                title: String::new(),
            },
            "session/load",
        ),
    ] {
        h.policy("ask", false).unwrap();
        let hub = h.clone();
        let switch = tokio::spawn(async move { hub.change(op).await });
        let req = next(&mut rx, method).await;
        reply(&h, &req, json!({"sessionId":"new"}));
        switch.await.unwrap().unwrap();
        assert_eq!(h.snapshot()["approvalPolicy"], "turbo");
    }
    h.policy("ask", false).unwrap();
    h.disconnect().unwrap();
    assert!(h.policy("ask", false).is_err());
    assert_eq!(h.snapshot()["approvalPolicy"], "turbo");
}
#[test]
fn literal_percent_paths_and_last_block_merge() {
    let tmp = crate::fixture();
    let p = tmp.path().join("a%20b");
    assert_eq!(normalized(p.to_str().unwrap()), p.to_str().unwrap());
    assert_eq!(
        normalized(url::Url::from_file_path(&p).unwrap().as_str()),
        p.to_str().unwrap()
    );
    let dir = crate::fixture();
    let media =
        Attachments::new(dir.path().join("store"))
            .unwrap()
            .scope(dir.path(), dir.path(), "s");
    let mut b = SessionBuffer::default();
    for i in 0..127 {
        b.update(
            &json!({"sessionUpdate":"tool_call","toolCallId":i.to_string()}),
            true,
            false,
            &media,
        );
    }
    for t in ["a", "b"] {
        b.update(
            &json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":t}}),
            true,
            false,
            &media,
        );
    }
    assert_eq!(b.messages[0].blocks[127]["text"], "ab");
    assert!(!b.messages[0].truncated);
    b.update(
        &json!({"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"c"}}),
        true,
        false,
        &media,
    );
    assert!(b.messages[0].truncated);
}

#[tokio::test]
async fn pin_failure_preserves_the_new_session_and_reports_warning() {
    let (tmp, h, mut rx) = setup();
    std::fs::create_dir_all(tmp.path().join("agy-desk").join(PROJECTS)).unwrap();
    let hub = h.clone();
    let cwd = tmp.path().join("files").to_string_lossy().into_owned();
    let switch = tokio::spawn(async move { hub.change(Change::New(cwd)).await });
    let req = next(&mut rx, "session/new").await;
    reply(&h, &req, json!({"sessionId":"new"}));
    switch.await.unwrap().unwrap();
    assert_eq!(h.session(), "new");
    assert!(h.desktop_snapshot()["error"]
        .as_str()
        .unwrap()
        .contains("保存失败"));
}

#[test]
fn image_chunks_and_tool_images_use_urls_in_snapshots() {
    let tmp = crate::fixture();
    let store = Attachments::new(tmp.path().join("store")).unwrap();
    let media = store.scope(tmp.path(), tmp.path(), "s");
    let mut b = SessionBuffer::default();
    let image = json!({"type":"image","mimeType":"image/png","data":"R0lGODlh","alt":"example"});
    b.update(
        &json!({"sessionUpdate":"user_message_chunk","content":image}),
        true,
        false,
        &media,
    );
    b.update(
        &json!({"sessionUpdate":"agent_message_chunk","content":image}),
        true,
        false,
        &media,
    );
    for (kind, item) in [
        ("tool_call", image.clone()),
        (
            "tool_call_update",
            json!({"type":"content","content":image}),
        ),
    ] {
        b.update(
            &json!({"sessionUpdate":kind,"toolCallId":"t","content":[item],"rawOutput":image}),
            true,
            false,
            &media,
        );
        assert_eq!(b.messages[1].blocks[1]["images"][0]["alt"], "example");
    }
    let snapshot = json!(b.messages);
    assert!(!snapshot.to_string().contains("R0lGODlh"));
    assert!(snapshot[0]["attachments"][0]["previewUrl"]
        .as_str()
        .unwrap()
        .starts_with("/api/media/"));
    let block = &snapshot[1]["blocks"][0];
    assert_eq!(block["type"], "image");
    assert_eq!(block["mimeType"], "image/gif");
    assert!(store
        .open_image(
            block["url"]
                .as_str()
                .unwrap()
                .trim_start_matches("/api/media/")
        )
        .is_some());
    let path = tmp.path().join("demo.gif");
    std::fs::write(&path, b"GIF89a").unwrap();
    let uri = url::Url::from_file_path(path).unwrap().to_string();
    for t in [format!("![demo]({uri}"), ")".into()] {
        b.update(
            &json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":t}}),
            false,
            true,
            &media,
        );
    }
    let text = &b.messages[1].blocks[2];
    assert!(text["media"][&uri]["url"].is_string());
    assert_eq!(text["text"], format!("![demo]({uri})"));
}

#[tokio::test]
async fn dispatched_user_images_are_previewable_through_finish() {
    let (_tmp, hub, mut rx) = setup();
    let store = hub.lock().attachments.clone();
    hub.lock().caps = json!({"promptCapabilities":{"image":true}});
    let mut upload = store.begin("photo.gif", "s", "test".into()).unwrap();
    upload.write(b"GIF89a").await.unwrap();
    let photo = upload.finish().await.unwrap();
    upload.commit();
    hub.prompt(&json!({"attachmentIds":[photo.id]})).unwrap();
    let req = next(&mut rx, "session/prompt").await;
    let snapshot = hub.snapshot();
    assert_eq!(
        snapshot["messages"][0]["attachments"][0]["previewUrl"],
        format!("/api/media/{}", photo.id)
    );
    assert!(store.open_image(&photo.id).is_some());
    reply(&hub, &req, json!({"stopReason":"end_turn"}));
    next(&mut rx, "session/list").await;
    assert!(store.open_image(&photo.id).is_some());
}

#[tokio::test]
async fn replayed_session_hydrates_user_images_from_transcript_and_deletes_archived() {
    let (tmp, hub, mut rx) = setup();
    let dir = hub.lock().dir.clone();
    let store = hub.lock().attachments.clone();
    let sid = "dfb8d112-5152-4be9-a4e5-c02d4369dd39";
    let uploaded = dir.join("brain").join(sid).join(".user_uploaded");
    let logs = dir
        .join("brain")
        .join(sid)
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&uploaded).unwrap();
    std::fs::create_dir_all(&logs).unwrap();
    let img_path = uploaded.join("uploaded_media_0.gif");
    std::fs::write(&img_path, b"GIF89a").unwrap();
    let conv_dir = dir.join("conversations");
    std::fs::create_dir_all(&conv_dir).unwrap();
    let db_path = conv_dir.join(format!("{sid}.db"));
    std::fs::write(&db_path, b"db").unwrap();
    let transcript = json!({
        "step_index": 0,
        "type": "USER_INPUT",
        "media": [{"mime_type": "image/gif", "uri": img_path.to_string_lossy().replace('\\', "/")}]
    });
    std::fs::write(logs.join("transcript.jsonl"), format!("{}\n", transcript)).unwrap();

    let cwd = tmp.path().to_string_lossy().into_owned();
    let load = tokio::spawn({
        let hub = hub.clone();
        async move {
            hub.change(Change::Load {
                session: sid.into(),
                cwd,
                title: "查看软件界面问题".into(),
            })
            .await
        }
    });
    let req = next(&mut rx, "session/load").await;
    hub.receive(
        0,
        json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":sid,"update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"看看"}}}}),
    );
    reply(&hub, &req, json!({}));
    load.await.unwrap().unwrap();

    let snapshot = hub.snapshot();
    let preview = snapshot["messages"][0]["attachments"][0]["previewUrl"]
        .as_str()
        .unwrap();
    assert!(preview.starts_with("/api/media/"));
    assert!(store
        .open_image(preview.trim_start_matches("/api/media/"))
        .is_some());

    hub.lock().sessions.push(json!({
        "sessionId": sid, "title": "查看软件界面问题", "cwd": tmp.path(), "updatedAt": "2026-12-21T00:00:00Z"
    }));
    hub.archive(sid, true).unwrap();
    assert_eq!(
        hub.snapshot()["archivedSessions"].as_array().unwrap().len(),
        1
    );
    hub.delete_session(sid).await.unwrap();
    assert!(hub.snapshot()["archivedSessions"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(hub.session().is_empty());
    assert!(!db_path.exists());
    assert!(!dir.join("brain").join(sid).exists());
}

#[tokio::test]
async fn sync_projects_and_git_branch_are_reflected_in_snapshot() {
    let (tmp, hub, mut rx) = setup();
    let repo = tmp.path().join("demo-repo");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    std::fs::write(repo.join(".git").join("HEAD"), "ref: refs/heads/feat/ui\n").unwrap();
    let other = tmp.path().join("other-proj");
    std::fs::create_dir_all(&other).unwrap();

    hub.sync_projects(vec![
        repo.to_string_lossy().into_owned(),
        other.to_string_lossy().into_owned(),
        tmp.path().join("missing").to_string_lossy().into_owned(),
    ]);
    let snap = hub.snapshot();
    let names: Vec<_> = snap["projects"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|p| p["name"].as_str())
        .collect();
    assert!(names.contains(&"demo-repo"));
    assert!(names.contains(&"other-proj"));
    assert!(!names.contains(&"missing"));
    assert!(snap["branch"].is_null());

    let switch = tokio::spawn({
        let hub = hub.clone();
        let cwd = repo.to_string_lossy().into_owned();
        async move { hub.change(Change::New(cwd)).await }
    });
    let req = next(&mut rx, "session/new").await;
    reply(&hub, &req, json!({"sessionId": "s2"}));
    switch.await.unwrap().unwrap();

    let snap = hub.snapshot();
    assert_eq!(snap["branch"], "feat/ui");
}

const SID: &str = "dfb8d112-5152-4be9-a4e5-c02d4369dd39";

fn load_session(session: &str) -> Change {
    Change::Load {
        session: session.into(),
        cwd: String::new(),
        title: String::new(),
    }
}

#[tokio::test]
async fn active_delete_is_canonical_and_keeps_the_same_connection_usable() {
    for action in ["new", "workspace", "load"] {
        let (tmp, hub, mut rx) = setup();
        let other = tmp.path().join("other");
        std::fs::create_dir(&other).unwrap();
        let upper = SID.to_uppercase();
        let dir = {
            let mut s = hub.lock();
            s.session = Some(SID.into());
            s.sessions
                .push(json!({"sessionId":upper, "cwd":tmp.path()}));
            s.archived.insert(upper.clone());
            s.dir.clone()
        };
        let db = dir.join("conversations").join(format!("{SID}.db"));
        std::fs::create_dir_all(db.parent().unwrap()).unwrap();
        std::fs::write(&db, b"db").unwrap();
        hub.delete_session(&upper).await.unwrap();
        assert!(!db.exists());
        assert_eq!(
            storage::read_json(&dir.join(DELETED)).unwrap().unwrap(),
            json!([SID])
        );
        assert_eq!(hub.snapshot()["status"], "connected");
        assert!(hub.session().is_empty());
        assert!(hub.lock().archived.is_empty());
        assert!(hub.lock().sessions.is_empty());
        for id in [upper, SID.replace('-', "")] {
            assert_eq!(hub.change(load_session(&id)).await.unwrap_err().status, 409);
        }
        assert!(hub
            .change(Change::Config {
                session: "".into(),
                config: "mode".into(),
                value: "ask".into()
            })
            .await
            .is_err());
        assert!(rx.try_recv().is_err());
        let op = match action {
            "workspace" => Change::New(other.to_string_lossy().into_owned()),
            "load" => load_session("saved"),
            _ => Change::New(String::new()),
        };
        let h = hub.clone();
        let task = tokio::spawn(async move { h.change(op).await });
        let req = next(
            &mut rx,
            if action == "load" {
                "session/load"
            } else {
                "session/new"
            },
        )
        .await;
        if action == "workspace" {
            assert_eq!(req["params"]["cwd"], json!(other));
        }
        reply(&hub, &req, json!({"sessionId":"fresh"}));
        let target = if action == "load" { "saved" } else { "fresh" };
        // No yield between the reply and notification: the reader must have
        // started buffering even if transition() has not resumed yet.
        update(
            &hub,
            target,
            json!({"sessionUpdate":"session_info_update","title":"just arrived"}),
        );
        task.await.unwrap().unwrap();
        assert_eq!(hub.session(), target);
        assert_eq!(hub.snapshot()["sessionTitle"], "just arrived");
        hub.prompt(&json!({"text":"still connected"})).unwrap();
        next(&mut rx, "session/prompt").await;
        hub.shutdown();
    }
}

#[tokio::test]
async fn failed_media_cleanup_returns_an_error_without_tombstoning() {
    let (tmp, hub, _rx) = setup();
    hub.lock().session = Some(SID.into());
    let store = hub.lock().attachments.clone();
    let scope = store.scope(tmp.path(), tmp.path(), SID);
    let image = scope.register_image(&json!({"data":"R0lGODlh"})).unwrap();
    let id = image["id"].as_str().unwrap();
    let extra = tmp.path().join("files").join(id).join("unowned");
    std::fs::write(&extra, b"leave this alone").unwrap();
    assert_eq!(hub.delete_session(SID).await.unwrap_err().status, 500);
    assert!(extra.is_file());
    assert!(store.open_image(id).is_none());
    assert_eq!(hub.session(), SID);
    assert!(!hub.lock().dir.join(DELETED).exists());
    std::fs::remove_file(extra).unwrap();
    hub.delete_session(SID).await.unwrap();
    assert!(hub.session().is_empty());
}

#[tokio::test]
async fn update_releases_the_hub_during_registration_and_rechecks_its_target() {
    for disconnect in [false, true] {
        let (_tmp, hub, mut rx) = setup();
        hub.prompt(&json!({"text":"image"})).unwrap();
        next(&mut rx, "session/prompt").await;
        let store = hub.lock().attachments.clone();
        let count = store.handle_count();
        let guard = store.lock();
        let reader = hub.clone();
        let worker = std::thread::spawn(move || {
            update(
                &reader,
                "s",
                json!({"sessionUpdate":"agent_message_chunk","content":{"type":"image","data":"R0lGODlh"}}),
            );
        });
        // The scope owns a new store handle before it waits on the store lock.
        let start = std::time::Instant::now();
        loop {
            if store.handle_count() > count {
                if let Ok(mut s) = hub.0.try_lock() {
                    if disconnect {
                        s.generation += 1;
                    } else {
                        s.session = Some("other".into());
                    }
                    break;
                }
            }
            assert!(
                start.elapsed() < Duration::from_secs(3),
                "media I/O held the Hub mutex"
            );
            std::thread::yield_now();
        }
        drop(guard);
        worker.join().unwrap();
        assert_eq!(hub.snapshot()["messages"][1]["blocks"], json!([]));
        hub.shutdown();
    }
}

#[tokio::test]
async fn failed_delete_keeps_the_session_visible_and_retryable() {
    let (_tmp, hub, mut rx) = setup();
    hub.lock().session = Some(SID.to_uppercase());
    let dir = hub.lock().dir.clone();
    let db = dir.join("conversations").join(format!("{SID}.db"));
    std::fs::create_dir_all(&db).unwrap();
    hub.archive(SID, true).unwrap();
    hub.lock().sessions.push(json!({"sessionId":SID}));
    assert_eq!(hub.delete_session(SID).await.unwrap_err().status, 500);
    assert!(!hub.lock().transitioning);
    assert_eq!(hub.session(), SID.to_uppercase());
    assert_eq!(hub.snapshot()["archivedSessions"][0]["sessionId"], SID);
    assert!(!dir.join(DELETED).exists());
    assert!(hub.lock().deleted.is_empty());
    std::fs::remove_dir(&db).unwrap();
    hub.prompt(&json!({"text":"busy"})).unwrap();
    let request = next(&mut rx, "session/prompt").await;
    assert_eq!(hub.delete_session(SID).await.unwrap_err().status, 409);
    reply(&hub, &request, json!({"stopReason":"end_turn"}));
    next(&mut rx, "session/list").await;
    hub.delete_session(SID).await.unwrap();
    assert!(hub.session().is_empty());
}

#[tokio::test]
async fn deleting_a_session_revokes_local_inline_and_uploaded_images() {
    let (tmp, hub, mut rx) = setup();
    hub.lock().session = Some(SID.into());
    let store = hub.lock().attachments.clone();
    let mut upload = store.begin("upload.gif", SID, "test".into()).unwrap();
    upload.write(b"GIF89a-upload").await.unwrap();
    let upload_info = upload.finish().await.unwrap();
    upload.commit();
    hub.prompt(&json!({"attachmentIds":[upload_info.id]}))
        .unwrap();
    let request = next(&mut rx, "session/prompt").await;
    let local = tmp.path().join("reference.gif");
    std::fs::write(&local, b"GIF89a-local").unwrap();
    for content in [
        json!({"type":"image","data":"R0lGODlh"}),
        json!({"type":"image","uri":local}),
    ] {
        update(
            &hub,
            SID,
            json!({"sessionUpdate":"agent_message_chunk","content":content}),
        );
    }
    reply(&hub, &request, json!({"stopReason":"end_turn"}));
    next(&mut rx, "session/list").await;
    let snapshot = hub.snapshot();
    let blocks = snapshot["messages"][1]["blocks"].as_array().unwrap();
    assert_eq!(blocks.len(), 2);
    let mut ids = vec![upload_info.id.as_str()];
    ids.extend(
        blocks
            .iter()
            .map(|b| b["url"].as_str().unwrap().trim_start_matches("/api/media/")),
    );
    assert!(ids.iter().all(|id| store.open_image(id).is_some()));
    hub.delete_session(&SID.to_uppercase()).await.unwrap();
    assert!(ids.iter().all(|id| store.open_image(id).is_none()));
    assert!(local.is_file());
    assert_eq!(
        std::fs::read_dir(tmp.path().join("files")).unwrap().count(),
        0
    );
}

#[tokio::test]
async fn hydration_keeps_late_updates_ordered_and_the_hub_available() {
    let (tmp, hub, mut rx) = setup();
    let h = hub.clone();
    let task = tokio::spawn(async move { h.change(load_session(SID)).await });
    let req = next(&mut rx, "session/load").await;
    let path = tmp.path().join("photo.gif");
    std::fs::write(&path, b"GIF89a").unwrap();
    let text = format!("![photo]({})", url::Url::from_file_path(path).unwrap());
    update(
        &hub,
        SID,
        json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}),
    );
    let store = hub.lock().attachments.clone();
    let (locked, wait_locked) = oneshot::channel();
    let (release, wait_release) = std::sync::mpsc::channel();
    let blocker = tokio::task::spawn_blocking(move || {
        let _guard = store.lock();
        locked.send(()).unwrap();
        wait_release.recv_timeout(Duration::from_secs(5)).unwrap();
    });
    wait_locked.await.unwrap();
    reply(&hub, &req, json!({}));
    timeout(Duration::from_secs(2), async {
        while hub
            .lock()
            .replay
            .as_ref()
            .is_none_or(|r| r.pending.is_none() || !r.stage.messages.is_empty())
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(hub.delete_session(SID).await.unwrap_err().status, 409);
    update(
        &hub,
        SID,
        json!({"sessionUpdate":"session_info_update","title":"late"}),
    );
    for chunk in ["one", "two"] {
        update(
            &hub,
            SID,
            json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":chunk}}),
        );
    }
    update(
        &hub,
        SID,
        json!({"sessionUpdate":"tool_call","toolCallId":"t","content":[{"type":"image","data":"R0lGODlh"}]}),
    );
    assert_eq!(hub.snapshot()["messages"], json!([]));
    release.send(()).unwrap();
    blocker.await.unwrap();
    task.await.unwrap().unwrap();
    let snapshot = hub.snapshot();
    assert_eq!(snapshot["sessionTitle"], "late");
    assert_eq!(snapshot["messages"][0]["text"], format!("{text}onetwo"));
    assert!(snapshot["messages"][0]["blocks"][1]["images"][0]["url"].is_string());
}

#[test]
fn trimmed_replay_uses_original_user_ordinals_and_enriches_existing_images() {
    let (tmp, hub, _rx) = setup();
    let dir = hub.lock().dir.clone();
    let media = hub.lock().attachments.scope(tmp.path(), &dir, SID);
    let logs = dir.join("brain").join(SID).join(".system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    let mut stage = SessionBuffer::default();
    let mut lines = Vec::new();
    for i in 0..122 {
        stage.update(&json!({"sessionUpdate":"user_message_chunk","messageId":i,"content":{"type":"text","text":i.to_string()}}),true,false,&media);
        let mut images = Vec::new();
        if matches!(i, 0 | 2 | 121) {
            for n in 0..if i == 121 { 3 } else { 1 } {
                let file = tmp.path().join(format!("{i}-{n}.gif"));
                std::fs::write(&file, b"GIF89a").unwrap();
                images.push(json!({"uri":file,"mime_type":"image/gif"}));
            }
        }
        lines.push(json!({"type":"USER_INPUT","media":images}).to_string());
    }
    for content in [
        json!({"type":"audio"}),
        json!({"type":"image","data":"R0lGODlh","name":"inline.gif"}),
        json!({"type":"image","name":"placeholder.gif"}),
    ] {
        stage.update(
            &json!({"sessionUpdate":"user_message_chunk","messageId":121,"content":content}),
            true,
            false,
            &media,
        );
    }
    std::fs::write(logs.join("transcript.jsonl"), lines.join("\n")).unwrap();
    let original = stage.messages.last().unwrap().attachments.clone().unwrap();
    for _ in 0..2 {
        stage.hydrate_replayed_user_media(&dir, SID, &media);
        assert_eq!(stage.messages.len(), 120);
        assert_eq!(stage.messages[0].text, "2");
        assert_eq!(
            stage.messages[0].attachments.as_ref().unwrap()[0]["name"],
            "2-0.gif"
        );
        let files = stage.messages.last().unwrap().attachments.as_ref().unwrap();
        assert_eq!(files.len(), 4);
        assert_eq!(files[0]["kind"], "audio");
        assert_eq!(files[1], original[1]);
        assert_eq!(files[2]["id"], original[2]["id"]);
        assert!(files[2]["previewUrl"].is_string());
        assert_eq!(files[3]["name"], "121-2.gif");
    }
    assert!(!json!(stage.messages)
        .to_string()
        .contains("replayUserOrdinal"));
}

#[test]
fn app_projects_reconcile_in_preferred_order_without_persisting_or_switching() {
    let (tmp, hub, _rx) = setup();
    let [a, b, pin] = ["aaa", "bbb", "pin"].map(|name| {
        let path = tmp.path().join(name);
        std::fs::create_dir(&path).unwrap();
        path.to_string_lossy().into_owned()
    });
    let original = hub.snapshot()["cwd"].clone();
    hub.sync_projects(vec![a.clone(), b.clone(), a.clone()]);
    hub.project(&pin, true).unwrap();
    hub.lock().pin(&a).unwrap();
    hub.sync_projects(vec![b.clone(), a.clone()]);
    assert_eq!(hub.lock().default_cwd, b);
    assert_eq!(hub.snapshot()["cwd"], original);
    assert_eq!(hub.session(), "s");
    let snap = hub.snapshot();
    assert_eq!(snap["projects"][1]["cwd"], b);
    assert_eq!(snap["projects"][2]["cwd"], a);
    let path = hub.lock().dir.join(PROJECTS);
    assert_eq!(storage::read_json(&path).unwrap().unwrap(), json!([pin]));
    hub.sync_projects(vec![a.clone()]);
    assert!(!hub.snapshot()["projects"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["cwd"] == b));
    hub.disconnect().unwrap();
    hub.sync_projects(vec![b.clone()]);
    assert_eq!(hub.snapshot()["cwd"], b);
    hub.sync_projects(vec![]);
    assert_eq!(hub.snapshot()["cwd"], pin);
    assert_eq!(hub.snapshot()["projects"].as_array().unwrap().len(), 1);
}
