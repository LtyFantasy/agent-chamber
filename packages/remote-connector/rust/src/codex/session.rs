//! Remote Harness §3.2–6, §12.6–10, §12.30–31. All transitions run in
//! native socket order. A pending approval or delta is scoped to a turn.
use super::*;
use controls::Controls;
use history::Page;
use media::Media;
use native::Children;

pub(super) fn phase(status: &V, pending: bool) -> &'static str {
    let flags = array(&status["activeFlags"]);
    match s(&status["type"]) {
        "active" if flags.iter().any(|f| f == "waitingOnUserInput") => "input",
        "active" if pending || flags.iter().any(|f| f == "waitingOnApproval") => "approval",
        "active" => "active",
        "idle" => "idle",
        "notLoaded" => "unloaded",
        "systemError" => "error",
        _ => "unknown",
    }
}
fn activity(turn: &V) -> V {
    let mut v = json!({"turnId":turn["id"]});
    if let Some(at) = seconds(&turn["startedAt"]).and_then(iso) {
        v["startedAt"] = json!(at);
    }
    v
}
fn message(item: &V, turn: &V, ms: Option<i64>, streaming: bool) -> Option<V> {
    if !key(&item["id"]) || !key(turn) {
        return None;
    }
    let kind = s(&item["type"]);
    let (role, text) = match kind {
        "userMessage" => (
            "user",
            array(&item["content"])
                .iter()
                .filter(|p| p["type"] == "text")
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n"),
        ),
        "agentMessage" => ("assistant", s(&item["text"]).to_owned()),
        "imageGeneration" => ("assistant", String::new()),
        "plan" => ("system", s(&item["text"]).to_owned()),
        "commandExecution"
        | "fileChange"
        | "mcpToolCall"
        | "dynamicToolCall"
        | "functionCallOutput"
        | "webSearch"
        | "imageView"
        | "collabAgentToolCall" => {
            // The transcript and the separate command-output attachment serve
            // different readers. Agent snapshot reads cannot issue a device fetch.
            let (label, fields) = match kind {
                "commandExecution" => (
                    "Command",
                    json!({
                        "command":item["command"],"cwd":item["cwd"],"output":item["aggregatedOutput"],
                        "exitCode":item["exitCode"],"durationMs":item["durationMs"],
                        "outputDeferred":item.get("outputDeferred").filter(|v| **v==true)
                    }),
                ),
                "fileChange" => (
                    "File change",
                    json!({"changes":item["changes"],"error":item["error"]}),
                ),
                "mcpToolCall" => (
                    "MCP tool",
                    json!({
                        "server":item["server"],"name":item["tool"],"input":item["arguments"],
                        "output":item["result"],"error":item["error"],"durationMs":item["durationMs"],
                        "outputDeferred":item.get("outputDeferred").filter(|v| **v==true)
                    }),
                ),
                "dynamicToolCall" => (
                    "Tool",
                    json!({"name":item["tool"],"namespace":item["namespace"],
                    "input":item["arguments"],"output":item["contentItems"],"success":item["success"],"durationMs":item["durationMs"]}),
                ),
                "functionCallOutput" => (
                    "Tool",
                    json!({"name":item["name"],"namespace":item["namespace"],"output":item["output"]}),
                ),
                "collabAgentToolCall" => (
                    "Tool",
                    json!({"name":item["tool"],"input":item["prompt"],"output":item["agentsStates"]}),
                ),
                "webSearch" => (
                    "Tool",
                    json!({"name":"webSearch","input":item["query"],"action":item["action"],"output":item["results"]}),
                ),
                _ => ("Tool", json!({"name":"imageView","path":item["path"]})),
            };
            let status = match s(&item["status"]) {
                v @ ("inProgress" | "completed" | "failed" | "declined" | "interrupted") => v,
                _ if streaming => "inProgress",
                _ if item["success"] == false => "failed",
                _ if matches!(kind, "webSearch" | "imageView" | "functionCallOutput") => {
                    "completed"
                }
                _ => "unknown",
            };
            ("tool", common::tool_text(label, status, fields))
        }
        _ => return None,
    };
    if text.is_empty()
        && !streaming
        && kind != "imageGeneration"
        && !array(&item["content"])
            .iter()
            .any(|p| matches!(s(&p["type"]), "image" | "localImage"))
    {
        return None;
    }
    let status = if streaming {
        "streaming"
    } else if matches!(s(&item["status"]), "failed" | "declined") {
        "failed"
    } else {
        "completed"
    };
    let at = item["startedAtMs"]
        .as_i64()
        .or(ms)
        .and_then(iso)
        .unwrap_or_else(now);
    let mut result =
        json!({"messageId":item["id"],"turnId":turn,"role":role,"at":at,"status":status});
    if kind == "plan" {
        result["activityKind"] = json!("plan");
    }
    result["text"] = V::String(text);
    Some(result)
}

pub(super) fn cache_key(kind: &str, g: &Grant, id: &str) -> String {
    format!(
        "codex.{kind}.{}",
        common::media_parts(&json!([
            g.view["installationId"],
            g.view["workspaceId"],
            g.identity,
            id
        ]))
    )
}

pub(super) struct Session {
    ctx: Context,
    stop: CancellationToken,
    pub(super) scope: CancellationToken,
    out: tokio::sync::mpsc::Sender<Output>,
    version: u32,
    models: Arc<Vec<V>>,
    pub grant: Grant,
    pub target: V,
    pub state: V,
    pub attached: bool,
    pub buffer: Option<Vec<V>>,
    pub controls: Controls,
    pub media: Media,
    pub page: Option<Page>,
    pub rename: bool,
    pub goal: V,
    pub goal_seq: u64,
    pub epoch: u64,
    pub phase_seq: u64,
    previous: (V, V),
    access: V,
    children: Children,
    approvals: Vec<(V, V)>,
    completed: HashSet<String>,
    observed: HashSet<String>,
    ordinals: HashMap<(String, String), HashMap<String, usize>>,
    before: i64,
    streams: HashMap<(String, String), V>,
    dirty: HashSet<(String, String)>,
}
impl Session {
    pub fn new(live: &Live, grant: Grant, thread: &V) -> Self {
        let target = grant.target(s(&thread["id"]), &live.runtime);
        let mut state = target.clone();
        state["approvals"] = json!([]);
        state["turnId"] = V::Null;
        let mut session = Self {
            stop: live.stop.clone(),
            scope: CancellationToken::new(),
            ctx: live.ctx.clone(),
            out: live.out.clone(),
            grant,
            target,
            state,
            version: live.version(),
            models: live.models.get().cloned().unwrap_or_default(),
            attached: false,
            buffer: None,
            controls: Controls::default(),
            media: Media::default(),
            page: None,
            rename: false,
            goal: V::Null,
            goal_seq: 0,
            epoch: 0,
            phase_seq: 0,
            previous: (V::Null, V::Null),
            access: controls::access(&V::Null, &V::Null),
            children: Children::default(),
            approvals: vec![],
            completed: HashSet::new(),
            observed: HashSet::new(),
            ordinals: HashMap::new(),
            before: i64::MAX,
            streams: HashMap::new(),
            dirty: HashSet::new(),
        };
        session.refresh(thread, None);
        session
    }
    pub fn refresh(&mut self, thread: &V, latest: Option<&V>) {
        let latest = latest.or_else(|| array(&thread["turns"]).last());
        if !self.attached {
            self.controls.history(thread, latest);
        }
        let st = &mut self.state;
        st["title"] = json!(native::title(thread));
        let ms = seconds(&thread["updatedAt"]);
        let prev = &st["directory"];
        let mut dir = directory(
            &self.grant,
            seconds(&thread["createdAt"]).or_else(|| millis(&prev["createdAt"])),
            ms,
        );
        mark(&mut dir, millis(&prev["lastActivityAt"]));
        st["directory"] = dir;
        st["updatedAt"] = json!(ms.and_then(iso).unwrap_or_else(now));
        st["phase"] = json!(phase(&thread["status"], !self.approvals.is_empty()));
        if let Some(turn) = latest.filter(|t| {
            thread["status"]["type"] == "active"
                && t["status"] == "inProgress"
                && key(&t["id"])
                && !self.completed.contains(s(&t["id"]))
        }) {
            st["turnId"] = turn["id"].clone();
            if self.attached {
                st["activity"] = activity(turn);
            }
        } else {
            st["turnId"] = V::Null;
        }
        self.actions();
    }
    pub fn actions(&mut self) {
        let st = &mut self.state;
        st["directory"]["origin"] = json!(self.attached);
        if self.previous.0 != st["turnId"] || self.previous.1 != st["phase"] {
            self.phase_seq += 1;
            self.previous = (st["turnId"].clone(), st["phase"].clone());
        }
        self.children.reset(if self.attached {
            &st["turnId"]
        } else {
            &V::Null
        });
        if !self.attached || st["activity"]["turnId"] != st["turnId"] {
            st.as_object_mut().unwrap().remove("activity");
        }
        self.approvals.retain(|(_, a)| a["turnId"] == st["turnId"]);
        st["approvals"] = V::Array(
            self.approvals
                .iter()
                .take(16)
                .map(|(_, a)| a.clone())
                .collect(),
        );
        let send = self.attached
            && !self.controls.running()
            && (st["phase"] == "idle" || (st["phase"] == "active" && st["turnId"].is_string()));
        let mut caps = json!({"send":send,"stop":self.attached&&st["turnId"].is_string(),"approve":self.attached&&!self.approvals.is_empty(),
            "busySend":if send{"steer"}else{"none"},"resume":true,"access":self.access,
            "controls":self.controls.snapshot(self.attached&&matches!(self.version,159|179),&self.models)});
        if self.attached {
            if self.version >= 159 {
                caps["media"] = json!({"images":true,"files":true,"fetch":true});
            }
            if self.rename {
                caps["native"]["rename"] = json!(true);
            }
            if !self.goal.is_null() {
                caps["native"]["goal"] = self.goal.clone();
            }
            if let Some(children) = self.children.snapshot() {
                caps["native"]["subagents"] = children;
            }
            if let Some(page) = &self.page {
                caps["historyPage"] = json!(page.token);
            }
        }
        st["capabilities"] = caps;
    }
    /// A native project change invalidates this delivery queue as well as
    /// attachment reads. A future matching project requires a fresh open.
    pub fn revoke(&mut self) {
        self.scope.cancel();
        self.close();
        let id = s(&self.target["nativeId"]);
        let _ = self
            .ctx
            .save(&cache_key("opened", &self.grant, id), &json!(false));
    }
    pub fn close(&mut self) {
        self.epoch += 1;
        self.attached = false;
        self.buffer = None;
        self.page = None;
        self.goal_seq += 1;
        self.goal = V::Null;
        self.rename = false;
        self.controls.close();
        self.media.clear();
        self.access = controls::access(&V::Null, &V::Null);
        self.state["phase"] = json!("unloaded");
        self.state["turnId"] = V::Null;
        self.approvals.clear();
        self.streams.clear();
        self.dirty.clear();
        self.ordinals.clear();
        self.observed.clear();
        self.actions();
    }
    pub fn announce(&mut self) {
        self.send(vec![], vec![]);
    }
    fn send(&mut self, messages: Vec<V>, outcomes: Vec<V>) {
        self.actions();
        let base = self.state.to_string().len() + 512;
        let mut bytes = base;
        let mut frame = json!({"session":self.state,"messages":[]});
        for (field, items) in [("messages", messages), ("turnOutcomes", outcomes)] {
            for item in items {
                let size = item.to_string().len() + 1;
                // The journal fragments a single large native record atomically.
                if (bytes > base && bytes + size > FRAME) || array(&frame[field]).len() == 200 {
                    self.queue(frame);
                    frame = json!({"session":self.state,"messages":[]});
                    bytes = base;
                }
                if frame.get(field).is_none() {
                    frame[field] = json!([]);
                }
                frame[field].as_array_mut().unwrap().push(item);
                bytes += size;
            }
        }
        self.queue(frame);
    }
    fn queue(&mut self, frame: V) {
        let mut images = HashMap::new();
        for m in array(&frame["messages"]) {
            for part in array(&m["attachments"]) {
                if let Some(image) = self.media.images.remove(s(&part["id"])) {
                    images.insert(s(&part["id"]).to_owned(), image);
                }
            }
        }
        let msg = Output::Frame {
            grant: self.grant.clone(),
            target: self.target.clone(),
            frame,
            images,
            stop: self.media.stop.clone(),
            scope: self.scope.clone(),
        };
        if self.out.try_send(msg).is_err() {
            // Fail the subscription instead of silently advancing past lost data.
            self.state["incomplete"] = json!(true);
            self.stop.cancel();
        }
    }
    fn outcome(&mut self, t: &V) -> Option<V> {
        if !key(&t["id"])
            || !matches!(s(&t["status"]), "completed" | "failed" | "interrupted")
            || !self.completed.insert(s(&t["id"]).to_owned())
        {
            return None;
        }
        Some(json!({"turnId":t["id"],"status":t["status"]}))
    }
    fn normalize(&mut self, m: &mut V, kind: &str) {
        if self.version != 159 {
            return;
        }
        let role = if kind == "mcpToolCall" {
            "mcp"
        } else {
            s(&m["role"])
        };
        let turn = s(&m["turnId"]);
        let ids = self.ordinals.entry((turn.into(), role.into())).or_default();
        let n = ids.len() + 1;
        let ordinal = ids.entry(s(&m["messageId"]).into()).or_insert(n);
        m["messageId"] = json!(format!("{turn}:{role}:{ordinal}"));
    }
    fn project(&mut self, mut m: V, item: &V) -> V {
        if self.page.is_some() {
            self.observed.insert(s(&m["messageId"]).to_owned());
        }
        self.normalize(&mut m, s(&item["type"]));
        if self.version >= 159 {
            self.media
                .project(&self.ctx, &self.grant, &self.target, &mut m, item);
        }
        m
    }
    pub fn attach(
        &mut self,
        thread: &V,
        settings: &V,
        turns: &[V],
        page: Option<Page>,
        paged: bool,
    ) {
        self.page = page;
        self.epoch += 1;
        self.before = i64::MAX;
        self.observed.clear();
        self.attached = true;
        self.rename = self.version >= 179;
        self.access = controls::access(&settings["sandbox"], &settings["approvalPolicy"]);
        self.controls.history(thread, turns.last());
        if settings["model"].is_string() || settings["reasoningEffort"].is_string() {
            self.controls
                .settings(&settings["model"], &settings["reasoningEffort"], true);
        }
        if paged && thread["status"]["type"] == "idle" {
            self.controls.restore(self.ctx.load(&cache_key(
                "usage",
                &self.grant,
                s(&self.target["nativeId"]),
            )));
        }
        self.refresh(thread, turns.last());
        if let Some(turn) = turns.last().filter(|t| t["id"] == self.state["turnId"]) {
            for item in array(&turn["items"]) {
                self.children.record(s(&thread["id"]), item, true);
            }
        }
        let events = self.buffer.take().unwrap_or_default();
        let deltas = events
            .iter()
            .filter(|e| paged && e["method"] == "item/agentMessage/delta")
            .map(|e| s(&e["params"]["itemId"]))
            .collect::<HashSet<_>>();
        let mut messages = vec![];
        let mut outcomes = vec![];
        for turn in turns {
            outcomes.extend(self.outcome(turn));
            if (turn["itemsView"].is_string() && turn["itemsView"] != "full")
                || turn["status"] == "interrupted"
            {
                self.state["incomplete"] = json!(true);
            }
            let items = array(&turn["items"]);
            for (index, item) in items.iter().enumerate() {
                let streaming = turn["status"] == "inProgress"
                    && item["type"] == "agentMessage"
                    && item
                        .get("completedAtMs")
                        .map_or(index + 1 == items.len(), V::is_null);
                let tool = self.state["turnId"] == turn["id"]
                    && item["status"] == "inProgress"
                    && matches!(
                        s(&item["type"]),
                        "commandExecution" | "fileChange" | "mcpToolCall"
                    );
                let time = seconds(&turn["startedAt"]).or_else(|| seconds(&thread["updatedAt"]));
                let Some(m) = message(item, &turn["id"], time, streaming || tool) else {
                    continue;
                };
                if streaming {
                    if deltas.contains(s(&item["id"])) {
                        self.state["incomplete"] = json!(true);
                        continue;
                    }
                    self.streams
                        .insert((s(&turn["id"]).into(), s(&item["id"]).into()), m.clone());
                }
                messages.push(self.project(m, item));
            }
        }
        if !self.state["turnId"].is_null() && self.streams.is_empty() {
            self.state["incomplete"] = json!(true);
        }
        if paged {
            self.order(&mut messages);
        }
        self.send(messages, outcomes);
        self.ordinals
            .retain(|(id, _), _| *id == self.state["turnId"]);
        for event in events {
            self.event(event, false);
        }
    }
    fn order(&mut self, messages: &mut [V]) {
        for m in messages.iter_mut().rev() {
            if let Some(time) = millis(&m["at"]) {
                self.before = time.min(self.before - 1);
                if self.before != time {
                    m["historyOrderAt"] = json!(iso(self.before));
                }
            }
        }
    }
    pub fn prepend(&mut self, turns: &[V], next: Option<Page>) {
        let mut messages = vec![];
        let mut outcomes = vec![];
        for t in turns {
            outcomes.extend(self.outcome(t));
            for item in array(&t["items"]) {
                if self.observed.contains(s(&item["id"])) {
                    continue;
                }
                if let Some(m) = message(item, &t["id"], seconds(&t["startedAt"]), false) {
                    messages.push(self.project(m, item));
                }
            }
        }
        self.page = next;
        if self.page.is_none() {
            self.observed.clear();
        }
        self.order(&mut messages);
        self.send(messages, outcomes);
    }

    pub fn flush(&mut self) {
        let elapsed = self.controls.elapsed();
        if self.dirty.is_empty() && !elapsed {
            return;
        }
        let keys = std::mem::take(&mut self.dirty);
        let mut messages = vec![];
        for k in keys {
            if let Some(mut m) = self.streams.get(&k).cloned() {
                self.normalize(&mut m, "agentMessage");
                messages.push(m);
            }
        }
        self.send(messages, vec![]);
    }
    fn finish(&mut self, t: &V) {
        let Some(outcome) = self.outcome(t) else {
            return;
        };
        mark(&mut self.state["directory"], seconds(&t["completedAt"]));
        if t["id"] == self.state["turnId"] {
            self.state["phase"] = json!("idle");
            self.state["turnId"] = V::Null;
            self.approvals.clear();
        }
        self.state["updatedAt"] = json!(now());
        let mut messages = vec![];
        let keys = self
            .streams
            .keys()
            .filter(|(id, _)| *id == t["id"])
            .cloned()
            .collect::<Vec<_>>();
        for k in keys {
            let mut m = self.streams.remove(&k).unwrap();
            self.dirty.remove(&k);
            m["status"] = t["status"].clone();
            self.normalize(&mut m, "agentMessage");
            messages.push(m);
        }
        self.controls.turn_completed(t);
        self.persist_usage();
        self.send(messages, vec![outcome]);
        self.ordinals.retain(|(id, _), _| *id != t["id"]);
    }
    fn persist_usage(&self) {
        if self.version >= 179 {
            if let Some(usage) = self.controls.cache() {
                let _ = self.ctx.save(
                    &cache_key("usage", &self.grant, s(&self.target["nativeId"])),
                    &usage,
                );
            }
        }
    }
    pub fn decide(&mut self, action: &V) -> Option<V> {
        let idx = self.approvals.iter().take(16).position(|(_, a)| {
            a["requestId"] == action["requestId"]
                && array(&a["decisions"]).contains(&action["decision"])
        })?;
        let (id, _) = self.approvals.remove(idx);
        self.announce();
        Some(id)
    }
    pub fn child(&mut self, id: &str, turn: &V, running: bool) {
        if self.attached
            && !self.state["turnId"].is_null()
            && self.ctx.allowed(&self.grant)
            && self.children.lifecycle(id, turn, running)
        {
            self.announce();
        }
    }
    pub fn event(&mut self, event: V, realtime: bool) {
        if !self.ctx.allowed(&self.grant) {
            self.close();
            return;
        }
        if let Some(buf) = &mut self.buffer {
            buf.push(event);
            return;
        }
        if !self.attached {
            return;
        }
        let p = &event["params"];
        let method = s(&event["method"]);
        let thread = s(&self.target["nativeId"]);
        if p["threadId"] != thread {
            return;
        }
        match method {
            "thread/goal/updated" | "thread/goal/cleared" if self.version >= 179 => {
                self.goal_seq += 1;
                self.goal = if method == "thread/goal/updated" {
                    native::goal(thread, &p["goal"])
                } else {
                    V::Null
                };
            }
            "thread/settings/updated" => {
                let settings = &p["threadSettings"];
                if !same_path(&self.grant, &settings["cwd"]) {
                    self.close();
                } else {
                    self.access =
                        controls::access(&settings["sandboxPolicy"], &settings["approvalPolicy"]);
                    self.controls
                        .settings(&settings["model"], &settings["effort"], true);
                }
            }
            "thread/tokenUsage/updated" => {
                if !self.controls.tokens(&p["turnId"], &p["tokenUsage"]) {
                    return;
                }
                self.persist_usage();
            }
            "thread/status/changed" => {
                let status = &p["status"];
                self.state["phase"] = json!(phase(status, !self.approvals.is_empty()));
                if status["type"] != "active" {
                    self.state["turnId"] = V::Null;
                    self.approvals.clear();
                }
                if status["type"] == "notLoaded" {
                    self.close();
                }
            }
            "turn/started" => {
                let t = &p["turn"];
                if !key(&t["id"])
                    || self.completed.contains(s(&t["id"]))
                    || self.state["turnId"] == t["id"]
                {
                    return;
                }
                self.state["turnId"] = t["id"].clone();
                mark(&mut self.state["directory"], seconds(&t["startedAt"]));
                self.state["activity"] = activity(t);
                self.state["phase"] = json!("active");
                self.controls.turn_started(&t["id"]);
            }
            "turn/completed" => {
                self.finish(&p["turn"]);
                return;
            }
            "serverRequest/resolved" => {
                let Some(i) = self
                    .approvals
                    .iter()
                    .position(|(id, _)| *id == p["requestId"])
                else {
                    return;
                };
                self.approvals.remove(i);
            }
            "thread/name/updated" if p["threadName"].is_string() => {
                self.state["title"] = json!(clean(s(&p["threadName"]), 512).0)
            }
            "thread/closed" | "thread/archived" | "thread/deleted" => self.close(),
            _ if !key(&p["turnId"]) || p["turnId"] != self.state["turnId"] => return,
            _ if event.get("id").is_some() => {
                let Some(approval) = native::approval(&self.grant, &event) else {
                    return;
                };
                self.approvals.retain(|(id, _)| *id != event["id"]);
                self.approvals.push((event["id"].clone(), approval));
                self.state["phase"] = json!("approval");
            }
            "turn/plan/updated" => {
                let mut act = json!({"turnId":p["turnId"]});
                let prev = &self.state["activity"]["startedAt"];
                if !prev.is_null() {
                    act["startedAt"] = prev.clone();
                }
                let steps = array(&p["plan"])
                    .iter()
                    .take(20)
                    .filter_map(|v| {
                        let step = s(&v["step"]).trim();
                        if step.is_empty()
                            || !matches!(s(&v["status"]), "pending" | "inProgress" | "completed")
                        {
                            return None;
                        }
                        Some(json!({"step":clean(step,256).0,"status":v["status"]}))
                    })
                    .collect::<Vec<_>>();
                if !steps.is_empty() {
                    act["steps"] = V::Array(steps);
                }
                self.state["activity"] = act;
            }
            "item/agentMessage/delta" if key(&p["itemId"]) && p["delta"].is_string() => {
                if self.page.is_some() {
                    self.observed.insert(s(&p["itemId"]).into());
                }
                let stream = (s(&p["turnId"]).to_owned(), s(&p["itemId"]).to_owned());
                let m = self.streams.entry(stream.clone()).or_insert_with(|| {
                    json!({"messageId":p["itemId"],"turnId":p["turnId"],
                    "role":"assistant","text":"","at":now(),"status":"streaming"})
                });
                if m["truncated"] == true {
                    return;
                }
                let text = format!("{}{}", s(&m["text"]), s(&p["delta"]));
                m["text"] = V::String(text);
                self.dirty.insert(stream);
                return;
            }
            "item/started" | "item/completed" => {
                let item = &p["item"];
                let done = method == "item/completed";
                mark(
                    &mut self.state["directory"],
                    item["completedAtMs"]
                        .as_i64()
                        .or_else(|| item["startedAtMs"].as_i64()),
                );
                if matches!(s(&item["type"]), "collabAgentToolCall" | "subAgentActivity") {
                    self.children.record(thread, item, false);
                }
                match s(&item["type"]) {
                    "subAgentActivity" => {}
                    "contextCompaction" => self.controls.compact_item(&p["turnId"], done),
                    _ => {
                        let Some(mut m) = message(item, &p["turnId"], None, !done) else {
                            return;
                        };
                        let k = (s(&p["turnId"]).to_owned(), s(&item["id"]).to_owned());
                        if let Some(old) = self.streams.get(&k) {
                            m["at"] = old["at"].clone();
                            if !done && m["text"] == "" {
                                return;
                            }
                        }
                        if done {
                            self.dirty.remove(&k);
                            self.streams.remove(&k);
                        } else if item["type"] == "agentMessage" {
                            self.streams.insert(k, m.clone());
                        }
                        self.state["updatedAt"] = json!(now());
                        let m = self.project(m, item);
                        self.send(vec![m], vec![]);
                        // A history replay or attach buffer cannot prove an origin.
                        if realtime
                            && done
                            && item["type"] == "mcpToolCall"
                            && item["server"] == "chamber"
                            && item["tool"] == "topic_controller_send_message"
                            && item["status"] == "completed"
                            && item["error"].is_null()
                            && item["result"].is_object()
                        {
                            if let Some(frame) = common::topic_origin(&self.state, &item["result"])
                            {
                                self.ctx.origin(frame);
                            }
                        }
                        return;
                    }
                }
            }
            _ => return,
        }
        self.state["updatedAt"] = json!(now());
        self.announce();
    }
}
