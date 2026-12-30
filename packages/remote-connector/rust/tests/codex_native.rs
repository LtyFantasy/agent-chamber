//! RH_CODEX_BIN=/absolute/path/to/codex cargo test --test codex_native -- --ignored --nocapture
//! No account or network provider is needed. Run under a short temp directory
//! (TMPDIR=/tmp on macOS) so the native AF_UNIX socket fits.
mod codex_support;
use chamber_connector::{adapter::uid, codex};
use codex_support::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value as V};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    sync::mpsc,
    time::{sleep, timeout},
};
use tokio_tungstenite::{client_async, tungstenite::Message};

#[test]
#[ignore = "requires an explicit RH_CODEX_BIN with app-server proxy support"]
fn isolated_native() {
    let bin = PathBuf::from(std::env::var_os("RH_CODEX_BIN").expect("set RH_CODEX_BIN"));
    assert!(bin.is_absolute() && bin.is_file());
    // Isolate the adapter's proxy as well as the app server. No mutation of a
    // parent process environment, no inherited model keys or normal sessions.
    let tmp = tempfile::Builder::new().prefix("c").tempdir().unwrap();
    let home = dunce::canonicalize(tmp.path()).unwrap();
    assert!(
        home.join("app-server-control/app-server-control.sock")
            .as_os_str()
            .len()
            < if cfg!(target_os = "macos") { 104 } else { 108 },
        "use a shorter TMPDIR"
    );
    let mut command = std::process::Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "isolated_child", "--ignored", "--nocapture"])
        .env_clear()
        .current_dir(&home);
    for name in [
        "PATH",
        "SystemRoot",
        "WINDIR",
        "PATHEXT",
        "SystemDrive",
        "COMSPEC",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "USERNAME",
        "OS",
        "TERM",
        "LANG",
        "PROCESSOR_ARCHITECTURE",
    ] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    for name in [
        "HOME",
        "USERPROFILE",
        "CODEX_HOME",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "TEMP",
        "TMP",
        "TMPDIR",
    ] {
        command.env(name, &home);
    }
    let marker = uid();
    std::fs::write(home.join(".fixture"), &marker).unwrap();
    command
        .env("RH_CODEX_CHILD", marker)
        .env("RH_CODEX_BIN", bin)
        .env("HTTP_PROXY", "http://127.0.0.1:1")
        .env("HTTPS_PROXY", "http://127.0.0.1:1")
        .env("NO_PROXY", "127.0.0.1,localhost");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    assert!(command.status().unwrap().success());
}

async fn request(mut stream: TcpStream, tx: mpsc::Sender<(V, TcpStream)>) {
    let mut raw = vec![];
    let mut chunk = [0; 8192];
    loop {
        let Ok(n) = stream.read(&mut chunk).await else {
            return;
        };
        if n == 0 || raw.len() > 16 << 20 {
            return;
        }
        raw.extend_from_slice(&chunk[..n]);
        let Some(pos) = raw.windows(4).position(|x| x == b"\r\n\r\n") else {
            continue;
        };
        let headers = String::from_utf8_lossy(&raw[..pos]).to_ascii_lowercase();
        if !headers.starts_with("post /v1/responses ") {
            let _ = stream
                .write_all(
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            return;
        }
        let len = headers
            .lines()
            .find_map(|l| l.strip_prefix("content-length: ")?.parse::<usize>().ok())
            .unwrap();
        if raw.len() < pos + 4 + len {
            continue;
        }
        let body: V = serde_json::from_slice(&raw[pos + 4..pos + 4 + len]).unwrap();
        if body
            .pointer("/text/format/schema/properties/title")
            .is_some()
        {
            respond(stream, r#"{"title":"Rust fixture"}"#, None).await;
        } else {
            let _ = tx.send((body, stream)).await;
        }
        break;
    }
}
async fn respond(mut stream: TcpStream, text: &str, tool: Option<V>) {
    let id = uid();
    let mut item =
        json!({"id":id,"type":"message","role":"assistant","content":[],"phase":"final_answer"});
    let mut out = String::from(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
    );
    let mut emit = |kind: &str, mut data: V| {
        data["type"] = json!(kind);
        out.push_str(&format!("event: {kind}\ndata: {data}\n\n"));
    };
    emit(
        "response.created",
        json!({"response":{"id":id,"status":"in_progress","object":"response"}}),
    );
    emit(
        "response.output_item.added",
        json!({"item":item,"output_index":0}),
    );
    emit(
        "response.content_part.added",
        json!({"item_id":id,"output_index":0,"content_index":0,"part":{"type":"output_text","text":"","annotations":[]}}),
    );
    emit(
        "response.output_text.delta",
        json!({"item_id":id,"output_index":0,"content_index":0,"delta":text}),
    );
    if let Some(tool) = tool {
        emit(
            "response.output_item.added",
            json!({"item":tool,"output_index":1}),
        );
        emit(
            "response.output_item.done",
            json!({"item":tool,"output_index":1}),
        );
    }
    item["content"] = json!([{"type":"output_text","text":text,"annotations":[]}]);
    emit(
        "response.output_item.done",
        json!({"output_index":0,"item":item}),
    );
    emit(
        "response.completed",
        json!({"response":{"id":id,"status":"completed","object":"response","output":[],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}),
    );
    stream.write_all(out.as_bytes()).await.unwrap();
    stream.shutdown().await.unwrap();
}
fn spawn(bin: &Path, cwd: &Path, args: &[&str], pipes: bool) -> Child {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .current_dir(cwd)
        .kill_on_drop(true)
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    if pipes {
        cmd.stdout(Stdio::piped()).stdin(Stdio::piped());
    } else {
        cmd.stdout(Stdio::null()).stdin(Stdio::null());
    }
    cmd.spawn().unwrap()
}
async fn server(bin: &Path, f: &Fixture) -> Child {
    let mut service = spawn(
        bin,
        &f.grant.cwd,
        &["app-server", "--listen", "unix://"],
        false,
    );
    for _ in 0..250 {
        assert!(
            service.try_wait().unwrap().is_none(),
            "Codex app-server exited"
        );
        if std::fs::read_dir(f.home.join("app-server-control")).is_ok_and(|mut e| {
            e.any(|x| x.is_ok_and(|x| x.file_name() == "app-server-control.sock"))
        }) {
            sleep(Duration::from_millis(100)).await;
            return service;
        }
        sleep(Duration::from_millis(40)).await;
    }
    panic!("no control socket")
}
struct Observer {
    ws: tokio_tungstenite::WebSocketStream<
        tokio::io::Join<tokio::process::ChildStdout, tokio::process::ChildStdin>,
    >,
    proxy: Child,
    sampled_steer_ids: bool,
}
impl Observer {
    async fn new(bin: &Path, f: &Fixture) -> Self {
        let mut proxy = spawn(bin, &f.grant.cwd, &["app-server", "proxy"], true);
        let pipes = tokio::io::join(proxy.stdout.take().unwrap(), proxy.stdin.take().unwrap());
        let mut client = Self {
            ws: client_async("ws://localhost/", pipes).await.unwrap().0,
            proxy,
            sampled_steer_ids: false,
        };
        let result=client.call("initialize",json!({"clientInfo":{"name":"rh24_observer","version":"1"},"capabilities":{"experimentalApi":true}})).await;
        assert_eq!(
            dunce::canonicalize(result["codexHome"].as_str().unwrap()).unwrap(),
            f.home
        );
        if let Some(version) = result["userAgent"]
            .as_str()
            .and_then(|v| v.split('/').nth(1))
            .and_then(|v| v.split_ascii_whitespace().next())
        {
            eprintln!("Codex fixture App Server {version}");
            client.sampled_steer_ids = matches!(version, "0.179.0" | "0.180.0-alpha.5.1");
        }
        client
            .ws
            .send(Message::Text(
                json!({"method":"initialized"}).to_string().into(),
            ))
            .await
            .unwrap();
        client
    }
    // Include untagged user messages as nulls so the count also covers
    // connector-originated steers that intentionally have no client ID.
    async fn user_ids(&mut self, thread: &V, turn: &V) -> Vec<V> {
        let params = json!({"threadId":thread,"turnId":turn,"limit":16});
        let page = self.call("thread/items/list", params).await;
        assert!(page["nextCursor"].is_null());
        page["data"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["item"]["type"] == "userMessage")
            .map(|row| {
                assert_eq!(&row["turnId"], turn);
                row["item"]["clientId"].clone()
            })
            .collect()
    }
    async fn call(&mut self, method: &str, params: V) -> V {
        let id = uid();
        self.ws
            .send(Message::Text(
                json!({"method":method,"id":id,"params":params})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        loop {
            let msg = self.ws.next().await.unwrap().unwrap();
            if !msg.is_text() {
                continue;
            }
            let reply: V = serde_json::from_str(msg.to_text().unwrap()).unwrap();
            if reply["id"] == id && reply["method"].is_null() {
                assert!(reply["error"].is_null(), "{method} rejected");
                return reply["result"].clone();
            }
        }
    }
}

#[tokio::test]
#[ignore = "internal child of isolated_native"]
async fn isolated_child() {
    let Ok(marker) = std::env::var("RH_CODEX_CHILD") else {
        return;
    };
    let home = PathBuf::from(std::env::var_os("CODEX_HOME").unwrap());
    assert_eq!(
        std::fs::read_to_string(home.join(".fixture")).unwrap(),
        marker
    );
    assert_eq!(std::env::current_dir().unwrap(), home);
    assert!(!home.join("config.toml").exists());
    let bin = PathBuf::from(std::env::var_os("RH_CODEX_BIN").unwrap());
    timeout(Duration::from_secs(90), smoke(&home, &bin))
        .await
        .expect("native smoke timeout");
}

async fn smoke(home: &Path, bin: &Path) {
    let mut f = Fixture::new(home);
    f.proxy = Some(bin.to_owned());
    f.fixed = true;
    let f = Arc::new(f);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, mut calls) = mpsc::channel(16);
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            tokio::spawn(request(socket, tx.clone()));
        }
    });
    std::fs::write(
        home.join("config.toml"),
        format!(
            r#"model = "gpt-5.4"
model_provider = "fixture"
check_for_update_on_startup = false
sandbox_mode = "read-only"
approval_policy = "on-request"
[analytics]
enabled = false
[model_providers.fixture]
name = "fixture"
wire_api = "responses"
base_url = "http://{addr}/v1"
request_max_retries = 0
stream_max_retries = 0
[projects.{}]
trust_level = "trusted"
"#,
            json!(f.grant.cwd)
        ),
    )
    .unwrap();
    let mut service = server(bin, &f).await;
    let mut observer = Observer::new(bin, &f).await;
    // A real, materialized project outside the fixed grant. Leave it
    // loaded on another native connection through discovery and renewal.
    let other = home.join("excluded");
    std::fs::create_dir_all(other.join(".git")).unwrap();
    let foreign = observer
        .call(
            "thread/start",
            json!({"cwd":other,"sandbox":"read-only","approvalPolicy":"never"}),
        )
        .await["thread"]["id"]
        .clone();
    assert!(foreign.is_string());
    let private = uid();
    let started = observer
        .call(
            "turn/start",
            json!({"threadId":foreign,"input":[{"type":"text","text":private}]}),
        )
        .await;
    let (input, socket) = calls.recv().await.unwrap();
    assert!(input["input"].to_string().contains(&private));
    // RH-42: sample the native protocol on the observer's own thread. The
    // connector's steer payload and receipt stay compatible with older servers.
    let steer_ids = [uid(), uid()];
    if observer.sampled_steer_ids {
        let turn = &started["turn"]["id"];
        for client in &steer_ids {
            let params = json!({
                "threadId":foreign,"expectedTurnId":turn,"clientUserMessageId":client,
                "input":[{"type":"text","text":"same steer"}]
            });
            let ack = observer.call("turn/steer", params).await;
            assert_eq!(&ack["turnId"], turn);
        }
    }
    respond(socket, "excluded fixture answer", None).await;
    timeout(Duration::from_secs(15), async {
        loop {
            // Pending steers can cause another model request in this turn.
            while let Ok((_, socket)) = calls.try_recv() {
                respond(socket, "continued fixture answer", None).await;
            }
            let page = observer
                .call("thread/list", json!({"modelProviders":[],"archived":false}))
                .await;
            if page["data"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["id"] == foreign && r["status"]["type"] == "idle")
            {
                break;
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("excluded project was not materialized");
    if observer.sampled_steer_ids {
        let recorded = observer.user_ids(&foreign, &started["turn"]["id"]).await;
        assert_eq!(recorded.len(), 3);
        for client in &steer_ids {
            assert!(recorded.contains(&json!(client)));
        }
    }
    let adapter = codex::new(f.clone());
    adapter.discover().await.unwrap();
    assert!(f.updates.lock().unwrap().is_empty() && adapter.snapshots().await.is_empty());
    let created = f.run(&adapter, create()).await;
    assert_eq!(created["state"], "applied", "{created}");
    let id = created["created"]["nativeId"].clone();
    let nonce = uid();
    let first = f.run(&adapter, send(&nonce)).await;
    assert_eq!(first["delivery"], "newTurn", "{first}");
    let (call, response) = calls.recv().await.unwrap();
    assert!(call["input"].to_string().contains(&nonce));
    respond(response, "first fixture answer", None).await;
    f.wait("first turn", |st| {
        st["phase"] == "idle" && f.messages().to_string().contains("first fixture answer")
    })
    .await;
    f.wait("token usage", |st| {
        st["capabilities"]["controls"]["usage"]["used"] == 15
    })
    .await;
    adapter.discover().await.unwrap();
    let snapshots = adapter.snapshots().await;
    assert_eq!(snapshots.len(), 1);
    assert_eq!(snapshots[0]["nativeId"], id);
    let visible = json!(&*f.updates.lock().unwrap()).to_string();
    assert!(
        !visible.contains(foreign.as_str().unwrap())
            && !visible.contains(&private)
            && !visible.contains("excluded fixture answer")
    );
    eprintln!("fixed native projects isolated while both are loaded");
    let native = f.latest()["capabilities"]["native"]["rename"] == true;
    if native {
        adapter.discover().await.unwrap();
        let v = f
            .run(
                &adapter,
                json!({"kind":"rename","expectedTitle":f.latest()["title"],"title":"RH-24 Rust"}),
            )
            .await;
        assert_eq!(v["state"], "applied", "{v}");
        assert_eq!(
            observer
                .call("thread/read", json!({"threadId":id,"includeTurns":false}))
                .await["thread"]["name"],
            "RH-24 Rust"
        );
        observer
            .call(
                "thread/name/set",
                json!({"threadId":id,"name":"Desktop fixture"}),
            )
            .await;
        f.wait("external rename", |st| st["title"] == "Desktop fixture")
            .await;
        observer.call("thread/goal/set",json!({"threadId":id,"objective":"isolated fixture","status":"paused","origin":"user"})).await;
        f.wait("paused goal", |st| {
            st["capabilities"]["native"]["goal"]["status"] == "paused"
        })
        .await;
        for (op, status) in [("resume", "active"), ("pause", "paused"), ("cancel", "")] {
            let revision = f.latest()["capabilities"]["native"]["goal"]["revision"].clone();
            let result = f
                .run(
                    &adapter,
                    json!({"kind":"goal","operation":op,"expectedRevision":revision}),
                )
                .await;
            assert_eq!(result["state"], "applied", "goal {op}: {result}");
            let check = observer
                .call("thread/goal/get", json!({"threadId":id}))
                .await;
            if op == "cancel" {
                assert!(check["goal"].is_null());
            } else {
                assert_eq!(check["goal"]["status"], status);
            }
            if op == "resume" {
                f.wait("goal continuation", |st| st["phase"] == "active")
                    .await;
            }
        }
        let (_, response) = calls.recv().await.unwrap();
        respond(response, "goal paused", None).await;
        f.wait("goal continuation done", |st| st["phase"] == "idle")
            .await;
        eprintln!("native rename and two-way goal control passed");
    }
    let controls = f.latest()["capabilities"]["controls"].clone();
    if controls["compact"] == true {
        for mode in ["workspaceWrite", "readOnly"] {
            let result = f
                .run(
                    &adapter,
                    json!({"kind":"settings","change":{"type":"access","value":mode}}),
                )
                .await;
            assert_eq!(result["state"], "applied", "{mode} {result}");
            assert_eq!(f.latest()["capabilities"]["access"]["sandbox"], mode);
        }
    }
    let old = f.target();
    adapter.close().await;
    observer.proxy.kill().await.unwrap();
    service.kill().await.unwrap();
    drop(adapter);
    f.updates.lock().unwrap().clear();
    let adapter = codex::new(f.clone());
    adapter.discover().await.unwrap();
    assert_eq!(f.latest()["nativeId"], id);
    assert_eq!(f.latest()["capabilities"]["offline"], "catalog");
    assert_eq!(adapter.snapshots().await.len(), 1);
    assert_eq!(
        f.run(&adapter, json!({"kind":"open"})).await["state"],
        "applied"
    );
    assert!(f.messages().to_string().contains(&nonce));
    assert!(f.messages().to_string().contains("first fixture answer"));
    assert_eq!(f.latest()["capabilities"]["resume"], true);
    let mut service = server(bin, &f).await;
    let resumed = f.run(&adapter, json!({"kind":"open","resume":true})).await;
    assert_eq!(resumed["state"], "applied", "{resumed}");
    assert_ne!(resumed["resumedRuntimeId"], old["runtimeId"]);
    assert_eq!(f.latest()["nativeId"], id);
    assert_eq!(
        adapter
            .execute(ticket(old, send("stale draft")))
            .await
            .unwrap()["reason"],
        "stale_target"
    );
    let second = f.run(&adapter, send("second fixture input")).await;
    assert_eq!(second["delivery"], "newTurn", "{second}");
    let (call, response) = calls.recv().await.unwrap();
    let input = call["input"].to_string();
    assert!(
        input.contains(&nonce)
            && input.contains("first fixture answer")
            && input.contains("second fixture input")
            && !input.contains("stale draft")
    );
    respond(response, "second fixture answer", None).await;
    f.wait("second turn", |st| {
        st["phase"] == "idle" && f.messages().to_string().contains("second fixture answer")
    })
    .await;
    let third = f.run(&adapter, send("interrupt fixture")).await;
    let (_, blocked) = calls.recv().await.unwrap();
    f.wait("interrupt target", |st| st["turnId"] == third["turnId"])
        .await;
    let steer=f.run(&adapter,json!({"kind":"send","expectedTurnId":third["turnId"],"text":"strict steer","mode":"steer"})).await;
    assert_eq!(steer["state"], "applied");
    assert_eq!(steer["turnId"], third["turnId"]);
    assert_eq!(steer["delivery"], "steer", "{steer}");
    let stop = f
        .run(
            &adapter,
            json!({"kind":"stop","expectedTurnId":third["turnId"]}),
        )
        .await;
    assert_eq!(stop["state"], "accepted", "{stop}");
    f.wait("interrupt evidence", |st| {
        st["phase"] == "idle"
            && f.updates.lock().unwrap().iter().any(|u| {
                u["turnOutcomes"].as_array().is_some_and(|a| {
                    a.iter()
                        .any(|o| o["turnId"] == third["turnId"] && o["status"] == "interrupted")
                })
            })
    })
    .await;
    if observer.sampled_steer_ids {
        // The fake provider is still blocked. The ACK above did not materialize
        // a second native user message before the interrupt ended this turn.
        let mut reader = Observer::new(bin, &f).await;
        assert_eq!(reader.user_ids(&id, &third["turnId"]).await.len(), 1);
        reader.proxy.kill().await.unwrap();
    }
    drop(blocked);
    adapter.close().await;
    service.kill().await.unwrap();
    eprintln!("Codex create, usage, offline history, resume, same-thread continuation, stale runtime, steer, interrupt passed (native tools {native}, settings {})",controls["compact"]==true);
}
