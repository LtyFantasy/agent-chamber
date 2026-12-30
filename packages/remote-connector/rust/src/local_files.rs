//! Profile links and aliases are never followed. Compare file handles as well
//! as names so a replacement between discovery and the click fails closed.
use anyhow::{anyhow, ensure, Result};
use rusqlite::{Connection, OpenFlags};
use std::path::Path;
use std::{
    fs::{self, File, OpenOptions},
    io::Read,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Stamp {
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

pub(crate) fn direct(path: &Path) -> Result<String> {
    let (real, id) = crate::common::directory(path)?;
    ensure!(real == path, "redirected directory");
    Ok(id)
}
pub(crate) fn open(path: &Path) -> Result<(File, Stamp)> {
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
pub(crate) fn identity(path: &Path) -> Result<Stamp> {
    Ok(open(path)?.1)
}

pub(crate) fn read(path: &Path, limit: usize) -> Result<Vec<u8>> {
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

// Both Desktop indexes can hold newer rows in WAL. Never create side files.
#[derive(Clone, PartialEq)]
pub(crate) struct SqliteVersion {
    pub(crate) profile: String,
    main: Stamp,
    wal: Option<Stamp>,
}

impl SqliteVersion {
    pub(crate) fn only_wal_changed(&self, next: &Self) -> bool {
        self.profile == next.profile && self.main == next.main && self.wal != next.wal
    }
}

pub(crate) fn sqlite_version(db: &Path) -> Result<(SqliteVersion, url::Url)> {
    let dir = db
        .parent()
        .ok_or_else(|| anyhow!("missing database directory"))?;
    let profile = direct(dir)?;
    let name = db
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or_else(|| anyhow!("invalid database name"))?;
    let main = identity(db)?;
    let side = |suffix: &str| -> Result<Option<Stamp>> {
        let p = dir.join(format!("{name}-{suffix}"));
        match p.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            _ => Ok(Some(identity(&p)?)),
        }
    };
    let wal = side("wal")?;
    let live = wal.as_ref().is_some_and(|s| s.len > 0);
    let shm = side("shm")?;
    ensure!(
        main.len > 0
            && (!live || shm.is_some_and(|s| s.len > 0))
            && side("journal")?.is_none_or(|s| s.len == 0),
        "unsettled database"
    );
    let mut url = url::Url::from_file_path(db).map_err(|_| anyhow!("invalid db path"))?;
    url.set_query(Some(if live {
        "mode=ro"
    } else {
        "mode=ro&immutable=1"
    }));
    Ok((SqliteVersion { profile, main, wal }, url))
}

pub(crate) fn sqlite_open(url: &url::Url) -> Result<Connection> {
    let db = Connection::open_with_flags(
        url.as_str(),
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")?;
    Ok(db)
}
