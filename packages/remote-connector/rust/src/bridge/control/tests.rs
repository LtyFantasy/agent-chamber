use super::super::engine;
use super::*;
use tokio_tungstenite::{client_async, tungstenite::client::IntoClientRequest};

// Both native tests use the same process-scope lease mutex for this SID.
static NATIVE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
pub(super) fn fixture_host(cmd: &mut Command, dir: &Path, launch: &Launch) -> Result<()> {
    let marker = std::fs::read_to_string(dir.join(".fixture"))?;
    ensure!(
        marker == std::env::var("RH_BRIDGE_TEST")?,
        "isolated desktop fixture required"
    );
    cmd.args([
        "--exact",
        "bridge::control::tests::isolated_selection",
        "--ignored",
        "--nocapture",
    ])
    .env("RH_TEST_LAUNCH", &launch.instance)
    .env("RH_TEST_ROOT", dir)
    .env("RH_BRIDGE_TEST", marker);
    Ok(())
}
async fn isolated_host(root: PathBuf) -> Result<()> {
    ensure!(
        std::env::var("RH_BRIDGE_TEST")? == std::fs::read_to_string(root.join(".fixture"))?,
        "missing fixture"
    );
    let stop = CancellationToken::new();
    let limit = stop.clone();
    tokio::spawn(async move {
        sleep(Duration::from_secs(70)).await;
        limit.cancel()
    });
    run(&root, &std::env::var("RH_TEST_LAUNCH")?, stop).await
}
struct Worker {
    dir: PathBuf,
    home: PathBuf,
    bin: PathBuf,
    record: Mutex<Option<Value>>,
    ctrl: Arc<crate::codex::Controller>,
}
use crate::adapter::{Grant, Host};
#[async_trait::async_trait]
impl Host for Worker {
    fn state_dir(&self) -> PathBuf {
        self.dir.clone()
    }
    fn home(&self) -> PathBuf {
        self.home.clone()
    }
    fn stream_id(&self) -> String {
        String::from("fixture")
    }
    fn load(&self, key: &str) -> Option<Value> {
        if key == "codex.profile" {
            self.record.lock().unwrap().clone()
        } else {
            None
        }
    }
    fn save(&self, key: &str, v: &Value) -> Result<()> {
        if key == "codex.profile" {
            *self.record.lock().unwrap() = Some(v.clone());
        }
        Ok(())
    }
    fn codex_home(&self) -> PathBuf {
        self.home()
    }
    fn codex_proxy(&self) -> Option<PathBuf> {
        self.ctrl.proxy().or_else(|| Some(self.bin.clone()))
    }
    fn codex_desktop(&self) -> bool {
        self.ctrl.desktop()
    }
    fn codex_endpoint(&self) -> Option<Endpoint> {
        self.ctrl.endpoint()
    }
    async fn wake_codex(&self) -> Option<Endpoint> {
        self.ctrl.wake().await
    }
    fn enabled(&self, h: &str) -> bool {
        h == "codex"
    }
    fn grants(&self, _: &str) -> Vec<Grant> {
        vec![]
    }
    fn resolve(&self, _: &str, _: &Path) -> Option<Grant> {
        None
    }
    fn allowed(&self, _: &Grant) -> bool {
        false
    }
    async fn publish(&self, _: Value) -> Result<u64> {
        unreachable!("empty native profile")
    }
    fn origin(&self, _: Value) {
        unreachable!()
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
impl Worker {
    fn start(&self) -> (Arc<Worker>, CancellationToken, tokio::task::JoinHandle<()>) {
        self.start_with_store(true)
    }
    fn start_with_store(
        &self,
        available: bool,
    ) -> (Arc<Worker>, CancellationToken, tokio::task::JoinHandle<()>) {
        let ctrl = Arc::new(crate::codex::Controller::new(false, false));
        if !available {
            ctrl.simulate_cli_only();
        }
        let worker = Arc::new(Self {
            dir: self.dir.clone(),
            home: self.home.clone(),
            bin: self.bin.clone(),
            record: Mutex::new(self.load("codex.profile")),
            ctrl: ctrl.clone(),
        });
        let cancel = CancellationToken::new();
        let (ctx, token) = (worker.clone(), cancel.clone());
        (
            worker,
            cancel,
            tokio::spawn(async move { ctrl.run(ctx, token).await }),
        )
    }
}
async fn until(test: impl Fn() -> bool) -> Result<()> {
    timeout(Duration::from_secs(35), async {
        while !test() {
            sleep(Duration::from_millis(100)).await
        }
    })
    .await?;
    Ok(())
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires Windows and the signed Store App Server"]
async fn isolated_selection() -> Result<()> {
    let _serial = NATIVE.lock().await;
    if let Some(root) = std::env::var_os("RH_TEST_ROOT") {
        return isolated_host(PathBuf::from(root)).await;
    }
    if let Ok(marker) = std::env::var("RH_BRIDGE_TEST") {
        let dir = PathBuf::from(std::env::var_os("RH_ROOT").context("fixture root")?);
        ensure!(
            std::fs::read_to_string(dir.join(".fixture"))? == marker,
            "invalid fixture marker"
        );
        let home = dir.join("home");
        ensure!(
            std::env::var_os("CODEX_HOME") == Some(home.clone().into()),
            "wrong fixture profile"
        );
        let bin = PathBuf::from(std::env::var_os("RH_BIN").context("fixture binary")?);
        let worker = Worker {
            dir: dir.clone(),
            home: home.clone(),
            bin: bin.clone(),
            record: Mutex::default(),
            ctrl: Arc::new(crate::codex::Controller::new(false, false)),
        };
        let (first, stop, running) = worker.start();
        until(|| first.ctrl.status()["running"] == true)
            .await
            .context("independent host")?;
        let launch = load(&dir.join("desktop"), "active.bin")?;
        assert_ne!(launch.pid, std::process::id());
        assert_eq!(first.ctrl.status()["instance"], launch.instance);
        assert!(first.ctrl.endpoint().is_none());
        stop.cancel();
        running.await?;
        assert!(status(&dir).await?["running"] == true);
        let (next, stop, running) = worker.start();
        until(|| next.ctrl.status()["running"] == true)
            .await
            .context("host reattachment")?;
        assert_eq!(next.ctrl.status()["instance"], launch.instance);
        assert!(next.record.lock().unwrap().is_none());
        // The user may still be waiting to reopen ChatGPT. An independent
        // CLI on the same profile must never withdraw that launch address.
        let mut cli = Command::new(&bin)
            .args(["app-server", "--listen", "unix://"])
            .creation_flags(0x08000000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .current_dir(&home)
            .kill_on_drop(true)
            .spawn()?;
        until(|| {
            std::fs::read_dir(home.join("app-server-control"))
                .ok()
                .is_some_and(|mut entries| {
                    entries.any(|entry| {
                        entry.is_ok_and(|e| e.file_name() == "app-server-control.sock")
                    })
                })
        })
        .await
        .context("CLI service")?;
        sleep(Duration::from_secs(4)).await;
        assert!(next.ctrl.desktop() && cli.try_wait()?.is_none());
        assert_eq!(next.ctrl.status()["instance"], launch.instance);
        assert_eq!(next.ctrl.status()["event"], "waitingForDesktop");
        assert!(next.load("codex.profile").is_none());
        stop.cancel();
        running.await?;
        shutdown(&dir).await?;
        let idle = || lock(&dir.join("desktop/desktop.lock")).is_ok_and(|v| v.is_some());
        until(idle).await?;

        // The reverse order reproduces migration with an already active
        // CLI. No pre-filled transport binding is used in either direction.
        let (fresh, stop, running) = worker.start();
        until(|| fresh.ctrl.status()["running"] == true)
            .await
            .context("desktop with existing CLI")?;
        assert!(fresh.ctrl.desktop() && fresh.load("codex.profile").is_none());
        let endpoint = fresh.ctrl.wake().await.context("desktop wake")?;
        let mut socket = open(&endpoint.url, Some(&endpoint.token)).await?;
        handshake(&mut socket, &home).await?;
        drop(socket);
        stop.cancel();
        running.await?;
        shutdown(&dir).await?;
        until(idle).await?;
        assert!(cli.try_wait()?.is_none());

        // With no desktop registration the same live CLI is still usable.
        let (next, stop, running) = worker.start_with_store(false);
        until(|| !next.ctrl.desktop())
            .await
            .context("CLI discovery")?;
        assert_eq!(next.ctrl.proxy(), Some(bin));
        assert!(next.record.lock().unwrap().is_none());
        let adapter = crate::codex::new(next.clone());
        adapter.discover().await?;
        assert_eq!(
            next.load("codex.profile").context("no CLI binding")?["kind"],
            "proxy"
        );
        adapter.close().await;
        stop.cancel();
        running.await?;
        cli.kill().await?;
        // Neither a lost CLI nor a worker restart can select a new
        // desktop after the native handshake committed the proxy.
        let (last, stop, running) = next.start();
        until(|| !last.ctrl.desktop())
            .await
            .context("persistent CLI binding")?;
        sleep(Duration::from_millis(300)).await;
        assert_eq!(status(&dir).await?["running"], false);
        stop.cancel();
        running.await?;
        return Ok(());
    }
    let install = windows::discover().await?;
    let tmp = tempfile::Builder::new().prefix("b").tempdir()?;
    let dir = dunce::canonicalize(tmp.path())?;
    let home = dir.join("home");
    vault::private(&home, true)?;
    let marker = uid();
    std::fs::write(dir.join(".fixture"), &marker)?;
    std::fs::write(home.join("config.toml"), CONFIG)?;
    let mut test = Command::new(std::env::current_exe()?);
    test.env_clear()
        .current_dir(&dir)
        .creation_flags(0x08000000)
        .args([
            "--exact",
            "bridge::control::tests::isolated_selection",
            "--ignored",
            "--nocapture",
        ])
        .env("RH_ROOT", &dir)
        .env("RH_BRIDGE_TEST", marker)
        .env("RH_BIN", install.codex)
        .env("HTTP_PROXY", "http://127.0.0.1:1")
        .env("HTTPS_PROXY", "http://127.0.0.1:1")
        .env("NO_PROXY", "127.0.0.1,localhost");
    for key in [
        "SystemRoot",
        "WINDIR",
        "PATH",
        "ComSpec",
        "PATHEXT",
        "SystemDrive",
        "ProgramFiles",
        "ProgramData",
        "USERNAME",
        "PROCESSOR_ARCHITECTURE",
    ] {
        if let Some(v) = std::env::var_os(key) {
            test.env(key, v);
        }
    }
    for key in [
        "USERPROFILE",
        "HOME",
        "CODEX_HOME",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "TEMP",
        "TMP",
        "TMPDIR",
    ] {
        test.env(key, &home);
    }
    let result = test.kill_on_drop(true).status().await?;
    shutdown(&dir).await?;
    ensure!(result.success(), "isolated selection failed");
    Ok(())
}
fn make_launch(dir: &Path) -> Result<Launch> {
    let root = root(dir, true)?;
    let home = dir.join("home");
    vault::private(&home, true)?;
    let image = dunce::canonicalize(std::env::current_exe()?)?;
    Ok(Launch {
        instance: uid(),
        installation: crate::common::directory(&root)?.1,
        root,
        profile: crate::common::directory(&home)?.1,
        home,
        digest: "0".repeat(64),
        image,
        once: false,
        started: chrono::Utc::now().timestamp(),
        pid: std::process::id(),
        draining: None,
    })
}
#[tokio::test]
async fn copied_records_and_stale_pids_do_not_prove_liveness() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let dir = dunce::canonicalize(temp.path())?;
    let launch = make_launch(&dir)?;
    let root = &launch.root;
    assert!(pipe("..").is_err());
    assert!(pipe("AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA").is_err());
    store(root, "active.bin", &launch)?;
    assert!(status(&dir).await?["running"] == false);
    assert_eq!(load(root, "active.bin")?.instance, launch.instance);
    let copy = dir.join("other");
    vault::private(&copy, true)?;
    std::fs::copy(root.join("active.bin"), copy.join("active.bin"))?;
    assert!(load(&copy, "active.bin").is_err());
    assert!(identity(&copy, &launch).is_err());
    let _guard = lock(&root.join("desktop.lock"))?.unwrap();
    assert!(lock(&root.join("desktop.lock"))?.is_none());
    assert!(Connection::open(root).await.is_err());
    drop(_guard);
    let mut pending = launch.clone();
    pending.pid = 0;
    store(root, "launch.bin", &pending)?;
    shutdown(&dir).await?;
    assert_eq!(load(root, "launch.bin")?.started, 0);
    Ok(())
}
#[tokio::test]
async fn verifies_both_endpoints_before_forwarding_capabilities() -> Result<()> {
    let listener = TcpListener::bind((LOOPBACK, 0)).await?;
    let _peer = TcpStream::connect(listener.local_addr()?).await?;
    let (stream, _) = listener.accept().await?;
    let image = dunce::canonicalize(std::env::current_exe()?)?;
    let pid = std::process::id();
    windows::verify_socket(&stream, Some(pid), &image, None)?;
    assert!(windows::verify_socket(&stream, Some(pid + 1), &image, None).is_err());
    assert!(windows::verify_socket(
        &stream,
        Some(pid),
        &image.with_file_name("ChatGPT.exe"),
        None
    )
    .is_err());
    assert!(windows::verify_socket(&stream, None, &image, Some("OpenAI.Codex_fixture")).is_err());
    assert!(windows::verify_socket(&stream, None, &image, None).is_err());
    Ok(())
}

async fn open(url: &str, token: Option<&str>) -> Result<Socket> {
    let address = url::Url::parse(url)?;
    let peer = TcpStream::connect((LOOPBACK, address.port().unwrap())).await?;
    let mut req = url.into_client_request()?;
    if let Some(t) = token {
        req.headers_mut()
            .insert("Authorization", format!("Bearer {t}").parse()?);
    }
    let (ws, _) = client_async(req, peer)
        .await
        .map_err(|_| anyhow::anyhow!("upgrade rejected"))?;
    Ok(ws)
}
async fn handshake(ws: &mut Socket, home: &Path) -> Result<()> {
    engine::initialize(ws,&json!({"clientInfo":{"name":"fixture","version":"1"},"capabilities":{"experimentalApi":true}}),home).await?;
    list(ws).await
}
async fn list(ws: &mut Socket) -> Result<()> {
    let value = engine::call(ws, "thread/loaded/list", json!({})).await?;
    ensure!(value["data"].is_array(), "missing data");
    Ok(())
}

/// Runs with a real Store-bundled server and the real named pipe. Only
/// the identity of the Desktop substitute, the new version label and the
/// lease scope are fixtures. No ChatGPT process or user setting is touched.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires Windows and the signed Store App Server"]
async fn isolated_bridge() -> Result<()> {
    let _serial = NATIVE.lock().await;
    let install = windows::discover().await.context("Store discovery")?;
    let temp = tempfile::tempdir()?;
    let dir = dunce::canonicalize(temp.path())?;
    let launch = Arc::new(make_launch(&dir)?);
    let home = launch.home.clone();
    let listener = TcpListener::bind((LOOPBACK, 0)).await?;
    let config = CONFIG.replace("127.0.0.1:1", &listener.local_addr()?.to_string());
    std::fs::write(home.join("config.toml"), config)?;
    let (tx, rx) = mpsc::channel(8);
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let tx = tx.clone();
            tokio::spawn(async move {
                let _ = serve_model(socket, tx).await;
            });
        }
    });
    isolated_frontend(dir, launch, home, install, rx).await
}
const CONFIG: &str = r#"
model = "gpt-5.4"
model_provider = "fixture"
check_for_update_on_startup = false
approval_policy = "never"
sandbox_mode = "read-only"
[analytics]
enabled = false
[model_providers.fixture]
name = "fixture"
wire_api = "responses"
base_url = "http://127.0.0.1:1/v1"
"#;
async fn serve_model(mut socket: TcpStream, tx: mpsc::Sender<TcpStream>) -> Result<()> {
    let mut request = vec![];
    let mut buf = [0; 8192];
    loop {
        let n = socket.read(&mut buf).await?;
        ensure!(n != 0 && request.len() < 16 << 20, "bad request");
        request.extend_from_slice(&buf[..n]);
        let Some(pos) = request.windows(4).position(|w| w == b"\r\n\r\n") else {
            continue;
        };
        let headers = std::str::from_utf8(&request[..pos])?.to_ascii_lowercase();
        if !headers.starts_with("post /v1/responses ") {
            socket
                .write_all(
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await?;
            return Ok(());
        }
        let size = headers
            .lines()
            .find_map(|line| line.strip_prefix("content-length: ")?.parse::<usize>().ok())
            .context("unknown body")?;
        if request.len() < pos + 4 + size {
            continue;
        }
        let body: Value = serde_json::from_slice(&request[pos + 4..pos + 4 + size])?;
        if body
            .pointer("/text/format/schema/properties/title")
            .is_some()
        {
            return respond(socket, r#"{"title":"Fixture"}"#).await;
        }
        tx.send(socket).await?;
        return Ok(());
    }
}
async fn respond(mut socket: TcpStream, text: &str) -> Result<()> {
    let id = uid();
    let mut item =
        json!({"id":id,"type":"message","role":"assistant","content":[],"phase":"final_answer"});
    let mut reply = String::from(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
    );
    let mut emit = |kind: &str, mut v: Value| {
        v["type"] = json!(kind);
        reply.push_str(&format!("event: {kind}\ndata: {v}\n\n"));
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
    item["content"] = json!([{"type":"output_text","text":text,"annotations":[]}]);
    emit(
        "response.output_item.done",
        json!({"output_index":0,"item":item}),
    );
    emit(
        "response.completed",
        json!({"response":{"id":id,"object":"response","status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}),
    );
    socket.write_all(reply.as_bytes()).await?;
    socket.shutdown().await?;
    Ok(())
}
async fn isolated_frontend(
    dir: PathBuf,
    launch: Arc<Launch>,
    home: PathBuf,
    install: windows::Install,
    mut model: mpsc::Receiver<TcpStream>,
) -> Result<()> {
    let guard = lock(&launch.root.join("desktop.lock"))?.unwrap();
    store(&launch.root, "launch.bin", &launch)?;
    let io = server(&launch.instance, true)?;
    let hub = Hub::new(
        launch.instance.clone(),
        install.clone(),
        &home,
        CancellationToken::new(),
        true,
    )
    .await
    .context("launch")?;
    let lease = windows::Lease::acquire(&hub.address, true)
        .await
        .context("process lease")?;
    assert!(
        windows::Lease::acquire(&hub.address, true).await.is_err(),
        "a second helper acquired the lease"
    );
    let host = tokio::spawn(supervise(io, launch.clone(), hub.clone(), lease));
    let first = Client::connect(&dir, &home, false)
        .await
        .context("worker attach")?;
    assert_eq!(first.status()["event"], "waitingForDesktop");
    assert!(first.endpoint().is_none());
    let endpoint = first.wake().await.context("worker route")?;
    assert!(open(&endpoint.url, None).await.is_err());
    assert!(open(&endpoint.url, Some(&random::<32>())).await.is_err());
    let mut worker = open(&endpoint.url, Some(&endpoint.token))
        .await
        .context("worker WS")?;
    handshake(&mut worker, &home).await?;
    assert!(!first.retire().await);
    let mut desktop = open(&hub.address, None).await.context("desktop WS")?;
    let mut candidate = install;
    candidate.version.push_str(".fixture");
    // A newly admitted socket cannot be moved until initialization.
    assert!(!hub.rotate(candidate.clone()).await?);
    handshake(&mut desktop, &home).await?;
    assert_eq!(status(&dir).await?["clients"], 1);
    drop(first);
    timeout(Duration::from_secs(3), async {
        while let Some(Ok(msg)) = worker.next().await {
            if msg.is_close() {
                break;
            }
        }
    })
    .await
    .context("old route revocation")?;
    assert!(open(&endpoint.url, Some(&endpoint.token)).await.is_err());
    list(&mut desktop).await.context("worker handoff")?;
    let second = Client::connect(&dir, &home, false)
        .await
        .context("replacement attach")?;
    let new = second.endpoint().context("replacement route")?;
    assert!(new.url != endpoint.url && new.token != endpoint.token);
    assert!(!second.retire().await);
    let mut other = open(&new.url, Some(&new.token)).await?;
    handshake(&mut other, &home).await?;
    let original = hub.engine();
    let thread = engine::call(
        &mut desktop,
        "thread/start",
        json!({"cwd":home,"sandbox":"read-only","approvalPolicy":"never","ephemeral":false}),
    )
    .await
    .context("thread start")?;
    let id = thread["thread"]["id"].as_str().context("missing thread")?;
    assert!(
        !hub.rotate(candidate.clone()).await?,
        "must not abandon a blank draft"
    );
    let turn = engine::call(
        &mut desktop,
        "turn/start",
        json!({"threadId":id,"input":[{"type":"text","text":"test local response"}]}),
    )
    .await
    .context("turn start")?;
    let socket = timeout(Duration::from_secs(15), model.recv())
        .await?
        .context("loopback request")?;
    assert!(
        !hub.rotate(candidate.clone()).await?,
        "never replace an active writer"
    );
    assert!(!original.idle().await?);
    respond(socket, "fixture reply").await?;
    timeout(Duration::from_secs(20), async {
        loop {
            let msg = desktop.next().await.context("disconnected")??;
            if !msg.is_text() {
                continue;
            }
            let v: Value = serde_json::from_slice(msg.into_data().as_ref())?;
            if v["method"] == "turn/completed" && v["params"]["turn"]["id"] == turn["turn"]["id"] {
                ensure!(
                    v["params"]["turn"]["status"] == "completed",
                    "native turn failed"
                );
                return Ok::<_, anyhow::Error>(());
            }
        }
    })
    .await??;
    sleep(Duration::from_millis(850)).await;
    assert!(original.idle().await?, "independent idle probe");
    let mut broken = candidate.clone();
    broken.codex = home.join("absent.exe");
    assert!(hub.rotate(broken).await.is_err());
    list(&mut desktop)
        .await
        .context("discard failed candidate")?;
    sleep(Duration::from_millis(350)).await;
    assert!(hub
        .rotate(candidate.clone())
        .await
        .context("idle rollover")?);
    assert!(!original.live() && hub.engine().install == candidate);
    list(&mut desktop).await.context("retained socket")?;
    let loaded = engine::call(&mut desktop, "thread/loaded/list", json!({})).await?;
    assert!(loaded["data"].as_array().unwrap().iter().any(|v| v == id));
    let saved = engine::call(
        &mut desktop,
        "thread/read",
        json!({"threadId":id,"includeTurns":true}),
    )
    .await?;
    assert_eq!(saved["thread"]["turns"].as_array().unwrap().len(), 1);
    assert_eq!(saved["thread"]["turns"][0]["id"], turn["turn"]["id"]);
    assert!(model.try_recv().is_err(), "control was replayed");
    let mut new_worker = open(&new.url, Some(&new.token)).await?;
    handshake(&mut new_worker, &home).await?;
    second.shutdown().await?;
    timeout(Duration::from_secs(5), host).await???;
    assert_eq!(status(&dir).await?["event"], "draining");
    shutdown(&dir).await?;
    list(&mut desktop).await.context("draining desktop")?;
    drop(desktop);
    timeout(Duration::from_secs(5), hub.drain()).await??;
    drop(guard);
    assert_eq!(status(&dir).await?["running"], false);
    Ok(())
}
