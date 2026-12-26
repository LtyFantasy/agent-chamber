//! AGENT-CODE-HOOK | Remote Harness §12.9, §12.26, §12.28.
//! Never repair an untrusted path with chmod. On Unix an independently
//! stored account key protects a copied profile on a headless machine.
use anyhow::{ensure, Context, Result};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};
pub fn home() -> Result<PathBuf> {
    let path = PathBuf::from(
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .context("user home required")?,
    );
    ensure!(path.is_absolute(), "user home must be absolute");
    Ok(dunce::canonicalize(path)?)
}
pub fn state_dir() -> Result<PathBuf> {
    #[cfg(windows)]
    let base = PathBuf::from(std::env::var_os("LOCALAPPDATA").context("LOCALAPPDATA")?)
        .join("AgentChamber");
    #[cfg(target_os = "linux")]
    let base = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or(home()?.join(".local/state"))
        .join("agent-chamber");
    #[cfg(target_os = "macos")]
    let base = home()?.join("Library/Application Support/Agent Chamber");
    ensure!(base.is_absolute(), "user state root");
    Ok(base.join("remote-connector"))
}
pub fn private(path: &Path, create: bool) -> Result<()> {
    ensure!(
        path.is_absolute() && path.parent().is_some(),
        "absolute user directory required"
    );
    if create && !path.try_exists()? {
        let mut base = path;
        let mut missing = vec![];
        while !base.try_exists()? {
            missing.push(base);
            base = base.parent().context("missing volume")?;
        }
        ensure!(dunce::canonicalize(base)? == base, "non-canonical parent");
        for part in missing.into_iter().rev() {
            #[cfg_attr(windows, allow(unused_mut))]
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            if let Err(e) = builder.create(part) {
                if e.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(e.into());
                }
            }
            check_dir(part)?;
        }
    }
    check_dir(path)
}
fn check_dir(p: &Path) -> Result<()> {
    let m = p.symlink_metadata()?;
    ensure!(
        m.is_dir() && dunce::canonicalize(p)? == p,
        "expected private directory"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            m.uid() == unsafe { libc::geteuid() } && m.mode() & 0o077 == 0,
            "expected owner-only directory"
        );
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(m.file_attributes() & 0x400 == 0, "unexpected junction");
    }
    Ok(())
}
pub fn read(path: &Path, max: usize) -> Result<Vec<u8>> {
    ensure!(path.symlink_metadata()?.is_file(), "expected regular file");
    let mut f = fs::OpenOptions::new();
    f.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        f.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        f.custom_flags(0x00200000);
    }
    let file = f.open(path)?;
    let m = file.metadata()?;
    ensure!(
        m.is_file() && m.len() <= max as u64 && crate::common::file_ref(&file)?.1 == 1,
        "unsafe credential"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            m.uid() == unsafe { libc::geteuid() } && m.mode() & 0o077 == 0,
            "unsafe credential"
        );
    }
    let mut b = Vec::new();
    file.take(max as u64 + 1).read_to_end(&mut b)?;
    ensure!(b.len() <= max, "credential limit");
    Ok(b)
}
/// Durable temp in the destination directory, with no replace for new credentials.
pub fn atomic(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    let parent = path.parent().context("missing parent")?;
    check_dir(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    if replace {
        temp.persist(path)?;
    } else {
        temp.persist_noclobber(path)?;
    }
    #[cfg(unix)]
    fs::File::open(parent)?.sync_all()?;
    Ok(())
}
#[cfg(unix)]
pub fn protect(encrypt: bool, bytes: &[u8]) -> Result<Vec<u8>> {
    let base = if cfg!(target_os = "macos") {
        None
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    }
    .unwrap_or(home()?.join(".config"))
    .join("agent-chamber/connector");
    private(&base, encrypt)?;
    let path = base.join("rust-v1.key");
    if encrypt && !path.try_exists()? {
        if let Err(e) = atomic(&path, &rand::random::<[u8; 32]>(), false) {
            if !path.try_exists()? {
                return Err(e);
            }
        }
    }
    let key = zeroize::Zeroizing::new(read(&path, 32)?);
    seal(encrypt, &key, bytes)
}
#[cfg(any(unix, test))]
fn seal(encrypt: bool, key: &[u8], bytes: &[u8]) -> Result<Vec<u8>> {
    use aes_gcm::{
        aead::{Aead, KeyInit},
        Aes256Gcm, Nonce,
    };
    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|_| anyhow::anyhow!("invalid local key"))?;
    if encrypt {
        let n = rand::random::<[u8; 12]>();
        let b = cipher
            .encrypt(Nonce::from_slice(&n), bytes)
            .map_err(|_| anyhow::anyhow!("local encryption"))?;
        Ok([&n[..], b.as_slice()].concat())
    } else {
        ensure!(bytes.len() >= 28, "short credential");
        cipher
            .decrypt(Nonce::from_slice(&bytes[..12]), &bytes[12..])
            .map_err(|_| anyhow::anyhow!("cannot unlock credential"))
    }
}
#[cfg(windows)]
pub fn protect(encrypt: bool, bytes: &[u8]) -> Result<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    let blob = CRYPT_INTEGER_BLOB {
        cbData: bytes.len().try_into()?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // Both Windows APIs allocate one LocalAlloc buffer. Bind to CurrentUser,
    // never the machine, and do not pop up a prompt in the background worker.
    unsafe {
        let ok = if encrypt {
            CryptProtectData(
                &blob,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &blob,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        ensure!(
            ok != 0 && !out.pbData.is_null(),
            "Windows user protection unavailable"
        );
        let src = std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize);
        let result = src.to_vec();
        zeroize::Zeroize::zeroize(src);
        LocalFree(out.pbData.cast());
        Ok(result)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sealed_copy_cannot_be_read_outside_scope() -> Result<()> {
        let sealed = seal(true, &[9; 32], b"private")?;
        ensure!(seal(false, &[8; 32], &sealed).is_err());
        assert_eq!(seal(false, &[9; 32], &sealed)?, b"private");
        #[cfg(windows)]
        {
            let binding = protect(true, b"isolated fixture")?;
            assert_eq!(protect(false, &binding)?, b"isolated fixture");
        }
        let temp = tempfile::tempdir()?;
        let dir = dunce::canonicalize(temp.path())?.join("test");
        private(&dir, true)?;
        let path = dir.join("profile");
        atomic(&path, &sealed, false)?;
        assert!(atomic(&path, b"collision", false).is_err());
        assert_eq!(read(&path, 512)?, sealed);
        Ok(())
    }
}
