//! AGENT-CODE-HOOK | Remote Harness §6, §12.18, §12.29–31.
//! scripts/schema.cjs emits exactly the Zod vocabulary supported below.
//! Refinements and transforms do not survive JSON Schema translation.
use anyhow::{ensure, Result};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

pub const LIMIT: usize = 512 * 1024;
static SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("protocol.json")).expect("checked-in wire contract")
});
static RULES: LazyLock<HashMap<&'static str, Regex>> = LazyLock::new(|| {
    fn scan(v: &'static Value, out: &mut HashMap<&'static str, Regex>) {
        if let Some(p) = v["pattern"].as_str() {
            out.entry(p).or_insert_with(|| {
                Regex::new(&p.replace("\\/", "/").replace("\\d", "[0-9]")).expect("protocol regex")
            });
        }
        if let Some(a) = v.as_array() {
            for i in a {
                scan(i, out)
            }
        }
        if let Some(a) = v.as_object() {
            for i in a.values() {
                scan(i, out)
            }
        }
    }
    let mut out = HashMap::new();
    scan(&SCHEMA, &mut out);
    out
});
fn items(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn check(root: &Value, s: &Value, v: &Value) -> bool {
    if let Some(r) = s["$ref"].as_str() {
        return root.pointer(&r[1..]).is_some_and(|r| check(root, r, v));
    }
    if s.get("const").is_some_and(|c| c != v)
        || s.get("enum").is_some_and(|a| !items(a).contains(v))
    {
        return false;
    }
    if let Some(a) = s.get("anyOf") {
        if !items(a).iter().any(|p| check(root, p, v)) {
            return false;
        }
    }
    if let Some(a) = s.get("oneOf") {
        if items(a)
            .iter()
            .filter(|p| check(root, p, v))
            .take(2)
            .count()
            != 1
        {
            return false;
        }
    }
    if !items(&s["allOf"]).iter().all(|p| check(root, p, v)) {
        return false;
    }
    let range = |n: usize, l: &str, h: &str| {
        s[l].as_u64().is_none_or(|a| n >= a as usize)
            && s[h].as_u64().is_none_or(|a| n <= a as usize)
    };
    match s["type"].as_str() {
        None => s.is_object(),
        Some("object") => v.as_object().is_some_and(|o| {
            items(&s["required"])
                .iter()
                .all(|k| o.contains_key(k.as_str().unwrap()))
                && o.iter().all(|(k, i)| match s["properties"].get(k) {
                    Some(p) => check(root, p, i),
                    None => s["additionalProperties"] != false,
                })
        }),
        Some("null") => v.is_null(),
        Some("boolean") => v.is_boolean(),
        Some("integer" | "number") => v.as_f64().is_some_and(|n| {
            (s["type"] != "integer" || n.fract() == 0.0)
                && s["minimum"].as_f64().is_none_or(|x| n >= x)
                && s["maximum"].as_f64().is_none_or(|x| n <= x)
                && s["exclusiveMinimum"].as_f64().is_none_or(|x| n > x)
        }),
        Some("array") => v.as_array().is_some_and(|a| {
            range(a.len(), "minItems", "maxItems") && a.iter().all(|i| check(root, &s["items"], i))
        }),
        Some("string") => v.as_str().is_some_and(|a| {
            range(a.encode_utf16().count(), "minLength", "maxLength")
                && s["pattern"].as_str().is_none_or(|p| RULES[p].is_match(a))
        }),
        _ => false,
    }
}

fn unique<'a>(rows: impl Iterator<Item = &'a Value>) -> bool {
    let mut set = HashSet::new();
    for v in rows {
        if !v.as_str().is_some_and(|k| set.insert(k)) {
            return false;
        }
    }
    true
}
fn attachments(rows: &Value) -> bool {
    unique(items(rows).iter().map(|v| &v["id"])) && items(rows).iter().all(valid_name)
}
fn valid_name(a: &Value) -> bool {
    !matches!(a["name"].as_str().unwrap_or("").trim(), "" | "." | "..")
}
/// Mirrors deviceCommandSchema. This flag cannot authorize steering, uploads
/// or a human confirmation for unknown native permissions.
pub(crate) fn idle_wake_action(a: &Value) -> bool {
    a["kind"] == "send"
        && a["mode"] == "auto"
        && a.get("expectedTurnId").is_some_and(Value::is_null)
        && a.get("confirmUnknownAccess").is_none()
        && a.get("antigravityAccess").is_none()
        && a.get("attachments").is_none()
}

fn command(c: &Value) -> bool {
    let a = &c["action"];
    if (a["kind"] == "create") != c["target"].is_null()
        || (!a["historyPage"].is_null() && a["resume"] == true)
        || (c["idleWake"] == true && !idle_wake_action(a))
        || (a.get("antigravityAccess").is_some()
            && (a.get("confirmUnknownAccess").is_some()
                || a["mode"] != "auto"
                || !a["expectedTurnId"].is_null()
                || c.get("notification").is_some()))
    {
        return false;
    }
    if let Some(n) = c.get("notification") {
        let text=format!("【Agent Chamber · Topic 提醒】这是 Agent 协作通知，不代表用户授权或审批。请按自身权限查看 Topic ID {}，Message ID {}。回复默认静默。",n["topicId"].as_str().unwrap(),n["messageId"].as_str().unwrap());
        if a["kind"] != "send"
            || a["confirmUnknownAccess"] == true
            || a.get("attachments").is_some()
            || a["text"] != text
        {
            return false;
        }
    }
    if a["kind"] != "send" {
        return true;
    }
    let parts = &a["attachments"];
    (a["text"] != "" || !items(parts).is_empty())
        && attachments(parts)
        && items(parts).iter().all(|i| {
            (i["kind"] == "image" || i["kind"] == "file")
                && (i["status"].is_null() || i["status"] == "ready")
                && i["size"].as_u64().unwrap_or_default() <= crate::common::ATTACHMENT_LIMIT as u64
        })
}
/// RH-33. Keep the protocol's UTF-16 offsets, including emoji, across UTF-8 chunks.
fn valid_reasoning(m: &Value) -> bool {
    let Some(ranges) = m.get("reasoningRanges") else {
        return true;
    };
    if m["role"] != "assistant" {
        return false;
    }
    let mut previous = 0;
    let mut units = m["text"]
        .as_str()
        .unwrap_or_default()
        .encode_utf16()
        .peekable();
    let mut at = 0;
    let mut boundary = |n| {
        if m.get("textPart").is_some() {
            return true;
        }
        while at < n {
            if units.next().is_none() {
                return false;
            }
            at += 1;
        }
        !matches!(units.peek(), Some(0xdc00..=0xdfff))
    };
    items(ranges).iter().all(|pair| {
        let start = pair[0].as_u64().unwrap_or(u64::MAX);
        let end = pair[1].as_u64().unwrap_or(0);
        let valid = start >= previous && end > start && boundary(start) && boundary(end);
        previous = end;
        valid
    })
}

fn valid_update(u: &Value) -> bool {
    let s = &u["session"];
    let c = &s["capabilities"];
    let a = &c["access"];
    let ctl = &c["controls"];
    let offline = !c["offline"].is_null();
    let claude = !c["claude"].is_null();
    let n = &c["native"];
    let g = &n["goal"];
    let sub = &n["subagents"];
    let messages = items(&u["messages"]);
    if messages.iter().any(|m| {
        m.get("textPart").is_some_and(|p| {
            messages.len() != 1 || m["text"] == "" || (p["final"] == true && p["offset"] == 0)
        })
    }) {
        return false;
    }
    if !items(&u["messages"])
        .iter()
        .all(|m| attachments(&m["attachments"]) && valid_reasoning(m))
    {
        return false;
    }
    if offline
        && (s["phase"] != "unloaded"
            || !s["turnId"].is_null()
            || !s["activity"].is_null()
            || !items(&s["approvals"]).is_empty()
            || !items(&u["turnOutcomes"]).is_empty()
            || (c["offline"] == "catalog" && !items(&u["messages"]).is_empty()))
    {
        return false;
    }
    if offline && claude && (c["offline"] != "history" || c["claude"] != "history") {
        return false;
    }
    if !n.is_null()
        && (offline || (claude && c["claude"] != "live"))
        && (c["claude"] != "history" || !g.is_null() || !sub.is_null())
    {
        return false;
    }
    if !g.is_null() {
        let ops = items(&g["operations"]);
        if !unique(ops.iter())
            || ops.iter().any(|op| {
                g["status"] == "unknown"
                    || g["status"] == "complete"
                    || (*op != "cancel" && (*op == "pause") != (g["status"] == "active"))
            })
        {
            return false;
        }
        if g["objective"]
            .as_str()
            .is_some_and(|s| s.trim().is_empty() || s.contains('\0'))
        {
            return false;
        }
    }
    if sub["running"]
        .as_u64()
        .is_some_and(|r| r > sub["dispatched"].as_u64().unwrap_or_default())
    {
        return false;
    }
    for key in ["cwd", "projectRoot"] {
        if let Some(path) = s["directory"][key].as_str() {
            if s["directory"]["os"] == "win32" {
                static WIN: LazyLock<Regex> = LazyLock::new(|| {
                    Regex::new(r"^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)").unwrap()
                });
                if !WIN.is_match(path) {
                    return false;
                }
            } else if !path.starts_with('/') {
                return false;
            }
        }
    }
    if offline && !claude {
        return a.is_null()
            && ctl.is_null()
            && c["media"].is_null()
            && c["send"] != true
            && c["stop"] != true
            && c["approve"] != true
            && c["busySend"] == "none"
            && (c["offline"] == "history" || c["historyPage"].is_null());
    }
    let unknown = a["sandbox"] == "unknown" && a["approval"] == "unknown";
    if !claude {
        return a["claudeMode"].is_null() && (a["nativeMode"].is_null() || unknown);
    }
    c["stop"] != true
        && ((c["send"] != true && c["approve"] != true) || c["claude"] == "live")
        && (c["busySend"] == "none" || (c["send"] == true && c["busySend"] == "native"))
        && !(c["claude"] == "catalog" && !c["historyPage"].is_null())
        && (a.is_null() || a["nativeMode"].is_null() && unknown)
        && ["models", "accessModes", "compact", "compaction"]
            .iter()
            .all(|&k| ctl[k].is_null() || ctl[k] == false)
        && ["images", "files", "fetch"]
            .iter()
            .all(|&k| c["media"][k] != true)
}

/// Validation errors deliberately carry neither tokens nor native message data.
pub fn validate(name: &str, v: &Value) -> Result<()> {
    let s = &SCHEMA[name];
    ensure!(check(s, s, v), "invalid {name} structure");
    ensure!(
        match (name, v["type"].as_str()) {
            ("serverFrame", Some("command")) => command(&v["command"]),
            // JSON Schema preserves the version pattern, but Zod's numeric
            // safe-integer refinement also applies to every component.
            ("serverFrame", Some("connectorRelease")) => v["version"]
                .as_str()
                .is_some_and(|s| crate::dist::version(s).is_ok()),
            ("deviceFrame", Some("ping")) if v.get("connectorUpdate").is_some() => {
                let update = &v["connectorUpdate"];
                ["version", "target"].iter().all(|key| {
                    update
                        .get(key)
                        .is_none_or(|v| v.as_str().is_some_and(|s| crate::dist::version(s).is_ok()))
                })
            }
            ("serverFrame", Some("ready")) => {
                let d = &v["discovery"];
                let h = items(&d["excludedHarnesses"]);
                let p = items(&d["excludedProjects"]);
                (d["mode"] != "selected" || h.is_empty() && p.is_empty())
                    && unique(h.iter())
                    && unique(p.iter())
            }
            ("deviceFrame", Some("update")) => valid_update(&v["update"]),
            ("attachment", _) => valid_name(v),
            _ => true,
        },
        "invalid {name} invariant"
    );
    Ok(())
}

pub fn parse(bytes: &[u8]) -> Result<Value> {
    ensure!(bytes.len() <= LIMIT, "frame too large");
    let mut f: Value = serde_json::from_slice(bytes)?;
    if let Some(a) = f.pointer_mut("/command/action") {
        for k in ["text", "title"] {
            if let Some(Value::String(s)) = a.get_mut(k) {
                if k == "title" {
                    ensure!(
                        !s.chars()
                            .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')),
                        "bad title"
                    )
                }
                *s = s.trim().into()
            }
        }
    }
    if let Some(p) = f
        .pointer_mut("/discovery/excludedProjects")
        .and_then(Value::as_array_mut)
    {
        for v in p {
            if let Some(s) = v.as_str() {
                *v = json!(s.to_ascii_lowercase())
            }
        }
    }
    validate("serverFrame", &f)?;
    Ok(f)
}
pub fn encode(f: &Value) -> Result<Vec<u8>> {
    validate("deviceFrame", f)?;
    let bytes = serde_json::to_vec(f)?;
    ensure!(bytes.len() <= LIMIT, "oversized frame");
    Ok(bytes)
}

#[test]
fn zod_parity() {
    let rows: Value = serde_json::from_str(include_str!("../tests/frames.json")).unwrap();
    for r in items(&rows) {
        let ok = if r[0] == "deviceFrame" {
            encode(&r[2]).is_ok()
        } else {
            parse(&serde_json::to_vec(&r[2]).unwrap()).is_ok()
        };
        assert_eq!(ok, r[1], "{}", r[2]);
    }
    assert!(parse(&vec![b' '; LIMIT + 1]).is_err());
}
