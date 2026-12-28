//! AGENT-CODE-HOOK | Remote Harness §3.4, §12.16–17, §12.24, §12.30.
//! The socket reader never waits on REST, media or a command. A revision
//! fences stale REST observations. A single ordered publisher flushes deltas
//! before terminal frames and receipts, and queues images before their ACK.
use super::*;
use futures_util::SinkExt;
use media::{Scope, Source};
use native::Compact;
use projection::Projection;
use tokio::{
    sync::{mpsc, oneshot, Notify},
    time::{sleep, timeout, Instant},
};
use tokio_tungstenite::tungstenite::Message;

enum Output {
    Frames(Vec<V>, HashMap<String, Source>),
    Barrier(oneshot::Sender<()>),
}

pub(super) struct State {
    pub projection: Projection,
    pub compact: Option<Compact>,
    pending: HashSet<String>,
    accepted: VecDeque<(String, String)>,
    revision: u64,
    confirmed: Option<chrono::DateTime<chrono::Utc>>,
    partial: Option<V>,
    output: mpsc::Sender<Output>,
}
impl State {
    fn enqueue(&mut self, frames: Vec<V>) -> Result<()> {
        if frames.is_empty() {
            return Ok(());
        }
        let jobs = std::mem::take(&mut self.projection.media.jobs);
        self.output
            .try_send(Output::Frames(frames, jobs))
            .map_err(|_| anyhow!("KAP publisher blocked"))
    }
    fn flush(&mut self) -> Result<()> {
        if let Some(partial) = self.partial.take() {
            self.enqueue(vec![partial])?
        }
        Ok(())
    }
    pub fn emit(&mut self, frames: Vec<V>, delta: bool) -> Result<()> {
        if frames.is_empty() {
            return Ok(());
        }
        if delta && frames.len() == 1 && array(&frames[0]["messages"]).len() == 1 {
            if self.partial.as_ref().is_some_and(|v| {
                v["messages"][0]["messageId"] != frames[0]["messages"][0]["messageId"]
            }) {
                self.flush()?
            }
            self.partial = frames.into_iter().next();
            return Ok(());
        }
        self.flush()?;
        self.enqueue(frames)
    }
    pub fn progress(&mut self) -> Result<()> {
        if let Some(v) = self.compact.as_ref().and_then(Compact::progress) {
            if v["status"] != "running" {
                self.compact = None
            }
            if self.projection.controls["compaction"] != v {
                let frames = self.projection.configure("compaction", v);
                self.emit(frames, false)?;
            }
        }
        Ok(())
    }
    pub fn blocked(&self) -> bool {
        self.compact.is_some()
            || !self.pending.is_empty()
            || matches!(text(&self.projection.state["phase"]), "approval" | "input")
            || !array(&self.projection.state["approvals"]).is_empty()
    }
    pub fn confirmed(&self) -> bool {
        self.confirmed.is_some() && self.projection.ready
    }
}

pub(super) struct Channel {
    pub scope: Scope,
    pub workspace: String,
    pub state: Mutex<State>,
    sync: tokio::sync::Mutex<()>,
    changed: Notify,
}
impl Channel {
    pub async fn open(scope: Scope, workspace: String, initial: V) -> Result<Arc<Self>> {
        ensure!(scope.live(), "detached Kimi");
        let ws = timeout(Duration::from_secs(5), scope.kap.subscribe(scope.id())).await??;
        let mut projection = Projection::new(initial);
        projection.media.scope = Some(scope.clone());
        let (output, rx) = mpsc::channel(128);
        let this = Arc::new(Self {
            scope,
            workspace,
            state: Mutex::new(State {
                projection,
                compact: None,
                pending: HashSet::new(),
                accepted: VecDeque::new(),
                revision: 0,
                confirmed: None,
                partial: None,
                output,
            }),
            sync: Default::default(),
            changed: Notify::new(),
        });
        let runner = this.clone();
        tokio::spawn(async move {
            tokio::select! {
                _=runner.scope.cancel.cancelled()=>return,
                _=runner.run(ws)=>{},
                _=runner.background()=>{},
                _=runner.publisher(rx)=>{},
            }
            runner.scope.cancel.cancel();
        });
        let result = timeout(Duration::from_secs(6), async {
            while !this.ready() {
                ensure!(this.scope.live(), "detached Kimi");
                sleep(Duration::from_millis(20)).await;
            }
            Ok::<(), anyhow::Error>(())
        })
        .await;
        if !matches!(result, Ok(Ok(()))) {
            this.scope.cancel.cancel();
            bail!("no KAP snapshot")
        }
        let (refresh, models) = tokio::join!(this.refresh(), this.models());
        if refresh.is_err() || models.is_err() || this.drain().await.is_err() || !this.ready() {
            this.scope.cancel.cancel();
            bail!("KAP open failed")
        }
        Ok(this)
    }
    pub fn ready(&self) -> bool {
        self.scope.live() && self.state.lock().unwrap().projection.ready
    }
    pub fn snapshot(&self) -> V {
        self.state.lock().unwrap().projection.state.clone()
    }
    pub fn observation(&self) -> Option<V> {
        if !self.scope.live() {
            return None;
        }
        let s = self.state.lock().unwrap();
        let at = s.confirmed?;
        let p = &s.projection;
        if !p.ready
            || p.state["phase"] == "unknown"
            || (chrono::Utc::now() - at).num_milliseconds() > OBSERVATION_MAX_AGE_MS
        {
            return None;
        }
        let mut result = self.scope.target.clone();
        result["phase"] = p.state["phase"].clone();
        result["turnId"] = p.state["turnId"].clone();
        result["observedAt"] = json!(at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        Some(result)
    }
    pub fn route(&self, tail: &str) -> String {
        format!("sessions/{}{tail}", self.scope.id())
    }
    pub fn matches(&self, detail: &V) -> bool {
        matches(detail, &self.scope.grant, &self.workspace, self.scope.id())
    }
    pub async fn drain(&self) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        {
            let mut state = self.state.lock().unwrap();
            state.flush()?;
            state
                .output
                .try_send(Output::Barrier(tx))
                .map_err(|_| anyhow!("KAP publisher blocked"))?;
        }
        rx.await?;
        Ok(())
    }
    async fn publisher(&self, mut rx: mpsc::Receiver<Output>) -> Result<()> {
        while let Some(output) = rx.recv().await {
            match output {
                Output::Barrier(tx) => {
                    let _ = tx.send(());
                }
                Output::Frames(frames, mut jobs) => {
                    for mut frame in frames {
                        for msg in frame["messages"].as_array_mut().into_iter().flatten() {
                            if let Some(parts) =
                                msg.get_mut("attachments").and_then(V::as_array_mut)
                            {
                                for part in parts {
                                    if part["status"] != "pending" {
                                        continue;
                                    }
                                    if let Some(job) = jobs.remove(text(&part["id"])) {
                                        if self.scope.defer(part, job).await.is_err() {
                                            part["status"] = json!("unavailable")
                                        }
                                    }
                                }
                            }
                        }
                        ensure!(self.scope.live(), "expired Kimi publisher");
                        self.scope.ctx.publish(frame).await?;
                    }
                }
            }
        }
        Ok(())
    }
    async fn run(&self, mut ws: kap::Socket) -> Result<()> {
        let mut last_pong = Instant::now();
        let mut tick = tokio::time::interval(Duration::from_millis(80));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut ping = tokio::time::interval(Duration::from_secs(5));
        ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _=tick.tick()=>{
                    let mut s=self.state.lock().unwrap();
                    s.flush()?;s.progress()?;
                }
                _=ping.tick()=>{
                    ensure!(self.scope.live() && last_pong.elapsed()<Duration::from_secs(24),"KAP heartbeat expired");
                    ws.send(Message::Ping(Default::default())).await?;
                }
                event=kap::receive(&mut ws)=>match event?{
                    None=>last_pong=Instant::now(),
                    Some(v) if v.is_object()=>self.consume(v)?,
                    _=>{}
                }
            }
        }
    }
    async fn background(&self) -> Result<()> {
        let mut last = Instant::now();
        loop {
            tokio::select! {_=self.changed.notified()=>sleep(Duration::from_millis(80)).await,_=sleep(Duration::from_secs(5))=>{}}
            if !self.ready() {
                continue;
            }
            self.refresh().await?;
            if last.elapsed() > Duration::from_secs(60) {
                self.models().await?;
                last = Instant::now()
            }
        }
    }
    pub async fn models(&self) -> Result<()> {
        let options = native::models(&self.scope.kap.get("models").await.unwrap_or_default());
        ensure!(self.ready(), "Kimi detached");
        let mut s = self.state.lock().unwrap();
        let frames = s.projection.configure("models", options);
        s.emit(frames, false)
    }
    pub async fn refresh(&self) -> Result<()> {
        let _guard = self.sync.lock().await;
        for _ in 0..3 {
            let version = self.state.lock().unwrap().revision;
            let route = self.route("");
            let interactions = self.route("/interactions");
            let (detail, inbox) = tokio::try_join!(
                self.scope.kap.get(&route),
                self.scope.kap.get(&interactions)
            )?;
            ensure!(self.ready() && self.matches(&detail), "KAP session moved");
            let mut s = self.state.lock().unwrap();
            if version != s.revision {
                continue;
            }
            let frames = s.projection.reconcile(&detail, &inbox);
            s.emit(frames, false)?;
            s.confirmed = Some(chrono::Utc::now());
            return Ok(());
        }
        self.changed.notify_one();
        Ok(())
    }
    pub async fn check_turn(&self, expected: &V) -> Result<bool> {
        let version = self.state.lock().unwrap().revision;
        let data = self
            .scope
            .kap
            .get(&self.route("/agents/main/turns?page_size=1"))
            .await?;
        let Some(turns) = data["turns"].as_array() else {
            return Ok(false);
        };
        if !self.ready() {
            return Ok(false);
        }
        let state = self.state.lock().unwrap();
        Ok(state.revision == version
            && state.confirmed()
            && state.projection.state["turnId"] == *expected
            && match turns.last() {
                None => expected.is_null(),
                Some(t) if expected.is_null() => t["status"] == "ended",
                Some(t) => t["status"] == "running" && t["turn_id"] == *expected,
            })
    }
    pub async fn opener(&self, id: &str) -> Option<String> {
        let deadline = Instant::now() + Duration::from_millis(1200);
        while self.ready() && Instant::now() < deadline {
            if let Some((_, turn)) = self
                .state
                .lock()
                .unwrap()
                .accepted
                .iter()
                .find(|(k, _)| k == id)
            {
                return Some(turn.clone());
            }
            sleep(Duration::from_millis(25)).await;
        }
        None
    }
    fn consume(&self, e: V) -> Result<()> {
        ensure!(self.scope.live(), "expired subscription");
        let kind = text(&e["type"]);
        let mut s = self.state.lock().unwrap();
        if kind == "session" {
            let detail = &e["session"];
            if detail["id"] != self.scope.id() {
                return Ok(());
            }
            ensure!(self.matches(detail), "KAP session moved");
            if s.projection.ready
                && detail["pending_interaction"] == "none"
                && s.pending.is_empty()
                && detail["activity"] == "turn"
            {
                let frames = s.projection.reconcile(detail, &json!({"items":[]}));
                s.emit(frames, false)?;
            }
        } else {
            if e["session_id"] != self.scope.id() || e["agent_id"] != "main" {
                return Ok(());
            }
            ensure!(kind != "turns.failed", "failed KAP snapshot");
            if kind == "interaction" {
                if let Some(id) = e["interaction_id"].as_str() {
                    if e["status"] == "pending" {
                        s.pending.insert(id.to_owned());
                    }
                    if e["status"] == "ended" {
                        s.pending.remove(id);
                    }
                }
            }
            let live = s.projection.ready;
            if live {
                if let Some(compact) = &mut s.compact {
                    compact.event(&e);
                    s.progress()?
                }
            }
            let frames = s.projection.ingest(&e);
            s.emit(frames, kind == "item.delta")?;
            if live
                && kind == "item.ended"
                && !e["turn_id"].is_null()
                && e["turn_id"] == s.projection.state["turnId"]
            {
                let item = &e["item"];
                if item["type"] == "user_message"
                    && item["placement"] == "opener"
                    && item["outcome"] == "completed"
                    && item["origin"]["kind"] == "user"
                {
                    for id in array(&item["prompt_ids"])
                        .iter()
                        .filter_map(V::as_str)
                        .filter(|id| id.len() < 100)
                    {
                        s.accepted
                            .push_back((id.into(), text(&e["turn_id"]).into()));
                        if s.accepted.len() > 64 {
                            s.accepted.pop_front();
                        }
                    }
                }
                if let Some(proof) = origin(&s.projection.state, &e) {
                    self.scope.ctx.origin(proof)
                }
            }
        }
        if matches!(
            kind,
            "session" | "turns" | "turn.started" | "turn.ended" | "agent" | "interaction" | "queue"
        ) {
            s.revision += 1;
            s.confirmed = None;
            if s.projection.ready {
                self.changed.notify_one()
            }
        }
        Ok(())
    }
}

pub(super) fn origin(state: &V, e: &V) -> Option<V> {
    let i = &e["item"];
    if e["type"] != "item.ended"
        || e["agent_id"] != "main"
        || e["session_id"] != state["nativeId"]
        || e["turn_id"] != state["turnId"]
        || state["phase"] != "active"
        || i["type"] != "tool_call"
        || i["status"] != "ended"
        || i["outcome"] != "completed"
        || !i["error"].is_null()
        || i["name"] != "mcp__chamber__topic_controller_send_message"
    {
        return None;
    }
    let output = i["output"].as_str().filter(|s| s.len() <= 256 * 1024)?;
    crate::common::topic_origin(state, &json!({"content":[{"type":"text","text":output}]}))
}
