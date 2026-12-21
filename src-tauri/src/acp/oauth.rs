use crate::{
    storage::{self, Stat},
    Error, Result,
};
use serde_json::{json, Value};
use std::{fs, io, path::Path};

const TOKEN: &str = "antigravity-oauth-token";

fn token_stat(path: &Path) -> Result<Option<Stat>> {
    match storage::open_regular(path) {
        Ok(file) => Ok(Some(storage::stat(&file)?)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(Error::bad("OAuth 凭据必须是普通文件")),
    }
}

fn email(path: &Path) -> Result<String> {
    let v: Value = serde_json::from_reader(storage::open_regular(path)?)
        .map_err(|_| Error::bad("OAuth 凭据格式无效"))?;
    Ok(v["id_token_email"].as_str().unwrap_or("").trim().into())
}

pub fn profile(dir: &Path) -> Value {
    let local = dir.join(TOKEN);
    let cli = dir.parent().unwrap().join("antigravity-cli").join(TOKEN);
    let path = if local.exists() { local } else { cli };
    if storage::check_dir(dir.parent().unwrap()).is_err()
        || storage::check_dir(path.parent().unwrap()).is_err()
    {
        return Value::Null;
    }
    let Ok(email) = email(&path) else {
        return Value::Null;
    };
    if email.is_empty() {
        return Value::Null;
    }
    let name = email
        .split('@')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(&email);
    json!({"email":email,"name":name,"initial":name.chars().take(1).collect::<String>().to_uppercase()})
}

fn unchanged(path: &Path, previous: Option<Stat>) -> Result<()> {
    // Creating the temporary hard link itself increments the link count.
    let marker = |s: Stat| (s.id, s.modified, s.size);
    if token_stat(path)?.map(marker) != previous.map(marker) {
        return Err(Error::conflict("OAuth 凭据已变更，请重试"));
    }
    Ok(())
}

fn replace(from: &Path, to: &Path, src: Stat, dst: Option<Stat>) -> Result<()> {
    let tmp = to.with_file_name(format!("{}.tmp", crate::id()));
    match fs::hard_link(from, &tmp) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::CrossesDevices => {
            let mut input = storage::open_regular(from)?;
            let mut output = storage::exclusive(&tmp)?;
            if let Err(err) = io::copy(&mut input, &mut output).and_then(|_| output.sync_all()) {
                drop(output);
                let _ = fs::remove_file(tmp);
                return Err(err.into());
            }
        }
        Err(e) => return Err(e.into()),
    }
    let result = (|| {
        unchanged(from, Some(src))?;
        unchanged(to, dst)?;
        fs::rename(&tmp, to)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

pub fn sync(dir: &Path) -> Result<()> {
    storage::ensure_dir(dir)?;
    let cli = dir.parent().unwrap().join("antigravity-cli");
    if let Err(e) = storage::check_dir(&cli) {
        if e.kind() != io::ErrorKind::NotFound {
            return Err(Error::bad("OAuth 凭据目录不能是符号链接或联接点"));
        }
    }
    let source = cli.join(TOKEN);
    let target = dir.join(TOKEN);
    let src = token_stat(&source)?;
    let dst = token_stat(&target)?;
    let Some(src) = src else {
        if dst.is_some() {
            unchanged(&target, dst)?;
            fs::remove_file(target)?;
        }
        return Ok(());
    };
    if let Some(local) = dst {
        if src.id == local.id {
            return Ok(());
        }
        let account = email(&source)?.to_lowercase();
        let desk = email(&target)?.to_lowercase();
        if !account.is_empty() && account == desk && local.modified > src.modified {
            return replace(&target, &source, local, Some(src));
        }
    }
    replace(&source, &target, src, dst)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn login_change_refresh_and_logout() {
        let tmp = crate::fixture();
        let src = tmp.path().join("antigravity-cli").join(TOKEN);
        let dir = tmp.path().join("agy-desk");
        let dst = dir.join(TOKEN);
        let save = |path: &Path, mail: &str, n: u8| {
            storage::save_json(path, &json!({"id_token_email":mail,"n":n})).unwrap()
        };
        save(&src, "a@example.com", 1);
        sync(&dir).unwrap();
        assert_eq!(
            token_stat(&src).unwrap().unwrap().id,
            token_stat(&dst).unwrap().unwrap().id
        );
        save(&dst, "A@example.com", 2);
        let future = std::time::SystemTime::now() + std::time::Duration::from_secs(100);
        fs::OpenOptions::new()
            .write(true)
            .open(&dst)
            .unwrap()
            .set_modified(future)
            .unwrap();
        sync(&dir).unwrap();
        assert_eq!(storage::read_json(&src).unwrap().unwrap()["n"], 2);
        let old = token_stat(&src).unwrap();
        save(&src, "different@example.com", 3);
        assert!(unchanged(&src, old).is_err());
        sync(&dir).unwrap();
        assert_eq!(profile(&dir)["email"], "different@example.com");
        fs::remove_file(src).unwrap();
        sync(&dir).unwrap();
        assert!(!dst.exists());
    }
}
