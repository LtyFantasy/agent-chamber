//! A real HTTP/WS boundary, fresh credential and journal. No user account,
//! API keys, installed native clients or network routes outside loopback.
use anyhow::{ensure, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chamber_connector::{
    adapter::*,
    cloud::*,
    device::{Codex, Device},
    host::Core,
    pair::{self, Approval},
};
use ed25519_dalek::{Signature, VerifyingKey};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        handshake::server::{Request, Response},
        Message,
    },
    WebSocketStream,
};
use tokio_util::sync::CancellationToken;

struct Probe {
    ctx: Context,
    root: PathBuf,
    count: Arc<AtomicUsize>,
}
fn update(t: &Value) -> Value {
    let mut s = t.clone();
    let obj = s.as_object_mut().unwrap();
    let fields = json!({"title":"real native title","phase":"idle","updatedAt":now(),"turnId":null,"approvals":[],
 "capabilities":{"send":true,"busySend":"steer","approve":false,"stop":false,"resume":true},
 "directory":{"os":"linux","cwd":"/project","origin":true}});
    obj.extend(fields.as_object().unwrap().clone());
    json!({"session":s,"messages":[]})
}
#[async_trait::async_trait]
impl Adapter for Probe {
    fn harnesses(&self) -> &'static [&'static str] {
        &["codex"]
    }
    async fn discover(&self) -> Result<()> {
        if let Some(g) = self.ctx.resolve("codex", &self.root) {
            if self.ctx.load("published").is_none() {
                self.ctx.publish(update(&g.target("thread", "r1"))).await?;
                self.ctx.save("published", &json!(true))?;
            }
        }
        Ok(())
    }
    async fn snapshots(&self) -> Vec<Value> {
        self.ctx
            .grants("codex")
            .iter()
            .map(|g| update(&g.target("thread", "r1"))["session"].take())
            .collect()
    }
    async fn execute(&self, t: Ticket) -> Result<Value> {
        assert!(t.current());
        self.count.fetch_add(1, Ordering::SeqCst);
        // The native completion can arrive on the same executor tick as its
        // activity update, before the WebSocket writer gets scheduled.
        let mut active = update(t.target());
        active["session"]["phase"] = json!("active");
        active["session"]["turnId"] = json!("live");
        self.ctx.publish(active).await?;
        self.ctx
            .origin(json!({"type":"origin","target":t.target(),"turnId":"live",
            "messageId":uid(),"proof":uid()}));
        Ok(t.receipt("applied"))
    }
    fn presence(&self) -> Vec<Value> {
        vec![]
    }
    fn handover_blocked(&self) -> bool {
        false
    }
    async fn close(&self) {}
}
struct User;
impl Approval for User {
    fn show(&self, url: &str, code: &str, web: &str, _: &str) -> Result<()> {
        ensure!(
            url.starts_with(&format!("{web}/remote#connect="))
                && !url.contains("ABC234")
                && code == "ABC234"
        );
        Ok(())
    }
    fn confirm(&self, account: &str) -> Result<bool> {
        Ok(account == "tester")
    }
}
async fn request(l: &TcpListener) -> Result<(TcpStream, String, Value)> {
    let (mut c, _) = l.accept().await?;
    let mut b = vec![];
    while !b.ends_with(b"\r\n\r\n") {
        ensure!(b.len() < 8192);
        b.push(c.read_u8().await?);
    }
    let h = String::from_utf8(b)?;
    let n: usize = h
        .to_ascii_lowercase()
        .lines()
        .find_map(|s| {
            s.strip_prefix("content-length: ")
                .map(|s| s.parse().unwrap())
        })
        .unwrap_or(0);
    ensure!(n <= 65536);
    let mut b = vec![0; n];
    c.read_exact(&mut b).await?;
    Ok((c, h, serde_json::from_slice(&b)?))
}
async fn respond(mut c: TcpStream, data: Value, status: u16) -> Result<()> {
    let body = json!({"data":data}).to_string();
    c.write_all(format!("HTTP/1.1 {status} fixture\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",body.len(),body).as_bytes()).await?;
    c.shutdown().await?;
    Ok(())
}
struct Issued {
    token: String,
    key: VerifyingKey,
    endpoint: String,
}
fn header<'a>(headers: &'a str, name: &str) -> Result<&'a str> {
    headers
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find_map(|(key, v)| key.eq_ignore_ascii_case(name).then_some(v.trim()))
        .ok_or_else(|| anyhow::anyhow!("missing {name}"))
}
fn verify(key: &VerifyingKey, proof: &str, payload: &Value) -> Result<()> {
    let bytes = URL_SAFE_NO_PAD.decode(proof)?;
    let signature = Signature::from_slice(&bytes)?;
    key.verify_strict(payload.to_string().as_bytes(), &signature)?;
    Ok(())
}
async fn authorize(l: &TcpListener, endpoint: String) -> Result<Issued> {
    let (c, h, b) = request(l).await?;
    ensure!(
        h.starts_with("POST /api/v1/remote/authorizations/start ")
            && b["workspaces"] == json!([])
            && b["discovery"]["excludedHarnesses"] == json!([])
    );
    let identity = header(&h, "X-Chamber-Identity")?.to_string();
    let key = VerifyingKey::try_from(URL_SAFE_NO_PAD.decode(&identity)?.as_slice())?;
    ensure!(header(&h, "X-Chamber-Proof").is_err());
    let code = "b".repeat(43);
    respond(c,json!({"linkId":uid(),"userCode":"ABC234","deviceCode":code,"expiresAt":"2099-01-01T00:00:00Z","intervalSeconds":1}),200).await?;
    let (c, h, b) = request(l).await?;
    ensure!(h.contains("/poll ") && b["deviceCode"] == code);
    ensure!(header(&h, "X-Chamber-Identity").is_err() && header(&h, "X-Chamber-Proof").is_err());
    let approval = uid();
    respond(
        c,
        json!({"status":"approved","approvalId":approval,"account":"tester","confirmOnDevice":true}),
        200,
    )
    .await?;
    let (c, h, first) = request(l).await?;
    ensure!(h.contains("/claim ") && first["deviceCode"] == code);
    ensure!(header(&h, "X-Chamber-Identity")? == identity);
    let proof = header(&h, "X-Chamber-Proof")?;
    verify(
        &key,
        proof,
        &json!(["chamber.remote.claim.v1", code, approval, first["token"]]),
    )?;
    respond(c, Value::Null, 503).await?;
    let (c, retry, again) = request(l).await?;
    ensure!(first == again);
    ensure!(
        header(&retry, "X-Chamber-Identity")? == identity
            && header(&retry, "X-Chamber-Proof")? == proof
    );
    respond(c, json!({"endpointId":endpoint}), 200).await?;
    Ok(Issued {
        token: first["token"].as_str().unwrap().into(),
        key,
        endpoint,
    })
}
type Ws = WebSocketStream<TcpStream>;
async fn read(ws: &mut Ws) -> Result<Value> {
    let m = ws.next().await.unwrap()?;
    Ok(serde_json::from_str(m.to_text()?)?)
}
async fn send(ws: &mut Ws, v: &Value) -> Result<()> {
    ws.send(Message::text(v.to_string())).await?;
    Ok(())
}
async fn connect(l: &TcpListener, issued: &Issued, excluded: Vec<Value>) -> Result<Ws> {
    let (c, _) = l.accept().await?;
    let mut ws = accept_hdr_async(c, |r: &Request, s: Response| {
        assert_eq!(r.uri().path_and_query().unwrap().as_str(), "/ws/remote");
        assert!(r.headers()["authorization"] == format!("Bearer {}", issued.token));
        assert!(r.headers()["X-Chamber-Identity"] == URL_SAFE_NO_PAD.encode(issued.key.as_bytes()));
        verify(
            &issued.key,
            r.headers()["X-Chamber-Proof"].to_str().unwrap(),
            &json!(["chamber.remote.identity.v1", issued.endpoint, issued.token]),
        )
        .unwrap();
        assert!(r.headers().get("Origin").is_none());
        for k in [
            "DSH",
            "Offline",
            "Discovery",
            "Claude",
            "Session-Tools",
            "Directory",
            "Collaboration",
            "Device-Status",
            "Idle-Wake",
            "Presence",
            "Creation",
        ] {
            assert_eq!(r.headers()[format!("X-Chamber-{k}")], "1");
        }
        Ok(s)
    })
    .await?;
    ensure!(read(&mut ws).await? == json!({"type":"hello","version":1,"workspaces":[]}));
    send(&mut ws,&json!({"type":"ready","version":1,"presence":true,"collaboration":true,"sessionTools":true,
 "discovery":{"mode":"all","revision":1+excluded.len(),"excludedHarnesses":[],"excludedProjects":excluded}})).await?;
    Ok(ws)
}
async fn run() -> Result<()> {
    let parent = std::env::current_dir()?.join("private");
    let l = TcpListener::bind("127.0.0.1:0").await?;
    let mut d = Device::prepare(
        &format!("http://{}", l.local_addr()?),
        &[],
        &[],
        Codex::Auto,
    )?;
    let (paired, previous) = tokio::try_join!(
        pair::bind(&mut d, &parent, "test", None, false, User),
        authorize(&l, uid())
    )?;
    assert_eq!(paired, ());
    // A rejected bearer (e.g. expiry) is not a signed-out device. Keep the
    // previous profile through a failed browser flow, then reauthorize it.
    let (expired, _) = Service::new(
        Core::new(parent.clone(), d.clone(), None)?,
        Arc::new(|_| vec![]),
        Arc::new(|_| {}),
    );
    let reject = async {
        let (mut c, _) = l.accept().await?;
        let mut raw = Vec::new();
        while !raw.ends_with(b"\r\n\r\n") {
            ensure!(raw.len() < 8192);
            raw.push(c.read_u8().await?);
        }
        ensure!(raw.starts_with(b"GET /ws/remote "));
        respond(c, Value::Null, 401).await
    };
    let (outcome, _) = tokio::try_join!(expired.run(CancellationToken::new()), reject)?;
    ensure!(outcome == Exit::Unauthorized && Device::read(&parent)? == d);
    let mut next = Device::prepare(&d.server, &[], &[], Codex::Auto)?;
    let deny = async {
        let (c, h, _) = request(&l).await?;
        ensure!(h.contains("/start "));
        respond(c, Value::Null, 403).await
    };
    let (denied, response) = tokio::join!(
        pair::bind(&mut next, &parent, "test", None, true, User),
        deny,
    );
    response?;
    ensure!(denied.is_err() && Device::read(&parent)? == d);
    let (_, issued) = tokio::try_join!(
        pair::bind(&mut next, &parent, "test", None, true, User),
        authorize(&l, previous.endpoint)
    )?;
    ensure!(previous.key == issued.key && previous.token != issued.token);
    ensure!(d.endpoint_id == next.endpoint_id && d.stream != next.stream);
    let d = Device::read(&parent)?;
    ensure!(d.token == issued.token);
    let core = Core::new(parent.clone(), d, None)?;
    let count = Arc::new(AtomicUsize::new(0));
    let calls = count.clone();
    let root = std::env::current_dir()?.join("project");
    std::fs::create_dir(&root)?;
    let (service, _) = Service::new(
        core.clone(),
        Arc::new(move |ctx| {
            vec![Arc::new(Probe {
                ctx,
                root: root.clone(),
                count: calls.clone(),
            })]
        }),
        Arc::new(|_| {}),
    );
    let stop = CancellationToken::new();
    let task = tokio::spawn(service.run(stop.clone()));
    let mut ws = connect(&l, &issued, vec![]).await?;
    let catalog = read(&mut ws).await?;
    ensure!(catalog["type"] == "catalog");
    let project = catalog["workspaces"][0]["projectId"].clone();
    let u = read(&mut ws).await?;
    ensure!(u["seq"] == 1 && u.pointer("/update/session/directory").is_none());
    let session = &u["update"]["session"];
    let t = json!({"installationId":session["installationId"],"workspaceId":session["workspaceId"],"nativeId":"thread","runtimeId":"r1"});
    let ack = |seq: u64| json!({"type":"ack","streamId":u["streamId"],"seq":seq});
    send(&mut ws, &ack(1)).await?;
    let mut cmd = json!({"type":"command","command":{"commandId":uid(),"expiresAt":"2099-01-01T00:00:00Z","action":{"kind":"open"},"target":t}});
    send(&mut ws, &cmd).await?;
    send(&mut ws, &cmd).await?;
    let u = read(&mut ws).await?;
    ensure!(u["seq"] == 2 && u["update"]["session"]["turnId"] == "live");
    let proof = timeout(Duration::from_secs(2), read(&mut ws))
        .await
        .map_err(|_| anyhow::anyhow!("lost live proof behind its own update"))??;
    ensure!(proof["type"] == "origin" && proof["target"] == t && proof["turnId"] == "live");
    ensure!(
        timeout(Duration::from_millis(120), read(&mut ws))
            .await
            .is_err(),
        "early receipt"
    );
    send(&mut ws, &ack(2)).await?;
    let r = read(&mut ws).await?;
    ensure!(r["receipt"]["state"] == "applied");
    send(&mut ws, &cmd).await?;
    ensure!(read(&mut ws).await? == r);
    ensure!(count.load(Ordering::SeqCst) == 1);
    cmd["command"]["commandId"] = json!(uid());
    cmd["command"]["expiresAt"] = json!("2001-01-01T00:00:00Z");
    send(&mut ws, &cmd).await?;
    ensure!(read(&mut ws).await?["receipt"]["reason"] == "expired");
    // A new server lease loses all previous live routing, even if negotiation is identical.
    drop(ws);
    let mut ws = connect(&l, &issued, vec![]).await?;
    ensure!(read(&mut ws).await?["type"] == "catalog");
    let snapshot = read(&mut ws).await?;
    ensure!(
        snapshot["seq"] == 3
            && snapshot["update"]["session"]["nativeId"] == "thread"
            && snapshot["update"]["messages"] == json!([])
    );
    send(&mut ws, &ack(3)).await?;
    // The original completed receipts may follow. No native side effect is replayed.
    let mut body = update(&t);
    body["messages"] = json!([{"messageId":"text","turnId":null,"role":"assistant","text":"plain text","at":now(),"status":"completed"}]);
    ensure!(core.commit(body)? == 4);
    let mut text = read(&mut ws).await?;
    while text["type"] == "receipt" {
        text = read(&mut ws).await?;
    }
    ensure!(text["seq"] == 4 && text["update"]["messages"][0].get("attachments").is_none());
    ensure!(count.load(Ordering::SeqCst) == 1);
    send(&mut ws, &ack(5)).await?;
    drop(ws);
    let mut ws = connect(&l, &issued, vec![project]).await?;
    let s = read(&mut ws).await?;
    ensure!(s["type"] == "skip" && s["seq"] == 4);
    send(&mut ws, &ack(4)).await?;
    ensure!(
        timeout(Duration::from_millis(120), read(&mut ws))
            .await
            .is_err(),
        "receipt leaked"
    );
    ensure!(core.allowed(&t).is_none() && core.commit(update(&t)).is_err());
    // No authorized project or running harness is needed to read the host itself.
    let id = uid();
    send(&mut ws, &json!({"type":"getDeviceStatus","requestId":id})).await?;
    let reading = read(&mut ws).await?;
    ensure!(reading["type"] == "deviceStatus" && reading["requestId"] == id);
    ensure!(
        reading["snapshot"]["memory"]["totalBytes"]
            .as_u64()
            .unwrap_or(0)
            > 0
    );
    ensure!(reading["snapshot"]["cpu"]["cores"].as_u64().unwrap_or(0) > 0);
    send(&mut ws, &json!({"type":"revoked"})).await?;
    assert_eq!(task.await??, Exit::Revoked);
    ensure!(Device::read(&parent).is_err());
    Ok(())
}
#[test]
fn gateway() {
    // Process isolation also covers the Unix account key under XDG_CONFIG_HOME.
    if let Ok(marker) = std::env::var("RH24_GATEWAY_FIXTURE") {
        assert_eq!(std::fs::read_to_string(".test").unwrap(), marker);
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                timeout(Duration::from_secs(24), run())
                    .await
                    .unwrap()
                    .unwrap()
            });
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let dir = dunce::canonicalize(tmp.path()).unwrap();
    let marker = uid();
    std::fs::write(dir.join(".test"), &marker).unwrap();
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "gateway", "--nocapture"])
        .current_dir(&dir)
        .env("RH24_GATEWAY_FIXTURE", marker)
        .env("HOME", &dir)
        .env("USERPROFILE", &dir)
        .env("LOCALAPPDATA", &dir)
        .env("XDG_CONFIG_HOME", dir.join("cfg"))
        .env("XDG_STATE_HOME", dir.join("state"))
        .env_remove("CODEX_HOME")
        .env_remove("KIMI_CODE_HOME")
        .env("NO_PROXY", "127.0.0.1")
        .status()
        .unwrap();
    assert!(status.success());
}
