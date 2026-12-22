use super::*;

#[test]
fn shutdown_preserves_public_preference_and_explicit_lan_clears_it() {
    let dir = crate::fixture();
    let prefs = dir.path().join(PREFS);
    let t = Tunnel::new(3188, dir.path().into(), Ipv4Addr::LOCALHOST).unwrap();
    t.mark_running(&mut t.lock(), "https://demo-3188.test.devtunnels.ms".into());
    t.stop();
    assert_eq!(t.snapshot()["mode"], "lan");
    assert_eq!(
        storage::read_json(&prefs).unwrap().unwrap()["mode"],
        "devtunnel"
    );

    let restarted = Tunnel::new(3188, dir.path().into(), Ipv4Addr::LOCALHOST).unwrap();
    restarted.switch_to_lan().unwrap();
    assert_eq!(storage::read_json(&prefs).unwrap().unwrap()["mode"], "lan");
}

#[tokio::test]
async fn logout_clears_public_preference_even_if_cli_is_missing() {
    let dir = crate::fixture();
    let t = Tunnel::new(3188, dir.path().into(), Ipv4Addr::LOCALHOST).unwrap();
    t.mark_running(&mut t.lock(), "https://demo-3188.test.devtunnels.ms".into());
    assert_eq!(t.logout_devtunnel(None).await.unwrap_err().message, MISSING);
    assert_eq!(t.snapshot()["mode"], "lan");
    assert_eq!(
        storage::read_json(&dir.path().join(PREFS))
            .unwrap()
            .unwrap()["mode"],
        "lan"
    );
}

#[tokio::test]
async fn startup_ignores_missing_invalid_and_lan_preferences() {
    let dir = crate::fixture();
    let prefs = dir.path().join(PREFS);
    for raw in [
        None,
        Some("{"),
        Some("null"),
        Some(r#"{"mode":"other"}"#),
        Some(r#"{"mode":"lan"}"#),
    ] {
        if let Some(raw) = raw {
            fs::write(&prefs, raw).unwrap();
        }
        let t = Tunnel::new(3188, dir.path().into(), Ipv4Addr::LOCALHOST).unwrap();
        t.lock().auth = Auth::new("logged_in");
        t.restore_after_auth(dir.path().join("missing.exe"))
            .await
            .unwrap();
        assert_eq!(t.snapshot()["mode"], "lan");
        assert_eq!(t.snapshot()["status"], "idle");
    }
}

#[tokio::test]
async fn startup_only_launches_for_current_logged_in_public_preference() {
    let dir = crate::fixture();
    let path = dir.path().join("missing.exe");
    storage::save_json(&dir.path().join(PREFS), &json!({"mode":"devtunnel"})).unwrap();
    let t = Tunnel::new(3188, dir.path().into(), Ipv4Addr::LOCALHOST).unwrap();
    assert_eq!(
        t.restore_on_startup(None).await.unwrap_err().message,
        MISSING
    );
    assert_eq!(t.snapshot()["mode"], "lan");
    for auth in [Auth::new("logged_out"), Auth::expired()] {
        t.lock().auth = auth;
        t.restore_after_auth(path.clone()).await.unwrap();
        let snap = t.snapshot();
        assert_eq!(snap["mode"], "lan");
        assert_eq!(snap["status"], "idle");
        assert_eq!(snap["devtunnelAuth"]["status"], "logged_out");
    }

    // A missing executable fails the first persistent-tunnel command deterministically.
    t.lock().auth = parse_auth(r#"{"userName":"me","accountType":"GitHub"}"#, true);
    let err = t.restore_after_auth(path.clone()).await.unwrap_err();
    assert_eq!(err.status, 500);
    assert_eq!(t.snapshot()["status"], "error");
    assert_eq!(t.snapshot()["devtunnelAuth"]["status"], "logged_in");

    t.stop();
    assert_eq!(
        t.restore_after_auth(path).await.unwrap_err().message,
        CANCELLED
    );
    assert_eq!(t.snapshot()["status"], "idle");
}

#[test]
fn pairing_token_rotation_is_persistent_and_atomic() {
    let tmp = crate::fixture();
    let t = Tunnel::new(3188, tmp.path().into(), Ipv4Addr::LOCALHOST).unwrap();
    let pair = tmp.path().join(PAIRING);
    let first = storage::read_json(&pair).unwrap().unwrap()["token"]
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
    let fresh = storage::read_json(&pair).unwrap().unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(t.verify_token(&fresh), Some(2));
    assert_eq!(
        Tunnel::new(3188, tmp.path().into(), Ipv4Addr::LOCALHOST)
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
    let t = Tunnel::new(3188, tmp.path().into(), Ipv4Addr::LOCALHOST).unwrap();
    assert!(t.pairing_url().starts_with("http://127.0.0.1:3188/?token="));
    t.set_ip(Ipv4Addr::new(192, 168, 0, 3));
    let s = t.snapshot();
    assert!(s["pairingUrl"]
        .as_str()
        .unwrap()
        .starts_with("http://192.168.0.3:3188/?token="));
    assert_eq!(s["pairingUrl"], t.pairing_url());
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
async fn cancel_during_discovery_supersedes_start_and_passive_probe() {
    let dir = crate::fixture();
    let t = Tunnel::new(3188, dir.path().into(), Ipv4Addr::LOCALHOST).unwrap();
    t.lock().auth = Auth::new("checking");
    let err = t
        .start_devtunnel(
            || {
                let snap = t.snapshot();
                assert_eq!(snap["mode"], "devtunnel");
                assert_eq!(snap["status"], "starting");
                assert!(t.current(0).is_err());
                t.stop();
                None
            },
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err.message, CANCELLED);
    let snap = t.snapshot();
    assert_eq!(snap["mode"], "lan");
    assert_eq!(snap["status"], "idle");
    assert_eq!(snap["error"], Value::Null);
}

#[tokio::test]
async fn cached_login_is_rechecked_and_rejected_credentials_are_cleared() {
    let dir = crate::fixture();
    let t = Tunnel::new(3188, dir.path().into(), Ipv4Addr::LOCALHOST).unwrap();
    t.lock().auth = Auth::new("logged_in");
    assert_eq!(
        t.start_devtunnel(|| None, false).await.unwrap_err().message,
        MISSING
    );
    let snap = t.snapshot();
    assert_eq!(snap["mode"], "lan");
    assert_eq!(snap["status"], "error");
    assert_eq!(snap["error"], MISSING);
    assert_eq!(snap["devtunnelAuth"]["status"], "error");
    assert_eq!(snap["devtunnelAuth"]["error"], MISSING);
    assert_eq!(snap["devtunnelAuth"]["loggedIn"], false);

    t.lock().auth = Auth::new("logged_in");
    let op = t.lock().generation;
    let output = Output {
        ok: false,
        stdout: String::new(),
        stderr: "Warning\nUnauthorized: token expired".into(),
    };
    let err = output.check_auth().err().unwrap();
    assert_eq!(t.fail(op, err).unwrap_err().message, EXPIRED);
    let s = t.lock();
    assert!(s.auth.token_expired);
    assert!(!s.auth.logged_in);
}

#[tokio::test]
async fn stop_invalidates_old_callbacks_and_login() {
    let tmp = crate::fixture();
    let t = Tunnel::new(3188, tmp.path().into(), Ipv4Addr::LOCALHOST).unwrap();
    let mut old = t.lock().stop.subscribe();
    t.lock().auth = Auth::new("logging_in");
    t.stop();
    assert!(*old.borrow_and_update());
    assert!(t.check_devtunnel_auth(None, 0).await.is_err());
    assert!(t.fail(0, Error::bad("stale")).is_err());
    let snap = t.snapshot();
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

#[test]
fn damaged_pairing_is_not_overwritten() {
    let dir = crate::fixture();
    let path = dir.path().join(PAIRING);
    for bytes in ["{", "null", r#"{"token":"short"}"#] {
        fs::write(&path, bytes).unwrap();
        assert!(Tunnel::new(3188, dir.path().into(), Ipv4Addr::LOCALHOST).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), bytes);
    }
}

#[tokio::test(start_paused = true)]
async fn startup_deadline_stops_only_unready_host() {
    let dir = crate::fixture();
    let t = Tunnel::new(3188, dir.path().into(), Ipv4Addr::LOCALHOST).unwrap();
    t.lock().status = "starting";
    assert_eq!(
        t.start_devtunnel(|| None, false).await.unwrap_err().status,
        409
    );
    for status in ["running", "starting"] {
        let stop = {
            let mut s = t.lock();
            s.status = status;
            s.stop.subscribe()
        };
        t.watch_startup(0, stop.clone()).await;
        assert_eq!(*stop.borrow(), status == "starting");
    }
    assert_eq!(t.snapshot()["status"], "error");
}

#[test]
fn select_interfaces_filters_fake_ip_tun_and_prefers_real_lan() {
    let picked = select_interfaces(vec![
        ("Loopback".into(), IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))),
        ("Mihomo".into(), IpAddr::V4(Ipv4Addr::new(198, 18, 0, 1))),
        (
            "Unknown Tun".into(),
            IpAddr::V4(Ipv4Addr::new(198, 19, 0, 2)),
        ),
        ("Sing-Box".into(), IpAddr::V4(Ipv4Addr::new(172, 19, 0, 1))),
        (
            "Tailscale".into(),
            IpAddr::V4(Ipv4Addr::new(100, 100, 1, 2)),
        ),
        ("WLAN".into(), IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20))),
        ("Ethernet".into(), IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5))),
    ]);
    assert_eq!(picked[0], Ipv4Addr::new(192, 168, 1, 20));
    assert_eq!(picked[1], Ipv4Addr::new(10, 0, 0, 5));
    assert!(!picked.contains(&Ipv4Addr::new(198, 18, 0, 1)));
    assert!(!picked.contains(&Ipv4Addr::new(198, 19, 0, 2)));
}

#[test]
fn parse_tunnel_list_accepts_empty_account_warning_and_surfaces_errors() {
    let empty = Output {
        ok: true,
        stdout: r#"{"warning":"No tunnels found."}"#.into(),
        stderr: String::new(),
    };
    assert!(parse_tunnel_list(&empty).unwrap().is_empty());

    let populated = Output {
        ok: true,
        stdout: r#"{"tunnels":[{"tunnelId":"demo.jpe1"}]}"#.into(),
        stderr: String::new(),
    };
    assert_eq!(parse_tunnel_list(&populated).unwrap().len(), 1);

    let failed = Output {
        ok: false,
        stdout: String::new(),
        stderr: "Unauthorized: token expired\n".into(),
    };
    let err = parse_tunnel_list(&failed).unwrap_err();
    assert!(err.message.contains("Unauthorized: token expired"));
}
