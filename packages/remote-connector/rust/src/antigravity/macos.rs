//! =============================================================================
//! AGENT-CODE-HOOK | 修改本文件前必读
//! =============================================================================
//! [功能概念] RH-73 · macOS Antigravity Desktop
//! [代码职责] 识别本机应用版本，在当前用户和设备档案内连接 App 托管的 Sidecar。
//! [权威文档] Agent Chamber plans/remote-harness-sessions-prototype.md §12.45–48
//! [关键不变量] 不从项目或消息读取程序路径。端点只由持锁的 Sidecar 建立。
//!   连接时核对系统提供的用户与 PID，交换业务数据前由 sidecar.rs 核对程序。
//! [修改检查]
//!   □ 已读 [权威文档]，确认修改符合设计意图
//!   □ 已核对 [关键不变量] 与停用、重启后原目标的影响面
//!   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
//!   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
//! =============================================================================
use crate::{control, local_files as files, vault};
use anyhow::{ensure, Context, Result};
use std::{
    ffi::{CStr, OsStr},
    fs::{self, File},
    os::unix::{
        ffi::OsStrExt,
        fs::{FileTypeExt, MetadataExt, PermissionsExt},
    },
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
};
use tokio::net::{UnixListener, UnixStream};

const APP: &str = "/Applications/Antigravity.app/Contents";

pub(super) fn executable() -> PathBuf {
    Path::new(APP).join("Resources/bin/language_server")
}

/// The normal catalog and input checks share this probe. Run plutil only
/// when the bundle's actual version file changes, including an App upgrade.
pub(super) fn supported() -> bool {
    static VERSION: Mutex<Option<(files::Stamp, bool)>> = Mutex::new(None);
    let path = Path::new(APP).join("Info.plist");
    let Ok(stamp) = files::identity(&path) else {
        return false;
    };
    let Ok(mut cached) = VERSION.lock() else {
        return false;
    };
    if let Some((prior, supported)) = &*cached {
        if *prior == stamp {
            return *supported;
        }
    }
    let Ok(out) = Command::new("/usr/bin/plutil")
        .env_clear()
        .args(["-extract", "CFBundleShortVersionString", "raw", "-o", "-"])
        .arg(&path)
        .output()
    else {
        return false;
    };
    if !out.status.success() || !files::identity(&path).is_ok_and(|now| now == stamp) {
        return false;
    }
    let supported = out.stdout.trim_ascii() == b"2.43.1";
    *cached = Some((stamp, supported));
    supported
}

/// Use the short per-user IPC directory shared with Claude and DSH. A full
/// state directory need not fit into the macOS sockaddr_un path field.
fn endpoint(scope: &str, create: bool) -> Result<PathBuf> {
    let dir = Path::new("/tmp")
        .canonicalize()?
        .join(format!("chamber-ipc-{}", unsafe { libc::geteuid() }));
    vault::private(&dir, create)?;
    Ok(dir.join(format!("ag-{scope}.sock")))
}

fn owned_socket(meta: &fs::Metadata) -> bool {
    meta.file_type().is_socket() && meta.uid() == unsafe { libc::geteuid() }
}

pub(super) fn listen(dir: &Path, scope: &str) -> Result<(File, UnixListener)> {
    // A killed App can leave the socket behind. Only the next exclusive
    // owner of this profile may reclaim that socket, never a different file.
    let guard = control::lock(dir, "antigravity.lock")?.context("Sidecar already running")?;
    let path = endpoint(scope, true)?;
    match path.symlink_metadata() {
        Ok(meta) => {
            ensure!(owned_socket(&meta), "unexpected Sidecar endpoint");
            fs::remove_file(&path)?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let listener = UnixListener::bind(&path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok((guard, listener))
}

pub(super) async fn connect(scope: &str) -> Result<(UnixStream, u32)> {
    let path = endpoint(scope, false)?;
    let meta = path.symlink_metadata()?;
    ensure!(
        owned_socket(&meta) && meta.mode() & 0o077 == 0,
        "foreign Sidecar"
    );
    let io = UnixStream::connect(path).await?;
    let pid = peer_pid(&io)?;
    Ok((io, pid))
}

pub(super) fn peer_pid(io: &UnixStream) -> Result<u32> {
    let peer = io.peer_cred()?;
    ensure!(
        peer.uid() == unsafe { libc::geteuid() },
        "foreign Sidecar user"
    );
    let pid = peer.pid().filter(|p| *p > 0).context("missing peer PID")?;
    Ok(pid as u32)
}

pub(super) fn image(pid: u32) -> Result<PathBuf> {
    let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: proc_pidpath receives the entire writable buffer. Only use a
    // successfully returned path with a terminator inside that buffer.
    let len =
        unsafe { libc::proc_pidpath(pid as i32, path.as_mut_ptr().cast(), path.len() as u32) };
    ensure!(len > 0, "cannot identify Sidecar peer");
    Ok(PathBuf::from(OsStr::from_bytes(
        CStr::from_bytes_until_nul(&path)?.to_bytes(),
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[tokio::test]
    async fn only_the_profile_owner_can_reclaim_the_sidecar_socket() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let scope = Uuid::new_v4().to_string();
        let path = endpoint(&scope, true)?;
        let (guard, listener) = listen(dir.path(), &scope)?;
        assert!(listen(dir.path(), &scope).is_err());
        let (client, pid) = connect(&scope).await?;
        let (server, _) = listener.accept().await?;
        assert_eq!(pid, std::process::id());
        assert_eq!(peer_pid(&server)?, pid);
        assert_eq!(image(pid)?, std::env::current_exe()?);
        drop((client, server, listener, guard));
        drop(listen(dir.path(), &scope)?);
        fs::remove_file(&path)?;
        fs::write(&path, b"keep")?;
        assert!(listen(dir.path(), &scope).is_err());
        assert_eq!(fs::read(&path)?, b"keep");
        fs::remove_file(path)?;
        Ok(())
    }
}
