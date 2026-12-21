use super::*;

#[test]
fn pairing_token_rotation_is_persistent_and_atomic() {
    let tmp = crate::fixture();
    let t = Tunnel::new(3188, tmp.path().into()).unwrap();
    let pair = tmp.path().join(PAIRING);
    let first = storage::read_json(&pair)["token"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(first.len(), 32);
    assert_eq!(t.verify_token(&first), Some(1));
    assert_eq!(t.verify_token(""), None);
    let mut changes = t.rotation.subscribe();
    t.rotate_token().unwrap();
    assert_eq!(*changes.borrow_and_update(), 2);
    assert_eq!(t.verify_token(&first), None);
    let fresh = storage::read_json(&pair)["token"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(t.verify_token(&fresh), Some(2));
    assert_eq!(
        Tunnel::new(3188, tmp.path().into())
            .unwrap()
            .verify_token(&fresh),
        Some(1)
    );
    fs::rename(&pair, tmp.path().join("old")).unwrap();
    fs::create_dir(&pair).unwrap();
    assert!(t.rotate_token().is_err());
    assert!(!changes.has_changed().unwrap());
    assert_eq!(t.verify_token(&fresh), Some(2));
    assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 2);
}
#[test]
fn native_qr_and_lan_urls() {
    let tmp = crate::fixture();
    let t = Tunnel::new(3188, tmp.path().into()).unwrap();
    t.set_ip(Ipv4Addr::new(192, 168, 0, 3));
    let s = t.snapshot(true);
    assert_eq!(s["lanUrl"], "http://192.168.0.3:3188");
    assert_eq!(s["lanPairingUrl"], s["pairingUrl"]);
    let qr = qr_data_url(&t.pairing_url()).unwrap();
    let png = STANDARD
        .decode(qr.strip_prefix("data:image/png;base64,").unwrap())
        .unwrap();
    assert_eq!(image::load_from_memory(&png).unwrap().width(), 280);
}
#[test]
fn structured_headers_port_and_legacy_description() {
    let mut t = json!({"ports":[{"portNumber":3188,"protocol":"http","headerOptionDescription":"  (Host:unchanged, Origin:unchanged))"}]});
    assert!(has_dedicated_port(&t, 3188));
    assert!(!has_dedicated_port(&t, 3189));
    t["ports"][0]["options"] = json!({"isOriginHeaderUnchanged":false});
    assert!(!has_dedicated_port(&t, 3188));
    t["ports"][0] = json!({"portNumber":"3188","protocol":"HTTP","hostHeader":"unchanged"});
    t["options"] = json!({"isOriginHeaderUnchanged":true});
    assert!(has_dedicated_port(&t, 3188));
    t["ports"][0]["protocol"] = "https".into();
    assert!(!has_dedicated_port(&t, 3188));
    t["ports"][0]["protocol"] = "http".into();
    t["ports"][0]["hostHeader"] = "localhost".into();
    assert!(!has_dedicated_port(&t, 3188));
    t["ports"][0]["hostHeader"] = "unchanged".into();
    t["ports"]
        .as_array_mut()
        .unwrap()
        .push(json!({"portNumber":80}));
    assert!(!has_dedicated_port(&t, 3188));
}
#[test]
fn public_url_matches_only_dedicated_port() {
    let u = "https://demo-3188.test.devtunnels.ms";
    assert_eq!(
        extract_devtunnel_public_url(&format!("https://demo-3189.test.devtunnels.ms/ {u}/"), 3188)
            .as_deref(),
        Some(u)
    );
    for bad in [
        format!("{u}:443"),
        format!("{u}.invalid"),
        u.replace("3188", "13188"),
        u.replace("3188", "3188-inspect"),
    ] {
        assert!(extract_devtunnel_public_url(&bad, 3188).is_none());
    }
}
#[test]
fn authentication_and_expired_tokens() {
    for msg in [
        "GitHub token refresh failed.",
        "token expired",
        "login expired",
        "token has expired",
    ] {
        let auth = parse_auth(msg, false);
        assert_eq!(auth.status, "logged_out");
        assert_eq!(auth.error.as_deref(), Some(EXPIRED));
        assert!(auth.token_expired);
        assert!(!auth.logged_in);
    }
    for raw in [
        "Logged in as me using GitHub.",
        r#"message {"status":"Logged in as me using GitHub."}"#,
        r#"{"userName":"me","accountType":"GitHub"}"#,
    ] {
        let auth = parse_auth(raw, true);
        assert!(auth.logged_in);
        assert_eq!(auth.account.as_deref(), Some("me"));
        assert_eq!(auth.provider.as_deref(), Some("GitHub"));
    }
    assert_eq!(parse_auth("not logged in", true).status, "logged_out");
    assert_eq!(parse_auth("unknown", true).status, "error");
    assert_eq!(
        parse_auth(r#"{"loggedIn":false}"#, true).status,
        "logged_out"
    );
    assert_eq!(
        device_code("Go to https://github.com/login/device, and enter the code: ABCD-1234"),
        Some(("https://github.com/login/device".into(), "ABCD-1234".into()))
    );
    assert!(device_code("enter the code: ABCD-1234").is_none());
}
#[tokio::test]
async fn stop_invalidates_old_callbacks_and_login() {
    let tmp = crate::fixture();
    let t = Tunnel::new(3188, tmp.path().into()).unwrap();
    let mut old = t.lock().stop.subscribe();
    t.lock().auth = Auth::new("logging_in");
    t.stop();
    assert!(*old.borrow_and_update());
    assert!(t.check_devtunnel_auth(None, 0).await.is_err());
    assert!(t.fail(0, Error::bad("stale")).is_err());
    let snap = t.snapshot(true);
    assert_eq!(snap["status"], "idle");
    assert_eq!(snap["devtunnelAuth"]["status"], "logged_out");
    assert_eq!(snap["error"], Value::Null);
}
#[test]
fn empty_updater_key_skips_registration() {
    let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    let value = &config["plugins"]["updater"];
    assert_eq!(
        crate::updater_enabled(Some(value)),
        !text(&value["pubkey"]).trim().is_empty()
    );
    assert!(!crate::updater_enabled(Some(&json!({"pubkey":""}))));
    assert!(!crate::updater_enabled(None));
    assert!(crate::updater_enabled(Some(&json!({"pubkey":"key"}))));
}
