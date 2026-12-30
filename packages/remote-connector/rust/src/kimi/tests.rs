use super::*;
use projection::Projection;

#[test]
fn only_explicit_idle_kap_sessions_without_pending_input_are_candidates() {
    let mut row = json!({"activity":"idle","pending_interaction":"none","archived":false});
    assert!(idle_in_kap(&row));
    for (key, value) in [
        ("activity", json!("turn")),
        ("pending_interaction", json!("approval")),
        ("pending_interaction", V::Null),
        ("archived", json!(true)),
        ("archived", V::Null),
    ] {
        let old = std::mem::replace(&mut row[key], value);
        assert!(!idle_in_kap(&row));
        row[key] = old;
    }
}

#[test]
fn shared_index_registers_only_the_session_owner() {
    assert_eq!(local_owner(true, true, "", None, false), Some(DESKTOP));
    assert_eq!(local_owner(true, true, "cli/web", None, false), Some(WEB));
    assert_eq!(local_owner(false, true, "desktop", None, false), Some(WEB));
    assert_eq!(local_owner(false, true, "", None, true), None);
    assert_eq!(
        local_owner(true, true, "desktop", Some(WEB), false),
        Some(WEB)
    );
    assert_eq!(local_owner(true, false, "", Some(WEB), false), None);
    assert_eq!(local_owner(true, true, "", Some(""), false), None);
}

const AT: &str = "2026-12-20T12:56:53.456Z";
fn projection(status: &str) -> Projection {
    let mut p = Projection::new(
        json!({"nativeId":"s","workspaceId":"w","installationId":"i","runtimeId":"r","updatedAt":AT,"title":"Example","directory":{"origin":false}}),
    );
    p.ingest(&json!({"type":"agent","status":status,"model":"flash","permission_mode":"manual","thinking":"off","profile_revision":10,"compacting":false,"event_created_at":AT}));
    p
}
fn snapshot(items: V) -> V {
    json!({"type":"turns","turns":[{"turn_id":"t","ordinal":0,"kind":"agent","started_at":AT,"status":"running","items":items}]})
}
fn detail(activity: &str, pending: &str) -> V {
    json!({"id":"s","activity":activity,"pending_interaction":pending,"title":"Example"})
}

#[test]
fn idle_requires_consistent_sources_and_current_usage() {
    let mut p = projection("idle");
    let empty = json!({"items":[]});
    p.ingest(&json!({"type":"turns","turns":[]}));
    assert_eq!(p.state["phase"], "unknown");
    p.reconcile(&detail("idle", "none"), &empty);
    assert_eq!(p.state["phase"], "idle");
    p.ingest(&json!({"type":"context","context_tokens":17,"event_created_at":AT}));
    assert_eq!(p.controls["usage"]["used"], 17);
    p.ingest(&json!({"type":"agent","status":"idle","profile_revision":11,"permission_mode":"auto","model":"other","compacting":false,"event_created_at":"2026-12-20T12:57:00Z"}));
    p.ingest(&json!({"type":"agent","status":"idle","profile_revision":10,"permission_mode":"yolo","model":"old","compacting":false}));
    p.ingest(&json!({"type":"context","context_tokens":22,"event_created_at":AT}));
    assert!(p.controls["usage"].is_null());
    assert_eq!(p.state["capabilities"]["access"]["nativeMode"], "auto");
    p.ingest(&json!({"type":"queue","inputs":[{}]}));
    p.reconcile(&detail("idle", "none"), &empty);
    assert_eq!(p.state["phase"], "unknown");
    p.ingest(&json!({"type":"queue","inputs":[]}));
    p.ingest(&json!({"type":"turns","turns":[{"invalid":true}]}));
    p.reconcile(&detail("idle", "none"), &empty);
    assert_eq!(p.state["capabilities"]["send"], false);
}
#[test]
fn kap_reasoning_uses_one_item_across_deltas_snapshots_and_completion() {
    let mut p = projection("running");
    p.ingest(&snapshot(json!([])));
    let reasoning = |body: &str| {
        json!({
            "item_id":"step:2","type":"reasoning","text":body,"status":"running",
            "started_at":AT,"signature":"private","media":[{"kind":"image","file_id":"private"}]
        })
    };
    let start = p.ingest(&json!({"type":"item.started","turn_id":"t","item":reasoning("")}));
    assert!(start[0]["messages"][0].get("reasoningRanges").is_none());
    let delta = |body: &str| json!({"type":"item.delta","field":"text","item_id":"step:2","turn_id":"t","delta":body});
    let live = p.ingest(&delta("读"));
    assert_eq!(live[0]["messages"][0]["reasoningRanges"], json!([[0, 1]]));
    let snap = p.ingest(&snapshot(json!([reasoning("读🌍")])));
    assert_eq!(snap[0]["messages"][0]["reasoningRanges"], json!([[0, 3]]));
    assert!(p.ingest(&delta("🌍")).is_empty());
    let update = p.ingest(
        &json!({"type":"item.updated","turn_id":"t","item_id":"step:2","set":{"text":"读🌍。"}}),
    );
    assert_eq!(update[0]["messages"][0]["reasoningRanges"], json!([[0, 4]]));
    let mut end = reasoning("读🌍。");
    end["status"] = json!("ended");
    end["outcome"] = json!("completed");
    end["duration_ms"] = json!(50);
    let frames = p.ingest(&json!({"type":"item.ended","turn_id":"t","item":end}));
    let row = &frames[0]["messages"][0];
    assert_eq!(row["messageId"], "t:step:2");
    assert_eq!(row["role"], "assistant");
    assert_eq!(row["status"], "completed");
    assert_eq!(row["text"], "读🌍。");
    assert_eq!(row["at"], AT);
    assert_eq!(row["reasoningRanges"], json!([[0, 4]]));
    assert!(row.get("attachments").is_none());
    assert!(!json!(frames).to_string().contains("private"));
    assert!(p.ingest(&delta("late")).is_empty());
    let mut reconnect = projection("running");
    let replay = reconnect.ingest(&snapshot(json!([
        {"type":"reasoning","item_id":"missing","text":"private","status":"running"},
        {"type":"reasoning","item_id":"hidden","text":"private","status":"running","hidden":true,"started_at":AT},
        end
    ])));
    assert_eq!(replay[0]["messages"], json!([row]));
}

#[test]
fn snapshot_ahead_of_deltas_and_final_outcomes() {
    let mut p = projection("running");
    let assistant = |body: &str| json!({"item_id":"a","type":"assistant_message","status":"running","text":body});
    p.ingest(&snapshot(json!([assistant("one ")])));
    p.reconcile(&detail("turn", "none"), &json!({"items":[]}));
    assert_eq!(p.state["phase"], "active");
    p.ingest(&snapshot(json!([assistant("one two ")])));
    let delta =
        json!({"type":"item.delta","turn_id":"t","item_id":"a","field":"text","delta":"two "});
    assert!(p.ingest(&delta).is_empty());
    assert_eq!(p.ingest(&delta)[0]["messages"][0]["text"], "one two two ");
    let mut child = delta.clone();
    child["agent_id"] = json!("child");
    assert!(p.ingest(&child).is_empty());
    let mut end = assistant("one two two ");
    end["status"] = json!("ended");
    end["outcome"] = json!("completed");
    p.ingest(&json!({"type":"item.ended","turn_id":"t","item":end}));
    assert!(p.ingest(&delta).is_empty());
    let event = json!({"type":"turn.ended","turn":{"turn_id":"t","ordinal":0,"kind":"agent","started_at":AT,"status":"ended","outcome":"interrupted"}});
    assert_eq!(
        p.ingest(&event)[0]["turnOutcomes"][0]["status"],
        "interrupted"
    );
    assert_eq!(p.state["phase"], "unknown");
    assert!(p.ingest(&event).is_empty());
}
#[test]
fn kap_completed_opener_then_failed_turn_survives_snapshot_only_reconnect() {
    let mut p = projection("running");
    let mut history = snapshot(json!([]));
    p.ingest(&history);
    let opener = json!({"type":"user_message","item_id":"u","status":"ended","outcome":"completed",
        "origin":{"kind":"user"},"placement":"opener","prompt_ids":["p"],"text":"hello"});
    let event =
        json!({"session_id":"s","agent_id":"main","type":"item.ended","turn_id":"t","item":opener});
    let opened = p.ingest(&event);
    assert_eq!(opened[0]["messages"][0]["status"], "completed");
    assert!(opened[0].get("turnOutcomes").is_none());
    assert!(p.ingest(&event).is_empty());

    // KAP acknowledges the input separately from the main turn's outcome.
    let turn = &mut history["turns"][0];
    turn["items"] = json!([opener]);
    turn["status"] = json!("ended");
    turn["outcome"] = json!("failed");
    let failed = json!({"type":"turn.ended","session_id":"s","agent_id":"main","turn":turn});
    let expected = json!([{"turnId":"t","status":"failed"}]);
    assert_eq!(p.ingest(&failed)[0]["turnOutcomes"], expected);
    assert!(p.ingest(&failed).is_empty());
    assert!(p.ingest(&history).is_empty());

    // A fresh online subscription may have missed both live events.
    let mut reconnected = projection("idle");
    let replay = reconnected.ingest(&history);
    assert_eq!(replay[0]["turnOutcomes"], expected);
    assert_eq!(replay[0]["messages"], opened[0]["messages"]);
    assert_eq!(reconnected.state["phase"], "unknown");
    assert!(reconnected.ingest(&history).is_empty());
    assert!(reconnected.ingest(&failed).is_empty());
    reconnected.reconcile(&detail("idle", "none"), &json!({"items":[]}));
    assert_eq!(reconnected.state["phase"], "idle");
}

#[test]
fn kap_late_failure_is_confined_to_the_previous_main_turn() {
    let mut p = projection("running");
    let old = snapshot(json!([]));
    p.ingest(&old);
    let mut next = old["turns"][0].clone();
    next["turn_id"] = json!("next");
    next["ordinal"] = json!(1);
    p.ingest(&json!({"type":"turn.started","turn":next}));
    p.reconcile(&detail("turn", "none"), &json!({"items":[]}));
    let active = p.state.clone();
    assert_eq!(active["turnId"], "next");
    assert_eq!(active["phase"], "active");

    let end = |agent: &str, mut turn: V, outcome: &str| {
        turn["status"] = json!("ended");
        turn["outcome"] = json!(outcome);
        json!({"session_id":"s","agent_id":agent,"type":"turn.ended","turn":turn})
    };
    assert!(p.ingest(&end("child", next.clone(), "failed")).is_empty());
    let late = end("main", old["turns"][0].clone(), "failed");
    assert_eq!(
        p.ingest(&late)[0]["turnOutcomes"],
        json!([{"turnId":"t","status":"failed"}])
    );
    assert!(p.ingest(&late).is_empty());
    assert!(p.ingest(&old).is_empty());
    assert_eq!(p.state, active);
    let done = end("main", next, "completed");
    assert_eq!(
        p.ingest(&done)[0]["turnOutcomes"],
        json!([{"turnId":"next","status":"completed"}])
    );
    assert!(p.ingest(&done).is_empty());
}

#[test]
fn approval_requires_current_main_tool_and_inbox() {
    let mut p = projection("running");
    let tool = json!({"type":"tool_call","item_id":"call","status":"running","name":"Write","stage":"awaiting_approval","interaction_id":"request","input":{"private":"data"}});
    let history = p.ingest(&snapshot(json!([tool])));
    let raw = text(&history[0]["messages"][0]["text"]);
    let fields: V = serde_json::from_str(raw.split_once('\n').unwrap().1).unwrap();
    assert_eq!(fields["input"]["private"], "data");
    assert!(!p.state["approvals"].to_string().contains("private"));
    let req = json!({"agent_id":"main","session_id":"s","kind":"approval","tool_call_id":"call","interaction_id":"request","request":{"tool_name":"Write"}});
    let approval = detail("turn", "approval");
    for patch in [
        json!({"agent_id":"child"}),
        json!({"session_id":"other"}),
        json!({"tool_call_id":"other"}),
        json!({"interaction_id":"other"}),
        json!({"kind":"question"}),
        json!({"status":"ended"}),
        json!({"request":{"tool_name":"Write","expires_at":"2001-01-01T00:00:00Z"}}),
    ] {
        let mut invalid = req.clone();
        invalid
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        p.reconcile(&approval, &json!({"items":[invalid]}));
        assert_eq!(p.state["capabilities"]["approve"], false);
    }
    let items = json!({"items":[req,req]});
    p.reconcile(&approval, &items);
    assert_eq!(p.state["approvals"].as_array().unwrap().len(), 1);
    assert_eq!(
        p.state["approvals"][0]["decisions"],
        json!(["accept", "decline"])
    );
    p.reconcile(&detail("turn", "question"), &items);
    assert_eq!(p.state["phase"], "input");
    assert_eq!(p.state["approvals"], json!([]));
    p.reconcile(&approval, &items);
    p.ingest(
        &json!({"type":"item.updated","turn_id":"t","item_id":"call","set":{"stage":"executing"}}),
    );
    p.reconcile(&approval, &items);
    assert_eq!(p.state["approvals"], json!([]));
}
#[test]
fn goal_revision_and_child_counts_omit_private_content() {
    let mut n = native::Native::default();
    let mut goal = json!({"objective":"Test","status":"active","tokens_used":1});
    n.goal(&goal);
    let rev = n.tools(true)["goal"]["revision"].clone();
    goal["tokens_used"] = json!(2);
    n.goal(&goal);
    assert_eq!(rev, n.tools(true)["goal"]["revision"]);
    goal["status"] = json!("paused");
    n.goal(&goal);
    n.tower = true;
    assert_ne!(rev, n.tools(true)["goal"]["revision"]);
    assert_eq!(n.tools(true)["goal"]["operations"], json!(["cancel"]));
    n.tasks(&json!({"type":"task.list","tasks":[{"kind":"subagent","task_id":"private","status":"running"},{"kind":"shell","task_id":"other","status":"running"}]}));
    assert_eq!(
        n.tools(true)["subagents"],
        json!({"running":1,"dispatched":1})
    );
    assert!(!n.tools(true).to_string().contains("private"));
    n.tasks(&json!({"type":"task.list","tasks":[]}));
    assert_eq!(
        n.tools(true)["subagents"],
        json!({"running":0,"dispatched":1})
    );
}
#[test]
fn compact_only_correlated_live_manual_result_counts() {
    for trigger in ["manual", "automatic"] {
        let mut c = native::Compact::new("test");
        for ev in [
            json!({"type":"agent","compacting":true}),
            json!({"type":"turn.started","turn":{"kind":"system","turn_id":"x"}}),
            json!({"type":"item.ended","turn_id":"x","item":{"kind":"compaction","type":"system","trigger":trigger,"status":"ended","outcome":"completed"}}),
            json!({"type":"turn.ended","turn":{"kind":"system","turn_id":"x","status":"ended","outcome":"completed"}}),
            json!({"type":"agent","compacting":false}),
        ] {
            c.event(&ev)
        }
        assert!(c.progress().is_none());
        c.admit();
        assert_eq!(
            c.progress().unwrap()["status"],
            if trigger == "manual" {
                "completed"
            } else {
                "unknown"
            }
        );
    }
}
#[test]
fn only_verified_live_chamber_post_receipts_have_topic_origin() {
    let s = json!({"installationId":"i","workspaceId":"w","nativeId":"s","runtimeId":"r","turnId":"t","phase":"active"});
    let proof = uid();
    let e = json!({"type":"item.ended","agent_id":"main","session_id":"s","turn_id":"t","item":{"type":"tool_call","name":"mcp__chamber__topic_controller_send_message","status":"ended","outcome":"completed","output":json!({"id":uid(),"notification":{"proof":proof}}).to_string()}});
    assert_eq!(channel::origin(&s, &e).unwrap()["proof"], proof);
    for key in ["agent_id", "session_id", "turn_id", "type"] {
        let mut invalid = e.clone();
        invalid[key] = json!("other");
        assert!(channel::origin(&s, &invalid).is_none())
    }
    for key in ["type", "name", "status", "outcome", "error", "output"] {
        let mut invalid = e.clone();
        invalid["item"][key] = json!("other");
        assert!(channel::origin(&s, &invalid).is_none())
    }
}
#[test]
fn raw_owner_messages_keep_tool_fields_and_literal_sensitive_looking_content() {
    let mut p = projection("running");
    let original = "Bearer fake\nsecret=fixture\nD:\\project\\test 🌍".repeat(1120);
    let frames = p.ingest(&snapshot(json!([
        {"item_id":"ignore","type":"reasoning","text":"NOT_VISIBLE","status":"ended","outcome":"completed"},
        {"item_id":"visible","type":"assistant_message","text":original,"status":"ended","outcome":"completed"},
        {"item_id":"m","type":"tool_call","name":"mcp__chamber__read_doc","input":{"path":"HANDOFF.md"},"status":"running"}
    ])));
    assert_eq!(frames[0]["messages"][0]["text"], original);
    assert!(!json!(frames).to_string().contains("NOT_VISIBLE"));
    p.ingest(&json!({"type":"item.delta","field":"output","turn_id":"t","item_id":"m","delta":"secret=fixture"}));
    let end = p.ingest(&json!({"type":"item.updated","turn_id":"t","item_id":"m","set":{"status":"ended","outcome":"completed"}}));
    let m = &end[0]["messages"][0];
    let (label, json) = text(&m["text"]).split_once('\n').unwrap();
    assert_eq!(label, "MCP tool · completed");
    let data: V = serde_json::from_str(json).unwrap();
    assert_eq!(data["name"], "mcp__chamber__read_doc");
    assert_eq!(data["input"]["path"], "HANDOFF.md");
    assert_eq!(data["output"], "secret=fixture");
}
#[test]
fn activity_labels_preserve_text_while_models_and_paths_are_validated() {
    for s in [
        "Bearer fake",
        "<think>private</think>",
        "api_key=hello",
        "xoxb-token",
        "data:image/png;base64,ab",
        "secret=xyz",
    ] {
        let mut m = V::Null;
        projection::visible(&mut m, s, 32768);
        assert_eq!(m["text"], s);
    }
    let list = json!({"items":[{"model":"flash","support_efforts":["high","high","http://private"]},{"model":"flash"},{"model":"https://leak"},{"model":"sk-fixture"}]});
    assert_eq!(
        native::models(&list),
        json!([{"id":"flash","efforts":["high"]}])
    );
    for id in [
        "..",
        "../foo",
        "a%20b",
        "https://site",
        "x/..",
        "C:\\test",
        "a?x",
    ] {
        assert!(!kap::valid_file(id))
    }
}

#[tokio::test]
async fn ambiguous_malformed_or_nonlocal_registry_is_never_absent() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let home = dunce::canonicalize(tmp.path())?;
    let dir = home.join("server/instances");
    std::fs::create_dir_all(&dir)?;
    assert!(Kap::connect(&home, DESKTOP).await?.is_none());
    let path = dir.join("fixture.json");
    std::fs::write(&path, "{")?;
    assert!(Kap::connect(&home, DESKTOP).await.is_err());
    for (version, host) in [
        ("2.9.9", "127.0.0.1"),
        ("2.10.2", "example.org"),
        ("2.10.2", "127.0.0.1"),
    ] {
        let mut row = json!({"host":host,"host_version":version,"port":4000,"product":"kimi-code-desktop","server_id":"fixture","pid":std::process::id()});
        std::fs::write(&path, row.to_string())?;
        if version == "2.10.2" && host == "127.0.0.1" {
            row["server_id"] = json!("other");
            std::fs::write(dir.join("other.json"), row.to_string())?;
        }
        assert!(Kap::connect(&home, DESKTOP).await.is_err());
        assert!(Kap::connect(&home, WEB).await?.is_none());
    }
    Ok(())
}
