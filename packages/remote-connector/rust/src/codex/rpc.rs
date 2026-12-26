//! The CLI proxy exposes a WebSocket on stdio. A direct authenticated socket
//! is a different installation binding, even if both report the same home.
use super::*;
use futures_util::{SinkExt, StreamExt};
use std::process::Stdio;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    process::{Child, Command},
    sync::{mpsc, oneshot},
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    client_async_with_config, connect_async_with_config,
    tungstenite::{
        client::IntoClientRequest, protocol::WebSocketConfig, Error as WsError, Message,
    },
    WebSocketStream,
};
use url::Url;

#[derive(Clone, Copy, Debug)]
pub(super) enum Failure {
    Rejected,
    Lost,
    TooLarge,
    Stale,
}
type Reply = std::result::Result<V, Failure>;
type Check = Box<dyn FnOnce() -> bool + Send>;

struct Request {
    message: V,
    guard: Option<Check>,
    response: oneshot::Sender<Reply>,
}

#[derive(Clone)]
pub(super) struct Rpc {
    tx: mpsc::Sender<Request>,
    pub stop: CancellationToken,
}

fn config() -> Option<WebSocketConfig> {
    Some(
        WebSocketConfig::default()
            .max_frame_size(Some(32 << 20))
            .max_message_size(Some(32 << 20)),
    )
}

pub(super) fn local(endpoint: &Endpoint) -> Result<Url> {
    let mut u = Url::parse(&endpoint.url)?;
    ensure!(
        matches!(u.scheme(), "ws" | "wss")
            && u.username().is_empty()
            && u.password().is_none()
            && u.query().is_none()
            && u.fragment().is_none()
            && matches!(u.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"))
            && (1..=4096).contains(&endpoint.token.len())
            && endpoint.token.bytes().all(|c| (33..=126).contains(&c)),
        "invalid Codex endpoint"
    );
    if u.host_str() == Some("localhost") {
        u.set_host(Some("127.0.0.1"))?;
    }
    Ok(u)
}

pub(super) fn command(bin: &Path, home: &Path) -> Result<Command> {
    ensure!(
        bin.is_absolute() && bin.is_file() && home.is_absolute(),
        "invalid Codex installation"
    );
    let mut cmd = Command::new(bin.canonicalize()?);
    for (key, _) in std::env::vars_os() {
        let name = key.to_string_lossy().to_ascii_uppercase();
        if ["CHAMBER_", "RH_", "CHATGPT_", "CODEX_"]
            .iter()
            .any(|p| name.starts_with(p))
        {
            cmd.env_remove(key);
        }
    }
    cmd.env("CODEX_HOME", home).stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    Ok(cmd)
}

pub(super) fn socket_exists(home: &Path) -> bool {
    // AF_UNIX entries on Windows may not support stat.
    std::fs::read_dir(home.join("app-server-control")).is_ok_and(|mut entries| {
        entries.any(|e| e.is_ok_and(|e| e.file_name() == "app-server-control.sock"))
    })
}

pub(super) fn candidates(ctx: &Context) -> Vec<PathBuf> {
    if let Some(bin) = ctx.codex_proxy() {
        return vec![bin];
    }
    #[cfg(windows)]
    {
        let installed = std::env::var_os("LOCALAPPDATA")
            .map(|p| PathBuf::from(p).join("Programs/OpenAI/Codex/bin"));
        let path = std::env::var_os("PATH").unwrap_or_default();
        let mut out = vec![];
        for dirs in [
            installed.into_iter().collect::<Vec<_>>(),
            std::env::split_paths(&path).collect(),
        ] {
            for dir in dirs {
                if !dir.is_absolute() || dir.to_string_lossy().as_bytes().get(1) != Some(&b':') {
                    continue;
                }
                let bin = dir.join("codex.exe");
                if let Ok(path) = bin.canonicalize() {
                    if path.is_file() && !path.to_string_lossy().starts_with(r"\\?\UNC\") {
                        if !out.contains(&path) {
                            out.push(path);
                        }
                        break;
                    }
                }
            }
        }
        out
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let home = ctx.home();
        for dir in [
            home.join(".local/bin"),
            home.join(".npm-global/bin"),
            home.join("bin"),
            home.join(".local/share/pnpm"),
            "/usr/local/bin".into(),
            "/usr/bin".into(),
            "/opt/homebrew/bin".into(),
        ] {
            let Ok(bin) = dir.join("codex").canonicalize() else {
                continue;
            };
            let Ok(m) = bin.metadata() else { continue };
            if m.is_file()
                && m.mode() & 0o111 != 0
                && m.mode() & 0o022 == 0
                && (m.uid() == 0 || m.uid() == unsafe { libc::geteuid() })
                && (bin.starts_with(&home) || bin.starts_with("/usr") || bin.starts_with("/opt"))
            {
                return vec![bin];
            }
        }
        vec![]
    }
}

impl Rpc {
    pub async fn connect(
        endpoint: Option<&Endpoint>,
        bin: Option<&Path>,
        home: &Path,
        live: std::sync::Weak<Live>,
    ) -> Result<Self> {
        let (tx, rx) = mpsc::channel(64);
        let stop = CancellationToken::new();
        if let Some(endpoint) = endpoint {
            let mut req = local(endpoint)?.as_str().into_client_request()?;
            let mut auth = tokio_tungstenite::tungstenite::http::HeaderValue::from_str(&format!(
                "Bearer {}",
                endpoint.token
            ))?;
            auth.set_sensitive(true);
            req.headers_mut().insert("Authorization", auth);
            let (ws, _) = timeout(
                Duration::from_secs(5),
                connect_async_with_config(req, config(), true),
            )
            .await??;
            tokio::spawn(pump(ws, None, rx, stop.clone(), live));
        } else {
            let mut child = command(bin.context("missing Codex proxy")?, home)?
                .args(["app-server", "proxy"])
                .kill_on_drop(true)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()?;
            let pipes = tokio::io::join(
                child.stdout.take().context("missing reader")?,
                child.stdin.take().context("missing writer")?,
            );
            let (ws, _) = timeout(
                Duration::from_secs(5),
                client_async_with_config("ws://localhost/", pipes, config()),
            )
            .await??;
            tokio::spawn(pump(ws, Some(child), rx, stop.clone(), live));
        }
        Ok(Self { tx, stop })
    }

    pub async fn initialize(&self, home: &Path) -> Result<u32> {
        let result=self.call("initialize",json!({"clientInfo":{"name":"agent_chamber_connector","version":"1"},"capabilities":{"experimentalApi":true}})).await
            .map_err(|_|anyhow::anyhow!("Codex initialization failed"))?;
        let actual = Path::new(s(&result["codexHome"]));
        ensure!(
            actual.is_absolute() && actual.canonicalize()? == home.canonicalize()?,
            "Codex profile changed"
        );
        self.request(json!({"method":"initialized"}), None, false)
            .await
            .map_err(|_| anyhow::anyhow!("Codex handshake failed"))?;
        let pattern = regex::Regex::new(r"/0\.(\d+)\.\d+(?:[-+][\w.-]+)?(?:\s|$)")?;
        Ok(pattern
            .captures(s(&result["userAgent"]))
            .and_then(|c| c[1].parse().ok())
            .unwrap_or_default())
    }
    pub async fn call(&self, method: &str, params: V) -> Reply {
        self.request(json!({"method":method,"params":params}), None, true)
            .await
    }
    pub async fn mutate(&self, method: &str, params: V, guard: Check) -> Reply {
        self.request(json!({"method":method,"params":params}), Some(guard), true)
            .await
    }
    pub async fn decide(&self, id: V, decision: &V, guard: Check) -> Reply {
        self.request(
            json!({"id":id,"result":{"decision":decision}}),
            Some(guard),
            false,
        )
        .await
    }
    async fn request(&self, mut msg: V, guard: Option<Check>, wait: bool) -> Reply {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        if wait {
            msg["id"] = json!(NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        }
        let read = matches!(
            s(&msg["method"]),
            "thread/goal/get"
                | "thread/turns/list"
                | "thread/items/list"
                | "thread/images/read"
                | "thread/items/read"
        );
        let (tx, rx) = oneshot::channel();
        self.tx
            .try_send(Request {
                message: msg,
                guard,
                response: tx,
            })
            .map_err(|_| Failure::Lost)?;
        match timeout(Duration::from_secs(15), rx).await {
            Ok(Ok(reply)) => reply,
            _ => {
                if !read {
                    self.stop.cancel();
                }
                Err(Failure::Lost)
            }
        }
    }
}

// Only catalog and metadata replies can change scope. Keep the request
// identity so a response naming another thread cannot validate the old one.
enum Evidence {
    Page,
    Thread(String),
    Other,
}
impl Evidence {
    fn for_request(request: &V) -> Self {
        match s(&request["method"]) {
            "thread/list" => Self::Page,
            "thread/read" | "thread/resume" => {
                Self::Thread(s(&request["params"]["threadId"]).to_owned())
            }
            _ => Self::Other,
        }
    }
    fn check(self, live: &Live, result: &V) {
        match self {
            Self::Page => {
                for thread in array(&result["data"]) {
                    live.scope_evidence(s(&thread["id"]), Some(thread), &V::Null);
                }
            }
            Self::Thread(id) => live.scope_evidence(&id, Some(&result["thread"]), &result["cwd"]),
            Self::Other => {}
        }
    }
}

/// The single socket task orders events and write guards. Server request IDs may
/// equal outstanding client IDs, so method always takes precedence.
async fn pump<S: AsyncRead + AsyncWrite + Unpin>(
    mut ws: WebSocketStream<S>,
    mut child: Option<Child>,
    mut rx: mpsc::Receiver<Request>,
    stop: CancellationToken,
    live: std::sync::Weak<Live>,
) {
    let mut pending = HashMap::<u64, (oneshot::Sender<Reply>, Evidence)>::new();
    let mut failure = Failure::Lost;
    let mut flush = tokio::time::interval(Duration::from_millis(100));
    loop {
        tokio::select! {
            _=stop.cancelled()=>break,
            _=flush.tick()=>{
                if let Some(l)=live.upgrade(){l.flush();}
                pending.retain(|_,(tx,_)|!tx.is_closed());
            }
            next=rx.recv()=>{
                let Some(req)=next else {break};
                if req.response.is_closed(){continue}
                if req.guard.is_some_and(|check|!check()){
                    let _=req.response.send(Err(Failure::Stale));continue;
                }
                if !matches!(timeout(Duration::from_secs(5),ws.send(Message::Text(req.message.to_string().into()))).await,Ok(Ok(()))){break}
                if let Some(id)=req.message["id"].as_u64().filter(|_|req.message["method"].is_string()) {
                    pending.insert(id,(req.response,Evidence::for_request(&req.message)));
                } else {let _=req.response.send(Ok(V::Null));}
            }
            incoming=ws.next()=>{
                let raw=match incoming {
                    Some(Ok(Message::Text(t)))=>t.as_bytes().to_vec(),
                    Some(Ok(Message::Binary(b)))=>b.to_vec(),
                    Some(Ok(Message::Ping(_) | Message::Pong(_)))=>continue,
                    Some(Err(WsError::Capacity(_)))=>{failure=Failure::TooLarge;break}
                    _=>break,
                };
                let Ok(mut msg)=serde_json::from_slice::<V>(&raw) else {break};
                if msg["method"].is_string(){
                    if let Some(l)=live.upgrade(){l.event(msg);}
                } else if let Some((tx,evidence))=msg["id"].as_u64().and_then(|id|pending.remove(&id)){
                    if msg["error"].is_null(){
                        if let Some(l)=live.upgrade(){evidence.check(&l,&msg["result"]);}
                    }
                    let _=tx.send(if !msg["error"].is_null(){Err(Failure::Rejected)}
                        else if msg.get("result").is_some(){Ok(msg["result"].take())}else{Err(Failure::Lost)});
                }
            }
        }
    }
    stop.cancel();
    for (_, (tx, _)) in pending {
        let _ = tx.send(Err(failure));
    }
    if let Some(l) = live.upgrade() {
        l.lost();
    }
    if let Some(c) = child.as_mut() {
        let _ = c.kill().await;
    }
}

/// Start a listener only on an explicit, still valid offline resume. It owns
/// its lifetime. The connector kills only the proxy launched by connect().
pub async fn wake(bin: &Path, home: &Path, valid: impl Fn() -> bool) -> Result<()> {
    ensure!(valid(), "expired");
    let mut cmd = command(bin, home)?;
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(0x08000200);
    let mut child = cmd
        .args(["app-server", "--listen", "unix://"])
        .current_dir(home)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()?;
    for _ in 0..120 {
        sleep(Duration::from_millis(150)).await;
        ensure!(valid(), "expired");
        if socket_exists(home) {
            let probe = async {
                let rpc = Rpc::connect(None, Some(bin), home, std::sync::Weak::new()).await?;
                let result = rpc.initialize(home).await;
                rpc.stop.cancel();
                result
            };
            if matches!(timeout(Duration::from_secs(3), probe).await, Ok(Ok(_))) {
                return Ok(());
            }
        }
        ensure!(child.try_wait()?.is_none(), "listener exited");
    }
    anyhow::bail!("Codex listener timed out")
}
