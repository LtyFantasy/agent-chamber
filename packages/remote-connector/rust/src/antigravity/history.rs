//! AGENT-CODE-HOOK | Remote Harness §2.3, §3.6, §12.11, §12.29, §12.46.
//! Antigravity Desktop transcript_full.jsonl: project visible steps only.
//! Preserve step identities across refreshes. Never infer turns or pair tools by proximity.
use crate::common;
use anyhow::{bail, ensure, Context, Result};
use chrono::{DateTime, Datelike, Utc};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
struct Step {
    step_index: usize,
    created_at: DateTime<Utc>,
    source: String,
    #[serde(rename = "type")]
    kind: String,
    status: String,
    content: Option<String>,
    tool_calls: Option<Vec<Call>>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct Call {
    name: String,
    #[serde(default)]
    args: Value,
}

/// A prompt can quote the complete envelope. Strip exactly one framing newline
/// from each end and discard all metadata, including subsequent settings blocks.
fn request(raw: &str) -> Option<&str> {
    let (body, metadata) = raw
        .strip_prefix("<USER_REQUEST>\n")?
        .rsplit_once("\n</USER_REQUEST>\n<ADDITIONAL_METADATA>")?;
    metadata.contains("</ADDITIONAL_METADATA>").then_some(body)
}

/// Only a complete, terminal planner response with no outstanding calls can
/// corroborate IDLE/0. The full parser separately validates all prior steps.
pub(super) fn settled(bytes: &[u8]) -> Option<u64> {
    let line = bytes
        .strip_suffix(b"\n")
        .unwrap_or(bytes)
        .rsplit(|&b| b == b'\n')
        .next()?;
    let last: Step = serde_json::from_slice(line).ok()?;
    (last.source == "MODEL"
        && last.kind == "PLANNER_RESPONSE"
        && matches!(last.status.as_str(), "DONE" | "CANCELED" | "ERROR")
        && last.tool_calls.is_none_or(|a| a.is_empty()))
    .then_some(last.step_index as u64 + 1)
}

/// The caller verifies the file and session, then orders and pages the full
/// messages. Long text is split later by the journal, never into extra steps.
pub(super) fn parse(native_id: &str, bytes: &[u8]) -> Result<Vec<Value>> {
    let mut messages = Vec::new();
    for (index, line) in bytes.split_inclusive(|b| *b == b'\n').enumerate() {
        let step = match serde_json::from_slice::<Step>(line) {
            Ok(step) => step,
            // A concurrent append may end even in the middle of a UTF-8 scalar.
            Err(e) if !line.ends_with(b"\n") && e.is_eof() => break,
            Err(_) => bail!("invalid Antigravity step {index}"),
        };
        ensure!(
            step.step_index == index,
            "discontinuous Antigravity history"
        );
        let at = step.created_at;
        ensure!(
            (1..=9999).contains(&at.year()) && at.timestamp_subsec_nanos() < 1_000_000_000,
            "invalid Antigravity timestamp"
        );
        let status = match step.status.as_str() {
            "DONE" => "completed",
            "CANCELED" => "interrupted",
            "ERROR" => "failed",
            "RUNNING" => "streaming",
            _ => bail!("unknown Antigravity status at step {index}"),
        };
        let mut emit = |part: &str, role: &str, text: &str| {
            messages.push(json!({
                "messageId": format!("ag:{native_id}:{index}:{part}"),
                "turnId": null, "role": role, "text": text, "at": at, "status": status
            }));
        };
        match (step.source.as_str(), step.kind.as_str()) {
            ("USER_EXPLICIT", "USER_INPUT") => {
                let text = step
                    .content
                    .as_deref()
                    .and_then(request)
                    .context("invalid Antigravity user envelope")?;
                emit("user", "user", text);
            }
            ("MODEL", "PLANNER_RESPONSE") => {
                let text = step.content.as_deref().unwrap_or_default();
                let calls = step.tool_calls.unwrap_or_default();
                if !text.is_empty()
                    || (calls.is_empty() && matches!(status, "interrupted" | "failed"))
                {
                    emit("reply", "assistant", text);
                }
                for (i, call) in calls.into_iter().enumerate() {
                    ensure!(!call.name.is_empty(), "missing Antigravity tool name");
                    let fields = json!({"phase":"call", "name":call.name, "input":call.args});
                    emit(
                        &format!("call:{i}"),
                        "tool",
                        &common::tool_text("Tool", status, fields),
                    );
                }
            }
            ("MODEL", "GENERIC") => {
                let fields = json!({"phase":"result", "output":step.content, "error":step.error});
                emit("result", "tool", &common::tool_text("Tool", status, fields));
            }
            // System wakes, settings and private model events have no chat role.
            _ => {}
        }
    }
    Ok(messages)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(index: usize, source: &str, kind: &str, content: &str) -> Value {
        json!({
            "step_index":index, "created_at":"2026-12-29T02:45:17Z", "source":source,
            "type":kind, "status":"DONE", "content":content, "reasoning":"private"
        })
    }

    fn log(rows: &[Value]) -> String {
        rows.iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\r\n")
    }

    fn fields(message: &Value) -> Value {
        let (header, body) = message["text"].as_str().unwrap().split_once('\n').unwrap();
        assert_eq!(
            header,
            format!("Tool · {}", message["status"].as_str().unwrap())
        );
        serde_json::from_str(body).unwrap()
    }

    #[test]
    fn preserves_nested_prompts_paths_repeats_and_cancelled_drafts() -> Result<()> {
        let body = format!(
            " \n<USER_REQUEST>\n{}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>quoted</ADDITIONAL_METADATA>\nAttached file \"a.txt\" (text/plain, 2 bytes): C:\\a.txt\r\n  \n",
            "文".repeat(6088)
        );
        let wrapped = format!(
            "<USER_REQUEST>\n{body}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nprivate\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>private</USER_SETTINGS_CHANGE>"
        );
        let mut draft = step(3, "MODEL", "PLANNER_RESPONSE", " 草稿\n");
        draft["status"] = json!("CANCELED");
        let data = log(&[
            step(0, "USER_EXPLICIT", "USER_INPUT", &wrapped),
            step(1, "SYSTEM", "SYSTEM_MESSAGE", &wrapped),
            step(2, "USER_EXPLICIT", "USER_INPUT", &wrapped),
            draft,
            step(4, "MODEL", "PLANNER_RESPONSE", " 草稿\n"),
        ]);
        let rows = parse("a", data.as_bytes())?;
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0]["text"], body);
        assert_eq!(rows[1]["text"], body);
        assert!(rows[0].get("attachments").is_none());
        assert_ne!(rows[0]["messageId"], rows[1]["messageId"]);
        assert_eq!(rows[2]["status"], "interrupted");
        assert_eq!(rows[2]["text"], " 草稿\n");
        assert_eq!(rows[3]["status"], "completed");
        assert!(rows
            .iter()
            .all(|r| r["turnId"].is_null() && r["at"] == "2026-12-29T02:45:17Z"));
        assert!(!json!(rows).to_string().contains("private"));
        assert_eq!(rows, parse("a", data.as_bytes())?);
        assert_ne!(
            rows[0]["messageId"],
            parse("b", data.as_bytes())?[0]["messageId"]
        );
        Ok(())
    }

    #[test]
    fn preserves_multiple_calls_and_independent_result_steps() -> Result<()> {
        let mut calls = step(0, "MODEL", "PLANNER_RESPONSE", "");
        calls.as_object_mut().unwrap().remove("content");
        let call = json!({"name":"read_file","args":{"Path":"A.txt"},"reasoning":"private"});
        calls["tool_calls"] = json!([call, call]);
        let mut error = step(1, "MODEL", "GENERIC", " output \n");
        error["status"] = json!("ERROR");
        error["error"] = json!(" failure \n");
        let mut running = step(2, "MODEL", "GENERIC", "");
        running["status"] = json!("RUNNING");
        let rows = parse("a", log(&[calls, error, running]).as_bytes())?;
        assert_eq!(rows.len(), 4);
        assert!(rows.iter().all(|m| m["role"] == "tool"));
        assert_ne!(rows[0]["messageId"], rows[1]["messageId"]);
        assert_eq!(
            fields(&rows[0]),
            json!({"phase":"call","name":"read_file","input":{"Path":"A.txt"}})
        );
        assert_eq!(rows[2]["status"], "failed");
        assert_eq!(
            fields(&rows[2]),
            json!({"phase":"result","output":" output \n","error":" failure \n"})
        );
        assert_eq!(rows[3]["status"], "streaming");
        assert_eq!(fields(&rows[3])["output"], "");
        Ok(())
    }

    #[test]
    fn defers_only_incomplete_tail_and_rejects_broken_history() -> Result<()> {
        let first = step(0, "MODEL", "PLANNER_RESPONSE", "a");
        let data = log(&[first.clone(), step(1, "MODEL", "PLANNER_RESPONSE", "尾")]);
        let cut = data.find('尾').unwrap() + 1;
        assert_eq!(parse("s", &data.as_bytes()[..cut])?.len(), 1);
        assert_eq!(parse("s", data.as_bytes())?.len(), 2);
        let mut damaged = data.as_bytes()[..cut].to_owned();
        damaged.push(b'\n');
        assert!(parse("s", &damaged).is_err());
        assert!(parse("s", log(&[first.clone(), first]).as_bytes()).is_err());
        let broken = step(0, "USER_EXPLICIT", "USER_INPUT", "<USER_REQUEST>\nprivate");
        assert!(parse("s", broken.to_string().as_bytes()).is_err());
        Ok(())
    }
}
