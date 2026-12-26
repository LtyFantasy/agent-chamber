//! Only canonical files below the native project store. Track identities across
//! catalog, backward pages, new receipt boundaries and SDK calls.
use super::*;
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    time::UNIX_EPOCH,
};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) struct Identity {
    pub dev: u64,
    pub ino: u64,
    pub created: u64,
}

pub(super) fn same(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        let norm = |p: &Path| {
            p.to_string_lossy()
                .trim_start_matches(r"\\?\")
                .replace('/', "\\")
                .to_lowercase()
        };
        norm(a) == norm(b)
    }
    #[cfg(unix)]
    {
        a == b
    }
}

pub(super) fn canonical(path: &Path) -> Result<()> {
    ensure!(
        path.is_absolute() && path.is_dir() && same(path, &path.canonicalize()?),
        "redirected directory"
    );
    Ok(())
}

#[cfg(unix)]
pub(super) fn private(path: &Path) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    canonical(path)?;
    let meta = path.symlink_metadata()?;
    ensure!(
        meta.is_dir() && meta.uid() == unsafe { libc::getuid() } && meta.mode() & 0o077 == 0,
        "private directory required"
    );
    Ok(())
}

/// Recheck the file actually opened. MetadataExt's Windows file identity
/// remains unstable, so use GetFileInformationByHandle on that platform.
pub(super) fn open(path: &Path) -> Result<(File, Identity)> {
    canonical(path.parent().context("file parent")?)?;
    ensure!(path.symlink_metadata()?.is_file(), "unexpected file type");
    let mut opts = File::options();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let f = opts.open(path)?;
    let meta = f.metadata()?;
    ensure!(meta.is_file(), "invalid file");
    #[cfg(unix)]
    let (dev, ino, links) = {
        use std::os::unix::fs::MetadataExt;
        ensure!(meta.uid() == unsafe { libc::getuid() }, "foreign file");
        (meta.dev(), meta.ino(), meta.nlink())
    };
    #[cfg(windows)]
    let (dev, ino, links) = {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: f remains open and info is a valid output buffer.
        ensure!(
            unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut info) } != 0
                && info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            "file identity"
        );
        (
            u64::from(info.dwVolumeSerialNumber),
            (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
            info.nNumberOfLinks,
        )
    };
    ensure!(links == 1 && ino != 0, "unsafe link");
    let created = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos() as u64);
    Ok((f, Identity { dev, ino, created }))
}

pub(super) fn small(path: &Path, limit: u64) -> Result<Option<String>> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        r => {
            r?;
        }
    }
    let (f, _) = open(path)?;
    ensure!(f.metadata()?.len() <= limit, "oversized local file");
    let mut data = String::new();
    f.take(limit + 1).read_to_string(&mut data)?;
    ensure!(data.len() as u64 <= limit, "oversized local file");
    Ok(Some(data))
}

pub(super) fn check_path(home: &Path, path: &Path, sid: &str) -> Result<()> {
    let parent = path.parent().context("no project")?;
    let root = home.join("projects");
    ensure!(
        identifier(sid).is_some()
            && path.file_name().and_then(|x| x.to_str()) == Some(&format!("{sid}.jsonl"))
            && parent.parent().is_some_and(|p| same(p, &root)),
        "not a main transcript"
    );
    // For an empty background session neither it nor its project folder
    // necessarily exists until the first message is delivered.
    for p in [&root, parent] {
        if p.try_exists()? {
            canonical(p)?;
        }
    }
    if path.try_exists()? {
        open(path)?;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Stamp {
    pub id: Identity,
    pub len: u64,
    pub modified: u128,
}
pub(super) fn stamp(path: &Path) -> Result<Stamp> {
    let (f, id) = open(path)?;
    let meta = f.metadata()?;
    Ok(Stamp {
        id,
        len: meta.len(),
        modified: meta.modified()?.duration_since(UNIX_EPOCH)?.as_nanos(),
    })
}

pub(super) fn candidates(home: &Path) -> Result<Vec<(String, PathBuf, Stamp)>> {
    let root = home.join("projects");
    let mut out = vec![];
    if !root.try_exists()? {
        return Ok(out);
    }
    canonical(&root)?;
    for dir in fs::read_dir(root)?.flatten() {
        if !dir.file_type().is_ok_and(|m| m.is_dir()) || canonical(&dir.path()).is_err() {
            continue;
        }
        let Ok(entries) = fs::read_dir(dir.path()) else {
            continue;
        };
        for file in entries.flatten() {
            let path = file.path();
            let Some(sid) = file
                .file_name()
                .to_str()
                .and_then(|n| n.strip_suffix(".jsonl"))
                .and_then(identifier)
                .map(str::to_owned)
            else {
                continue;
            };
            if let Ok(st) = stamp(&path) {
                out.push((sid, path, st))
            }
        }
    }
    Ok(out)
}

pub(super) const PAGE: u64 = 1024 * 1024;
pub(super) enum Range {
    Forward(u64),
    Back(Option<u64>),
}
pub(super) struct Page {
    pub start: u64,
    pub next: u64,
    pub size: u64,
    pub rows: Vec<Value>,
    pub gap: bool,
    pub id: Identity,
}

pub(super) fn read(path: &Path, sid: &str, range: Range, bytes: u64) -> Result<Page> {
    let (mut f, id) = open(path)?;
    let size = f.metadata()?.len();
    let (mut base, mut end) = match range {
        Range::Forward(offset) => (offset, size.min(offset + bytes)),
        Range::Back(end) => {
            let end = end.unwrap_or(size);
            (end.saturating_sub(bytes), end)
        }
    };
    ensure!(
        base <= end && end <= size && bytes <= PAGE,
        "transcript truncated"
    );
    // PAGE bounds ordinary reads, not a single native tool result. Grow
    // geometrically only when there is no whole line on this page. Keep
    // short catalog probes and mid-write receipt boundaries unchanged.
    let mut buf = Vec::new();
    let mut start = 0;
    let mut gap = false;
    let mut prev = [b'\n'];
    loop {
        buf.resize((end - base) as usize, 0);
        prev[0] = b'\n';
        if base > 0 {
            f.seek(SeekFrom::Start(base - 1))?;
            f.read_exact(&mut prev)?;
        } else {
            f.seek(SeekFrom::Start(0))?;
        }
        f.read_exact(&mut buf)?;
        if bytes != PAGE {
            break;
        }
        let span = end - base;
        match range {
            Range::Back(_)
                if prev[0] != b'\n' && buf.iter().filter(|&&b| b == b'\n').take(2).count() < 2 =>
            {
                ensure!(span < 32 * PAGE, "oversized native transcript record");
                base = base.saturating_sub(span);
            }
            Range::Forward(_) if end < size && !buf.contains(&b'\n') => {
                ensure!(span < 32 * PAGE, "oversized native transcript record");
                end = size.min(end.saturating_add(span));
            }
            _ => break,
        }
    }
    if prev[0] != b'\n' {
        // Never parse a partial record at the start of a backward page,
        // or at a receipt boundary in the middle of a native write.
        start = buf
            .iter()
            .position(|b| *b == b'\n')
            .map_or(buf.len(), |i| i + 1);
        if start == buf.len() {
            gap = true;
        }
    }
    let last = buf.iter().rposition(|b| *b == b'\n').map_or(0, |n| n + 1);
    let mut rows = vec![];
    for line in buf[start.min(last)..last].split(|b| *b == b'\n') {
        if line.iter().all(|b| b.is_ascii_whitespace()) {
            continue;
        }
        let Ok(r) = serde_json::from_slice::<Value>(line) else {
            gap = true;
            continue;
        };
        if r["sessionId"] != sid || r["isSidechain"] == true || !r["agentId"].is_null() {
            continue;
        }
        match s(&r, "type") {
            "user" | "assistant" | "queue-operation" | "api-request" | "permission-mode"
            | "custom-title" | "ai-title" => {}
            "attachment" if r["attachment"]["type"] == "queued_command" => {}
            _ => continue,
        }
        rows.push(r);
    }
    let next = if bytes != PAGE && last == 0 && end - base == bytes {
        gap = true;
        end
    } else {
        base + last as u64
    };
    if start == buf.len() {
        start = 0;
    }
    Ok(Page {
        start: base + start as u64,
        next,
        size,
        rows,
        gap,
        id,
    })
}

#[derive(Clone)]
pub(super) struct Summary {
    pub cwd: PathBuf,
    pub title: Option<String>,
    pub custom: Option<String>,
    pub activity: Option<i64>,
}

pub(super) fn summary(path: &Path, sid: &str, expected: Identity) -> Result<Summary> {
    let head = read(path, sid, Range::Forward(0), 65536)?;
    ensure!(head.id == expected, "replaced transcript");
    let mut rows = head.rows;
    if head.next < head.size {
        let tail = read(path, sid, Range::Back(None), 65536)?;
        ensure!(tail.id == expected, "replaced transcript");
        rows.extend(tail.rows);
    }
    let mut cwd: Option<PathBuf> = None;
    let mut title = None;
    let mut custom = None;
    let mut activity: Option<i64> = None;
    for r in rows {
        match s(&r, "type") {
            "user" | "assistant" if r["cwd"].is_string() => {
                let dir = Path::new(s(&r, "cwd"));
                ensure!(
                    dir.is_absolute() && cwd.as_ref().is_none_or(|p| same(p, dir)),
                    "workspace conflict"
                );
                cwd = Some(dir.to_owned());
                if let Some(at) = time_ms(&r["timestamp"]) {
                    activity = Some(activity.unwrap_or(0).max(at));
                }
            }
            "custom-title" => {
                if let Some(t) = label(&r["customTitle"], 512) {
                    custom = Some(t.to_owned());
                }
            }
            "ai-title" if title.is_none() => title = label(&r["aiTitle"], 512).map(str::to_owned),
            _ => {}
        }
    }
    Ok(Summary {
        cwd: cwd.context("missing transcript scope")?,
        title: custom.clone().or(title),
        custom,
        activity,
    })
}
