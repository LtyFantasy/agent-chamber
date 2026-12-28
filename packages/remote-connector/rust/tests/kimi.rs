//! Isolated Kimi regression tests. Native smoke is opt-in and uses only a
//! disposable profile and a mock model. See tests/kimi-smoke.cjs for usage.
use anyhow::{anyhow, bail, ensure, Context, Result};
use async_trait::async_trait;
use chamber_connector::{
    adapter::{uid, Adapter, Grant, Host, Ticket},
    common::directory,
    kimi,
};
use serde_json::{json, Value as V};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    time::{sleep, timeout},
};
use tokio_util::sync::CancellationToken;

struct Fixture {
    _tmp: tempfile::TempDir,
    user: PathBuf,
    grant: Grant,
    other: Grant,
    enabled: AtomicBool,
    both: bool,
    frames: Mutex<Vec<V>>,
    store: Mutex<HashMap<String, V>>,
    downloads: Mutex<HashMap<String, Vec<u8>>>,
    uploads: Mutex<HashMap<String, Vec<u8>>>,
}
impl Fixture {
    fn setup(harness: &str, both: bool) -> Result<Arc<Self>> {
        let root = tempfile::Builder::new().prefix("rh24-kimi-").tempdir()?;
        let user = dunce::canonicalize(root.path())?;
        fs::create_dir(user.join("project"))?;
        let (cwd, identity) = directory(&user.join("project"))?;
        let grant = Grant {
            cwd,
            identity,
            view: json!({"installationId":uid(),"workspaceId":uid(),"harness":harness,"label":"QA","create":true}),
        };
        let mut other = grant.clone();
        other.view["harness"] = json!(if harness == "kimi-web" {
            "kimi-desktop"
        } else {
            "kimi-web"
        });
        other.view["installationId"] = json!(uid());
        other.view["workspaceId"] = json!(uid());
        Ok(Arc::new(Self {
            user,
            grant,
            other,
            _tmp: root,
            enabled: AtomicBool::new(true),
            both,
            frames: Default::default(),
            store: Default::default(),
            downloads: Default::default(),
            uploads: Default::default(),
        }))
    }
    fn last(&self) -> V {
        self.frames
            .lock()
            .unwrap()
            .last()
            .map(|v| v["session"].clone())
            .unwrap_or_default()
    }
    fn messages(&self) -> Vec<V> {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .flat_map(|v| v["messages"].as_array().unwrap().clone())
            .collect()
    }
    fn target(&self) -> V {
        let s = self.last();
        self.grant.target(
            s["nativeId"].as_str().unwrap(),
            s["runtimeId"].as_str().unwrap(),
        )
    }
    fn ticket(&self, action: V) -> Ticket {
        let mut command = json!({"commandId":uid(),"expiresAt":(chrono::Utc::now()+chrono::Duration::seconds(35)).to_rfc3339(),"action":action});
        if action["kind"] != "create" {
            command["target"] = self.target()
        }
        Ticket {
            command,
            cancel: CancellationToken::new(),
        }
    }
    async fn run(&self, adapter: &Arc<dyn Adapter>, action: V) -> Result<V> {
        let result = timeout(
            Duration::from_secs(36),
            adapter.execute(self.ticket(action.clone())),
        )
        .await??;
        ensure!(
            result["state"] == "applied"
                || ((action["kind"] == "send"
                    || action["kind"] == "compact"
                    || action["kind"] == "stop")
                    && matches!(result["state"].as_str(), Some("queued" | "accepted"))),
            "{} failed: {result}, phase {}",
            action["kind"],
            self.last()["phase"]
        );
        Ok(result)
    }
    async fn until(&self, stage: &str, check: impl Fn(&V) -> bool) -> Result<()> {
        timeout(Duration::from_secs(24), async {
            loop {
                if check(&self.last()) {
                    return;
                }
                sleep(Duration::from_millis(40)).await;
            }
        })
        .await
        .map_err(|_| {
            anyhow!(
                "timeout at {stage}, phase {} native {} controls {} messages {}",
                self.last()["phase"],
                self.last()["capabilities"]["native"],
                self.last()["capabilities"]["controls"],
                self.messages().len()
            )
        })
    }
}
#[async_trait]
impl Host for Fixture {
    fn state_dir(&self) -> PathBuf {
        self.user.join("test")
    }
    fn home(&self) -> PathBuf {
        self.user.clone()
    }
    fn stream_id(&self) -> String {
        "fixture".into()
    }
    fn load(&self, key: &str) -> Option<V> {
        self.store.lock().unwrap().get(key).cloned()
    }
    fn save(&self, key: &str, value: &V) -> Result<()> {
        self.store.lock().unwrap().insert(key.into(), value.clone());
        Ok(())
    }
    fn enabled(&self, h: &str) -> bool {
        self.enabled.load(Ordering::Relaxed)
            && (self.grant.view["harness"] == h || self.both && self.other.view["harness"] == h)
    }
    fn grants(&self, h: &str) -> Vec<Grant> {
        self.resolve(h, &self.grant.cwd).into_iter().collect()
    }
    fn resolve(&self, h: &str, p: &Path) -> Option<Grant> {
        (self.enabled(h) && p == self.grant.cwd).then(|| {
            if self.grant.view["harness"] == h {
                self.grant.clone()
            } else {
                self.other.clone()
            }
        })
    }
    fn allowed(&self, g: &Grant) -> bool {
        g.view["harness"].as_str().is_some_and(|h| self.enabled(h))
            && directory(&g.cwd).is_ok_and(|(p, id)| p == g.cwd && id == g.identity)
    }
    async fn publish(&self, frame: V) -> Result<u64> {
        ensure!(
            frame.to_string().len() < 512 * 1024
                && frame["messages"].as_array().is_some_and(|a| a.len() <= 200),
            "bad frame"
        );
        let mut frames = self.frames.lock().unwrap();
        frames.push(frame);
        Ok(frames.len() as u64)
    }
    fn origin(&self, _: V) {
        panic!("no real Topic in fixture")
    }
    async fn download(&self, _: &str, part: &V) -> Result<Vec<u8>> {
        self.downloads
            .lock()
            .unwrap()
            .get(part["id"].as_str().unwrap())
            .cloned()
            .ok_or_else(|| anyhow!("missing test attachment"))
    }
    async fn upload(&self, target: &V, id: &str, _: &str, _: &str, bytes: Vec<u8>) -> Result<V> {
        ensure!(*target == self.target(), "wrong target");
        self.uploads.lock().unwrap().insert(id.into(), bytes);
        Ok(json!({}))
    }
    fn defer_image(
        &self,
        target: V,
        id: String,
        _: String,
        _: String,
        bytes: Vec<u8>,
    ) -> Result<()> {
        ensure!(target == self.target(), "wrong image target");
        self.uploads.lock().unwrap().insert(id, bytes);
        Ok(())
    }
}

fn seed(f: &Fixture, count: u32) -> Result<(PathBuf, PathBuf, String)> {
    let h = f.kimi_home();
    let id = format!("session_{}", uid());
    let session = h.join("sessions/wd_fixture").join(&id);
    let main = session.join("agents/main");
    fs::create_dir_all(&main)?;
    fs::create_dir_all(h.join("database"))?;
    let db = h.join("database/session-index-v5.sqlite");
    let sql = rusqlite::Connection::open(&db)?;
    sql.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE session_summary(id TEXT PRIMARY KEY,project_id TEXT,cwd TEXT,title TEXT,updated_at INTEGER,archived INTEGER,archived_at INTEGER,parent_id TEXT,client_kind TEXT,visibility_mask INTEGER);")?;
    sql.execute("INSERT INTO session_summary VALUES(?1,'wd_fixture',?2,'Fixture',1700000000000,0,NULL,NULL,'cli/web',3)",[id.as_str(),f.grant.cwd.to_str().unwrap()])?;
    fs::write(session.join("state.json"),json!({"id":id,"cwd":f.grant.cwd,"clientKind":"cli/web","archived":false,"version":2,"visibility":["cli","desktop"],"agents":{"main":{"homedir":main,"type":"main"}}}).to_string())?;
    let wire = main.join("wire.jsonl");
    let mut lines = String::from("{\"type\":\"metadata\",\"protocol_version\":\"1.5\"}\n");
    for n in 0..count {
        let at = 1700000000000i64 + i64::from(n) * 100;
        for mut e in [
            json!({"type":"turn.prompt","turnId":n,"promptId":format!("p{n}")}),
            json!({"type":"context.append_message","message":{"role":"user","origin":{"kind":"user"},"content":[{"type":"text","text":format!("user {n}")},{"type":"text","text":"Attached file \"private.txt\" (text/plain, 5 bytes): files/private.txt — open it with the Read tool"},{"type":"text","text":"internal","meta":{"source":"hook"}}]}}),
            json!({"type":"context.append_loop_event","event":{"type":"step.begin","uuid":format!("s{n}"),"turnId":n}}),
            json!({"type":"context.append_loop_event","event":{"type":"content.part","stepUuid":format!("s{n}"),"part":{"type":"think","text":"internal"}}}),
            json!({"type":"context.append_loop_event","event":{"type":"content.part","stepUuid":format!("s{n}"),"part":{"type":"text","text":format!("reply {n}")}}}),
            json!({"type":"turn.ended","turnId":n}),
        ] {
            e["agentId"] = json!("main");
            e["time"] = json!(at);
            lines.push_str(&e.to_string());
            lines.push('\n');
        }
    }
    fs::write(&wire, lines)?;
    Ok((db, wire, id))
}

#[tokio::test]
async fn metadata_history_paging_and_wal_revocation() -> Result<()> {
    let f = Fixture::setup("kimi-web", true)?;
    let (db, _, id) = seed(&f, 30)?;
    let k = kimi::new(f.clone());
    k.discover().await?;
    assert_eq!(f.frames.lock().unwrap().len(), 1);
    assert_eq!(f.last()["installationId"], f.grant.view["installationId"]);
    assert_eq!(f.last()["capabilities"]["offline"], "catalog");
    assert!(f.messages().is_empty() && k.presence().is_empty());
    let mut wake =
        f.ticket(json!({"kind":"send","mode":"auto","text":"no launch","expectedTurnId":null}));
    wake.command["idleWake"] = json!(true);
    assert_eq!(k.execute(wake).await?["state"], "rejected");
    assert!(f.messages().is_empty() && k.presence().is_empty());
    assert!(!db.with_extension("sqlite-shm").exists());
    f.run(&k, json!({"kind":"open"})).await?;
    let msgs = f.messages();
    assert_eq!(msgs.len(), 50);
    assert_eq!(msgs[0]["text"], "user 5");
    assert_eq!(msgs[49]["text"], "reply 29");
    assert!(!json!(msgs).to_string().contains("internal"));
    let page = f.last()["capabilities"]["historyPage"].clone();
    assert!(page.is_string());
    let a = json!({"kind":"open","historyPage":page});
    f.run(&k, a.clone()).await?;
    let msgs = f.messages();
    assert_eq!(msgs.len(), 60);
    assert_eq!(msgs[50]["text"], "user 0");
    assert_eq!(
        msgs[51]["messageId"],
        format!("{}:s0:1", msgs[50]["turnId"].as_str().unwrap())
    );
    assert_eq!(k.execute(f.ticket(a)).await?["reason"], "stale_target");
    let sql = rusqlite::Connection::open(db)?;
    sql.execute("UPDATE session_summary SET archived=1 WHERE id=?1", [id])?;
    k.discover().await?;
    assert_eq!(f.last()["phase"], "unknown");
    assert!(f.last()["capabilities"]["offline"].is_null());
    k.close().await;
    Ok(())
}

#[tokio::test]
async fn offline_tools_replay_beyond_cursor_without_raw_context() -> Result<()> {
    let f = Fixture::setup("kimi-web", false)?;
    let (_, wire, _) = seed(&f, 1)?;
    let original = fs::read_to_string(&wire)?;
    let mut rows = original
        .lines()
        .map(serde_json::from_str::<V>)
        .collect::<Result<Vec<_>, _>>()?;
    let end = rows.pop().unwrap();
    let prompt = format!(
        "Attached file preview\npassword=  {}  ",
        "原".repeat(33_000)
    );
    rows[2]["message"]["content"][0]["text"] = json!(prompt);
    let loop_event = |event: V| json!({"type":"context.append_loop_event","agentId":"main","time":1700000000001i64,"event":event});
    let call = loop_event(
        json!({"type":"tool.call","stepUuid":"s0","uuid":"uuid-1","turnId":"0","toolCallId":"call1",
        "name":"Shell","args":{"command":"echo secret=demo"},"extras":{"reasoning":"internal"}}),
    );
    rows.push(call.clone());
    for n in 2..52 {
        rows.push(loop_event(json!({"type":"content.part","stepUuid":"s0","block":n,"part":{"type":"text","text":"Bearer visible"}})));
    }
    rows.push(loop_event(json!({"type":"tool.result","toolCallId":"call1","parentUuid":"other","result":{"output":"internal"}})));
    rows.push(loop_event(json!({"type":"tool.result","toolCallId":"call1","parentUuid":"uuid-1","result":{"isError":true,"output":[
        {"type":"text","text":"failed:\n"},{"type":"think","text":"internal"},{"type":"text","text":"api_key=demo"}
    ]}})));
    rows.push(end.clone());
    // A later undo removes the whole turn including its tool row.
    rows.extend([
        rows[1].clone(),
        rows[2].clone(),
        rows[3].clone(),
        call,
        end,
        json!({"agentId":"main","type":"context.undo","count":1}),
    ]);
    let mut data = original + "{\"agentId\":\"main\",\"type\":\"context.clear\"}\n";
    for row in &rows[1..] {
        data.push_str(&row.to_string());
        data.push('\n');
    }
    fs::write(wire, data)?;
    let k = kimi::new(f.clone());
    k.discover().await?;
    f.run(&k, json!({"kind":"open"})).await?;
    let page = f.last()["capabilities"]["historyPage"].clone();
    assert!(page.is_string());
    f.run(&k, json!({"kind":"open","historyPage":page})).await?;
    let messages = f.messages();
    assert_eq!(messages.len(), 53);
    assert_eq!(messages[0]["text"], "Bearer visible");
    assert_eq!(messages[50]["text"], prompt);
    let tool = &messages[52];
    assert_eq!(
        tool["messageId"],
        format!("{}:call1", messages[50]["turnId"].as_str().unwrap())
    );
    assert_eq!(tool["status"], "failed");
    let (label, details) = tool["text"].as_str().unwrap().split_once('\n').unwrap();
    assert_eq!(label, "Command · failed");
    let details: V = serde_json::from_str(details)?;
    assert_eq!(details["input"]["command"], "echo secret=demo");
    assert_eq!(details["error"], "failed:\napi_key=demo");
    assert!(!json!(messages).to_string().contains("internal"));
    k.close().await;
    Ok(())
}

#[tokio::test]
async fn forged_history_or_expired_lease_never_opens() -> Result<()> {
    let f = Fixture::setup("kimi-web", false)?;
    let (_, wire, _) = seed(&f, 1)?;
    let k = kimi::new(f.clone());
    k.discover().await?;
    let t = f.ticket(json!({"kind":"open"}));
    t.cancel.cancel();
    assert_eq!(k.execute(t).await?["reason"], "expired");
    let other = wire.with_file_name("replaced");
    fs::hard_link(&wire, &other)?;
    assert_eq!(
        k.execute(f.ticket(json!({"kind":"open"}))).await?["state"],
        "rejected"
    );
    fs::remove_file(other)?;
    for tail in [
        "{",
        r#"{"agentId":"main","type":"forked"}"#,
        r#"{"agentId":"main","type":"context.undo","count":0}"#,
    ] {
        fs::write(
            &wire,
            format!("{{\"type\":\"metadata\",\"protocol_version\":\"1.5\"}}\n{tail}"),
        )?;
        assert_eq!(
            k.execute(f.ticket(json!({"kind":"open"}))).await?["state"],
            "rejected"
        );
    }
    assert!(f.messages().is_empty());
    k.close().await;
    Ok(())
}

struct Native {
    fixture: tokio::process::Child,
    writer: tokio::process::ChildStdin,
    replies: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
}
impl Native {
    fn new(f: &Fixture, mode: &str, bin: &Path) -> Result<Self> {
        use std::process::Stdio;
        ensure!(
            bin.is_absolute() && bin.is_file(),
            "set RH_KIMI_BIN to a verified absolute path"
        );
        let mut fixture = tokio::process::Command::new("node")
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/kimi-smoke.cjs"))
            .arg(&f.user)
            .arg(mode)
            .arg(bin)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let writer = fixture.stdin.take().unwrap();
        let replies = BufReader::new(fixture.stdout.take().unwrap()).lines();
        Ok(Self {
            fixture,
            writer,
            replies,
        })
    }
    async fn rpc(&mut self, op: &str, id: &V) -> Result<V> {
        let mut line = json!({"op":op,"id":id}).to_string();
        line.push('\n');
        self.writer.write_all(line.as_bytes()).await?;
        let data = timeout(Duration::from_secs(30), self.replies.next_line())
            .await??
            .ok_or_else(|| anyhow!("fixture ended at {op}"))?;
        Ok(serde_json::from_str(&data)?)
    }
    async fn quit(mut self) -> Result<()> {
        self.writer.shutdown().await?;
        drop(self.writer);
        ensure!(
            timeout(Duration::from_secs(15), self.fixture.wait())
                .await??
                .success(),
            "fixture failed"
        );
        Ok(())
    }
}

async fn smoke(f: &Arc<Fixture>, n: &mut Native, k: &Arc<dyn Adapter>) -> Result<()> {
    let meta = n.rpc("start", &V::Null).await?;
    eprintln!("isolated native Kimi {}", meta["version"]);
    k.discover().await?;
    ensure!(f.last().is_null(), "nonempty test account");
    let created=f.run(k,json!({"kind":"create","installationId":f.grant.view["installationId"],"workspaceId":f.grant.view["workspaceId"],"access":"native"})).await?;
    let id = created["created"]["nativeId"].clone();
    f.until("created idle", |s| {
        s["nativeId"] == id && s["phase"] == "idle"
    })
    .await?;
    ensure!(
        f.last()["capabilities"]["controls"]["model"] == "flash",
        "unexpected model"
    );
    f.run(
        k,
        json!({"kind":"send","expectedTurnId":null,"mode":"auto","text":"RH20-A"}),
    )
    .await?;
    f.until("first reply", |s| {
        s["phase"] == "idle"
            && f.messages()
                .iter()
                .any(|m| m["text"] == "OK-RH20-A" && m["status"] == "completed")
    })
    .await?;
    sleep(Duration::from_millis(750)).await;
    let expected = n.rpc("history", &id).await?;
    ensure!(
        expected["items"][1][1] == "OK-RH20-A",
        "missing native reply"
    );
    let old = f.ticket(json!({"kind":"open"}));
    n.rpc("stop", &id).await?;
    f.frames.lock().unwrap().clear();
    k.discover().await?;
    ensure!(
        f.last()["capabilities"]["offline"] == "catalog" && f.messages().is_empty(),
        "offline catalog"
    );
    f.run(k, json!({"kind":"open"})).await?;
    let actual = f
        .messages()
        .iter()
        .map(|m| json!([m["messageId"], m["text"]]))
        .collect::<Vec<_>>();
    ensure!(json!(actual) == expected["items"], "wire ID mismatch");
    ensure!(
        f.last()["capabilities"]["resume"] == true,
        "no installed resume target"
    );
    eprintln!("PASS create, prompt, offline catalog + native history IDs");
    let resume = f.ticket(json!({"kind":"open","resume":true}));
    // A real service returns in the gap. Verify it is reused, without spawning
    // another Desktop or inheriting the invoking user's process environment.
    n.rpc("start", &id).await?;
    let result = k.execute(resume).await?;
    ensure!(
        result["state"] == "applied" && result["resumedRuntimeId"] == f.last()["runtimeId"],
        "resume failed {result}"
    );
    ensure!(
        k.execute(old).await?["reason"] == "stale_target",
        "stale command routed"
    );
    f.run(
        k,
        json!({"kind":"send","expectedTurnId":null,"mode":"auto","text":"RH20-B"}),
    )
    .await?;
    f.until("continuation", |s| {
        s["phase"] == "idle"
            && f.messages()
                .iter()
                .any(|m| m["text"] == "OK-RH20-B" && m["status"] == "completed")
    })
    .await?;
    let trace = n.rpc("trace", &id).await?;
    ensure!(
        trace["calls"] == json!([["RH20-A"], ["RH20-A", "OK-RH20-A", "RH20-B"]]),
        "context missing or replayed"
    );
    eprintln!("PASS reused KAP, stale runtime rejection, exactly one continuation");
    let rename =
        json!({"kind":"rename","expectedTitle":f.last()["title"],"title":"RH24 · 临时会话"});
    f.run(k, rename.clone()).await?;
    ensure!(
        n.rpc("history", &id).await?["title"] == rename["title"],
        "missing native rename"
    );
    ensure!(
        k.execute(f.ticket(rename)).await?["reason"] == "stale_target",
        "stale rename"
    );
    let goal = |s: &V| s["capabilities"]["native"]["goal"].clone();
    n.rpc("goal", &id).await?;
    for (operation, after) in [
        ("pause", json!("paused")),
        ("resume", json!("active")),
        ("cancel", V::Null),
    ] {
        f.until(operation, |s| {
            goal(s)["operations"]
                .as_array()
                .is_some_and(|a| a.contains(&json!(operation)))
        })
        .await?;
        let revision = goal(&f.last())["revision"].clone();
        f.run(
            k,
            json!({"kind":"goal","operation":operation,"expectedRevision":revision}),
        )
        .await?;
        ensure!(
            goal(&f.last())["status"] == after,
            "wrong goal state {operation}"
        );
        if operation == "resume" {
            f.until("resumed", |s| s["phase"] == "active").await?
        }
    }
    eprintln!("PASS native rename, pause, resume and goal cancellation");
    n.rpc("normal", &id).await?;
    f.until("before child", |s| s["phase"] == "idle").await?;
    f.run(
        k,
        json!({"kind":"send","expectedTurnId":null,"mode":"auto","text":"RH22-START-AGENT"}),
    )
    .await?;
    let stats = |s: &V| s["capabilities"]["native"]["subagents"].clone();
    f.until("agent", |s| {
        stats(s)["running"] == 1 || s["approvals"][0]["requestId"].is_string()
    })
    .await?;
    if f.last()["phase"] == "approval" {
        let req = n.rpc("approve-child", &id).await?;
        let s = f.last();
        ensure!(
            s["approvals"][0]["requestId"] == req["request"] && k.handover_blocked(),
            "wrong approval"
        );
        f.run(k,json!({"kind":"approve","requestId":req["request"],"expectedTurnId":s["turnId"],"decision":"accept"})).await?;
    }
    f.until("child running", |s| {
        stats(s) == json!({"running":1,"dispatched":1})
    })
    .await?;
    n.rpc("finish", &id).await?;
    f.until("child completed", |s| {
        s["phase"] == "idle" && stats(s) == json!({"running":0,"dispatched":1})
    })
    .await?;
    // The parent can see its Agent call and returned answer. A child event
    // must never become a separate parent user or assistant message.
    let mut returned = false;
    for message in f.messages() {
        let body = message["text"].as_str().unwrap_or_default();
        if !body.contains("RH22-private-child") {
            continue;
        }
        ensure!(message["role"] == "tool", "foreign child dialogue");
        let (_, raw) = body.split_once('\n').context("missing tool details")?;
        let fields: V = serde_json::from_str(raw)?;
        ensure!(fields["name"] == "Agent", "foreign tool");
        if message["status"] == "completed" {
            ensure!(
                body.contains("RH22-private-child-label")
                    && body.contains("RH22-private-child-prompt"),
                "missing native Agent input"
            );
            returned |= fields["output"]
                .to_string()
                .contains("RH22-private-child-result");
        }
    }
    ensure!(returned, "missing native Agent output");
    eprintln!("PASS child dispatch, parent-visible tool input and output, distinct transcripts");
    controls_and_media(f, n, k, &id).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "needs isolated Desktop or Web installation"]
async fn native_loopback() -> Result<()> {
    isolated(false).await
}

#[tokio::test]
#[ignore = "needs isolated Desktop or Web installation"]
async fn native_idle_wake() -> Result<()> {
    isolated(true).await
}

async fn idle_wake(f: &Arc<Fixture>, n: &mut Native, k: &Arc<dyn Adapter>) -> Result<()> {
    let meta = n.rpc("start", &V::Null).await?;
    let id = n.rpc("seed", &V::Null).await?["id"].clone();
    k.discover().await?;
    ensure!(
        id.is_string()
            && f.last()["nativeId"] == id
            && f.last()["capabilities"]["send"] == false
            && f.messages().is_empty()
            && k.presence()
                .iter()
                .any(|p| p["nativeId"] == id && p["phase"] == "idle"),
        "missing unopened KAP writer: {}",
        f.last()
    );
    let a = json!({"kind":"send","expectedTurnId":null,"mode":"auto","text":"RH20-B"});
    ensure!(
        k.execute(f.ticket(a.clone())).await?["reason"] == "open_required",
        "ordinary send opened a channel"
    );
    let mut wake = f.ticket(a);
    wake.command["idleWake"] = json!(true);
    let result = k.execute(wake).await?;
    ensure!(
        (result["state"] == "applied" && result["delivery"] == "newTurn")
            || (result["state"] == "accepted" && result["delivery"] == "native"),
        "wake failed {result}"
    );
    f.until("wake reply", |s| {
        s["nativeId"] == id
            && s["phase"] == "idle"
            && f.messages()
                .iter()
                .any(|m| m["text"] == "OK-RH20-B" && m["status"] == "completed")
    })
    .await?;
    ensure!(
        n.rpc("history", &id).await?["items"][1][1] == "OK-RH20-B"
            && n.rpc("trace", &id).await?["calls"]
                == json!([["RH20-A"], ["RH20-A", "OK-RH20-A", "RH20-B"]]),
        "lost context or duplicate prompt"
    );
    ensure!(
        !f.store
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.starts_with("kimi.open.")),
        "persisted Web open"
    );
    eprintln!(
        "PASS Kimi {} idle wake {} / {}, native continuation once",
        meta["version"], result["state"], result["delivery"]
    );
    Ok(())
}

async fn isolated(wake: bool) -> Result<()> {
    let mode = std::env::var("RH_KIMI_MODE")?;
    let harness = match mode.as_str() {
        "desktop" => "kimi-desktop",
        "web" => "kimi-web",
        _ => bail!("invalid RH_KIMI_MODE"),
    };
    let f = Fixture::setup(harness, false)?;
    let mut n = Native::new(&f, &mode, Path::new(&std::env::var("RH_KIMI_BIN")?))?;
    let k = kimi::new(f.clone());
    let result = if wake {
        idle_wake(&f, &mut n, &k).await
    } else {
        smoke(&f, &mut n, &k).await
    };
    k.close().await;
    let quit = n.quit().await;
    result?;
    quit
}
async fn controls_and_media(
    f: &Fixture,
    n: &mut Native,
    k: &Arc<dyn Adapter>,
    id: &V,
) -> Result<()> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    for change in [
        json!({"type":"access","value":"auto"}),
        json!({"type":"access","value":"manual"}),
        json!({"type":"model","value":"another","effort":"high"}),
        json!({"type":"effort","value":"off"}),
    ] {
        f.run(k, json!({"kind":"settings","change":change})).await?;
        let cap = &f.last()["capabilities"];
        match change["type"].as_str() {
            Some("access") => ensure!(cap["access"]["nativeMode"] == change["value"], "access"),
            Some("model") => ensure!(
                cap["controls"]["model"] == "another" && cap["controls"]["effort"] == "high",
                "model"
            ),
            _ => ensure!(cap["controls"]["effort"] == "off", "effort"),
        }
    }
    eprintln!("PASS access, model and effort");
    let png=STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")?;
    for mixed in [false, true] {
        let mut parts = vec![];
        for (name, kind, mime, bytes) in [
            ("phone.png", "image", "image/png", png.clone()),
            ("phone.txt", "file", "text/plain", b"fixture input".to_vec()),
        ] {
            if kind == "file" && !mixed {
                continue;
            }
            let key = uid();
            parts.push(json!({"id":key,"name":name,"kind":kind,"mime":mime,"size":bytes.len(),"status":"ready"}));
            f.downloads.lock().unwrap().insert(key, bytes);
        }
        f.run(k,json!({"kind":"send","expectedTurnId":null,"mode":"auto","text":if mixed{"mixed test"}else{""},"attachments":parts})).await?;
        f.until("attachment echo", |s| {
            s["phase"] == "idle"
                && f.messages()
                    .iter()
                    .any(|m| m["attachments"] == json!(parts))
        })
        .await?;
    }
    n.rpc("media", id).await?;
    let find = || {
        f.messages()
            .into_iter()
            .find(|m| m["text"] == "native test [link](note.txt#L7)" && m["attachments"].is_array())
    };
    f.until("native media", |s| s["phase"] == "idle" && find().is_some())
        .await?;
    let m = find().unwrap();
    let parts = m["attachments"].as_array().unwrap();
    let image = parts
        .iter()
        .find(|a| a["kind"] == "image")
        .ok_or_else(|| anyhow!("missing native image"))?;
    ensure!(
        f.uploads.lock().unwrap().get(image["id"].as_str().unwrap()) == Some(&png),
        "native image bytes"
    );
    ensure!(
        f.uploads.lock().unwrap().len() == 1,
        "read file before click"
    );
    fs::write(f.grant.cwd.join("note.txt"), b"new bytes")?;
    for (name, expected) in [("native.txt", "native body"), ("note.txt", "new bytes")] {
        let file = parts
            .iter()
            .find(|a| a["name"] == name)
            .ok_or_else(|| anyhow!("missing {name}"))?;
        if name == "note.txt" {
            ensure!(file["line"] == 7, "line missing")
        }
        let request = json!({"kind":"fetch","messageId":m["messageId"],"attachmentId":file["id"]});
        let mut bad = request.clone();
        bad["messageId"] = json!("other");
        ensure!(
            k.execute(f.ticket(bad)).await?["state"] == "rejected",
            "cross-message fetch"
        );
        let ack = f.run(k, request).await?;
        ensure!(
            f.uploads.lock().unwrap()[ack["commandId"].as_str().unwrap()] == expected.as_bytes(),
            "fetched wrong file"
        );
    }
    eprintln!("PASS image-only, mixed KAP attachments, stable upload IDs, native image and click-only files");
    let ack = f.run(k, json!({"kind":"compact"})).await?;
    f.until("manual compact", |s| {
        s["phase"] == "idle"
            && s["capabilities"]["controls"]["compaction"]
                == json!({"commandId":ack["commandId"],"status":"completed"})
    })
    .await?;
    eprintln!("PASS native compact");
    n.rpc("slow", id).await?;
    f.run(
        k,
        json!({"kind":"send","expectedTurnId":null,"mode":"auto","text":"long input"}),
    )
    .await?;
    f.until("long turn", |s| s["phase"] == "active").await?;
    let turn = f.last()["turnId"].clone();
    let strict =
        f.ticket(json!({"kind":"send","mode":"steer","expectedTurnId":turn,"text":"strict"}));
    ensure!(
        k.execute(strict).await?["reason"] == "unsupported",
        "strict steer"
    );
    let ack = f
        .run(
            k,
            json!({"kind":"send","mode":"auto","expectedTurnId":turn,"text":"native steer"}),
        )
        .await?;
    ensure!(
        matches!(ack["state"].as_str(), Some("accepted" | "queued")),
        "unproven steer delivery"
    );
    f.until("native steer", |s| {
        s["phase"] == "active" && f.messages().iter().any(|m| m["text"] == "native steer")
    })
    .await?;
    let turn = f.last()["turnId"].clone();
    f.run(k, json!({"kind":"stop","expectedTurnId":turn}))
        .await?;
    f.until("cancelled", |s| s["phase"] == "idle").await?;
    eprintln!("PASS strict steer rejected, native busy send and current-turn stop");
    Ok(())
}
