//! Synthetic SQLite and stream fixtures. No user profile or native program.
mod codex_support;
use chamber_connector::{adapter::uid, codex};
use codex_support::*;
use rusqlite::Connection;
use serde_json::{json, Value as V};
use std::{fs, path::PathBuf, sync::Arc};

struct Offline {
    _temp: tempfile::TempDir,
    f: Arc<Fixture>,
    db: Connection,
    id: String,
    file: PathBuf,
}
impl Offline {
    fn new(compressed: bool) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let mut f = Fixture::new(tmp.path());
        f.proxy = Some(f.home.join("missing-codex"));
        f.fixed = compressed;
        let dir = f.home.join("sessions/2026/12/23");
        fs::create_dir_all(&dir).unwrap();
        let id = uid();
        let suffix = if compressed { "jsonl.zst" } else { "jsonl" };
        let file = dir.join(format!("rollout-2026-12-23T12-30-00-{id}.{suffix}"));
        let mut data = vec![
            json!({"type":"session_meta","payload":{"id":id,"cwd":f.grant.cwd,"source":"cli","cli_version":"0.179.1"}}),
            json!({"type":"response_item","payload":{"role":"user","content":"PRIVATE_ENV"}}),
            json!({"type":"event_msg","payload":{"type":"item_completed","turn_id":"t","item":{"type":"Reasoning","content":[{"type":"Text","text":"PRIVATE"}]}}}),
        ];
        for n in 0..51 {
            let role = if n % 2 == 0 {
                "UserMessage"
            } else {
                "AgentMessage"
            };
            data.push(json!({"type":"event_msg","timestamp":"2026-12-23T12:30:00Z","payload":{
                "type":"item_completed","thread_id":id,"turn_id":"t","item":{"type":role,"id":format!("item-{n}"),"content":[{"type":"Text","text":format!("text {n}")}]}}}));
        }
        let bytes = data
            .iter()
            .map(V::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            .into_bytes();
        let bytes = if compressed {
            zstd::encode_all(&bytes[..], 1).unwrap()
        } else {
            bytes
        };
        fs::write(&file, bytes).unwrap();
        let db = Connection::open(f.home.join("state_5.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE threads(id TEXT PRIMARY KEY, source TEXT, archived INTEGER, cwd TEXT, rollout_path TEXT, title TEXT, first_user_message TEXT, updated_at INTEGER, agent_role TEXT, created_at_ms INTEGER)").unwrap();
        db.execute("INSERT INTO threads VALUES(?, 'cli',0,?,?,'fixture','PRIVATE',1700000000,NULL,1699999999123)",rusqlite::params![id,f.grant.cwd.to_str(),file.to_str()]).unwrap();
        for (source, archived, role) in [
            ("subAgent", 0, None),
            ("cli", 1, None),
            ("cli", 0, Some("worker")),
        ] {
            let other = uid();
            let path = dir.join(format!("rollout-2026-12-23T12-30-00-{other}.{suffix}"));
            fs::copy(&file, &path).unwrap();
            db.execute(
                "INSERT INTO threads VALUES(?,?,?,?,?,'PRIVATE',NULL,1700000001,?,NULL)",
                rusqlite::params![
                    other,
                    source,
                    archived,
                    f.grant.cwd.to_str(),
                    path.to_str(),
                    role
                ],
            )
            .unwrap();
        }
        Self {
            _temp: tmp,
            f: Arc::new(f),
            db,
            id,
            file,
        }
    }
}
#[tokio::test]
async fn read_only_jsonl_and_zstd_opaque_pages() {
    for compressed in [false, true] {
        let fixture = Offline::new(compressed);
        let f = fixture.f.clone();
        let a = codex::new(f.clone());
        a.discover().await.unwrap();
        assert_eq!(f.updates.lock().unwrap().len(), 1);
        let catalog = f.latest();
        assert_eq!(a.snapshots().await, vec![catalog.clone()]);
        assert_eq!(f.updates.lock().unwrap().len(), 1);
        assert_eq!(catalog["nativeId"], fixture.id);
        assert_eq!(catalog["capabilities"]["offline"], "catalog");
        assert_eq!(
            catalog["directory"]["createdAt"],
            "2023-11-14T22:13:19.123Z"
        );
        assert_eq!(
            f.run(&a, json!({"kind":"open","resume":true})).await["reason"],
            "stale_target"
        );
        assert_eq!(f.run(&a, json!({"kind":"open"})).await["state"], "applied");
        assert_eq!(f.messages().as_array().unwrap().len(), 48);
        let token = f.latest()["capabilities"]["historyPage"].clone();
        assert!(token.is_string());
        let next = json!({"kind":"open","historyPage":token});
        assert_eq!(f.run(&a, next.clone()).await["state"], "applied");
        assert_eq!(f.run(&a, next).await["reason"], "stale_target");
        assert_eq!(f.messages().as_array().unwrap().len(), 51);
        assert!(!json!(*f.updates.lock().unwrap())
            .to_string()
            .contains("PRIVATE"));
        assert_eq!(f.run(&a, send("no action")).await["state"], "rejected");
        assert!(a.presence().is_empty());
        fixture
            .db
            .execute_batch("PRAGMA journal_mode=WAL; UPDATE threads SET archived=1")
            .unwrap();
        assert_eq!(
            f.run(&a, json!({"kind":"open"})).await["reason"],
            "workspace"
        );
        a.discover().await.unwrap();
        assert_eq!(f.latest()["phase"], "unknown");
        a.close().await;
    }
}

#[tokio::test]
async fn tool_pairs_keep_native_order_and_identity_across_pages() {
    for compressed in [false, true] {
        let fixture = Offline::new(compressed);
        let f = fixture.f.clone();
        let a = codex::new(f.clone());
        let at = "2026-12-23T12:30:00Z";
        let event = |payload: V| json!({"type":"event_msg","timestamp":at,"payload":payload});
        let response =
            |payload: V| json!({"type":"response_item","timestamp":at,"payload":payload});
        let body = format!("  password=demo\n{}  ", "原".repeat(33_000));
        let input = r#"{ "cmd": "echo secret=demo" }"#;
        let mut rows = vec![
            json!({"type":"session_meta","payload":{"id":fixture.id,"cwd":f.grant.cwd,"source":"cli","cli_version":"0.179.1"}}),
            event(json!({"type":"task_started","turn_id":"turn"})),
            event(
                json!({"type":"item_completed","item":{"id":"user","type":"UserMessage","content":[{"type":"Text","text":body}]}}),
            ),
            response(
                json!({"type":"function_call","name":"exec_command","arguments":input,"call_id":"cmd","extras":"INTERNAL"}),
            ),
            response(json!({"type":"reasoning","text":"INTERNAL"})),
            response(json!({"type":"function_call_output","call_id":"orphan","output":"INTERNAL"})),
        ];
        for n in 0..46 {
            rows.push(event(json!({"type":"item_completed","item":{"type":"AgentMessage","id":format!("reply-{n}"),"content":[{"type":"Text","text":"Bearer visible"}]}})));
        }
        rows.extend([
            response(json!({"type":"custom_tool_call","call_id":"patch","name":"apply_patch","input":"*** Begin Patch\n*** End Patch"})),
            event(json!({"type":"patch_apply_end","call_id":"patch","success":true,"changes":{"demo":{"type":"add","content":"test"}}})),
            response(json!({"type":"custom_tool_call_output","call_id":"patch","output":[{"type":"input_text","text":"OK"},{"type":"input_image","image_url":"INTERNAL"}]})),
            event(json!({"type":"mcp_tool_call_end","call_id":"mcp","invocation":{"server":"demo","tool":"lookup","arguments":{"limit":4},"configuration":"INTERNAL"},"result":{"Ok":{"content":[{"type":"text","text":"hello"}]}}})),
            event(json!({"type":"exec_command_end","call_id":"cmd","command":["echo","secret=demo"],"exit_code":1,"stderr":"failed\n"})),
            response(json!({"type":"function_call_output","call_id":"cmd","output":"error: token=demo\n"})),
            event(json!({"type":"task_complete","turn_id":"turn"})),
            event(json!({"type":"task_started","turn_id":"next"})),
            response(json!({"type":"function_call_output","call_id":"cmd","output":"INTERNAL"})),
        ]);
        let bytes = rows
            .iter()
            .map(V::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            .into_bytes();
        fs::write(
            &fixture.file,
            if compressed {
                zstd::encode_all(&bytes[..], 1).unwrap()
            } else {
                bytes
            },
        )
        .unwrap();
        a.discover().await.unwrap();
        assert_eq!(f.run(&a, json!({"kind":"open"})).await["state"], "applied");
        assert_eq!(f.messages().as_array().unwrap().len(), 48);
        let page = f.latest()["capabilities"]["historyPage"].clone();
        assert!(page.is_string());
        assert_eq!(
            f.run(&a, json!({"kind":"open","historyPage":page})).await["state"],
            "applied"
        );
        let messages = f.messages();
        assert_eq!(messages.as_array().unwrap().len(), 50);
        assert_eq!(messages[0]["text"], "Bearer visible");
        assert_eq!(messages[48]["text"], body);
        let details = |index: usize| -> V {
            let text = messages[index]["text"].as_str().unwrap();
            serde_json::from_str(text.split_once('\n').unwrap().1).unwrap()
        };
        assert_eq!(details(46)["changes"]["demo"]["content"], "test");
        assert_eq!(details(46)["output"][0]["text"], "OK");
        assert_eq!(details(47)["arguments"]["limit"], 4);
        assert_eq!(messages[49]["messageId"], "cmd");
        assert_eq!(messages[49]["status"], "failed");
        assert_eq!(details(49)["input"], input);
        assert_eq!(details(49)["exitCode"], 1);
        assert_eq!(details(49)["output"], "error: token=demo\n");
        assert!(!messages.to_string().contains("INTERNAL"));
        assert!(f.latest()["capabilities"]["historyPage"].is_null());
        a.close().await;
    }
}

#[tokio::test]
async fn changed_files_rollback_and_cross_profile_are_denied() {
    let fixture = Offline::new(false);
    let f = fixture.f.clone();
    let a = codex::new(f.clone());
    a.discover().await.unwrap();
    let open = json!({"kind":"open"});
    assert_eq!(f.run(&a, open.clone()).await["state"], "applied");
    let page = f.latest()["capabilities"]["historyPage"].clone();
    let data = fs::read_to_string(&fixture.file).unwrap();
    fs::write(&fixture.file, format!("{data}\n")).unwrap();
    assert_eq!(
        f.run(&a, json!({"kind":"open","historyPage":page})).await["state"],
        "rejected"
    );
    fs::write(
        &fixture.file,
        format!(
            "{data}\n{}",
            json!({"type":"event_msg","payload":{"type":"thread_rolled_back"}})
        ),
    )
    .unwrap();
    assert_eq!(f.run(&a, open.clone()).await["state"], "rejected");
    fs::write(&fixture.file, data.replace(&fixture.id, &uid())).unwrap();
    assert_eq!(f.run(&a, open.clone()).await["state"], "rejected");
    fs::hard_link(&fixture.file, f.home.join("alias")).unwrap();
    assert_eq!(f.run(&a, open.clone()).await["state"], "rejected");
    f.store.lock().unwrap().insert(
        "codex.profile".into(),
        json!({"path":f.home,"kind":"external","identity":"other"}),
    );
    assert_eq!(f.run(&a, open).await["reason"], "workspace");
    assert_eq!(f.messages().as_array().unwrap().len(), 48);
}
