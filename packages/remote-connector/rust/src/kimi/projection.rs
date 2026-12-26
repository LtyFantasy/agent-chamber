//! AGENT-CODE-HOOK | Remote Harness §4.2, §12.16–17, §12.31.
//! KAP agent, queue, turn identity and the interaction inbox are separate
//! sources. No single source establishes idle or an actionable approval.
use super::*;
use media::Media;
use native::{count, Native};

static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r#"(?i)(?:^|[^a-z0-9])ask_|ask_[a-z0-9_-]{32}|rh1_|\bsk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[A-Z0-9]|eyJ[a-z0-9_-]{0,256}\.|authorization|bearer\s|api[-_ ]?key|(?:access|refresh|id)[-_ ]?token|password|passwd|secret|cookie|private key|密钥|口令|密码|令牌|(?:token|credential|signature|sig|pwd)["'\s]*[:=]|-----BEGIN |ssh-(?:rsa|ed25519)|data:[^,\s]+;base64|<\s*/?\s*(?:think|thinking|reasoning|analysis|tool_result|tool_call)\b"#
).unwrap()
});
pub(super) fn key(s: &str) -> Option<String> {
    (!s.is_empty()
        && s.encode_utf16().count() <= 256
        && !s.chars().any(|c| c < ' ')
        && !PRIVATE.is_match(s))
    .then(|| s.to_owned())
}
pub(super) fn visible(message: &mut V, text: &str, limit: usize) {
    let clean = text.replace('\0', "");
    let short = trim_units(&clean, limit);
    message["text"] = json!(short);
    if short.len() != clean.len() {
        message["truncated"] = json!(true)
    }
}
pub(super) fn category(tool: &str) -> &'static str {
    match tool {
        "Shell" | "Bash" => "Command",
        "Write" | "Edit" | "StrReplaceFile" => "File change",
        s if s
            .get(..4)
            .is_some_and(|p| p.eq_ignore_ascii_case("mcp_") || p.eq_ignore_ascii_case("mcp:")) =>
        {
            "MCP tool"
        }
        _ => "Tool",
    }
}
// KAP can send arguments, then a partial update, then only an outcome. Keep
// those fields together under the original item id. Approval identity and the
// authorization inbox stay separate from the user-visible transcript.
impl Item {
    fn update_tool(&mut self, patch: &V) {
        for key in [
            "name",
            "input",
            "input_text",
            "output",
            "error",
            "exit_code",
            "duration_ms",
        ] {
            if let Some(value) = patch.get(key) {
                self.fields[key] = value.clone();
            }
        }
        if let Some(name) = patch.get("name") {
            self.tool = key(text(name)).unwrap_or_default();
        }
        let status = text(&self.msg["status"]);
        self.msg["text"] = json!(crate::common::tool_text(
            category(text(&self.fields["name"])),
            if status == "streaming" {
                "inProgress"
            } else {
                status
            },
            self.fields.clone(),
        ));
    }
}
fn steps(v: &V) -> V {
    if !v.is_array() {
        return V::Null;
    }
    V::Array(
        array(v)
            .iter()
            .take(20)
            .filter_map(|item| {
                let title = text(&item["title"]);
                if title.trim().is_empty() {
                    return None;
                }
                let status = match text(&item["status"]) {
                    "done" => "completed",
                    "in_progress" => "inProgress",
                    "pending" => "pending",
                    _ => return None,
                };
                let mut m = V::Null;
                visible(&mut m, title, 256);
                Some(json!({"step":m["text"],"status":status}))
            })
            .collect(),
    )
}

pub(super) fn frames(session: &V, mut messages: Vec<V>, outcomes: Vec<V>) -> Vec<V> {
    crate::common::history_order(&mut messages);
    let base = session.to_string().len() + 512;
    let mut bytes = base;
    let mut frames = vec![];
    let mut frame = json!({"session":session,"messages":[]});
    for (name, items) in [("messages", messages), ("turnOutcomes", outcomes)] {
        for item in items {
            let add = item.to_string().len() + 1;
            if bytes + add > 512 * 1024
                || array(&frame["messages"]).len() >= 200
                || array(&frame["turnOutcomes"]).len() >= 200
            {
                frames.push(frame);
                frame = json!({"session":session,"messages":[]});
                bytes = base;
            }
            if !frame[name].is_array() {
                frame[name] = json!([])
            }
            frame[name].as_array_mut().unwrap().push(item);
            bytes += add;
        }
    }
    frames.push(frame);
    frames
}
fn terminal(s: &str) -> bool {
    matches!(s, "completed" | "failed" | "interrupted")
}

/// A visible KAP reasoning item has its own native id and occupies the entire
/// assistant message. Empty starts still need to accept subsequent text deltas.
pub(super) fn mark_reasoning(msg: &mut V) {
    let units = text(&msg["text"]).encode_utf16().count();
    if units > 0 {
        msg["reasoningRanges"] = json!([[0, units]]);
    } else {
        remove(msg, "reasoningRanges");
    }
}

#[derive(Clone, Default)]
struct Item {
    msg: V,
    reasoning: bool,
    streamed: usize,
    awaiting: bool,
    tool: String,
    fields: V,
    pending: Option<String>,
}
#[derive(Default)]
pub(super) struct Projection {
    pub state: V,
    pub ready: bool,
    pub native: Native,
    pub media: Media,
    pub controls: V,
    invalid: bool,
    incomplete: bool,
    compact: bool,
    queued: bool,
    agent: String,
    mode: String,
    revision: Option<u64>,
    model_at: Option<String>,
    ordinal: Option<u64>,
    turn: Option<String>,
    started: String,
    ended: VecDeque<String>,
    items: HashMap<String, Item>,
    order: VecDeque<String>,
    phase: &'static str,
    approvals: Vec<V>,
    plan: V,
    title: Option<String>,
}
impl Projection {
    pub fn new(mut session: V) -> Self {
        session["phase"] = json!("unknown");
        Self {
            state: session,
            controls: json!({}),
            compact: true,
            phase: "unknown",
            ..Self::default()
        }
    }
    fn invalidate(&mut self) {
        self.phase = "unknown";
        self.approvals.clear()
    }
    fn turn(&mut self, t: &V, out: &mut Vec<V>) {
        let (Some(id), Some(n), Some(at)) = (
            key(text(&t["turn_id"])),
            count(&t["ordinal"]),
            iso(&t["started_at"]),
        ) else {
            return;
        };
        if t["kind"] != "agent" || self.ended.contains(&id) {
            return;
        }
        if t["status"] == "ended" {
            if terminal(text(&t["outcome"])) {
                out.push(json!({"turnId":id,"status":t["outcome"]}))
            }
            self.ended.push_back(id.clone());
            if self.ended.len() > 256 {
                self.ended.pop_front();
            }
        } else if t["status"] != "running" {
            return;
        }
        if self
            .ordinal
            .is_some_and(|o| n < o || (n == o && self.turn.as_ref() != Some(&id)))
            || (self.turn.as_ref() == Some(&id) && t["status"] == "running")
        {
            return;
        }
        self.ordinal = Some(n);
        self.turn = (t["status"] == "running").then_some(id);
        self.started = at;
        self.invalidate();
        if self.ready {
            self.plan = V::Null
        }
    }
    fn record(&mut self, id: String, mut item: Item) -> Option<V> {
        if item.reasoning {
            mark_reasoning(&mut item.msg);
        }
        let old = self.items.get(&id);
        if old.is_none() {
            self.order.push_back(id.clone())
        }
        let prev = old.and_then(|i| i.pending.as_ref());
        if item.pending.is_some() && item.pending.as_ref() != prev && self.phase == "active" {
            self.phase = "approval"
        }
        if let Some(p) = prev {
            if prev != item.pending.as_ref() || old.is_some_and(|i| i.tool != item.tool) {
                self.approvals.retain(|a| a["requestId"] != *p)
            }
        }
        let update = old
            .is_none_or(|o| o.msg != item.msg)
            .then(|| item.msg.clone());
        self.items.insert(id, item);
        if self.order.len() > 256 {
            let first = self.order.pop_front().unwrap();
            if let Some(p) = self.items.remove(&first).and_then(|i| i.pending) {
                self.approvals.retain(|a| a["requestId"] != p)
            }
        }
        update
    }
    fn item(&mut self, turn: &str, raw: &V, fallback: &str, snapshot: bool) -> Option<V> {
        let id = format!("{}:{}", turn, key(text(&raw["item_id"]))?);
        if id.encode_utf16().count() > 256 {
            return None;
        }
        let reasoning = raw["type"] == "reasoning";
        let role = match text(&raw["type"]) {
            "user_message" if raw["origin"]["kind"] == "user" => "user",
            "assistant_message" => "assistant",
            "reasoning" if raw["hidden"] != true => "assistant",
            "tool_call" => "tool",
            _ => return None,
        };
        let old = self.items.get_mut(&id);
        if old.as_ref().is_some_and(|i| {
            i.msg["status"] != "streaming" || i.msg["role"] != role || i.reasoning != reasoning
        }) {
            return None;
        }
        let status = match text(&raw["status"]) {
            "running" if !self.ended.iter().any(|s| s == turn) => "streaming",
            "ended" if terminal(text(&raw["outcome"])) => text(&raw["outcome"]),
            _ => return None,
        };
        let at = if reasoning {
            // Unlike ordinary assistant items these require a native start time.
            iso(&raw["started_at"])?
        } else {
            iso(&raw["created_at"]).unwrap_or_else(|| {
                old.as_ref()
                    .map_or(fallback, |o| text(&o.msg["at"]))
                    .to_owned()
            })
        };
        let mut item = Item {
            msg: json!({"turnId":turn,"messageId":id,"role":role,"status":status,"at":at}),
            reasoning,
            ..Item::default()
        };
        if role == "tool" {
            if let Some(previous) = old {
                item.fields = previous.fields.clone();
                item.tool = previous.tool.clone();
            }
            item.update_tool(raw);
            if !item.tool.is_empty() && status == "streaming" && raw["stage"] == "awaiting_approval"
            {
                item.pending = key(text(&raw["interaction_id"]))
            }
        } else {
            // The transcript is already scoped to a user-originated or assistant
            // item. Directory labels and activity summaries have separate grants.
            item.msg["text"] = json!(raw["text"].as_str()?);
            let body = text(&item.msg["text"]);
            item.streamed = body.len();
            item.awaiting = snapshot;
            if let Some(prev) = old {
                let prev_body = text(&prev.msg["text"]);
                if prev.awaiting
                    && !snapshot
                    && status == "streaming"
                    && prev_body.starts_with(body)
                {
                    prev.streamed = body.len();
                    prev.awaiting = false;
                    return None;
                }
                if status == "streaming" && !body.starts_with(prev_body) {
                    return None;
                }
                if snapshot {
                    item.streamed = prev.streamed;
                    item.awaiting = prev.awaiting
                }
            }
        }
        if !item.reasoning {
            self.media.project(&mut item.msg, raw);
        }
        self.record(id, item)
    }
    fn patch(&mut self, turn: &str, f: &V) -> Option<V> {
        let id = format!("{turn}:{}", key(text(&f["item_id"]))?);
        let mut item = self.items.get(&id)?.clone();
        if item.msg["status"] != "streaming" || f["hidden"] == true || f["set"]["hidden"] == true {
            return None;
        }
        if f["type"] == "item.delta" {
            if item.msg["role"] == "tool" {
                let field = text(&f["field"]);
                if !matches!(field, "input_text" | "output" | "error") {
                    return None;
                }
                let merged = format!("{}{}", text(&item.fields[field]), f["delta"].as_str()?);
                item.update_tool(&json!({(field):merged}));
                return self.record(id, item);
            }
            let body = text(&item.msg["text"]);
            if item.msg["role"] != "assistant" || f["field"] != "text" {
                return None;
            }
            let delta = f["delta"].as_str()?;
            // A late snapshot can already contain a prefix of the next delta.
            let suffix = delta
                .get(body.len().saturating_sub(item.streamed)..)
                .unwrap_or_default();
            item.streamed += delta.len();
            let merged = format!("{body}{suffix}");
            item.msg["text"] = V::String(merged);
        } else {
            let set = &f["set"];
            if set["status"] == "ended" && terminal(text(&set["outcome"])) {
                item.msg["status"] = set["outcome"].clone();
                item.pending = None
            }
            if item.msg["role"] == "tool" {
                item.update_tool(set);
                if item.msg["status"] == "streaming" && set.get("stage").is_some() {
                    item.pending = if set["stage"] == "awaiting_approval" {
                        key(text(&set["interaction_id"]))
                    } else {
                        None
                    };
                }
            } else if let Some(body) = set["text"].as_str() {
                item.msg["text"] = json!(body);
                item.streamed = body.len();
            }
            if !item.reasoning {
                self.media.project(&mut item.msg, set);
            }
        }
        self.record(id, item)
    }
    pub fn ingest(&mut self, f: &V) -> Vec<V> {
        if f.get("agent_id").is_some_and(|a| *a != "main")
            || f.get("session_id")
                .is_some_and(|id| *id != self.state["nativeId"])
        {
            return vec![];
        }
        let mut messages = vec![];
        let mut outcomes = vec![];
        let at =
            iso(&f["event_created_at"]).unwrap_or_else(|| text(&self.state["updatedAt"]).into());
        let kind = text(&f["type"]);
        match kind {
            "agent" => {
                self.agent = text(&f["status"]).to_owned();
                self.compact = f["compacting"] != false
                    || (!f["pending_compaction"].is_null() && f["pending_compaction"] != false);
                if self.phase == "idle" && (self.compact || self.agent != "idle") {
                    self.invalidate()
                }
                let rev = count(&f["profile_revision"]);
                if rev.is_none() || rev >= self.revision {
                    self.native.tower = f["tower_mode"] == true;
                    self.revision = rev;
                    self.mode = match text(&f["permission_mode"]) {
                        s @ ("manual" | "auto" | "yolo") => s.to_owned(),
                        _ => String::new(),
                    };
                    let model = key(text(&f["model"]));
                    if self.controls["model"].as_str() != model.as_deref() {
                        self.model_at = iso(&f["event_created_at"]);
                        remove(&mut self.controls, "usage");
                    }
                    optional(&mut self.controls, "model", model);
                    optional(&mut self.controls, "effort", key(text(&f["thinking"])));
                    self.controls["source"] = json!("current");
                }
            }
            "goal" | "task" | "task.list" => {
                if f["agent_id"] != "main" || f["session_id"] != self.state["nativeId"] {
                    return vec![];
                }
                if kind == "goal" {
                    self.native.goal(&f["goal"])
                } else {
                    self.native.tasks(f)
                }
            }
            "context" => {
                if self
                    .model_at
                    .as_ref()
                    .is_some_and(|m| iso(&f["event_created_at"]).is_none() || at < *m)
                    || at.as_str() < text(&self.controls["usage"]["at"])
                {
                    return vec![];
                }
                let mut usage = json!({"at":at});
                optional(&mut usage, "used", count(&f["context_tokens"]));
                optional(&mut usage, "limit", count(&f["max_context_tokens"]));
                self.controls["usage"] = usage;
            }
            "queue" => {
                self.queued = f["inputs"].as_array().is_none_or(|a| !a.is_empty());
                if self.queued && self.phase == "idle" {
                    self.invalidate()
                }
            }
            "todo" => {
                if !self.ready || self.turn.is_some() {
                    self.plan = steps(&f["items"])
                }
            }
            "turns" => {
                let all = array(&f["turns"]);
                let mut turns = all.iter().rev().take(200).collect::<Vec<_>>();
                turns.reverse();
                turns.sort_by_key(|t| count(&t["ordinal"]));
                self.invalid = !f["turns"].is_array()
                    || turns.iter().any(|t| {
                        key(text(&t["turn_id"])).is_none()
                            || iso(&t["started_at"]).is_none()
                            || count(&t["ordinal"]).is_none()
                            || !t["items"].is_array()
                            || !matches!(text(&t["kind"]), "system" | "agent")
                            || (t["status"] != "ended"
                                && (t["status"] != "running" || t["kind"] == "system"))
                    });
                if self.invalid {
                    self.invalidate()
                } else {
                    let total: usize = turns
                        .iter()
                        .filter(|t| t["kind"] == "agent")
                        .map(|t| array(&t["items"]).len())
                        .sum();
                    let mut skip = total.saturating_sub(256);
                    self.incomplete |= skip != 0 || all.len() > 200 || f["has_more"] == true;
                    for t in turns {
                        self.turn(t, &mut outcomes);
                        if t["kind"] != "agent" {
                            continue;
                        }
                        let items = array(&t["items"]);
                        let offset = skip.min(items.len());
                        skip -= offset;
                        let time = iso(&t["started_at"]).unwrap_or_else(|| at.clone());
                        for raw in &items[offset..] {
                            if let Some(m) = self.item(text(&t["turn_id"]), raw, &time, self.ready)
                            {
                                messages.push(m)
                            }
                        }
                    }
                    if self.turn.is_none() {
                        self.plan = V::Null
                    }
                    self.ready = true;
                }
            }
            "turn.started" | "turn.ended" => self.turn(&f["turn"], &mut outcomes),
            "item.started" | "item.ended" | "item.updated" | "item.delta" => {
                let Some(turn) = self.turn.clone().filter(|id| f["turn_id"] == *id) else {
                    return vec![];
                };
                let m = if matches!(kind, "item.updated" | "item.delta") {
                    self.patch(&turn, f)
                } else {
                    self.item(&turn, &f["item"], &at, false)
                };
                if let Some(msg) = m {
                    messages.push(msg)
                }
            }
            _ => return vec![],
        }
        let activity = (kind.starts_with("turn.") || kind.starts_with("item."))
            .then(|| iso(&f["event_created_at"]))
            .flatten();
        self.publish(&at, messages, outcomes, activity)
    }

    pub fn reconcile(&mut self, s: &V, inbox: &V) -> Vec<V> {
        self.invalidate();
        if !self.invalid
            && s["id"] == self.state["nativeId"]
            && s["archived"] != true
            && inbox["items"].is_array()
        {
            self.title = s["title"]
                .as_str()
                .filter(|t| t.encode_utf16().count() <= 512 && !t.contains('\0'))
                .map(str::to_owned);
            self.native.rename = self.title.is_some();
            let list = array(&inbox["items"]);
            let pending = text(&s["pending_interaction"]);
            if s["activity"] == "idle"
                && pending == "none"
                && list.is_empty()
                && self.ready
                && self.agent == "idle"
                && self.turn.is_none()
                && !self.compact
                && !self.queued
            {
                self.phase = "idle"
            }
            if let Some(turn) = self.turn.as_ref().filter(|_| s["activity"] == "turn") {
                match pending {
                    "question" => self.phase = "input",
                    "none" if list.is_empty() => self.phase = "active",
                    "approval" => {
                        self.phase = "approval";
                        for e in list {
                            let req = &e["request"];
                            let (Some(id), Some(tool)) = (
                                key(text(&e["interaction_id"])),
                                key(text(&e["tool_call_id"])),
                            ) else {
                                continue;
                            };
                            if e["kind"] != "approval"
                                || e["session_id"] != s["id"]
                                || e["agent_id"] != "main"
                                || e.get("status").is_some_and(|a| *a != "pending")
                                || (!req["expires_at"].is_null()
                                    && iso(&req["expires_at"]).is_none_or(|t| t <= now()))
                            {
                                continue;
                            }
                            let Some(item) = self.items.get(&format!("{turn}:{tool}")) else {
                                continue;
                            };
                            if item.pending.as_ref() != Some(&id)
                                || item.msg["status"] != "streaming"
                                || item.tool.is_empty()
                                || req["tool_name"] != item.tool
                                || self.approvals.iter().any(|a| a["requestId"] == id)
                            {
                                continue;
                            }
                            self.approvals.push(json!({"requestId":id,"turnId":turn,"decisions":["accept","decline"],"title":format!("Kimi · {}",category(&item.tool)),"detail":"仅批准本次操作。请先在原 Kimi 会话核对具体内容。"}));
                            if self.approvals.len() == 16 {
                                break;
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        let at = iso(&s["updated_at"]);
        self.publish(at.as_deref().unwrap_or(""), vec![], vec![], at.clone())
    }
    pub fn configure(&mut self, name: &str, v: V) -> Vec<V> {
        if name == "compaction" && v["status"] == "completed" {
            remove(&mut self.controls, "usage")
        }
        self.controls[name] = v;
        self.publish("", vec![], vec![], None)
    }
    fn publish(
        &mut self,
        at: &str,
        messages: Vec<V>,
        outcomes: Vec<V>,
        activity: Option<String>,
    ) -> Vec<V> {
        let mut phase = "unknown";
        if self.ready && !self.compact && !self.invalid {
            if self.turn.is_none() && self.phase == "idle" && !self.queued && self.agent == "idle" {
                phase = "idle"
            }
            if let Some(turn) = self.turn.as_ref().filter(|_| self.agent == "running") {
                if matches!(self.phase, "active" | "input" | "approval") {
                    phase = self.phase
                } else if self
                    .items
                    .values()
                    .any(|i| i.pending.is_some() && i.msg["turnId"] == *turn)
                {
                    phase = "approval"
                }
            }
        }
        let mut next = self.state.clone();
        let d = &mut next["directory"];
        if let Some(a) = activity.filter(|a| a.as_str() > text(&d["lastActivityAt"])) {
            d["lastActivityAt"] = json!(a)
        }
        d["origin"] = json!(self.ready && !self.invalid);
        if let Some(title) = &self.title {
            next["title"] = json!(title)
        }
        if self.incomplete {
            next["incomplete"] = json!(true)
        }
        let send = matches!(phase, "idle" | "active")
            && self.controls["compaction"]["status"] != "running";
        next["phase"] = json!(phase);
        next["turnId"] = json!(self.turn);
        next["approvals"] = if phase == "approval" {
            json!(self.approvals)
        } else {
            json!([])
        };
        let mut cap = json!({
            "send":send,"busySend":if send{"native"}else{"none"},"resume":true,
            "stop":self.turn.is_some()&&phase!="unknown","approve":!array(&next["approvals"]).is_empty(),
            "access":{"sandbox":"unknown","approval":"unknown"},"controls":self.controls
        });
        if !self.mode.is_empty() {
            cap["access"]["nativeMode"] = json!(self.mode)
        }
        if self.ready {
            cap["controls"]["accessModes"] = json!(["manual", "auto", "yolo"]);
            cap["controls"]["compact"] = json!(true);
            let tools = self.native.tools(send);
            if !self.invalid && !tools.is_null() {
                cap["native"] = tools
            }
        }
        if let Some(media) = self.media.capabilities() {
            cap["media"] = media
        }
        next["capabilities"] = cap;
        if let Some(turn) = &self.turn {
            next["activity"] = json!({"turnId":turn,"startedAt":self.started});
            if !self.plan.is_null() {
                next["activity"]["steps"] = self.plan.clone()
            }
        } else {
            remove(&mut next, "activity")
        }
        if messages.is_empty() && outcomes.is_empty() && next == self.state {
            return vec![];
        }
        if at > text(&next["updatedAt"]) {
            next["updatedAt"] = json!(at)
        }
        self.state = next;
        frames(&self.state, messages, outcomes)
    }
}
