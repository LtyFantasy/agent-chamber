//! No native installation or user profile is accessed by these fixtures.
//! Real CLI/SDK coverage is in examples/claude-live.
use super::*;
use crate::adapter::Host;
use std::{fs, io::Write};
use tokio::sync::oneshot;

struct Fixture {
    _dir: tempfile::TempDir,
    home: PathBuf,
    grant: Grant,
    sid: String,
    path: PathBuf,
    stream: String,
    token: String,
    prompt: String,
    updates: Mutex<Vec<Value>>,
    store: Mutex<HashMap<String, Value>>,
    origins: Mutex<Vec<Value>>,
}
#[async_trait]
impl Host for Fixture {
    fn state_dir(&self) -> PathBuf {
        self.home.join("state")
    }
    fn stream_id(&self) -> String {
        self.stream.clone()
    }
    fn load(&self, key: &str) -> Option<Value> {
        self.store.lock().unwrap().get(key).cloned()
    }
    fn save(&self, key: &str, data: &Value) -> Result<()> {
        self.store.lock().unwrap().insert(key.into(), data.clone());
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
        (self.enabled(h) && path == self.grant.cwd).then(|| self.grant.clone())
    }
    fn allowed(&self, g: &Grant) -> bool {
        g == &self.grant
    }
    async fn publish(&self, v: Value) -> Result<u64> {
        let mut updates = self.updates.lock().unwrap();
        updates.push(v);
        Ok(updates.len() as u64)
    }
    fn origin(&self, v: Value) {
        self.origins.lock().unwrap().push(v);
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
impl Fixture {
    fn new() -> Arc<Self> {
        let dir = tempfile::tempdir().unwrap();
        let home = dunce::canonicalize(dir.path()).unwrap();
        let cwd = home.join("project");
        fs::create_dir(&cwd).unwrap();
        let sid = uid();
        let project = home.join(".claude/projects/example");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(home.join(".claude/sessions")).unwrap();
        let path = project.join(format!("{sid}.jsonl"));
        let grant = Grant {
            cwd,
            identity: uid(),
            view: json!({"harness":HARNESS,"installationId":uid(),"workspaceId":uid(),"create":true}),
        };
        Arc::new(Self {
            _dir: dir,
            home,
            grant,
            sid,
            path,
            stream: uid(),
            token: uid(),
            prompt: uid(),
            updates: Mutex::new(vec![]),
            store: Mutex::new(HashMap::new()),
            origins: Mutex::new(vec![]),
        })
    }
    fn ctx(self: &Arc<Self>) -> Context {
        self.clone()
    }
    fn core(self: &Arc<Self>) -> Arc<Core> {
        Arc::new(Core {
            ctx: self.ctx(),
            home: self.directory(),
            stop: CancellationToken::new(),
            state: Mutex::new(State::default()),
            publish: AsyncMutex::new(()),
            scanning: AsyncMutex::new(()),
            sdk: bundle::Bundle::default(),
        })
    }
    fn directory(&self) -> PathBuf {
        self.home.join(".claude")
    }
    fn user(&self) -> Value {
        json!({"type":"user","uuid":uid(),"sessionId":self.sid,"promptId":self.prompt,"permissionMode":"default","timestamp":"2025-04-01T10:00:00.000Z","cwd":self.grant.cwd,"message":{"role":"user","content":"公开测试"}})
    }
    fn append(&self, value: &Value) {
        writeln!(
            fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)
                .unwrap(),
            "{value}"
        )
        .unwrap();
    }
    fn live(self: &Arc<Self>) -> Session {
        let mut e = self.catalog_process();
        e.open(&self.ctx(), None).unwrap();
        self.event(&mut e, "UserPromptSubmit", json!({}));
        e
    }
    fn catalog_process(self: &Arc<Self>) -> Session {
        self.append(&self.user());
        let mut e = Session::new(&self.ctx(), &self.sid, self.grant.clone(), clock());
        e.file = Some(self.path.clone());
        e.observe(
            &self.ctx(),
            Occupant::Process(native::Instance {
                pid: 1,
                start: clock(),
                identity: uid(),
                cwd: self.grant.cwd.clone(),
                status: "busy".into(),
                address: "pipe".into(),
                title: None,
                supported: true,
            }),
            true,
        )
        .unwrap();
        e
    }
    fn event(
        self: &Arc<Self>,
        e: &mut Session,
        name: &str,
        data: Value,
    ) -> (Option<String>, oneshot::Receiver<&'static str>) {
        let mut x = json!({"name":name,"token":self.token,"address":"pipe"});
        // The CLI supplies neither prompt_id nor permission_mode on SessionStart.
        if name != "SessionStart" {
            x["prompt"] = json!(self.prompt);
            x["mode"] = json!("default");
        }
        x.as_object_mut()
            .unwrap()
            .extend(data.as_object().unwrap().clone());
        let (tx, rx) = oneshot::channel();
        let id = e.hook(&self.ctx(), &x, tx).unwrap();
        (id, rx)
    }
}

#[test]
fn unopened_wake_needs_current_idle_hook_mode_and_never_opens_history() -> Result<()> {
    let f = Fixture::new();
    let mut e = f.catalog_process();
    let Occupant::Process(mut row) = e.instance.clone() else {
        unreachable!()
    };
    row.status = "idle".into();
    e.observe(&f.ctx(), Occupant::Process(row.clone()), true)?;
    assert!(e.presence().is_none());
    f.event(&mut e, "SessionStart", json!({}));
    assert!(e.presence().is_none());
    f.event(&mut e, "UserPromptSubmit", json!({}));
    assert!(e.presence().is_none());
    f.event(&mut e, "Stop", json!({}));
    assert_eq!(e.presence().unwrap()["phase"], "idle");
    assert_eq!(e.command_state(true)["capabilities"]["send"], true);
    assert_eq!(e.state()["capabilities"]["claude"], "catalog");
    assert_eq!(e.state()["capabilities"]["send"], false);
    assert!(!e.opened && e.identity.is_none());
    e.observed -= 21000;
    assert!(e.presence().is_none());
    assert_eq!(e.command_state(true)["capabilities"]["send"], false);
    row.status = "waiting".into();
    e.observe(&f.ctx(), Occupant::Process(row.clone()), true)?;
    assert!(e.presence().is_none());
    row.status = "idle".into();
    e.observe(&f.ctx(), Occupant::Process(row.clone()), true)?;
    assert!(e.presence().is_some());
    f.event(&mut e, "SessionStart", json!({"token":uid()}));
    assert!(e.presence().is_none());
    row.identity = uid();
    e.observe(&f.ctx(), Occupant::Process(row), true)?;
    assert!(e.presence().is_none() && e.token.is_none());
    Ok(())
}

#[test]
fn jsonc_install_refresh_upgrade_and_owner_removal() -> Result<()> {
    let f = Fixture::new();
    let home = f.directory();
    let path = home.join("settings.json");
    let raw="\u{feff}// user\n{\"permissions\":{\"defaultMode\":\"plan\"},\"hooks\":{\"Stop\":[/*keep*/{\"hooks\":[{\"command\":\"user\"}]}],\"PreToolUse\":[],},\"apiKeyHelper\":\"kept\"}\n";
    fs::write(&path, raw)?;
    let first = wire::Connection::new();
    hooks::configure(&home, &f.stream, Some(&first))?;
    let before = fs::read_to_string(&path)?;
    assert!(hooks::active(&home, &f.stream, &first));
    assert!(!before.contains(serde_json::to_value(&first)?["secret"].as_str().unwrap()));
    let next = wire::Connection::new();
    hooks::configure(&home, &f.stream, Some(&next))?;
    hooks::drop_ticket(&home, &first);
    assert_eq!(fs::read_to_string(&path)?, before);
    assert!(hooks::configure(&home, "foreign", Some(&first)).is_err());
    hooks::configure(&home, "foreign", None)?;
    assert!(hooks::active(&home, &f.stream, &next));
    hooks::configure(&home, &f.stream, None)?;
    assert_eq!(fs::read_to_string(&path)?, raw);
    assert!(!home.join("chamber-remote/hooks.json").exists());
    Ok(())
}

#[test]
fn disabled_or_edited_hooks_stay_disabled() -> Result<()> {
    let f = Fixture::new();
    let home = f.directory();
    let path = home.join("settings.json");
    let t = wire::Connection::new();
    hooks::configure(&home, &f.stream, Some(&t))?;
    let raw = fs::read_to_string(&path)?;
    let mut cfg: Value = serde_json::from_str(&raw)?;
    cfg["disableAllHooks"] = json!(true);
    fs::write(&path, cfg.to_string())?;
    assert!(!hooks::active(&home, &f.stream, &t));
    assert!(hooks::configure(&home, &f.stream, Some(&t)).is_err());
    cfg["disableAllHooks"] = json!(false);
    cfg["hooks"]["SubagentStart"][0]["hooks"][0]["timeout"] = json!(7);
    fs::write(&path, cfg.to_string())?;
    assert!(hooks::configure(&home, &f.stream, Some(&t)).is_err());
    hooks::configure(&home, &f.stream, None)?;
    assert!(fs::read_to_string(&path)?.contains("SubagentStart"));
    Ok(())
}

#[test]
fn metadata_does_not_follow_links_or_other_projects() -> Result<()> {
    let f = Fixture::new();
    f.append(&f.user());
    f.append(&json!({"sessionId":f.sid,"type":"custom-title","customTitle":"真实标题"}));
    let list = files::candidates(&f.directory())?;
    assert_eq!(list.len(), 1);
    let (_, p, st) = &list[0];
    let row = files::summary(p, &f.sid, st.id)?;
    assert_eq!(row.title.as_deref(), Some("真实标题"));
    assert_eq!(iso(row.activity.unwrap()), "2025-04-01T10:00:00.000Z");
    let nested = p
        .parent()
        .unwrap()
        .join("subagents")
        .join(p.file_name().unwrap());
    assert!(files::check_path(&f.directory(), &nested, &f.sid).is_err());
    let mut foreign = f.user();
    foreign["cwd"] = json!(f.home);
    f.append(&foreign);
    assert!(files::summary(p, &f.sid, st.id).is_err());
    fs::hard_link(&f.path, f.home.join("other"))?;
    assert!(files::candidates(&f.directory())?.is_empty());
    Ok(())
}

#[test]
fn receipts_are_new_complete_lines_on_same_file() -> Result<()> {
    let f = Fixture::new();
    let row = json!({"type":"queue-operation","sessionId":f.sid,"operation":"enqueue","content":"消息","timestamp":now()});
    let mut blank = history::Receipts::at_end(&f.path, None)?;
    assert!(blank.next(&f.sid, &f.grant.cwd)?.enqueued.is_empty());
    f.append(&row);
    let mut read = history::Receipts::at_end(&f.path, None)?;
    let mut stream = fs::OpenOptions::new().append(true).open(&f.path)?;
    write!(stream, "{row}")?;
    assert!(read.next(&f.sid, &f.grant.cwd)?.enqueued.is_empty());
    writeln!(stream)?;
    drop(stream);
    assert_eq!(read.next(&f.sid, &f.grant.cwd)?.enqueued, ["消息"]);
    fs::rename(&f.path, f.home.join("old"))?;
    f.append(&row);
    assert!(read.next(&f.sid, &f.grant.cwd).is_err());
    let mut truncated = history::Receipts::at_end(&f.path, None)?;
    fs::File::create(&f.path)?;
    assert!(truncated.next(&f.sid, &f.grant.cwd).is_err());
    Ok(())
}

#[tokio::test]
async fn partial_inbox_write_cannot_claim_a_concurrent_enqueue() -> Result<()> {
    use tokio::io::AsyncReadExt;
    let f = Fixture::new();
    let (tx, mut rx) = tokio::io::duplex(256);
    let result = native::write_inbox(tx, &f.token, "same", || anyhow::bail!("expired")).await;
    assert!(result.is_err());
    assert_eq!(rx.read(&mut [0; 1]).await?, 0);

    let (tx, mut rx) = tokio::io::duplex(8);
    let sender = native::write_inbox(tx, &f.token, "same", || {
        history::Receipts::at_end(&f.path, None)
    });
    let peer = async {
        let mut prefix = [0; 8];
        rx.read_exact(&mut prefix).await?;
        f.append(
            &json!({"type":"queue-operation","sessionId":f.sid,"operation":"enqueue",
                         "content":"same","timestamp":now()}),
        );
        drop(rx);
        Ok::<_, anyhow::Error>(())
    };
    let (read, ()) = tokio::try_join!(sender, peer)?;
    assert!(read.is_none());
    Ok(())
}

#[tokio::test]
async fn repeated_inbox_text_needs_one_fresh_enqueue_per_send() -> Result<()> {
    let f = Fixture::new();
    let row = json!({"type":"queue-operation","sessionId":f.sid,"operation":"enqueue",
                     "content":"公开测试","timestamp":now()});
    f.append(&row);
    for matches in [1, 1, 2] {
        let ticket = Ticket {
            cancel: CancellationToken::new(),
            command: json!({"commandId":uid(),"action":{"kind":"send","text":row["content"]}}),
        };
        let mut read = native::write_inbox(tokio::io::sink(), &f.token, "公开测试", || {
            history::Receipts::at_end(&f.path, None)
        })
        .await?
        .unwrap();
        // Neither a local user row with the same text nor an old enqueue
        // acknowledges this send. A delayed enqueue is checked on the next read.
        f.append(&f.user());
        let next = |read: &mut history::Receipts| -> Result<Option<Value>> {
            Ok(commands::enqueue_receipt(
                &ticket,
                &read.next(&f.sid, &f.grant.cwd)?,
            ))
        };
        assert!(next(&mut read)?.is_none());
        for _ in 0..matches {
            f.append(&row);
        }
        let expected = if matches == 1 {
            json!({"commandId":ticket.id(),"state":"accepted","delivery":"native"})
        } else {
            ticket.receipt("unknown")
        };
        assert_eq!(next(&mut read)?, Some(expected));
        assert!(next(&mut read)?.is_none());
    }
    Ok(())
}

#[test]
fn bounded_history_is_read_only_and_opaque_page_is_single_use() -> Result<()> {
    let f = Fixture::new();
    let mut file = fs::File::create(&f.path)?;
    for _ in 0..45 {
        let mut user = f.user();
        user["message"]["content"] = json!("话".repeat(10_000));
        writeln!(file, "{user}")?;
    }
    drop(file);
    let mut e = Session::new(&f.ctx(), &f.sid, f.grant.clone(), clock());
    e.file = Some(f.path.clone());
    let initial = e.flush();
    assert!(initial[0]["messages"].as_array().unwrap().is_empty());
    e.open(&f.ctx(), None)?;
    let view = e.state();
    assert_eq!(view["capabilities"]["claude"], "history");
    assert_eq!(view["phase"], "unloaded");
    let page = s(&view["capabilities"], "historyPage");
    assert!(identifier(page).is_some());
    let count = |v: Vec<Value>| {
        v.iter()
            .map(|r| r["messages"].as_array().unwrap().len())
            .sum::<usize>()
    };
    let n = count(e.flush());
    e.open(&f.ctx(), Some(page))?;
    assert_eq!(n + count(e.flush()), 45);
    assert!(e.open(&f.ctx(), Some(page)).is_err());
    assert_eq!(e.state()["incomplete"], false);
    Ok(())
}

#[test]
fn stream_commits_under_one_id_and_never_revives_after_stop() {
    let f = Fixture::new();
    let mut e = f.live();
    let request = uid();
    f.append(&json!({"sessionId":f.sid,"type":"api-request","id":request,"querySource":"repl_main_thread","timestamp":now(),"body":"secret"}));
    let msg = uid();
    f.event(
        &mut e,
        "MessageDisplay",
        json!({"message":msg,"index":0,"delta":"完成"}),
    );
    let rows = e.flush();
    assert_eq!(rows.last().unwrap()["messages"][1]["status"], "streaming");
    f.event(
        &mut e,
        "MessageDisplay",
        json!({"message":msg,"index":2,"delta":"断续"}),
    );
    assert_eq!(e.state()["incomplete"], true);
    f.event(&mut e, "Stop", json!({}));
    let mut row = f.user();
    row["type"] = json!("assistant");
    row["requestRef"] = json!(request);
    row["message"] = json!({"role":"assistant","model":"test","usage":{"input_tokens":5,"cache_read_input_tokens":2,"output_tokens":3},
        "content":[{"type":"thinking","thinking":"secret"},{"type":"text","text":"完成"},{"type":"image","data":"secret"}]});
    f.append(&row);
    f.event(
        &mut e,
        "MessageDisplay",
        json!({"message":msg,"index":1,"delta":"late","final":true}),
    );
    let update = &e.flush()[0];
    assert_eq!(
        update["messages"][0]["messageId"],
        format!("reply:{request}")
    );
    assert!(s(&update["messages"][0], "text").contains("图片"));
    assert!(!update.to_string().contains("secret"));
    assert_eq!(update["turnOutcomes"][0]["status"], "completed");
    assert_eq!(update["session"]["phase"], "idle");
    assert_eq!(update["session"]["incomplete"], false);
    assert_eq!(
        update["session"]["capabilities"]["controls"]["usage"]["used"],
        10
    );
}

#[test]
fn unique_full_current_prompt_is_required_to_answer() {
    let f = Fixture::new();
    let mut e = f.live();
    let ask = json!({"tool":"Bash","input":{"command":"echo test"}});
    for id in ["a", "b"] {
        let mut before = ask.clone();
        before["toolId"] = json!(id);
        f.event(&mut e, "PreToolUse", before);
    }
    assert!(f
        .event(&mut e, "PermissionRequest", ask.clone())
        .0
        .is_none());
    f.event(&mut e, "PostToolUse", json!({"toolId":"a"}));
    let (id, mut pending) = f.event(&mut e, "PermissionRequest", ask.clone());
    let id = id.unwrap();
    assert!(f
        .event(&mut e, "PermissionRequest", ask.clone())
        .0
        .is_none());
    assert_eq!(e.state()["phase"], "approval");
    assert!(e
        .decide(&json!({"requestId":id,"expectedTurnId":uid(),"decision":"accept"}))
        .is_none());
    assert_eq!(
        e.decide(&json!({"requestId":id,"expectedTurnId":f.prompt,"decision":"accept"}))
            .as_deref(),
        Some("b")
    );
    assert_eq!(pending.try_recv(), Ok("allow"));
    assert!(!e.blocked());
    f.event(&mut e, "Stop", json!({}));
    assert!(f.event(&mut e, "PermissionRequest", ask).0.is_none());
}

#[test]
fn secrets_and_ambiguous_tools_are_not_exposed() {
    let f = Fixture::new();
    let mut e = f.live();
    for arg in [
        "api_key=demo",
        "cmd --api-key demo",
        "Bearer test",
        "{\"authorization\":\"demo\"}",
        "x\u{202e}",
        "x".repeat(9000).as_str(),
    ] {
        let fields = json!({"tool":"Bash","toolId":uid(),"input":{"command":arg}});
        f.event(&mut e, "PreToolUse", fields.clone());
        assert!(f.event(&mut e, "PermissionRequest", fields).0.is_none());
    }
    assert!(!e.state().to_string().contains("demo"));
    assert!(!e.state().to_string().contains(&f.token));
}

#[test]
fn child_lifecycle_and_paired_topic_proof_have_no_private_payload() {
    let f = Fixture::new();
    let mut e = f.live();
    f.event(
        &mut e,
        "SubagentStart",
        json!({"child":"c","token":"wrong"}),
    );
    assert!(e.state()["capabilities"]["native"].is_null());
    for (name, n) in [
        ("SubagentStart", 1),
        ("SubagentStop", 0),
        ("SubagentStart", 0),
    ] {
        f.event(&mut e, name, json!({"child":"c"}));
        assert_eq!(
            e.state()["capabilities"]["native"]["subagents"]["running"],
            n
        );
    }
    let message = uid();
    let proof = uid();
    let input = json!({"hook_event_name":"PostToolUse","session_id":f.sid,"prompt_id":f.prompt,"tool_name":TOPIC_POST,"tool_use_id":"p",
        "tool_response":json!({"data":{"id":message,"notification":{"proof":proof}}}).to_string(),"tool_input":{"content":"hidden"}});
    let post = wire::reduce(&input, "pipe", &f.token).unwrap();
    assert!(!post.to_string().contains("hidden"));
    f.event(&mut e, "PostToolUse", post.clone());
    assert!(f.origins.lock().unwrap().is_empty());
    f.event(
        &mut e,
        "PreToolUse",
        json!({"toolId":"p","tool":TOPIC_POST}),
    );
    f.event(&mut e, "PostToolUse", post.clone());
    f.event(&mut e, "PostToolUse", post);
    assert_eq!(f.origins.lock().unwrap().len(), 1);
    assert!(!json!(e.flush()).to_string().contains(&proof));
    let child = json!({"hook_event_name":"SubagentStop","session_id":f.sid,"agent_id":"a","delta":"hidden","agent_transcript_path":"hidden"});
    assert!(!wire::reduce(&child, "pipe", &f.token)
        .unwrap()
        .to_string()
        .contains("hidden"));
}

#[test]
fn parent_tool_result_is_visible_but_child_notification_is_not_a_prompt() {
    let f = Fixture::new();
    let mut timeline = history::Timeline::default();
    let mut assistant = f.user();
    assistant["type"] = json!("assistant");
    assistant["message"] =
        json!({"role":"assistant","content":[{"type":"tool_use","name":"Agent","id":"child"}]});
    timeline.consume(vec![assistant], &f.grant.cwd);
    let mut result = f.user();
    result["message"]["content"] =
        json!([{"type":"tool_result","tool_use_id":"child","content":"secret"}]);
    let mut notification = f.user();
    notification["origin"] = json!({"kind":"task-notification","producer":"session-task"});
    notification["message"]["content"] = json!("<tool-use-id>child</tool-use-id>synthetic");
    let mut ordinary = result.clone();
    ordinary["message"]["content"] =
        json!([{"type":"tool_result","tool_use_id":"read","content":"public"}]);
    let out = timeline.consume(vec![result, notification, ordinary], &f.grant.cwd);
    let body = json!(out.messages).to_string();
    assert!(body.contains("public") && body.contains("secret"));
    assert!(!body.contains("synthetic"));
    assert_eq!(out.messages.len(), 2);
}

#[test]
fn tool_blocks_survive_flush_replay_and_failure_without_becoming_receipts() -> Result<()> {
    let f = Fixture::new();
    let mut e = f.live();
    e.flush();
    let mut request = f.user();
    request["type"] = json!("assistant");
    request["message"] = json!({"role":"assistant","content":[
        {"type":"text","text":"secret=visible"},
        {"type":"tool_use","name":"Bash","id":"one","input":{"command":"echo abc"}},
        {"type":"thinking","thinking":"not-visible"},
        {"type":"tool_use","name":TOPIC_POST,"id":"two","input":{"content":"line\n2"}}
    ]});
    f.append(&request);
    let mut result = f.user();
    result["message"]["content"] = json!([
        {"type":"tool_result","tool_use_id":"one","is_error":true,"content":"failed\ncommand"},
        {"type":"tool_result","tool_use_id":"two","content":[
            {"type":"text","text":"{\"notification\":{\"proof\":\"example\"}}"},
            {"type":"thinking","thinking":"not-visible"}
        ]}
    ]);
    f.append(&result);
    e.refresh()?;
    let frames = e.flush();
    let rows = frames[0]["messages"].as_array().unwrap();
    assert_eq!(rows.len(), 5);
    assert_eq!(
        rows.iter()
            .map(|m| s(m, "messageId"))
            .collect::<HashSet<_>>()
            .len(),
        5
    );
    let fields = |m: &Value| {
        serde_json::from_str::<Value>(s(m, "text").split_once('\n').unwrap().1).unwrap()
    };
    let tools: Vec<_> = rows.iter().filter(|m| m["role"] == "tool").collect();
    assert_eq!(tools.len(), 4);
    assert!(tools
        .iter()
        .any(|r| fields(r)["input"]["command"] == "echo abc"));
    assert!(tools.iter().any(|r| fields(r)["callId"] == "one"
        && fields(r)["output"] == "failed\ncommand"
        && r["status"] == "failed"));
    assert!(tools
        .iter()
        .any(|r| fields(r)["output"][0]["text"] == "{\"notification\":{\"proof\":\"example\"}}"));
    assert!(rows.iter().any(|m| m["text"] == "secret=visible"));
    assert!(!json!(rows).to_string().contains("not-visible"));
    let mut replay = Session::new(&f.ctx(), &f.sid, f.grant.clone(), clock());
    replay.file = Some(f.path.clone());
    replay.open(&f.ctx(), None)?;
    let replay = replay.flush();
    for row in rows {
        assert!(replay[0]["messages"].as_array().unwrap().contains(row));
    }
    assert!(f.origins.lock().unwrap().is_empty());
    Ok(())
}

#[test]
fn tool_line_larger_than_a_page_round_trips_in_both_directions() -> Result<()> {
    let f = Fixture::new();
    f.append(&f.user());
    let offset = fs::metadata(&f.path)?.len();
    let mut result = f.user();
    let text = format!("{}tail", "x".repeat(files::PAGE as usize));
    result["message"]["content"] =
        json!([{"type":"tool_result","tool_use_id":"large","content":text}]);
    f.append(&result);
    for range in [files::Range::Forward(offset), files::Range::Back(None)] {
        let page = files::read(&f.path, &f.sid, range, files::PAGE)?;
        assert!(!page.gap);
        assert_eq!(page.next, page.size);
        let out = history::Timeline::default().consume(page.rows, &f.grant.cwd);
        let row = out.messages.last().unwrap();
        let fields: Value = serde_json::from_str(s(row, "text").split_once('\n').unwrap().1)?;
        assert_eq!(fields["output"], text);
        assert!(row.get("truncated").is_none());
    }
    Ok(())
}

#[test]
fn persisted_binding_is_limited_to_same_process_and_workspace() -> Result<()> {
    let f = Fixture::new();
    let old = f.live();
    let mut e = Session::new(&f.ctx(), &f.sid, f.grant.clone(), clock());
    e.observe(&f.ctx(), old.instance.clone(), true)?;
    assert_eq!(e.token, Some(f.token.clone()));
    assert_ne!(e.runtime, old.runtime);
    let mut next = old.instance.active().unwrap().clone();
    next.identity = uid();
    e.observe(&f.ctx(), Occupant::Process(next), true)?;
    assert!(e.token.is_none());
    e.observe(&f.ctx(), Occupant::Conflict, true)?;
    assert_eq!(e.state()["phase"], "unknown");
    assert_eq!(e.state()["capabilities"]["claude"], "waiting");
    Ok(())
}

#[tokio::test]
async fn local_peer_rejects_replaced_secret_and_never_answers_non_approval() -> Result<()> {
    let f = Fixture::new();
    let core = f.core();
    let connection = wire::Connection::new();
    wire::listen(&core, connection.clone(), core.stop.child_token())?;
    let event = json!({"name":"SessionEnd","sid":f.sid});
    let mut bad = serde_json::to_value(&connection)?;
    bad["secret"] = json!(uid());
    assert!(wire::exchange(&serde_json::from_value(bad)?, &event)
        .await
        .is_err());
    assert!(wire::exchange(&connection, &event).await?.is_none());
    core.stop.cancel();
    Ok(())
}

#[tokio::test]
async fn remote_stop_is_unsupported_even_with_a_valid_target() -> Result<()> {
    let f = Fixture::new();
    let core = f.core();
    let target = {
        let mut state = core.state();
        state.bin = Some(f.home.join("unused"));
        let e = core.register(&mut state, &f.sid, &f.grant.cwd, clock(), None)?;
        f.grant.target(&f.sid, &e.runtime)
    };
    let stop = Ticket {
        cancel: CancellationToken::new(),
        command: json!({"commandId":uid(),"target":target,"expiresAt":iso(clock()+30000),
                        "action":{"kind":"stop","expectedTurnId":f.prompt}}),
    };
    assert_eq!(
        Claude(core).execute(stop.clone()).await?,
        stop.reject("unsupported")
    );
    let live = f.live().state();
    assert_eq!(live["capabilities"]["stop"], false);
    let mut action = json!({"mode":"auto","expectedTurnId":live["turnId"]});
    assert_eq!(common::plan_send(&live, &action), Ok("native"));
    action["mode"] = json!("steer");
    assert_eq!(common::plan_send(&live, &action), Err("unsupported"));
    Ok(())
}

#[test]
fn pending_hook_cannot_be_answered_after_a_new_prompt_or_process() -> Result<()> {
    for restart in [false, true] {
        let f = Fixture::new();
        let mut e = f.live();
        let tool = json!({"tool":"Read","toolId":"r","input":{"file_path":"sample"}});
        f.event(&mut e, "PreToolUse", tool.clone());
        let (request, mut rx) = f.event(&mut e, "PermissionRequest", tool);
        let request = request.unwrap();
        if restart {
            let mut next = e.instance.active().unwrap().clone();
            next.identity = uid();
            e.observe(&f.ctx(), Occupant::Process(next), true)?;
            assert!(e.token.is_none());
        } else {
            f.event(&mut e, "UserPromptSubmit", json!({"prompt":uid()}));
        }
        assert!(e
            .decide(&json!({"requestId":request,"expectedTurnId":f.prompt,"decision":"accept"}))
            .is_none());
        assert_eq!(rx.try_recv(), Err(oneshot::error::TryRecvError::Closed));
        assert_eq!(e.state()["approvals"], json!([]));
    }
    Ok(())
}

#[test]
fn stopping_or_losing_permissions_clears_pending_requests() -> Result<()> {
    let f = Fixture::new();
    let mut e = f.live();
    let tool = json!({"tool":"Read","toolId":"r","input":{"file_path":"sample"}});
    f.event(&mut e, "PreToolUse", tool.clone());
    let (request, mut rx) = f.event(&mut e, "PermissionRequest", tool);
    assert!(request.is_some() && e.blocked());
    e.observe(&f.ctx(), e.instance.clone(), false)?;
    assert!(!e.blocked());
    assert_eq!(rx.try_recv(), Err(oneshot::error::TryRecvError::Closed));
    assert!(e.token.is_none());
    assert!(e.state()["approvals"].as_array().unwrap().is_empty());
    Ok(())
}
