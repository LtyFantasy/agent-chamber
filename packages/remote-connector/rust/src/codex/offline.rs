//! AGENT-CODE-HOOK | Remote Harness §12.29 · offline catalog and visible history.
//! Read the owned state_5 index only. Refuse unsettled WALs, links, unknown
//! rewrites and profile changes. Never project raw response_item or reasoning.
use super::*;
use rusqlite::{Connection, OpenFlags};
use std::{
    collections::VecDeque,
    fs::{self, File},
    io::{BufRead, BufReader, Read},
};

#[derive(Clone, PartialEq)]
struct Entry {
    id: String,
    path: PathBuf,
    cwd: PathBuf,
    title: String,
    birth: Option<i64>,
    updated: i64,
}
struct Row {
    entry: Entry,
    grant: Grant,
    session: V,
    page: Option<(String, usize)>,
    version: Option<String>,
}
#[derive(Default)]
pub(super) struct Catalog {
    rows: HashMap<String, Row>,
    checked: Option<(String, Instant, bool)>,
}
pub(super) fn home(ctx: &Context) -> Result<(PathBuf, String)> {
    let home = common::directory(&ctx.codex_home())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            fs::metadata(&home.0)?.uid() == unsafe { libc::geteuid() },
            "foreign home"
        );
    }
    Ok(home)
}

fn stamp_handle(handle: &File) -> Result<String> {
    let m = handle.metadata()?;
    let (id, links) = common::file_ref(handle)?;
    ensure!(m.is_file() && links == 1, "invalid native file");
    #[cfg(unix)]
    let change = {
        use std::os::unix::fs::MetadataExt;
        ensure!(m.uid() == unsafe { libc::geteuid() }, "foreign file");
        format!("{}:{}", m.ctime(), m.ctime_nsec())
    };
    #[cfg(windows)]
    let change = "";
    Ok(format!("{id}:{change}:{}:{:?}", m.len(), m.modified()?))
}

pub(super) fn stamp(path: &Path) -> Result<String> {
    ensure!(
        common::directory(path.parent().context("no parent")?)?.0 == path.parent().unwrap(),
        "path moved"
    );
    let m = path.symlink_metadata()?;
    ensure!(m.is_file() && !m.is_symlink(), "bad native path");
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(m.file_attributes() & 0x400 == 0, "redirect");
    }
    let mut options = fs::OpenOptions::new();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.access_mode(0x80);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    stamp_handle(&options.read(true).open(path)?)
}
fn db_version(home: &Path) -> Result<(String, bool)> {
    let check = |suffix: &str| -> Result<(String, u64)> {
        let p = home.join(format!("state_5.sqlite{suffix}"));
        match p.symlink_metadata() {
            Ok(m) => Ok((stamp(&p)?, m.len())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok((String::new(), 0)),
            Err(e) => Err(e.into()),
        }
    };
    let main = check("")?;
    let wal = check("-wal")?;
    let shm = check("-shm")?;
    ensure!(
        main.1 > 0 && (wal.1 == 0 || shm.1 > 0) && check("-journal")?.1 == 0,
        "unsettled index"
    );
    Ok((format!("{}:{}", main.0, wal.0), wal.1 > 0))
}

fn source(s: &str) -> bool {
    matches!(s, "cli" | "vscode" | "appServer" | "app_server")
}
fn rollout(home: &Path, id: &str, path: &Path) -> Option<PathBuf> {
    let root = home.join("sessions");
    let path = dunce::simplified(path);
    let parts = path
        .strip_prefix(&root)
        .ok()?
        .iter()
        .map(|x| x.to_str())
        .collect::<Option<Vec<_>>>()?;
    let [y, m, d, file] = parts.as_slice() else {
        return None;
    };
    if y.len() != 4
        || m.len() != 2
        || d.len() != 2
        || ![y, m, d]
            .iter()
            .all(|v| v.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let prefix = file
        .strip_suffix(".zst")
        .unwrap_or(file)
        .strip_suffix(&format!("-{id}.jsonl"))?
        .strip_prefix("rollout-")?;
    if prefix.is_empty()
        || !prefix
            .bytes()
            .all(|c| c.is_ascii_digit() || b"T:-".contains(&c))
    {
        return None;
    }
    Some(path.to_owned())
}

fn entries(home: &Path, only: Option<&str>) -> Result<Vec<Entry>> {
    let version = db_version(home)?;
    let mut uri = url::Url::from_file_path(home.join("state_5.sqlite"))
        .map_err(|_| anyhow::anyhow!("invalid db"))?;
    uri.set_query(Some(if version.1 {
        "mode=ro"
    } else {
        "mode=ro&immutable=1"
    }));
    let db = Connection::open_with_flags(
        uri.as_str(),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
    )?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=50")?;
    ensure!(
        db.query_row(
            "SELECT type FROM sqlite_schema WHERE name='threads'",
            [],
            |r| r.get::<_, String>(0)
        )? == "table",
        "invalid index"
    );
    let columns = db
        .prepare("PRAGMA table_info(threads)")?
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    let mut guards = String::new();
    for k in [
        "agent_nickname",
        "agent_role",
        "agent_path",
        "attached_thread_parent_id",
        "parent_thread_id",
        "archived_at",
    ] {
        if columns.contains(k) {
            guards.push_str(&format!(" AND {k} IS NULL"));
        }
    }
    if columns.contains("ephemeral") {
        guards.push_str(" AND ephemeral=0");
    }
    if columns.contains("thread_source") {
        guards.push_str(" AND (thread_source IS NULL OR thread_source IN ('user','cli','vscode','appServer','app_server'))");
    }
    let title = if columns.contains("title") {
        "title"
    } else {
        "NULL"
    };
    let name = if columns.contains("name") {
        "NULLIF(name,'')"
    } else {
        "NULL"
    };
    let updated = if columns.contains("updated_at_ms") {
        "COALESCE(updated_at_ms,updated_at*1000)"
    } else {
        "updated_at*1000"
    };
    let birth = if columns.contains("created_at") {
        "created_at*1000"
    } else {
        "NULL"
    };
    let birth = if columns.contains("created_at_ms") {
        format!("COALESCE(created_at_ms,{birth})")
    } else {
        birth.into()
    };
    let sql=format!("SELECT id,cwd,source,rollout_path,substr(COALESCE({name},{title}),1,512),{updated} AS ms,{birth}
        FROM threads WHERE archived=0 {guards} AND (?1 IS NULL OR id=?1) ORDER BY ms DESC");
    let mut stmt = db.prepare(&sql)?;
    let mut rows = stmt.query([only])?;
    let mut seen = HashSet::new();
    let mut result = vec![];
    while let Some(r) = rows.next()? {
        let (Ok(id), Ok(cwd), Ok(origin), Ok(raw), Ok(updated)) = (
            r.get::<_, String>(0),
            r.get::<_, String>(1),
            r.get::<_, String>(2),
            r.get::<_, String>(3),
            r.get::<_, i64>(5),
        ) else {
            continue;
        };
        if !uuid(&id) || !source(&origin) || iso(updated).is_none() || !seen.insert(id.clone()) {
            continue;
        }
        let Some(path) = rollout(home, &id, Path::new(&raw)) else {
            continue;
        };
        let title = r
            .get::<_, String>(4)
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(|v| clean(&v, 512).0)
            .unwrap_or_else(|| "Codex".into());
        result.push(Entry {
            id,
            path,
            cwd: cwd.into(),
            title,
            birth: r.get(6).ok(),
            updated,
        });
    }
    ensure!(version == db_version(home)?, "index changed");
    Ok(result)
}

fn verify(ctx: &Context, profile: &(PathBuf, String), grant: &Grant, entry: &Entry) -> bool {
    ctx.allowed(grant)
        && home(ctx).is_ok_and(|h| &h == profile)
        && entries(&profile.0, Some(&entry.id)).is_ok_and(|rows| {
            rows.len() == 1 && rows[0].path == entry.path && rows[0].cwd == entry.cwd
        })
}

pub(super) struct Resume {
    entry: Entry,
    pub grant: Grant,
    pub version: String,
}
impl Resume {
    pub fn matches(&self, ctx: &Context, profile: &(PathBuf, String)) -> bool {
        verify(ctx, profile, &self.grant, &self.entry)
            && stamp(&self.entry.path).is_ok_and(|v| v == self.version)
    }
}
impl Catalog {
    pub fn snapshots(&self, ctx: &Context) -> Vec<V> {
        self.rows
            .values()
            .filter(|row| ctx.allowed(&row.grant))
            .map(|row| row.session.clone())
            .collect()
    }
    pub async fn invalidate(
        &mut self,
        ctx: &Context,
        keep: &HashSet<String>,
        online: bool,
    ) -> Result<()> {
        let remove = self
            .rows
            .keys()
            .filter(|id| !keep.contains(*id))
            .cloned()
            .collect::<Vec<_>>();
        for id in remove {
            let row = &self.rows[&id];
            if ctx.allowed(&row.grant) {
                let mut session = row.session.clone();
                session["phase"] = json!("unknown");
                session["incomplete"] = json!(true);
                session["capabilities"] = json!({"send":false,"stop":false,"approve":false,"busySend":"none","resume":false});
                ctx.publish(json!({"session":session,"messages":[]}))
                    .await?;
            }
            self.rows.remove(&id);
        }
        if online {
            self.rows.clear();
        }
        self.checked = None;
        Ok(())
    }
    pub async fn discover(
        &mut self,
        ctx: &Context,
        profile: &(PathBuf, String),
        resume: bool,
    ) -> Result<()> {
        let db = db_version(&profile.0);
        if db.as_ref().is_ok_and(|(v, _)| {
            self.checked.as_ref().is_some_and(|(stamp, at, r)| {
                stamp == v && at.elapsed() < Duration::from_secs(60) && *r == resume
            })
        }) {
            return Ok(());
        }
        let dir = profile.0.clone();
        let rows = tokio::task::spawn_blocking(move || entries(&dir, None))
            .await?
            .unwrap_or_default();
        let mut visible = HashSet::new();
        let mut grants = HashMap::new();
        let fixed = (!ctx.automatic()).then(|| ctx.grants("codex"));
        for entry in rows {
            let Some(grant) = grants
                .entry(entry.cwd.clone())
                .or_insert_with(|| match &fixed {
                    Some(grants) => grants
                        .iter()
                        .find(|g| same_path(g, &json!(entry.cwd)))
                        .cloned(),
                    None => ctx.resolve("codex", &entry.cwd),
                })
                .as_ref()
            else {
                continue;
            };
            if !ctx.allowed(grant)
                || !same_path(grant, &json!(entry.cwd))
                || stamp(&entry.path).is_err()
            {
                continue;
            }
            let id = entry.id.clone();
            visible.insert(id.clone());
            if let Some(old) = self
                .rows
                .get_mut(&id)
                .filter(|o| o.entry == entry && o.grant == *grant)
            {
                if old.version.is_some() && old.session["capabilities"]["resume"] != resume {
                    old.session["capabilities"]["resume"] = json!(resume);
                    ctx.publish(json!({"session":old.session,"messages":[]}))
                        .await?;
                }
                continue;
            }
            let mut session = grant.target(&entry.id, &uid());
            session["phase"] = json!("unloaded");
            session["turnId"] = V::Null;
            session["title"] = json!(entry.title);
            session["directory"] = directory(grant, entry.birth, Some(entry.updated));
            session["updatedAt"] = json!(iso(entry.updated));
            session["approvals"] = json!([]);
            session["capabilities"] = json!({"offline":"catalog","send":false,"stop":false,"approve":false,"busySend":"none","resume":false});
            ctx.publish(json!({"session":session,"messages":[]}))
                .await?;
            self.rows.insert(
                id,
                Row {
                    entry,
                    session,
                    grant: grant.clone(),
                    page: None,
                    version: None,
                },
            );
        }
        self.invalidate(ctx, &visible, false).await?;
        self.checked = db.ok().map(|(v, _)| (v, Instant::now(), resume));
        Ok(())
    }

    pub async fn open(
        &mut self,
        ctx: &Context,
        t: &Ticket,
        profile: &(PathBuf, String),
        resume: bool,
    ) -> std::result::Result<Option<Resume>, &'static str> {
        let target = t.target();
        let a = t.action();
        if a["kind"] != "open" || !t.command["notification"].is_null() {
            return Err("unavailable");
        }
        let row = self
            .rows
            .get_mut(s(&target["nativeId"]))
            .ok_or("stale_target")?;
        if !row.grant.matches(target) || target["runtimeId"] != row.session["runtimeId"] {
            return Err("stale_target");
        }
        if !verify(ctx, profile, &row.grant, &row.entry) {
            return Err("workspace");
        }
        let mut before = None;
        if let Some(token) = a.get("historyPage") {
            let Some((page, n)) = &row.page else {
                return Err("stale_target");
            };
            if token != page || a["resume"] == true {
                return Err("stale_target");
            }
            before = Some(*n);
        }
        if a["resume"] == true {
            let version = row
                .version
                .clone()
                .filter(|_| resume && row.session["capabilities"]["resume"] == true)
                .ok_or("stale_target")?;
            let source = Resume {
                entry: row.entry.clone(),
                grant: row.grant.clone(),
                version,
            };
            if !source.matches(ctx, profile) {
                return Err("stale_target");
            }
            return Ok(Some(source));
        }
        let (entry, grant, tk, host, version) = (
            row.entry.clone(),
            row.grant.clone(),
            t.clone(),
            ctx.clone(),
            row.version.clone(),
        );
        let page = tokio::task::spawn_blocking(move || {
            read(&entry, &grant, before, version, || {
                tk.current() && host.enabled("codex")
            })
        })
        .await
        .map_err(|_| "history_unavailable")?
        .map_err(|e| {
            if e.to_string() == "history_too_large" {
                "history_too_large"
            } else {
                "history_unavailable"
            }
        })?;
        if !t.current() || !verify(ctx, profile, &row.grant, &row.entry) {
            return Err("stale_target");
        }
        let mut session = row.session.clone();
        session["incomplete"] = json!(page.incomplete);
        session["capabilities"]["offline"] = json!("history");
        session["capabilities"]["resume"] = json!(resume);
        session["capabilities"]
            .as_object_mut()
            .unwrap()
            .remove("historyPage");
        if let Some((token, _)) = &page.next {
            session["capabilities"]["historyPage"] = json!(token);
        }
        ctx.publish(json!({"session":session,"messages":page.messages}))
            .await
            .map_err(|_| "history_unavailable")?;
        row.session = session;
        row.version = Some(page.version);
        row.page = page.next;
        Ok(None)
    }
}

struct OfflinePage {
    messages: Vec<V>,
    next: Option<(String, usize)>,
    version: String,
    incomplete: bool,
}
fn item_key(v: &V) -> bool {
    let id = s(v);
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
}

// The rollout can carry both a Responses call/output pair and a richer native
// execution event. Only explicit tool fields belong to the conversation.
struct ToolRecord {
    id: String,
    label: &'static str,
    status: &'static str,
    fields: V,
}
impl ToolRecord {
    fn parse(p: &V, response: bool) -> Option<Self> {
        if !item_key(&p["call_id"]) {
            return None;
        }
        let kind = s(&p["type"]);
        let (label, status, fields) = match (response, kind) {
            (true, "function_call" | "custom_tool_call") => {
                let name = p["name"].as_str().filter(|n| !n.is_empty())?;
                let label = match name {
                    "exec_command" | "shell" | "shell_command" | "write_stdin" => "Command",
                    "apply_patch" => "File change",
                    _ if name.starts_with("mcp__") || s(&p["namespace"]).starts_with("mcp__") => {
                        "MCP tool"
                    }
                    _ => "Tool",
                };
                let input = if kind == "function_call" {
                    &p["arguments"]
                } else {
                    &p["input"]
                };
                (
                    label,
                    "unknown",
                    json!({"name":name,"namespace":p["namespace"],"input":input}),
                )
            }
            (true, "function_call_output" | "custom_tool_call_output") => {
                let output = match &p["output"] {
                    V::String(_) => p["output"].clone(),
                    V::Array(parts) => V::Array(
                        parts
                            .iter()
                            .filter(|part| part["type"] == "input_text" && part["text"].is_string())
                            .map(|part| json!({"type":"input_text","text":part["text"]}))
                            .collect(),
                    ),
                    _ => return None,
                };
                ("Tool", "completed", json!({"output":output}))
            }
            (false, "exec_command_end") => {
                let status = match s(&p["status"]) {
                    "declined" => "declined",
                    "interrupted" => "interrupted",
                    "failed" => "failed",
                    _ if p["exit_code"].as_i64().is_some_and(|code| code != 0) => "failed",
                    _ => "completed",
                };
                (
                    "Command",
                    status,
                    json!({"command":p["command"],"cwd":p["cwd"],
                    "stdout":p["stdout"],"stderr":p["stderr"],"aggregatedOutput":p["aggregated_output"],
                    "exitCode":p["exit_code"],"duration":p["duration"]}),
                )
            }
            (false, "patch_apply_end") => {
                let status = match s(&p["status"]) {
                    "declined" => "declined",
                    "failed" => "failed",
                    _ if p["success"] == false => "failed",
                    _ => "completed",
                };
                (
                    "File change",
                    status,
                    json!({"changes":p["changes"],"stdout":p["stdout"],"stderr":p["stderr"]}),
                )
            }
            (false, "mcp_tool_call_end") => {
                let invocation = &p["invocation"];
                let ok = &p["result"]["Ok"];
                let error = &p["result"]["Err"];
                let status = if !error.is_null() || ok["isError"] == true || ok["is_error"] == true
                {
                    "failed"
                } else {
                    "completed"
                };
                (
                    "MCP tool",
                    status,
                    json!({"server":invocation["server"],"tool":invocation["tool"],
                    "arguments":invocation["arguments"],"content":ok["content"],"structuredContent":ok["structuredContent"],
                    "error":error,"duration":p["duration"]}),
                )
            }
            _ => return None,
        };
        Some(Self {
            id: s(&p["call_id"]).to_owned(),
            label,
            status,
            fields,
        })
    }
    fn merge(&mut self, part: Self, response: bool) {
        if !response || self.status == "unknown" {
            self.status = part.status;
        }
        if !response {
            self.label = part.label;
        }
        for (k, v) in part.fields.as_object().unwrap() {
            if !v.is_null() {
                self.fields[k] = v.clone();
            }
        }
    }
}

struct HistoryRow {
    message: V,
    tool: Option<ToolRecord>,
}
impl HistoryRow {
    fn render(mut self) -> V {
        if let Some(tool) = self.tool {
            self.message["status"] = json!(match tool.status {
                "failed" | "declined" => "failed",
                "unknown" | "interrupted" => "interrupted",
                _ => "completed",
            });
            self.message["text"] =
                V::String(common::tool_text(tool.label, tool.status, tool.fields));
        }
        self.message
    }
}

/// Stream bounded lines even when a native record contains a huge base64 blob.
/// Re-scan a stable version for an older page. Decompressed text stays in RAM.
fn read(
    entry: &Entry,
    grant: &Grant,
    before: Option<usize>,
    prior: Option<String>,
    current: impl Fn() -> bool,
) -> Result<OfflinePage> {
    let version = stamp(&entry.path)?;
    ensure!(
        current() && (before.is_none() || prior.as_ref() == Some(&version)),
        "stale history"
    );
    let file = File::open(&entry.path)?;
    ensure!(
        stamp_handle(&file)? == version && stamp(&entry.path)? == version,
        "history changed"
    );
    let input: Box<dyn Read + '_> = if entry.path.extension().is_some_and(|x| x == "zst") {
        let mut decoder = zstd::stream::read::Decoder::new(&file)?;
        decoder.window_log_max(27)?;
        Box::new(decoder)
    } else {
        Box::new(&file)
    };
    let mut reader = BufReader::with_capacity(64 << 10, input);
    let mut rows = VecDeque::<HistoryRow>::new();
    let mut calls = HashSet::new();
    let mut count = 0usize;
    let mut total = 0usize;
    let mut verified = false;
    let mut legacy = false;
    let mut incomplete = false;
    let mut turn = V::Null;
    let mut order = 0;
    let mut ord = [0usize; 4];
    let mut line = Vec::new();
    loop {
        line.clear();
        let mut over = false;
        loop {
            let buf = reader.fill_buf()?;
            if buf.is_empty() {
                break;
            }
            let n = buf.iter().position(|&c| c == b'\n');
            let len = n.unwrap_or(buf.len());
            if line.len() + len > 8 << 20 {
                over = true;
            }
            if !over {
                line.extend_from_slice(&buf[..len]);
            }
            let consumed = len + usize::from(n.is_some());
            reader.consume(consumed);
            total += consumed;
            ensure!(total <= 512 << 20, "history_too_large");
            ensure!(current(), "expired");
            if n.is_some() {
                break;
            }
        }
        if over {
            ensure!(verified, "history_too_large");
            incomplete = true;
            continue;
        }
        if line.is_empty() {
            if reader.fill_buf()?.is_empty() {
                break;
            }
            continue;
        }
        let row: V = serde_json::from_slice(&line)?;
        let p = &row["payload"];
        if !verified {
            ensure!(
                row["type"] == "session_meta"
                    && p["id"] == entry.id
                    && same_path(grant, &p["cwd"])
                    && [
                        "parent_thread_id",
                        "agent_role",
                        "agent_nickname",
                        "agent_path",
                        "attached_thread_parent_id"
                    ]
                    .iter()
                    .all(|&k| p[k].is_null())
                    && p["archived"] != true
                    && p["ephemeral"] != true
                    && (p["source"].is_null() || source(s(&p["source"]))),
                "unverified session"
            );
            verified = true;
            // A fork may inherit a prefix outside this grant. Only the indexed
            // rollout is authorized, so every page must report the missing prefix.
            incomplete |= !p["history_base"].is_null();
            legacy = s(&p["cli_version"]).starts_with("0.159.");
            continue;
        }
        ensure!(row["type"] != "session_meta", "multiple sessions");
        let response = row["type"] == "response_item";
        if !response && row["type"] != "event_msg" {
            continue;
        }
        ensure!(
            (p["thread_id"].is_null() || p["thread_id"] == entry.id)
                && p["type"] != "thread_rolled_back",
            "history rewritten"
        );
        match (response, s(&p["type"])) {
            (false, "task_started") => {
                turn = p["turn_id"].clone();
                calls.clear();
                ord = [0; 4];
                continue;
            }
            (false, "task_complete" | "turn_aborted") => {
                turn = V::Null;
                calls.clear();
                continue;
            }
            _ => {}
        }
        let turn_id = if p["turn_id"].is_null() {
            &turn
        } else {
            &p["turn_id"]
        };
        if !item_key(turn_id) {
            continue;
        }
        let tool = ToolRecord::parse(p, response);
        let (role, text, mut id) = if let Some(part) = &tool {
            let key = (s(turn_id).to_owned(), part.id.clone());
            // Replay through EOF, even on older pages. A result may follow
            // many other messages, and must not consume a second ordinal.
            if calls.contains(&key) {
                if let Some(call) = rows
                    .iter_mut()
                    .filter(|row| row.message["turnId"] == *turn_id)
                    .filter_map(|row| row.tool.as_mut())
                    .find(|t| t.id == part.id)
                {
                    call.merge(tool.unwrap(), response);
                }
                continue;
            }
            if response
                && matches!(
                    s(&p["type"]),
                    "function_call_output" | "custom_tool_call_output"
                )
            {
                continue;
            }
            calls.insert(key);
            ("tool", String::new(), part.id.clone())
        } else {
            match (response, s(&p["type"])) {
                (false, "item_completed") => {
                    let item = &p["item"];
                    let user = match s(&item["type"]) {
                        "UserMessage" => true,
                        "AgentMessage" => false,
                        _ => continue,
                    };
                    ensure!(item_key(&item["id"]), "missing native item");
                    let text = array(&item["content"])
                        .iter()
                        .filter(|x| matches!(s(&x["type"]), "text" | "Text"))
                        .filter_map(|x| x["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n");
                    (
                        if user { "user" } else { "assistant" },
                        text,
                        s(&item["id"]).to_owned(),
                    )
                }
                (false, kind @ ("user_message" | "agent_message")) if legacy => (
                    if kind == "user_message" {
                        "user"
                    } else {
                        "assistant"
                    },
                    s(&p["message"]).to_owned(),
                    String::new(),
                ),
                _ => continue,
            }
        };
        if text.is_empty() && tool.is_none() {
            incomplete = true;
            continue;
        }
        if legacy {
            let (index, role) = match role {
                "user" => (1, role),
                "tool" if tool.as_ref().is_some_and(|t| t.label == "MCP tool") => (3, "mcp"),
                "tool" => (2, role),
                _ => (0, role),
            };
            ord[index] += 1;
            id = format!("{}:{role}:{}", s(turn_id), ord[index]);
        }
        if before.is_some_and(|n| n <= count) {
            continue;
        }
        let time = if p["started_at_ms"].is_null() {
            millis(&row["timestamp"])
        } else {
            p["started_at_ms"].as_i64()
        }
        .context("missing time")?;
        let mut m = json!({"turnId":turn_id,"messageId":id,"role":role,"status":"completed","at":iso(time).context("invalid time")?});
        m["text"] = V::String(text);
        order = time.max(order + 1);
        if order != time {
            m["historyOrderAt"] = json!(iso(order).context("bad order")?);
        }
        count += 1;
        rows.push_back(HistoryRow { message: m, tool });
        if rows.len() > 48 {
            rows.pop_front();
        }
    }
    ensure!(
        current()
            && verified
            && before.is_none_or(|n| n == count)
            && stamp_handle(&file)? == version
            && stamp(&entry.path)? == version,
        "history changed"
    );
    // Size the enriched rows, retaining a single oversized row for the host
    // to fragment. Dropping it would repeat the same cursor indefinitely.
    let mut messages = VecDeque::new();
    let mut bytes = 0;
    for row in rows.into_iter().rev() {
        let message = row.render();
        bytes += message.to_string().len() + 1;
        if !messages.is_empty() && bytes > FRAME - 8192 {
            break;
        }
        messages.push_front(message);
    }
    let left = count - messages.len();
    Ok(OfflinePage {
        version,
        incomplete: incomplete || messages.is_empty(),
        next: (left > 0).then(|| (uid(), left)),
        messages: messages.into(),
    })
}
