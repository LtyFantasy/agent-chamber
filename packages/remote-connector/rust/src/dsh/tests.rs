use super::*;
use std::{fs, io::Write};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

fn temp() -> (TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(dir.path()).unwrap();
    (dir, home)
}
fn desktop(home: &Path, initial: &str) -> PathBuf {
    fixture_profile(home, Profile::supported()[0], initial)
}
fn fixture_profile(home: &Path, kind: Profile, initial: &str) -> PathBuf {
    let folder = kind.dir(home);
    fs::create_dir_all(&folder).unwrap();
    let (name, bundle) = if kind == Profile::Desktop {
        ("dsh-profile-desktop", "@deepseek-ai/dsh-desktop-host")
    } else {
        ("dsh-profile-web", "@deepseek-ai/dsh-web-app")
    };
    fs::write(
        folder.join("package.json"),
        json!({"name":name,"dsh":{"profile":{"bundles":[bundle]}}}).to_string(),
    )
    .unwrap();
    let patch = folder.join("cordis.patch.yml");
    fs::write(&patch, initial).unwrap();
    patch
}
#[test]
fn installs_once_and_preserves_user_yaml_and_wrapped_paths() {
    let (_dir, home) = temp();
    let custom = "# original\r\n- id: user\r\n  config: { a: 4 }\r\n";
    let patch = desktop(&home, custom);
    let file = profile::prepare(&home, Profile::supported()[0], false)
        .unwrap()
        .unwrap();
    let added = fs::read_to_string(&patch).unwrap();
    assert!(added.starts_with(custom));
    assert_eq!(
        profile::prepare(&home, Profile::supported()[0], false).unwrap(),
        Some(file.clone())
    );
    assert_eq!(fs::read_to_string(&patch).unwrap(), added);
    fs::write(&patch, added.replace("/host.cjs", "/ho\\\r\n      st.cjs")).unwrap();
    assert_eq!(
        profile::prepare(&home, Profile::supported()[0], false).unwrap(),
        Some(file.clone())
    );
    fs::write(
        &file,
        json!({"version":1,"host":uid(),"key":uid()}).to_string(),
    )
    .unwrap();
    assert!(profile::descriptor(&file).unwrap().is_some());
    profile::prepare(&home, Profile::supported()[0], true).unwrap();
    assert!(!file.exists() && !file.with_file_name("host.cjs").exists());
    assert_eq!(fs::read_to_string(&patch).unwrap(), custom);
}
#[test]
fn disabled_or_foreign_patch_is_never_repaired() {
    let (_dir, home) = temp();
    let patch = desktop(&home, "[]\n");
    let file = profile::prepare(&home, Profile::supported()[0], false)
        .unwrap()
        .unwrap();
    let foreign = fs::read_to_string(&patch)
        .unwrap()
        .replace("      name:", "      disabled: true\n      name:");
    for raw in [foreign, "[]\n".into()] {
        fs::write(&patch, &raw).unwrap();
        assert!(profile::prepare(&home, Profile::supported()[0], false)
            .unwrap()
            .is_none());
        profile::prepare(&home, Profile::supported()[0], true).unwrap();
        assert_eq!(fs::read_to_string(&patch).unwrap(), raw);
        assert!(file.with_file_name("host.cjs").exists());
    }
    fs::write(
        &file,
        json!({"version":1,"host":"../other","key":uid()}).to_string(),
    )
    .unwrap();
    assert!(profile::descriptor(&file).is_err());
}

#[test]
fn same_history_follows_writer_then_desktop_without_duplicates() {
    let mut catalog = HashMap::new();
    let row = |id, owned| json!({"sessionId":id,"cwd":"/fixture","owned":owned});
    merge_catalog(
        &mut catalog,
        Profile::Desktop,
        vec![row("idle", false), row("web", false), row("desk", true)],
    );
    merge_catalog(
        &mut catalog,
        Profile::Web,
        vec![
            row("idle", false),
            row("web", true),
            row("desk", false),
            row("only", false),
        ],
    );
    assert_eq!(catalog.len(), 4);
    assert_eq!(catalog["idle"].0, Profile::Desktop);
    assert_eq!(catalog["web"].0, Profile::Web);
    assert_eq!(catalog["desk"].0, Profile::Desktop);
    assert_eq!(catalog["only"].0, Profile::Web);
}

#[cfg(target_os = "macos")]
#[test]
fn mac_installs_and_retires_both_managed_plugins_independently() -> Result<()> {
    let (_dir, home) = temp();
    assert_eq!(Profile::supported(), &[Profile::Desktop, Profile::Web]);
    for &kind in Profile::supported() {
        fixture_profile(&home, kind, "# user setting\n- id: personal\n");
        let descriptor = profile::prepare(&home, kind, false)?.unwrap();
        assert!(descriptor.starts_with(kind.dir(&home)));
        assert!(descriptor.with_file_name("host.cjs").is_file());
    }
    remove_plugin(&home)?;
    for &kind in Profile::supported() {
        assert_eq!(
            fs::read_to_string(kind.dir(&home).join("cordis.patch.yml"))?,
            "# user setting\n- id: personal\n"
        );
        assert!(!kind.dir(&home).join("chamber-remote/host.cjs").exists());
    }
    Ok(())
}

fn frame(data: &Value) -> Vec<u8> {
    zstd::stream::encode_all(format!("{data}\n").as_bytes(), 1).unwrap()
}
fn fixture(home: &Path, events: Vec<Value>) -> (String, PathBuf) {
    let id = format!("session-{}", uid());
    let project = history::project_key(home.to_str().unwrap());
    let dir = home.join(".dsh/sessions").join(project).join(&id);
    fs::create_dir_all(&dir).unwrap();
    let file = dir.join("session.v4.jsonl.zstd");
    let mut writer = fs::File::create(&file).unwrap();
    writer.write_all(&frame(&json!({"type":"session","version":4,"id":id,"cwd":home,"isSeeded":false,"createdAt":1,"delegationDepth":0}))).unwrap();
    for (seq, mut v) in events.into_iter().enumerate() {
        v["seq"] = json!(seq);
        if v["time"].is_null() {
            v["time"] = json!(seq + 2);
        }
        writer.write_all(&frame(&v)).unwrap();
    }
    (id, file)
}
fn scan(home: &Path) -> HashMap<String, Log> {
    history::scan(home, HashMap::new(), &CancellationToken::new()).unwrap()
}
#[test]
fn lookup_preserves_utf16_and_does_not_authorize_by_slug() {
    assert_eq!(
        history::project_key("C:\\中\\a😀"),
        "--C-~4E2D-a~D83D~DE00--"
    );
    assert_eq!(history::project_key(&"x".repeat(320)).len(), 255);
    let (_dir, home) = temp();
    let (id, file) = fixture(&home, vec![]);
    let log = scan(&home).remove(&id).unwrap();
    let other = home.join(".dsh/sessions/foreign").join(&id);
    fs::create_dir_all(&other).unwrap();
    assert!(!log.valid(&home));
    assert!(scan(&home).is_empty());
    fs::remove_dir(&other).unwrap();
    assert!(log.valid(&home));
    fs::write(file.with_file_name("session.v5.jsonl.zstd"), []).unwrap();
    assert!(!log.valid(&home));
    assert!(scan(&home).is_empty());
}
#[test]
fn history_withholds_archives_migration_and_hardlinks() {
    let (_dir, home) = temp();
    let (sid, file) = fixture(&home, vec![]);
    let registry = home.join(".dsh/storages/workspace.json");
    fs::create_dir_all(registry.parent().unwrap()).unwrap();
    let log = scan(&home).remove(&sid).unwrap();
    fs::write(
        &registry,
        json!({"unit":{"name":"workspace","version":2},"global":{"archivedSessionIds":[sid]}})
            .to_string(),
    )
    .unwrap();
    assert!(scan(&home).is_empty() && !log.valid(&home));
    fs::write(&registry,json!({"unit":{"name":"workspace","version":2},"global":{"pendingMutation":true,"archivedSessionIds":[]}}).to_string()).unwrap();
    assert!(history::scan(&home, HashMap::new(), &CancellationToken::new()).is_err());
    fs::remove_file(registry).unwrap();
    fs::hard_link(&file, home.join("external")).unwrap();
    assert!(!log.valid(&home) && scan(&home).is_empty());
}
#[test]
fn pages_filter_invisible_sources_and_keep_native_ids() {
    let (_dir, home) = temp();
    let mut events = vec![
        json!({"type":"turn/start","data":{"turn":1}}),
        json!({"type":"user/message","data":{"source":{"kind":"goal"},"content":[{"type":"text","text":"private"}]}}),
    ];
    for n in 0..65 {
        events.push(json!({"type":"user/message","data":{"source":{"kind":"user"},"content":[{"type":"text","text":n.to_string()}]}}));
    }
    events.push(json!({"type":"assistant/attempt","data":{"turn":1,"step":2,"message":{"content":[{"type":"thinking","thinking":"private"},{"type":"text","text":"answer"}]}}}));
    events.push(json!({"type":"session/title","data":{"title":"updated title"}}));
    let (sid, _) = fixture(&home, events);
    let log = scan(&home).remove(&sid).unwrap();
    let page = history::page(&log, None, || true).unwrap();
    assert_eq!(page.title.as_deref(), Some("updated title"));
    assert_eq!(page.events.len(), 64);
    assert_eq!(page.before, Some(4));
    let msgs = projection::history(
        &json!({"updatedAt":now(),"directory":{}}),
        &page.events,
        &mut None,
    )
    .unwrap();
    assert!(!json!(msgs).to_string().contains("private"));
    assert_eq!(msgs[0]["messages"][0]["messageId"], "user:4");
    assert_eq!(msgs[0]["messages"][63]["messageId"], "assistant:1:2");
    assert_eq!(msgs[0]["messages"][63]["status"], "interrupted");
    let prior = history::page(&log, page.before, || true).unwrap();
    assert_eq!(prior.events.len(), 2);
    assert!(prior.before.is_none());
    assert!(history::page(&log, None, || false).is_err());
}
#[test]
fn refuses_stale_corrupt_or_moved_logs() {
    let (_dir, home) = temp();
    let (sid, file) = fixture(
        &home,
        vec![json!({"type":"working-directory/change","data":{}})],
    );
    let log = scan(&home).remove(&sid).unwrap();
    assert!(history::page(&log, None, || true).is_err());
    let (sid2, file2) = fixture(&home, vec![]);
    let log = scan(&home).remove(&sid2).unwrap();
    fs::OpenOptions::new()
        .append(true)
        .open(file2)
        .unwrap()
        .write_all(&[1, 2])
        .unwrap();
    assert!(!log.valid(&home));
    let corrupt = scan(&home).remove(&sid2).unwrap();
    assert!(history::page(&corrupt, None, || true).is_err());
    fs::write(file,frame(&json!({"type":"session","version":4,"id":sid,"cwd":home,"isSeeded":false,"createdAt":1,"delegationDepth":0,"origin":"subagent"}))).unwrap();
    assert!(!scan(&home).contains_key(&sid));
}

fn view() -> View {
    let (_dir, home) = temp();
    let grant = Grant {
        view: json!({"installationId":uid(),"workspaceId":uid()}),
        cwd: home,
        identity: "fixture".into(),
    };
    let row =
        json!({"sessionId":format!("session-{}",uid()),"updatedAt":1,"createdAt":1,"title":"r"});
    View::new(&projection::catalog(&grant, &row, &uid(), false).unwrap())
}
#[test]
fn streaming_keeps_identity_and_history_never_finishes_live_turn() {
    let mut v = view();
    v.apply(&json!({"kind":"snapshot","events":[],"turn":2,"more":true,"info":{},"origin":true}))
        .unwrap();
    let cursor = v.state()["capabilities"]["historyPage"].clone();
    let older=v.history(&json!({"events":[{"type":"turn/end","seq":1,"time":2,"turn":1,"reason":"completed"}],"more":true})).unwrap();
    assert_ne!(v.state()["capabilities"]["historyPage"], cursor);
    assert!(older[0].get("turnOutcomes").is_none());
    assert_eq!(v.state()["phase"], "active");
    v.apply(&json!({"kind":"start","id":"try","turn":2,"step":3}))
        .unwrap();
    for (id, text) in [("other", "wrong"), ("try", "partial")] {
        v.apply(&json!({"kind":"text","id":id,"text":text}))
            .unwrap();
    }
    let row = v.stream_frame().unwrap()["messages"][0].clone();
    assert_eq!(row["text"], "partial");
    assert_eq!(row["messageId"], "assistant:2:3");
    let frames=v.apply(&json!({"kind":"event","event":{"type":"turn/end","seq":3,"time":4,"turn":2,"reason":"aborted"}})).unwrap();
    assert_eq!(frames[0]["turnOutcomes"][0]["status"], "interrupted");
    assert_eq!(frames[0]["messages"][0]["messageId"], row["messageId"]);
    assert_eq!(frames[0]["session"]["phase"], "idle");
    assert!(v.stream_frame().is_none());
}
#[test]
fn visible_blocks_survive_v4_history_with_native_steps_and_tool_order() {
    let (_dir, home) = temp();
    let content = json!([
        {"type":"text","text":"🌍"},
        {"type":"reasoning","text":"思🌍","signature":"private"},
        {"type":"reasoning","hidden":true,"text":"private"},
        {"type":"thinking","text":"private"},
        {"type":"reasoning","text":"多"},
        {"type":"text","text":"答"}
    ]);
    let (sid, _) = fixture(
        &home,
        vec![
            json!({"type":"user/message","data":{"source":{"kind":"user"},"content":[{"type":"reasoning","text":"private"}]}}),
            json!({"type":"tool/call","data":{"turn":1,"step":1,"name":"read","callId":"before"}}),
            json!({"type":"assistant/message","data":{"turn":1,"step":2,"message":{"content":content}}}),
            json!({"type":"tool/result","data":{"turn":1,"step":2,"message":{"toolCallId":"before","content":[{"type":"reasoning","text":"private"}]}}}),
            json!({"type":"assistant/attempt","data":{"turn":1,"step":3,"message":{"content":[{"type":"reasoning","text":"尾"}]}}}),
            json!({"type":"assistant/attempt","data":{"turn":1,"step":4,"stream":[{"type":"reasoning-chunks","texts":["private"]}]}}),
        ],
    );
    let log = scan(&home).remove(&sid).unwrap();
    let page = history::page(&log, None, || true).unwrap();
    assert!(!json!(page.events).to_string().contains("private"));
    let mut v = view();
    let past = v.history(&json!({"events":page.events})).unwrap();
    let rows = &past[0]["messages"];
    assert_eq!(rows.as_array().unwrap().len(), 4);
    assert_eq!(rows[0]["messageId"], "tool:1");
    assert_eq!(rows[1]["messageId"], "assistant:1:2");
    assert_eq!(rows[1]["text"], "🌍\n思🌍\n多\n答");
    assert_eq!(rows[1]["reasoningRanges"], json!([[3, 6], [7, 8]]));
    assert_eq!(rows[2]["messageId"], "tool:3");
    assert_eq!(rows[3]["messageId"], "assistant:1:3");
    assert_eq!(rows[3]["status"], "interrupted");
    assert_eq!(rows[3]["reasoningRanges"], json!([[0, 1]]));
    let mut event = page.events[1].clone();
    event.as_object_mut().unwrap().remove("text");
    event.as_object_mut().unwrap().remove("reasoningRanges");
    event["blocks"] = content;
    let live = v.apply(&json!({"kind":"event","event":event})).unwrap();
    assert_eq!(live[0]["messages"][0], rows[1]);
}

#[test]
fn compact_attempt_and_interleaved_chunks_keep_one_row_until_durable_end() {
    let mut v = view();
    let snapshot = v
        .apply(&json!({"kind":"snapshot","events":[],"turn":2,"info":{},
        "partial":{"id":"try","turn":2,"step":4,"chunks":[
            {"type":"reasoning","index":7,"text":"看"},
            {"type":"text","index":2,"text":"答"}
        ]}}))
        .unwrap();
    let first = &snapshot[0]["messages"][0];
    assert_eq!(first["text"], "看\n答");
    assert_eq!(first["reasoningRanges"], json!([[0, 1]]));
    for chunk in [
        json!({"type":"reasoning","index":7,"text":"🌍"}),
        json!({"type":"text","index":2,"text":"案"}),
        json!({"type":"reasoning","index":7,"text":"观🌍","closed":true}),
        json!({"type":"reasoning","index":7,"text":"duplicate","closed":true}),
        json!({"type":"reasoning","index":8,"text":"二"}),
    ] {
        v.apply(&json!({"kind":"text","id":"try","chunk":chunk}))
            .unwrap();
    }
    let frame = v.stream_frame().unwrap();
    let streamed = &frame["messages"][0];
    assert_eq!(streamed["messageId"], first["messageId"]);
    assert_eq!(streamed["text"], "观🌍\n答案\n二");
    assert_eq!(streamed["reasoningRanges"], json!([[0, 3], [7, 8]]));
    let end = v
        .apply(&json!({"kind":"event","event":{
            "type":"assistant/message","seq":3,"time":100,"turn":2,"step":4,"interrupted":true,
            "blocks":[{"type":"reasoning","text":"末🌍"},{"type":"text","text":"答案"}]
        }}))
        .unwrap();
    let final_row = &end[0]["messages"][0];
    assert_eq!(final_row["messageId"], first["messageId"]);
    assert_eq!(final_row["status"], "interrupted");
    assert_eq!(final_row["text"], "末🌍\n答案");
    assert_eq!(final_row["reasoningRanges"], json!([[0, 3]]));
    assert!(v.stream_frame().is_none());
}

#[test]
fn replay_ties_follow_native_order_before_batching_and_ranges_never_clip_text() {
    let mut v = view();
    let blocks = vec![json!({"type":"reasoning","text":"字"}); 1025];
    let events = json!([
        {"type":"assistant/attempt","seq":0,"time":99,"turn":1,"step":2,"blocks":[{"type":"reasoning","text":"retry"}]},
        {"type":"tool/call","seq":1,"time":101,"turn":1,"name":"read"},
        {"type":"assistant/message","seq":2,"time":100,"turn":1,"step":2,"blocks":blocks},
        {"type":"tool/result","seq":3,"time":100,"turn":1,"name":"read"}
    ]);
    let snap = v
        .apply(&json!({"kind":"snapshot","events":events,"info":{}}))
        .unwrap();
    let older = v.history(&json!({"events":events})).unwrap();
    let rows = &snap[0]["messages"];
    assert_eq!(older[0]["messages"], *rows);
    assert_eq!(rows.as_array().unwrap().len(), 3);
    assert_eq!(rows[0]["at"], iso(101));
    assert_eq!(rows[0]["historyOrderAt"], iso(98));
    assert_eq!(rows[1]["historyOrderAt"], iso(99));
    assert!(rows[2].get("historyOrderAt").is_none());
    assert_eq!(rows[1]["reasoningRanges"].as_array().unwrap().len(), 1024);
    assert_eq!(rows[1]["text"], vec!["字"; 1025].join("\n"));
}

#[test]
fn tool_events_match_across_live_history_and_zstd_without_replaying_outcomes() {
    let (_dir, home) = temp();
    let text = format!("secret={}tail", "x".repeat(40000));
    let (sid, _) = fixture(
        &home,
        vec![
            json!({"type":"tool/call","data":{"turn":1,"step":2,"callId":"command","name":"execute","arguments":{"cmd":"echo abc"}}}),
            json!({"type":"tool/result","data":{"turn":1,"step":2,"message":{"toolCallId":"command","isError":true,
            "content":[{"type":"text","text":text},{"type":"thinking","thinking":"not-visible"}]},"error":{"message":"bad exit"}}}),
        ],
    );
    let log = scan(&home).remove(&sid).unwrap();
    let page = history::page(&log, None, || true).unwrap();
    assert_eq!(page.events.len(), 2);
    let mut v = view();
    let historical = projection::history(&v.state(), &page.events, &mut None).unwrap();
    let rows = historical[0]["messages"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    let fields = |m: &Value| {
        serde_json::from_str::<Value>(s(m, "text").split_once('\n').unwrap().1).unwrap()
    };
    assert_eq!(fields(&rows[0])["input"]["cmd"], "echo abc");
    assert_eq!(fields(&rows[1])["output"][0]["text"], text);
    assert_eq!(fields(&rows[1])["error"]["message"], "bad exit");
    assert_eq!(rows[1]["status"], "failed");
    assert!(!json!(rows).to_string().contains("not-visible"));
    for (index, event) in page.events.iter().enumerate() {
        let live = v.apply(&json!({"kind":"event","event":event})).unwrap();
        let past = v.history(&json!({"events":[event],"more":false})).unwrap();
        assert_eq!(live[0]["messages"][0], rows[index]);
        assert_eq!(past[0]["messages"][0], rows[index]);
        assert_eq!(fields(&rows[index])["callId"], "command");
        assert_eq!(rows[index]["messageId"], format!("tool:{index}"));
        assert!(past[0].get("turnOutcomes").is_none());
    }
    let old = v
        .apply(&json!({"kind":"event","event":{"type":"tool/call","seq":2,"time":5,"turn":1}}))
        .unwrap();
    assert!(old[0]["messages"].as_array().unwrap().is_empty());
}

#[test]
fn older_pages_follow_the_snapshot_order_even_across_live_and_empty_frames() {
    let mut v = view();
    let events = (2..66)
        .map(|seq| json!({"type":"tool/result","seq":seq,"time":100,"callId":"pair"}))
        .collect::<Vec<_>>();
    let snapshot = json!({"kind":"snapshot","events":events,"info":{},"more":true});
    let older = json!({"events":[
        {"type":"tool/call","seq":1,"time":100,"callId":"pair"}
    ],"more":true});
    for _ in 0..2 {
        let latest = v.apply(&snapshot).unwrap();
        assert_eq!(latest[0]["messages"][0]["historyOrderAt"], iso(37));
        let live = v
            .apply(&json!({"kind":"event","event":{
                "type":"tool/call","seq":66,"time":110,"name":"write"
            }}))
            .unwrap();
        assert!(live[0]["messages"][0].get("historyOrderAt").is_none());
        v.history(&json!({"events":[],"more":true})).unwrap();
        let call = v.history(&older).unwrap();
        assert_eq!(call[0]["messages"][0]["historyOrderAt"], iso(36));
        assert_eq!(call[0]["messages"][0]["at"], iso(100));
        let first = v
            .history(&json!({"events":[
                {"type":"user/message","seq":0,"time":100,"text":"first"}
            ]}))
            .unwrap();
        assert_eq!(first[0]["messages"][0]["historyOrderAt"], iso(35));
    }
}

#[tokio::test]
async fn oversized_result_stays_whole_and_call_is_still_reachable() -> Result<()> {
    let (_dir, home) = temp();
    let body = "z".repeat(2 * 1024 * 1024);
    let (sid, _) = fixture(
        &home,
        vec![
            json!({"type":"tool/call","time":100,"data":{"turn":1,"step":1,"callId":"pair","name":"read"}}),
            json!({"type":"tool/result","time":100,"data":{"turn":1,"step":1,"message":{"toolCallId":"pair","content":body}}}),
        ],
    );
    let log = scan(&home).remove(&sid).unwrap();
    let page = history::page(&log, None, || true).unwrap();
    assert_eq!(page.before, Some(1));
    assert_eq!(page.events[0]["output"], body);
    let older = history::page(&log, page.before, || true).unwrap();
    assert_eq!(older.before, None);
    assert_eq!(older.events.len(), 1);
    assert_eq!(older.events[0]["callId"], page.events[0]["callId"]);
    let recorder = recorder(&home);
    let adapter = new(recorder.clone());
    adapter.discover().await?;
    let target = recorder
        .grant
        .target(&sid, s(&adapter.snapshots().await[0], "runtimeId"));
    let open = async |action: Value| {
        adapter.execute(Ticket {
            cancel: CancellationToken::new(),
            command: json!({"commandId":uid(),"target":target,"expiresAt":iso(clock()+30000),"action":action}),
        }).await
    };
    assert_eq!(open(json!({"kind":"open"})).await?["state"], "applied");
    let cursor = adapter.snapshots().await[0]["capabilities"]["historyPage"].clone();
    let next = json!({"kind":"open","historyPage":cursor});
    assert_eq!(open(next.clone()).await?["state"], "applied");
    assert_eq!(open(next).await?["reason"], "stale_target");
    let frames = recorder.frames.lock().unwrap();
    let call = &frames.last().unwrap()["messages"][0];
    assert_eq!(call["messageId"], "tool:0");
    assert_eq!(frames[frames.len() - 2]["messages"][0]["at"], call["at"]);
    assert_eq!(call["at"], iso(100));
    assert_eq!(call["historyOrderAt"], iso(99));
    Ok(())
}

#[test]
fn streaming_does_not_clip_the_committed_answer() {
    let mut v = view();
    v.apply(&json!({"kind":"start","id":"large","turn":1,"step":1}))
        .unwrap();
    let text = "x".repeat(32768);
    for delta in [text.as_str(), "tail"] {
        v.apply(&json!({"kind":"text","id":"large","text":delta}))
            .unwrap();
    }
    let stream = v.stream_frame().unwrap();
    assert_eq!(stream["messages"][0]["text"], format!("{text}tail"));
    let finish = v.apply(&json!({"kind":"event","event":{"type":"assistant/message","seq":1,"time":1,"turn":1,"step":1,"text":format!("{text}tail")}})).unwrap();
    assert_eq!(
        finish[0]["messages"][0]["text"],
        stream["messages"][0]["text"]
    );
    assert!(finish[0]["messages"][0].get("truncated").is_none());
}

#[test]
fn awaiting_input_blocks_remote_writes_and_filters_invalid_children() {
    let mut v = view();
    v.apply(&json!({"kind":"snapshot","events":[],"turn":1,"info":{"native":{"rename":true,"titleMaxBytes":8,"subagents":{"dispatched":2,"running":1}}}})).unwrap();
    assert_eq!(v.state()["capabilities"]["native"]["rename"], true);
    assert!(!v.refresh(&json!({"synced":false,"turn":1,"running":true})));
    assert!(v.refresh(&json!({"synced":true,"turn":1,"running":true,"pending":"approval"})));
    let caps = v.state()["capabilities"].clone();
    assert!(
        caps["native"]["rename"].is_null() && caps["send"] == false && caps["approve"] == false
    );
    assert_eq!(caps["native"]["subagents"]["dispatched"], 2);
    v.apply(&json!({"kind":"info","info":{"native":{"subagents":{"dispatched":1,"running":2}}}}))
        .unwrap();
    assert!(v.state()["capabilities"]["native"].is_null());
}
#[test]
fn model_revisions_do_not_reinstate_deleted_effort() {
    let mut v = view();
    v.apply(&json!({"kind":"snapshot","events":[],"turn":null,"info":{"model":"chat","effort":"high","revision":4,"used":8,"limit":16,"sandbox":"workspace-write","approval":"ask"}})).unwrap();
    v.apply(&json!({"kind":"info","info":{"revision":5,"model":"chat"}}))
        .unwrap();
    v.apply(&json!({"kind":"info","info":{"revision":4,"model":"chat","effort":"high"}}))
        .unwrap();
    assert_eq!(v.revision, Some(5));
    let caps = v.state()["capabilities"].clone();
    assert_eq!(caps["access"]["sandbox"], "workspaceWrite");
    assert_eq!(caps["access"]["approval"], "on-request");
    assert!(caps["controls"]["effort"].is_null());
    assert_eq!(caps["controls"]["usage"]["used"], 8);
    v.apply(&json!({"kind":"info","info":{"revision":6,"model":"new"}}))
        .unwrap();
    assert!(v.state()["capabilities"]["controls"]["usage"].is_null());
}

struct Recorder {
    home: PathBuf,
    grant: Grant,
    frames: Mutex<Vec<Value>>,
}
#[async_trait]
impl crate::adapter::Host for Recorder {
    fn state_dir(&self) -> PathBuf {
        self.home.join("fixture")
    }
    fn stream_id(&self) -> String {
        uid()
    }
    fn load(&self, _: &str) -> Option<Value> {
        None
    }
    fn save(&self, _: &str, _: &Value) -> Result<()> {
        Ok(())
    }
    fn home(&self) -> PathBuf {
        self.home.clone()
    }
    fn enabled(&self, h: &str) -> bool {
        h == HARNESS
    }
    fn grants(&self, _: &str) -> Vec<Grant> {
        vec![self.grant.clone()]
    }
    fn resolve(&self, h: &str, path: &Path) -> Option<Grant> {
        (h == HARNESS && self.grant.cwd == path).then(|| self.grant.clone())
    }
    fn allowed(&self, g: &Grant) -> bool {
        g == &self.grant
    }
    async fn publish(&self, u: Value) -> Result<u64> {
        let mut records = self.frames.lock().unwrap();
        records.push(u);
        Ok(records.len() as u64)
    }
    fn origin(&self, _: Value) {
        panic!("unexpected origin")
    }
    async fn download(&self, _: &str, _: &Value) -> Result<Vec<u8>> {
        unreachable!()
    }
    async fn upload(&self, _: &Value, _: &str, _: &str, _: &str, _: Vec<u8>) -> Result<Value> {
        unreachable!()
    }
    fn defer_image(&self, _: Value, _: String, _: String, _: String, _: Vec<u8>) -> Result<()> {
        unreachable!()
    }
}

fn recorder(home: &Path) -> Arc<Recorder> {
    let grant = Grant {
        view: json!({"installationId":uid(),"workspaceId":uid()}),
        cwd: home.to_owned(),
        identity: "synthetic".into(),
    };
    Arc::new(Recorder {
        home: home.to_owned(),
        grant,
        frames: Default::default(),
    })
}

fn fixture_core(recorder: &Arc<Recorder>) -> Arc<Core> {
    Arc::new(Core {
        ctx: recorder.clone(),
        home: recorder.home.clone(),
        state: Default::default(),
        publishing: Default::default(),
        scanning: Default::default(),
        stop: CancellationToken::new(),
    })
}

fn fixture_host(core: &Arc<Core>, descriptor: &Path) -> Result<tokio::io::DuplexStream> {
    fs::write(
        descriptor,
        json!({"version":1,"host":uid(),"key":uid()}).to_string(),
    )?;
    let (pipe, socket) = Pipe::fixture(core, profile::descriptor(descriptor)?.unwrap());
    core.state().hosts.insert(
        Profile::supported()[0],
        Host {
            pipe: Some(pipe),
            descriptor: Some(descriptor.into()),
        },
    );
    Ok(socket)
}

fn fixture_view(core: &Arc<Core>, sid: &str, turn: Option<u64>) -> Result<(Value, String)> {
    let mut state = core.state();
    core.register(
        &mut state,
        Profile::supported()[0],
        &json!({"sessionId":sid,"cwd":core.home,"updatedAt":10}),
        None,
    )?;
    let entry = state.entries.get_mut(sid).unwrap();
    let mut view = View::new(&entry.catalog);
    view.apply(&json!({"kind":"snapshot","turn":turn,"events":[],"info":{"sandbox":"read-only","approval":"ask"}}))?;
    let stream = view.stream.clone();
    entry.view = Some(view);
    Ok((entry.target(), stream))
}

#[tokio::test]
async fn discovery_only_lists_and_preserves_sessions_across_timeout_and_reconnect() -> Result<()> {
    let (_dir, home) = temp();
    let (sid, _) = fixture(&home, vec![json!({"type":"turn/start","turn":1})]);
    let cache = home.join(".dsh/storages/session_projcache/sessions");
    fs::create_dir_all(&cache)?;
    fs::write(
        cache.join(format!("{sid}.json")),
        json!({"version":7,"record":{
        "identity":{"formatVersion":4,"createdAt":1,"cwd":home,"isSeeded":false},
        "rows":{"title":{"val":"from cache"}}}})
        .to_string(),
    )?;
    // Include empty directories and detect even a same-content rewrite. Only
    // the profile's managed Cordis files are expected to change during scans.
    let inventory = || -> Result<_> {
        let mut rows = std::collections::BTreeMap::new();
        for root in [".dsh/sessions", ".dsh/storages"] {
            for entry in walkdir::WalkDir::new(home.join(root)) {
                let entry = entry?;
                let path = entry.path();
                let data = if entry.file_type().is_file() {
                    Some((fs::read(path)?, entry.metadata()?.modified()?))
                } else {
                    None
                };
                rows.insert(path.to_owned(), data);
            }
        }
        Ok(rows)
    };
    let before = inventory()?;
    let patch = desktop(&home, "# original\n");
    let core = fixture_core(&recorder(&home));
    let adapter = Dsh(core.clone());
    for _ in 0..2 {
        adapter.discover().await?;
        let rows = adapter.snapshots().await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["nativeId"], sid);
        assert_eq!(rows[0]["title"], "from cache");
        assert_eq!(rows[0]["capabilities"]["offline"], "catalog");
        assert_eq!(inventory()?, before);
    }

    let descriptor = profile::prepare(&home, Profile::supported()[0], false)?.unwrap();
    let catalog = json!([
        {"sessionId":sid,"cwd":home,"updatedAt":10},
        {"sessionId":format!("session-{}",uid()),"cwd":home.join("not-granted"),"updatedAt":10}
    ]);
    // Leave the third list unanswered to exercise the real Host deadline.
    // A fresh connection can list again without reactivating the writer.
    for scans in [&[true, true, false][..], &[true][..]] {
        let (read, mut write) = tokio::io::split(fixture_host(&core, &descriptor)?);
        let mut lines = BufReader::new(read).lines();
        for &respond in scans {
            let host = async {
                let request: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
                assert_eq!(request["method"], "list");
                if respond {
                    let reply = json!({"id":request["id"],"result":catalog});
                    write.write_all(format!("{reply}\n").as_bytes()).await?;
                }
                Ok::<_, anyhow::Error>(())
            };
            let (result, reply) = timeout(Duration::from_secs(20), async {
                tokio::join!(adapter.discover(), host)
            })
            .await?;
            reply?;
            if respond {
                result?;
                let rows = adapter.snapshots().await;
                assert_eq!(rows.len(), 1);
                assert_eq!(rows[0]["nativeId"], sid);
                assert!(rows[0]["capabilities"].get("offline").is_none());
                assert!(core.state().entries[&sid].view.is_none());
            } else {
                assert!(result.unwrap_err().to_string().contains("Host timeout"));
            }
            assert_eq!(inventory()?, before);
        }
        if scans.last() == Some(&true) {
            adapter.close().await;
        }
        assert!(timeout(Duration::from_secs(2), lines.next_line())
            .await??
            .is_none());
    }
    uninstall(&core.ctx)?;
    assert_eq!(fs::read_to_string(patch)?, "# original\n");
    assert_eq!(inventory()?, before);
    Ok(())
}

#[tokio::test]
async fn remote_approval_is_rejected_without_a_native_decision() -> Result<()> {
    let (_dir, home) = temp();
    let core = fixture_core(&recorder(&home));
    let adapter = Dsh(core.clone());
    let (read, mut write) = tokio::io::split(fixture_host(&core, &home.join("connection.json"))?);
    let mut lines = BufReader::new(read).lines();
    let sid = format!("session-{}", uid());
    let (target, _) = fixture_view(&core, &sid, Some(1))?;
    let ticket = Ticket {
        cancel: CancellationToken::new(),
        command: json!({"commandId":uid(),"expiresAt":iso(clock()+30000),"target":target,
            "action":{"kind":"approve","expectedTurnId":"1","requestId":"a","decision":"accept"}}),
    };
    let host = async {
        let request: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
        assert_eq!(request["method"], "state");
        let reply = json!({"id":request["id"],"result":{
            "synced":true,"turn":1,"running":true,"pending":"approval"}});
        write.write_all(format!("{reply}\n").as_bytes()).await?;
        Ok::<_, anyhow::Error>(())
    };
    let (receipt, ()) = timeout(Duration::from_secs(2), async {
        tokio::try_join!(adapter.execute(ticket.clone()), host)
    })
    .await??;
    assert_eq!(receipt, ticket.reject("unsupported"));
    assert_eq!(adapter.snapshots().await[0]["phase"], "approval");
    adapter.close().await;
    assert!(timeout(Duration::from_secs(2), lines.next_line())
        .await??
        .is_none());
    Ok(())
}

/// DSH 0.3.0-rc.4 can accept a prompt behind a paused goal and then
/// report "blocked". Only native turn/end establishes failure. Never
/// requeue the command, synthesize completion or infer a second user turn.
#[tokio::test]
async fn accepted_then_blocked_is_failed_once_and_never_retried() -> Result<()> {
    let (_dir, home) = temp();
    let recorder = recorder(&home);
    let core = fixture_core(&recorder);
    let adapter = Dsh(core.clone());
    let mut socket = fixture_host(&core, &home.join("connection.json"))?;
    let sid = format!("session-{}", uid());
    let (target, stream) = fixture_view(&core, &sid, None)?;
    let ticket = Ticket {
        cancel: CancellationToken::new(),
        command: json!({"commandId":uid(),"target":target,"expiresAt":iso(clock()+30000),
        "action":{"kind":"send","mode":"auto","expectedTurnId":null,"text":"synthetic"}}),
    };
    let mut revoked = ticket.clone();
    revoked.cancel = CancellationToken::new();
    revoked.cancel.cancel();
    assert_eq!(adapter.execute(revoked).await?["reason"], "unavailable");
    let mut foreign = ticket.clone();
    foreign.command["target"]["workspaceId"] = json!(uid());
    assert_eq!(adapter.execute(foreign).await?["reason"], "stale_target");
    let mut notice = ticket.clone();
    notice.command["notification"] = json!({"topicId":uid(),"messageId":uid()});
    assert_eq!(
        adapter.execute(notice).await?["reason"],
        "invalid_notification"
    );
    let (reader, mut writer) = tokio::io::split(&mut socket);
    let mut lines = BufReader::new(reader).lines();
    // Classify concrete Host refusals without turning a missing native
    // acknowledgement into a safe-to-repeat rejection.
    for (reason, outcome) in [
        ("busy", "rejected"),
        ("native_rejected", "rejected"),
        ("native_error", "unknown"),
    ] {
        let mut request = ticket.clone();
        request.command["commandId"] = json!(uid());
        let test_host = async {
            for method in ["state", "send"] {
                let req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
                assert_eq!(req["method"], method);
                let reply = if method == "state" {
                    json!({"id":req["id"],"result":{"turn":null,"running":false,"pending":null,"synced":true}})
                } else {
                    json!({"id":req["id"],"reason":reason})
                };
                writer.write_all(format!("{reply}\n").as_bytes()).await?;
            }
            Ok::<_, anyhow::Error>(())
        };
        let (receipt, ()) = timeout(Duration::from_secs(2), async {
            tokio::try_join!(adapter.execute(request), test_host)
        })
        .await??;
        assert_eq!(receipt["state"], outcome);
        if outcome == "rejected" {
            assert_eq!(receipt["reason"], reason);
        }
    }
    let server = async {
        for (method, result) in [
            (
                "state",
                json!({"turn":null,"running":false,"pending":null,"synced":true}),
            ),
            ("send", json!({"accepted":true})),
        ] {
            let req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
            assert_eq!(req["method"], method);
            assert_eq!(req["stream"], stream);
            let ack = json!({"id":req["id"],"result":result});
            writer.write_all(format!("{ack}\n").as_bytes()).await?;
        }
        for (seq, kind) in [(51, "turn/start"), (53, "turn/end")] {
            let event = json!({"session":sid,"stream":stream,"data":{"kind":"event","event":{"seq":seq,"time":100+seq,"type":kind,"turn":4,"reason":"blocked"}}});
            writer.write_all(format!("{event}\n").as_bytes()).await?;
        }
        Ok::<_, anyhow::Error>(())
    };
    let (receipt, ()) = timeout(Duration::from_secs(2), async {
        tokio::try_join!(adapter.execute(ticket), server)
    })
    .await??;
    assert_eq!(receipt["state"], "accepted");
    assert_eq!(receipt["delivery"], "native");
    timeout(Duration::from_secs(2), async {
        while recorder.frames.lock().unwrap().len() < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    assert!(
        timeout(Duration::from_millis(80), lines.next_line())
            .await
            .is_err(),
        "unprompted native retry"
    );
    let frames = recorder.frames.lock().unwrap().clone();
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0]["session"]["phase"], "active");
    assert_eq!(frames[1]["session"]["phase"], "idle");
    assert_eq!(
        frames[1]["turnOutcomes"],
        json!([{"turnId":"4","status":"failed"}])
    );
    assert!(frames.iter().all(|u| u["messages"] == json!([])));
    adapter.close().await;
    Ok(())
}
