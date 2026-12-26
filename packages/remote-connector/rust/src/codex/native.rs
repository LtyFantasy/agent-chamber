//! Only the objective revision and aggregate direct-child counts are public.
use super::*;
use sha2::{Digest, Sha256};

pub(super) fn goal(thread: &str, v: &V) -> V {
    let objective = s(&v["objective"]).trim();
    if v["threadId"] != thread || objective.is_empty() {
        return V::Null;
    }
    let state = match s(&v["status"]) {
        st @ ("active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" | "complete") => {
            st
        }
        _ => "unknown",
    };
    let revision = hex::encode(Sha256::digest(
        json!([
            thread,
            v["createdAt"],
            v["objective"],
            state,
            v["tokenBudget"]
        ])
        .to_string(),
    ));
    let ops = match state {
        _ if !controls::count(&v["createdAt"]) => json!([]),
        "unknown" | "complete" => json!([]),
        "active" => json!(["pause", "cancel"]),
        "paused" => json!(["resume", "cancel"]),
        _ => json!(["cancel"]),
    };
    let mut result = json!({"revision":revision,"status":state,"operations":ops});
    bounded(&mut result, "objective", objective, 4096);
    for k in ["tokensUsed", "timeUsedSeconds", "tokenBudget"] {
        if controls::count(&v[k]) && (k != "tokenBudget" || v[k] != 0) {
            result[k] = v[k].clone();
        }
    }
    result
}

#[derive(Default)]
struct Child {
    running: Option<bool>,
    turn: String,
}
#[derive(Default)]
pub(super) struct Children {
    turn: V,
    agents: HashMap<String, Child>,
}
impl Children {
    pub fn reset(&mut self, turn: &V) {
        if self.turn != *turn {
            self.agents.clear();
            self.turn = turn.clone();
        }
    }
    pub fn lifecycle(&mut self, id: &str, turn: &V, running: bool) -> bool {
        let Some(child) = self.agents.get_mut(id) else {
            return false;
        };
        if !key(turn)
            || (running && child.turn == s(turn))
            || (!running && !child.turn.is_empty() && child.turn != s(turn))
        {
            return false;
        }
        child.turn = s(turn).to_owned();
        child.running = Some(running);
        true
    }
    pub fn record(&mut self, parent: &str, item: &V, historical: bool) {
        if self.turn.is_null() {
            return;
        }
        let mut set = |id: &str, status: Option<bool>, spawn: bool, restart: bool| {
            if id.is_empty() || id == parent || id.encode_utf16().count() > 256 {
                return;
            }
            if spawn && self.agents.len() < 256 {
                self.agents.entry(id.to_owned()).or_default();
            }
            let Some(child) = self.agents.get_mut(id) else {
                return;
            };
            if child.running == Some(false) {
                if !restart {
                    return;
                }
                child.running = None;
            }
            if status.is_some() {
                child.running = if historical && status == Some(true) {
                    None
                } else {
                    status
                };
            }
        };
        if item["type"] == "subAgentActivity" {
            let id = s(&item["agentThreadId"]);
            match s(&item["kind"]) {
                "started" => set(id, Some(true), true, true),
                "completed" | "interrupted" => set(id, Some(false), false, false),
                _ => {}
            }
        } else if item["type"] == "collabAgentToolCall" && item["senderThreadId"] == parent {
            let restart = matches!(
                s(&item["tool"]),
                "resumeAgent" | "followupTask" | "sendInput"
            );
            if item["status"] == "completed" && (item["tool"] == "spawnAgent" || restart) {
                for id in array(&item["receiverThreadIds"]) {
                    set(s(id), None, !restart, restart);
                }
            }
            // Follow-up replies can echo a previous turn's completion.
            if restart {
                return;
            }
            if let Some(states) = item["agentsStates"].as_object() {
                for (id, state) in states {
                    match s(&state["status"]) {
                        "running" | "pendingInit" => set(id, Some(true), false, false),
                        "completed" | "errored" | "shutdown" | "interrupted" => {
                            set(id, Some(false), false, false)
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    pub fn snapshot(&self) -> Option<V> {
        if self.agents.is_empty() {
            return None;
        }
        let mut v = json!({"dispatched":self.agents.len()});
        if self.agents.values().all(|c| c.running.is_some()) {
            v["running"] = json!(self
                .agents
                .values()
                .filter(|c| c.running == Some(true))
                .count());
        }
        Some(v)
    }
}

pub(super) fn title(t: &V) -> String {
    let text = [&t["name"], &t["preview"]]
        .iter()
        .map(|v| s(v))
        .find(|v| !v.is_empty())
        .unwrap_or("Codex");
    clean(text, 512).0
}

pub(super) fn can_change(state: &V, action: &V) -> bool {
    let native = &state["capabilities"]["native"];
    if !matches!(s(&state["phase"]), "idle" | "active")
        || !array(&state["approvals"]).is_empty()
        || state["capabilities"]["controls"]["compaction"]["status"] == "running"
    {
        return false;
    }
    match s(&action["kind"]) {
        "rename" => {
            let title = s(&action["title"]);
            native["rename"] == true
                && action["expectedTitle"] == state["title"]
                && action["title"] != state["title"]
                && !title.trim().is_empty()
                && title.trim() == title
                && title.encode_utf16().count() <= 200
                && !title
                    .chars()
                    .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
        }
        "goal" => {
            native["goal"]["revision"] == action["expectedRevision"]
                && array(&native["goal"]["operations"]).contains(&action["operation"])
        }
        _ => false,
    }
}

pub(super) fn request_key(id: &V) -> Option<String> {
    let key = if id.is_number() {
        format!("n:{id}")
    } else {
        format!("s:{}", id.as_str()?)
    };
    (key.encode_utf16().count() <= 256 && !key.chars().any(|c| c < ' ')).then_some(key)
}

pub(super) fn approval(grant: &Grant, event: &V) -> Option<V> {
    let p = &event["params"];
    if !key(&p["turnId"]) || !key(&p["itemId"]) {
        return None;
    }
    let command = event["method"] == "item/commandExecution/requestApproval";
    if command {
        if (!p["kind"].is_null() && p["kind"] != "command") || !same_path(grant, &p["cwd"]) {
            return None;
        }
    } else if event["method"] != "item/fileChange/requestApproval" {
        return None;
    }
    let detail = [
        &p["reason"],
        if command {
            &p["command"]
        } else {
            &p["grantRoot"]
        },
    ]
    .iter()
    .filter_map(|v| v.as_str())
    .collect::<Vec<_>>()
    .join("\n");
    let full = clean(&detail, 8192).0 == detail && json!(detail).to_string().len() <= 24576;
    let accept = command
        && !s(&p["command"]).is_empty()
        && p["networkApprovalContext"].is_null()
        && p["additionalPermissions"].is_null()
        && full;
    let offered = &p["availableDecisions"];
    let decisions = ["accept", "decline", "cancel"]
        .into_iter()
        .filter(|d| {
            (*d != "accept" || accept)
                && ((offered.is_null() && *d != "cancel") || array(offered).iter().any(|v| v == *d))
        })
        .collect::<Vec<_>>();
    if decisions.is_empty() {
        return None;
    }
    let title = if command {
        "Codex · Command"
    } else {
        "Codex · File change"
    };
    let detail = if full {
        detail
    } else {
        format!("{}…", clean(&detail, 4000).0)
    };
    Some(
        json!({"requestId":request_key(&event["id"])?,"turnId":p["turnId"],"detail":detail,"title":title,"decisions":decisions}),
    )
}
