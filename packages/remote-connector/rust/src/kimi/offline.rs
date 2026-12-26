//! AGENT-CODE-HOOK | Remote Harness §12.29. No transcript reads during discovery.
//! A live WAL can carry revocations. An immutable read is safe only without it.
use super::*;
use files::Stamp;
use rusqlite::{Connection, OpenFlags};
use sha1::{Digest, Sha1};
use std::io::{BufRead, BufReader, Read};

#[derive(Clone, PartialEq)]
struct IndexVersion {
    profile: String,
    main: Stamp,
    wal: Option<Stamp>,
}
fn version(home: &Path) -> Result<(IndexVersion, url::Url)> {
    let profile = files::direct(home)?;
    let dir = home.join("database");
    let db = dir.join("session-index-v5.sqlite");
    let main = files::identity(&db)?;
    let side = |suffix: &str| -> Result<Option<Stamp>> {
        let p = dir.join(format!("session-index-v5.sqlite-{suffix}"));
        match p.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            _ => Ok(Some(files::identity(&p)?)),
        }
    };
    let wal = side("wal")?;
    let live = wal.as_ref().is_some_and(|s| s.len > 0);
    let shm = side("shm")?;
    ensure!(
        main.len > 0
            && (!live || shm.is_some_and(|s| s.len > 0))
            && side("journal")?.is_none_or(|s| s.len == 0),
        "unsettled Kimi DB"
    );
    let mut url = url::Url::from_file_path(db).map_err(|_| anyhow!("invalid db path"))?;
    url.set_query(Some(if live {
        "mode=ro"
    } else {
        "mode=ro&immutable=1"
    }));
    Ok((IndexVersion { profile, main, wal }, url))
}

#[derive(Default)]
pub(super) struct Index {
    stamp: Option<IndexVersion>,
    rows: HashMap<String, (V, i64)>,
}
impl Index {
    pub fn list(&mut self, home: &Path, harness: &str) -> Result<Vec<V>> {
        let (stamp, url) = version(home)?;
        ensure!(
            self.stamp
                .as_ref()
                .is_none_or(|s| s.profile == stamp.profile),
            "Kimi home changed"
        );
        if Some(&stamp) != self.stamp.as_ref() {
            let db = Connection::open_with_flags(
                url.as_str(),
                OpenFlags::SQLITE_OPEN_READ_ONLY
                    | OpenFlags::SQLITE_OPEN_URI
                    | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?;
            db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")?;
            ensure!(
                db.query_row(
                    "SELECT type FROM sqlite_schema WHERE name='session_summary'",
                    [],
                    |r| r.get::<_, String>(0)
                )? == "table",
                "invalid session index"
            );
            let created = if db.query_row(
                "SELECT count(*) FROM pragma_table_info('session_summary') WHERE name='created_at'",
                [],
                |r| r.get::<_, i64>(0),
            )? > 0
            {
                "created_at"
            } else {
                "NULL"
            };
            let mut query=db.prepare(&format!("SELECT id,project_id,cwd,substr(title,1,512),updated_at,client_kind,visibility_mask,{created} FROM session_summary WHERE archived=0 AND archived_at IS NULL AND parent_id IS NULL"))?;
            let mut rows = HashMap::new();
            let mut it = query.query([])?;
            while let Some(r) = it.next()? {
                let (Ok(id), Ok(ws), Ok(cwd), Ok(at), Ok(kind), Ok(mask)) = (
                    r.get::<_, String>(0),
                    r.get::<_, String>(1),
                    r.get::<_, String>(2),
                    r.get::<_, i64>(4),
                    r.get::<_, Option<String>>(5),
                    r.get::<_, i64>(6),
                ) else {
                    continue;
                };
                let Some(time) = millis(at) else { continue };
                if !valid_id(&id)
                    || !valid_workspace(&ws)
                    || !(0..=15).contains(&mask)
                    || !matches!(kind.as_deref(), None | Some("desktop" | "cli/web"))
                {
                    continue;
                }
                let mut v = json!({"id":id,"workspace_id":ws,"cwd":cwd,"title":r.get::<_,String>(3).unwrap_or_default(),"updated_at":time,"archived":false});
                if let Some(c) = r.get::<_, i64>(7).ok().and_then(millis) {
                    v["created_at"] = json!(c)
                }
                if let Some(k) = kind {
                    v["client_kind"] = json!(k)
                }
                ensure!(
                    rows.insert(id, (v, mask)).is_none(),
                    "duplicate Kimi session"
                );
            }
            ensure!(version(home)?.0 == stamp, "index changed");
            self.stamp = Some(stamp);
            self.rows = rows;
        }
        let bit = if harness == DESKTOP { 1 } else { 2 };
        Ok(self
            .rows
            .values()
            .filter(|(_, mask)| *mask == 0 || mask & bit != 0)
            .map(|(r, _)| r.clone())
            .collect())
    }
}
fn folder(home: &Path, row: &V) -> PathBuf {
    home.join("sessions")
        .join(text(&row["workspace_id"]))
        .join(text(&row["id"]))
}
pub(super) fn present(home: &Path, row: &V) -> bool {
    files::identity(&folder(home, row).join("state.json")).is_ok_and(|s| s.len > 0)
}

#[derive(Clone, PartialEq)]
pub(super) struct Source {
    state: Stamp,
    wire: PathBuf,
    log: Stamp,
}
#[derive(Clone)]
pub(super) struct Cursor {
    pub id: String,
    before: usize,
}
pub(super) struct History {
    pub row: V,
    pub cursor: Option<Cursor>,
    pub source: Option<Source>,
}
pub(super) fn verify(
    index: &Mutex<Index>,
    home: &Path,
    harness: &str,
    grant: &Grant,
    row: &V,
) -> Result<Source> {
    let found = index
        .lock()
        .unwrap()
        .list(home, harness)?
        .into_iter()
        .any(|v| v == *row);
    ensure!(found && allows(grant, &row["cwd"]), "session moved");
    let dir = folder(home, row);
    let path = dir.join("state.json");
    let state = files::identity(&path)?;
    let data: V = serde_json::from_slice(&files::read(&path, 2 << 20)?)?;
    let main = &data["agents"]["main"];
    let base = dir.join("agents/main");
    let custom = &data["custom"];
    let vis = if harness == DESKTOP { "desktop" } else { "cli" };
    ensure!(
        data["id"] == row["id"]
            && data["version"] == 2
            && data["archived"] == false
            && data["archivedAt"].is_null()
            && data
                .get("projectId")
                .is_none_or(|s| *s == row["workspace_id"])
            && data.get("environmentId").is_none_or(|s| *s == "local")
            && (custom.is_null() || custom.is_object())
            && custom["parent_session_id"].is_null()
            && custom["child_session_kind"].is_null()
            && data.get("clientKind") == row.get("client_kind")
            && allows(grant, &data["cwd"])
            && main["type"] == "main"
            && Path::new(field(main, "homedir")?) == base
            && data
                .get("visibility")
                .is_none_or(|v| array(v).iter().any(|k| *k == vis))
            && files::identity(&path)? == state,
        "invalid Kimi session"
    );
    let wire = base.join("wire.jsonl");
    let log = files::identity(&wire)?;
    Ok(Source { state, wire, log })
}

fn user_text(m: &V) -> String {
    // KAP consumes the generated file descriptor as an attachment. A user's
    // ordinary sentence beginning with "Attached file " is still their text.
    static FILE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?s)^Attached file ".+" \(.+, \d+ bytes\): .+ — open it with the Read tool$"#)
            .unwrap()
    });
    let parts = array(&m["content"]);
    let mut skip = if parts
        .iter()
        .any(|p| p["meta"]["source"] == "skill activation")
    {
        0
    } else {
        array(&m["origin"]["skillActivations"]).len()
    };
    parts
        .iter()
        .filter_map(|p| {
            if p["type"] != "text" || !p["meta"].is_null() {
                return None;
            }
            let s = p["text"].as_str()?;
            if skip > 0 {
                skip -= 1;
                return None;
            }
            if FILE.is_match(s)
                || (s.starts_with("<system>Image compressed to fit model limits:")
                    && s.ends_with("</system>"))
            {
                return None;
            }
            Some(s)
        })
        .collect::<Vec<_>>()
        .join("\n")
}
// Keep call metadata only for the bounded page. A later result updates the
// call in place even if its wire position is beyond this page's cursor.
struct WireMessage {
    message: V,
    pending: Option<(V, V)>,
}
impl WireMessage {
    fn finish(&mut self, status: &str, result: &V) {
        let Some((_, mut fields)) = self.pending.take() else {
            return;
        };
        let output = &result["output"];
        // KAP joins text blocks without separators and exposes media separately.
        fields[if status == "failed" {
            "error"
        } else {
            "output"
        }] = match output {
            V::String(_) => output.clone(),
            V::Array(parts) => V::String(
                parts
                    .iter()
                    .filter(|p| p["type"] == "text")
                    .filter_map(|p| p["text"].as_str())
                    .collect(),
            ),
            _ => V::Null,
        };
        fields["note"] = result["note"].clone();
        fields["durationMs"] = result["durationMs"].clone();
        let label = projection::category(text(&fields["name"]));
        self.message["text"] = V::String(crate::common::tool_text(label, status, fields));
        self.message["status"] = json!(status);
    }
}
#[derive(Default)]
struct Wire {
    ordinal: usize,
    count: usize,
    compacting: bool,
    steer: bool,
    anchors: Vec<(usize, usize)>,
    turn: Option<(String, V)>,
    prompt: Option<(V, V)>,
    step: Option<(String, i64, u64)>,
    messages: VecDeque<WireMessage>,
}
fn timestamp(v: &V) -> Result<i64> {
    v.as_i64()
        .filter(|&n| millis(n).is_some())
        .ok_or_else(|| anyhow!("bad Kimi timestamp"))
}
impl Wire {
    fn begin(&mut self, at: i64, number: V) {
        // This is the native KAP 1.5 turn naming algorithm. Keep offline and live rows identical.
        let digest = Sha1::digest(format!("main\n{}\n{at}", self.ordinal));
        self.ordinal += 1;
        self.turn = Some((format!("t_{}", hex::encode(&digest[..6])), number));
        self.prompt = None;
        self.step = None;
    }
    fn add(
        &mut self,
        id: &str,
        role: &str,
        body: &str,
        time: i64,
        until: usize,
    ) -> Option<&mut WireMessage> {
        let (turn, _) = self.turn.as_ref()?;
        if (body.is_empty() && role != "tool")
            || id.is_empty()
            || id.len() > 220
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
        {
            return None;
        }
        self.count += 1;
        if self.count > until {
            return None;
        }
        let message = json!({"turnId":turn,"messageId":format!("{turn}:{id}"),"role":role,"status":"completed","at":millis(time),"text":body});
        self.messages.push_back(WireMessage {
            message,
            pending: None,
        });
        if self.messages.len() > 50 {
            self.messages.pop_front();
        }
        self.messages.back_mut()
    }
    fn parse(&mut self, e: &V, until: usize) -> Result<()> {
        if e["agentId"] != "main" {
            return Ok(());
        }
        match text(&e["type"]) {
            "turn.prompt" => self.prompt = Some((e["turnId"].clone(), e["promptId"].clone())),
            "turn.steer" => self.steer = true,
            "turn.ended" => {
                if self.prompt.as_ref().is_some_and(|(n, _)| *n == e["turnId"]) {
                    self.prompt = None
                }
                if self.turn.as_ref().is_some_and(|(_, n)| *n == e["turnId"]) {
                    self.turn = None;
                    self.step = None
                }
                self.steer = false;
            }
            "context.append_message" => {
                let m = &e["message"];
                ensure!(m.is_object(), "invalid wire message");
                if m["role"] != "user" {
                    return Ok(());
                }
                let o = &m["origin"];
                let kind = text(&o["kind"]);
                match kind {
                    "injection" => return Ok(()),
                    "compaction_summary" => {
                        self.ordinal += usize::from(self.turn.is_none());
                        return Ok(());
                    }
                    "system_trigger" | "retry"
                        if self.prompt.is_none()
                            && !matches!(text(&o["name"]), "goal_continuation" | "subagent") =>
                    {
                        return Ok(())
                    }
                    "skill_activation" | "plugin_command" if o["trigger"] != "user-slash" => {
                        return Ok(())
                    }
                    _ => {}
                }
                let at = timestamp(&e["time"])?;
                let id = m["id"]
                    .as_str()
                    .or_else(|| self.prompt.as_ref().and_then(|(_, v)| v.as_str()))
                    .unwrap_or_default()
                    .to_owned();
                let in_turn = o["inTurn"] == true
                    || (self.prompt.is_none()
                        && (self.steer
                            || matches!(kind, "task" | "background_task" | "task_notification")));
                let standalone = self.prompt.is_none() && !(in_turn && self.turn.is_some());
                if matches!(kind, "" | "user" | "skill_activation" | "plugin_command") {
                    self.anchors.push((self.ordinal, self.count))
                }
                if !in_turn || self.turn.is_none() {
                    self.begin(
                        at,
                        self.prompt
                            .as_ref()
                            .map(|p| p.0.clone())
                            .unwrap_or_default(),
                    )
                }
                if kind == "user" {
                    self.add(&id, "user", &user_text(m), at, until);
                }
                if standalone {
                    self.turn = None
                }
                self.steer = false;
            }
            "context.append_loop_event" => {
                let event = &e["event"];
                ensure!(event.is_object(), "invalid wire event");
                if event["type"] == "step.begin" && event["uuid"].is_string() {
                    let at = timestamp(&e["time"])?;
                    let n = event["turnId"]
                        .as_i64()
                        .or_else(|| text(&event["turnId"]).parse().ok());
                    if self
                        .turn
                        .as_ref()
                        .is_none_or(|(_, v)| !v.is_null() && v.as_i64() != n)
                    {
                        self.begin(at, json!(n))
                    }
                    self.step = Some((text(&event["uuid"]).to_owned(), at, 0));
                } else if event["type"] == "content.part" {
                    if let Some((id, at, parts)) = &mut self.step {
                        if event["stepUuid"] != *id {
                            return Ok(());
                        }
                        let block = if event["block"].is_null() {
                            Some(*parts)
                        } else {
                            event["block"].as_u64()
                        };
                        *parts += 1;
                        // Every native part consumes its ordinal, including
                        // hidden thinking and files. Only KAP-visible blocks
                        // have a corresponding item on the live subscription.
                        let part = &event["part"];
                        let body = match text(&part["type"]) {
                            "text" => part["text"].as_str(),
                            "think" if part["hidden"] != true => part["think"].as_str(),
                            _ => None,
                        };
                        if let (Some(block), Some(body)) = (block, body) {
                            let time = if event["startedAt"].is_null() {
                                *at
                            } else {
                                timestamp(&event["startedAt"])?
                            };
                            let id = format!("{id}:{block}");
                            if let Some(row) = self.add(&id, "assistant", body, time, until) {
                                if part["type"] == "think" {
                                    projection::mark_reasoning(&mut row.message);
                                }
                            }
                        }
                    }
                } else if event["type"] == "tool.call" {
                    let Some((step, _, _)) = &self.step else {
                        return Ok(());
                    };
                    let id = text(&event["toolCallId"]);
                    if event["stepUuid"] != *step || text(&event["name"]).is_empty() {
                        return Ok(());
                    }
                    if let Some(row) = self.add(id, "tool", "", timestamp(&e["time"])?, until) {
                        row.pending = Some((
                            event["uuid"].clone(),
                            json!({
                                "name":event["name"], "input":event["args"], "inputText":event["argsRaw"],
                                "argumentsError":event["argumentsError"]
                            }),
                        ));
                    }
                } else if event["type"] == "tool.result" {
                    let Some((turn, _)) = &self.turn else {
                        return Ok(());
                    };
                    let id = format!("{turn}:{}", text(&event["toolCallId"]));
                    let result = &event["result"];
                    if result.is_object() {
                        if let Some(row) = self.messages.iter_mut().rev().find(|row| {
                            row.message["messageId"] == id
                                && row.pending.as_ref().is_some_and(|(uuid, _)| {
                                    event["parentUuid"].is_null() || *uuid == event["parentUuid"]
                                })
                        }) {
                            row.finish(
                                if result["isError"] == true {
                                    "failed"
                                } else {
                                    "completed"
                                },
                                result,
                            );
                        }
                    }
                }
            }
            "full_compaction.begin" => self.compacting = true,
            "full_compaction.complete" | "full_compaction.cancel" => {
                if self.compacting
                    && self.turn.is_none()
                    && (e["type"] == "full_compaction.complete" || !e["error"].is_null())
                {
                    self.ordinal += 1
                }
                self.compacting = false;
            }
            "context.apply_compaction" if !self.compacting && self.turn.is_none() => {
                self.ordinal += 1
            }
            "context.clear" => *self = Self::default(),
            "context.undo" => {
                let n = e["count"]
                    .as_u64()
                    .filter(|&v| v > 0)
                    .ok_or_else(|| anyhow!("invalid undo"))? as usize;
                if let Some(idx) = self.anchors.len().checked_sub(n) {
                    let (ordinal, count) = self.anchors[idx];
                    let removed = until.min(self.count) - until.min(count);
                    self.messages
                        .truncate(self.messages.len().saturating_sub(removed));
                    self.anchors.truncate(idx);
                    self.ordinal = ordinal;
                    self.count = count;
                    self.prompt = None;
                    self.step = None;
                    self.turn = None;
                    self.steer = false;
                }
            }
            "forked" => bail!("fork requires native history"),
            _ => {}
        }
        Ok(())
    }
}

#[test]
fn wire_keeps_visible_thinking_without_renumbering_later_blocks() {
    let mut wire = Wire::default();
    let event =
        |e: V| json!({"type":"context.append_loop_event","agentId":"main","time":100,"event":e});
    wire.parse(
        &event(json!({"type":"step.begin","uuid":"step","turnId":1})),
        usize::MAX,
    )
    .unwrap();
    for part in [
        json!({"type":"think","hidden":true,"think":"private"}),
        json!({"type":"think","text":"private"}),
        json!({"type":"think","think":"看🌍","signature":"private"}),
        json!({"type":"image","text":"private"}),
        json!({"type":"text","text":"答"}),
    ] {
        wire.parse(
            &event(json!({"type":"content.part","stepUuid":"step","part":part})),
            usize::MAX,
        )
        .unwrap();
    }
    let turn = &wire.turn.as_ref().unwrap().0;
    assert_eq!(wire.messages.len(), 2);
    let first = &wire.messages[0].message;
    assert_eq!(first["messageId"], format!("{turn}:step:2"));
    assert_eq!(first["text"], "看🌍");
    assert_eq!(first["reasoningRanges"], json!([[0, 3]]));
    assert!(!first.to_string().contains("private"));
    let answer = &wire.messages[1].message;
    assert_eq!(answer["messageId"], format!("{turn}:step:4"));
    assert!(answer.get("reasoningRanges").is_none());
}

pub(super) fn history(
    source: &Source,
    cursor: Option<&Cursor>,
    current: impl Fn() -> bool,
) -> Result<(Vec<V>, Option<Cursor>)> {
    let mut until = cursor.map_or(usize::MAX, |c| c.before);
    // A large undo can empty a bounded window. Replay once with the newly proven end.
    loop {
        let (f, stamp) = files::open(&source.wire)?;
        ensure!(stamp == source.log, "Kimi wire replaced");
        let mut reader = BufReader::new(f);
        let mut line = Vec::new();
        let mut header = false;
        let mut wire = Wire::default();
        const LIMIT: u64 = 16 << 20;
        loop {
            ensure!(current(), "expired history");
            line.clear();
            let n = (&mut reader).take(LIMIT + 1).read_until(b'\n', &mut line)?;
            if n == 0 {
                break;
            }
            ensure!(n as u64 <= LIMIT, "oversized Kimi wire line");
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let e: V = serde_json::from_slice(&line)?;
            ensure!(e.is_object(), "invalid wire line");
            if !header {
                ensure!(
                    e["type"] == "metadata" && e["protocol_version"] == "1.5",
                    "unknown wire format"
                );
                header = true;
            } else {
                wire.parse(&e, until)?
            }
        }
        ensure!(
            header
                && (until == usize::MAX || wire.count >= until)
                && files::identity(&source.wire)? == stamp,
            "incomplete Kimi history"
        );
        if wire.messages.len() < wire.count.min(50) && until == usize::MAX {
            until = wire.count;
            continue;
        }
        let before = wire.count.min(until) - wire.messages.len();
        return Ok((
            wire.messages
                .into_iter()
                .map(|mut row| {
                    row.finish("interrupted", &V::Null);
                    row.message
                })
                .collect(),
            (before > 0).then(|| Cursor { id: uid(), before }),
        ));
    }
}
