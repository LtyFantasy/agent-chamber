//! A projection belongs to one grant, one transcript and at most one live
//! process. New PID, conflicting ownership, revoked hooks and settled turns
//! all retire any pending permission decision.
use super::*;
use files::{Identity, Range, PAGE};
use history::Timeline;
use native::Occupant;
use std::collections::VecDeque;

#[derive(PartialEq)]
struct Proof {
    name: String,
    prompt: String,
    detail: String,
}
impl Proof {
    fn from_event(x: &Value) -> Option<Self> {
        let name = s(x, "tool");
        let prompt = identifier(s(x, "prompt"))?;
        if !matches!(
            name,
            "Read" | "Write" | "Edit" | "Bash" | "PowerShell" | "NotebookEdit"
        ) || !x["input"].is_object()
        {
            return None;
        }
        let detail = serde_json::to_string_pretty(&x["input"]).ok()?;
        static PRIVATE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(
            r#"(?i)[\u202a-\u202e\u2066-\u2069]|(?:authorization|api[_-]?key|(?:access|auth|refresh)?[_-]?token|password|client[_-]?secret)["']?\s*(?:[:=]|\s+\S)|bearer\s+\S+|BEGIN [A-Z ]*PRIVATE KEY"#
        ).expect("credential matcher")
        });
        if detail.encode_utf16().count() > 8192 || PRIVATE.is_match(&detail.replace("\\\"", "\"")) {
            return None;
        }
        Some(Self {
            name: name.into(),
            prompt: prompt.into(),
            detail,
        })
    }
}

struct Pending {
    item: Value,
    tx: wire::Reply,
}

#[derive(Default)]
struct Approvals {
    tools: HashMap<String, Proof>,
    pending: HashMap<String, Pending>,
}

impl Approvals {
    fn before(&mut self, x: &Value) {
        if let (Some(id), Some(proof)) = (label(&x["toolId"], 256), Proof::from_event(x)) {
            if self.tools.len() < 64 && !self.pending.contains_key(id) {
                self.tools.insert(id.to_owned(), proof);
            }
        }
    }
    /// PermissionRequest has no tool_use_id. Exact, unique matches only.
    fn offer(&mut self, x: &Value, tx: wire::Reply, turn: &str) -> Option<String> {
        let proof = Proof::from_event(x)?;
        if tx.is_closed() || turn != proof.prompt || self.pending.len() >= 16 {
            return None;
        }
        let mut matches = self.tools.iter().filter(|(_, p)| **p == proof);
        let (id, _) = matches.next()?;
        if matches.next().is_some() || self.pending.contains_key(id) {
            return None;
        }
        let request = uid();
        let item = json!({"requestId":request,"turnId":turn,"title":format!("Claude Code · {}",proof.name),
            "detail":proof.detail,"decisions":["accept","decline"]});
        self.pending.insert(id.clone(), Pending { item, tx });
        Some(request)
    }
    fn finish(&mut self, id: &str) {
        self.tools.remove(id);
        self.pending.remove(id);
    }
    fn tool(&self, request: &str) -> Option<String> {
        self.pending
            .iter()
            .find(|(_, p)| p.item["requestId"] == request)
            .map(|(id, _)| id.clone())
    }
}

pub(super) struct Session {
    pub sid: String,
    pub grant: Grant,
    pub runtime: String,
    pub instance: Occupant,
    pub observed: i64,
    pub file: Option<PathBuf>,
    pub identity: Option<Identity>,
    pub opened: bool,
    pub token: Option<String>,
    pub rename: bool,
    pub title: String,
    pub custom: Option<String>,
    catalog_id: Option<Identity>,
    updated: i64,
    activity: Option<i64>,
    mode: Option<String>,
    selection: Option<Value>,
    turn: Option<String>,
    ended: VecDeque<String>,
    phase: Option<&'static str>,
    history: Option<(String, u64)>,
    gap: bool,
    timeline: Timeline,
    cursor: u64,
    children: HashMap<String, bool>,
    posts: HashMap<String, String>,
    approvals: Approvals,
    messages: Vec<Value>,
    outcomes: Vec<Value>,
    last: Option<Value>,
}

impl Session {
    pub fn new(ctx: &Context, sid: &str, grant: Grant, updated: i64) -> Self {
        let mut session = Self {
            sid: sid.into(),
            grant,
            runtime: uid(),
            instance: Occupant::Absent,
            observed: 0,
            file: None,
            identity: None,
            opened: false,
            token: None,
            rename: false,
            title: format!("Claude Code · {}", &sid[..8]),
            custom: None,
            catalog_id: None,
            updated,
            activity: None,
            mode: None,
            selection: None,
            turn: None,
            ended: VecDeque::new(),
            phase: None,
            history: None,
            gap: false,
            timeline: Timeline::default(),
            cursor: 0,
            children: HashMap::new(),
            posts: HashMap::new(),
            approvals: Approvals::default(),
            messages: vec![],
            outcomes: vec![],
            last: None,
        };
        session.opened = ctx
            .load(&session.key())
            .is_some_and(|v| v["opened"] == true && v["identity"] == session.grant.identity);
        session
    }

    fn key(&self) -> String {
        format!(
            "claude.{}.{}.{}",
            s(&self.grant.view, "installationId"),
            s(&self.grant.view, "workspaceId"),
            self.sid
        )
    }
    fn binding(&self) -> Option<Value> {
        let r = self.instance.active().filter(|r| r.supported)?;
        Some(json!([self.grant.identity, r.identity, r.address]))
    }
    fn persist(&self, ctx: &Context) -> Result<()> {
        ctx.save(
            &self.key(),
            &json!({"opened":self.opened,"identity":self.grant.identity,
            "binding":self.binding(),"token":self.token}),
        )
    }
    pub fn blocked(&self) -> bool {
        self.approvals.pending.values().any(|p| !p.tx.is_closed())
    }
    pub fn withdraw(&mut self, request: &str) {
        if let Some(id) = self.approvals.tool(request) {
            self.approvals.finish(&id);
        }
    }
    pub fn decide(&mut self, action: &Value) -> Option<String> {
        let id = self.approvals.tool(s(action, "requestId"))?;
        let item = self.approvals.pending.get(&id)?;
        if item.tx.is_closed() || item.item["turnId"] != action["expectedTurnId"] {
            return None;
        }
        let decision = match s(action, "decision") {
            "accept" => "allow",
            "decline" => "deny",
            _ => return None,
        };
        let ask = self.approvals.pending.remove(&id)?;
        self.approvals.tools.remove(&id);
        ask.tx.send(decision).ok()?;
        Some(id)
    }

    pub fn catalogue(&mut self, row: files::Summary, stamp: files::Stamp) -> Result<()> {
        ensure!(
            self.identity.is_none_or(|id| id == stamp.id),
            "replaced transcript"
        );
        self.catalog_id = Some(stamp.id);
        self.activity = self.activity.max(row.activity);
        self.updated = self.updated.max((stamp.modified / 1_000_000) as i64);
        if let Some(title) = row.title {
            self.title = title;
        }
        self.custom = row.custom;
        Ok(())
    }
    fn finish_turn(&mut self) {
        self.children.clear();
        self.posts.clear();
        self.approvals = Approvals::default();
        if let Some(id) = self.turn.take() {
            self.ended.push_back(id);
            if self.ended.len() > 64 {
                self.ended.pop_front();
            }
        }
    }
    fn reset(&mut self) {
        self.finish_turn();
        self.ended.clear();
        self.selection = None;
        self.mode = None;
        self.phase = None;
        self.token = None;
        self.runtime = uid();
        if let Some(row) = self.timeline.interrupt() {
            self.messages.push(row);
        }
    }
    pub fn invalidate(&mut self, ctx: &Context) {
        if !matches!(self.instance, Occupant::Conflict) {
            self.reset();
        }
        self.instance = Occupant::Conflict;
        self.rename = false;
        self.gap = true;
        let _ = self.persist(ctx);
    }
    pub fn observe(&mut self, ctx: &Context, next: Occupant, enabled: bool) -> Result<()> {
        let next = if next
            .active()
            .is_some_and(|r| !files::same(&r.cwd, &self.grant.cwd))
        {
            Occupant::Conflict
        } else {
            next
        };
        let lost = self.token.is_some();
        if !self.instance.matches(&next) {
            self.reset();
        } else if self.instance.phase() != next.phase() {
            self.phase = None;
        }
        self.instance = next;
        if let Some(row) = self.instance.active() {
            self.observed = clock();
            self.updated = self.updated.max(row.start);
            if let Some(name) = self.custom.as_ref().or(row.title.as_ref()) {
                self.title = name.clone();
            }
        }
        if !enabled || !self.instance.active().is_some_and(|r| r.supported) {
            if self.token.is_some() {
                self.reset();
            }
        } else if !lost && self.token.is_none() {
            if let Some(saved) = ctx.load(&self.key()) {
                if saved.get("binding") == self.binding().as_ref() {
                    self.token = label(&saved["token"], 512).map(str::to_owned);
                }
            }
        }
        if lost && self.token.is_none() {
            self.persist(ctx)?;
        }
        Ok(())
    }

    pub fn state(&self) -> Value {
        self.command_state(false)
    }

    // A verified inbox can receive one idle send before Web opens history.
    // Never persist "opened", advance the timeline or enable hook approvals.
    pub(super) fn command_state(&self, wake: bool) -> Value {
        let mut state = self.grant.target(&self.sid, &self.runtime);
        let live = (self.opened
            || (wake
                && self.instance.phase() == "idle"
                && self.phase.is_none_or(|phase| phase == "idle")
                && self.turn.is_none()
                && !self.blocked()
                && self.mode.is_some()
                && self.file.is_some()
                && clock() - self.observed <= OBSERVATION_MAX_AGE_MS))
            && self.token.is_some()
            && self.instance.active().is_some_and(|r| r.supported);
        let kind = if !self.opened && !live {
            "catalog"
        } else if matches!(self.instance, Occupant::Absent) {
            "history"
        } else if live {
            "live"
        } else {
            "waiting"
        };
        let approvals: Vec<_> = self
            .approvals
            .pending
            .values()
            .filter(|p| live && !p.tx.is_closed())
            .map(|p| p.item.clone())
            .collect();
        let phase = if !approvals.is_empty() {
            "approval"
        } else {
            self.phase.unwrap_or_else(|| self.instance.phase())
        };
        let turn = self
            .turn
            .as_deref()
            .filter(|_| matches!(phase, "active" | "input" | "approval"));
        let send = live && (phase == "idle" || (phase == "active" && turn.is_some()));
        let resume =
            kind == "history" && self.file.is_some() && self.identity.is_some() && !self.gap;
        let mut caps = json!({"claude":kind,"send":send,"busySend":if send{"native"}else{"none"},
            "stop":false,"approve":!approvals.is_empty(),"resume":resume});
        if self.rename && (kind == "history" || live) {
            caps["native"]["rename"] = json!(true);
        }
        if live && turn.is_some() && !self.children.is_empty() {
            caps["native"]["subagents"] = json!({"dispatched":self.children.len(),"running":self.children.values().filter(|v|**v).count()});
        }
        if self.opened || live {
            let mut controls = if self.timeline.controls.is_object() {
                self.timeline.controls.clone()
            } else {
                json!({})
            };
            if let Some(selection) = &self.selection {
                if controls["model"] != selection["model"] {
                    controls.as_object_mut().expect("object").remove("usage");
                    controls.as_object_mut().expect("object").remove("effort");
                }
                controls["model"] = selection["model"].clone();
                controls["source"] = json!("current");
                if selection["effort"].is_string() {
                    controls["effort"] = selection["effort"].clone();
                }
                if !selection["limit"].is_null() {
                    controls["usage"]["limit"] = selection["limit"].clone();
                    if controls["usage"]["at"].is_null() {
                        controls["usage"]["at"] = json!(iso(self.updated));
                    }
                }
            }
            caps["controls"] = controls;
            caps["access"] = json!({"sandbox":"unknown","approval":"unknown"});
            let mode = if kind == "history" {
                &self.timeline.mode
            } else {
                &self.mode
            };
            if let Some(mode) = mode {
                caps["access"]["claudeMode"] = json!(mode);
            }
            if let Some((page, _)) = &self.history {
                caps["historyPage"] = json!(page);
            }
        }
        let os = if cfg!(windows) {
            "win32"
        } else if cfg!(target_os = "macos") {
            "darwin"
        } else {
            "linux"
        };
        let mut directory = json!({"os":os,"origin":live});
        if let Some(path)=self.grant.cwd.to_str().filter(|p|p.encode_utf16().count()<=4096 &&
            !p.chars().any(|c|c.is_control() || matches!(c,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))){
            directory["cwd"]=json!(path);
        }
        if let Some(at) = self.activity {
            directory["lastActivityAt"] = json!(iso(at));
        }
        state["directory"] = directory;
        state["phase"] = json!(phase);
        state["turnId"] = json!(turn);
        state["title"] = json!(self.title);
        state["updatedAt"] = json!(iso(self.updated));
        state["approvals"] = json!(approvals);
        state["capabilities"] = caps;
        state["incomplete"] = json!(
            !self.opened
                || self.gap
                || self.history.is_some()
                || self.timeline.missing.is_some()
                || kind == "waiting"
                || (phase == "active" && turn.is_none())
        );
        state
    }

    pub fn presence(&self) -> Option<Value> {
        if self.token.is_none() || clock() - self.observed > OBSERVATION_MAX_AGE_MS {
            return None;
        }
        let state = self.command_state(true);
        let phase = s(&state, "phase");
        let expected = match self.instance.phase() {
            "input" if self.blocked() => "approval",
            phase => phase,
        };
        if state["capabilities"]["claude"] != "live" || phase == "unknown" || phase != expected {
            return None;
        }
        let mut out = self.grant.target(&self.sid, &self.runtime);
        out["turnId"] = state["turnId"].clone();
        out["phase"] = json!(phase);
        out["observedAt"] = json!(iso(self.observed));
        Some(out)
    }

    pub fn receipts(&self) -> Result<history::Receipts> {
        history::Receipts::at_end(
            self.file.as_deref().context("missing native transcript")?,
            self.identity.or(self.catalog_id),
        )
    }
    fn ingest(&mut self, earlier: Option<u64>) -> Result<()> {
        let Some(path) = &self.file else {
            return Ok(());
        };
        if !path.try_exists()? {
            ensure!(
                self.identity.is_none() && self.catalog_id.is_none(),
                "missing transcript"
            );
            return Ok(());
        }
        let initial = self.identity.is_none();
        let range = if initial || earlier.is_some() {
            Range::Back(earlier)
        } else {
            Range::Forward(self.cursor)
        };
        let page = files::read(path, &self.sid, range, PAGE)?;
        ensure!(
            self.identity
                .or(self.catalog_id)
                .is_none_or(|id| id == page.id),
            "replaced transcript"
        );
        ensure!(
            page.rows
                .iter()
                .all(|v| !matches!(s(v, "type"), "user" | "assistant")
                    || v["cwd"]
                        .as_str()
                        .is_none_or(|d| files::same(Path::new(d), &self.grant.cwd))),
            "workspace conflict"
        );
        self.gap |= page.gap;
        if initial || earlier.is_some() {
            self.history = (page.start > 0).then(|| (uid(), page.start));
        }
        let messages = if earlier.is_some() {
            Timeline::default()
                .consume(page.rows, &self.grant.cwd)
                .messages
        } else {
            self.identity = Some(page.id);
            self.cursor = page.next;
            let result = self.timeline.consume(page.rows, &self.grant.cwd);
            if initial
                && self.instance.active().is_some_and(|r| r.status != "idle")
                && self.turn.is_none()
            {
                self.turn = self
                    .timeline
                    .prompt
                    .clone()
                    .filter(|p| !self.ended.contains(p));
            }
            result.messages
        };
        self.messages.extend(messages);
        Ok(())
    }
    pub fn refresh(&mut self) -> Result<()> {
        if self.opened {
            self.ingest(None)?;
        }
        Ok(())
    }
    pub fn open(&mut self, ctx: &Context, page: Option<&str>) -> Result<()> {
        if let Some(page) = page {
            let (_, before) = self
                .history
                .as_ref()
                .filter(|(id, _)| self.opened && id == page)
                .context("stale history page")?;
            self.ingest(Some(*before))?;
        } else {
            self.ingest(None)?;
            self.opened = true;
            self.persist(ctx)?;
            if let Some(row) = self.timeline.partial() {
                if !self
                    .messages
                    .iter()
                    .any(|m| m["messageId"] == row["messageId"])
                {
                    self.messages.push(row);
                }
            }
        }
        self.last = None;
        Ok(())
    }

    pub fn hook(&mut self, ctx: &Context, x: &Value, tx: wire::Reply) -> Result<Option<String>> {
        let name = s(x, "name");
        let token = label(&x["token"], 512).context("missing hook token")?;
        let prompt = identifier(s(x, "prompt"));
        ensure!(
            self.instance
                .active()
                .is_some_and(|r| r.supported && r.address == x["address"]),
            "stale hook"
        );
        if matches!(name, "SubagentStart" | "SubagentStop") {
            if self.opened
                && self.token.as_deref() == Some(token)
                && prompt.is_some()
                && self.turn.as_deref() == prompt
            {
                if let Some(child) = label(&x["child"], 128) {
                    if (self.children.contains_key(child) || self.children.len() < 256)
                        && self.children.get(child) != Some(&false)
                    {
                        self.children.insert(child.into(), name == "SubagentStart");
                    }
                }
            }
            return Ok(None);
        }
        if self.token.as_deref() != Some(token) {
            self.children.clear();
            self.posts.clear();
            self.approvals = Approvals::default();
            // A new inbox cannot inherit permission evidence from the old one.
            self.mode = None;
            self.token = Some(token.into());
            self.persist(ctx)?;
        }
        let event = !matches!(name, "SessionStart" | "Notification");
        if event {
            self.updated = clock();
        }
        // Do not advance the history cursor before the user opens a catalog.
        self.refresh()?;
        if let Some(prompt) = prompt {
            if self.ended.iter().any(|p| p == prompt) {
                return Ok(None);
            }
            if name == "UserPromptSubmit" && self.turn.as_deref().is_some_and(|p| p != prompt) {
                self.finish_turn();
            }
            if self.turn.is_none() && event {
                self.turn = Some(prompt.to_owned());
            }
            if self.turn.as_deref().is_some_and(|p| p != prompt) {
                return Ok(None);
            }
            if event {
                self.activity = self.activity.max(Some(self.updated));
            }
        }
        if let Some(mode) = x.get("mode") {
            self.mode = history::permission(mode);
        }
        if let Some(model) = label(&x["model"], 256) {
            self.selection = Some(json!({"model":model,"effort":label(&x["effort"],256),
                "limit":x["limit"].as_u64().filter(|n|*n>0 && *n<=MAX_SAFE)}));
        }
        let tool = label(&x["toolId"], 256);
        match name {
            "UserPromptSubmit" | "PreToolUse" | "MessageDisplay" => {
                self.phase = Some("active");
                if name == "PreToolUse"
                    && self.opened
                    && prompt.is_some()
                    && prompt == self.turn.as_deref()
                {
                    self.approvals.before(x);
                    if let (Some(tool), Some(prompt)) = (tool, prompt) {
                        if x["tool"] == TOPIC_POST && self.posts.len() < 64 {
                            self.posts.insert(tool.into(), prompt.into());
                        }
                    }
                }
                if name == "MessageDisplay" && self.opened {
                    if let Some(row) = self.timeline.display(x) {
                        self.messages.push(row);
                    }
                }
            }
            "PermissionRequest" if self.opened => {
                if let Some(turn) = self.turn.as_deref() {
                    return Ok(self.approvals.offer(x, tx, turn));
                }
            }
            "PostToolUse" | "PostToolUseFailure" => {
                if let Some(tool) = tool {
                    self.approvals.finish(tool);
                    if let Some(before) = self.posts.remove(tool) {
                        if name == "PostToolUse"
                            && prompt == Some(before.as_str())
                            && prompt == self.turn.as_deref()
                            && x["tool"] == TOPIC_POST
                            && !tx.is_closed()
                        {
                            if let Some(frame) = common::live_origin(&self.state(), &x["receipt"]) {
                                ctx.origin(frame);
                            }
                        }
                    }
                }
            }
            "Stop" | "Interrupt" | "StopFailure" => {
                let outcome = match name {
                    "Stop" => "completed",
                    "Interrupt" => "interrupted",
                    _ => "failed",
                };
                if let Some(turn) = &self.turn {
                    self.outcomes.push(json!({"turnId":turn,"status":outcome}));
                }
                self.finish_turn();
                self.phase = Some("idle");
                if name != "Stop" {
                    if let Some(row) = self.timeline.interrupt() {
                        self.messages.push(row);
                    }
                }
            }
            _ => {}
        }
        Ok(None)
    }

    /// Stable by message ID. A commit supersedes a same-batch delta. The
    /// limits count serialized UTF-8, including JSON escaping.
    pub fn flush(&mut self) -> Vec<Value> {
        let state = self.state();
        if !self.opened {
            self.messages.clear();
        }
        if self.last.as_ref() == Some(&state)
            && self.messages.is_empty()
            && self.outcomes.is_empty()
        {
            return vec![];
        }
        self.last = Some(state.clone());
        let mut unique = serde_json::Map::new();
        for m in self.messages.drain(..) {
            unique.insert(s(&m, "messageId").into(), m);
        }
        let mut frames = vec![];
        let mut bytes = 0;
        let mut messages = vec![];
        for (_, row) in unique {
            let size = row.to_string().len();
            if !messages.is_empty() && (messages.len() >= 140 || bytes + size > 240 * 1024) {
                frames.push(json!({"session":state,"messages":messages}));
                messages.clear();
                bytes = 0;
            }
            bytes += size;
            messages.push(row);
        }
        let mut frame = json!({"session":state,"messages":messages});
        if !self.outcomes.is_empty() {
            frame["turnOutcomes"] = Value::Array(std::mem::take(&mut self.outcomes));
        }
        frames.push(frame);
        frames
    }
    pub fn republish(&mut self) {
        self.last = None;
    }
    pub fn restore(&mut self, frame: &Value) {
        if frame["session"]["runtimeId"] != self.runtime {
            return;
        }
        self.messages
            .extend(frame["messages"].as_array().into_iter().flatten().cloned());
        self.outcomes.extend(
            frame["turnOutcomes"]
                .as_array()
                .into_iter()
                .flatten()
                .cloned(),
        );
        self.republish();
    }
}
