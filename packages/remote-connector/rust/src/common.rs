//! AGENT-CODE-HOOK | Remote Harness §3.4–3.6, §4.2, §8.2, §12.18.
//! Cross-adapter invariants. Never substitute a neighbouring project, downgrade
//! a strict steer, trust a user-supplied path or search conversation text for a proof.
use crate::adapter::Grant;
use anyhow::{ensure, Result};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};
use uuid::Uuid;
pub const ATTACHMENT_LIMIT: usize = 10 * 1024 * 1024;

/// A native page is authoritative even when consecutive records share a
/// millisecond. Preserve the displayed timestamp and order before batching.
pub fn history_order(messages: &mut [Value]) {
    history_order_before(messages, &mut None);
}

/// Older pages arrive after the newer ones. Carry the earliest adjusted
/// millisecond across the cursor, even through pages with no visible rows.
pub fn history_order_before(messages: &mut [Value], before: &mut Option<i64>) {
    for msg in messages.iter_mut().rev() {
        let Some(at) = msg["at"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|t| t.timestamp_millis())
        else {
            continue;
        };
        let next = before.map_or(at, |limit| at.min(limit - 1));
        *before = Some(next);
        if next != at {
            if let Some(t) = chrono::DateTime::from_timestamp_millis(next) {
                msg["historyOrderAt"] =
                    json!(t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
            }
        }
    }
}

/// Remote Harness §12.11. Keep the stable activity label on line one; the
/// remainder is a lossless JSON record of native, user-visible fields. Never
/// serialize a whole server event (e.g. transport state or hidden reasoning).
pub fn tool_text(label: &str, status: &str, mut fields: Value) -> String {
    let summary = format!("{label} · {status}");
    let Some(map) = fields.as_object_mut() else {
        return summary;
    };
    map.retain(|_, value| !value.is_null());
    if map.is_empty() {
        return summary;
    }
    format!("{summary}\n{fields}")
}

pub fn plan_send(
    session: &Value,
    action: &Value,
) -> std::result::Result<&'static str, &'static str> {
    let c = &session["capabilities"];
    if c["send"] != true || c["controls"]["compaction"]["status"] == "running" {
        return Err("unavailable");
    }
    if session["turnId"] != action["expectedTurnId"] {
        return Err("stale_turn");
    }
    if let Some(parts) = action.get("attachments") {
        if !parts.as_array().is_some_and(|rows| {
            rows.iter().all(|a| match a["kind"].as_str() {
                Some("image") => c["media"]["images"] == true,
                Some("file") => c["media"]["files"] == true,
                _ => false,
            })
        }) {
            return Err("unsupported");
        }
    }
    if session["phase"] == "idle" && session["turnId"].is_null() {
        return if action["mode"] == "auto" {
            Ok("newTurn")
        } else {
            Err("stale_turn")
        };
    }
    if session["phase"] != "active" || session["turnId"].as_str().unwrap_or_default().is_empty() {
        return Err("unavailable");
    }
    match (c["busySend"].as_str(), action["mode"] == "steer") {
        (Some("steer"), _) => Ok("steer"),
        (Some("native"), false) => Ok("native"),
        (Some("queue"), false) => Ok("queue"),
        _ => Err("unsupported"),
    }
}

fn uuid(v: &Value) -> Option<&str> {
    let s = v.as_str()?;
    (s.len() == 36 && Uuid::parse_str(s).is_ok()).then_some(s)
}
fn failed(v: &Value) -> bool {
    ["idempotentReplay", "isError"].iter().any(|&key| {
        v.get(key)
            .is_some_and(|value| !value.is_null() && value != false)
    }) || !v["error"].is_null()
}
pub fn chamber_receipt(result: &Value) -> Option<Value> {
    if failed(result) {
        return None;
    }
    let mut frames = vec![];
    if !result["structuredContent"].is_null() {
        frames.push(result["structuredContent"].clone())
    }
    for part in result["content"].as_array().into_iter().flatten() {
        if part["type"] == "text" {
            if let Some(value) = part["text"]
                .as_str()
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
            {
                frames.push(value)
            }
        }
    }
    let mut found = None;
    for frame in &frames {
        let mut v = frame;
        for _ in 0..=2 {
            if !v.is_object() {
                break;
            }
            if failed(v) || (!v["code"].is_null() && v["code"] != 200) {
                return None;
            }
            if let Some(n) = v.get("notification") {
                if !n.is_object() || failed(n) {
                    return None;
                }
                let r = json!({"messageId":uuid(&v["id"])?,"proof":uuid(&n["proof"])?});
                if found.as_ref().is_some_and(|old| old != &r) {
                    return None;
                }
                found = Some(r);
                break;
            }
            if v.get("id").is_some() || v.get("content").is_some() {
                break;
            }
            v = &v["data"];
        }
    }
    found
}
pub fn live_origin(session: &Value, receipt: &Value) -> Option<Value> {
    if session["phase"] != "active" {
        return None;
    }
    let key = |k: &str| {
        session[k]
            .as_str()
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
    };
    Some(
        json!({"type":"origin","target":{"installationId":key("installationId")?,"workspaceId":key("workspaceId")?,
        "nativeId":key("nativeId")?,"runtimeId":key("runtimeId")?},"turnId":key("turnId")?,
        "messageId":uuid(&receipt["messageId"])?,"proof":uuid(&receipt["proof"])?}),
    )
}
pub fn topic_origin(session: &Value, result: &Value) -> Option<Value> {
    live_origin(session, &chamber_receipt(result)?)
}

pub fn media_parts(parts: &Value) -> String {
    Uuid::new_v5(
        &Uuid::from_u128(0x15922c02992843d995dc609f0164f12c),
        parts.to_string().as_bytes(),
    )
    .to_string()
}
pub fn media_id(target: &Value, message_id: &str, index: usize) -> String {
    media_parts(&json!([
        target["installationId"],
        target["workspaceId"],
        target["nativeId"],
        message_id,
        index
    ]))
}
pub fn image_mime(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if b.starts_with(&[255, 216, 255]) {
        Some("image/jpeg")
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}
pub fn safe_name(value: &str) -> String {
    let mut units = 0;
    let name: String = value
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .chars()
        .map(|c| {
            if c < ' ' || r#"<>:"/\|?*"#.contains(c) {
                '_'
            } else {
                c
            }
        })
        .take_while(|c| {
            units += c.len_utf16();
            units <= 160
        })
        .collect();
    let name = name.trim_end_matches([' ', '.']);
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_lowercase();
    if name.is_empty()
        || matches!(
            stem.as_str(),
            "con" | "prn" | "aux" | "nul" | "conin$" | "conout$"
        )
        || (stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.chars().count() == 4
            && stem.ends_with(|c: char| c.is_ascii_digit() || "¹²³".contains(c))
    {
        "attachment".to_string()
    } else {
        name.into()
    }
}

/// Parse local Markdown destinations without touching the filesystem. UTF-16
/// offsets keep existing reference IDs stable. Recheck the path at click time.
pub(crate) fn workspace_links<'a>(
    root: &'a Path,
    body: &'a str,
) -> impl Iterator<Item = (usize, PathBuf, Option<u64>)> + 'a {
    static MARKDOWN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\[[^\]\r\n]{0,256}\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))\s*\)").unwrap()
    });
    MARKDOWN.captures_iter(body).filter_map(move |cap| {
        let (path, line) = workspace_link(root, cap.get(1).or_else(|| cap.get(2))?.as_str())?;
        let index = body[..cap.get(0)?.start()].encode_utf16().count();
        Some((index, path, line))
    })
}

fn workspace_link(root: &Path, raw: &str) -> Option<(PathBuf, Option<u64>)> {
    static LINE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)(?:#L|:)([0-9]+)(?:(?:-L?|:)[0-9]+)?$").unwrap());
    let capture = LINE.captures(raw);
    let line = capture
        .as_ref()
        .and_then(|c| c[1].parse().ok())
        .filter(|&v| v > 0 && v <= 9_007_199_254_740_991u64);
    let raw = if let Some(c) = capture {
        &raw[..c.get(0)?.start()]
    } else {
        raw
    };
    let mut decoded = if raw
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("file:///"))
    {
        url::Url::parse(raw)
            .ok()?
            .to_file_path()
            .ok()?
            .to_str()?
            .to_owned()
    } else {
        percent_encoding::percent_decode_str(raw)
            .decode_utf8()
            .ok()?
            .into_owned()
    };
    if cfg!(windows) && decoded.starts_with('/') && decoded.as_bytes().get(2) == Some(&b':') {
        decoded.remove(0);
    }
    if decoded.is_empty()
        || decoded.starts_with('#')
        || decoded.contains('?')
        || decoded.chars().any(|c| c < ' ')
        || ["//", "\\\\", "/\\", "\\/"]
            .iter()
            .any(|&v| decoded.starts_with(v))
    {
        return None;
    }
    let path = root.join(&decoded);
    let mut clean = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => {
                clean.pop().then_some(())?;
            }
            Component::CurDir => {}
            Component::Normal(s)
                if s.eq_ignore_ascii_case(".chamber-attachments") || s.to_str()?.contains(':') =>
            {
                return None
            }
            _ => clean.push(c),
        }
    }
    if clean == root || !clean.starts_with(root) {
        return None;
    }
    Some((clean, line))
}
fn local(p: &Path) -> bool {
    #[cfg(windows)]
    {
        matches!(p.components().next(),Some(Component::Prefix(prefix)) if matches!(prefix.kind(),std::path::Prefix::Disk(_)))
            && p.is_absolute()
    }
    #[cfg(not(windows))]
    {
        p.is_absolute() && !p.as_os_str().as_encoded_bytes().starts_with(b"//")
    }
}
fn direct(p: &Path) -> Result<()> {
    let m = fs::symlink_metadata(p)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(m.file_attributes() & 0x400 == 0, "reparse point");
    }
    ensure!(m.is_dir() && !m.is_symlink(), "directory link");
    Ok(())
}

#[cfg(windows)]
pub fn file_ref(f: &File) -> Result<(String, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // SAFETY: the file remains live and the OS initializes the result on success.
    let info = unsafe {
        ensure!(
            GetFileInformationByHandle(f.as_raw_handle(), info.as_mut_ptr()) != 0,
            "unknown file"
        );
        info.assume_init()
    };
    ensure!(
        info.nFileIndexHigh != 0 || info.nFileIndexLow != 0,
        "missing file identity"
    );
    Ok((
        format!(
            "{}:{}:{}:{}:{}",
            info.dwVolumeSerialNumber,
            info.nFileIndexHigh,
            info.nFileIndexLow,
            info.ftCreationTime.dwHighDateTime,
            info.ftCreationTime.dwLowDateTime
        ),
        info.nNumberOfLinks as u64,
    ))
}
#[cfg(unix)]
pub fn file_ref(f: &File) -> Result<(String, u64)> {
    use std::os::unix::fs::MetadataExt;
    let m = f.metadata()?;
    ensure!(m.ino() != 0, "missing file identity");
    let birth = m
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Ok((format!("{}:{}:{}", m.dev(), m.ino(), birth), m.nlink()))
}
pub fn directory(path: &Path) -> Result<(PathBuf, String)> {
    let path = dunce::simplified(path);
    ensure!(
        local(path)
            && path.parent().is_some()
            && !path.components().any(|c| c == Component::ParentDir),
        "nonlocal project"
    );
    for parent in path.ancestors().filter(|p| p.parent().is_some()) {
        direct(parent)?;
    }
    let real = dunce::canonicalize(path)?;
    ensure!(local(&real) && real.parent().is_some(), "root project");
    let mut opts = OpenOptions::new();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(0x02000000).access_mode(0x80);
    }
    let handle = opts.read(true).open(&real)?;
    Ok((real, file_ref(&handle)?.0))
}
fn verify(g: &Grant) -> Result<()> {
    let (cwd, id) = directory(&g.cwd)?;
    ensure!(cwd == g.cwd && id == g.identity, "workspace changed");
    Ok(())
}
fn inside(p: &Path, base: &Path) -> bool {
    p.strip_prefix(base).ok().is_some_and(|r| {
        !r.as_os_str().is_empty() && r.components().all(|c| matches!(c, Component::Normal(_)))
    })
}
pub fn read_media(
    grant: &Grant,
    path: &Path,
    native_image: bool,
    copy_folder: Option<&Path>,
) -> Result<Vec<u8>> {
    verify(grant)?;
    ensure!(
        local(path) && (native_image || inside(path, &grant.cwd)),
        "not local media"
    );
    let real = dunce::canonicalize(path)?;
    ensure!(
        local(&real) && (native_image || inside(&real, &grant.cwd)),
        "outside project"
    );
    if real
        .iter()
        .any(|s| s.eq_ignore_ascii_case(".chamber-attachments"))
    {
        ensure!(
            copy_folder.is_some_and(|p| inside(&real, p)),
            "private copy"
        );
    }
    let mut file = File::open(&real)?;
    let before = file.metadata()?;
    let key = file_ref(&file)?;
    ensure!(
        before.is_file() && key.1 == 1 && before.len() <= ATTACHMENT_LIMIT as u64,
        "invalid media"
    );
    let mut bytes = vec![0; before.len() as usize];
    file.read_exact(&mut bytes)?;
    let after = file.metadata()?;
    ensure!(
        before.len() == after.len()
            && before.modified()? == after.modified()?
            && dunce::canonicalize(path)? == real
            && file_ref(&File::open(&real)?)? == key,
        "file changed"
    );
    verify(grant)?;
    if native_image {
        ensure!(image_mime(&bytes).is_some(), "invalid image");
    }
    Ok(bytes)
}

pub fn save_copy(grant: &Grant, folder: &Path, part: &Value, bytes: &[u8]) -> Result<PathBuf> {
    verify(grant)?;
    let root = grant.cwd.join(".chamber-attachments");
    ensure!(
        inside(folder, &root) && bytes.len() <= ATTACHMENT_LIMIT,
        "invalid copy path"
    );
    let id = uuid(&part["id"]).ok_or_else(|| anyhow::anyhow!("bad attachment id"))?;
    let mut base = grant.cwd.clone();
    let create = |p: &Path| -> std::io::Result<File> {
        let mut f = OpenOptions::new();
        f.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            f.mode(0o600);
        }
        f.open(p)
    };
    for seg in folder.join(id).strip_prefix(&grant.cwd)?.components() {
        ensure!(matches!(seg, Component::Normal(_)), "copy traversal");
        base.push(seg);
        #[cfg_attr(windows, allow(unused_mut))]
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        if let Err(e) = builder.create(&base) {
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(e.into());
            }
        }
        direct(&base)?;
        ensure!(dunce::canonicalize(&base)? == base, "folder moved");
        if base == folder {
            match create(&base.join(".gitignore")) {
                Ok(mut f) => f.write_all(b"*\n")?,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e.into()),
            }
        }
    }
    let path = base.join(safe_name(part["name"].as_str().unwrap_or_default()));
    verify(grant)?;
    match create(&path) {
        Ok(mut f) => {
            direct(&base)?;
            ensure!(dunce::canonicalize(&path)? == path, "target moved");
            f.write_all(bytes)?;
            f.sync_data()?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e.into()),
    }
    ensure!(
        !path.symlink_metadata()?.is_symlink()
            && read_media(grant, &path, false, Some(folder))? == bytes,
        "conflicting copy"
    );
    Ok(path)
}
