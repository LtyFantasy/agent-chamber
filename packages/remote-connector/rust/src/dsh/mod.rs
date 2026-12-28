//! =============================================================================
//! AGENT-CODE-HOOK | 修改本文件前必读
//! =============================================================================
//! [功能概念] Remote Harness · DeepSeek Harness Cordis Host
//! [代码职责] 本机注册、离线只读索引、显式唤醒、认证订阅与会话命令。
//! [权威文档] Agent Chamber DocSpace plans/remote-harness-sessions-prototype.md
//!   §12.23、§12.26、§12.28–31、§12.41 及 docs/architecture.md「Remote Harness 的单进程边界」。
//! [关键不变量] 保留原生 Host 和 writer lock。只公开主会话的可见消息。
//!   命令绑定设备租约、工作目录与原生订阅。结果未知不重投。审批留原生端。
//! [关联代码] packages/remote-connector/scripts/dsh-host.cjs、rust/examples/dsh-live
//! [修改检查]
//!   □ 已读 [权威文档]，确认修改符合设计意图
//!   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
//!   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
//!   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
//! =============================================================================
mod commands;
mod history;
mod launch;
mod pipe;
mod profile;
mod projection;
#[cfg(test)]
mod tests;

use crate::{
    adapter::{
        now, uid, Adapter, Context, Grant, Ticket, OBSERVATION_LIMIT, OBSERVATION_MAX_AGE_MS,
    },
    common, vault,
};
use anyhow::{ensure, Context as _, Result};
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use history::Log;
use pipe::Pipe;
use profile::{Descriptor, Profile};
use projection::View;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::{
    sync::Mutex as AsyncMutex,
    time::{sleep, timeout},
};
use tokio_util::sync::CancellationToken;

const HARNESS: &str = "deepseek-harness";
fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
fn uuid(v: &str) -> bool {
    v.len() == 36 && uuid::Uuid::parse_str(v).is_ok()
}
fn session_id(v: &str) -> bool {
    v.strip_prefix("session-").is_some_and(uuid)
}
fn count(v: &Value) -> Option<u64> {
    v.as_u64().filter(|n| *n <= 9_007_199_254_740_991)
}
fn clock() -> i64 {
    Utc::now().timestamp_millis()
}
fn iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or(DateTime::UNIX_EPOCH)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn time(v: &Value) -> Option<String> {
    let n = v.as_i64().or_else(|| {
        DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()
            .map(|t| t.timestamp_millis())
    })?;
    (0..253402300800000).contains(&n).then(|| iso(n))
}
fn clip(text: &str, max: usize) -> String {
    let mut units = 0;
    text.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= max
        })
        .filter(|c| *c != '\0')
        .collect()
}

#[derive(Clone)]
struct Local {
    log: Log,
    before: Option<u64>,
    // Exclusive sort time for the same offline log revision and native cursor.
    order_before: Option<i64>,
    launcher: Option<launch::Launcher>,
    profile: Option<(Profile, String)>,
}
/// Live Host evidence for a writer that has no Connector subscription yet.
#[derive(Clone, Copy)]
struct IdleWriter {
    created: u64,
    cursor: u64,
    observed: i64,
}
struct Entry {
    /// Only this Host may operate on the current runtime and subscription.
    profile: Profile,
    // After a writer refusal, wait for a new owner or an explicit reopen.
    // A remembered read-only subscription cannot prove write access.
    writer_refused: bool,
    idle_writer: Option<IdleWriter>,
    grant: Grant,
    catalog: Value,
    local: Option<Local>,
    view: Option<View>,
}
impl Entry {
    fn sid(&self) -> &str {
        s(&self.catalog, "nativeId")
    }
    fn key(&self) -> String {
        format!(
            "dsh.{}.{}.{}",
            s(&self.catalog, "installationId"),
            s(&self.catalog, "workspaceId"),
            self.sid()
        )
    }
    fn matches(&self, t: &Ticket) -> bool {
        self.grant.matches(t.target())
            && t.target()["nativeId"] == self.sid()
            && t.target()["runtimeId"] == self.catalog["runtimeId"]
    }
    fn address(&self) -> Value {
        json!({"sessionId":self.sid(),"cwd":self.grant.cwd,"stream":self.view.as_ref().map(|v|&v.stream)})
    }
    fn target(&self) -> Value {
        self.grant.target(self.sid(), s(&self.catalog, "runtimeId"))
    }
    fn live(&self) -> Option<&View> {
        self.view.as_ref().filter(|v| v.ready)
    }
    fn idle_writer(&self) -> Option<IdleWriter> {
        self.idle_writer.filter(|w| {
            self.view.is_none()
                && !self.writer_refused
                && clock() - w.observed <= OBSERVATION_MAX_AGE_MS
        })
    }
    fn update(&self) -> Value {
        json!({"session":self.live().map(|v|v.state()).unwrap_or_else(||self.catalog.clone()),"messages":[]})
    }
    fn detach(&mut self) {
        self.view = None;
        self.idle_writer = None;
        self.catalog["phase"] = json!("unloaded");
        self.catalog["runtimeId"] = json!(uid());
    }
}

#[derive(Default)]
struct Host {
    descriptor: Option<PathBuf>,
    pipe: Option<Arc<Pipe>>,
}
impl Host {
    fn connection(&self) -> Result<Option<Descriptor>> {
        match &self.descriptor {
            Some(file) => profile::descriptor(file),
            None => Ok(None),
        }
    }
}

#[derive(Default)]
struct State {
    hosts: HashMap<Profile, Host>,
    entries: HashMap<String, Entry>,
    busy: HashSet<String>,
}
impl State {
    fn owner(&self, pipe: &Arc<Pipe>) -> Option<Profile> {
        self.hosts.iter().find_map(|(&kind, h)| {
            h.pipe
                .as_ref()
                .is_some_and(|p| Arc::ptr_eq(p, pipe))
                .then_some(kind)
        })
    }
    fn pipe(&self, kind: Profile) -> Option<&Arc<Pipe>> {
        self.hosts.get(&kind)?.pipe.as_ref()
    }
    fn connected(&self, pipe: &Arc<Pipe>) -> bool {
        pipe.alive()
            && self.owner(pipe).is_some_and(|kind| {
                self.hosts[&kind].connection().ok().flatten().as_ref() == Some(&pipe.connection)
            })
    }
    fn preferred(&self) -> Option<Profile> {
        Profile::supported()
            .iter()
            .copied()
            .find(|kind| self.hosts.get(kind).is_some_and(|h| h.descriptor.is_some()))
    }
}

/// Merge in Desktop-first order. A listed session may be a disk projection
/// in both profiles. Prefer the actual live writer over a passive observation.
fn merge_catalog(rows: &mut HashMap<String, (Profile, Value)>, kind: Profile, list: Vec<Value>) {
    for row in list {
        let id = s(&row, "sessionId").to_owned();
        if let Some((_, prior)) = rows.get(&id) {
            if prior["owned"] == true || row["owned"] != true || prior["cwd"] != row["cwd"] {
                continue;
            }
        }
        rows.insert(id, (kind, row));
    }
}
struct Core {
    ctx: Context,
    home: PathBuf,
    stop: CancellationToken,
    state: Mutex<State>,
    /// Never wait for a pipe call while holding the publication lock.
    publishing: AsyncMutex<()>,
    scanning: AsyncMutex<()>,
}
struct Dsh(Arc<Core>);
pub fn new(ctx: Context) -> Arc<dyn Adapter> {
    Arc::new(Dsh(Arc::new(Core {
        home: ctx.home(),
        ctx,
        stop: CancellationToken::new(),
        state: Mutex::default(),
        publishing: AsyncMutex::new(()),
        scanning: AsyncMutex::new(()),
    })))
}
pub fn uninstall(ctx: &Context) -> Result<()> {
    remove_plugin(&ctx.home())
}
pub(crate) fn remove_plugin(home: &Path) -> Result<()> {
    let mut result = Ok(());
    for &kind in Profile::supported() {
        if let Err(e) = profile::prepare(home, kind, true) {
            result = Err(e);
        }
    }
    result
}

impl Core {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("DSH state")
    }
    fn enabled(&self) -> bool {
        !self.stop.is_cancelled() && self.ctx.enabled(HARNESS)
    }
    fn allowed(&self, e: &Entry) -> bool {
        self.enabled() && self.ctx.allowed(&e.grant)
    }
    fn grant(&self, cwd: &Path) -> Option<Grant> {
        self.ctx
            .resolve(HARNESS, cwd)
            .or_else(|| self.ctx.grants(HARNESS).into_iter().find(|g| g.cwd == cwd))
            .filter(|g| g.cwd == cwd && self.ctx.allowed(g))
    }
    fn profile_id(&self) -> Option<(Profile, String)> {
        let kind = self.state().preferred()?;
        common::directory(&kind.dir(&self.home))
            .ok()
            .map(|(_, id)| (kind, id))
    }
    async fn publish(&self, frames: Vec<Value>) -> Result<()> {
        for frame in frames {
            let session = &frame["session"];
            if self
                .state()
                .entries
                .get(s(session, "nativeId"))
                .is_some_and(|e| self.allowed(e) && e.catalog["runtimeId"] == session["runtimeId"])
            {
                self.ctx.publish(frame).await?;
            }
        }
        Ok(())
    }

    async fn lost(&self, pipe: &Arc<Pipe>) {
        let _guard = self.publishing.lock().await;
        let frames = {
            let mut state = self.state();
            let Some(kind) = state.owner(pipe) else {
                return;
            };
            state.hosts.get_mut(&kind).unwrap().pipe = None;
            let mut frames = vec![];
            for e in state
                .entries
                .values_mut()
                .filter(|e| e.local.is_none() && e.profile == kind)
            {
                e.detach();
                e.catalog["capabilities"]["resume"] = json!(false);
                e.catalog["incomplete"] = json!(true);
                frames.push(e.update());
            }
            frames
        };
        let _ = self.publish(frames).await;
    }

    async fn event(self: &Arc<Self>, pipe: &Arc<Pipe>, frame: &Value) -> Result<()> {
        let _guard = self.publishing.lock().await;
        let sid = s(frame, "session");
        let stream = s(frame, "stream");
        let data = &frame["data"];
        let mut timer = false;
        let updates = {
            let mut state = self.state();
            let Some(kind) = state.owner(pipe) else {
                return Ok(());
            };
            ensure!(state.connected(pipe), "Host retired");
            let Some(e) = state.entries.get_mut(sid).filter(|e| e.profile == kind) else {
                return Ok(());
            };
            let valid = self.allowed(e);
            let Some(view) = e.view.as_mut().filter(|v| v.stream == stream) else {
                return Ok(());
            };
            if !valid || data["kind"] == "ended" {
                if !valid && data["kind"] != "ended" {
                    // The reader must keep draining acknowledgements, including
                    // this one. Close only the now unauthorized stream.
                    let pipe = pipe.clone();
                    let address = e.address();
                    tokio::spawn(async move {
                        let _ = pipe.call("close", address, || pipe.alive()).await;
                    });
                }
                e.detach();
                vec![e.update()]
            } else if data["kind"] == "origin" {
                if view.ready && data["turn"] == view.turn {
                    let live = view.state();
                    if live["directory"]["origin"] == true {
                        if let Some(origin) = common::live_origin(&live, &data["receipt"]) {
                            self.ctx.origin(origin);
                        }
                    }
                }
                vec![]
            } else {
                let pending = view.timer;
                let updates = view.apply(data)?;
                timer = !pending && view.timer;
                updates
            }
        };
        if timer {
            let owner = Arc::downgrade(self);
            let (id, stream) = (sid.to_owned(), stream.to_owned());
            tokio::spawn(async move {
                sleep(Duration::from_millis(120)).await;
                let Some(core) = owner.upgrade() else { return };
                let _guard = core.publishing.lock().await;
                let frame = core
                    .state()
                    .entries
                    .get_mut(&id)
                    .and_then(|e| e.view.as_mut())
                    .filter(|v| v.stream == stream)
                    .and_then(View::stream_frame);
                if let Some(frame) = frame {
                    let _ = core.publish(vec![frame]).await;
                }
            });
        }
        self.publish(updates).await
    }

    async fn online(
        self: &Arc<Self>,
        kind: Profile,
        d: Descriptor,
    ) -> Result<Option<(Arc<Pipe>, Vec<Value>)>> {
        let existing = self.state().pipe(kind).cloned();
        let pipe = match existing {
            Some(p) if p.connection == d && p.alive() => p,
            Some(_) => anyhow::bail!("changed DSH connection"),
            None => match Pipe::open(self, d.clone()).await {
                Ok(p) => p,
                // A crashed Host may leave an old descriptor behind.
                Err(_) => return Ok(None),
            },
        };
        let rows = pipe
            .call("list", json!({}), || self.enabled())
            .await
            .and_then(|rows| {
                let mut ids = HashSet::new();
                ensure!(
                    rows.as_array()
                        .is_some_and(|rows| rows.iter().all(|r| ids.insert(s(r, "sessionId")))),
                    "invalid DSH catalog"
                );
                Ok(rows)
            });
        let rows = match rows {
            Ok(value) => value,
            Err(error) => {
                pipe.close();
                self.lost(&pipe).await;
                return Err(error);
            }
        };
        let mut state = self.state();
        ensure!(
            self.enabled()
                && state
                    .hosts
                    .get(&kind)
                    .context("missing profile")?
                    .connection()?
                    .as_ref()
                    == Some(&d)
                && pipe.alive(),
            "changed Host"
        );
        state.hosts.get_mut(&kind).unwrap().pipe = Some(pipe.clone());
        Ok(Some((pipe, rows.as_array().unwrap().clone())))
    }
    fn register(
        &self,
        state: &mut State,
        kind: Profile,
        row: &Value,
        log: Option<Log>,
    ) -> Result<Option<Value>> {
        let sid = s(row, "sessionId");
        let cwd = Path::new(s(row, "cwd"));
        ensure!(
            session_id(sid)
                && cwd.is_absolute()
                && row["parentSessionId"].is_null()
                && row["formatStatus"] != "migration-required"
                && (row["directory"].is_null() || row["directory"] == row["cwd"]),
            "not a primary session"
        );
        let grant = self.grant(cwd).context("unapproved project")?;
        let prev = state.entries.get(sid);
        if let Some(e) = prev {
            ensure!(grant == e.grant, "changed project");
            if log
                .as_ref()
                .zip(e.local.as_ref())
                .is_some_and(|(l, p)| l.same(&p.log))
            {
                return Ok(None);
            }
        }
        let runtime = prev
            .filter(|e| e.local.is_none() && log.is_none() && e.profile == kind)
            .map(|e| s(&e.catalog, "runtimeId").to_owned())
            .unwrap_or_else(uid);
        let mut catalog = projection::catalog(&grant, row, &runtime, log.is_some())?;
        let idle_writer = if log.is_none() && row["owned"] == true && row["running"] != true {
            count(&row["createdAt"])
                .zip(count(&row["wakeCursor"]))
                .map(|(created, cursor)| {
                    catalog["phase"] = json!("idle");
                    IdleWriter {
                        created,
                        cursor,
                        observed: clock(),
                    }
                })
        } else {
            None
        };
        let e = state.entries.entry(sid.into()).or_insert_with(|| Entry {
            profile: kind,
            writer_refused: false,
            idle_writer: None,
            grant,
            catalog: Value::Null,
            local: None,
            view: None,
        });
        e.idle_writer = idle_writer;
        e.local = log.map(|log| Local {
            log,
            before: None,
            order_before: None,
            launcher: None,
            profile: None,
        });
        if e.profile != kind || row["owned"] == true || e.local.is_some() {
            e.writer_refused = false;
        }
        if e.local.is_some() || e.profile != kind {
            e.view = None;
            e.profile = kind;
        }
        let changed = e.catalog != catalog;
        e.catalog = catalog;
        Ok((changed && e.view.is_none()).then(|| e.update()))
    }

    async fn retire(&self, pipe: &Arc<Pipe>, sid: &str, stream: &str) {
        let address = {
            let _guard = self.publishing.lock().await;
            let (address, frame) = {
                let mut state = self.state();
                let Some(e) = state
                    .entries
                    .get_mut(sid)
                    .filter(|e| e.view.as_ref().is_some_and(|v| v.stream == stream))
                else {
                    return;
                };
                let address = e.address();
                e.detach();
                (address, e.update())
            };
            let _ = self.publish(vec![frame]).await;
            address
        };
        let _ = pipe.call("close", address, || pipe.alive()).await;
    }
    async fn open(
        &self,
        pipe: &Arc<Pipe>,
        sid: &str,
        created: Option<u64>,
        resume: Option<i64>,
        ticket: Option<&Ticket>,
    ) -> Result<()> {
        let (stream, args) = {
            let mut state = self.state();
            ensure!(state.connected(pipe), "inactive Host");
            let kind = state.owner(pipe).context("inactive Host")?;
            let e = state
                .entries
                .get_mut(sid)
                .filter(|e| self.allowed(e) && e.local.is_none() && e.profile == kind)
                .context("missing session")?;
            if let Some(t) = ticket {
                ensure!(
                    t.current()
                        && (t.action()["kind"] == "create" || resume.is_some() || e.matches(t)),
                    "changed target"
                );
            }
            if e.live().is_some() {
                return Ok(());
            }
            ensure!(e.view.is_none(), "opening");
            e.writer_refused = false;
            e.view = Some(View::new(&e.catalog));
            let mut args = e.address();
            args["origin"] = json!(true);
            args["native"] = json!(1);
            args["toolDetails"] = json!(true);
            args["reasoningRanges"] = json!(true);
            if let Some(created) = created {
                args["createdAt"] = json!(created);
            }
            if let Some(deadline) = resume {
                args["deadline"] = json!(deadline);
            }
            (s(&args, "stream").to_owned(), args)
        };
        let active = || {
            let state = self.state();
            ticket.is_none_or(Ticket::current)
                && state.connected(pipe)
                && state.entries.get(sid).is_some_and(|e| {
                    self.allowed(e) && e.view.as_ref().is_some_and(|v| v.stream == stream)
                })
        };
        let result = timeout(Duration::from_secs(15), async {
            pipe.call(
                if resume.is_some() { "resume" } else { "follow" },
                args,
                active,
            )
            .await?;
            loop {
                ensure!(active(), "detached");
                if self
                    .state()
                    .entries
                    .get(sid)
                    .and_then(Entry::live)
                    .is_some()
                {
                    return Ok::<_, anyhow::Error>(());
                }
                sleep(Duration::from_millis(25)).await;
            }
        })
        .await;
        if !matches!(result, Ok(Ok(()))) {
            self.retire(pipe, sid, &stream).await;
        }
        result?
    }
    async fn refresh(&self, pipe: &Arc<Pipe>, sid: &str, stream: &str) -> Result<bool> {
        let args = self.state().entries.get(sid).context("detached")?.address();
        let live = pipe
            .call("state", args, || self.attached(pipe, sid, stream))
            .await?;
        let _guard = self.publishing.lock().await;
        let frame = {
            let mut state = self.state();
            ensure!(state.connected(pipe), "changed Host");
            let e = state
                .entries
                .get_mut(sid)
                .filter(|e| self.allowed(e))
                .context("detached")?;
            let view = e
                .view
                .as_mut()
                .filter(|v| v.stream == stream)
                .context("stale subscription")?;
            let old = view.state();
            if !view.refresh(&live) {
                return Ok(false);
            }
            (old != view.state()).then(|| e.update())
        };
        if let Some(frame) = frame {
            self.publish(vec![frame]).await?;
        }
        Ok(true)
    }
    fn attached(&self, pipe: &Arc<Pipe>, sid: &str, stream: &str) -> bool {
        let state = self.state();
        state.connected(pipe)
            && state.entries.get(sid).is_some_and(|e| {
                state.owner(pipe) == Some(e.profile)
                    && self.allowed(e)
                    && e.live().is_some_and(|v| v.stream == stream)
            })
    }

    async fn discover(self: &Arc<Self>) -> Result<()> {
        let Ok(_scan) = self.scanning.try_lock() else {
            return Ok(());
        };
        if self.stop.is_cancelled() {
            return Ok(());
        }
        if !self.enabled() {
            self.close();
            return uninstall(&self.ctx);
        }
        let mut failure = None;
        let mut live = HashMap::new();
        let mut catalog = HashMap::new();
        for &kind in Profile::supported() {
            let path = profile::prepare(&self.home, kind, false).ok().flatten();
            let (prior, descriptor) = {
                let mut state = self.state();
                let host = state.hosts.entry(kind).or_default();
                host.descriptor = path;
                (host.pipe.clone(), host.connection().ok().flatten())
            };
            if let Some(pipe) = prior {
                if !pipe.alive() || Some(&pipe.connection) != descriptor.as_ref() {
                    pipe.close();
                    self.lost(&pipe).await;
                }
            }
            if let Some(d) = descriptor {
                match self.online(kind, d).await {
                    Ok(Some((pipe, rows))) => {
                        live.insert(kind, pipe);
                        merge_catalog(&mut catalog, kind, rows);
                    }
                    Ok(None) => {}
                    Err(err) => failure = Some(err),
                }
            }
        }
        // One unhealthy profile must not take the other Host down. Do not
        // misclassify a failed live catalog as an offline history scan.
        let rows = if !live.is_empty() {
            catalog
                .into_values()
                .map(|(kind, row)| (kind, row, None))
                .collect::<Vec<_>>()
        } else {
            if let Some(err) = failure {
                return Err(err);
            }
            let cache = self
                .state()
                .entries
                .iter()
                .filter_map(|(id, e)| e.local.as_ref().map(|l| (id.clone(), l.log.clone())))
                .collect();
            let home = self.home.clone();
            let stop = self.stop.clone();
            let logs = tokio::task::spawn_blocking(move || history::scan(&home, cache, &stop))
                .await?
                .unwrap_or_default();
            let kind = self.state().preferred().unwrap_or(Profile::supported()[0]);
            logs.into_values()
                .map(|l| (kind, l.row.clone(), Some(l)))
                .collect()
        };
        let mut follow = vec![];
        let mut refresh = vec![];
        let mut detached = vec![];
        {
            let _guard = self.publishing.lock().await;
            let (frames, missing) = {
                let mut state = self.state();
                ensure!(
                    self.enabled() && live.values().all(|p| state.connected(p)),
                    "disconnected"
                );
                let mut missing = state.entries.keys().cloned().collect::<HashSet<_>>();
                let mut frames = vec![];
                for (kind, row, local) in rows {
                    let id = s(&row, "sessionId");
                    // A command already in flight stays pinned to its original Host.
                    if state.busy.contains(id) {
                        missing.remove(id);
                        continue;
                    }
                    if let Some(e) = state
                        .entries
                        .get(id)
                        .filter(|e| e.profile != kind && e.view.is_some())
                    {
                        detached.push((e.profile, e.address()));
                    }
                    let from_disk = state
                        .entries
                        .get(id)
                        .filter(|e| e.catalog["capabilities"]["offline"] == "history")
                        .and_then(|e| e.local.as_ref())
                        .and_then(|l| count(&l.log.row["createdAt"]));
                    let Ok(frame) = self.register(&mut state, kind, &row, local) else {
                        continue;
                    };
                    if let Some(frame) = frame {
                        frames.push(frame);
                    }
                    missing.remove(id);
                    let e = &state.entries[id];
                    if e.local.is_some() {
                        continue;
                    }
                    if let Some(v) = e.live() {
                        refresh.push((kind, id.to_owned(), v.stream.clone()));
                    } else if e.view.is_none()
                        && !e.writer_refused
                        && (from_disk.is_some()
                            || self.ctx.load(&e.key()) == Some(json!(e.grant.identity)))
                    {
                        follow.push((kind, id.to_owned(), from_disk));
                    }
                }
                missing.retain(|id| !state.busy.contains(id));
                for id in &missing {
                    let e = state.entries.get_mut(id).unwrap();
                    if e.view.is_some() {
                        detached.push((e.profile, e.address()));
                    }
                    e.detach();
                    let mut frame = e.update();
                    frame["session"]["phase"] = json!("unknown");
                    frame["session"]["incomplete"] = json!(true);
                    frame["session"]["capabilities"] = json!({"resume":false,"send":false,"busySend":"none","stop":false,"approve":false});
                    frames.push(frame);
                }
                (frames, missing)
            };
            self.publish(frames).await?;
            self.state().entries.retain(|id, _| !missing.contains(id));
        }
        for (kind, args) in detached {
            if let Some(pipe) = live.get(&kind) {
                let _ = pipe.call("close", args, || pipe.alive()).await;
            }
        }
        for (kind, sid, created) in follow {
            let _ = self.open(&live[&kind], &sid, created, None, None).await;
        }
        for (kind, sid, stream) in refresh {
            let pipe = &live[&kind];
            if self.refresh(pipe, &sid, &stream).await.is_err() {
                self.retire(pipe, &sid, &stream).await;
            }
        }
        Ok(())
    }
    fn close(&self) {
        let mut state = self.state();
        for (_, host) in state.hosts.drain() {
            if let Some(pipe) = host.pipe {
                pipe.close();
            }
        }
        state.entries.clear();
    }
}

#[async_trait]
impl Adapter for Dsh {
    fn harnesses(&self) -> &'static [&'static str] {
        &[HARNESS]
    }
    async fn discover(&self) -> Result<()> {
        self.0.discover().await
    }
    async fn execute(&self, ticket: Ticket) -> Result<Value> {
        self.0.execute(&ticket).await
    }
    async fn snapshots(&self) -> Vec<Value> {
        let core = &self.0;
        core.state()
            .entries
            .values()
            .filter(|e| core.allowed(e))
            .map(|e| e.update()["session"].take())
            .collect()
    }
    fn presence(&self) -> Vec<Value> {
        let core = &self.0;
        let state = core.state();
        let online: HashSet<_> = state
            .hosts
            .iter()
            .filter_map(|(&kind, h)| h.pipe.as_ref().filter(|p| state.connected(p)).map(|_| kind))
            .collect();
        state
            .entries
            .iter()
            .filter_map(|(sid, e)| {
                // Skip shared history before resolving grants or cloning a catalog.
                let observed = match e.live() {
                    Some(view) if clock() - view.observed <= OBSERVATION_MAX_AGE_MS => {
                        view.observed
                    }
                    _ => e.idle_writer()?.observed,
                };
                if !online.contains(&e.profile) || state.busy.contains(sid) || !core.allowed(e) {
                    return None;
                }
                let mut target = e.target();
                if let Some(view) = e.live() {
                    let mut current = view.state();
                    target["phase"] = current["phase"].take();
                    target["turnId"] = current["turnId"].take();
                } else {
                    target["phase"] = json!("idle");
                    target["turnId"] = Value::Null;
                }
                target["observedAt"] = json!(iso(observed));
                Some(target)
            })
            .take(OBSERVATION_LIMIT)
            .collect()
    }
    fn handover_blocked(&self) -> bool {
        !self.0.state().busy.is_empty()
    }
    async fn close(&self) {
        self.0.stop.cancel();
        self.0.close();
    }
}
