//! AGENT-CODE-HOOK | Remote Harness §12.23, §12.29.
//! Durable sequence numbers supply native message IDs. Volatile chunks
//! update the same assistant turn/step, but never determine turn outcomes.
use super::*;

pub(super) fn catalog(g: &Grant, row: &Value, runtime: &str, offline: bool) -> Result<Value> {
    let mut state = g.target(s(row, "sessionId"), runtime);
    let os = if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "darwin"
    };
    let mut directory = json!({"os":os,"origin":false});
    if let Some(path)=g.cwd.to_str().filter(|p|p.encode_utf16().count()<=4096 &&
        !p.chars().any(|c|c.is_control() || matches!(c,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))){directory["cwd"]=json!(path);}
    for (source, dest) in [
        ("createdAt", "createdAt"),
        ("lastPromptAt", "lastActivityAt"),
    ] {
        if let Some(t) = time(&row[source]) {
            directory[dest] = json!(t);
        }
    }
    state["directory"] = directory;
    state["phase"] = json!("unloaded");
    state["turnId"] = Value::Null;
    state["approvals"] = json!([]);
    state["title"] = json!(clip(s(row, "title"), 512));
    state["updatedAt"] = json!(time(&row["updatedAt"]).context("invalid catalog time")?);
    state["capabilities"] =
        json!({"send":false,"busySend":"none","stop":false,"approve":false,"resume":true});
    if offline {
        state["capabilities"]["offline"] = json!("catalog");
    }
    Ok(state)
}

fn message(id: String, turn: &Value, role: &str, text: &str, at: &str, status: &str) -> Value {
    json!({"messageId":id,"turnId":count(turn).map(|n|n.to_string()),"role":role,
        "text":text,"at":at,"status":status})
}

/// One row per native step, including attempts. Use the existing newline
/// separator between content blocks, never between deltas of the same block.
/// Ranges are absolute UTF-16 offsets in the complete message, even when the
/// transport later splits it. Only the annotation count is bounded.
pub(super) fn visible<'a>(
    row: &mut Value,
    parts: impl Iterator<Item = &'a Value>,
    assistant: bool,
) {
    let mut body = String::new();
    let mut ranges = Vec::new();
    let mut units = 0;
    for part in parts.filter(|p| p["hidden"] != true) {
        let reasoning = part["type"] == "reasoning";
        let text = match s(part, "type") {
            "text" => s(part, "text"),
            "reasoning" if assistant => s(part, "text"),
            "image" => "[图片]",
            "file" => "[文件]",
            _ => continue,
        };
        if text.is_empty() {
            continue;
        }
        if !body.is_empty() {
            body.push('\n');
            units += 1;
        }
        let start = units;
        body.push_str(text);
        units += text.encode_utf16().count();
        if reasoning && ranges.len() < 1024 {
            ranges.push([start, units]);
        }
    }
    row["text"] = Value::String(body);
    if !ranges.is_empty() {
        row["reasoningRanges"] = json!(ranges);
    }
}

/// DSH assembles blocks in order of first appearance, not numerical index.
/// serde_json's preserve_order map keeps this order for compact snapshots
/// and interleaved live chunks. Render only on the existing throttle or flush.
struct Partial {
    id: String,
    row: Value,
    blocks: serde_json::Map<String, Value>,
}
impl Partial {
    fn chunk(&mut self, chunk: &Value) -> bool {
        let Some(index) = count(&chunk["index"]) else {
            return false;
        };
        let kind = s(chunk, "type");
        if !matches!(kind, "text" | "reasoning") || chunk["hidden"] == true {
            return false;
        }
        let block = self
            .blocks
            .entry(index.to_string())
            .or_insert_with(|| json!({"type":kind,"text":""}));
        if block["closed"] == true || block["type"] != kind {
            return false;
        }
        let delta = s(chunk, "text");
        if chunk["closed"] == true {
            // A block-end contains authoritative text, not one more delta.
            block["closed"] = json!(true);
            block["text"] = json!(delta);
        } else if let Value::String(text) = &mut block["text"] {
            text.push_str(delta);
        }
        !delta.is_empty() || chunk["closed"] == true
    }
    fn render(&self) -> Value {
        let mut row = self.row.clone();
        if !self.blocks.is_empty() {
            visible(&mut row, self.blocks.values(), true);
        }
        row
    }
}

/// Calls and results can straddle pages. The native sequence identifies each
/// event across replays, while callId links the pair without a live cache.
fn tool_message(e: &Value, seq: u64, at: &str) -> Value {
    let phase = if e["type"] == "tool/call" {
        "call"
    } else {
        "result"
    };
    let status = if e["isError"] == true || !e["error"].is_null() {
        "failed"
    } else {
        "completed"
    };
    let label = match s(e, "name").to_ascii_lowercase().as_str() {
        "bash" | "shell" | "powershell" | "execute" => "Command",
        "write" | "edit" | "write_file" | "edit_file" | "apply_patch" => "File change",
        name if name.starts_with("mcp__") => "MCP tool",
        _ => "Tool",
    };
    let body = common::tool_text(
        label,
        status,
        json!({
            "phase":phase,"callId":e["callId"],"step":e["step"],"name":e["name"],
            "input":e["input"],"output":e["output"],"error":e["error"],"isError":e["isError"]
        }),
    );
    message(format!("tool:{seq}"), &e["turn"], "tool", &body, at, status)
}

fn key(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|v| !v.is_empty() && v.encode_utf16().count() <= 256 && !v.chars().any(|c| c < ' '))
}
fn remove(v: &mut Value, k: &str) {
    if let Some(m) = v.as_object_mut() {
        m.remove(k);
    }
}
fn batches(
    session: &Value,
    mut messages: Vec<Value>,
    outcome: Option<Value>,
    before: &mut Option<i64>,
) -> Vec<Value> {
    // A retried step can have an attempt and a replacement in one replay.
    // Keep the last native occurrence at its actual position among the tools.
    if messages.len() > 1 {
        let mut seen = HashSet::new();
        messages.reverse();
        messages.retain(|m| seen.insert(s(m, "messageId").to_owned()));
        messages.reverse();
    }
    common::history_order_before(&mut messages, before);
    let mut frames = vec![];
    let mut bytes = 0;
    let mut batch = vec![];
    for m in messages {
        let size = m.to_string().len() + 1;
        if !batch.is_empty() && (batch.len() >= 180 || bytes + size > 440000) {
            frames.push(json!({"session":session,"messages":batch}));
            batch.clear();
            bytes = 0;
        }
        bytes += size;
        batch.push(m);
    }
    let mut frame = json!({"session":session,"messages":batch});
    if let Some(outcome) = outcome {
        frame["turnOutcomes"] = json!([outcome]);
    }
    frames.push(frame);
    frames
}
pub(super) fn history(
    state: &Value,
    events: &[Value],
    before: &mut Option<i64>,
) -> Result<Vec<Value>> {
    let mut page = View::new(state);
    let mut out = vec![];
    for e in events {
        page.event(e, &mut out)?;
    }
    Ok(batches(state, out, None, before))
}

pub(super) struct View {
    current: Value,
    pub stream: String,
    pub turn: Value,
    pub observed: i64,
    pub ready: bool,
    pub sandbox: Value,
    pub approval: Value,
    pub revision: Option<u64>,
    // Remote Harness §12.38. Only the active history cursor owns this bound.
    order_before: Option<i64>,
    pending: Value,
    partial: Option<Partial>,
    pub timer: bool,
}
impl View {
    pub fn new(catalog: &Value) -> Self {
        let mut current = catalog.clone();
        current["capabilities"] =
            json!({"send":true,"busySend":"native","stop":true,"approve":false,"resume":false});
        Self {
            current,
            stream: uid(),
            turn: Value::Null,
            observed: 0,
            ready: false,
            sandbox: Value::Null,
            approval: Value::Null,
            revision: None,
            order_before: None,
            pending: Value::Null,
            partial: None,
            timer: false,
        }
    }
    pub fn state(&self) -> Value {
        let mut state = self.current.clone();
        let pending = !self.pending.is_null();
        state["phase"] = json!(if self.pending == "approval" {
            "approval"
        } else if pending {
            "input"
        } else if self.turn.is_null() {
            "idle"
        } else {
            "active"
        });
        state["turnId"] = json!(count(&self.turn).map(|n| n.to_string()));
        let c = &mut state["capabilities"];
        if pending && c["native"].is_object() {
            remove(&mut c["native"], "rename");
            remove(&mut c["native"], "titleMaxBytes");
            if c["native"]["goal"].is_object() {
                c["native"]["goal"]["operations"] = json!([]);
            }
        }
        c["send"] = json!(!pending);
        c["access"] = json!({
            "sandbox":match self.sandbox.as_str(){Some("workspace-write")=>"workspaceWrite",Some("read-only")=>"readOnly",Some("danger-full-access")=>"dangerFullAccess",_=>"unknown"},
            "approval":match self.approval.as_str(){Some("ask")=>"on-request",Some("never")=>"never",_=>"unknown"}
        });
        state
    }
    fn set_native(&mut self, info: &Value) {
        let Some(native) = info.get("native") else {
            return;
        };
        let caps = &mut self.current["capabilities"];
        if native.is_null() {
            remove(caps, "native");
            return;
        }
        // Use the same strict session-tools schema as the host, including
        // Goal operations, unknown states and dispatched/running invariants.
        if caps["native"] == *native {
            return;
        }
        caps["native"] = native.clone();
        let check = json!({"type":"update","streamId":uid(),"seq":1,"update":{"session":self.current,"messages":[]}});
        if crate::wire::validate("deviceFrame", &check).is_err() {
            remove(&mut self.current["capabilities"], "native");
        }
    }
    pub fn refresh(&mut self, live: &Value) -> bool {
        if !self.ready
            || live["synced"] != true
            || live["turn"] != self.turn
            || live["running"] != !self.turn.is_null()
        {
            return false;
        }
        self.observed = clock();
        self.set_native(live);
        self.pending = live["pending"].clone();
        true
    }
    fn info(&mut self, i: &Value) {
        self.set_native(i);
        let revision = count(&i["revision"]);
        if let Some(n) = revision {
            if self.revision.is_some_and(|old| old > n) {
                return;
            }
            self.revision = Some(n);
        }
        if i.get("native").is_some() && i.as_object().is_some_and(|o| o.len() == 1) {
            return;
        }
        let prior = &self.current["capabilities"]["controls"];
        let mut controls = json!({"source":"current"});
        let model =
            key(&i["model"]).or_else(|| key(&prior["model"]).filter(|_| revision.is_none()));
        let same_model = model == key(&prior["model"]);
        if let Some(m) = model {
            controls["model"] = json!(m);
        }
        if let Some(e) = key(&i["effort"])
            .or_else(|| key(&prior["effort"]).filter(|_| revision.is_none() && same_model))
        {
            controls["effort"] = json!(e);
        }
        if let Some(rows) = i["models"]
            .as_array()
            .or_else(|| prior["models"].as_array())
        {
            controls["models"] = json!(rows
                .iter()
                .take(64)
                .filter(|r| key(&r["id"]).is_some()
                    && r["efforts"]
                        .as_array()
                        .is_some_and(|a| a.len() <= 16 && a.iter().all(|x| key(x).is_some())))
                .map(|r| json!({"id":r["id"],"efforts":r["efforts"]}))
                .collect::<Vec<_>>());
        }
        if count(&i["used"]).is_some() && count(&i["limit"]).is_some_and(|v| v > 0) {
            controls["usage"] =
                json!({"used":i["used"],"limit":i["limit"],"at":self.current["updatedAt"]});
        } else if same_model && prior["usage"].is_object() {
            controls["usage"] = prior["usage"].clone();
        }
        if i["sandbox"].is_string() {
            self.sandbox = i["sandbox"].clone();
        }
        if i["approval"].is_string() {
            self.approval = i["approval"].clone();
        }
        self.current["capabilities"]["controls"] = controls;
    }
    fn event(&mut self, e: &Value, out: &mut Vec<Value>) -> Result<Option<Value>> {
        let at = time(&e["time"]).context("invalid event time")?;
        let seq = count(&e["seq"]).context("invalid sequence")?;
        if s(&self.current, "updatedAt") < at.as_str() {
            self.current["updatedAt"] = json!(at);
        }
        let kind = s(e, "type");
        if (kind.starts_with("turn/")
            || kind.starts_with("assistant/")
            || matches!(
                kind,
                "user/message"
                    | "tool/call"
                    | "tool/result"
                    | "approval/asked"
                    | "approval/decided"
            ))
            && s(&self.current["directory"], "lastActivityAt") < at.as_str()
        {
            self.current["directory"]["lastActivityAt"] = json!(at);
        }
        match kind {
            "turn/start" => {
                self.turn = e["turn"].clone();
                self.pending = Value::Null;
            }
            "turn/end" => {
                let status = match s(e, "reason") {
                    "completed" => "completed",
                    "aborted" => "interrupted",
                    _ => "failed",
                };
                if let Some(partial) = self.partial.take() {
                    let mut row = partial.render();
                    row["status"] = json!(status);
                    if !s(&row, "text").is_empty() {
                        out.push(row);
                    }
                }
                self.pending = Value::Null;
                self.turn = Value::Null;
                return Ok(
                    count(&e["turn"]).map(|n| json!({"turnId":n.to_string(),"status":status}))
                );
            }
            "approval/asked" => self.pending = json!("approval"),
            "approval/decided" => self.pending = Value::Null,
            "sandbox/mode" => self.sandbox = e["sandbox"].clone(),
            "approval/policy" => self.approval = e["approval"].clone(),
            "request/context" | "request/header" | "model/selection" => self.info(e),
            "session/title" if e["title"].is_string() => {
                self.current["title"] = json!(clip(s(e, "title"), 512))
            }
            // Previous plugins sent clock-only events, with no tool data.
            "tool/call" | "tool/result"
                if e["callId"].is_string()
                    || !e["error"].is_null()
                    || !e["input"].is_null()
                    || !e["output"].is_null()
                    || e["name"].is_string() =>
            {
                out.push(tool_message(e, seq, &at))
            }
            "user/message" if !s(e, "text").is_empty() => out.push(message(
                format!("user:{seq}"),
                &e["turn"],
                "user",
                s(e, "text"),
                &at,
                "completed",
            )),
            "assistant/message" | "assistant/attempt" => {
                let id = assistant(e)?;
                let partial = self.partial.take_if(|p| p.row["messageId"] == id);
                let status = if kind == "assistant/attempt" || e["interrupted"] == true {
                    "interrupted"
                } else {
                    "completed"
                };
                let mut row = message(id, &e["turn"], "assistant", s(e, "text"), &at, status);
                if let Some(blocks) = e["blocks"].as_array() {
                    visible(&mut row, blocks.iter(), true);
                } else if e["reasoningRanges"].is_array() {
                    // The offline reader has already projected the v4 content.
                    row["reasoningRanges"] = e["reasoningRanges"].clone();
                }
                if s(&row, "text").is_empty() {
                    if let Some(partial) = partial {
                        row = partial.render();
                        row["status"] = json!(status);
                        row["at"] = json!(at);
                    }
                }
                if !s(&row, "text").is_empty() {
                    out.push(row);
                }
            }
            _ => {}
        }
        Ok(None)
    }
    fn paging(&mut self, more: bool) {
        self.current["incomplete"] = json!(more);
        if more {
            self.current["capabilities"]["historyPage"] = json!(uid());
        } else {
            remove(&mut self.current["capabilities"], "historyPage");
        }
    }
    pub fn history(&mut self, page: &Value) -> Result<Vec<Value>> {
        let events = page["events"].as_array().context("history missing")?;
        let more = page["more"] == true;
        self.paging(more);
        let frames = history(&self.state(), events, &mut self.order_before)?;
        if !more {
            self.order_before = None;
        }
        Ok(frames)
    }
    fn start(&mut self, v: &Value) -> Result<()> {
        let id = key(&v["id"]).context("missing attempt")?;
        let mut partial = Partial {
            id: id.into(),
            blocks: serde_json::Map::new(),
            row: message(
                assistant(v)?,
                &v["turn"],
                "assistant",
                s(v, "text"),
                &now(),
                "streaming",
            ),
        };
        for chunk in v["chunks"].as_array().into_iter().flatten() {
            partial.chunk(chunk);
        }
        self.partial = Some(partial);
        Ok(())
    }
    pub fn stream_frame(&mut self) -> Option<Value> {
        self.timer = false;
        let row = self.partial.as_ref()?.render();
        if s(&row, "text").is_empty() {
            return None;
        }
        Some(json!({"session":self.state(),"messages":[row]}))
    }
    pub fn apply(&mut self, frame: &Value) -> Result<Vec<Value>> {
        self.observed = clock();
        let mut messages = vec![];
        let mut outcome = None;
        match s(frame, "kind") {
            "snapshot" => {
                self.partial = None;
                if let Some(t) = time(&frame["createdAt"]) {
                    self.current["directory"]["createdAt"] = json!(t);
                }
                self.current["directory"]["origin"] = json!(frame["origin"] == true);
                for e in frame["events"].as_array().context("missing snapshot")? {
                    self.event(e, &mut messages)?;
                }
                self.turn = frame["turn"].clone();
                self.info(&frame["info"]);
                self.paging(frame["more"] == true);
                self.ready = true;
                if frame["partial"].is_object() {
                    self.start(&frame["partial"])?;
                    if let Some(partial) = &self.partial {
                        let row = partial.render();
                        if !s(&row, "text").is_empty() {
                            messages.push(row);
                        }
                    }
                }
            }
            "event" => {
                let e = &frame["event"];
                if e["type"] == "model/selection"
                    && count(&e["revision"])
                        .zip(self.revision)
                        .is_some_and(|(n, p)| n <= p)
                {
                    return Ok(vec![]);
                }
                outcome = self.event(e, &mut messages)?;
            }
            "info" => self.info(&frame["info"]),
            "start" => {
                self.start(frame)?;
                return Ok(vec![]);
            }
            "text" | "interrupted" => {
                let Some(partial) = self.partial.as_mut().filter(|p| frame["id"] == p.id) else {
                    return Ok(vec![]);
                };
                if frame["kind"] == "text" {
                    if let Some(chunk) = frame.get("chunk") {
                        self.timer |= partial.chunk(chunk);
                    } else if let Value::String(text) = &mut partial.row["text"] {
                        text.push_str(s(frame, "text"));
                        self.timer = true;
                    }
                    return Ok(vec![]);
                }
                let mut row = partial.render();
                row["status"] = json!("interrupted");
                if !s(&row, "text").is_empty() {
                    messages.push(row);
                }
                self.partial = None;
            }
            _ => anyhow::bail!("unknown Host event"),
        }
        // A fresh snapshot starts a new walk. Interleaved live events must
        // neither consume nor advance the ordering boundary of older pages.
        let mut before = None;
        let frames = batches(&self.state(), messages, outcome, &mut before);
        if frame["kind"] == "snapshot" {
            self.order_before = before.filter(|_| frame["more"] == true);
        }
        Ok(frames)
    }
}
fn assistant(v: &Value) -> Result<String> {
    Ok(format!(
        "assistant:{}:{}",
        count(&v["turn"]).context("invalid assistant turn")?,
        count(&v["step"]).context("invalid step")?
    ))
}
