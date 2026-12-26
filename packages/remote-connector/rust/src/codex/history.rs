//! Cursor capabilities are local to one subscription. Never send a native
//! cursor to the browser, or consume it before the whole batch validates.
use super::*;
use std::collections::VecDeque;

#[derive(Clone, Default)]
pub(super) struct Page {
    pub token: String,
    heads: VecDeque<V>,
    turns: Option<String>,
    items: Option<String>,
}
pub(super) fn head() -> V {
    json!({"limit":8,"sortDirection":"desc","itemsView":"notLoaded"})
}

fn cursor(value: &V, old: &Option<String>) -> Result<Option<String>> {
    if value.is_null() {
        return Ok(None);
    }
    let cursor = value
        .as_str()
        .filter(|x| !x.is_empty() && Some(*x) != old.as_deref())
        .context("bad cursor")?;
    Ok(Some(cursor.to_owned()))
}

fn heads(page: &V) -> Result<VecDeque<V>> {
    let data = page["data"]
        .as_array()
        .filter(|a| a.len() <= 8)
        .context("invalid page")?;
    let mut seen = HashSet::new();
    let mut out = VecDeque::new();
    for t in data {
        ensure!(
            key(&t["id"]) && key(&t["status"]) && seen.insert(s(&t["id"])),
            "invalid turn header"
        );
        out.push_back(
            json!({"id":t["id"],"startedAt":t["startedAt"],"status":t["status"],"items":[]}),
        );
    }
    Ok(out)
}

// Some app-server versions may still defer outputs despite an inline request.
// Resolve only listed items during the authorized history read. Snapshot-only
// readers cannot ask the device later. Keep the original deferred marker on
// errors or mismatched replies so the UI can still offer a command fetch.
async fn fill_deferred(rpc: &Rpc, id: &str, turn: &V, rows: &mut [V]) {
    let ids: Vec<_> = rows
        .iter()
        .filter(|r| {
            r["outputDeferred"] == true
                && matches!(s(&r["item"]["type"]), "commandExecution" | "mcpToolCall")
        })
        .map(|r| r["item"]["id"].clone())
        .collect();
    if ids.is_empty() {
        return;
    }
    let params = json!({"threadId":id,"turnId":turn,"itemIds":ids,"deferImages":true});
    let Ok(reply) = rpc.call("thread/items/read", params).await else {
        return;
    };
    for row in rows.iter_mut().filter(|r| r["outputDeferred"] == true) {
        let item = &mut row["item"];
        let Some(full) = array(&reply["data"]).iter().find(|r| {
            r["turnId"] == *turn
                && r["item"]["id"] == item["id"]
                && r["item"]["type"] == item["type"]
                && r["outputDeferred"] != true
        }) else {
            continue;
        };
        let fields: &[&str] = match s(&item["type"]) {
            "commandExecution" => &["aggregatedOutput"],
            "mcpToolCall" => &["result", "error"],
            _ => continue,
        };
        let mut found = false;
        for &key in fields {
            if !full["item"][key].is_null() {
                item[key] = full["item"][key].clone();
                found = true;
            }
        }
        if found {
            row["outputDeferred"] = json!(false);
        }
    }
}

pub(super) async fn batch(
    rpc: &Rpc,
    id: &str,
    source: &V,
    prior: Option<Page>,
    valid: impl Fn() -> bool,
) -> Result<(Vec<V>, Option<Page>)> {
    let mut need = prior.is_none() && source["initialTurnsPage"].is_null();
    let mut p = if let Some(p) = prior {
        p
    } else if need {
        Page {
            turns: cursor(&source["turnsBackwardsCursor"], &None)?,
            ..Page::default()
        }
    } else {
        let seed = &source["initialTurnsPage"];
        Page {
            heads: heads(seed)?,
            turns: cursor(&seed["nextCursor"], &None)?,
            ..Page::default()
        }
    };
    let mut seen = HashSet::new();
    let mut output = Vec::<V>::new();
    let mut bytes = 0;
    for _ in 0..6 {
        if bytes >= 4 << 20 {
            break;
        }
        ensure!(valid(), "stale page");
        let Some(first) = p.heads.front() else {
            if !need && p.turns.is_none() {
                break;
            }
            let mut params = head();
            params["threadId"] = json!(id);
            params["deferImages"] = json!(true);
            if let Some(c) = &p.turns {
                params["cursor"] = json!(c);
            }
            let page = rpc
                .call("thread/turns/list", params)
                .await
                .map_err(history_error)?;
            p.heads = heads(&page)?;
            p.turns = cursor(&page["nextCursor"], &p.turns)?;
            need = false;
            ensure!(!p.heads.is_empty() || p.turns.is_none(), "empty page");
            continue;
        };
        ensure!(
            seen.insert((s(&first["id"]).to_owned(), p.items.clone())),
            "cursor cycle"
        );
        let mut params = json!({"threadId":id,"turnId":first["id"],"sortDirection":"desc","limit":16,
            "deferImages":true,"deferOutput":{"commandExecution":false,"mcpToolCall":false}});
        if let Some(c) = &p.items {
            params["cursor"] = json!(c);
        }
        let mut page = rpc
            .call("thread/items/list", params)
            .await
            .map_err(history_error)?;
        p.items = cursor(&page["nextCursor"], &p.items)?;
        let rows = page["data"]
            .as_array_mut()
            .filter(|a| a.len() <= 16)
            .context("invalid items")?;
        ensure!(!rows.is_empty() || p.items.is_none(), "empty item page");
        if output.last().is_none_or(|t| t["id"] != first["id"]) {
            output.push(first.clone());
        }
        let items = output.last_mut().unwrap()["items"].as_array_mut().unwrap();
        ensure!(
            rows.iter()
                .all(|r| r["turnId"] == first["id"] && key(&r["item"]["id"])),
            "foreign item"
        );
        ensure!(valid(), "expired");
        fill_deferred(rpc, id, &first["id"], rows).await;
        for row in rows {
            let mut item = row["item"].take();
            for field in ["startedAtMs", "completedAtMs", "outputDeferred"] {
                if row.get(field).is_some() && (field != "startedAtMs" || !row[field].is_null()) {
                    item[field] = row[field].take();
                }
            }
            bytes += item.to_string().len() + 1;
            if matches!(
                s(&item["type"]),
                "agentMessage"
                    | "userMessage"
                    | "imageGeneration"
                    | "plan"
                    | "commandExecution"
                    | "fileChange"
                    | "mcpToolCall"
                    | "functionCallOutput"
                    | "dynamicToolCall"
                    | "collabAgentToolCall"
                    | "webSearch"
                    | "imageView"
            ) {
                items.push(item);
            }
        }
        if p.items.is_none() {
            p.heads.pop_front();
        }
    }
    ensure!(valid(), "expired");
    output.reverse();
    for turn in &mut output {
        turn["items"].as_array_mut().unwrap().reverse();
    }
    p.token = uid();
    let more = !p.heads.is_empty() || p.turns.is_some();
    Ok((output, more.then_some(p)))
}
fn history_error(f: Failure) -> anyhow::Error {
    anyhow::anyhow!(if matches!(f, Failure::TooLarge) {
        "history_too_large"
    } else {
        "history_unavailable"
    })
}
