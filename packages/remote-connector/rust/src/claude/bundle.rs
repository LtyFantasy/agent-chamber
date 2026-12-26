//! One optional, version-pinned desktop dependency. The signed executable
//! authorizes exactly one compressed archive for its OS. The site cannot
//! redirect this download, inject a command or replace a running generation.
use crate::{adapter::Context, device::origin, pair, vault};
use anyhow::{ensure, Context as _, Result};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio_util::sync::CancellationToken;
const DIGEST: Option<&str> = option_env!("RH_CONNECTOR_SDK");
const PYTHON: &str = if cfg!(windows) {
    "python.exe"
} else {
    "bin/python3.14"
};
const CHANNEL: &str = if cfg!(windows) {
    "windows-x64"
} else if cfg!(target_os = "macos") {
    "macos-arm64"
} else {
    "linux-x64"
};
const LIMIT: usize = 64 * 1024 * 1024;
#[derive(Default)]
pub struct Bundle {
    active: Arc<AtomicBool>,
}
impl Bundle {
    pub fn prepare(&self, ctx: &Context, stop: &CancellationToken) {
        let (Some(digest), Some(site)) = (DIGEST, ctx.distribution_origin()) else {
            return;
        };
        if std::env::var_os("CHAMBER_CLAUDE_PYTHON").is_some()
            || self.active.swap(true, Ordering::AcqRel)
        {
            return;
        }
        let dir = ctx.state_dir();
        let stop = stop.clone();
        let active = self.active.clone();
        tokio::spawn(async move {
            tokio::select! {
              _=stop.cancelled()=>return,
              done=install(&dir,&site,digest)=>if done.is_ok(){return},
            }
            tokio::select! {_=stop.cancelled()=>{},_=tokio::time::sleep(Duration::from_secs(300))=>active.store(false,Ordering::Release)}
        });
    }
}
pub fn interpreter(ctx: &Context) -> PathBuf {
    if let Some(id) = DIGEST {
        ctx.state_dir().join("sdk").join(id).join(PYTHON)
    } else {
        ctx.state_dir().join(if cfg!(windows) {
            "sdk/python.exe"
        } else {
            "sdk/bin/python"
        })
    }
}
async fn install(dir: &Path, site: &str, digest: &str) -> Result<()> {
    ensure!(digest.len() == 64 && hex::decode(digest)?.len() == 32);
    let root = dir.join("sdk");
    vault::private(&root, true)?;
    let dest = root.join(digest);
    if dest.try_exists()? {
        vault::private(&dest, false)?;
        ensure!(
            dest.join(PYTHON).symlink_metadata()?.is_file()
                && vault::read(&dest.join(".complete"), 64)? == digest.as_bytes()
        );
        return Ok(());
    }
    let url = format!(
        "{}/connector/{CHANNEL}/claude-sdk-{digest}.zst",
        origin(site)?
    );
    let response = pair::client()?
        .get(url)
        .timeout(Duration::from_secs(180))
        .send()
        .await?;
    let bytes = pair::body(response, LIMIT).await?;
    let digest = digest.to_string();
    tokio::task::spawn_blocking(move || unpack(&root, &digest, bytes)).await?
}
fn unpack(root: &Path, digest: &str, bytes: Vec<u8>) -> Result<()> {
    ensure!(
        hex::encode(Sha256::digest(&bytes)) == digest,
        "unexpected SDK digest"
    );
    let temp = tempfile::Builder::new().prefix(".sdk-").tempdir_in(root)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(temp.path(), std::fs::Permissions::from_mode(0o700))?;
    }
    let mut r = zstd::stream::read::Decoder::new(&bytes[..])?;
    r.window_log_max(26)?;
    let mut magic = [0; 8];
    r.read_exact(&mut magic)?;
    ensure!(&magic == b"ACSDK01\n");
    let mut remaining = 256usize * 1024 * 1024;
    let mut count = 0;
    loop {
        let mut header = [0u8; 6];
        r.read_exact(&mut header)?;
        if header == [0; 6] {
            break;
        }
        let n = u16::from_le_bytes(header[..2].try_into()?) as usize;
        let len = u32::from_le_bytes(header[2..].try_into()?) as usize;
        count += 1;
        ensure!(
            count <= 15000 && n > 0 && n < 2048 && len <= LIMIT && len <= remaining,
            "SDK size"
        );
        remaining -= len;
        let mut path = vec![0u8; n];
        r.read_exact(&mut path)?;
        let rel = std::str::from_utf8(&path)?;
        ensure!(
            !rel.contains([':', '\\'])
                && !rel.chars().any(char::is_control)
                && rel
                    .split('/')
                    .all(|p| !p.is_empty() && !p.ends_with(['.', ' '])),
            "unsafe SDK entry"
        );
        let p = temp.path().join(rel);
        std::fs::create_dir_all(p.parent().context("missing parent")?)?;
        let mut opts = std::fs::OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(if rel == PYTHON { 0o700 } else { 0o600 });
        }
        let mut f = opts.open(p)?;
        ensure!(std::io::copy(&mut r.by_ref().take(len as u64), &mut f)? == len as u64);
        f.flush()?;
    }
    ensure!(r.read(&mut [0])? == 0, "trailing SDK bytes");
    let program = temp.path().join(PYTHON);
    ensure!(program.symlink_metadata()?.is_file(), "missing interpreter");
    let mut cmd = std::process::Command::new(&program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.env_clear()
        .env("PATH", "")
        .current_dir(temp.path())
        .stdin(std::process::Stdio::null());
    for k in ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"] {
        if let Some(v) = std::env::var_os(k) {
            cmd.env(k, v);
        }
    }
    let out=cmd.args(["-I","-B","-X","utf8","-c","from claude_agent_sdk import get_session_info,rename_session,__version__;assert __version__=='0.2.204'"]).output()?;
    ensure!(out.status.success(), "Claude SDK probe failed");
    vault::atomic(&temp.path().join(".complete"), digest.as_bytes(), false)?;
    std::fs::rename(temp.path(), root.join(digest))?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn malformed_bundles_are_never_installed() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = dunce::canonicalize(tmp.path())?;
        let mut plain = b"ACSDK01\n".to_vec();
        plain.extend_from_slice(&[9, 0, 0, 0, 0, 0]);
        plain.extend_from_slice(b"../escape");
        let b = zstd::encode_all(&plain[..], 1)?;
        assert!(unpack(&root, &"0".repeat(64), b.clone()).is_err());
        assert!(unpack(&root, &hex::encode(Sha256::digest(&b)), b).is_err());
        assert_eq!(std::fs::read_dir(&root)?.count(), 0);
        Ok(())
    }
    #[test]
    #[ignore = "requires isolated packaged Claude helper"]
    fn portable_sdk() -> Result<()> {
        let path = PathBuf::from(std::env::var_os("RH24_SDK_TEST").context("test bundle")?);
        let tmp = tempfile::tempdir()?;
        let root = dunce::canonicalize(tmp.path())?;
        let b = std::fs::read(&path)?;
        let name = path
            .file_stem()
            .unwrap()
            .to_str()
            .unwrap()
            .strip_prefix("claude-sdk-")
            .unwrap();
        unpack(&root, name, b)?;
        ensure!(root.join(name).join(PYTHON).is_file());
        Ok(())
    }
}
