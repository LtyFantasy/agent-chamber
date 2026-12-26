//! AGENT-CODE-HOOK | Remote Harness §3.5, §12.17, §12.31.
//! Counters never mint a new revision. Only the live main goal and current
//! task list constitute evidence. Never substitute a prompt or read child text.
use super::*;
use sha2::{Digest, Sha256};
use tokio::time::Instant;

pub(super) fn count(v: &V) -> Option<u64> {
    v.as_u64().filter(|&n| n <= 9_007_199_254_740_991)
}

fn objective(raw: &V) -> Option<[u8; 32]> {
    raw["objective"].as_str().filter(|s| !s.trim().is_empty())?;
    Some(
        Sha256::digest(
            json!([
                raw["goal_id"],
                raw["objective"],
                raw["completion_criterion"]
            ])
            .to_string(),
        )
        .into(),
    )
}
#[derive(Default)]
pub(super) struct Native {
    pub tower: bool,
    pub rename: bool,
    goal: V,
    identity: Option<[u8; 32]>,
    cleared: bool,
    tasks: HashMap<String, Option<bool>>,
    complete: bool,
    summary: V,
}
impl Native {
    pub fn goal(&mut self, raw: &V) {
        self.cleared = raw.is_null();
        let id = objective(raw);
        let body = text(&raw["objective"]).replace('\0', "");
        let body = body.trim();
        if id.is_none() || body.is_empty() {
            self.goal = V::Null;
            self.identity = None;
            return;
        }
        let status = match text(&raw["status"]) {
            s @ ("active" | "paused" | "complete" | "blocked") => s,
            _ => "unknown",
        };
        let rev = if self.identity == id && self.goal["status"] == status {
            self.goal["revision"].clone()
        } else {
            json!(uid())
        };
        self.identity = id;
        let short = trim_units(body, 4096);
        self.goal = json!({"revision":rev,"objective":short,"status":status,"operations":[]});
        if short.len() != body.len() {
            self.goal["truncated"] = json!(true)
        }
        for (key, val) in [
            ("tokensUsed", count(&raw["tokens_used"])),
            ("turnsUsed", count(&raw["turns_used"])),
            (
                "tokenBudget",
                count(&raw["budget"]["token_budget"]).filter(|&v| v > 0),
            ),
            (
                "timeUsedSeconds",
                count(&raw["wall_clock_ms"]).map(|v| v / 1000),
            ),
        ] {
            if let Some(v) = val {
                self.goal[key] = json!(v)
            }
        }
    }
    pub fn matches(&self, fresh: &V) -> bool {
        !self.goal.is_null()
            && self.identity == objective(fresh)
            && self.goal["status"] == fresh["status"]
    }
    pub fn applied(&self, fresh: &V, op: &str) -> bool {
        if op == "cancel" {
            return self.cleared;
        }
        self.identity == objective(fresh)
            && self.goal["status"] == if op == "pause" { "paused" } else { "active" }
    }
    fn task(&mut self, t: &V) {
        let id = text(&t["task_id"]);
        if t["kind"] != "subagent" || id.is_empty() || id.encode_utf16().count() > 256 {
            return;
        }
        if !self.tasks.contains_key(id) && self.tasks.len() >= 10000 {
            self.complete = false;
            return;
        }
        self.tasks.insert(
            id.to_owned(),
            match text(&t["status"]) {
                "ended" => Some(false),
                "running" if t["phase"] != "suspended" => Some(true),
                _ => None,
            },
        );
    }
    pub fn tasks(&mut self, f: &V) {
        if f["type"] == "task.list" {
            self.complete = f["tasks"].is_array();
            if self.complete {
                self.tasks.values_mut().for_each(|v| *v = Some(false));
                for task in array(&f["tasks"]) {
                    self.task(task)
                }
            }
        } else {
            self.task(f)
        }
        if self.tasks.is_empty() {
            return;
        }
        self.summary = json!({"dispatched":self.tasks.len()});
        if self.complete && self.tasks.values().all(Option::is_some) {
            self.summary["running"] =
                json!(self.tasks.values().filter(|v| **v == Some(true)).count())
        }
    }
    pub fn tools(&self, write: bool) -> V {
        let mut result = V::Null;
        if self.rename && write {
            result["rename"] = json!(true)
        }
        if !self.goal.is_null() {
            result["goal"] = self.goal.clone();
            if write {
                result["goal"]["operations"] = match text(&self.goal["status"]) {
                    "active" => json!(["pause", "cancel"]),
                    "paused" | "blocked" if !self.tower => json!(["resume", "cancel"]),
                    "paused" | "blocked" => json!(["cancel"]),
                    _ => json!([]),
                }
            }
        }
        if !self.summary.is_null() {
            result["subagents"] = self.summary.clone()
        }
        result
    }
}

pub(super) fn native_allowed(s: &V, a: &V) -> bool {
    let n = &s["capabilities"]["native"];
    if s["capabilities"]["controls"]["compaction"]["status"] == "running" {
        return false;
    }
    if a["kind"] == "rename" {
        let name = text(&a["title"]);
        return n["rename"] == true
            && a["expectedTitle"] == s["title"]
            && a["title"] != s["title"]
            && name.trim() == name
            && !name.is_empty()
            && name.encode_utf16().count() <= 200
            && !name
                .chars()
                .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'));
    }
    a["kind"] == "goal"
        && a["expectedRevision"] == n["goal"]["revision"]
        && array(&n["goal"]["operations"]).contains(&a["operation"])
}
fn option(v: &V) -> bool {
    static VALID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}_.+/@: -]+$").unwrap());
    static SECRET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)https?:|^sk-|^ask_|^rh1_|bearer |[a-z0-9_-]{60}").unwrap()
    });
    let s = text(v);
    s.trim() == s && s.encode_utf16().count() <= 256 && VALID.is_match(s) && !SECRET.is_match(s)
}
pub(super) fn models(v: &V) -> V {
    let mut result = vec![];
    for r in array(&v["items"]) {
        if !option(&r["model"]) || result.iter().any(|m: &V| m["id"] == r["model"]) {
            continue;
        }
        let mut efforts = vec![];
        for e in array(&r["support_efforts"]) {
            if option(e) && !efforts.contains(e) {
                efforts.push(e.clone())
            }
            if efforts.len() == 16 {
                break;
            }
        }
        result.push(json!({"id":r["model"],"efforts":efforts}));
        if result.len() == 64 {
            break;
        }
    }
    V::Array(result)
}
pub(super) fn profile(s: &V) -> [V; 3] {
    let c = &s["capabilities"];
    [
        c["access"]["nativeMode"].clone(),
        c["controls"]["model"].clone(),
        c["controls"]["effort"].clone(),
    ]
}
pub(super) fn patch(s: &V, change: &V) -> Option<V> {
    let c = &s["capabilities"]["controls"];
    let v = &change["value"];
    let effort = &change["effort"];
    match text(&change["type"]) {
        "access" if array(&c["accessModes"]).contains(v) => Some(json!({"permission_mode":v})),
        "effort"
            if array(&c["models"])
                .iter()
                .any(|m| m["id"] == c["model"] && array(&m["efforts"]).contains(v)) =>
        {
            Some(json!({"thinking":v}))
        }
        "model"
            if array(&c["models"]).iter().any(|m| {
                m["id"] == *v && (effort.is_null() || array(&m["efforts"]).contains(effort))
            }) =>
        {
            let mut body = json!({"model":v});
            if !effort.is_null() {
                body["thinking"] = effort.clone()
            }
            Some(body)
        }
        _ => None,
    }
}
pub(super) fn confirmed(s: &V, patch: &V) -> bool {
    let values = profile(s);
    ["permission_mode", "model", "thinking"]
        .iter()
        .zip(values)
        .all(|(k, current)| patch[*k].is_null() || patch[*k] == current)
}

/// Admission and live events can arrive in either order. No idle inference.
pub(super) struct Compact {
    id: String,
    started: bool,
    admitted: Option<Instant>,
    turn: Option<String>,
    result: Option<&'static str>,
    finished: Option<&'static str>,
}
impl Compact {
    pub fn new(id: &str) -> Self {
        Self {
            id: id.into(),
            started: false,
            admitted: None,
            turn: None,
            result: None,
            finished: None,
        }
    }
    pub fn admit(&mut self) {
        self.admitted = Some(Instant::now())
    }
    pub fn event(&mut self, e: &V) {
        if self.finished.is_some() {
            return;
        }
        if e["type"] == "agent" {
            if e["compacting"] == true {
                self.started = true
            } else if self.started && e["compacting"] == false {
                self.finished = Some("unknown")
            }
        }
        if !self.started {
            return;
        }
        let turn = &e["turn"];
        let item = &e["item"];
        match text(&e["type"]) {
            "turn.started"
                if turn["kind"] == "system"
                    && turn["turn_id"].is_string()
                    && self.turn.is_none() =>
            {
                self.turn = Some(text(&turn["turn_id"]).into())
            }
            "turn.started" => self.finished = Some("unknown"),
            "item.ended"
                if self.turn.as_ref().is_some_and(|id| e["turn_id"] == *id)
                    && item["kind"] == "compaction"
                    && item["type"] == "system"
                    && item["trigger"] == "manual"
                    && item["status"] == "ended"
                    && item.get("prompt_id").is_none_or(|v| *v == self.id) =>
            {
                self.result = match text(&item["outcome"]) {
                    "completed" => Some("completed"),
                    "failed" | "interrupted" => Some("failed"),
                    _ => None,
                };
            }
            "turn.ended"
                if self.turn.as_ref().is_some_and(|id| turn["turn_id"] == *id)
                    && turn["kind"] == "system"
                    && turn["status"] == "ended"
                    && self.result.is_some() =>
            {
                self.finished = if turn["outcome"] == "completed" {
                    self.result
                } else {
                    Some("failed")
                }
            }
            _ => {}
        }
    }
    pub fn progress(&self) -> Option<V> {
        let start = self.admitted?;
        let status = self
            .finished
            .unwrap_or(if start.elapsed() >= Duration::from_secs(120) {
                "unknown"
            } else {
                "running"
            });
        Some(json!({"commandId":self.id,"status":status}))
    }
}
