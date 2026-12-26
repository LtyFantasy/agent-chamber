//! The public loopback address is stable. A desktop client and a worker
//! authenticate differently and never share credentials or upstream sockets.
use super::{
    engine::{self, Engine},
    relay::{Link, Relay},
    shared::*,
    windows::{self, Install},
};
use hmac::{Hmac, Mac};
use tokio::sync::{Notify, RwLock, Semaphore};
use tokio_tungstenite::{
    accept_hdr_async_with_config,
    tungstenite::handshake::server::{Request, Response},
};

pub(super) struct Worker {
    pub endpoint: Endpoint,
    pub stop: CancellationToken,
    pub claimed: AtomicBool,
}
struct State {
    event: &'static str,
    joined: bool,
    worker_attached: bool,
    workers: HashMap<String, Arc<Worker>>,
    links: HashMap<String, Arc<Link>>,
}
pub(super) struct Hub {
    pub instance: String,
    pub stop: CancellationToken,
    pub address: String,
    route: String,
    host: String,
    current: Mutex<Arc<Engine>>,
    state: Mutex<State>,
    epoch: Arc<AtomicU64>,
    front: Arc<Semaphore>,
    gate: RwLock<()>,
    refresh: Notify,
    #[cfg(test)]
    fixture: bool,
}
impl Hub {
    pub async fn new(
        instance: String,
        install: Install,
        home: &Path,
        stop: CancellationToken,
        #[cfg(test)] fixture: bool,
    ) -> Result<Arc<Self>> {
        let engine = Engine::launch(install, home).await?;
        let listener = TcpListener::bind((LOOPBACK, 0)).await?;
        let host = listener.local_addr()?.to_string();
        let route = format!("/desktop/{}", random::<24>());
        let address = format!("ws://{host}{route}");
        let hub = Arc::new(Self {
            instance,
            stop,
            address,
            route,
            host,
            current: Mutex::new(engine),
            state: Mutex::new(State {
                event: "waitingForDesktop",
                joined: false,
                worker_attached: false,
                workers: HashMap::new(),
                links: HashMap::new(),
            }),
            epoch: Arc::new(AtomicU64::new(0)),
            front: Arc::new(Semaphore::new(12)),
            gate: RwLock::new(()),
            refresh: Notify::new(),
            #[cfg(test)]
            fixture,
        });
        tokio::spawn(hub.clone().listen(listener));
        tokio::spawn(hub.clone().monitor());
        Ok(hub)
    }
    pub fn engine(&self) -> Arc<Engine> {
        self.current.lock().unwrap().clone()
    }
    pub fn status(&self) -> Value {
        let s = self.state.lock().unwrap();
        json!({"running":true,"instance":self.instance,"joined":s.joined,"workerAttached":s.worker_attached,
            "clients":s.links.values().filter(|l|l.desktop).count(),"event":if self.stop.is_cancelled(){"draining"}else{s.event}})
    }
    pub fn register(&self) -> Result<(String, Arc<Worker>)> {
        let home = self.engine().home.clone();
        let mut state = self.state.lock().unwrap();
        ensure!(!self.stop.is_cancelled(), "desktop draining");
        let route = format!("/worker/{}", random::<24>());
        let worker = Arc::new(Worker {
            endpoint: Endpoint {
                url: format!("ws://{}{}", self.host, route),
                token: random::<32>(),
                home,
            },
            stop: self.stop.child_token(),
            claimed: AtomicBool::new(false),
        });
        state.workers.insert(route.clone(), worker.clone());
        Ok((route, worker))
    }
    pub fn remove(&self, route: &str) {
        if let Some(worker) = self.state.lock().unwrap().workers.remove(route) {
            worker.stop.cancel();
        }
    }
    // A claim and retirement are mutually exclusive even when a prior
    // worker is handing its pipe to a replacement.
    pub fn claim(&self, worker: &Worker, wake: bool) -> Result<bool> {
        let state = self.state.lock().unwrap();
        ensure!(!self.stop.is_cancelled(), "desktop draining");
        if wake || state.worker_attached {
            worker.claimed.store(true, Ordering::Release);
        }
        Ok(state.joined || worker.claimed.load(Ordering::Acquire))
    }
    pub fn retire(&self) -> bool {
        let state = self.state.lock().unwrap();
        if self.stop.is_cancelled()
            || state.joined
            || state.worker_attached
            || self.front.available_permits() != 12
            || state
                .workers
                .values()
                .any(|w| w.claimed.load(Ordering::Acquire))
        {
            return false;
        }
        self.stop.cancel();
        true
    }
    fn report(&self, event: &'static str) {
        let mut state = self.state.lock().unwrap();
        if !state.links.values().any(|link| link.desktop) {
            state.event = event;
        }
    }
    async fn listen(self: Arc<Self>, listener: TcpListener) {
        loop {
            let result = tokio::select! {_=self.stop.cancelled()=>return,io=listener.accept()=>io};
            let Ok((stream, _)) = result else {
                self.stop.cancel();
                return;
            };
            let Ok(permit) = self.front.clone().try_acquire_owned() else {
                continue;
            };
            self.epoch.fetch_add(1, Ordering::AcqRel);
            let hub = self.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let handshake = tokio::select! {_=hub.stop.cancelled()=>return,r=timeout(Duration::from_secs(12),hub.handshake(stream))=>r};
                let Ok(Ok((id, relay, scope))) = handshake else {
                    return;
                };
                tokio::select! {_=scope.cancelled()=>{},_=relay.run()=>{}}
                hub.state.lock().unwrap().links.remove(&id);
                hub.epoch.fetch_add(1, Ordering::AcqRel);
            });
        }
    }
    async fn handshake(&self, mut stream: TcpStream) -> Result<(String, Relay, CancellationToken)> {
        stream.set_nodelay(true)?;
        let headers = timeout(Duration::from_secs(5), headers(&stream)).await??;
        let desktop = headers.route == self.route;
        let initial = self.engine();
        let scope = if desktop {
            let registration = self.desktop(&stream).await;
            if registration.is_err() {
                self.report("desktopIdentityRejected");
            }
            if registration? != initial.install {
                self.refresh.notify_one();
            }
            CancellationToken::new()
        } else {
            let worker = {
                let state = self.state.lock().unwrap();
                state
                    .workers
                    .get(&headers.route)
                    .filter(|w| state.joined || w.claimed.load(Ordering::Acquire))
                    .cloned()
            };
            let Some(worker) = worker
                .filter(|w| matches_token(&w.endpoint.token, headers.authorization.as_deref()))
            else {
                stream
                    .write_all(
                        b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                    )
                    .await?;
                anyhow::bail!("worker rejected")
            };
            worker.stop.clone()
        };
        let _guard = self.gate.read().await;
        let engine = self.engine();
        if desktop && !Arc::ptr_eq(&initial, &engine) {
            // Never carry a desktop identity decision over a store update.
            self.desktop(&stream).await?;
        }
        let upstream = engine
            .open()
            .await
            .inspect_err(|_| self.report("desktopServerUnavailable"))?;
        ensure!(
            !scope.is_cancelled() && !self.stop.is_cancelled() && engine.live(),
            "desktop not ready"
        );
        // Peek inspects a bounded request without consuming it. tungstenite
        // independently validates the complete upgrade before replying 101.
        let check = |req: &Request, res: Response| {
            let host = req.headers().get("host").and_then(|v| v.to_str().ok());
            if host != Some(self.host.as_str())
                || req.uri().to_string() != headers.route
                || req.headers().get_all("host").iter().count() != 1
            {
                return Err(tokio_tungstenite::tungstenite::http::Response::builder()
                    .status(403)
                    .body(None)
                    .unwrap());
            }
            Ok(res)
        };
        let config = ws_limits();
        let client = accept_hdr_async_with_config(stream, check, Some(config))
            .await
            .map_err(|_| anyhow::anyhow!("invalid upgrade"))?;
        let relay = Relay::new(client, upstream, desktop, self.epoch.clone());
        let id = uid();
        let mut state = self.state.lock().unwrap();
        ensure!(
            !scope.is_cancelled() && !self.stop.is_cancelled(),
            "connection revoked"
        );
        if desktop {
            state.joined = true;
            state.event = "desktopConnected";
        } else {
            state.worker_attached = true;
        }
        state.links.insert(id.clone(), relay.link.clone());
        self.epoch.fetch_add(1, Ordering::AcqRel);
        Ok((id, relay, scope))
    }
    async fn desktop(&self, stream: &TcpStream) -> Result<Install> {
        #[cfg(test)]
        if self.fixture {
            windows::verify_socket(
                stream,
                Some(std::process::id()),
                &std::env::current_exe()?,
                None,
            )?;
            return Ok(self.engine().install.clone());
        }
        windows::desktop(stream).await
    }
    pub async fn drain(&self) -> Result<()> {
        self.stop.cancel();
        // The user-level setting is already restored. Only verified, attached
        // local desktops can keep the old process alive while work drains.
        while self.engine().live() && self.state.lock().unwrap().links.values().any(|l| l.desktop) {
            sleep(Duration::from_millis(250)).await;
        }
        let _barrier = self.gate.write().await;
        self.engine().close().await
    }
    async fn monitor(self: Arc<Self>) {
        let mut next = Instant::now() + Duration::from_secs(900);
        let mut retry = Duration::from_secs(30);
        loop {
            let handshake = tokio::select! {_=self.stop.cancelled()=>return,_=self.refresh.notified()=>true,_=sleep(retry)=>false};
            if !self.engine().live() {
                self.stop.cancel();
                return;
            }
            #[cfg(test)]
            if self.fixture {
                continue;
            }
            if !handshake
                && ((Instant::now() < next && self.engine().install.complete())
                    || (retry != Duration::from_secs(30) && !self.quiet()))
            {
                continue;
            }
            let result = async {
                let target = windows::discover().await?;
                self.rotate(target).await
            }
            .await;
            match result {
                Ok(true) => {
                    retry = Duration::from_secs(30);
                    next = Instant::now() + Duration::from_secs(900);
                }
                Ok(false) => {
                    next = Instant::now();
                    retry = Duration::from_secs(5);
                }
                Err(_) => {
                    next = Instant::now();
                    retry = if retry == Duration::from_secs(30) {
                        Duration::from_secs(5)
                    } else {
                        (retry * 2).min(Duration::from_secs(60))
                    };
                    self.report("desktopServerUnavailable");
                }
            }
        }
    }
    fn quiet(&self) -> bool {
        let state = self.state.lock().unwrap();
        !self.stop.is_cancelled()
            && state.links.len() + self.front.available_permits() == 12
            && state.links.values().all(|l| l.idle())
    }
    async fn registered(&self, expected: &Install) -> Result<bool> {
        #[cfg(test)]
        if self.fixture {
            return Ok(expected.complete());
        }
        Ok(expected.complete() && windows::discover().await? == *expected)
    }
    /// Prepare a fresh engine while the current one remains usable. Reject a
    /// handoff on any activity, handshake, unknown response or incomplete probe.
    pub(super) async fn rotate(&self, target: Install) -> Result<bool> {
        let old = self.engine();
        if old.install == target {
            return Ok(true);
        }
        if !self.quiet() || !old.idle().await? || !self.quiet() {
            return Ok(false);
        }
        let next = Engine::launch(target.clone(), &old.home).await?;
        if !next.idle().await? || !self.quiet() {
            return Ok(false);
        }
        let links = self.state.lock().unwrap().links.clone();
        let mut staged = HashMap::new();
        for (id, link) in &links {
            if !link.desktop {
                continue;
            }
            let mut ws = next.open().await?;
            engine::initialize(
                &mut ws,
                &link.hello().context("missing desktop initialization")?,
                &old.home,
            )
            .await?;
            staged.insert(id.clone(), ws);
        }
        if !self.registered(&target).await? || !self.quiet() {
            return Ok(false);
        }
        let _admissions = self.gate.write().await;
        let epoch = self.epoch.load(Ordering::Acquire);
        if !self.quiet()
            || !old.idle().await?
            || epoch != self.epoch.load(Ordering::Acquire)
            || !self.quiet()
        {
            return Ok(false);
        }
        let mut paused = HashMap::new();
        for (id, link) in &links {
            paused.insert(id.clone(), link.pause().await?);
        }
        // Staged connections were opened before the last verification.
        // A peer closing during discovery must leave the old writer intact.
        use futures_util::FutureExt;
        for socket in staged.values() {
            let mut byte = [0];
            if matches!(
                socket.get_ref().peek(&mut byte).now_or_never(),
                Some(Ok(0) | Err(_))
            ) {
                return Ok(false);
            }
        }
        {
            let state = self.state.lock().unwrap();
            if epoch != self.epoch.load(Ordering::Acquire)
                || self.stop.is_cancelled()
                || !next.live()
                || !old.live()
                || links.len() + self.front.available_permits() != 12
                || links.len() != state.links.len()
                || links.keys().any(|id| !state.links.contains_key(id))
            {
                return Ok(false);
            }
            *self.current.lock().unwrap() = next;
        }
        // The original writer must have exited before any replacement resumes.
        if let Err(error) = old.close().await {
            self.stop.cancel();
            return Err(error);
        }
        let mut done = vec![];
        for (id, link) in paused {
            let _ = link.commit.send(staged.remove(&id));
            done.push(link.done);
        }
        let mut ok = true;
        for result in done {
            ok &= result.await.unwrap_or(false);
        }
        if !ok {
            self.report("desktopServerUnavailable");
        }
        Ok(true)
    }
}

struct Headers {
    route: String,
    authorization: Option<String>,
}
async fn headers(stream: &TcpStream) -> Result<Headers> {
    ensure!(
        stream.peer_addr()?.ip() == std::net::Ipv4Addr::LOCALHOST,
        "nonlocal client"
    );
    let mut buf = [0u8; 8192];
    loop {
        let n = stream.peek(&mut buf).await?;
        ensure!(n > 0, "closed");
        let Some(end) = buf[..n].windows(4).position(|s| s == b"\r\n\r\n") else {
            ensure!(n < buf.len(), "upgrade header too large");
            sleep(Duration::from_millis(10)).await;
            continue;
        };
        let mut lines = std::str::from_utf8(&buf[..end])?.split("\r\n");
        let request = lines.next().context("missing request")?;
        let route = request
            .strip_prefix("GET ")
            .and_then(|s| s.strip_suffix(" HTTP/1.1"))
            .context("invalid method")?;
        let mut fields = HashMap::new();
        for line in lines {
            let (name, value) = line.split_once(':').context("invalid header")?;
            ensure!(
                fields
                    .insert(name.to_ascii_lowercase(), value.trim())
                    .is_none(),
                "duplicate header"
            );
        }
        let host = stream.local_addr()?.to_string();
        ensure!(
            fields.get("host") == Some(&host.as_str())
                && fields
                    .get("upgrade")
                    .is_some_and(|s| s.eq_ignore_ascii_case("websocket"))
                && fields.get("sec-websocket-version") == Some(&"13")
                && fields
                    .get("sec-websocket-key")
                    .is_some_and(|v| v.len() == 24
                        && base64::engine::general_purpose::STANDARD
                            .decode(v)
                            .is_ok_and(|bytes| bytes.len() == 16)),
            "invalid websocket headers"
        );
        return Ok(Headers {
            route: route.to_owned(),
            authorization: fields.get("authorization").map(|v| v.to_string()),
        });
    }
}
fn matches_token(token: &str, supplied: Option<&str>) -> bool {
    let Some(value) = supplied.and_then(|s| s.strip_prefix("Bearer ")) else {
        return false;
    };
    if value.len() != token.len() {
        return false;
    }
    let Ok(mut expected) = Hmac::<Sha256>::new_from_slice(token.as_bytes()) else {
        return false;
    };
    let mut actual = expected.clone();
    expected.update(token.as_bytes());
    actual.update(value.as_bytes());
    actual
        .verify_slice(&expected.finalize().into_bytes())
        .is_ok()
}
