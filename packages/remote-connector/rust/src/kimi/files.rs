//! Profile links and aliases are never followed. Compare file handles as well
//! as names so a replacement between discovery and the click fails closed.
use super::*;
use std::{
    fs::{self, File, OpenOptions},
    io::Read,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Stamp {
    identity: (u64, u64),
    changed: (i64, i64),
    modified: std::time::SystemTime,
    pub len: u64,
}

#[cfg(windows)]
fn stamp(f: &File) -> Result<Stamp> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
    };
    let mut stat: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: f outlives the OS call and stat is writable for its full size.
    ensure!(
        unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut stat) } != 0,
        "file identity"
    );
    let id = ((stat.nFileIndexHigh as u64) << 32) | stat.nFileIndexLow as u64;
    let md = f.metadata()?;
    ensure!(
        md.is_file()
            && stat.nNumberOfLinks == 1
            && id != 0
            && stat.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
        "unsafe file"
    );
    Ok(Stamp {
        identity: (stat.dwVolumeSerialNumber as u64, id),
        changed: (
            stat.ftCreationTime.dwHighDateTime as i64,
            stat.ftCreationTime.dwLowDateTime as i64,
        ),
        modified: md.modified()?,
        len: md.len(),
    })
}

#[cfg(unix)]
fn stamp(f: &File) -> Result<Stamp> {
    use std::os::unix::fs::MetadataExt;
    let md = f.metadata()?;
    ensure!(
        md.is_file() && md.nlink() == 1 && md.ino() != 0 && md.uid() == unsafe { libc::geteuid() },
        "unsafe file"
    );
    Ok(Stamp {
        identity: (md.dev(), md.ino()),
        changed: (md.ctime(), md.ctime_nsec()),
        modified: md.modified()?,
        len: md.len(),
    })
}

pub(super) fn direct(path: &Path) -> Result<String> {
    let (real, id) = crate::common::directory(path)?;
    ensure!(real == path, "redirected directory");
    Ok(id)
}
pub(super) fn open(path: &Path) -> Result<(File, Stamp)> {
    direct(path.parent().ok_or_else(|| anyhow!("missing parent"))?)?;
    ensure!(fs::symlink_metadata(path)?.is_file(), "unsafe file");
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let f = opts.open(path)?;
    let s = stamp(&f)?;
    Ok((f, s))
}
pub(super) fn identity(path: &Path) -> Result<Stamp> {
    Ok(open(path)?.1)
}

pub(super) fn read(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let (f, s) = open(path)?;
    ensure!(s.len <= limit as u64, "oversized file");
    let mut b = Vec::with_capacity(s.len as usize);
    (&f).take(s.len + 1).read_to_end(&mut b)?;
    ensure!(
        b.len() as u64 == s.len && stamp(&f)? == s && identity(path)? == s,
        "file changed"
    );
    Ok(b)
}
