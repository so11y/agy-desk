use serde_json::Value;
use std::{
    env,
    ffi::OsString,
    path::{Path, PathBuf},
};
use url::Url;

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
}

impl Discovery {
    pub fn find(resources: &Path) -> Self {
        let agy = in_path("agy").or_else(|| {
            env::var_os("LOCALAPPDATA")
                .map(|p| PathBuf::from(p).join("agy/bin/agy.exe"))
                .filter(|p| p.is_file())
        });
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
        Self { agy, devtunnel }
    }
}

pub fn app_workspace_projects(home: &Path, roaming: Option<&Path>) -> Vec<String> {
    let projects_dir = home.join(".gemini").join("config").join("projects");
    let mut preferred = Vec::new();
    if let Some(storage) = roaming.map(|r| r.join("Antigravity").join("app_storage.json")) {
        if let Ok(raw) = std::fs::read_to_string(&storage) {
            if let Ok(data) = serde_json::from_str::<Value>(&raw) {
                for key in ["new-convo-last-selected-project", "lastCreatedProjectId"] {
                    if let Some(id) = data[key].as_str().filter(|s| {
                        !s.is_empty()
                            && s.chars()
                                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
                    }) {
                        preferred.push(id.to_owned());
                    }
                }
            }
        }
    }
    let mut dirs = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push_dir = |dir: String| {
        let key = if cfg!(windows) {
            dir.to_lowercase()
        } else {
            dir.clone()
        };
        if seen.insert(key) {
            dirs.push(dir);
        }
    };
    for id in &preferred {
        if let Some(dir) = read_project_dir(&projects_dir.join(format!("{id}.json"))) {
            push_dir(dir);
        }
    }
    if let Ok(entries) = std::fs::read_dir(&projects_dir) {
        let mut extras: Vec<String> = entries
            .flatten()
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("json"))
            .filter_map(|e| read_project_dir(&e.path()))
            .collect();
        extras.sort_by_key(|p| {
            Path::new(p)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(p)
                .to_lowercase()
        });
        for dir in extras {
            push_dir(dir);
        }
    }
    dirs
}

fn read_project_dir(path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let proj: Value = serde_json::from_str(&raw).ok()?;
    if proj.get("sidecar").is_some_and(|v| !v.is_null()) {
        return None;
    }
    if proj["name"]
        .as_str()
        .is_some_and(|n| n.starts_with("antigravity-temp-"))
    {
        return None;
    }
    let resources = proj["projectResources"]["resources"].as_array()?;
    for item in resources {
        let Some(uri) = item["gitFolder"]["folderUri"]
            .as_str()
            .or_else(|| item["folderUri"].as_str())
        else {
            continue;
        };
        if let Some(dir) = folder_uri_to_dir(uri) {
            return Some(dir);
        }
    }
    None
}

pub fn git_branch(dir: &Path) -> Option<String> {
    use crate::storage;
    use std::io::Read;
    fn read(path: &Path) -> Option<String> {
        let mut text = String::new();
        storage::open_regular(path)
            .ok()?
            .take(8193)
            .read_to_string(&mut text)
            .ok()?;
        (text.len() <= 8192).then_some(text)
    }
    storage::check_local_dir(dir).ok()?;
    let dot_git = dir.join(".git");
    let git_dir = if storage::check_dir(&dot_git).is_ok() {
        dot_git
    } else {
        let pointer = read(&dot_git)?;
        let gitdir = pointer.trim().strip_prefix("gitdir:")?.trim();
        if gitdir.is_empty()
            || gitdir.starts_with("//")
            || gitdir.starts_with(r"\\")
            || gitdir.chars().any(char::is_control)
        {
            return None;
        }
        let full = dir.join(gitdir);
        storage::check_local_dir(&full).ok()?;
        full
    };
    let head = read(&git_dir.join("HEAD"))?;
    let trimmed = head.trim();
    if let Some(branch) = trimmed.strip_prefix("ref: refs/heads/") {
        Some(branch.to_owned())
    } else if trimmed.len() >= 7 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(trimmed[..7].to_owned())
    } else {
        None
    }
}

fn folder_uri_to_dir(uri: &str) -> Option<String> {
    let trimmed = uri.trim();
    let parsed = Url::parse(trimmed).ok().and_then(|u| u.to_file_path().ok());
    let candidate = if let Some(path) = parsed {
        path
    } else {
        let rest = trimmed
            .strip_prefix("file://")
            .or_else(|| trimmed.strip_prefix("FILE://"))?;
        let stripped = rest.strip_prefix('/').unwrap_or(rest);
        let decoded = percent_encoding::percent_decode_str(stripped)
            .decode_utf8()
            .ok()?;
        PathBuf::from(decoded.as_ref())
    };
    candidate
        .is_dir()
        .then(|| candidate.to_string_lossy().into_owned())
}

#[cfg(test)]
#[test]
fn worktree_gitdir_requires_local_ancestors_and_a_regular_head() {
    let tmp = crate::fixture();
    let worktree = tmp.path().join("worktree");
    let target = tmp.path().join("repo").join("metadata");
    std::fs::create_dir_all(&worktree).unwrap();
    std::fs::create_dir_all(&target).unwrap();
    let pointer = worktree.join(".git");
    let head = target.join("HEAD");
    std::fs::write(&head, "ref: refs/heads/worktree/example\n").unwrap();
    for path in [Path::new("../repo/metadata"), target.as_path()] {
        std::fs::write(&pointer, format!("gitdir: {}\n", path.display())).unwrap();
        assert_eq!(git_branch(&worktree).as_deref(), Some("worktree/example"));
    }
    std::fs::write(&head, "0123456789abcdef\n").unwrap();
    assert_eq!(git_branch(&worktree).as_deref(), Some("0123456"));
    for path in [
        r"\\server\share\metadata",
        "//server/share/metadata",
        r"\\?\UNC\server\share",
        "",
    ] {
        std::fs::write(&pointer, format!("gitdir: {path}")).unwrap();
        assert_eq!(git_branch(&worktree), None);
    }
    #[cfg(windows)]
    assert!(std::process::Command::new("cmd.exe")
        .current_dir(tmp.path())
        .args(["/d", "/c", "mklink", "/J", "alias", "repo"])
        .output()
        .unwrap()
        .status
        .success());
    #[cfg(unix)]
    std::os::unix::fs::symlink(tmp.path().join("repo"), tmp.path().join("alias")).unwrap();
    std::fs::write(&pointer, "gitdir: ../alias/metadata").unwrap();
    assert_eq!(git_branch(&worktree), None);
    std::fs::write(&pointer, "gitdir: ../repo/metadata").unwrap();
    std::fs::remove_file(&head).unwrap();
    std::fs::create_dir(&head).unwrap();
    assert_eq!(git_branch(&worktree), None);
}

#[cfg(test)]
#[test]
fn app_workspace_dir_reads_last_selected_project_folder() {
    let tmp = crate::fixture();
    let workspace = tmp.path().join("my-project");
    let second = tmp.path().join("alpha-project");
    std::fs::create_dir_all(workspace.join(".git")).unwrap();
    std::fs::write(
        workspace.join(".git").join("HEAD"),
        "ref: refs/heads/main\n",
    )
    .unwrap();
    std::fs::create_dir_all(&second).unwrap();
    let roaming = tmp.path().join("roaming");
    std::fs::create_dir_all(roaming.join("Antigravity")).unwrap();
    std::fs::write(
        roaming.join("Antigravity").join("app_storage.json"),
        serde_json::json!({"new-convo-last-selected-project": "proj-1"}).to_string(),
    )
    .unwrap();
    let home = tmp.path().join("home");
    let projects = home.join(".gemini").join("config").join("projects");
    std::fs::create_dir_all(&projects).unwrap();
    let uri1 = Url::from_file_path(&workspace).unwrap().to_string();
    let uri2 = Url::from_file_path(&second).unwrap().to_string();
    std::fs::write(
        projects.join("proj-1.json"),
        serde_json::json!({"name":"my-project","projectResources":{"resources":[{"gitFolder":{"folderUri":uri1}}]}})
            .to_string(),
    )
    .unwrap();
    std::fs::write(
        projects.join("proj-2.json"),
        serde_json::json!({"name":"alpha-project","projectResources":{"resources":[{"folderUri":uri2}]}})
            .to_string(),
    )
    .unwrap();
    std::fs::write(
        projects.join("sidecar.json"),
        serde_json::json!({"name":"swarm/board","sidecar":{"sidecarId":"swarm/board"}}).to_string(),
    )
    .unwrap();
    let list = app_workspace_projects(&home, Some(&roaming));
    assert_eq!(list.len(), 2);
    assert_eq!(PathBuf::from(&list[0]), workspace);
    assert_eq!(PathBuf::from(&list[1]), second);
    assert_eq!(git_branch(&workspace).as_deref(), Some("main"));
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
