//! Run only through run.py. Same binary also handles isolated native hooks.
use anyhow::{ensure, Context as _, Result};
use async_trait::async_trait;
use chamber_connector::{
    adapter::{uid, Adapter, Context, Grant, Host, Ticket},
    claude, common,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

struct TestHost {
    home: PathBuf,
    grant: Grant,
    stream: String,
    sid: String,
    updates: Mutex<Vec<Value>>,
    cache: Mutex<HashMap<String, Value>>,
}
#[async_trait]
impl Host for TestHost {
    fn state_dir(&self) -> PathBuf {
        self.home.join("state")
    }
    fn stream_id(&self) -> String {
        self.stream.clone()
    }
    fn load(&self, k: &str) -> Option<Value> {
        self.cache.lock().unwrap().get(k).cloned()
    }
    fn save(&self, k: &str, v: &Value) -> Result<()> {
        self.cache.lock().unwrap().insert(k.into(), v.clone());
        Ok(())
    }
    fn home(&self) -> PathBuf {
        self.home.clone()
    }
    fn enabled(&self, h: &str) -> bool {
        h == "claude-code"
    }
    fn grants(&self, _: &str) -> Vec<Grant> {
        vec![self.grant.clone()]
    }
    fn resolve(&self, h: &str, cwd: &Path) -> Option<Grant> {
        (self.enabled(h) && cwd == self.grant.cwd).then(|| self.grant.clone())
    }
    fn allowed(&self, g: &Grant) -> bool {
        g == &self.grant && common::directory(&g.cwd).is_ok_and(|(_, id)| id == g.identity)
    }
    async fn publish(&self, v: Value) -> Result<u64> {
        ensure!(v["session"]["nativeId"] == self.sid, "unexpected session");
        let marker = env::var("RH24_CLAUDE_PRIVATE")?;
        ensure!(
            !v.to_string().contains(&marker),
            "private child data escaped"
        );
        let mut updates = self.updates.lock().unwrap();
        updates.push(v);
        Ok(updates.len() as u64)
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
impl TestHost {
    fn latest(&self) -> Value {
        self.updates
            .lock()
            .unwrap()
            .last()
            .map(|v| v["session"].clone())
            .unwrap_or_default()
    }
    fn received(&self, text: &str) -> bool {
        self.updates.lock().unwrap().iter().any(|v| {
            v["messages"]
                .as_array()
                .unwrap()
                .iter()
                .any(|m| m["role"] == "assistant" && m["text"] == text)
        })
    }
    fn ticket(&self, action: Value) -> Ticket {
        let state = self.latest();
        let target = self
            .grant
            .target(&self.sid, state["runtimeId"].as_str().unwrap());
        Ticket {
            cancel: CancellationToken::new(),
            command: json!({"action":action,"commandId":uid(),"target":target,
            "expiresAt":(chrono::Utc::now()+chrono::Duration::seconds(32)).to_rfc3339()}),
        }
    }
    async fn wait(&self, a: &dyn Adapter, condition: impl Fn(&Value) -> bool) -> Result<()> {
        for _ in 0..65 {
            if condition(&self.latest()) {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(240)).await;
            a.discover().await?;
        }
        let v = self.latest();
        anyhow::bail!(
            "timed out waiting for session transition, phase={} kind={}",
            v["phase"],
            v["capabilities"]["claude"]
        )
    }
    async fn send(&self, a: &dyn Adapter, text: &str, reply: &str) -> Result<()> {
        // Stop can precede the native registry transition. Wait for both
        // observations, never retry a send whose outcome is uncertain.
        self.wait(a, |v| {
            v["phase"] == "idle"
                && v["capabilities"]["send"] == true
                && a.presence()
                    .iter()
                    .any(|r| r["nativeId"] == self.sid && r["phase"] == "idle")
        })
        .await?;
        let mut action = json!({"kind":"send","mode":"auto","expectedTurnId":null,"text":text});
        if self.latest()["capabilities"]["access"]["claudeMode"].is_null() {
            action["confirmUnknownAccess"] = json!(true);
        }
        let result = a.execute(self.ticket(action)).await?;
        ensure!(
            result["state"] == "accepted" && result["delivery"] == "native",
            "inbox {result}"
        );
        if matches!(text, "RH24-ACCEPT" | "RH24-DECLINE") {
            self.wait(a, |v| v["phase"] == "approval").await?;
            let state = self.latest();
            let ask = &state["approvals"][0];
            let decision = if text == "RH24-ACCEPT" {
                "accept"
            } else {
                "decline"
            };
            ensure!(
                ask["title"] == "Claude Code · Write",
                "unexpected test tool"
            );
            let detail: Value =
                serde_json::from_str(ask["detail"].as_str().context("missing detail")?)?;
            ensure!(
                detail["file_path"] == json!(self.grant.cwd.join(format!("{decision}.txt")))
                    && detail["content"] == "synthetic local fixture",
                "unexpected test approval"
            );
            let result = a
                .execute(self.ticket(
                    json!({"kind":"approve","decision":decision,"requestId":ask["requestId"],
                "expectedTurnId":state["turnId"]}),
                ))
                .await?;
            ensure!(result["state"] == "applied", "approval {decision} {result}");
            println!("PASS real native approval {decision}");
        }
        self.wait(a, |v| self.received(reply) && v["phase"] == "idle")
            .await?;
        println!("PASS native peer input and response {reply}");
        Ok(())
    }
    async fn native_resume(&self, prompt: Option<&str>) -> Result<()> {
        let bin = self.home.join(if cfg!(windows) {
            ".local/bin/claude.exe"
        } else {
            ".local/bin/claude"
        });
        let status = tokio::process::Command::new(bin)
            .args(["--bg", "--resume", &self.sid, "--permission-mode", "manual"])
            .args(prompt)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await?;
        ensure!(status.success(), "manual test resume failed");
        Ok(())
    }

    async fn idle_wake(&self, a: &dyn Adapter) -> Result<()> {
        // SessionStart has no permission_mode. Let Claude's own prompt
        // establish it in this process before the first collaboration send.
        self.native_resume(Some("RH37-NATIVE")).await?;
        self.wait(a, |v| {
            v["capabilities"]["claude"] == "catalog"
                && v["capabilities"]["send"] == false
                && a.presence()
                    .iter()
                    .any(|p| p["nativeId"] == self.sid && p["phase"] == "idle")
        })
        .await?;
        let action =
            json!({"kind":"send","mode":"auto","expectedTurnId":null,"text":"RH24-SECOND"});
        ensure!(
            a.execute(self.ticket(action.clone())).await?["state"] == "rejected",
            "unflagged send accepted"
        );
        let mut t = self.ticket(action);
        t.command["idleWake"] = json!(true);
        let r = a.execute(t).await?;
        ensure!(
            r["state"] == "accepted" && r["delivery"] == "native",
            "idle wake {r}"
        );
        self.wait(a, |v| {
            v["phase"] == "idle"
                && a.presence()
                    .iter()
                    .any(|p| p["nativeId"] == self.sid && p["phase"] == "idle")
        })
        .await?;
        ensure!(
            self.latest()["capabilities"]["claude"] == "catalog" && !self.received("RH24-ONE"),
            "wake opened history"
        );
        // Open only after the receipt to independently read back the reply.
        ensure!(
            a.execute(self.ticket(json!({"kind":"open"}))).await?["state"] == "applied",
            "readback failed"
        );
        self.wait(a, |_| self.received("RH24-TWO")).await?;
        println!("PASS Claude idle wake without Web open, accepted/native and transcript readback");
        Ok(())
    }

    async fn smoke(&self, a: &dyn Adapter) -> Result<()> {
        a.discover().await?;
        ensure!(
            self.latest()["capabilities"]["claude"] == "catalog" && !self.received("RH24-ONE"),
            "invalid catalog"
        );
        if env::var("RH37_CLAUDE_WAKE").as_deref() == Ok("1") {
            return self.idle_wake(a).await;
        }
        let stale = self.ticket(json!({"kind":"open","resume":true}));
        let open = a.execute(self.ticket(json!({"kind":"open"}))).await?;
        let history = self.latest();
        ensure!(
            open["state"] == "applied"
                && history["capabilities"]["claude"] == "history"
                && self.received("RH24-ONE")
                && history["capabilities"]["resume"] == true,
            "invalid history {open}"
        );
        println!("PASS catalog and opened history");
        ensure!(
            history["capabilities"]["native"]["rename"] == true,
            "SDK probe failed"
        );
        let title = format!("RH24-title-{} 中文", uid());
        let rename = json!({"kind":"rename","expectedTitle":history["title"],"title":title});
        let result = a.execute(self.ticket(rename.clone())).await?;
        ensure!(
            result["state"] == "applied" && self.latest()["title"] == title,
            "rename {result}"
        );
        ensure!(
            a.execute(self.ticket(rename)).await?["state"] == "rejected",
            "stale rename accepted"
        );
        println!("PASS official SDK rename and stale rejection");

        let dispatch = env::var("RH24_CLAUDE_DISPATCH")? == "1";
        let approval = env::var("RH24_CLAUDE_APPROVAL")? == "1";
        if dispatch || approval {
            // Native default --bg uses a separate classifier. For this
            // child-only case choose manual in the isolated fixture itself.
            self.native_resume(None).await?;
            self.wait(a, |v| v["capabilities"]["claude"] == "live")
                .await?;
        } else {
            let result = a.execute(stale.clone()).await?;
            ensure!(
                result["state"] == "applied"
                    && result["resumedRuntimeId"] == self.latest()["runtimeId"],
                "resume {result}"
            );
        }
        ensure!(
            a.execute(stale).await?["state"] == "rejected",
            "stale target accepted"
        );
        println!("PASS live resumed session and stale runtime rejection");
        self.send(a, "RH24-SECOND", "RH24-TWO").await?;
        if approval {
            self.send(a, "RH24-ACCEPT", "RH24-RESULT-accept").await?;
            self.send(a, "RH24-DECLINE", "RH24-RESULT-decline").await?;
        }
        if dispatch {
            self.send(a, "RH24-DISPATCH", "RH24-DISPATCHED").await?;
            let updates = self.updates.lock().unwrap();
            for n in [1, 0] {
                ensure!(
                    updates.iter().any(|v| {
                        let stats = &v["session"]["capabilities"]["native"]["subagents"];
                        stats["dispatched"] == 1 && stats["running"] == n
                    }),
                    "missing child lifecycle {n}"
                );
            }
            println!("PASS real SubagentStart/Stop with private child content omitted");
        }
        Ok(())
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let mut args = env::args().skip(1);
    let sid = args.next().context("run via run.py")?;
    let home = PathBuf::from(env::var_os("HOME").context("fixture home")?);
    if sid == "claude-hook" {
        let Some(dir) = args.next() else {
            return Ok(());
        };
        if Path::new(&dir) == home.join(".claude/chamber-remote")
            && home
                .parent()
                .is_some_and(|p| p.join(".rh24-claude").is_file())
        {
            let _ = claude::run_hook(Path::new(&dir)).await;
        }
        return Ok(());
    }
    let root = home.parent().context("fixture root")?;
    ensure!(
        uuid::Uuid::parse_str(&sid).is_ok()
            && fs::read_to_string(root.join(".rh24-claude"))? == sid
            && home == root.join("home")
            && env::var("ANTHROPIC_BASE_URL")?.starts_with("http://127.0.0.1:")
            && env::var("ANTHROPIC_AUTH_TOKEN")? == "local-only",
        "fixture only"
    );
    let (cwd, identity) = common::directory(&root.join("project"))?;
    ensure!(
        files_same(&env::current_dir()?, &cwd),
        "unexpected working directory"
    );
    let grant = Grant {
        cwd,
        identity,
        view: json!({"installationId":uid(),"workspaceId":uid(),"harness":"claude-code","create":true}),
    };
    let host = Arc::new(TestHost {
        home,
        grant,
        stream: uid(),
        sid,
        updates: Mutex::new(vec![]),
        cache: Mutex::new(HashMap::new()),
    });
    let ctx: Context = host.clone();
    let adapter = claude::new(ctx.clone());
    let result = host.smoke(&*adapter).await;
    adapter.close().await;
    claude::uninstall(&ctx)?;
    ensure!(
        !fs::read_to_string(ctx.home().join(".claude/settings.json"))?.contains(" claude-hook "),
        "hooks remained"
    );
    result
}

fn files_same(a: &Path, b: &Path) -> bool {
    a.canonicalize()
        .is_ok_and(|path| b.canonicalize().is_ok_and(|other| path == other))
}
