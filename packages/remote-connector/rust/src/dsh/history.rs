//! DSH records are independent Zstandard frames. Index only verified v4
//! primary headers. A page is withheld until every batch and the original
//! file identity have been checked. The native writer alone owns recovery.
use super::*;
use std::{
    collections::VecDeque,
    fs::{self, File},
    io::{BufReader, Read, Seek},
    time::{SystemTime, UNIX_EPOCH},
};

const HEADER: u64 = 65536;
const FRAME: u64 = 32 * 1024 * 1024;
const LOG: &str = "session.v4.jsonl.zstd";

#[derive(Clone, PartialEq, Eq)]
struct Revision {
    id: String,
    size: u64,
    modified: SystemTime,
    #[cfg(unix)]
    changed: (i64, i64),
}
#[derive(Clone)]
pub(super) struct Log {
    pub row: Value,
    pub path: PathBuf,
    revision: Revision,
}
impl Log {
    pub fn same(&self, other: &Self) -> bool {
        self.path == other.path && self.revision == other.revision
    }
    pub fn valid(&self, home: &Path) -> bool {
        self.check(home).is_ok()
    }
    fn check(&self, home: &Path) -> Result<()> {
        let sid = s(&self.row, "sessionId");
        let dir = self.path.parent().context("session")?;
        let project = dir.parent().context("project")?;
        let root = home.join(".dsh/sessions");
        ensure!(
            project.parent() == Some(&root)
                && dir.file_name().and_then(|x| x.to_str()) == Some(sid),
            "foreign session"
        );
        for p in [root.parent().unwrap(), &root, project, dir] {
            folder(p)?;
        }
        for entry in fs::read_dir(&root)? {
            let item = entry?;
            if item.file_type()?.is_dir() && item.path() != project {
                ensure!(!item.path().join(sid).try_exists()?, "duplicate session");
            }
        }
        ensure!(
            !archives(home)?.contains(sid) && inspect(dir)? == self.revision,
            "stale session"
        );
        Ok(())
    }
}
fn safe(meta: &fs::Metadata) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            meta.ino() != 0 && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0,
            "unsafe DSH file"
        );
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(meta.file_attributes() & 0x400 == 0, "reparse point");
    }
    Ok(())
}
fn folder(p: &Path) -> Result<()> {
    common::directory(p)?;
    safe(&p.symlink_metadata()?)
}
fn revision(file: &File) -> Result<Revision> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata()?;
    safe(&meta)?;
    let (id, nlink) = common::file_ref(file)?;
    ensure!(nlink == 1 && meta.is_file(), "unsafe log");
    Ok(Revision {
        id,
        size: meta.len(),
        modified: meta.modified()?,
        #[cfg(unix)]
        changed: (meta.ctime(), meta.ctime_nsec()),
    })
}
fn reader(path: &Path) -> Result<(File, Revision)> {
    folder(path.parent().context("metadata parent")?)?;
    ensure!(path.symlink_metadata()?.is_file(), "unexpected DSH file");
    let mut opts = File::options();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(0x00200000);
    }
    let file = opts.open(path)?;
    let rev = revision(&file)?;
    Ok((file, rev))
}
fn metadata(path: &Path) -> Result<Option<Value>> {
    if !path.try_exists()? {
        ensure!(path.symlink_metadata().is_err(), "metadata redirected");
        return Ok(None);
    }
    let (mut f, r) = reader(path)?;
    ensure!(r.size <= 4 * 1024 * 1024, "oversized metadata");
    let mut bytes = vec![0; r.size as usize];
    f.read_exact(&mut bytes)?;
    ensure!(revision(&f)? == r, "changed metadata");
    Ok(Some(serde_json::from_slice(&bytes)?))
}
fn archives(home: &Path) -> Result<HashSet<String>> {
    let Some(v) = metadata(&home.join(".dsh/storages/workspace.json"))? else {
        return Ok(HashSet::new());
    };
    let global = &v["global"];
    ensure!(
        v["unit"]["name"] == "workspace"
            && v["unit"]["version"] == 2
            && (global["pendingMutation"].is_null() || global["pendingMutation"] == false),
        "unstable DSH registry"
    );
    Ok(serde_json::from_value(
        global["archivedSessionIds"].clone(),
    )?)
}
fn inspect(dir: &Path) -> Result<Revision> {
    static NAME: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$").unwrap()
    });
    folder(dir)?;
    let mut latest = 0;
    for row in fs::read_dir(dir)? {
        let entry = row?;
        let name = entry.file_name();
        if let Some(groups) = NAME.captures(&name.to_string_lossy()) {
            ensure!(groups.get(2).is_some(), "mixed formats");
            let n = groups
                .get(1)
                .map(|n| n.as_str().parse::<u32>())
                .transpose()?
                .unwrap_or(0);
            latest = latest.max(n);
        }
    }
    ensure!(latest == 4, "unsupported DSH generation");
    Ok(reader(&dir.join(LOG))?.1)
}

pub(super) fn project_key(cwd: &str) -> String {
    // JS operates on UTF-16 code units (not Unicode scalars) before applying
    // its 251-byte ASCII cap. This lossy slug never replaces the real grant.
    let mut encoded = String::new();
    let mut separated = false;
    for u in cwd.encode_utf16() {
        if matches!(u, 47 | 58 | 92) {
            if !separated {
                encoded.push('-');
            }
            separated = true;
        } else {
            separated = false;
            if u < 128 && ((u as u8).is_ascii_alphanumeric() || matches!(u, 46 | 95 | 45)) {
                encoded.push(u as u8 as char);
            } else {
                encoded.push_str(&format!("~{u:04X}"));
            }
        }
    }
    let key = encoded.trim_start_matches('-');
    format!(
        "--{}--",
        if key.is_empty() {
            "root"
        } else {
            &key[..key.len().min(251)]
        }
    )
}
fn frame(r: &mut BufReader<File>, limit: u64) -> Result<String> {
    let start = r.stream_position()?;
    let mut prefix = [0; 5];
    r.read_exact(&mut prefix)?;
    ensure!(
        prefix[..4] == [0x28, 0xb5, 0x2f, 0xfd] && prefix[4] & 0x18 == 0,
        "invalid Zstandard frame"
    );
    r.seek_relative(-5)?;
    let mut decoder =
        zstd::stream::read::Decoder::with_buffer(r.by_ref().take(limit))?.single_frame();
    decoder.window_log_max(25)?;
    let mut raw = vec![];
    decoder.take(limit + 1).read_to_end(&mut raw)?;
    ensure!(
        raw.len() as u64 <= limit && raw.pop() == Some(b'\n') && r.stream_position()? > start,
        "incomplete DSH batch"
    );
    Ok(String::from_utf8(raw)?)
}
fn header(r: &mut BufReader<File>, sid: &str, project: &str) -> Result<Value> {
    let h: Value = serde_json::from_str(&frame(r, HEADER)?)?;
    let cwd = s(&h, "cwd");
    ensure!(
        h["type"] == "session"
            && h["version"] == 4
            && h["id"] == sid
            && Path::new(cwd).is_absolute()
            && h["createdAt"].as_u64().is_some_and(|v| v < 253402300800000)
            && h.get("origin").is_none()
            && h.get("parentSession").is_none()
            && h["delegationDepth"] == 0
            && h["isSeeded"] == false
            && project_key(cwd) == project,
        "not a primary session"
    );
    Ok(h)
}

fn summary(home: &Path, path: PathBuf, rev: Revision, sid: &str, project: &str) -> Result<Log> {
    let (file, before) = reader(&path)?;
    ensure!(before == rev, "changed log");
    let mut r = BufReader::new(file);
    let h = header(&mut r, sid, project)?;
    ensure!(revision(r.get_ref())? == rev, "changed header");
    let mut row = json!({"sessionId":sid,"cwd":h["cwd"],"createdAt":h["createdAt"],
        "updatedAt":rev.modified.duration_since(UNIX_EPOCH)?.as_millis() as u64});
    let cache = home
        .join(".dsh/storages/session_projcache/sessions")
        .join(format!("{sid}.json"));
    if let Some(cache) = metadata(&cache)? {
        let id = &cache["record"]["identity"];
        if cache["version"] == 7
            && id["formatVersion"] == 4
            && id["createdAt"] == h["createdAt"]
            && id["cwd"] == h["cwd"]
            && id["isSeeded"] == false
        {
            let rows = &cache["record"]["rows"];
            let dir = &rows["workingDirectory"]["val"];
            ensure!(
                dir.is_null() || dir == &h["cwd"],
                "changed working directory"
            );
            if let Some(title) = rows["title"]["val"].as_str() {
                row["title"] = json!(clip(title, 512));
            }
            let t = &rows["sessionListMetadata"]["val"]["lastPromptAt"];
            if t.as_u64()
                .is_some_and(|v| v < 253402300800000 && v >= h["createdAt"].as_u64().unwrap())
            {
                row["lastPromptAt"] = t.clone();
                row["updatedAt"] = t.clone();
            }
        }
    }
    Ok(Log {
        row,
        path,
        revision: rev,
    })
}

pub(super) fn scan(
    home: &Path,
    cached: HashMap<String, Log>,
    stop: &CancellationToken,
) -> Result<HashMap<String, Log>> {
    let root = home.join(".dsh/sessions");
    if !root.try_exists()? {
        return Ok(HashMap::new());
    }
    folder(&home.join(".dsh"))?;
    folder(&root)?;
    let archived = archives(home)?;
    let mut seen = HashSet::new();
    let mut out = HashMap::new();
    for project in fs::read_dir(root)?.flatten() {
        let base = project.path();
        if !project.file_type().is_ok_and(|m| m.is_dir()) || folder(&base).is_err() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&base) else {
            continue;
        };
        for item in entries.flatten() {
            ensure!(!stop.is_cancelled(), "scan cancelled");
            let id = item.file_name().to_string_lossy().into_owned();
            if !session_id(&id)
                || archived.contains(&id)
                || !item.file_type().is_ok_and(|m| m.is_dir())
            {
                continue;
            }
            if !seen.insert(id.clone()) {
                out.remove(&id);
                continue;
            }
            let Ok(rev) = inspect(&item.path()) else {
                continue;
            };
            let path = item.path().join(LOG);
            if let Some(row) = cached
                .get(&id)
                .filter(|l| l.path == path && l.revision == rev)
            {
                out.insert(id, row.clone());
            } else if let Ok(row) =
                summary(home, path, rev, &id, &project.file_name().to_string_lossy())
            {
                out.insert(id, row);
            }
        }
    }
    Ok(out)
}

pub(super) struct Page {
    pub events: Vec<Value>,
    pub before: Option<u64>,
    pub title: Option<String>,
}
/// Mirror the local plugin projection, not the whole native event. The
/// historical path never observes the live post receipt state machine.
fn tool_event(ev: &Value, active: &Value) -> Value {
    let data = &ev["data"];
    let msg = &data["message"];
    let content = match &msg["content"] {
        Value::Array(parts) => Value::Array(
            parts
                .iter()
                .filter_map(|p| match s(p, "type") {
                    "text" => Some(json!({"type":"text","text":p["text"]})),
                    "image" | "file" => Some(json!({"type":p["type"]})),
                    _ => None,
                })
                .collect(),
        ),
        Value::String(text) => json!(text),
        _ => Value::Null,
    };
    json!({"type":ev["type"],"time":ev["time"],"seq":ev["seq"],"turn":active,"step":data["step"],
        "callId":data["callId"].as_str().or_else(||msg["toolCallId"].as_str()),
        "name":data["name"].as_str().or_else(||msg["name"].as_str()),
        "input":data["arguments"],"output":content,"error":data["error"],"isError":msg["isError"]})
}

pub(super) fn page(log: &Log, before: Option<u64>, current: impl Fn() -> bool) -> Result<Page> {
    let (file, rev) = reader(&log.path)?;
    ensure!(rev == log.revision, "stale log");
    let mut r = BufReader::new(file);
    let h = header(
        &mut r,
        s(&log.row, "sessionId"),
        &project_key(s(&log.row, "cwd")),
    )?;
    ensure!(
        h["cwd"] == log.row["cwd"] && h["createdAt"] == log.row["createdAt"],
        "identity changed"
    );
    let mut events = VecDeque::new();
    let mut bytes = 0;
    let mut more = false;
    let mut seq = 0u64;
    let mut turn = Value::Null;
    let mut title = log.row["title"].as_str().map(str::to_owned);
    while r.stream_position()? < rev.size {
        ensure!(current(), "history cancelled");
        let batch = frame(&mut r, FRAME)?;
        for line in batch.split('\n') {
            let ev: Value = serde_json::from_str(line)?;
            let kind = ev["type"].as_str().context("missing event type")?;
            let data = &ev["data"];
            ensure!(
                ev["seq"] == seq && ev["time"].as_u64().is_some_and(|n| n < 253402300800000),
                "invalid event"
            );
            seq += 1;
            match kind {
                "workspace-root/change" | "working-directory/change" => {
                    anyhow::bail!("changed project")
                }
                "turn/start" | "step/start" => turn = data["turn"].clone(),
                "turn/end" => turn = Value::Null,
                "session/title" if data["title"].is_string() => {
                    title = Some(clip(s(data, "title"), 512))
                }
                _ => {}
            }
            if before.is_some_and(|n| seq > n) {
                continue;
            }
            let user = kind == "user/message" && data["source"]["kind"] == "user";
            let tool = matches!(kind, "tool/call" | "tool/result");
            if !user && !tool && !matches!(kind, "assistant/message" | "assistant/attempt") {
                continue;
            }
            let active = if data["turn"].is_null() {
                &turn
            } else {
                &data["turn"]
            };
            ensure!(
                (user && active.is_null() || count(active).is_some())
                    && (user || count(&data["step"]).is_some()),
                "invalid DSH turn"
            );
            let event = if tool {
                tool_event(&ev, active)
            } else {
                let parts = if user {
                    &data["content"]
                } else {
                    &data["message"]["content"]
                };
                let mut event = json!({"type":kind,"time":ev["time"],"seq":ev["seq"],"turn":active,"step":data["step"]});
                if !user && data["interrupted"] == true {
                    event["interrupted"] = json!(true);
                }
                projection::visible(&mut event, parts.as_array().into_iter().flatten(), !user);
                if s(&event, "text").is_empty() {
                    continue;
                }
                event
            };
            // Bound retained history by complete records, never a prefix of a tool output.
            bytes += line.len();
            events.push_back((line.len(), event));
            while events.len() > 64 || (events.len() > 1 && bytes > 2 * 1024 * 1024) {
                bytes -= events.pop_front().unwrap().0;
                more = true;
            }
        }
    }
    ensure!(
        revision(r.get_ref())? == log.revision && current(),
        "changed log"
    );
    let before = if more {
        events.front().and_then(|(_, x)| x["seq"].as_u64())
    } else {
        None
    };
    Ok(Page {
        events: events.into_iter().map(|(_, event)| event).collect(),
        title,
        before,
    })
}
