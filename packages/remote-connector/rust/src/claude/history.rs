//! Top-level transcript rows are the source for both live and historical tools.
//! Never replay a transcript as a hook, approval or origin receipt.
use super::*;
use files::{Identity, Range, PAGE};
use std::collections::VecDeque;

#[derive(Default)]
pub(super) struct Batch {
    pub messages: Vec<Value>,
    pub enqueued: Vec<String>,
    pub decisions: Vec<(String, Value, Value)>,
}

/// Distinct from the UI cursor. Never count an old enqueue or permission
/// decision, including events in an unread history page, as a new receipt.
pub(super) struct Receipts {
    path: PathBuf,
    id: Option<Identity>,
    offset: u64,
}
impl Receipts {
    pub fn at_end(path: &Path, expected: Option<Identity>) -> Result<Self> {
        let current = if path.try_exists()? {
            Some(files::stamp(path)?)
        } else {
            None
        };
        let id = current.map(|x| x.id);
        ensure!(expected.is_none() || expected == id, "stale receipt file");
        Ok(Self {
            path: path.to_owned(),
            id,
            offset: current.map_or(0, |x| x.len),
        })
    }
    pub fn next(&mut self, sid: &str, cwd: &Path) -> Result<Batch> {
        if self.id.is_none() && !self.path.try_exists()? {
            return Ok(Batch::default());
        }
        let page = files::read(&self.path, sid, Range::Forward(self.offset), PAGE)?;
        ensure!(
            self.id.is_none_or(|id| id == page.id),
            "changed receipt source"
        );
        self.id = Some(page.id);
        self.offset = page.next;
        Ok(Timeline::default().consume(page.rows, cwd))
    }
}

fn visible(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.to_owned();
    }
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|b| match s(b, "type") {
            "text" => b["text"].as_str(),
            "image" => Some("〔图片 · 在电脑端查看〕"),
            "document" => Some("〔文件 · 在电脑端查看〕"),
            _ => None,
        })
        .filter(|v| !v.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn peer<'a>(text: &'a str, queued: Option<&'a str>) -> &'a str {
    if let Some(q) = queued.filter(|q| !q.is_empty() && text.contains(*q)) {
        return q;
    }
    text.strip_prefix("Another Claude session sent a message:\n")
        .and_then(|x| x.split("\n\nThis came from another Claude session").next())
        .unwrap_or(text)
}

pub(super) fn permission(v: &Value) -> Option<String> {
    let mode = v.as_str()?;
    matches!(
        mode,
        "default" | "auto" | "plan" | "acceptEdits" | "dontAsk" | "bypassPermissions"
    )
    .then(|| mode.into())
}

/// Claude can put several calls and visible text in a single transcript row.
/// Keep the native UUID on the old winning block, and give siblings stable keys.
fn block_id(id: &str, index: usize, primary: bool) -> String {
    if primary {
        id.to_owned()
    } else {
        format!("{id}:block:{index}")
    }
}

fn tool_label(name: &str) -> &'static str {
    match name {
        "Bash" | "PowerShell" => "Command",
        "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => "File change",
        n if n.starts_with("mcp__") => "MCP tool",
        _ => "Tool",
    }
}

/// Keep the native string/array distinction, without embedding binary media,
/// internal reasoning or the enclosing provider response.
fn output(content: &Value) -> Value {
    match content {
        Value::Array(parts) => Value::Array(
            parts
                .iter()
                .filter_map(|p| match s(p, "type") {
                    "text" => Some(json!({"type":"text", "text":p["text"]})),
                    "image" | "document" => Some(json!({"type":p["type"]})),
                    "tool_reference" => {
                        Some(json!({"type":"tool_reference","tool_name":p["tool_name"]}))
                    }
                    _ => None,
                })
                .collect(),
        ),
        Value::String(_) => content.clone(),
        _ => Value::Null,
    }
}

struct Stream {
    message: String,
    index: i64,
    row: Value,
}
#[derive(Default)]
pub(super) struct Timeline {
    pub prompt: Option<String>,
    pub mode: Option<String>,
    pub controls: Value,
    request: Option<String>,
    ordered: i64,
    child_calls: VecDeque<String>,
    queue: VecDeque<(i64, String)>,
    partial: Option<Stream>,
    finished: Option<String>,
    pub missing: Option<String>,
}

impl Timeline {
    pub fn interrupt(&mut self) -> Option<Value> {
        let mut row = self.partial.take()?.row;
        row["status"] = json!("interrupted");
        Some(row)
    }
    pub fn partial(&self) -> Option<Value> {
        Some(self.partial.as_ref()?.row.clone())
    }
    pub fn display(&mut self, x: &Value) -> Option<Value> {
        let request = self.request.as_ref()?;
        if self.finished.as_ref() == Some(request) {
            return None;
        }
        let delta = x["delta"].as_str()?;
        let index = x["index"].as_i64()?;
        let id = identifier(s(x, "message"))?;
        if index == 0 {
            self.partial = Some(Stream {
                message: id.to_owned(),
                index: -1,
                row: json!({
                    "messageId":format!("reply:{request}"),"turnId":self.prompt,"role":"assistant","text":"","at":now(),"status":"streaming"
                }),
            });
        }
        let Some(live) = self
            .partial
            .as_mut()
            .filter(|p| p.message == id && p.index + 1 == index)
        else {
            self.missing = Some(request.clone());
            return None;
        };
        live.index = index;
        if let Value::String(text) = &mut live.row["text"] {
            text.push_str(delta);
        }
        if x["final"] == true {
            let mut row = self.partial.take()?.row;
            row["status"] = json!("completed");
            return Some(row);
        }
        Some(live.row.clone())
    }

    pub fn consume(&mut self, rows: Vec<Value>, cwd: &Path) -> Batch {
        let mut out = Batch::default();
        for r in rows {
            if r["cwd"]
                .as_str()
                .is_some_and(|d| !files::same(Path::new(d), cwd))
            {
                continue;
            }
            let kind = s(&r, "type");
            if kind == "permission-mode" {
                self.mode = permission(&r["permissionMode"]);
                continue;
            }
            let Some(ts) = time_ms(&r["timestamp"]) else {
                continue;
            };
            if kind == "api-request" {
                if r["querySource"] == "repl_main_thread" {
                    self.request = identifier(s(&r, "id")).map(str::to_owned)
                }
                continue;
            }
            if kind == "queue-operation" {
                if r["operation"] == "enqueue" {
                    if let Some(content) = r["content"].as_str() {
                        out.enqueued.push(content.to_owned());
                        if content.encode_utf16().count() <= 16000 {
                            self.queue.push_back((ts, content.to_owned()));
                            if self.queue.len() > 64 {
                                self.queue.pop_front();
                            }
                        }
                    }
                }
                continue;
            }
            let Some(id) = identifier(s(&r, "uuid")) else {
                continue;
            };
            let at = iso(ts);
            let mut add = |mid: &str,
                           turn: &Option<String>,
                           role: &str,
                           body: &str,
                           failed: bool| {
                if body.is_empty() {
                    return;
                }
                self.ordered = self.ordered.max(ts);
                let mut row = json!({"messageId":mid,"turnId":turn,"role":role,"at":at,"status":if failed{"failed"}else{"completed"}});
                row["text"] = json!(body);
                if self.ordered > ts {
                    row["historyOrderAt"] = json!(iso(self.ordered));
                }
                out.messages.push(row);
            };
            let a = &r["attachment"];
            if kind == "attachment"
                && a["type"] == "queued_command"
                && a["origin"]["kind"] == "peer"
            {
                add(id, &self.prompt, "user", s(a, "prompt"), false);
                continue;
            }
            let msg = &r["message"];
            let blocks = msg["content"].as_array().into_iter().flatten();
            if kind == "user" && msg["role"] == "user" {
                let origin = &r["origin"];
                let from_peer = origin["kind"] == "peer";
                if (r["isMeta"] == true && !from_peer) || r["isCompactSummary"] == true {
                    continue;
                }
                let body = visible(&msg["content"]);
                if origin["kind"] == "task-notification" {
                    let tool = body
                        .split_once("<tool-use-id>")
                        .and_then(|(_, x)| x.split_once("</tool-use-id>"))
                        .map(|(id, _)| id);
                    if tool.is_some_and(|t| self.child_calls.iter().any(|x| x == t))
                        || (origin["producer"] == "session-task"
                            && (body.contains("<subagent_tokens>")
                                || body.contains("<summary>Agent \"")))
                    {
                        continue;
                    }
                }
                let results = blocks
                    .clone()
                    .filter(|b| b["type"] == "tool_result")
                    .count();
                let mut remaining = results;
                for (index, b) in blocks.enumerate() {
                    let Some(tool) = b["tool_use_id"]
                        .as_str()
                        .filter(|_| b["type"] == "tool_result")
                    else {
                        continue;
                    };
                    let decision = &r["permissionDecision"];
                    out.decisions.push((
                        tool.to_owned(),
                        decision["decision"].clone(),
                        decision["source"].clone(),
                    ));
                    remaining -= 1;
                    // The row-level native result is only attributable when
                    // there is a single tool_result on this line.
                    let result = if results == 1 {
                        &r["toolUseResult"]
                    } else {
                        &Value::Null
                    };
                    let error = if b["error"].is_null() {
                        &result["error"]
                    } else {
                        &b["error"]
                    };
                    let failed = b["is_error"] == true
                        || result["isError"] == true
                        || !error.is_null()
                        || result["exitCode"].as_i64().is_some_and(|code| code != 0);
                    let text = common::tool_text(
                        "Tool",
                        if failed { "failed" } else { "completed" },
                        json!({"phase":"result","callId":tool, "output":output(&b["content"]),
                            "error":error,"is_error":b["is_error"],"stdout":result["stdout"],
                            "stderr":result["stderr"],"exitCode":result["exitCode"],
                            "changes":result["structuredPatch"],"diff":result["diff"]}),
                    );
                    add(
                        &block_id(id, index, body.is_empty() && remaining == 0),
                        &self.prompt,
                        "tool",
                        &text,
                        failed,
                    );
                }
                if !body.is_empty() {
                    self.prompt = Some(identifier(s(&r, "promptId")).unwrap_or(id).to_owned());
                    self.request = None;
                    self.mode = permission(&r["permissionMode"]);
                    let queued = r["sentAtMs"]
                        .as_i64()
                        .and_then(|n| self.queue.iter().rev().find(|(at, _)| *at == n))
                        .map(|(_, text)| text.as_str());
                    add(
                        id,
                        &self.prompt,
                        "user",
                        if from_peer {
                            peer(&body, queued)
                        } else {
                            &body
                        },
                        false,
                    );
                }
                continue;
            }
            if kind != "assistant" || msg["role"] != "assistant" {
                continue;
            }
            let body = visible(&msg["content"]);
            let mut remaining = blocks.clone().filter(|b| b["type"] == "tool_use").count();
            if !body.is_empty() {
                let mid = if let Some(reference) = identifier(s(&r, "requestRef")) {
                    let mid = format!("reply:{reference}");
                    if self
                        .partial
                        .as_ref()
                        .is_some_and(|x| x.row["messageId"] == mid)
                    {
                        self.partial = None;
                    }
                    if self.missing.as_deref() == Some(reference) {
                        self.missing = None;
                    }
                    self.finished = Some(reference.into());
                    mid
                } else if remaining > 0 {
                    format!("{id}:text")
                } else {
                    id.into()
                };
                add(
                    &mid,
                    &self.prompt,
                    "assistant",
                    &body,
                    r["isApiErrorMessage"] == true,
                );
            }
            for (index, b) in blocks.enumerate() {
                if b["type"] != "tool_use" {
                    continue;
                }
                remaining -= 1;
                let name = s(b, "name");
                // Child notifications are separate synthetic control messages.
                // The result in the parent transcript remains visible.
                if matches!(name, "Agent" | "Task") && b["id"].is_string() {
                    self.child_calls.push_back(s(b, "id").into());
                    if self.child_calls.len() > 256 {
                        self.child_calls.pop_front();
                    }
                }
                let text = common::tool_text(
                    tool_label(name),
                    "completed",
                    json!({"phase":"call","callId":b["id"],"name":b["name"],"input":b["input"]}),
                );
                add(
                    &block_id(id, index, remaining == 0),
                    &self.prompt,
                    "tool",
                    &text,
                    false,
                );
            }
            if let Some(model) =
                label(&r["requestedModel"], 256).or_else(|| label(&msg["model"], 256))
            {
                let mut controls = json!({"model":model,"source":"last"});
                if let Some(effort) =
                    label(&r["perTurnEffort"], 256).or_else(|| label(&r["effort"], 256))
                {
                    controls["effort"] = json!(effort);
                }
                let used = [
                    "input_tokens",
                    "cache_read_input_tokens",
                    "cache_creation_input_tokens",
                    "output_tokens",
                ]
                .iter()
                .filter_map(|k| msg["usage"][*k].as_u64())
                .filter(|&n| n <= MAX_SAFE)
                .sum::<u64>();
                if used > 0 && used <= MAX_SAFE {
                    controls["usage"] = json!({"used":used,"at":at});
                }
                self.controls = controls;
            }
        }
        out
    }
}
