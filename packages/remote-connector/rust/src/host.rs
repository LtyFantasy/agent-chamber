//! AGENT-CODE-HOOK | Remote Harness §4, §6, §12.18, §12.46, §12.48.
//! The authority epoch follows scope, not network connectivity. Local
//! subscriptions survive a transport outage. Lease-only operations do not.
use crate::{
    adapter::{Context, Endpoint, Grant, Host},
    catalog::Catalog,
    device::{Codex, Device},
    journal::Journal,
    media::{self, Relay},
    pair, wire,
};
use anyhow::{ensure, Result};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

/// Maximum updates in flight and proofs per heartbeat on a single lease.
pub(crate) const UPDATE_WINDOW: u64 = 3;
pub(crate) const ORIGIN_LIMIT: usize = 8;

#[async_trait]
pub trait Desktop: Send + Sync {
    fn desktop(&self) -> bool;
    fn discovered(&self, ep: &Endpoint, stop: CancellationToken);
    fn proxy(&self) -> Option<PathBuf>;
    fn endpoint(&self) -> Option<Endpoint>;
    async fn wake(&self) -> Option<Endpoint>;
}
/// One ordered commit lane. Never hold this lock over an await or an adapter call.
pub(crate) struct State {
    pub journal: Journal,
    pub catalog: Option<Catalog>,
    pub media: Relay,
    // Only present during re-announcement. A concurrent commit supersedes
    // its stale snapshot, even when the native runtime ID has changed.
    pub refresh: BTreeMap<String, Option<Value>>,
    pub collecting: bool,
    // Bound to this lease only. Order a real-time proof immediately after the
    // sequence visible at capture, without writing proof material to SQLite.
    pub origins: VecDeque<(u64, Value)>,
    pub lease: CancellationToken,
}
pub struct Core {
    pub dir: PathBuf,
    pub binding: Device,
    pub http: reqwest::Client,
    desktop: Option<Arc<dyn Desktop>>,
    state: Mutex<State>,
    pub notify: Notify,
    pub failure: CancellationToken,
}
impl Core {
    pub fn new(dir: PathBuf, d: Device, desktop: Option<Arc<dyn Desktop>>) -> Result<Arc<Self>> {
        let j = d.journal(&dir, false)?;
        let off = CancellationToken::new();
        off.cancel();
        Ok(Arc::new(Self {
            dir,
            binding: d,
            http: pair::client()?,
            desktop,
            state: Mutex::new(State {
                journal: j,
                catalog: None,
                media: Relay::default(),
                refresh: BTreeMap::new(),
                collecting: false,
                origins: VecDeque::new(),
                lease: off,
            }),
            notify: Notify::new(),
            failure: CancellationToken::new(),
        }))
    }
    pub(crate) fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("device state poisoned")
    }
    pub fn context(self: &Arc<Self>, cancel: CancellationToken) -> Context {
        Arc::new(Instance {
            core: self.clone(),
            cancel,
        })
    }
    pub fn matches(&self, ready: &Value) -> bool {
        self.lock()
            .catalog
            .as_ref()
            .is_some_and(|c| c.ready == *ready)
    }
    pub fn allowed(&self, t: &Value) -> Option<Grant> {
        self.lock().catalog.as_ref()?.find(t).cloned()
    }
    fn session_key(session: &Value) -> String {
        json!([
            session["installationId"],
            session["workspaceId"],
            session["nativeId"]
        ])
        .to_string()
    }
    pub fn refresh(&self, snapshots: Vec<Value>) {
        let mut s = self.lock();
        for session in snapshots {
            s.refresh
                .entry(Self::session_key(&session))
                .or_insert(Some(session));
        }
        s.collecting = false;
        s.refresh.retain(|_, session| session.is_some());
    }
    pub fn online(&self, ready: Value, cancel: CancellationToken) -> Result<()> {
        let mut s = self.lock();
        s.refresh.clear();
        s.collecting = false;
        if s.catalog.as_ref().is_none_or(|c| c.ready != ready) {
            let catalog = Catalog::new(&self.binding, &mut s.journal, ready)?;
            s.catalog = Some(catalog);
            // A new scope cannot inherit data transfers from the previous one.
            s.media = Relay::default();
        } else if let Some(c) = &mut s.catalog {
            c.announce();
            s.collecting = true;
        }
        s.origins.clear();
        s.lease = cancel;
        Ok(())
    }
    pub fn offline(&self) {
        let mut s = self.lock();
        s.lease.cancel();
        s.origins.clear();
    }
    pub fn commit(&self, mut u: Value) -> Result<u64> {
        let mut s = self.lock();
        ensure!(
            s.catalog
                .as_ref()
                .and_then(|c| c.find(&u["session"]))
                .is_some(),
            "workspace unavailable"
        );
        if let Some(rows) = u["messages"].as_array_mut() {
            for m in rows {
                if let Some(parts) = m.get_mut("attachments").and_then(Value::as_array_mut) {
                    for a in parts {
                        if a["status"] == "pending" {
                            if let Some(p) = s
                                .journal
                                .load(&format!("media.{}", a["id"].as_str().unwrap_or_default()))?
                            {
                                *a = p;
                            }
                        }
                    }
                }
            }
        }
        let seq = s.journal.enqueue(u.clone())?;
        if s.collecting {
            s.refresh.insert(Self::session_key(&u["session"]), None);
        } else if !s.refresh.is_empty() {
            s.refresh.remove(&Self::session_key(&u["session"]));
        }
        s.media.committed(&u, seq);
        drop(s);
        self.notify.notify_one();
        Ok(seq)
    }
    pub async fn drain(&self, cancel: CancellationToken) -> Result<()> {
        loop {
            let job = {
                let mut s = self.lock();
                if cancel.is_cancelled() || s.journal.full() {
                    return Ok(());
                }
                let Some(v) = s.media.next(s.journal.acked) else {
                    return Ok(());
                };
                if s.catalog.as_ref().and_then(|c| c.find(&v.target)).is_none() {
                    s.media.remove(&v.id);
                    continue;
                }
                v
            };
            let mut result = None;
            for i in 0..3 {
                if i > 0 {
                    tokio::select! {_=cancel.cancelled()=>return Ok(()),_=tokio::time::sleep(Duration::from_millis(300*i))=>{}}
                }
                if self.allowed(&job.target).is_none() {
                    break;
                }
                let req = media::upload(
                    &self.http,
                    &self.binding,
                    &job.target,
                    &job.id,
                    &job.name,
                    &job.mime,
                    (*job.bytes).clone(),
                );
                let out = tokio::select! {biased;_=cancel.cancelled()=>return Ok(()),v=req=>v};
                match out {
                    Ok(v) => {
                        result = Some(v);
                        break;
                    }
                    Err(e)
                        if e.downcast_ref::<reqwest::Error>()
                            .is_some_and(|e| e.status().is_none_or(|s| s.is_server_error())) =>
                    {
                        continue
                    }
                    Err(_) => break,
                }
            }
            let mut s = self.lock();
            if cancel.is_cancelled() {
                return Ok(());
            }
            let State {
                journal,
                media,
                catalog,
                ..
            } = &mut *s;
            if catalog.as_ref().and_then(|c| c.find(&job.target)).is_none() {
                media.remove(&job.id);
            } else {
                media.finish(journal, &job, result)?;
                self.notify.notify_one();
            }
        }
    }
}
struct Instance {
    core: Arc<Core>,
    cancel: CancellationToken,
}
impl Instance {
    fn active(&self) -> bool {
        !self.cancel.is_cancelled()
    }
}
#[async_trait]
impl Host for Instance {
    fn state_dir(&self) -> PathBuf {
        self.core.dir.clone()
    }
    fn distribution_origin(&self) -> Option<String> {
        Some(self.core.binding.web.clone())
    }
    fn stream_id(&self) -> String {
        self.core.binding.stream.clone()
    }
    fn home(&self) -> PathBuf {
        self.core.binding.home.clone()
    }
    fn kimi_home(&self) -> PathBuf {
        self.core.binding.kimi.clone()
    }
    fn codex_home(&self) -> PathBuf {
        self.core.binding.codex.clone()
    }
    fn codex_proxy(&self) -> Option<PathBuf> {
        match &self.core.binding.transport {
            Codex::Proxy(p) => Some(p.clone()),
            _ => self.core.desktop.as_ref().and_then(|c| c.proxy()),
        }
    }
    fn codex_desktop(&self) -> bool {
        self.core.desktop.as_ref().is_some_and(|c| c.desktop())
            || matches!(self.core.binding.transport, Codex::Desktop)
    }
    fn codex_endpoint(&self) -> Option<Endpoint> {
        self.core
            .binding
            .transport
            .endpoint(&self.core.binding.codex)
            .or_else(|| self.core.desktop.as_ref()?.endpoint())
    }
    async fn wake_codex(&self) -> Option<Endpoint> {
        if !self.active() || !self.enabled("codex") || self.core.lock().lease.is_cancelled() {
            return None;
        }
        if let Some(e) = self.codex_endpoint() {
            return Some(e);
        }
        self.core.desktop.as_ref()?.wake().await
    }
    fn load(&self, k: &str) -> Option<Value> {
        self.core.lock().journal.load(k).unwrap_or_else(|_| {
            self.core.failure.cancel();
            None
        })
    }
    fn save(&self, k: &str, v: &Value) -> Result<()> {
        ensure!(self.active(), "expired scope");
        self.core.lock().journal.save(k, v)
    }
    fn automatic(&self) -> bool {
        self.active() && self.core.lock().catalog.as_ref().is_some_and(|c| c.auto)
    }
    fn codex_discovered(&self, ep: &Endpoint, stop: CancellationToken) {
        if self.enabled("codex") {
            if let Some(controller) = &self.core.desktop {
                controller.discovered(ep, stop);
            }
        }
    }
    fn antigravity_input(&self) -> Option<CancellationToken> {
        let s = self.core.lock();
        (self.active()
            && !s.lease.is_cancelled()
            && s.catalog.as_ref()?.ready["antigravityInput"] == true)
            .then(|| s.lease.clone())
    }
    fn antigravity_media(&self) -> bool {
        let s = self.core.lock();
        self.active()
            && !s.lease.is_cancelled()
            && s.catalog.as_ref().is_some_and(|c| {
                c.ready["antigravityInput"] == true && c.ready["antigravityMedia"] == true
            })
    }
    fn enabled(&self, h: &str) -> bool {
        self.active()
            && self
                .core
                .lock()
                .catalog
                .as_ref()
                .is_some_and(|c| c.enabled(h))
    }
    fn grants(&self, h: &str) -> Vec<Grant> {
        if !self.active() {
            return vec![];
        }
        self.core
            .lock()
            .catalog
            .as_ref()
            .map(|c| c.grants(h))
            .unwrap_or_default()
    }
    fn resolve(&self, h: &str, cwd: &Path) -> Option<Grant> {
        if !self.active() {
            return None;
        }
        let mut s = self.core.lock();
        let State {
            journal, catalog, ..
        } = &mut *s;
        let c = catalog.as_mut()?;
        let g = c.resolve(journal, h, cwd).ok()??;
        if !c.pending.is_empty() {
            self.core.notify.notify_one()
        }
        Some(g)
    }
    fn allowed(&self, g: &Grant) -> bool {
        self.active() && self.core.allowed(&g.view).as_ref() == Some(g)
    }
    async fn publish(&self, u: Value) -> Result<u64> {
        ensure!(self.active(), "expired scope");
        self.core.commit(u)
    }
    fn origin(&self, v: Value) {
        if !self.active() || wire::encode(&v).is_err() || v["type"] != "origin" {
            return;
        }
        let mut s = self.core.lock();
        let after = s.journal.high;
        // A just-published MCP event may still be waiting for the socket task
        // to run. Only accept it inside the current send window. Never wait
        // for a new ACK, a new grant, a reconnect, or new collaboration rights.
        if !s.lease.is_cancelled()
            && !s.collecting
            && s.refresh.is_empty()
            && s.origins.len() < ORIGIN_LIMIT
            && after.saturating_sub(s.journal.acked) <= UPDATE_WINDOW
            && !s.journal.full()
            && s.catalog.as_ref().is_some_and(|c| {
                c.ready["collaboration"] == true
                    && c.ready["presence"] == true
                    && c.pending.is_empty()
                    && c.find(&v["target"]).is_some()
            })
        {
            s.origins.push_back((after, v));
            drop(s);
            self.core.notify.notify_one();
        }
    }
    async fn download(&self, id: &str, a: &Value) -> Result<Vec<u8>> {
        let cancel = self.core.lock().lease.clone();
        tokio::select! {biased;_=self.cancel.cancelled()=>anyhow::bail!("expired scope"),_=cancel.cancelled()=>anyhow::bail!("offline"),x=media::download(&self.core.http,&self.core.binding,id,a)=>x}
    }
    async fn upload(
        &self,
        t: &Value,
        id: &str,
        name: &str,
        mime: &str,
        bytes: Vec<u8>,
    ) -> Result<Value> {
        let cancel = self.core.lock().lease.clone();
        ensure!(self.core.allowed(t).is_some(), "workspace unavailable");
        tokio::select! {biased;_=self.cancel.cancelled()=>anyhow::bail!("expired scope"),_=cancel.cancelled()=>anyhow::bail!("offline"),x=media::upload(&self.core.http,&self.core.binding,t,id,name,mime,bytes)=>x}
    }
    fn defer_image(
        &self,
        t: Value,
        id: String,
        name: String,
        mime: String,
        bytes: Vec<u8>,
    ) -> Result<()> {
        ensure!(
            self.active() && self.core.allowed(&t).is_some(),
            "workspace unavailable"
        );
        self.core.lock().media.add(t, id, name, mime, bytes)
    }
}

/// Project negotiated features again at send time. A reconnect can narrow
/// capabilities even while earlier encrypted updates are pending.
pub fn project(frame: &mut Value, r: &Value) {
    let u = &mut frame["update"];
    let s = &mut u["session"];
    if r["directory"] != true {
        s.as_object_mut().unwrap().remove("directory");
    }
    if r["sessionTools"] != true {
        s["capabilities"].as_object_mut().unwrap().remove("native");
    }
    if r["collaboration"] != true {
        s.as_object_mut().unwrap().remove("activity");
    }
    if r["offline"] == true
        && s["capabilities"]["claude"] == "history"
        && s["capabilities"]["resume"] == true
        && s["phase"] == "unloaded"
        && s["turnId"].is_null()
        && s["activity"].is_null()
        && s["approvals"].as_array().is_some_and(Vec::is_empty)
        && u["turnOutcomes"].as_array().is_none_or(Vec::is_empty)
    {
        u["session"]["capabilities"]["offline"] = json!("history");
    }
    // Older peers can still render the full original text without segment metadata.
    for m in u["messages"].as_array_mut().unwrap() {
        let fields = m.as_object_mut().unwrap();
        if r["collaboration"] != true {
            fields.remove("activityKind");
        }
        if r["reasoningRanges"] != true {
            fields.remove("reasoningRanges");
        }
    }
}
