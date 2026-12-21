use std::{io, path::Path, process::Stdio};
use tokio::process::{Child, Command};

/// The last job handle belongs to the supervising task. Dropping it also
/// terminates grandchildren that have inherited pipes from the CLI.
pub struct ChildJob {
    #[cfg(windows)]
    _handle: std::os::windows::io::OwnedHandle,
}

impl ChildJob {
    #[cfg(windows)]
    fn assign(child: &Child) -> io::Result<Self> {
        use std::os::windows::io::{FromRawHandle, OwnedHandle};
        use windows_sys::Win32::System::JobObjects::*;
        let process = child
            .raw_handle()
            .ok_or_else(|| io::Error::other("子进程已退出"))?;
        // SAFETY: CreateJobObjectW returns a new non-inheritable kernel handle.
        // The process is borrowed from child; both handles outlive assignment.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err(io::Error::last_os_error());
            }
            let handle = OwnedHandle::from_raw_handle(job);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of!(info).cast(),
                std::mem::size_of_val(&info) as u32,
            ) == 0
                || AssignProcessToJobObject(job, process) == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(Self { _handle: handle })
        }
    }

    #[cfg(not(windows))]
    fn assign(_: &Child) -> io::Result<Self> {
        Ok(Self {})
    }

    pub fn spawn(path: &Path, args: &[&str], cwd: Option<&str>) -> io::Result<(Child, Self)> {
        let mut cmd = Command::new(path);
        cmd.args(args)
            .env_clear()
            .envs(crate::discovery::child_environment())
            .kill_on_drop(true)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(cwd) = cwd {
            cmd.current_dir(cwd).stdin(Stdio::piped());
        } else {
            cmd.stdin(Stdio::null());
        }
        #[cfg(windows)]
        cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        let child = cmd.spawn()?;
        let job = Self::assign(&child)?;
        Ok((child, job))
    }
}

#[cfg(all(test, windows))]
#[tokio::test]
async fn closing_job_terminates_a_waiting_native_child() {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let cmd = Path::new(r"C:\Windows\System32\cmd.exe");
    let cwd = env!("CARGO_MANIFEST_DIR");
    let (mut child, job) = ChildJob::spawn(
        cmd,
        &["/d", "/q", "/c", "echo ready & set /p line="],
        Some(cwd),
    )
    .unwrap();
    let _keep_open = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let deadline = std::time::Duration::from_secs(5);
    let line = tokio::time::timeout(deadline, lines.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(line.trim(), "ready");
    assert!(child.try_wait().unwrap().is_none());
    drop(job);
    tokio::time::timeout(deadline, child.wait())
        .await
        .unwrap()
        .unwrap();
}
