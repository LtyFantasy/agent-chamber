//! AGENT-CODE-HOOK | Remote Harness §6.1, §12.9, §12.18, §12.24, §12.46, §12.48.
//! One owner for each WebSocket lease. ACKs and local RPC tickets never
//! cross a lease. Only encrypted updates and completed receipts can replay.
pub use crate::pool::{Events, Factory, Family};
use crate::{
    host::{project, Core, ORIGIN_LIMIT, UPDATE_WINDOW},
    identity::Identity,
    journal::Receipt,
    pool::Pool,
    wire,
};
use anyhow::{bail, ensure, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use tokio::{
    net::TcpStream,
    sync::{mpsc, oneshot, watch},
    time::{self, timeout, Instant},
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Error, Message},
    MaybeTlsStream, WebSocketStream,
};
use tokio_util::sync::CancellationToken;
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
#[derive(PartialEq, Eq, Debug, Clone, Copy)]
pub enum Exit {
    Closed,
    Revoked,
    Unauthorized,
    Handover,
}

/// One slot in each direction. An offer is only a wake-up for the signed
/// updater. Across reconnects repeated or superseded hints cannot queue work.
#[derive(Clone)]
struct Updates {
    channel: &'static str,
    hints: watch::Sender<[u64; 3]>,
    progress: watch::Receiver<Value>,
    first_hint: bool,
}
impl Updates {
    // The capability is scoped to this connection. Remove it before comparing
    // authorization snapshots so server upgrades never reset native sessions.
    fn negotiated(local: &Option<Self>, ready: &mut Value) -> Option<Self> {
        let enabled = ready.as_object_mut()?.remove("connectorUpdate") == Some(Value::Bool(true));
        local.clone().filter(|_| enabled)
    }

    fn offer(&mut self, version: &str) -> Result<()> {
        let next = crate::dist::version(version)?;
        // A reconnect may restore the download origin. Retry the same
        // transient failure once per lease, still subject to the local clock.
        let retry =
            std::mem::take(&mut self.first_hint) && self.progress.borrow()["phase"] == "retrying";
        self.hints.send_if_modified(|last| {
            if next < *last || (next == *last && !retry) {
                return false;
            }
            *last = next;
            true
        });
        Ok(())
    }
}

struct Lease {
    socket: Socket,
    features: Value,
    updates: Option<Updates>,
    confirmed: u64,
    sent: u64,
    waiting: bool,
    receipts: BTreeMap<String, Receipt>,
    sent_receipts: usize,
    origins: usize,
    catalog_batches: usize,
    last_reply: Instant,
    last_command: Instant,
}
async fn send(ws: &mut Socket, f: Value) -> Result<()> {
    let text = String::from_utf8(wire::encode(&f)?)?;
    timeout(Duration::from_secs(10), ws.send(Message::text(text))).await??;
    Ok(())
}
async fn receive(ws: &mut Socket) -> Result<Value> {
    loop {
        match ws.next().await.context("socket closed")?? {
            Message::Text(t) => return wire::parse(t.as_bytes()),
            Message::Close(Some(c)) if u16::from(c.code) == 4401 => {
                return Ok(json!({"type":"revoked"}))
            }
            Message::Ping(_) | Message::Pong(_) => continue,
            _ => bail!("unexpected websocket frame"),
        }
    }
}
impl Lease {
    fn can_yield(&self, core: &Core, pool: &Pool) -> bool {
        if self.last_command.elapsed() < Duration::from_secs(30)
            || self.last_reply.elapsed() >= Duration::from_secs(45)
            || self.waiting
            || self
                .updates
                .as_ref()
                .is_some_and(|u| u.progress.has_changed().unwrap_or(false))
            || self.origins + self.sent_receipts + self.catalog_batches > 0
            || !self.receipts.is_empty()
            || !pool.idle()
        {
            return false;
        }
        let s = core.lock();
        s.journal.high == s.journal.acked
            && s.refresh.is_empty()
            && s.origins.is_empty()
            && s.media.idle()
            && s.catalog.as_ref().is_some_and(|c| c.pending.is_empty())
    }
    async fn ping(&mut self, core: &Core, pool: &Pool) -> Result<()> {
        if self.waiting {
            return Ok(());
        }
        let mut frame = json!({"type":"ping"});
        if let Some(updates) = &mut self.updates {
            frame["connectorUpdate"] = updates.progress.borrow_and_update().clone();
        }
        if self.features["antigravityCreation"] == true {
            frame["antigravityProjects"] = json!(pool.antigravity_projects().await);
        }
        if self.features["presence"] == true && self.sent > 0 {
            let observations = pool.presence(core);
            let s = core.lock();
            if s.catalog.as_ref().unwrap().pending.is_empty()
                && !s.journal.full()
                && s.journal.high == self.sent
            {
                frame["presence"] = json!({"streamId":s.journal.stream,"through":self.sent,"observations":observations});
            }
        }
        self.waiting = true;
        send(&mut self.socket, frame).await
    }
    fn queue(&mut self, item: Receipt) {
        if let Some(id) = item.value["commandId"].as_str() {
            self.receipts.insert(id.to_owned(), item);
        }
    }
    /// Select catalog or update under the same lock so a freshly discovered
    /// project is always registered before its first offline observation.
    async fn pump(&mut self, core: &Core, pool: &Pool) -> Result<()> {
        loop {
            enum Next {
                Wait,
                Done,
                Frame(Value),
                Proof(Value),
            }
            let next = {
                let mut s = core.lock();
                // Consume volatile evidence at its position in the live stream,
                // before later native updates can supersede the sender turn.
                if s.origins.front().is_some_and(|(seq, _)| *seq <= self.sent) {
                    let (_, f) = s.origins.pop_front().unwrap();
                    if self.origins >= ORIGIN_LIMIT
                        || s.lease.is_cancelled()
                        || s.journal.full()
                        || !s
                            .catalog
                            .as_ref()
                            .is_some_and(|c| c.pending.is_empty() && c.find(&f["target"]).is_some())
                    {
                        continue;
                    }
                    Next::Proof(f)
                } else if !s.catalog.as_ref().unwrap().pending.is_empty() {
                    let c = s.catalog.as_mut().unwrap();
                    if self.catalog_batches >= 2 {
                        Next::Wait
                    } else {
                        let mut rows = vec![];
                        while let Some((_, v)) = c.pending.pop_first() {
                            if c.find(&v).is_some() {
                                rows.push(v)
                            }
                            if rows.len() == 128 {
                                break;
                            }
                        }
                        if rows.is_empty() {
                            continue;
                        }
                        self.catalog_batches += 1;
                        Next::Frame(json!({"type":"catalog","workspaces":rows}))
                    }
                } else if !s.refresh.is_empty()
                    && self.sent - self.confirmed < UPDATE_WINDOW
                    && s.journal.high == self.sent
                    && !s.journal.full()
                {
                    // Revalidate after waiting for backpressure. No message
                    // body or prior turn outcome is copied to the new lease.
                    if let Some((_, Some(session))) = s.refresh.pop_first() {
                        if s.catalog.as_ref().unwrap().find(&session).is_some() {
                            s.journal
                                .enqueue(json!({"session":session,"messages":[]}))?;
                        }
                    }
                    continue;
                } else if self.sent - self.confirmed < UPDATE_WINDOW && s.journal.high > self.sent {
                    let seq = self.sent + 1;
                    let mut frame = s.journal.get(seq)?;
                    let session = &frame["update"]["session"];
                    let grant = s.catalog.as_ref().unwrap().find(session);
                    // Live Desktop frames cannot pass through a history-only peer.
                    let desktop = grant.is_some_and(|g| g.view["harness"] == "antigravity");
                    if grant.is_none()
                        || (desktop
                            && session["capabilities"]["offline"].is_null()
                            && self.features["antigravityInput"] != true)
                        || (!session["capabilities"]["offline"].is_null()
                            && self.features["offline"] != true)
                    {
                        ensure!(!self.features["discovery"].is_null(), "stale workspace");
                        // A skipped history was journaled but never reached the cloud.
                        // The next verified open must start a fresh projection.
                        if let Some(native) = session["nativeId"].as_str().filter(|_| {
                            grant.is_none()
                                || desktop
                                || session["capabilities"]["offline"] == "history"
                        }) {
                            let key = format!("antigravity.prefix.{native}");
                            if s.journal
                                .load(&key)?
                                .is_some_and(|p| p["runtime"] == session["runtimeId"])
                            {
                                s.journal.save(&key, &Value::Null)?;
                            }
                        }
                        frame = json!({"type":"skip","streamId":s.journal.stream,"seq":seq});
                    } else {
                        // A reconnect to a file-only server must preserve the original messages.
                        if desktop && self.features["antigravityMedia"] != true {
                            if let Some(media) =
                                frame["update"]["session"]["capabilities"].get_mut("media")
                            {
                                media["images"] = json!(false);
                                media["fetch"] = json!(false);
                            }
                        }
                        project(&mut frame, &self.features);
                    }
                    self.sent = seq;
                    Next::Frame(frame)
                } else {
                    Next::Done
                }
            };
            match next {
                Next::Wait => return self.ping(core, pool).await,
                Next::Done => break,
                Next::Frame(f) => send(&mut self.socket, f).await?,
                Next::Proof(f) => {
                    send(&mut self.socket, f).await?;
                    self.origins += 1;
                    if self.origins == ORIGIN_LIMIT {
                        self.ping(core, pool).await?;
                    }
                }
            }
        }
        if self.waiting || !core.lock().refresh.is_empty() {
            return Ok(());
        }
        let due = self
            .receipts
            .iter()
            .filter(|(_, r)| r.after <= self.confirmed)
            .map(|(k, _)| k.clone())
            .collect::<Vec<_>>();
        for id in due {
            let mut r = self.receipts.remove(&id).unwrap();
            if core.allowed(&r.scope).is_none() && r.value["reason"] != "workspace" {
                continue;
            }
            if self.features["offline"] != true {
                r.value.as_object_mut().unwrap().remove("resumedRuntimeId");
            }
            send(
                &mut self.socket,
                json!({"type":"receipt","receipt":r.value}),
            )
            .await?;
            self.sent_receipts += 1;
            if self.sent_receipts >= 32 {
                self.ping(core, pool).await?;
                break;
            }
        }
        Ok(())
    }
    fn handle(
        &mut self,
        frame: Value,
        core: &Arc<Core>,
        pool: &mut Pool,
        tx: &mpsc::UnboundedSender<Receipt>,
    ) -> Result<()> {
        ensure!(
            self.last_reply.elapsed() < Duration::from_secs(45),
            "expired lease"
        );
        // A release announcement neither acknowledges a heartbeat nor extends
        // the lease. Ignore unsolicited hints from an unnegotiated peer.
        if frame["type"] == "connectorRelease" {
            if let Some(updates) = &mut self.updates {
                updates.offer(
                    frame["version"]
                        .as_str()
                        .context("missing release version")?,
                )?;
            }
            return Ok(());
        }
        self.last_reply = Instant::now();
        match frame["type"].as_str() {
            Some("ack") => {
                let seq = frame["seq"].as_u64().context("sequence")?;
                ensure!(
                    frame["streamId"] == core.binding.stream && seq <= self.sent,
                    "invalid ack"
                );
                if seq > self.confirmed {
                    core.lock().journal.ack(seq)?;
                    self.confirmed = seq;
                }
            }
            Some("pong") if self.waiting => {
                self.waiting = false;
                self.catalog_batches = 0;
                self.origins = 0;
                self.sent_receipts = 0;
            }
            Some("command") => {
                self.last_command = Instant::now();
                pool.command(core, frame["command"].clone(), &self.features, tx)?;
            }
            _ => bail!("unexpected frame"),
        }
        Ok(())
    }
}
/// First probe the lease, then arm the manager and check it again atomically.
struct YieldRequest {
    commit: bool,
    answer: oneshot::Sender<bool>,
}
pub struct Service {
    pub core: Arc<Core>,
    factory: Factory,
    events: Events,
    pool: Option<Pool>,
    updates: Option<Updates>,
    yield_rx: mpsc::Receiver<YieldRequest>,
    tx: mpsc::UnboundedSender<Receipt>,
    rx: mpsc::UnboundedReceiver<Receipt>,
}
#[derive(Clone)]
pub struct Handover(mpsc::Sender<YieldRequest>);
impl Handover {
    /// Consuming a successful request exits the live lease. No stale idle flag
    /// can authorize an update once a new command has arrived.
    pub async fn request(&self) -> bool {
        self.query(true).await
    }
    pub async fn available(&self) -> bool {
        self.query(false).await
    }
    async fn query(&self, commit: bool) -> bool {
        let (answer, rx) = oneshot::channel();
        self.0.try_send(YieldRequest { commit, answer }).is_ok()
            && matches!(timeout(Duration::from_secs(3), rx).await, Ok(Ok(true)))
    }
}
impl Service {
    pub fn new(core: Arc<Core>, factory: Factory, events: Events) -> (Self, Handover) {
        let (tx, rx) = mpsc::unbounded_channel();
        let (y, yield_rx) = mpsc::channel(1);
        (
            Self {
                core,
                factory,
                events,
                pool: None,
                updates: None,
                yield_rx,
                tx,
                rx,
            },
            Handover(y),
        )
    }
    /// Called only after checking the managed installation and its publisher.
    pub(crate) fn enable_updates(
        &mut self,
        channel: &'static str,
        summary: &Value,
    ) -> (watch::Receiver<[u64; 3]>, watch::Sender<Value>) {
        let (hints, incoming) = watch::channel(crate::dist::update_floor(summary));
        let (outgoing, progress) = watch::channel(crate::dist::connector_update(summary));
        self.updates = Some(Updates {
            channel,
            hints,
            progress,
            first_hint: true,
        });
        (incoming, outgoing)
    }
    async fn connect(
        &mut self,
        identity: &Identity,
        attempt: &mut u32,
        cancel: CancellationToken,
    ) -> Result<Exit> {
        let core = &self.core;
        let d = &core.binding;
        let mut req =
            format!("{}/ws/remote", d.server.replacen("http", "ws", 1)).into_client_request()?;
        let mut auth = tokio_tungstenite::tungstenite::http::HeaderValue::from_str(&format!(
            "Bearer {}",
            d.token
        ))?;
        auth.set_sensitive(true);
        req.headers_mut().insert("Authorization", auth);
        if let Some(updates) = &self.updates {
            req.headers_mut()
                .insert("X-Chamber-Connector-Update", updates.channel.parse()?);
        }
        req.headers_mut()
            .extend(identity.connect(&d.endpoint_id, &d.token)?);
        for key in [
            "X-Chamber-Presence",
            "X-Chamber-Collaboration",
            "X-Chamber-Device-Status",
            "X-Chamber-Idle-Wake",
            "X-Chamber-Directory",
            "X-Chamber-Session-Tools",
            "X-Chamber-Reasoning-Ranges",
            "X-Chamber-Creation",
            "X-Chamber-Discovery",
            "X-Chamber-DSH",
            "X-Chamber-Claude",
            "X-Chamber-Antigravity",
            "X-Chamber-Antigravity-Input",
            "X-Chamber-Antigravity-Native-Input",
            "X-Chamber-Antigravity-Media",
            "X-Chamber-Antigravity-Creation",
            "X-Chamber-Offline",
        ] {
            req.headers_mut().insert(key, "1".parse()?);
        }
        let cfg = WebSocketConfig::default()
            .max_frame_size(Some(wire::LIMIT))
            .max_message_size(Some(wire::LIMIT));
        let mut socket = match timeout(
            Duration::from_secs(10),
            connect_async_with_config(req, Some(cfg), true),
        )
        .await?
        {
            Ok((ws, _)) => ws,
            Err(Error::Http(r)) if matches!(r.status().as_u16(), 401 | 403) => {
                return Ok(Exit::Unauthorized)
            }
            Err(_) => bail!("connection failed"),
        };
        send(
            &mut socket,
            json!({"type":"hello","version":1,"workspaces":d.workspaces()}),
        )
        .await?;
        let mut features = timeout(Duration::from_secs(15), receive(&mut socket)).await??;
        if features["type"] == "revoked" {
            return Ok(Exit::Revoked);
        }
        ensure!(features["type"] == "ready", "missing negotiation");
        let updates = Updates::negotiated(&self.updates, &mut features);
        if !core.matches(&features) {
            if let Some(old) = self.pool.take() {
                old.close().await;
            }
        }
        core.online(features.clone(), cancel.clone())?;
        let pool = self
            .pool
            .get_or_insert_with(|| Pool::new(core, &self.factory, &self.events));
        if core.lock().collecting {
            pool.announce(core).await;
        }
        let (confirmed, replays) = {
            let s = core.lock();
            (s.journal.acked, s.journal.recent()?)
        };
        let mut lease = Lease {
            socket,
            features,
            updates,
            confirmed,
            sent: confirmed,
            waiting: false,
            receipts: BTreeMap::new(),
            sent_receipts: 0,
            origins: 0,
            catalog_batches: 0,
            last_reply: Instant::now(),
            last_command: Instant::now(),
        };
        for r in replays {
            lease.queue(r)
        }
        let mut heartbeat = time::interval(Duration::from_secs(15));
        heartbeat.set_missed_tick_behavior(time::MissedTickBehavior::Delay);
        heartbeat.tick().await;
        let mut uploads = tokio::task::JoinSet::new();
        // Device probes belong only to this socket. A reconnect discards any
        // late reading and never replays it through the session journal.
        let mut probes = tokio::task::JoinSet::new();
        *attempt = 0;
        // Re-announce the current snapshot even if the previous lease already
        // sent it. A candidate still reports verifying before its health gate.
        if lease.updates.is_some() {
            lease.ping(core, pool).await?;
        }
        (self.events)("ready");
        loop {
            lease.pump(core, pool).await?;
            if uploads.is_empty() && {
                let s = core.lock();
                !s.journal.full() && s.media.next(s.journal.acked).is_some()
            } {
                let ctx = core.clone();
                let stop = cancel.clone();
                uploads.spawn(async move { ctx.drain(stop).await });
            }
            tokio::select! {
                _ = time::sleep_until(lease.last_reply + Duration::from_secs(45)) => bail!("heartbeat timeout"),
                _ = heartbeat.tick() => lease.ping(core, pool).await?,
                // Keep at most one outstanding ping. If several changes
                // happen before a pong, send the newest state afterwards.
                Ok(()) = async { lease.updates.as_mut().unwrap().progress.changed().await },
                    if !lease.waiting && lease.updates.is_some() => lease.ping(core, pool).await?,
                _ = core.notify.notified() => {},
                Some(result) = uploads.join_next() => result??,
                Some(Ok(frame)) = probes.join_next() => send(&mut lease.socket, frame).await?,
                Some(r) = self.rx.recv() => lease.queue(r),
                Some(request) = self.yield_rx.recv() => {
                    let idle = lease.can_yield(core, pool) && self.rx.is_empty()
                        && uploads.is_empty();
                    if request.answer.send(idle).is_ok() && idle && request.commit {
                        return Ok(Exit::Handover)
                    }
                },
                input = receive(&mut lease.socket) => {
                    let f = input?;
                    if f["type"] == "revoked" {
                        return Ok(Exit::Revoked)
                    }
                    if f["type"] == "getDeviceStatus" {
                        // Keep the CPU sampling interval off the I/O loop. This
                        // request is neither a heartbeat nor a user command.
                        let id = f["requestId"].clone();
                        if probes.is_empty() {
                            probes.spawn_blocking(move || crate::device_status::probe(id));
                        } else {
                            send(&mut lease.socket, crate::device_status::unavailable(id)).await?;
                        }
                        continue;
                    }
                    lease.handle(f, core, pool, &self.tx)?;
                }
            }
        }
    }
    pub async fn run(mut self, stop: CancellationToken) -> Result<Exit> {
        let identity = crate::profile::online(&self.core.dir, &self.core.binding)?;
        let mut attempt = 0u32;
        let outcome = loop {
            let cancel = stop.child_token();
            let fault = self.core.failure.clone();
            let result = tokio::select! {
                biased;
                _ = stop.cancelled() => Ok(Exit::Closed),
                _ = fault.cancelled() => Err(anyhow::anyhow!("device storage unavailable")),
                r = self.connect(&identity, &mut attempt, cancel.clone()) => r,
            };
            cancel.cancel();
            self.core.offline();
            if result.is_ok() || self.core.failure.is_cancelled() {
                break result;
            }
            (self.events)("disconnected");
            let ms = (500u64 << attempt.min(6)).min(30000);
            attempt = attempt.saturating_add(1);
            tokio::select! {
                _ = stop.cancelled() => break Ok(Exit::Closed),
                _ = time::sleep(Duration::from_millis(ms)) => {}
            }
        };
        if let Some(p) = self.pool.take() {
            p.close().await;
        }
        match outcome.as_ref() {
            Ok(Exit::Revoked) => {
                (self.events)("revoked");
                self.core.binding.revoke(&self.core.dir)?;
            }
            Ok(Exit::Unauthorized) => (self.events)("unauthorized"),
            _ => {}
        }
        outcome
    }
}

#[test]
fn release_hints_require_both_peers_and_coalesce_across_leases() -> Result<()> {
    let (hints, mut incoming) = watch::channel([2, 0, 9]);
    let (reports, progress) = watch::channel(json!({"phase":"current","version":"2.0.9"}));
    let local = Some(Updates {
        channel: "windows-x64",
        hints,
        progress,
        first_hint: true,
    });
    let ready = || json!({"type":"ready","connectorUpdate":true});
    let mut scope = ready();
    assert!(Updates::negotiated(&None, &mut scope).is_none());
    assert_eq!(scope, json!({"type":"ready"}));
    assert!(Updates::negotiated(&local, &mut scope).is_none());
    scope["connectorUpdate"] = json!("true");
    assert!(Updates::negotiated(&local, &mut scope).is_none());
    let mut lease = Updates::negotiated(&local, &mut ready()).unwrap();
    assert!(lease.offer("2.0.010").is_err());
    lease.offer("2.0.8")?;
    lease.offer("2.0.9")?;
    assert!(!incoming.has_changed()?);
    lease.offer("2.0.10")?;
    lease.offer("2.0.11")?;
    lease.offer("2.0.10")?;
    assert_eq!(*incoming.borrow_and_update(), [2, 0, 11]);
    Updates::negotiated(&local, &mut ready())
        .unwrap()
        .offer("2.0.11")?;
    assert!(!incoming.has_changed()?);
    reports.send_replace(json!({"phase":"retrying","version":"2.0.9"}));
    let mut retry = Updates::negotiated(&local, &mut ready()).unwrap();
    retry.offer("2.0.11")?;
    assert!(incoming.has_changed()?);
    incoming.borrow_and_update();
    retry.offer("2.0.11")?;
    assert!(!incoming.has_changed()?);
    Ok(())
}
