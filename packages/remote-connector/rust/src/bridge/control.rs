//! DPAPI-bound launch records carry installation and image identities, never
//! tokens. A live file lock and a private, local pipe prove the host is still
//! running. Dropping a worker revokes its own route only.
use super::{hub::Hub, shared::*, windows};
use anyhow::bail;
use std::{fs::File, io::Read, os::windows::io::AsRawHandle};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions},
};
use windows_sys::Win32::System::Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId};

#[derive(Serialize, Deserialize, Clone)]
struct Launch {
    instance: String,
    root: PathBuf,
    installation: String,
    home: PathBuf,
    profile: String,
    image: PathBuf,
    digest: String,
    once: bool,
    started: i64,
    pid: u32,
    draining: Option<Value>,
}
fn pipe(instance: &str) -> Result<String> {
    ensure!(
        uuid::Uuid::parse_str(instance)?.to_string() == instance,
        "invalid desktop instance"
    );
    Ok(format!(r"\\.\pipe\chamber-desktop-rust-{instance}"))
}
fn lock(path: &Path) -> Result<Option<File>> {
    use std::os::windows::fs::OpenOptionsExt;
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .custom_flags(0x00200000)
        .open(path)?;
    ensure!(
        file.metadata()?.is_file() && crate::common::file_ref(&file)?.1 == 1,
        "unsafe desktop lock"
    );
    match fs2::FileExt::try_lock_exclusive(&file) {
        Ok(()) => Ok(Some(file)),
        Err(e) if e.raw_os_error() == fs2::lock_contended_error().raw_os_error() => Ok(None),
        Err(e) => Err(e.into()),
    }
}
fn root(dir: &Path, create: bool) -> Result<PathBuf> {
    vault::private(dir, false)?;
    let root = dir.join("desktop");
    vault::private(&root, create)?;
    Ok(root)
}
fn store(root: &Path, file: &str, data: &Launch) -> Result<()> {
    vault::atomic(
        &root.join(file),
        &vault::protect(true, &serde_json::to_vec(data)?)?,
        true,
    )
}
fn load(root: &Path, file: &str) -> Result<Launch> {
    let data: Launch = serde_json::from_slice(&vault::protect(
        false,
        &vault::read(&root.join(file), 65536)?,
    )?)?;
    ensure!(
        data.root == root
            && crate::common::directory(root)?.1 == data.installation
            && data.image.is_absolute()
            && data.digest.len() == 64,
        "different installation"
    );
    pipe(&data.instance)?;
    Ok(data)
}
fn digest(image: &Path) -> Result<String> {
    let mut file = File::open(image)?;
    ensure!(file.metadata()?.is_file(), "missing executable");
    let mut hash = Sha256::new();
    let mut buf = vec![0; 65536];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(hex::encode(hash.finalize()))
}
fn identity(home: &Path, launch: &Launch) -> Result<()> {
    let (actual, profile) = crate::common::directory(home)?;
    ensure!(
        actual == launch.home && profile == launch.profile,
        "different Codex profile"
    );
    Ok(())
}
fn server(id: &str, first: bool) -> Result<NamedPipeServer> {
    Ok(ServerOptions::new()
        .first_pipe_instance(first)
        .reject_remote_clients(true)
        .max_instances(10)
        .create(pipe(id)?)?)
}
async fn send<W: AsyncWrite + Unpin>(io: &mut W, v: &Value) -> Result<()> {
    let raw = zeroize::Zeroizing::new(serde_json::to_vec(v)?);
    let data = vault::protect(true, &raw)?;
    ensure!(data.len() <= 131072, "ticket oversized");
    io.write_u32_le(data.len() as u32).await?;
    io.write_all(&data).await?;
    io.flush().await?;
    Ok(())
}
async fn read<R: AsyncRead + Unpin>(io: &mut R) -> Result<Value> {
    let n = io.read_u32_le().await?;
    ensure!((1..=131072).contains(&n), "invalid ticket size");
    let mut buf = vec![0; n as usize];
    io.read_exact(&mut buf).await?;
    let raw = zeroize::Zeroizing::new(vault::protect(false, &buf)?);
    Ok(serde_json::from_slice(&raw)?)
}
struct Route {
    hub: Arc<Hub>,
    path: String,
}
impl Drop for Route {
    fn drop(&mut self) {
        self.hub.remove(&self.path);
    }
}

async fn serve_peer(
    mut io: NamedPipeServer,
    hub: Arc<Hub>,
    launch: Arc<Launch>,
    released: CancellationToken,
) -> Result<()> {
    let mut pid = 0;
    // SAFETY: io owns this connected server instance; the returned PID is
    // accepted only after validating user/session and DPAPI challenge.
    ensure!(
        unsafe { GetNamedPipeClientProcessId(io.as_raw_handle(), &mut pid) } != 0,
        "cannot verify worker process"
    );
    windows::verify_pipe(pid, None)?;
    let challenge = uid();
    send(
        &mut io,
        &json!({"instance":launch.instance,"challenge":challenge,"installation":launch.installation,
        "home":launch.home,"profile":launch.profile,"once":launch.once}),
    )
    .await?;
    let (path, worker) = hub.register()?;
    let _route = Route {
        hub: hub.clone(),
        path,
    };
    let mut issued = false;
    let mut seq = 0u64;
    loop {
        let request = tokio::select! {
            _=hub.stop.cancelled()=>return Ok(()),
            r=timeout(Duration::from_secs(15),read(&mut io))=>r??
        };
        seq += 1;
        ensure!(
            request["instance"] == launch.instance
                && request["challenge"] == challenge
                && request["seq"] == seq,
            "stale request"
        );
        let status = hub.status();
        let mut reply = json!({"status":status,"seq":seq,"challenge":challenge});
        let mut shutdown = false;
        match request["op"].as_str().unwrap_or_default() {
            "query" => {}
            "watch" | "wake" => {
                if !issued && hub.claim(&worker, request["op"] == "wake")? {
                    identity(&launch.home, &launch)?;
                    reply["url"] = json!(worker.endpoint.url);
                    reply["token"] = json!(worker.endpoint.token);
                    issued = true;
                }
            }
            "retire" => {
                reply["retired"] = json!(hub.retire());
                shutdown = reply["retired"] == true;
            }
            "shutdown" => {
                shutdown = true;
                reply["draining"] = json!(true);
            }
            _ => bail!("unknown desktop operation"),
        }
        if shutdown {
            hub.stop.cancel();
            // The host confirms the environment is restored before ACK. A
            // failed release closes this pipe without a success response.
            timeout(Duration::from_secs(16), released.cancelled()).await?;
        }
        timeout(Duration::from_secs(5), send(&mut io, &reply)).await??;
        if shutdown {
            return Ok(());
        }
    }
}

/// A cold launch is short-lived, sealed and tied to the exact worker image.
/// The long-lived host is independent of cloud leases and worker restarts.
pub async fn run(dir: &Path, id: &str, cancel: CancellationToken) -> Result<()> {
    let root = root(dir, false)?;
    let _guard = lock(&root.join("desktop.lock"))?.context("desktop host already active")?;
    let mut launch = load(&root, "launch.bin")?;
    let age = chrono::Utc::now().timestamp() - launch.started;
    ensure!(
        launch.instance == id
            && launch.pid == 0
            && (0..=60).contains(&age)
            && !cancel.is_cancelled(),
        "expired desktop launch"
    );
    let exe = dunce::canonicalize(std::env::current_exe()?)?;
    ensure!(
        exe == launch.image && digest(&exe)? == launch.digest,
        "unexpected desktop image"
    );
    let home = PathBuf::from(std::env::var_os("CODEX_HOME").context("missing desktop profile")?);
    identity(&home, &launch)?;
    launch.pid = std::process::id();
    store(&root, "launch.bin", &launch)?;
    let install = windows::discover().await?;
    let io = server(id, true)?;
    let hub = Hub::new(
        id.into(),
        install,
        &launch.home,
        cancel.child_token(),
        #[cfg(test)]
        false,
    )
    .await?;
    let result = async {
        ensure!(!cancel.is_cancelled(), "desktop cancelled");
        // A test build must never write the signed-in user's settings.
        let lease = windows::Lease::acquire(&hub.address, cfg!(test)).await?;
        supervise(io, Arc::new(launch), hub.clone(), lease).await
    }
    .await;
    let drained = hub.drain().await;
    result.and(drained)
}

async fn supervise(
    mut io: NamedPipeServer,
    launch: Arc<Launch>,
    hub: Arc<Hub>,
    lease: windows::Lease,
) -> Result<()> {
    let mut lease = Some(lease);
    let mut absent = None;
    let started = Instant::now();
    let mut tick = tokio::time::interval(Duration::from_millis(500));
    let permits = Arc::new(tokio::sync::Semaphore::new(8));
    let released = CancellationToken::new();
    let result=async{
        store(&launch.root,"active.bin",&launch)?;
        loop {
            tokio::select!{
                _=hub.stop.cancelled()=>break,
                _=tick.tick()=>{
                    ensure!(hub.engine().live(),"desktop engine exited");
                    ensure!(lease.as_mut().is_none_or(windows::Lease::live),"desktop lease ended");
                    let snapshot=hub.status();
                    if launch.once{
                        if snapshot["joined"]==true{
                            if let Some(lease)=lease.take(){lease.release().await?;}
                            if snapshot["clients"]==0{
                                if absent.get_or_insert_with(Instant::now).elapsed()>=Duration::from_secs(30){break}
                            }else{absent=None;}
                        }else if started.elapsed()>=Duration::from_secs(1200){break}
                    }
                }
                r=io.connect()=>{
                    r?;
                    let next=server(&launch.instance,false)?;
                    let peer=std::mem::replace(&mut io,next);
                    if let Ok(p)=permits.clone().try_acquire_owned(){
                        let (hub,launch)=(hub.clone(),launch.clone());
                        let released = released.clone();
                        tokio::spawn(async move{let _permit=p;let _=serve_peer(peer,hub,launch,released).await;});
                    }
                }
            }
        }
        Ok(())
    }.await;
    hub.stop.cancel();
    drop(io);
    if let Some(lease) = lease {
        lease.release().await?;
    }
    // A failed one-shot release already consumed the lease. Never publish
    // a draining record or acknowledge shutdown on that path.
    result?;
    let mut ending = (*launch).clone();
    ending.draining = Some(hub.status());
    store(&launch.root, "active.bin", &ending)?;
    released.cancel();
    // Let the requesting peer flush its ACK before releasing the host lock.
    let _ = timeout(Duration::from_secs(5), permits.acquire_many(8)).await;
    Ok(())
}

struct Connection {
    io: NamedPipeClient,
    launch: Launch,
    challenge: String,
    seq: u64,
}
impl Connection {
    async fn open(root: &Path) -> Result<Self> {
        ensure!(
            lock(&root.join("desktop.lock"))?.is_none(),
            "desktop host absent"
        );
        let launch = load(root, "active.bin")?;
        ensure!(
            launch.pid != 0 && launch.draining.is_none(),
            "inactive host"
        );
        let mut io = ClientOptions::new().open(pipe(&launch.instance)?)?;
        let mut pid = 0;
        // SAFETY: io retains the named pipe handle across the PID lookup.
        ensure!(
            unsafe { GetNamedPipeServerProcessId(io.as_raw_handle(), &mut pid) } != 0
                && pid == launch.pid,
            "desktop process changed"
        );
        windows::verify_pipe(pid, Some(&launch.image))?;
        let value = read(&mut io).await?;
        ensure!(
            value["instance"] == launch.instance
                && value["installation"] == launch.installation
                && value["home"] == json!(launch.home)
                && value["profile"] == launch.profile
                && value["once"] == launch.once
                && load(root, "active.bin")?.instance == launch.instance,
            "different desktop host"
        );
        let challenge = value["challenge"]
            .as_str()
            .context("missing challenge")?
            .to_owned();
        uuid::Uuid::parse_str(&challenge)?;
        Ok(Self {
            io,
            challenge,
            launch,
            seq: 0,
        })
    }
    async fn request(&mut self, op: &str) -> Result<Value> {
        self.seq += 1;
        let request = json!({"op":op,"instance":self.launch.instance,"challenge":self.challenge,"seq":self.seq});
        let limit = if matches!(op, "shutdown" | "retire") {
            22
        } else {
            5
        };
        timeout(Duration::from_secs(limit), async {
            send(&mut self.io, &request).await?;
            let result = read(&mut self.io).await?;
            ensure!(
                result["seq"] == self.seq
                    && result["challenge"] == self.challenge
                    && result["status"]["instance"] == self.launch.instance,
                "invalid reply"
            );
            Ok(result)
        })
        .await?
    }
}

pub async fn status(dir: &Path) -> Result<Value> {
    if !dir.join("desktop/desktop.lock").try_exists()? {
        return Ok(json!({"running":false}));
    }
    let root = root(dir, false)?;
    if lock(&root.join("desktop.lock"))?.is_some() {
        return Ok(json!({"running":false}));
    }
    let record = load(&root, "active.bin")?;
    if let Some(draining) = record.draining {
        windows::verify_pipe(record.pid, Some(&record.image))?;
        return Ok(draining);
    }
    let mut io = timeout(Duration::from_secs(5), Connection::open(&root)).await??;
    Ok(io.request("query").await?["status"].take())
}

/// Explicit uninstall/revocation also works when no worker is alive. A
/// concurrent cold launch must finish or expire before it can be revoked.
pub async fn shutdown(dir: &Path) -> Result<()> {
    if !dir.join("desktop").try_exists()? {
        return Ok(());
    }
    let root = root(dir, false)?;
    let _launch = timeout(Duration::from_secs(35), async {
        loop {
            if let Some(lock) = lock(&root.join("launch.lock"))? {
                return Ok::<_, anyhow::Error>(lock);
            }
            sleep(Duration::from_millis(125)).await;
        }
    })
    .await??;
    let peer = timeout(Duration::from_secs(35), async {
        loop {
            if let Some(_guard) = lock(&root.join("desktop.lock"))? {
                // A cancelled launch can still have an unwaited child. Consume
                // its permit under the same lock before it can acquire a lease.
                if let Ok(mut launch) = load(&root, "launch.bin") {
                    if launch.pid == 0 {
                        launch.started = 0;
                        store(&root, "launch.bin", &launch)?;
                    }
                }
                return Ok::<_, anyhow::Error>(None);
            }
            if let Ok(record) = load(&root, "active.bin") {
                if record.draining.is_some()
                    && load(&root, "launch.bin").is_ok_and(|l| l.instance == record.instance)
                {
                    windows::verify_pipe(record.pid, Some(&record.image))?;
                    return Ok(None);
                }
                if let Ok(peer) = Connection::open(&root).await {
                    return Ok(Some(peer));
                }
            }
            sleep(Duration::from_millis(125)).await;
        }
    })
    .await??;
    let Some(mut io) = peer else { return Ok(()) };
    ensure!(
        io.request("shutdown").await?["draining"] == true,
        "desktop shutdown not confirmed"
    );
    Ok(())
}

#[derive(Default)]
struct View {
    status: Value,
    endpoint: Option<Endpoint>,
}
impl View {
    fn update(&mut self, launch: &Launch, value: Value) -> Result<()> {
        self.status = value["status"].clone();
        if let Some(raw) = value["url"].as_str() {
            let url = url::Url::parse(raw)?;
            let token = value["token"].as_str().context("missing worker proof")?;
            ensure!(
                url.scheme() == "ws"
                    && url.host_str() == Some(LOOPBACK)
                    && url.port().is_some()
                    && url.password().is_none()
                    && url.username().is_empty()
                    && url.query().is_none()
                    && url.fragment().is_none()
                    && url.path().starts_with("/worker/")
                    && token.len() == 43
                    && token
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'),
                "invalid local route"
            );
            self.endpoint = Some(Endpoint {
                home: launch.home.clone(),
                url: raw.into(),
                token: token.into(),
            });
        }
        Ok(())
    }
}
type CommandRequest = (&'static str, oneshot::Sender<bool>);
#[derive(Clone)]
pub struct Client {
    state: Arc<Mutex<View>>,
    tx: mpsc::Sender<CommandRequest>,
}
impl Client {
    pub async fn connect(dir: &Path, home: &Path, once: bool) -> Result<Self> {
        let root = root(dir, true)?;
        vault::private(home, true)?;
        let _launch = lock(&root.join("launch.lock"))?.context("desktop launch in progress")?;
        let mut child = None;
        if let Some(free) = lock(&root.join("desktop.lock"))? {
            let image = dunce::canonicalize(std::env::current_exe()?)?;
            let (home, profile) = crate::common::directory(home)?;
            let launch = Launch {
                instance: uid(),
                root: root.clone(),
                installation: crate::common::directory(&root)?.1,
                home,
                profile,
                digest: digest(&image)?,
                image: image.clone(),
                once,
                started: chrono::Utc::now().timestamp(),
                pid: 0,
                draining: None,
            };
            store(&root, "launch.bin", &launch)?;
            let mut cmd = Command::new(&image);
            windows::isolate(&mut cmd, &launch.home);
            #[cfg(not(test))]
            cmd.args(["desktop-host", &launch.instance, "--state-dir"])
                .arg(dir);
            #[cfg(test)]
            tests::fixture_host(&mut cmd, dir, &launch)?;
            drop(free);
            child = Some(
                cmd.creation_flags(0x08000200)
                    .current_dir(image.parent().context("missing image directory")?)
                    .spawn()?,
            );
        }
        let mut connection = timeout(Duration::from_secs(30), async {
            loop {
                if let Some(c) = child.as_mut() {
                    ensure!(c.try_wait()?.is_none(), "desktop host exited");
                }
                if let Ok(io) = Connection::open(&root).await {
                    return Ok::<_, anyhow::Error>(io);
                }
                sleep(Duration::from_millis(125)).await;
            }
        })
        .await??;
        ensure!(connection.launch.once == once, "different sharing mode");
        identity(home, &connection.launch)?;
        let first = connection.request("watch").await?;
        let mut view = View::default();
        view.update(&connection.launch, first)?;
        let state = Arc::new(Mutex::new(view));
        let (tx, mut rx) = mpsc::channel::<CommandRequest>(8);
        let client = Self {
            tx,
            state: state.clone(),
        };
        tokio::spawn(async move {
            loop {
                let interval = if state.lock().unwrap().endpoint.is_none() {
                    1
                } else {
                    5
                };
                let (op, done) = tokio::select! {
                    _=sleep(Duration::from_secs(interval))=>("watch",None),
                    request=rx.recv()=>match request{
                        Some((op,tx))=>(op,Some(tx)),None=>break
                    }
                };
                let Ok(value) = connection.request(op).await else {
                    break;
                };
                let ok = match op {
                    "retire" => value["retired"] == true,
                    "shutdown" => value["draining"] == true,
                    _ => true,
                };
                if state
                    .lock()
                    .unwrap()
                    .update(&connection.launch, value)
                    .is_err()
                {
                    break;
                }
                if let Some(tx) = done {
                    let _ = tx.send(ok);
                }
                if ok && matches!(op, "retire" | "shutdown") {
                    break;
                }
            }
            *state.lock().unwrap() = View {
                status: json!({"running":false}),
                endpoint: None,
            };
        });
        Ok(client)
    }
    async fn command(&self, operation: &'static str) -> bool {
        let (tx, rx) = oneshot::channel();
        self.tx.try_send((operation, tx)).is_ok()
            && matches!(
                timeout(
                    Duration::from_secs(if operation == "wake" { 6 } else { 24 }),
                    rx
                )
                .await,
                Ok(Ok(true))
            )
    }
    pub fn endpoint(&self) -> Option<Endpoint> {
        self.state.lock().unwrap().endpoint.clone()
    }
    pub fn status(&self) -> Value {
        self.state.lock().unwrap().status.clone()
    }
    pub async fn wake(&self) -> Option<Endpoint> {
        if !self.command("wake").await {
            return None;
        }
        self.endpoint()
    }
    pub async fn retire(&self) -> bool {
        self.command("retire").await
    }
    pub async fn shutdown(&self) -> Result<()> {
        ensure!(
            self.command("shutdown").await,
            "desktop shutdown not confirmed"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests;
