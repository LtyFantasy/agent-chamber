use super::*;
#[test]
fn endpoint_requires_a_loopback_and_printable_token() {
    for (url, token, ok) in [
        ("ws://localhost:9999", "token", true),
        ("wss://[::1]:9999", "token", true),
        ("ws://127.0.0.1:9999?auth=key", "token", false),
        ("ws://example.org", "token", false),
        ("ws://user:pw@localhost", "token", false),
        ("http://localhost:9999", "token", false),
        ("ws://localhost", "injected\r\n", false),
        ("ws://127.0.0.1", "", false),
    ] {
        let endpoint = Endpoint {
            url: url.into(),
            token: token.into(),
            home: PathBuf::new(),
        };
        assert_eq!(rpc::local(&endpoint).is_ok(), ok);
    }
}

#[test]
fn native_access_ignores_unknown_or_malformed_policies() {
    let sandbox = json!({"type":"dangerFullAccess"});
    for p in [
        V::Null,
        json!("granular"),
        json!({"granular":{"rules":true}}),
    ] {
        assert!(!controls::known(&controls::access(&sandbox, &p)));
    }
    let policy =
        json!({"granular":{"rules":true,"sandbox_approval":true,"mcp_elicitations":false}});
    assert_eq!(controls::access(&sandbox, &policy)["approval"], "granular");
    assert!(!controls::known(&controls::access(
        &json!({"type":"custom"}),
        &json!("never")
    )));
    let g = Grant {
        view: V::Null,
        cwd: PathBuf::from("project"),
        identity: String::new(),
    };
    assert_eq!(
        controls::create(&g, Some(&json!("native"))),
        Some(json!({"cwd":"project"}))
    );
    assert_eq!(
        controls::create(&g, Some(&json!("dangerFullAccess"))).unwrap()["approvalPolicy"],
        "never"
    );
    assert!(controls::create(&g, Some(&json!("yolo"))).is_none());
}

#[test]
fn native_goals_and_children_do_not_leak_prompts_or_reuse_finished_turns() {
    let mut raw = json!({"threadId":"parent","objective":"x".repeat(4097),"status":"paused","createdAt":1,"tokensUsed":9});
    let first = native::goal("parent", &raw);
    assert_eq!(first["truncated"], true);
    assert_eq!(first["operations"], json!(["resume", "cancel"]));
    raw["tokensUsed"] = json!(11);
    assert_eq!(native::goal("parent", &raw)["revision"], first["revision"]);
    raw["status"] = json!("active");
    assert_ne!(native::goal("parent", &raw)["revision"], first["revision"]);
    assert_eq!(native::goal("other", &raw), V::Null);
    let mut kids = native::Children::default();
    kids.reset(&json!("turn"));
    let mut item = json!({"type":"collabAgentToolCall","tool":"spawnAgent","status":"completed","receiverThreadIds":["private"],"senderThreadId":"parent",
        "agentsStates":{"private":{"status":"running"},"foreign":{"status":"running"}}});
    kids.record("parent", &item, true);
    assert_eq!(kids.snapshot().unwrap(), json!({"dispatched":1}));
    assert!(kids.lifecycle("private", &json!("a"), true));
    assert!(!kids.lifecycle("foreign", &json!("a"), true));
    assert!(kids.lifecycle("private", &json!("a"), false));
    assert_eq!(
        kids.snapshot().unwrap(),
        json!({"dispatched":1,"running":0})
    );
    item["tool"] = json!("sendInput");
    kids.record("parent", &item, false);
    assert_eq!(kids.snapshot().unwrap(), json!({"dispatched":1}));
    assert!(kids.lifecycle("private", &json!("b"), true));
    assert!(!kids.lifecycle("private", &json!("a"), false));
    assert_eq!(
        kids.snapshot().unwrap(),
        json!({"dispatched":1,"running":1})
    );
    kids.reset(&V::Null);
    assert!(kids.snapshot().is_none());
}

#[test]
fn latest_window_and_compaction_require_matching_native_evidence() {
    let mut c = controls::Controls::default();
    let t = json!("first");
    c.settings(&json!("a"), &json!("high"), true);
    c.turn_started(&t);
    let usage =
        json!({"last":{"totalTokens":20},"total":{"totalTokens":100},"modelContextWindow":80});
    assert!(c.tokens(&t, &usage));
    assert!(c.cache().is_none());
    c.turn_completed(&json!({"id":t,"status":"completed"}));
    assert_eq!(c.cache().unwrap()["usage"]["used"], 20);
    c.settings(&json!("b"), &json!("low"), true);
    assert!(!c.tokens(&t, &usage));
    assert!(c.cache().is_none());
    assert!(c.snapshot(true, &[])["usage"].is_null());
    c.start(&uid());
    c.turn_started(&json!("second"));
    c.turn_completed(&json!({"id":"second","status":"completed"}));
    assert_eq!(c.snapshot(true, &[])["compaction"]["status"], "unknown");
    c.start(&uid());
    c.turn_started(&json!("third"));
    c.compact_item(&json!("third"), true);
    c.turn_completed(&json!({"id":"third","status":"completed"}));
    assert_eq!(c.snapshot(true, &[])["compaction"]["status"], "completed");
    c.start(&uid());
    c.close();
    assert_eq!(c.snapshot(false, &[])["compaction"]["status"], "unknown");
}

#[test]
fn conservative_approval_decisions_for_hidden_or_truncated_scope() {
    let dir = tempfile::tempdir().unwrap();
    let (cwd, identity) = common::directory(&dunce::canonicalize(dir.path()).unwrap()).unwrap();
    let g = Grant {
        view: V::Null,
        cwd,
        identity,
    };
    let mut e = json!({"id":12,"method":"item/commandExecution/requestApproval",
        "params":{"cwd":g.cwd,"command":"echo fixture","itemId":"item","turnId":"turn","availableDecisions":["accept","decline","cancel"]}});
    assert_eq!(
        native::approval(&g, &e).unwrap()["decisions"],
        json!(["accept", "decline", "cancel"])
    );
    e["params"]["additionalPermissions"] = json!({"network":true});
    assert_eq!(
        native::approval(&g, &e).unwrap()["decisions"],
        json!(["decline", "cancel"])
    );
    e["params"]["additionalPermissions"] = V::Null;
    e["params"]["reason"] = json!("q".repeat(8193));
    e["params"]["availableDecisions"] = json!(["accept"]);
    assert!(native::approval(&g, &e).is_none());
    e["params"]["availableDecisions"] = json!(["decline"]);
    e["params"]["cwd"] = json!(g.cwd.parent().unwrap());
    assert!(native::approval(&g, &e).is_none());
    assert_eq!(clean("abc😀", 4), ("abc".into(), true));
}
