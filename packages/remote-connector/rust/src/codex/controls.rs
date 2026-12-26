//! Only verified native versions may change settings. Never manufacture
//! effective access, context usage or successful compaction from an RPC ack.
use super::*;

fn label(value: &V, max: usize) -> Option<&str> {
    value
        .as_str()
        .filter(|x| !x.is_empty() && x.encode_utf16().count() <= max && !x.chars().any(|c| c < ' '))
}
pub(super) fn count(value: &V) -> bool {
    value.as_u64().is_some_and(|n| n <= 9007199254740991)
}

pub(super) fn model_option(v: &V) -> Option<V> {
    if v["hidden"] == true {
        return None;
    }
    let id = label(
        if v["model"].is_null() {
            &v["id"]
        } else {
            &v["model"]
        },
        128,
    )?;
    let mut values = vec![];
    for e in array(&v["supportedReasoningEfforts"]) {
        if let Some(opt) = label(&e["reasoningEffort"], 32) {
            if !values.contains(&opt) {
                values.push(opt);
            }
            if values.len() == 16 {
                break;
            }
        }
    }
    Some(json!({"id":id,"efforts":values}))
}
pub(super) fn access(sandbox: &V, policy: &V) -> V {
    let mode = match s(&sandbox["type"]) {
        v @ ("readOnly" | "workspaceWrite" | "dangerFullAccess" | "externalSandbox") => v,
        _ => "unknown",
    };
    let approval = match s(policy) {
        v @ ("never" | "on-request" | "on-failure" | "untrusted") => v,
        _ if ["sandbox_approval", "rules", "mcp_elicitations"]
            .iter()
            .all(|&key| policy["granular"][key].is_boolean()) =>
        {
            "granular"
        }
        _ => "unknown",
    };
    json!({"sandbox":mode,"approval":approval})
}
pub(super) fn known(a: &V) -> bool {
    a["sandbox"].is_string()
        && a["sandbox"] != "unknown"
        && a["approval"].is_string()
        && a["approval"] != "unknown"
}

pub(super) fn create(grant: &Grant, mode: Option<&V>) -> Option<V> {
    let mut params = json!({"cwd":grant.cwd});
    match mode.map(s) {
        None => params["sandbox"] = json!("read-only"),
        Some("native") => {}
        Some(m @ ("readOnly" | "workspaceWrite" | "dangerFullAccess")) => {
            params["sandbox"] = json!(match m {
                "readOnly" => "read-only",
                "workspaceWrite" => "workspace-write",
                _ => "danger-full-access",
            });
            params["approvalPolicy"] = json!(if m == "dangerFullAccess" {
                "never"
            } else {
                "on-request"
            });
        }
        _ => return None,
    }
    Some(params)
}

pub(super) fn settings(id: &str, c: &V, change: &V) -> Option<V> {
    let val = &change["value"];
    let models = array(&c["models"]);
    let mut params = json!({"threadId":id});
    match s(&change["type"]) {
        "model"
            if models.iter().any(|m| {
                m["id"] == *val
                    && (change.get("effort").is_none()
                        || array(&m["efforts"]).contains(&change["effort"]))
            }) =>
        {
            params["model"] = val.clone();
            if let Some(e) = change.get("effort") {
                params["effort"] = e.clone();
            }
        }
        "effort"
            if models
                .iter()
                .any(|m| m["id"] == c["model"] && array(&m["efforts"]).contains(val)) =>
        {
            params["effort"] = val.clone()
        }
        "access" if array(&c["accessModes"]).contains(val) => {
            params["approvalPolicy"] = json!(if val == "dangerFullAccess" {
                "never"
            } else {
                "on-request"
            });
            params["sandboxPolicy"] = match s(val) {
                "dangerFullAccess" => json!({"type":val}),
                "readOnly" => json!({"type":val,"networkAccess":false}),
                "workspaceWrite" => {
                    json!({"type":val,"writableRoots":[],"networkAccess":false,"excludeTmpdirEnvVar":false,"excludeSlashTmp":false})
                }
                _ => return None,
            }
        }
        _ => return None,
    }
    Some(params)
}
pub(super) fn matches(cap: &V, change: &V) -> bool {
    let val = &change["value"];
    match s(&change["type"]) {
        "access" => {
            cap["access"]["sandbox"] == *val
                && cap["access"]["approval"]
                    == if val == "dangerFullAccess" {
                        "never"
                    } else {
                        "on-request"
                    }
        }
        "effort" => cap["controls"]["effort"] == *val,
        "model" => {
            cap["controls"]["model"] == *val
                && (change.get("effort").is_none() || change["effort"] == cap["controls"]["effort"])
        }
        _ => false,
    }
}

#[derive(Default)]
pub(super) struct Controls {
    config: V,
    usage: V,
    last: V,
    invalidated: V,
    completed: V,
    measured: V,
    compaction: V,
    candidate: V,
    saw_item: bool,
    deadline: Option<Instant>,
    pub sequence: u64,
    pub changed: Arc<tokio::sync::Notify>,
}
impl Controls {
    pub fn snapshot(&self, enabled: bool, models: &[V]) -> V {
        let mut v = self.config.clone();
        if !v.is_object() {
            v = json!({});
        }
        if enabled {
            v["compact"] = json!(true);
            v["accessModes"] = json!(["readOnly", "workspaceWrite", "dangerFullAccess"]);
            if !models.is_empty() {
                v["models"] = json!(models);
            }
        }
        if !self.usage.is_null() {
            v["usage"] = self.usage.clone();
        }
        if !self.compaction.is_null() {
            v["compaction"] = self.compaction.clone();
        }
        v
    }
    pub fn history(&mut self, thread: &V, latest: Option<&V>) {
        self.config = json!({});
        self.settings(&thread["model"], &thread["reasoningEffort"], false);
        self.last = latest.map(|t| t["id"].clone()).unwrap_or_default();
        self.completed = latest
            .filter(|t| t["status"] == "completed")
            .map(|t| t["id"].clone())
            .unwrap_or_default();
        self.invalidated = V::Null;
        self.measured = V::Null;
        self.usage = V::Null;
    }
    pub fn settings(&mut self, model: &V, effort: &V, current: bool) {
        let mut config = json!({});
        if let Some(m) = label(model, 128) {
            config["model"] = json!(m);
        }
        if let Some(e) = label(effort, 32) {
            config["effort"] = json!(e);
        }
        if config["model"] != self.config["model"] {
            self.usage = V::Null;
            if !self.config["model"].is_null() {
                self.invalidated = if self.last.is_null() {
                    self.measured.clone()
                } else {
                    self.last.clone()
                };
            }
            self.measured = V::Null;
        }
        if config["model"].is_string() || config["effort"].is_string() {
            config["source"] = json!(if current { "current" } else { "last" });
        }
        self.config = config;
        self.sequence += 1;
        self.changed.notify_one();
    }
    pub fn restore(&mut self, stored: Option<V>) {
        if let Some(v) = stored {
            if !self.completed.is_null()
                && self.config["source"] == "current"
                && self.config["model"].is_string()
                && self.completed == v["turn"]
                && self.config["model"] == v["model"]
                && self.usage.is_null()
            {
                self.usage = v["usage"].clone();
            }
        }
    }
    pub fn cache(&self) -> Option<V> {
        (!self.usage.is_null()
            && self.config["model"].is_string()
            && self.config["source"] == "current"
            && !self.completed.is_null()
            && self.completed == self.measured)
            .then(|| json!({"turn":self.completed,"model":self.config["model"],"usage":self.usage}))
    }
    pub fn tokens(&mut self, turn: &V, raw: &V) -> bool {
        if !key(turn) || *turn == self.invalidated || (!self.last.is_null() && self.last != *turn) {
            return false;
        }
        let mut usage = json!({});
        for (k, v) in [
            ("used", &raw["last"]["totalTokens"]),
            ("total", &raw["total"]["totalTokens"]),
            ("limit", &raw["modelContextWindow"]),
        ] {
            if count(v) && (k != "limit" || v != 0) {
                usage[k] = v.clone();
            }
        }
        if usage.as_object().unwrap().is_empty() {
            return false;
        }
        usage["at"] = json!(now());
        self.measured = turn.clone();
        self.usage = usage;
        true
    }
    pub fn running(&self) -> bool {
        self.compaction["status"] == "running"
    }
    pub fn start(&mut self, id: &str) {
        self.candidate = V::Null;
        self.saw_item = false;
        self.compaction = json!({"commandId":id,"status":"running"});
        self.deadline = Some(Instant::now() + Duration::from_secs(120));
    }
    pub fn end(&mut self, status: &str) {
        if self.running() {
            self.compaction["status"] = json!(status);
            self.deadline = None;
        }
    }
    pub fn elapsed(&mut self) -> bool {
        if self.deadline.is_some_and(|t| Instant::now() >= t) {
            self.end("unknown");
            true
        } else {
            false
        }
    }
    pub fn turn_started(&mut self, id: &V) {
        if self.invalidated != *id {
            self.invalidated = V::Null;
        }
        self.last = id.clone();
        self.completed = V::Null;
        self.measured = V::Null;
        if self.running() {
            if !self.candidate.is_null() && self.candidate != *id {
                self.end("unknown");
            } else {
                self.candidate = id.clone();
            }
        }
    }
    pub fn compact_item(&mut self, id: &V, done: bool) {
        if self.last != *id {
            return;
        }
        if !done {
            self.usage = V::Null;
        }
        if done && self.running() && self.candidate == *id {
            self.saw_item = true;
        }
    }
    pub fn turn_completed(&mut self, turn: &V) {
        if self.last == turn["id"] && turn["status"] == "completed" {
            self.completed = turn["id"].clone();
        }
        if self.running() && self.candidate == turn["id"] {
            let seen = self.saw_item
                || array(&turn["items"])
                    .iter()
                    .any(|i| i["type"] == "contextCompaction");
            self.end(if turn["status"] != "completed" {
                "failed"
            } else if seen {
                "completed"
            } else {
                "unknown"
            });
        }
    }
    pub fn close(&mut self) {
        self.end("unknown");
        self.changed.notify_one();
        self.usage = V::Null;
        if self.config["source"].is_string() {
            self.config["source"] = json!("last");
        }
    }
}
