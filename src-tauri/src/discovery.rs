use serde_json::{json, Value};
use std::{
    env,
    ffi::OsString,
    path::{Path, PathBuf},
    time::Instant,
};

pub fn child_environment() -> impl Iterator<Item = (OsString, OsString)> {
    env::vars_os().filter(|(key, _)| {
        !matches!(
            key.to_string_lossy().to_ascii_uppercase().as_str(),
            "AGY_DESK_ADMIN_TOKEN" | "AGY_DESK_RUNTIME_FILE"
        )
    })
}

fn executable(name: &str) -> String {
    format!("{name}{}", env::consts::EXE_SUFFIX)
}

fn in_path(name: &str) -> Option<PathBuf> {
    env::split_paths(&env::var_os("PATH")?)
        .filter(|p| p.is_absolute())
        .map(|p| p.join(executable(name)))
        .find(|p| p.is_file())
}

// The normal Tauri installation supplies this resource. A portable copy of
// just the release EXE can provision it next to itself when no CLI is found.
#[cfg(all(windows, any(not(debug_assertions), test)))]
fn provision_tunnel(base: &Path, bytes: &[u8]) -> std::io::Result<PathBuf> {
    use crate::storage;
    use std::{fs, io::Write};
    let bin = base.join("bin");
    storage::ensure_dir(&bin)?;
    let destination = bin.join("devtunnel.exe");
    let tmp = bin.join(format!("{}.tmp", crate::id()));
    let mut file = storage::exclusive(&tmp)?;
    let result = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        // Publish only complete bytes, without replacing a concurrent install.
        fs::hard_link(&tmp, &destination)
    })();
    let _ = fs::remove_file(tmp);
    result.map(|_| destination)
}

#[derive(Clone)]
pub struct Discovery {
    pub agy: Option<PathBuf>,
    pub devtunnel: Option<PathBuf>,
    pub agents: Value,
    pub tools: Value,
    checked: Instant,
}

impl Discovery {
    pub fn find(resources: &Path) -> Self {
        let agy = in_path("agy").or_else(|| {
            env::var_os("LOCALAPPDATA")
                .map(|p| PathBuf::from(p).join("agy/bin/agy.exe"))
                .filter(|p| p.is_file())
        });
        let codex = in_path("codex");
        let exe = env::current_exe().ok();
        let devtunnel = [
            Some(resources),
            exe.as_deref().and_then(Path::parent),
            Path::new(env!("CARGO_MANIFEST_DIR")).parent(),
        ]
        .into_iter()
        .flatten()
        .map(|p| p.join("bin").join(executable("devtunnel")))
        .find(|p| p.is_file())
        .or_else(|| in_path("devtunnel"));
        #[cfg(all(windows, not(debug_assertions)))]
        let devtunnel = devtunnel.or_else(|| {
            let base = exe.as_deref()?.parent()?;
            provision_tunnel(base, include_bytes!("../../bin/devtunnel.exe")).ok()
        });
        let agents = json!([
            {"id":"agy","name":"Antigravity","cli":"agy","protocol":"ACP v1","found":agy.is_some(),
                "path":agy,"enabled":true,"disabledReason":null},
            {"id":"codex","name":"Codex","cli":"codex","protocol":"App Server","found":codex.is_some(),
                "path":codex,"enabled":false,"disabledReason":"暂未启用"}
        ]);
        let tools = json!({"devtunnel":devtunnel,"cloudflared":in_path("cloudflared"),"frpc":in_path("frpc")});
        Self {
            agy,
            devtunnel,
            agents,
            tools,
            checked: Instant::now(),
        }
    }

    pub fn stale(&self) -> bool {
        self.checked.elapsed().as_secs() >= 15
    }
}

#[cfg(all(test, windows))]
#[test]
fn portable_resource_is_complete_and_does_not_overwrite_existing_files() {
    let tmp = crate::fixture();
    let path = provision_tunnel(tmp.path(), b"fixture").unwrap();
    assert!(provision_tunnel(tmp.path(), b"replacement").is_err());
    assert_eq!(std::fs::read(&path).unwrap(), b"fixture");
    assert_eq!(
        std::fs::read_dir(path.parent().unwrap()).unwrap().count(),
        1
    );
}
