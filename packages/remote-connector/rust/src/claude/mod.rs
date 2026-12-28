//! =============================================================================
//! AGENT-CODE-HOOK | 修改本文件前必读
//! =============================================================================
//! [功能概念] Remote Harness · Claude Code 原生会话
//! [代码职责] 单一 CLI 执行者的离线目录、消息、原生审批、改名和协作来源。
//! [权威文档] Agent Chamber DocSpace plans/remote-harness-sessions-prototype.md
//!   §12.25–26、§12.28–32、§12.41 与 docs/architecture.md「Remote Harness 的单进程边界」。
//! [关键不变量] 进程、工作区、文件与租约逐次复核。收件箱写入不证明执行。
//!   未核实审批留给原生端。只有官方 SDK 可写标题。不 attach 或模拟键盘。
//! [修改检查]
//!   □ 已读 [权威文档]，确认修改符合设计意图
//!   □ 已核对 [关键不变量] 与关联代码的影响面
//!   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
//!   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
//! =============================================================================
mod bundle;
mod commands;
mod files;
mod history;
mod hooks;
mod native;
mod sdk;
mod session;
#[cfg(test)]
mod tests;
mod wire;

use crate::{
    adapter::{
        now, uid, Adapter, Context, Grant, Ticket, OBSERVATION_LIMIT, OBSERVATION_MAX_AGE_MS,
    },
    common,
};
use anyhow::{ensure, Context as _, Result};
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use native::Occupant;
use notify::Watcher;
use serde_json::{json, Value};
use session::Session;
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
pub use wire::run_hook;

const HARNESS: &str = "claude-code";
const TOPIC_POST: &str = "mcp__chamber__topic_controller_send_message";
const MAX_SAFE: u64 = 9_007_199_254_740_991;

fn s<'a>(x: &'a Value, k: &str) -> &'a str {
    x[k].as_str().unwrap_or_default()
}
fn identifier(x: &str) -> Option<&str> {
    (x.len() == 36 && uuid::Uuid::parse_str(x).is_ok()).then_some(x)
}
fn label(x: &Value, max: usize) -> Option<&str> {
    x.as_str().filter(|v| {
        !v.trim().is_empty() && v.encode_utf16().count() <= max && !v.chars().any(|c| c < ' ')
    })
}
fn clock() -> i64 {
    Utc::now().timestamp_millis()
}
fn iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or(DateTime::UNIX_EPOCH)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn time_ms(v: &Value) -> Option<i64> {
    let ms = v.as_i64().or_else(|| {
        DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()
            .map(|t| t.timestamp_millis())
    })?;
    (1..253402300800000).contains(&ms).then_some(ms)
}

struct Bridge {
    connection: wire::Connection,
    cancel: CancellationToken,
}
impl Drop for Bridge {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

#[derive(Default)]
struct State {
    bin: Option<PathBuf>,
    bridge: Option<Bridge>,
    watcher: Option<notify::RecommendedWatcher>,
    entries: HashMap<String, Session>,
    busy: HashSet<String>,
    catalog: HashMap<PathBuf, files::Stamp>,
    catalog_at: i64,
}

struct Core {
    ctx: Context,
    home: PathBuf,
    stop: CancellationToken,
    state: Mutex<State>,
    /// Serialize state changes with their durable publication. No CLI,
    /// SDK, peer response or human decision is awaited inside this gate.
    publish: AsyncMutex<()>,
    scanning: AsyncMutex<()>,
    sdk: bundle::Bundle,
}

struct Claude(Arc<Core>);
pub fn new(ctx: Context) -> Arc<dyn Adapter> {
    Arc::new(Claude(Arc::new(Core {
        home: ctx.home().join(".claude"),
        ctx,
        stop: CancellationToken::new(),
        state: Mutex::new(State::default()),
        publish: AsyncMutex::new(()),
        scanning: AsyncMutex::new(()),
        sdk: bundle::Bundle::default(),
    })))
}
pub fn uninstall(ctx: &Context) -> Result<()> {
    remove_hooks(&ctx.home(), &ctx.stream_id())
}
pub(crate) fn remove_hooks(home: &Path, stream: &str) -> Result<()> {
    hooks::configure(&home.join(".claude"), stream, None)
}

impl Core {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("Claude state")
    }
    fn enabled(&self) -> bool {
        !self.stop.is_cancelled() && self.ctx.enabled(HARNESS)
    }
    fn allowed(&self, e: &Session) -> bool {
        self.enabled() && self.ctx.allowed(&e.grant)
    }
    fn listening(&self, state: &State) -> bool {
        self.enabled()
            && state.bridge.as_ref().is_some_and(|b| {
                !b.cancel.is_cancelled()
                    && hooks::active(&self.home, &self.ctx.stream_id(), &b.connection)
            })
    }
    fn register<'a>(
        &self,
        state: &'a mut State,
        sid: &str,
        cwd: &Path,
        updated: i64,
        path: Option<&Path>,
    ) -> Result<&'a mut Session> {
        ensure!(
            self.enabled() && identifier(sid).is_some(),
            "invalid Claude session"
        );
        let entry = match state.entries.entry(sid.into()) {
            std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::hash_map::Entry::Vacant(e) => {
                let grant = self
                    .ctx
                    .resolve(HARNESS, cwd)
                    .or_else(|| {
                        self.ctx
                            .grants(HARNESS)
                            .into_iter()
                            .find(|g| files::same(&g.cwd, cwd))
                    })
                    .context("unmatched workspace")?;
                ensure!(
                    self.ctx.allowed(&grant) && files::same(&grant.cwd, cwd),
                    "workspace not allowed"
                );
                e.insert(Session::new(&self.ctx, sid, grant, updated))
            }
        };
        ensure!(
            self.allowed(entry) && files::same(&entry.grant.cwd, cwd),
            "workspace conflict"
        );
        if let Some(path) = path {
            ensure!(
                entry.file.as_ref().is_none_or(|old| files::same(path, old)),
                "transcript conflict"
            );
            entry.file = Some(path.to_owned());
        }
        Ok(entry)
    }
    async fn send_frames(&self, frames: Vec<Value>) -> Result<()> {
        for (index, frame) in frames.iter().enumerate() {
            if !self.enabled() {
                break;
            }
            let sid = s(&frame["session"], "nativeId");
            if !self
                .state()
                .entries
                .get(sid)
                .is_some_and(|e| self.allowed(e))
            {
                continue;
            }
            if self.ctx.publish(frame.clone()).await.is_err() {
                // The durable host did not accept these frames. Retain only
                // their transcript changes for the same runtime's next flush.
                let mut state = self.state();
                for pending in &frames[index..] {
                    if let Some(e) = state.entries.get_mut(s(&pending["session"], "nativeId")) {
                        e.restore(pending);
                    }
                }
                anyhow::bail!("Claude publication unavailable")
            }
        }
        Ok(())
    }
    async fn update<T>(
        &self,
        sid: &str,
        change: impl FnOnce(&mut Session) -> Result<T>,
    ) -> Result<T> {
        let _gate = self.publish.lock().await;
        let (result, frames) = {
            let mut state = self.state();
            let e = state
                .entries
                .get_mut(sid)
                .filter(|e| self.allowed(e))
                .context("inactive session")?;
            let result = change(e);
            (result, e.flush())
        };
        self.send_frames(frames).await?;
        result
    }
    async fn receive(
        &self,
        x: Value,
        tx: wire::Reply,
        ticket: &wire::Connection,
    ) -> Result<Option<(String, String)>> {
        let sid = identifier(s(&x, "sid")).context("invalid native ID")?;
        let _gate = self.publish.lock().await;
        if x["name"] == "SessionEnd" {
            return Ok(None);
        }
        let (result, frames) = {
            let mut state = self.state();
            ensure!(
                state
                    .bridge
                    .as_ref()
                    .is_some_and(|b| b.connection == *ticket)
                    && self.listening(&state),
                "inactive listener"
            );
            let current = native::registry(&self.home)?
                .remove(sid)
                .context("no native process")?;
            let row = current
                .active()
                .filter(|r| {
                    r.supported
                        && x["address"] == r.address
                        && files::same(Path::new(s(&x, "cwd")), &r.cwd)
                })
                .context("invalid hook process")?;
            let path = Path::new(s(&x, "path"));
            files::check_path(&self.home, path, sid)?;
            let e = self.register(&mut state, sid, &row.cwd, row.start, Some(path))?;
            e.observe(&self.ctx, current, true)?;
            let held = e.hook(&self.ctx, &x, tx);
            if held.is_err() {
                e.invalidate(&self.ctx);
            }
            (held, e.flush())
        };
        self.send_frames(frames).await?;
        Ok(result?.map(|request| (sid.to_owned(), request)))
    }
    async fn withdraw(&self, sid: &str, request: &str) {
        let _ = self
            .update(sid, |e| {
                e.withdraw(request);
                Ok(())
            })
            .await;
    }
    fn watch(self: &Arc<Self>, state: &mut State) -> Result<()> {
        let folder = self.home.join("sessions");
        if state.watcher.is_some() || !folder.is_dir() {
            return Ok(());
        }
        files::canonical(&folder)?;
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                if !event.is_ok_and(|e| e.kind.is_access()) {
                    let _ = tx.try_send(());
                }
            })?;
        watcher.watch(&folder, notify::RecursiveMode::NonRecursive)?;
        state.watcher = Some(watcher);
        let weak = Arc::downgrade(self);
        let stop = self.stop.clone();
        tokio::spawn(async move {
            while tokio::select! {_=stop.cancelled()=>false, next=rx.recv()=>next.is_some()} {
                sleep(Duration::from_millis(180)).await;
                let Some(core) = weak.upgrade() else { break };
                let _ = core.reconcile().await;
            }
        });
        Ok(())
    }
    fn install(self: &Arc<Self>, state: &mut State) -> Result<()> {
        if state
            .bridge
            .as_ref()
            .is_some_and(|b| !b.cancel.is_cancelled())
        {
            return Ok(());
        }
        let bridge = Bridge {
            connection: wire::Connection::new(),
            cancel: self.stop.child_token(),
        };
        wire::listen(self, bridge.connection.clone(), bridge.cancel.clone())?;
        hooks::configure(&self.home, &self.ctx.stream_id(), Some(&bridge.connection))?;
        state.bridge = Some(bridge);
        Ok(())
    }

    async fn reconcile(&self) -> Result<()> {
        let _gate = self.publish.lock().await;
        if !self.enabled() {
            return Ok(());
        }
        let frames = {
            let mut state = self.state();
            let all = native::registry(&self.home)?;
            let active = self.listening(&state);
            for (sid, row) in &all {
                if let Some(row) = row.active() {
                    let _ = self.register(&mut state, sid, &row.cwd, row.start, None);
                }
            }
            let mut frames = vec![];
            state.entries.retain(|_, e| self.allowed(e));
            for (sid, e) in state.entries.iter_mut() {
                let next = all.get(sid).cloned().unwrap_or_default();
                if matches!(next, Occupant::Absent) && matches!(e.instance, Occupant::Absent) {
                    continue;
                }
                if e.observe(&self.ctx, next, active)
                    .and_then(|_| e.refresh())
                    .is_err()
                {
                    e.invalidate(&self.ctx);
                }
                frames.extend(e.flush());
            }
            frames
        };
        self.send_frames(frames).await
    }

    async fn history(self: &Arc<Self>) -> Result<()> {
        let old = {
            let state = self.state();
            if clock() - state.catalog_at < 60_000 {
                return Ok(());
            }
            state.catalog.clone()
        };
        let root = self.home.clone();
        let rows = tokio::task::spawn_blocking(move || files::candidates(&root)).await??;
        let mut seen = HashMap::new();
        let mut opened = vec![];
        let mut duplicates = HashSet::new();
        let mut ids = HashSet::new();
        for (sid, _, _) in &rows {
            if !ids.insert(sid) {
                duplicates.insert(sid.clone());
            }
        }
        for (sid, path, stamp) in rows {
            if !self.enabled() {
                return Ok(());
            }
            if duplicates.contains(&sid) {
                let _ = self
                    .update(&sid, |e| {
                        e.invalidate(&self.ctx);
                        Ok(())
                    })
                    .await;
                continue;
            }
            if old.get(&path) == Some(&stamp) {
                seen.insert(path, stamp);
                continue;
            }
            let Ok(row) = files::summary(&path, &sid, stamp.id) else {
                continue;
            };
            let _gate = self.publish.lock().await;
            let (frames, probe) = {
                let mut state = self.state();
                let Ok(e) = self.register(
                    &mut state,
                    &sid,
                    &row.cwd,
                    (stamp.modified / 1_000_000) as i64,
                    Some(&path),
                ) else {
                    continue;
                };
                if e.catalogue(row, stamp).and_then(|_| e.refresh()).is_err() {
                    e.invalidate(&self.ctx);
                }
                seen.insert(path, stamp);
                (e.flush(), e.opened && !e.rename && e.identity.is_some())
            };
            self.send_frames(frames).await?;
            drop(_gate);
            if probe && old.is_empty() {
                opened.push(sid);
            }
            tokio::task::yield_now().await;
        }
        // Restore verified title controls without serially delaying startup
        // on Python initialization for previously opened sessions.
        if !opened.is_empty() {
            let weak = Arc::downgrade(self);
            tokio::spawn(async move {
                for sid in opened {
                    let Some(core) = weak.upgrade() else { break };
                    if !core.enabled() {
                        break;
                    }
                    if !core.state().busy.contains(&sid) {
                        core.probe(&sid).await;
                    }
                }
            });
        }
        let mut state = self.state();
        state.catalog = seen;
        state.catalog_at = clock();
        Ok(())
    }
    fn shutdown(&self, uninstall: bool) -> Result<()> {
        let mut state = self.state();
        if let Some(bridge) = state.bridge.take() {
            hooks::drop_ticket(&self.home, &bridge.connection);
        }
        state.watcher = None;
        state.bin = None;
        state.catalog.clear();
        state.catalog_at = 0;
        if uninstall {
            for e in state.entries.values_mut() {
                e.invalidate(&self.ctx);
            }
        }
        state.entries.clear();
        if uninstall {
            hooks::configure(&self.home, &self.ctx.stream_id(), None)?;
        }
        Ok(())
    }
}

#[async_trait]
impl Adapter for Claude {
    fn harnesses(&self) -> &'static [&'static str] {
        &[HARNESS]
    }
    async fn discover(&self) -> Result<()> {
        let core = &self.0;
        let Ok(_scan) = core.scanning.try_lock() else {
            return Ok(());
        };
        if core.stop.is_cancelled() {
            return Ok(());
        }
        if !core.enabled() {
            return core.shutdown(true);
        }
        let Some(bin) = native::cli(&core.ctx.home()).filter(|_| core.home.is_dir()) else {
            return core.shutdown(false);
        };
        files::canonical(&core.home)?;
        core.sdk.prepare(&core.ctx, &core.stop);
        {
            let mut state = core.state();
            state.bin = Some(bin);
            let _ = core.install(&mut state);
            let _ = core.watch(&mut state);
        }
        core.reconcile().await?;
        core.history().await
    }
    async fn execute(&self, ticket: Ticket) -> Result<Value> {
        let result = self.0.execute(&ticket).await;
        Ok(result.unwrap_or_else(|_| ticket.receipt("unknown")))
    }
    async fn snapshots(&self) -> Vec<Value> {
        let core = &self.0;
        core.state()
            .entries
            .values()
            .filter(|e| core.allowed(e))
            .map(Session::state)
            .collect()
    }
    fn presence(&self) -> Vec<Value> {
        let core = &self.0;
        let state = core.state();
        if !core.listening(&state) {
            return vec![];
        }
        state
            .entries
            .values()
            .filter(|e| core.allowed(e) && !state.busy.contains(&e.sid))
            .filter_map(Session::presence)
            .take(OBSERVATION_LIMIT)
            .collect()
    }
    fn handover_blocked(&self) -> bool {
        let state = self.0.state();
        !state.busy.is_empty() || state.entries.values().any(Session::blocked)
    }
    async fn close(&self) {
        self.0.stop.cancel();
        let _gate = self.0.publish.lock().await;
        let _ = self.0.shutdown(false);
    }
}
