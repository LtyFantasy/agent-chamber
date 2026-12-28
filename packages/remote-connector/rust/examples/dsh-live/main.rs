//! RH-24e native smoke driver. Start exclusively through run.cjs with a
//! fresh home and isolated Desktop Host or DSH Web (no real model or data).
use anyhow::{ensure, Result};
use async_trait::async_trait;
use chamber_connector::{
    adapter::{uid, Adapter, Context, Grant, Host, Ticket},
    common, dsh, vault, wire,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::sleep;

const HARNESS: &str = "deepseek-harness";
struct Fixture {
    home: PathBuf,
    grant: Grant,
    frames: Mutex<Vec<Value>>,
    journal: Mutex<HashMap<String, Value>>,
}
#[async_trait]
impl Host for Fixture {
    fn state_dir(&self) -> PathBuf {
        self.home.join("connector")
    }
    fn stream_id(&self) -> String {
        self.grant.view["installationId"]
            .as_str()
            .unwrap()
            .to_string()
    }
    fn load(&self, k: &str) -> Option<Value> {
        self.journal.lock().unwrap().get(k).cloned()
    }
    fn save(&self, k: &str, v: &Value) -> Result<()> {
        self.journal.lock().unwrap().insert(k.into(), v.clone());
        Ok(())
    }
    fn home(&self) -> PathBuf {
        self.home.clone()
    }
    fn enabled(&self, h: &str) -> bool {
        h == HARNESS
    }
    fn grants(&self, h: &str) -> Vec<Grant> {
        assert!(self.enabled(h));
        vec![self.grant.clone()]
    }
    fn resolve(&self, h: &str, cwd: &Path) -> Option<Grant> {
        (self.enabled(h) && self.grant.cwd == cwd).then(|| self.grant.clone())
    }
    fn allowed(&self, g: &Grant) -> bool {
        g == &self.grant && common::directory(&g.cwd).is_ok_and(|(_, id)| g.identity == id)
    }
    async fn publish(&self, u: Value) -> Result<u64> {
        assert!(
            !u.to_string().contains("RH24-private-child"),
            "child content leaked"
        );
        let mut frames = self.frames.lock().unwrap();
        let seq = (frames.len() + 1) as u64;
        if let Err(e) = wire::validate(
            "deviceFrame",
            &json!({"type":"update","streamId":self.stream_id(),"seq":seq,"update":u}),
        ) {
            eprintln!("invalid synthetic frame {u}");
            return Err(e);
        }
        frames.push(u);
        Ok(seq)
    }
    fn origin(&self, frame: Value) {
        println!("ORIGIN {frame}");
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
    fn clear(&self) {
        self.frames.lock().unwrap().clear();
    }
    fn latest(&self) -> Value {
        self.frames
            .lock()
            .unwrap()
            .last()
            .map(|f| f["session"].clone())
            .unwrap_or(Value::Null)
    }
    fn messages(&self) -> BTreeMap<String, String> {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .flat_map(|f| f["messages"].as_array().unwrap())
            .map(|m| {
                (
                    m["messageId"].as_str().unwrap().into(),
                    m["text"].as_str().unwrap().into(),
                )
            })
            .collect()
    }
    async fn until(
        &self,
        adapter: &Arc<dyn Adapter>,
        name: &str,
        f: impl Fn(&Value) -> bool,
    ) -> Result<()> {
        for i in 0..140 {
            if f(&self.latest()) {
                return Ok(());
            }
            sleep(Duration::from_millis(100)).await;
            if i % 5 == 4 {
                adapter.discover().await?;
            }
        }
        anyhow::bail!("timeout waiting for {name} in {}", self.latest())
    }
    async fn answer(&self, d: &Arc<dyn Adapter>, letter: &str) -> Result<()> {
        self.until(d, letter, |s| {
            s["phase"] == "idle"
                && self
                    .messages()
                    .values()
                    .any(|v| v == &format!("OK-RH24-QA-{letter}"))
        })
        .await
    }
}

fn cue(step: &str) -> Result<()> {
    println!("{step}");
    std::io::stdout().flush()?;
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    ensure!(line.trim() == "ok", "missing isolated Host");
    Ok(())
}
async fn command(d: &Arc<dyn Adapter>, target: &Value, a: Value, expected: &str) -> Result<Value> {
    let ticket = Ticket {
        command: json!({"commandId":uid(),"target":target,"action":a,"expiresAt":(chrono::Utc::now()+chrono::Duration::seconds(30)).to_rfc3339()}),
        cancel: Default::default(),
    };
    let r = d.execute(ticket).await?;
    ensure!(
        r["state"] == expected,
        "expected {expected} for {}, received {r}",
        a["kind"]
    );
    Ok(r)
}
fn send(letter: &str) -> Value {
    json!({"kind":"send","mode":"auto","text":format!("RH24-QA-{letter}"),"expectedTurnId":null,"confirmUnknownAccess":true})
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<()> {
    let home = vault::home()?;
    let (cwd, identity) = common::directory(Path::new(&std::env::args_os().nth(1).unwrap()))?;
    let profile = home
        .join(".dsh/profiles")
        .join(if cfg!(any(windows, target_os = "macos")) {
            "desktop"
        } else {
            "web"
        });
    ensure!(
        std::env::var("RH24_QA_MODEL").as_deref() == Ok("loopback")
            && PathBuf::from(std::env::args_os().nth(2).unwrap()) == profile
            && !profile.join("chamber-remote").exists()
            && profile.join("native-fixture.cjs").is_file(),
        "isolated fixture only"
    );
    let f = Arc::new(Fixture {
        home,
        grant: Grant {
            cwd,
            identity,
            view: json!({"installationId":uid(),"workspaceId":uid(),"harness":HARNESS,"create":true}),
        },
        frames: Default::default(),
        journal: Default::default(),
    });
    let ctx: Context = f.clone();
    let d = dsh::new(ctx.clone());
    d.discover().await?;
    cue("BOOT")?;
    d.discover().await?;
    let v = &f.grant.view;
    let created=command(&d,&Value::Null,json!({"kind":"create","installationId":v["installationId"],"workspaceId":v["workspaceId"]}),"applied").await?;
    let id = &created["created"];
    command(&d, id, send("A"), "accepted").await?;
    f.answer(&d, "A").await?;
    f.until(&d, "model catalog", |s| {
        s["capabilities"]["controls"]["models"]
            .as_array()
            .is_some_and(|a| a.iter().any(|m| m["id"] == "loop/qa-reasoning"))
    })
    .await?;
    let original = f.latest()["capabilities"]["controls"]["model"].clone();
    assert_eq!(original, "loop/deepseek-v4.1-flash:1214");
    for change in [
        json!({"type":"model","value":"loop/qa-reasoning","effort":"low"}),
        json!({"type":"effort","value":"high"}),
        json!({"type":"model","value":original}),
    ] {
        command(
            &d,
            id,
            json!({"kind":"settings","change":change}),
            "applied",
        )
        .await?;
        let controls = f.latest()["capabilities"]["controls"].clone();
        if change["type"] == "model" {
            assert_eq!(controls["model"], change["value"]);
            assert_eq!(controls["effort"], change["effort"]);
        } else {
            assert_eq!(controls["effort"], change["value"]);
        }
    }
    assert_eq!(
        command(
            &d,
            id,
            json!({"kind":"settings","change":{"type":"effort","value":"unsupported"}}),
            "rejected"
        )
        .await?["reason"],
        "unsupported"
    );
    println!("PASS DSH native model and reasoning selection, restored default");
    if std::env::args().nth(3).as_deref() == Some("--mixed") {
        // Switch writers without ever replaying a send. Both processes read
        // the same directory, including after Desktop is started a second time.
        // Hide only our disposable discovery file. Desktop still owns the
        // writer, reproducing the historical Web-only setup on this Mac.
        let file = profile.join("chamber-remote/connection.json");
        let hidden = file.with_extension("held");
        std::fs::rename(&file, &hidden)?;
        d.discover().await?;
        let mut web = id.clone();
        web["runtimeId"] = f.latest()["runtimeId"].clone();
        assert_ne!(web["runtimeId"], id["runtimeId"]);
        command(&d, id, send("X"), "rejected").await?;
        command(&d, &web, json!({"kind":"open"}), "applied").await?;
        assert_eq!(
            command(&d, &web, send("X"), "rejected").await?["reason"],
            "occupied"
        );
        assert_eq!(f.messages().len(), 2);
        assert_eq!(f.latest()["capabilities"]["send"], false);
        assert_ne!(web["runtimeId"], f.latest()["runtimeId"]);
        println!("PASS Web can read Desktop history but writer-held is rejected, no new message");
        std::fs::rename(&hidden, &file)?;
        cue("STOP")?;
        d.discover().await?;
        web["runtimeId"] = f.latest()["runtimeId"].clone();
        command(&d, &web, json!({"kind":"open"}), "applied").await?;
        command(&d, &web, send("B"), "accepted").await?;
        f.answer(&d, "B").await?;
        cue("BOOT")?;
        d.discover().await?;
        assert_eq!(d.snapshots().await.len(), 1);
        assert_eq!(f.latest()["runtimeId"], web["runtimeId"]);
        command(&d, &web, send("D"), "accepted").await?;
        f.answer(&d, "D").await?;
        cue("WEB STOP")?;
        d.discover().await?;
        let mut desk = id.clone();
        desk["runtimeId"] = f.latest()["runtimeId"].clone();
        assert_ne!(desk["runtimeId"], web["runtimeId"]);
        command(&d, &web, send("X"), "rejected").await?;
        command(&d, &desk, json!({"kind":"open"}), "applied").await?;
        command(&d, &desk, send("E"), "accepted").await?;
        f.answer(&d, "E").await?;
        assert_eq!(f.messages().len(), 8);
        cue("STOP")?;
        d.close().await;
        dsh::uninstall(&ctx)?;
        println!(
            "PASS Mac Desktop -> Web -> both with Web owning -> Desktop, stale commands rejected"
        );
        return Ok(());
    }
    let initial = f.messages();
    assert_eq!(initial.len(), 2);
    assert_eq!(d.presence().len(), 1);
    d.close().await;
    cue("STOP")?;
    f.clear();
    let d = dsh::new(ctx.clone());
    d.discover().await?;
    assert_eq!(f.latest()["capabilities"]["offline"], "catalog");
    let mut target = id.clone();
    target["runtimeId"] = f.latest()["runtimeId"].clone();
    command(&d, &target, json!({"kind":"open"}), "applied").await?;
    assert_eq!(f.latest()["capabilities"]["offline"], "history");
    assert_eq!(f.latest()["capabilities"]["resume"], true);
    assert_eq!(f.messages(), initial);
    assert!(d.presence().is_empty());
    assert_eq!(
        command(&d, &target, send("X"), "rejected").await?["reason"],
        "open_required"
    );
    println!("PASS DSH create, loopback turn, offline history and stable message IDs");
    f.clear();
    // Boot through the fixture before requesting resume. The adapter must
    // authenticate and resume this existing Host, never spawn a desktop UI.
    cue("BOOT")?;
    ensure!(
        profile.join("chamber-remote/connection.json").is_file(),
        "test Host absent"
    );
    let receipt = command(&d, &target, json!({"kind":"open","resume":true}), "applied").await?;
    assert_eq!(f.latest()["runtimeId"], receipt["resumedRuntimeId"]);
    assert_ne!(target["runtimeId"], receipt["resumedRuntimeId"]);
    assert_eq!(f.messages(), initial);
    assert_eq!(
        command(&d, &target, send("X"), "rejected").await?["reason"],
        "stale_target"
    );
    target["runtimeId"] = receipt["resumedRuntimeId"].clone();
    command(&d, &target, send("B"), "accepted").await?;
    f.answer(&d, "B").await?;
    let mut d = d;
    if std::env::args().nth(3).as_deref() == Some("--duplex") {
        // The native prompt deliberately bypasses the Connector. Count stable
        // message IDs, not frames, since a snapshot may replay previous turns.
        cue(&format!("NATIVE {}", id["nativeId"].as_str().unwrap()))?;
        f.answer(&d, "D").await?;
        // A fresh Connector sees the native writer, without a Web open,
        // remembered subscription or any permission override.
        d.close().await;
        f.clear();
        f.journal.lock().unwrap().clear();
        d = dsh::new(ctx.clone());
        d.discover().await?;
        f.until(&d, "unopened idle writer", |s| {
            s["capabilities"]["send"] == false
                && d.presence()
                    .iter()
                    .any(|p| p["nativeId"] == id["nativeId"] && p["phase"] == "idle")
        })
        .await?;
        ensure!(
            f.messages().is_empty(),
            "passive discovery replayed history"
        );
        target["runtimeId"] = f.latest()["runtimeId"].clone();
        let a = json!({"kind":"send","mode":"auto","text":"RH24-QA-E","expectedTurnId":null});
        ensure!(
            command(&d, &target, a.clone(), "rejected").await?["reason"] == "open_required",
            "ordinary send opened a channel"
        );
        let ticket = Ticket {
            command: json!({"commandId":uid(),"target":target,"action":a,"idleWake":true,"expiresAt":(chrono::Utc::now()+chrono::Duration::seconds(30)).to_rfc3339()}),
            cancel: Default::default(),
        };
        let receipt = d.execute(ticket).await?;
        ensure!(
            receipt["state"] == "accepted" && receipt["delivery"] == "native",
            "idle wake {receipt}"
        );
        ensure!(
            !f.journal
                .lock()
                .unwrap()
                .keys()
                .any(|k| k.starts_with("dsh.")),
            "remembered Web open"
        );
        println!("PASS DSH unopened writer, idle wake accepted/native");
        f.answer(&d, "E").await?;
        assert_eq!(f.latest()["nativeId"], id["nativeId"]);
        let messages = f.messages();
        for tag in ["A", "B", "D", "E"] {
            for prefix in ["", "OK-"] {
                let text = format!("{prefix}RH24-QA-{tag}");
                assert_eq!(messages.values().filter(|v| **v == text).count(), 1);
            }
        }
        println!("PASS Desktop native prompt -> Chamber -> Desktop, same session, 4 unique turns");
    }
    d.discover().await?;
    let title =
        json!({"kind":"rename","expectedTitle":f.latest()["title"],"title":"RH24 · 临时会话"});
    command(&d, &target, title.clone(), "applied").await?;
    assert_eq!(f.latest()["title"], title["title"]);
    assert_eq!(
        command(&d, &target, title, "rejected").await?["reason"],
        "stale_target"
    );
    assert_eq!(
        f.latest()["capabilities"]["native"]["goal"]["objective"],
        "RH24 isolated goal"
    );
    println!("PASS DSH authenticated resume, stale target rejected, native rename");
    cue(&format!("GOAL {}", id["nativeId"].as_str().unwrap()))?;
    for (op, status) in [
        ("resume", json!("active")),
        ("pause", json!("paused")),
        ("cancel", Value::Null),
    ] {
        f.until(&d, op, |s| {
            s["capabilities"]["native"]["goal"]["operations"]
                .as_array()
                .is_some_and(|a| a.contains(&json!(op)))
        })
        .await?;
        let revision = f.latest()["capabilities"]["native"]["goal"]["revision"].clone();
        command(
            &d,
            &target,
            json!({"kind":"goal","operation":op,"expectedRevision":revision}),
            "applied",
        )
        .await?;
        assert_eq!(
            f.latest()["capabilities"]["native"]["goal"]["status"],
            status
        );
        if op != "cancel" {
            let phase = if op == "resume" { "active" } else { "idle" };
            f.until(&d, phase, |s| s["phase"] == phase).await?;
        }
    }
    for count in [1, 0] {
        f.until(&d, "child", |s| {
            let children = &s["capabilities"]["native"]["subagents"];
            children["running"] == count && children["dispatched"] == 1
        })
        .await?;
    }
    println!("PASS DSH goal resume, pause, cancel and private direct child 1 -> 0");
    // A paused goal can remain at the front of DSH's native inbox. Exercise
    // cancellation on a separate session and reject the other runtime.
    let fresh=command(&d,&Value::Null,json!({"kind":"create","installationId":v["installationId"],"workspaceId":v["workspaceId"]}),"applied").await?;
    let interrupt = &fresh["created"];
    assert_ne!(interrupt["nativeId"], id["nativeId"]);
    let mut wrong = interrupt.clone();
    wrong["runtimeId"] = target["runtimeId"].clone();
    assert_eq!(
        command(&d, &wrong, send("C"), "rejected").await?["reason"],
        "stale_target"
    );
    command(&d, interrupt, send("C"), "accepted").await?;
    let streaming = || {
        f.frames
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|u| {
                u["session"]["nativeId"] == interrupt["nativeId"]
                    && u["session"]["phase"] == "active"
                    && u["messages"].as_array().unwrap().iter().any(|m| {
                        m["status"] == "streaming"
                            && m["text"].as_str().unwrap().contains("RH24-streaming")
                    })
            })
            .map(|u| u["session"]["turnId"].clone())
    };
    f.until(&d, "active streaming", |_| streaming().is_some())
        .await?;
    let turn = streaming().unwrap();
    command(
        &d,
        interrupt,
        json!({"kind":"stop","expectedTurnId":"outdated"}),
        "rejected",
    )
    .await?;
    command(
        &d,
        interrupt,
        json!({"kind":"stop","expectedTurnId":turn}),
        "accepted",
    )
    .await?;
    f.until(&d, "interrupted", |_| {
        f.frames.lock().unwrap().iter().any(|u| {
            u["session"]["nativeId"] == interrupt["nativeId"]
                && u["session"]["phase"] == "idle"
                && u["turnOutcomes"][0]["turnId"] == turn
                && u["turnOutcomes"][0]["status"] == "interrupted"
        })
    })
    .await?;
    cue("STOP")?;
    f.until(&d, "disconnect", |s| {
        s["capabilities"]["send"] == false && d.presence().is_empty()
    })
    .await?;
    d.close().await;
    dsh::uninstall(&ctx)?;
    println!("PASS DSH stale turn rejected, native interruption and lost Host");
    Ok(())
}
