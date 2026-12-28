//! =============================================================================
//! AGENT-CODE-HOOK | 修改本文件前必读
//! =============================================================================
//! [功能概念] Remote Harness · Codex 原生会话与离线交接
//! [代码职责] 核对原生档案、监督单一连接、按授权投影、执行定向操作。
//! [权威文档] Agent Chamber DocSpace plans/remote-harness-sessions-prototype.md
//!   §3.5–6、§12.6–7、§12.10、§12.21、§12.29–32。
//! [关键不变量] 严禁改投其他实例或补发未知操作。仅凭当前轮次的原生证据
//!   声明审批、结束或来源。离线只读，接续须显式授权并重验原线程。
//! [关联代码] adapter.rs、common.rs、codex/{rpc,session,commands,offline}.rs。
//! [修改检查]
//!   □ 已读 [权威文档]，确认修改符合设计意图
//!   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
//!   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
//!   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
//! =============================================================================
mod commands;
mod controls;
mod history;
mod media;
mod native;
mod offline;
mod rpc;
#[cfg(windows)]
mod selection;
#[cfg(windows)]
pub use selection::Controller;
mod session;
#[cfg(test)]
mod tests;

use crate::{
    adapter::{now, uid, Adapter, Context, Endpoint, Grant, Ticket, OBSERVATION_LIMIT},
    common,
};
use anyhow::{ensure, Context as _, Result};
use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use rpc::{Failure, Rpc};
use serde_json::{json, Value as V};
use session::{cache_key, phase, Session};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot, Mutex as AsyncMutex};
use tokio_util::sync::CancellationToken;

const FRAME: usize = 512 << 10;
fn s(v: &V) -> &str {
    v.as_str().unwrap_or_default()
}
fn array(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn key(v: &V) -> bool {
    s(v).encode_utf16().count() <= 256 && !s(v).is_empty() && !s(v).chars().any(|c| c < ' ')
}
fn uuid(value: &str) -> bool {
    value.len() == 36 && uuid::Uuid::parse_str(value).is_ok()
}
fn clean(text: &str, limit: usize) -> (String, bool) {
    let mut out = String::with_capacity(text.len().min(limit));
    let mut len = 0;
    for ch in text.chars() {
        len += ch.len_utf16();
        if len > limit {
            return (out, true);
        }
        out.push(if ch == '\0' { '\u{fffd}' } else { ch });
    }
    (out, false)
}
fn bounded(obj: &mut V, key: &str, text: &str, limit: usize) {
    let (text, truncated) = clean(text, limit);
    obj[key] = json!(text);
    if truncated {
        obj["truncated"] = json!(true);
    }
}
fn iso(ms: i64) -> Option<String> {
    if !(1..253402300800000).contains(&ms) {
        return None;
    }
    Some(DateTime::<Utc>::from_timestamp_millis(ms)?.to_rfc3339_opts(SecondsFormat::Millis, true))
}
fn seconds(v: &V) -> Option<i64> {
    v.as_i64()?.checked_mul(1000)
}
fn millis(v: &V) -> Option<i64> {
    Some(
        DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()?
            .timestamp_millis(),
    )
}
fn mark(directory: &mut V, ms: Option<i64>) -> bool {
    if let Some(at) = ms
        .and_then(iso)
        .filter(|at| s(&directory["lastActivityAt"]) < at.as_str())
    {
        directory["lastActivityAt"] = json!(at);
        true
    } else {
        false
    }
}
fn directory(g: &Grant, birth: Option<i64>, last: Option<i64>) -> V {
    let os = if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let mut v = json!({"os":os,"origin":false});
    if let Some(cwd)=g.cwd.to_str().filter(|p|p.encode_utf16().count()<=4096&&!p.chars().any(|c|c.is_control()||matches!(c,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))){
        v["cwd"]=json!(cwd);
    }
    if let Some(at) = birth.and_then(iso) {
        v["createdAt"] = json!(at);
    }
    mark(&mut v, last);
    v
}
fn same_path(g: &Grant, value: &V) -> bool {
    common::directory(Path::new(s(value))).is_ok_and(|(p, id)| p == g.cwd && id == g.identity)
}
fn eligible(t: &V) -> bool {
    key(&t["id"])
        && t["ephemeral"] != true
        && t["archived"] != true
        && t["parentThreadId"].is_null()
        && t["source"] != "subAgent"
        && t["source"].get("subAgent").is_none()
}
fn in_scope(g: &Grant, t: &V, id: &str) -> bool {
    eligible(t) && t["id"] == id && same_path(g, &t["cwd"])
}

fn same_endpoint(a: &Endpoint, b: &Endpoint) -> bool {
    a.url == b.url && a.token == b.token && a.home == b.home
}

enum Output {
    Frame {
        grant: Grant,
        target: V,
        frame: V,
        images: HashMap<String, media::Image>,
        stop: CancellationToken,
        scope: CancellationToken,
    },
    Barrier(oneshot::Sender<()>),
}
/// A single ordered publisher keeps native events responsive during ACKs.
/// Images are queued before their placeholder and transferred by the Host.
async fn publisher(
    ctx: Context,
    rpc: Rpc,
    mut rx: mpsc::Receiver<Output>,
    lifetime: CancellationToken,
) {
    while let Some(output) = rx.recv().await {
        match output {
            Output::Barrier(tx) => {
                let _ = tx.send(());
            }
            Output::Frame {
                grant,
                target,
                mut frame,
                mut images,
                stop,
                scope,
            } => {
                if scope.is_cancelled() || !ctx.allowed(&grant) {
                    continue;
                }
                if !images.is_empty() {
                    for msg in frame["messages"].as_array_mut().unwrap() {
                        if let Some(parts) = msg
                            .get_mut("attachments")
                            .and_then(serde_json::Value::as_array_mut)
                        {
                            for part in parts {
                                let id = s(&part["id"]);
                                if let Some(image) = images.remove(id) {
                                    if image
                                        .defer(&ctx, &grant, &target, id, &rpc, &stop)
                                        .await
                                        .is_err()
                                    {
                                        part["status"] = json!("unavailable");
                                    }
                                }
                            }
                        }
                    }
                }
                if !scope.is_cancelled() && ctx.allowed(&grant) && ctx.publish(frame).await.is_err()
                {
                    lifetime.cancel();
                    rpc.stop.cancel();
                    break;
                }
            }
        }
    }
}

struct Live {
    ctx: Context,
    runtime: String,
    stop: CancellationToken,
    out: mpsc::Sender<Output>,
    client: OnceLock<Rpc>,
    managed: Option<Endpoint>,
    minor: OnceLock<u32>,
    models: OnceLock<Arc<Vec<V>>>,
    sessions: Mutex<HashMap<String, Session>>,
    busy: Mutex<HashSet<String>>,
    observations: Mutex<Vec<(V, u64)>>,
}
impl Drop for Live {
    fn drop(&mut self) {
        self.stop.cancel();
        if let Some(rpc) = self.client.get() {
            rpc.stop.cancel();
        }
    }
}

struct Busy<'a>(&'a Live, String);
impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.busy.lock().unwrap().remove(&self.1);
    }
}

impl Live {
    fn hold(&self, key: &str) -> Option<Busy<'_>> {
        self.busy
            .lock()
            .unwrap()
            .insert(key.into())
            .then(|| Busy(self, key.into()))
    }
    fn version(&self) -> u32 {
        self.minor.get().copied().unwrap_or_default()
    }
    fn rpc(&self) -> &Rpc {
        self.client.get().expect("initialized Codex")
    }
    fn active(&self) -> bool {
        !self.stop.is_cancelled()
            && self.client.get().is_some_and(|r| !r.stop.is_cancelled())
            && self.ctx.enabled("codex")
            && self.managed.as_ref().is_none_or(|ep| {
                self.ctx.codex_desktop()
                    && self
                        .ctx
                        .codex_endpoint()
                        .is_some_and(|current| same_endpoint(ep, &current))
            })
    }
    async fn connect(
        ctx: Context,
        profile: &(PathBuf, String),
        ep: Option<&Endpoint>,
        bin: Option<&Path>,
        kind: &str,
    ) -> Result<Arc<Self>> {
        let (out, rx) = mpsc::channel(512);
        let live = Arc::new(Self {
            ctx: ctx.clone(),
            runtime: uid(),
            stop: CancellationToken::new(),
            out,
            client: OnceLock::new(),
            managed: ep.filter(|_| kind == "desktop").cloned(),
            minor: OnceLock::new(),
            models: OnceLock::new(),
            sessions: Mutex::default(),
            busy: Mutex::default(),
            observations: Mutex::default(),
        });
        if let Some(ep) = ep {
            ensure!(
                common::directory(&ep.home)? == *profile,
                "unexpected endpoint home"
            );
        }
        let rpc = Rpc::connect(ep, bin, &profile.0, Arc::downgrade(&live)).await?;
        let _ = live.client.set(rpc.clone());
        let version = rpc.initialize(&profile.0).await?;
        ensure!(
            live.active() && offline::home(&ctx)? == *profile,
            "profile changed"
        );
        ctx.save(
            "codex.profile",
            &json!({"path":profile.0,"identity":profile.1,"kind":kind}),
        )?;
        let _ = live.minor.set(version);
        let mut models = vec![];
        if version >= 159 {
            let mut cursor = V::Null;
            let mut seen = HashSet::new();
            loop {
                let page = match rpc
                    .call(
                        "model/list",
                        json!({"includeHidden":false,"limit":100,"cursor":cursor}),
                    )
                    .await
                {
                    Ok(p) => p,
                    Err(Failure::Rejected) => {
                        models.clear();
                        break;
                    }
                    Err(_) => anyhow::bail!("model list unavailable"),
                };
                for model in array(&page["data"])
                    .iter()
                    .filter_map(controls::model_option)
                {
                    if !models.iter().any(|v: &V| v["id"] == model["id"]) {
                        models.push(model);
                    }
                    if models.len() == 64 {
                        break;
                    }
                }
                cursor = page["nextCursor"].clone();
                if cursor.is_null() || models.len() == 64 {
                    break;
                }
                ensure!(
                    cursor.is_string() && seen.insert(cursor.clone()),
                    "bad model cursor"
                );
            }
        }
        let _ = live.models.set(Arc::new(models));
        tokio::spawn(publisher(ctx, rpc, rx, live.stop.clone()));
        Ok(live)
    }
    async fn published(&self) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.out
            .send(Output::Barrier(tx))
            .await
            .map_err(|_| anyhow::anyhow!("publisher unavailable"))?;
        rx.await?;
        ensure!(self.active(), "lost connection");
        Ok(())
    }
    // Consume explicit scope changes in native socket order. Waiting for
    // the next scan task would allow a following delta to reach an old grant.
    fn scope_evidence(&self, id: &str, thread: Option<&V>, cwd: &V) {
        if id.is_empty() {
            return;
        }
        let mut sessions = self.sessions.lock().unwrap();
        let Some(row) = sessions.get(id) else { return };
        if self.ctx.allowed(&row.grant)
            && thread.is_none_or(|t| in_scope(&row.grant, t, id))
            && (cwd.is_null() || same_path(&row.grant, cwd))
        {
            return;
        }
        if let Some(mut row) = sessions.remove(id) {
            row.revoke();
        }
    }
    fn event(&self, e: V) {
        if self.stop.is_cancelled() {
            return;
        }
        let p = &e["params"];
        let id = s(&p["threadId"]);
        match s(&e["method"]) {
            "thread/settings/updated" => self.scope_evidence(id, None, &p["threadSettings"]["cwd"]),
            "thread/started" => {
                self.scope_evidence(s(&p["thread"]["id"]), Some(&p["thread"]), &p["cwd"])
            }
            _ => {}
        }
        if id.is_empty() {
            return;
        }
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(session) = sessions.get_mut(id) {
            session.event(e, true);
        } else if matches!(s(&e["method"]), "turn/started" | "turn/completed") {
            for parent in sessions.values_mut() {
                parent.child(
                    id,
                    &e["params"]["turn"]["id"],
                    e["method"] == "turn/started",
                );
            }
        }
    }
    fn lost(&self) {
        if self.stop.is_cancelled() {
            return;
        }
        self.stop.cancel();
        let mut sessions = self.sessions.lock().unwrap();
        for session in sessions.values_mut() {
            session.close();
            session.state["phase"] = json!("unknown");
            session.state["incomplete"] = json!(true);
            session.announce();
        }
        if let Some(rpc) = self.client.get() {
            rpc.stop.cancel();
        }
    }
    fn flush(&self) {
        let mut sessions = self.sessions.lock().unwrap();
        for session in sessions.values_mut().filter(|s| s.attached) {
            session.flush();
        }
    }
    fn presence(&self) -> Vec<V> {
        if !self.active() {
            return vec![];
        }
        let sessions = self.sessions.lock().unwrap();
        let busy = self.busy.lock().unwrap();
        self.observations
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(item, seq)| {
                let id = s(&item["nativeId"]);
                let row = sessions.get(id)?;
                (row.phase_seq == *seq
                    && !busy.contains(id)
                    && row.grant.matches(item)
                    && self.ctx.allowed(&row.grant)
                    && row.state["turnId"] == item["turnId"]
                    && row.state["phase"] == item["phase"])
                    .then(|| item.clone())
            })
            .collect()
    }
    async fn list(&self, method: &str, mut params: V) -> Result<Vec<V>> {
        let mut rows = vec![];
        let mut seen = HashSet::new();
        params["limit"] = json!(100);
        params["cursor"] = V::Null;
        loop {
            ensure!(self.active(), "expired");
            let mut page = self
                .rpc()
                .call(method, params.clone())
                .await
                .map_err(|_| anyhow::anyhow!("catalog unavailable"))?;
            rows.append(page["data"].as_array_mut().context("invalid native page")?);
            let cursor = page["nextCursor"].take();
            if cursor.is_null() {
                break;
            }
            ensure!(
                !s(&cursor).is_empty() && seen.insert(cursor.clone()),
                "repeated cursor"
            );
            params["cursor"] = cursor;
        }
        Ok(rows)
    }
    async fn discover(self: &Arc<Self>) -> Result<HashSet<String>> {
        // A later page or an intervening settings event may revoke an
        // earlier row before this sweep has finished. Never resurrect it
        // from that stale page, even after removing it from sessions.
        let prior: HashMap<_, _> = self
            .sessions
            .lock()
            .unwrap()
            .iter()
            .map(|(id, r)| (id.clone(), r.scope.clone()))
            .collect();
        let loaded = self
            .list("thread/loaded/list", json!({}))
            .await?
            .into_iter()
            .filter(key)
            .map(|v| s(&v).to_owned())
            .collect::<HashSet<_>>();
        let mut found = HashSet::new();
        let mut samples = vec![];
        let observed = now();
        // A fixed installation asks the native server for each approved
        // project separately. Rejected filters must never turn into a global
        // thread/list. All-project discovery alone may resolve new projects.
        let queries = if self.ctx.automatic() {
            vec![None]
        } else {
            self.ctx
                .grants("codex")
                .into_iter()
                .filter(|g| self.ctx.allowed(g))
                .map(Some)
                .collect()
        };
        let mut threads = vec![];
        let mut indexed = HashSet::new();
        for fixed in queries {
            let mut params = json!({"modelProviders":[],"archived":false});
            if let Some(grant) = &fixed {
                params["cwd"] = json!(grant.cwd);
                params["sourceKinds"] = json!(["cli", "vscode", "appServer"]);
            }
            for thread in self.list("thread/list", params).await? {
                let id = s(&thread["id"]);
                if !eligible(&thread) || indexed.contains(id) {
                    continue;
                }
                let grant = match &fixed {
                    Some(grant) => Some(grant.clone()),
                    None => self.ctx.resolve("codex", Path::new(s(&thread["cwd"]))),
                };
                if let Some(g) = grant.filter(|g| self.ctx.allowed(g) && in_scope(g, &thread, id)) {
                    indexed.insert(id.to_owned());
                    threads.push((thread, g));
                }
            }
        }
        // The loaded list supplies IDs only. Read metadata for a previously
        // admitted thread under its original grant, never for an unknown ID.
        for id in loaded.difference(&indexed) {
            let prior = self
                .sessions
                .lock()
                .unwrap()
                .get(id)
                .map(|row| row.grant.clone());
            let Some(grant) = prior else { continue };
            if !self.ctx.allowed(&grant) || self.busy.lock().unwrap().contains(id) {
                continue;
            }
            match self.metadata(id).await {
                Ok(t) if in_scope(&grant, &t, id) => threads.push((t, grant)),
                Ok(_) | Err(Failure::Rejected) => {}
                Err(_) => anyhow::bail!("loaded thread metadata unavailable"),
            }
        }
        for (thread, grant) in threads {
            ensure!(self.active(), "disconnected");
            let id = s(&thread["id"]);
            if !self.ctx.allowed(&grant) || !in_scope(&grant, &thread, id) {
                continue;
            }
            found.insert(id.to_owned());
            let Some(_busy) = self.hold(id) else { continue };
            let is_loaded = loaded.contains(id);
            let (resume, changed) = {
                let mut map = self.sessions.lock().unwrap();
                if prior.get(id).is_some_and(CancellationToken::is_cancelled) {
                    found.remove(id);
                    continue;
                }
                if map.get(id).is_some_and(|row| row.grant != grant) {
                    if let Some(mut row) = map.remove(id) {
                        row.revoke();
                    }
                }
                let previous = map.get(id).map(|row| row.state.clone());
                let row = map
                    .entry(id.to_owned())
                    .or_insert_with(|| Session::new(self, grant.clone(), &thread));
                if row.attached && is_loaded {
                    mark(&mut row.state["directory"], seconds(&thread["updatedAt"]));
                    if row.state["title"] == "Codex"
                        && thread["name"].is_null()
                        && !s(&thread["preview"]).is_empty()
                    {
                        row.state["title"] = json!(native::title(&thread));
                    }
                } else {
                    if row.attached {
                        row.close();
                    }
                    row.refresh(&thread, None);
                }
                let retry = is_loaded
                    && !row.attached
                    && self.ctx.load(&cache_key("opened", &grant, id)) == Some(json!(true));
                (retry, previous.as_ref() != Some(&row.state))
            };
            let failed = resume && self.resume(id, &grant, None).await.is_err();
            {
                let mut map = self.sessions.lock().unwrap();
                let Some(row) = map.get_mut(id) else { continue };
                if failed {
                    row.state["incomplete"] = json!(true);
                }
                if failed || (!resume && changed) {
                    row.announce();
                }
                let native = phase(
                    &thread["status"],
                    !array(&row.state["approvals"]).is_empty(),
                );
                if row.state["phase"] == native && (native != "idle" || is_loaded) {
                    let mut sample = row.target.clone();
                    sample["phase"] = json!(native);
                    sample["turnId"] = row.state["turnId"].clone();
                    sample["observedAt"] = json!(observed);
                    samples.push((sample, row.phase_seq));
                }
            }
            if self.out.capacity() < 128 {
                self.published().await?;
            }
        }
        samples.sort_by_key(|(v, _)| !loaded.contains(s(&v["nativeId"])));
        samples.truncate(OBSERVATION_LIMIT);
        self.published().await?;
        *self.observations.lock().unwrap() = samples;
        Ok(found)
    }
}

struct Supervisor {
    ctx: Context,
    profile: OnceLock<(PathBuf, String)>,
    live: Mutex<Option<Arc<Live>>>,
    offline: AsyncMutex<offline::Catalog>,
    stop: CancellationToken,
}
pub fn new(ctx: Context) -> Arc<dyn Adapter> {
    Arc::new(Supervisor {
        ctx,
        profile: OnceLock::new(),
        live: Mutex::new(None),
        offline: AsyncMutex::default(),
        stop: CancellationToken::new(),
    })
}
impl Supervisor {
    fn active(&self) -> bool {
        !self.stop.is_cancelled() && self.ctx.enabled("codex")
    }
    fn online(&self) -> Option<Arc<Live>> {
        self.live
            .lock()
            .unwrap()
            .as_ref()
            .filter(|l| l.active())
            .cloned()
    }
    fn binding(&self, profile: &(PathBuf, String)) -> Result<(&'static str, bool)> {
        let ctx = &self.ctx;
        let kind = if ctx.codex_desktop() {
            "desktop"
        } else if ctx.codex_endpoint().is_some() {
            "external"
        } else {
            "proxy"
        };
        let binding = ctx.load("codex.profile");
        if let Some(v) = &binding {
            ensure!(
                v["path"] == json!(profile.0) && v["identity"] == profile.1 && v["kind"] == kind,
                "different Codex binding"
            );
        }
        Ok((kind, binding.is_some()))
    }
    fn checked_home(&self) -> Result<&(PathBuf, String)> {
        let current = offline::home(&self.ctx)?;
        let expected = self.profile.get_or_init(|| current.clone());
        ensure!(*expected == current, "replaced Codex profile");
        Ok(expected)
    }
    fn resumable(&self, kind: &str) -> bool {
        kind == "desktop"
            || (kind == "proxy"
                && rpc::candidates(&self.ctx)
                    .iter()
                    .any(|p| p.is_absolute() && p.is_file()))
    }
    async fn attach(
        &self,
        catalog: &mut offline::Catalog,
        profile: &(PathBuf, String),
        kind: &str,
        source: Option<(&Ticket, &offline::Resume)>,
    ) -> Result<Arc<Live>> {
        let ctx = &self.ctx;
        let valid = || {
            self.active()
                && self.checked_home().is_ok()
                && self.binding(profile).is_ok_and(|(now, _)| now == kind)
                && source.is_none_or(|(t, src)| t.current() && src.matches(ctx, profile))
        };
        ensure!(valid(), "expired");
        let live = if kind == "proxy" {
            let candidates = rpc::candidates(ctx);
            let bin = candidates.first().context("Codex unavailable")?;
            let mut selected = None;
            if rpc::socket_exists(&profile.0) {
                let budget = Duration::from_millis(4500 / candidates.len() as u64);
                let mut uncertain = false;
                for candidate in &candidates {
                    ensure!(valid(), "expired");
                    let probe = async {
                        let proxy =
                            Rpc::connect(None, Some(candidate), &profile.0, std::sync::Weak::new())
                                .await?;
                        let result = proxy.initialize(&profile.0).await;
                        proxy.stop.cancel();
                        result
                    };
                    match tokio::time::timeout(budget, probe).await {
                        Ok(Ok(_)) => {
                            selected = Some(candidate);
                            break;
                        }
                        Ok(Err(e)) if e.to_string() == "Codex profile changed" => return Err(e),
                        Err(_) => uncertain = true,
                        _ => {}
                    }
                }
                ensure!(selected.is_some() || !uncertain, "uncertain Codex probe");
            }
            if selected.is_none() {
                ensure!(source.is_some() && valid(), "Codex offline");
                tokio::time::timeout(Duration::from_secs(18), rpc::wake(bin, &profile.0, valid))
                    .await??;
                selected = Some(bin);
            }
            ensure!(valid(), "expired");
            Live::connect(
                ctx.clone(),
                profile,
                None,
                selected.map(PathBuf::as_path),
                kind,
            )
            .await?
        } else {
            let endpoint = match ctx.codex_endpoint() {
                Some(endpoint) => endpoint,
                None if kind == "desktop" && source.is_some() && valid() => {
                    let ticket = source.context("missing resume ticket")?.0;
                    let remaining = DateTime::parse_from_rfc3339(s(&ticket.command["expiresAt"]))?
                        .signed_duration_since(Utc::now())
                        .to_std()?;
                    let endpoint = tokio::select! {
                        _=self.stop.cancelled()=>anyhow::bail!("stopped"),
                        _=ticket.cancel.cancelled()=>anyhow::bail!("revoked"),
                        response=tokio::time::timeout(remaining,ctx.wake_codex())=>response?
                    };
                    // The final desktop claim can yield to a just-started
                    // native CLI. No RPC has been sent and the profile is
                    // still unbound. Validate the original ticket again.
                    if endpoint.is_none()
                        && !ctx.codex_desktop()
                        && self.binding(profile).is_ok_and(|v| v == ("proxy", false))
                    {
                        return Box::pin(self.attach(catalog, profile, "proxy", source)).await;
                    }
                    endpoint.context("desktop unavailable")?
                }
                None => anyhow::bail!("Codex unavailable"),
            };
            ensure!(valid(), "expired");
            Live::connect(ctx.clone(), profile, Some(&endpoint), None, kind).await?
        };
        ensure!(
            self.active() && live.active() && self.checked_home().is_ok(),
            "disconnected"
        );
        let found = live.discover().await?;
        catalog.invalidate(ctx, &found, true).await?;
        ensure!(self.active() && live.active(), "disconnected");
        if let Some(ep) = &live.managed {
            ctx.codex_discovered(ep, live.stop.clone());
        }
        *self.live.lock().unwrap() = Some(live.clone());
        Ok(live)
    }
    async fn scan(&self) -> Result<()> {
        let Ok(mut catalog) = self.offline.try_lock() else {
            return Ok(());
        };
        let current = self.live.lock().unwrap().clone();
        if let Some(live) = current {
            if self.active()
                && live.active()
                && self.checked_home().is_ok_and(|p| self.binding(p).is_ok())
                && live.discover().await.is_ok()
            {
                return Ok(());
            }
            live.lost();
            let _ = live.published().await;
            self.live.lock().unwrap().take();
        }
        if !self.active() {
            return Ok(());
        }
        let Ok(profile) = self.checked_home() else {
            return catalog.invalidate(&self.ctx, &HashSet::new(), false).await;
        };
        let Ok((kind, bound)) = self.binding(profile) else {
            return catalog.invalidate(&self.ctx, &HashSet::new(), false).await;
        };
        if self.attach(&mut catalog, profile, kind, None).await.is_ok() {
            return Ok(());
        }
        if (kind == "external" && !bound) || !self.active() || self.checked_home().is_err() {
            return catalog.invalidate(&self.ctx, &HashSet::new(), false).await;
        }
        catalog
            .discover(&self.ctx, profile, self.resumable(kind))
            .await
    }
    async fn offline_command(&self, t: &Ticket) -> V {
        let Ok(mut catalog) = self.offline.try_lock() else {
            return t.reject("busy");
        };
        if self.online().is_some() {
            return t.reject("stale_target");
        }
        let Ok(profile) = self.checked_home() else {
            return t.reject("workspace");
        };
        let Ok((kind, bound)) = self.binding(profile) else {
            return t.reject("workspace");
        };
        if kind == "external" && !bound {
            return t.reject("unavailable");
        }
        let source = match catalog
            .open(&self.ctx, t, profile, self.resumable(kind))
            .await
        {
            Err(reason) => return t.reject(reason),
            Ok(None) => return t.receipt("applied"),
            Ok(Some(src)) => src,
        };
        let Ok(live) = self
            .attach(&mut catalog, profile, kind, Some((t, &source)))
            .await
        else {
            return if t.current() {
                t.reject("unavailable")
            } else {
                t.receipt("unknown")
            };
        };
        let id = s(&t.target()["nativeId"]);
        let mut open = t.clone();
        open.command["action"] = json!({"kind":"open"});
        open.command["target"] = source.grant.target(id, &live.runtime);
        let result = live.execute(&open).await;
        if result["state"] != "applied" {
            return result;
        }
        if !t.current()
            || !live.active()
            || !self.ctx.allowed(&source.grant)
            || !live.sessions.lock().unwrap().get(id).is_some_and(|r| {
                r.attached
                    && r.grant == source.grant
                    && matches!(
                        s(&r.state["phase"]),
                        "idle" | "active" | "approval" | "input"
                    )
            })
        {
            return t.receipt("unknown");
        }
        json!({"commandId":t.id(),"state":"applied","resumedRuntimeId":live.runtime})
    }
}

#[async_trait]
impl Adapter for Supervisor {
    fn harnesses(&self) -> &'static [&'static str] {
        &["codex"]
    }
    async fn discover(&self) -> Result<()> {
        tokio::select! {_ = self.stop.cancelled()=>Ok(()),r=self.scan()=>r}
    }
    async fn execute(&self, t: Ticket) -> Result<V> {
        if !t.current() || !self.active() {
            return Ok(t.reject("expired"));
        }
        if self.checked_home().is_err() {
            return Ok(t.reject("workspace"));
        }
        if let Some(live) = self.online() {
            return Ok(live.execute(&t).await);
        }
        Ok(
            tokio::select! {_ = self.stop.cancelled()=>t.receipt("unknown"),r=self.offline_command(&t)=>r},
        )
    }
    async fn snapshots(&self) -> Vec<V> {
        if !self.active() {
            return vec![];
        }
        // A successful attach invalidates the entire offline catalog before
        // publication. Do not wait for a periodic network scan to read live rows.
        let snapshot = |live: Arc<Live>| {
            live.sessions
                .lock()
                .unwrap()
                .values()
                .filter(|row| self.ctx.allowed(&row.grant))
                .map(|row| row.state.clone())
                .collect::<Vec<_>>()
        };
        if let Some(live) = self.online() {
            return snapshot(live);
        }
        let catalog = self.offline.lock().await;
        if !self.active() {
            return vec![];
        }
        self.online()
            .map(snapshot)
            .unwrap_or_else(|| catalog.snapshots(&self.ctx))
    }
    fn presence(&self) -> Vec<V> {
        self.online().map(|l| l.presence()).unwrap_or_default()
    }
    fn handover_blocked(&self) -> bool {
        self.offline.try_lock().is_err()
            || self.online().is_some_and(|l| {
                // Never hold busy while acquiring sessions (presence takes the reverse order).
                let busy = !l.busy.lock().unwrap().is_empty();
                busy || l.sessions.lock().unwrap().values().any(|r| {
                    r.controls.running()
                        || (r.attached
                            && (matches!(s(&r.state["phase"]), "approval" | "input")
                                || !array(&r.state["approvals"]).is_empty()))
                })
            })
    }
    async fn close(&self) {
        self.stop.cancel();
        let live = self.live.lock().unwrap().take();
        if let Some(live) = live {
            live.lost();
            let _ = live.published().await;
        }
    }
}
