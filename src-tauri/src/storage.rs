use serde_json::Value;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::Path,
    time::SystemTime,
};

pub fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        meta.is_symlink()
    }
}

pub fn check_dir(path: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() || is_link(&meta) {
        return Err(io::Error::other("目录不能是链接或联接点"));
    }
    Ok(())
}

// Reject remote paths before any metadata lookup. Check from the drive root
// downwards so no lookup traverses an unchecked junction.
pub fn check_local_dir(path: &Path) -> io::Result<()> {
    if !path.is_absolute() {
        return Err(io::Error::other("需要本机绝对路径"));
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return Err(io::Error::other("无效的盘符"));
        };
        let Prefix::Disk(drive) = prefix.kind() else {
            return Err(io::Error::other("不支持网络或设备路径"));
        };
        let root = [drive as u16, 58, 92, 0];
        // SAFETY: root is a NUL-terminated drive root.
        if !matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3 | 5 | 6) {
            return Err(io::Error::other("不支持网络驱动器"));
        }
    }
    for dir in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        check_dir(dir)?;
    }
    Ok(())
}

pub fn ensure_dir(path: &Path) -> io::Result<()> {
    if let Some(p) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        ensure_dir(p)?;
    }
    match check_dir(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let builder = fs::DirBuilder::new();
            #[cfg(unix)]
            let builder = {
                use std::os::unix::fs::DirBuilderExt;
                let mut b = builder;
                b.mode(0o700);
                b
            };
            if let Err(e) = builder.create(path) {
                if e.kind() != io::ErrorKind::AlreadyExists {
                    return Err(e);
                }
            }
            check_dir(path)
        }
        res => res,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Identity(pub u64, pub u64);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stat {
    pub id: Identity,
    pub links: u64,
    pub modified: SystemTime,
    pub size: u64,
}

pub fn stat(file: &File) -> io::Result<Stat> {
    let meta = file.metadata()?;
    if is_link(&meta) {
        return Err(io::Error::other("不允许重解析点"));
    }
    #[cfg(windows)]
    let (id, links) = {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::*;
        // SAFETY: file owns the handle and the API initializes the whole structure on success.
        let mut info = std::mem::MaybeUninit::uninit();
        let info = unsafe {
            if GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) == 0 {
                return Err(io::Error::last_os_error());
            }
            info.assume_init()
        };
        (
            Identity(
                info.dwVolumeSerialNumber as u64,
                (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
            ),
            u64::from(info.nNumberOfLinks),
        )
    };
    #[cfg(unix)]
    let (id, links) = {
        use std::os::unix::fs::MetadataExt;
        (Identity(meta.dev(), meta.ino()), meta.nlink())
    };
    Ok(Stat {
        id,
        links,
        modified: meta.modified()?,
        size: meta.len(),
    })
}

pub fn dir_id(path: &Path) -> io::Result<Identity> {
    check_dir(path)?;
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::*;
        opts.custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    }
    Ok(stat(&opts.open(path)?)?.id)
}

pub fn open_regular(path: &Path) -> io::Result<File> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || is_link(&meta) {
        return Err(io::Error::other("必须是普通文件"));
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let f = opts.open(path)?;
    let m = f.metadata()?;
    if !m.is_file() || is_link(&m) {
        return Err(io::Error::other("文件已变更"));
    }
    Ok(f)
}

pub fn exclusive(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

pub fn read_json(path: &Path) -> io::Result<Option<Value>> {
    match open_regular(path) {
        Ok(file) => serde_json::from_reader(file).map(Some).map_err(|err| {
            io::Error::new(
                err.io_error_kind().unwrap_or(io::ErrorKind::InvalidData),
                format!("无法读取配置 {}：{err}", path.display()),
            )
        }),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

pub fn save_json(path: &Path, value: &Value) -> io::Result<()> {
    let parent = path.parent().unwrap();
    ensure_dir(parent)?;
    let tmp = parent.join(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut file = exclusive(&tmp)?;
    let result = (|| {
        file.write_all(&serde_json::to_vec_pretty(value)?)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

#[cfg(test)]
#[test]
fn config_missing_invalid_or_unreadable_are_distinct() {
    let tmp = crate::fixture();
    let path = tmp.path().join("settings.json");
    assert!(read_json(&path).unwrap().is_none());
    fs::write(&path, "{").unwrap();
    assert_eq!(
        read_json(&path).unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), "{");
    assert!(read_json(tmp.path()).is_err());
}
