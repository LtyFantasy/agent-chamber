//! Scope-bound native clients. Each family refreshes independently. An error
//! or slow native launch in one slot cannot stall approvals in another.
use crate::{
    adapter::{Adapter, Context, Ticket, OBSERVATION_LIMIT},
    device::creation,
    host::Core,
    journal::Receipt,
    wire,
};
use anyhow::Result;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{sync::mpsc, task::JoinSet};
use tokio_util::sync::CancellationToken;

#[cfg(test)]
mod tests;

pub type Family = Arc<dyn Adapter>;
pub type Factory = Arc<dyn Fn(Context) -> Vec<Family> + Send + Sync>;
pub type Events = Arc<dyn Fn(&str) + Send + Sync>;
pub struct Pool {
    ctx: Context,
    clients: Vec<Family>,
    stop: CancellationToken,
    scans: JoinSet<()>,
    commands: JoinSet<()>,
    pending: Arc<Mutex<HashSet<String>>>,
    scanned: Arc<AtomicUsize>,
}
impl Pool {
    pub fn new(core: &Arc<Core>, factory: &Factory, events: &Events) -> Self {
        let stop = CancellationToken::new();
        let ctx = core.context(stop.clone());
        let clients = (factory)(ctx.clone());
        let mut scans = JoinSet::new();
        let scanned = Arc::new(AtomicUsize::new(0));
        for adapter in &clients {
            let a = adapter.clone();
            let token = stop.child_token();
            let events = events.clone();
            let seen = scanned.clone();
            let core = core.clone();
            scans.spawn(async move {
                let mut first = true;
                let mut failed = false;
                let mut backoff = 1;
                loop {
                    if !core.lock().journal.full() {
                        let result = tokio::select! {
                            biased;
                            _ = token.cancelled() => return,
                            result = a.discover() => result,
                        };
                        if first {
                            seen.fetch_add(1, Ordering::Release);
                            first = false;
                        }
                        if result.is_err() && !failed {
                            events(match a.harnesses().first() {
                                Some(&"codex") => "codex_unavailable",
                                Some(&"deepseek-harness") => "dsh_unavailable",
                                Some(&"antigravity") => "antigravity_unavailable",
                                Some(&"claude-code") => "claude_unavailable",
                                _ => "kimi_unavailable",
                            });
                        }
                        failed = result.is_err();
                        backoff = if failed { (backoff * 2).min(30) } else { 1 };
                    }
                    let delay = if failed { backoff } else { 15 };
                    tokio::select! {
                        _ = token.cancelled() => return,
                        _ = tokio::time::sleep(Duration::from_secs(delay)) => {}
                    }
                }
            });
        }
        Self {
            ctx,
            clients,
            stop,
            scans,
            commands: JoinSet::new(),
            pending: Arc::new(Mutex::new(HashSet::new())),
            scanned,
        }
    }
    pub async fn announce(&self, core: &Core) {
        let mut snapshots = Vec::new();
        for adapter in &self.clients {
            snapshots.extend(adapter.snapshots().await);
        }
        core.refresh(snapshots);
    }
    pub fn idle(&self) -> bool {
        self.scanned.load(Ordering::Acquire) == self.clients.len()
            && self.pending.lock().unwrap().is_empty()
            && !self.clients.iter().any(|a| a.handover_blocked())
    }
    pub async fn antigravity_projects(&self) -> Vec<Value> {
        match self
            .clients
            .iter()
            .find(|a| a.harnesses().contains(&"antigravity"))
        {
            Some(adapter) => adapter.antigravity_projects().await,
            None => Vec::new(),
        }
    }
    pub fn presence(&self, core: &Core) -> Vec<Value> {
        let groups = self
            .clients
            .iter()
            .map(|a| a.presence())
            .collect::<Vec<_>>();
        let mut observations = Vec::new();
        for i in 0..groups.iter().map(Vec::len).max().unwrap_or(0) {
            for group in &groups {
                if let Some(o) = group.get(i).filter(|o| core.allowed(o).is_some()) {
                    observations.push(o.clone());
                    if observations.len() >= OBSERVATION_LIMIT {
                        return observations;
                    }
                }
            }
        }
        observations
    }
    pub fn command(
        &mut self,
        core: &Arc<Core>,
        c: Value,
        ready: &Value,
        deliver: &mpsc::UnboundedSender<Receipt>,
    ) -> Result<()> {
        while let Some(r) = self.commands.try_join_next() {
            r?;
        }
        let id = c["commandId"].as_str().unwrap().to_owned();
        if !self.pending.lock().unwrap().insert(id.clone()) {
            return Ok(());
        }
        let scope = if c["action"]["kind"] == "create" {
            c["action"].clone()
        } else {
            c["target"].clone()
        };
        let (known, full, cancel) = {
            let mut s = core.lock();
            (
                s.journal.claim(&c, &scope)?,
                s.journal.full(),
                s.lease.child_token(),
            )
        };
        let ticket = Ticket { command: c, cancel };
        let grant = core.allowed(&scope);
        if let Some(mut prior) = known {
            if grant.is_none() {
                prior.value = ticket.reject("workspace");
                prior.after = 0;
            }
            let _ = deliver.send(prior);
            self.pending.lock().unwrap().remove(&id);
            return Ok(());
        }
        let native = matches!(ticket.action()["kind"].as_str(), Some("goal" | "rename"));
        let barrier =
            native || matches!(ticket.action()["kind"].as_str(), Some("open" | "settings"));
        let harness = grant
            .as_ref()
            .and_then(|g| g.view["harness"].as_str())
            .unwrap_or("");
        let adapter = self
            .clients
            .iter()
            .find(|a| a.harnesses().contains(&harness))
            .cloned();
        // The only exception to stored create rights is the user's explicit
        // one-shot Desktop target. The adapter verifies the active Sidecar.
        let can_create = || {
            if harness == "antigravity" {
                ready["antigravityCreation"] == true
                    && ready["antigravityInput"] == true
                    && scope["access"] == "native"
                    && scope["antigravityProject"].is_string()
            } else {
                scope.get("antigravityProject").is_none()
                    && grant.as_ref().is_some_and(|g| g.view["create"] == true)
                    && creation(harness, &scope["access"])
            }
        };
        let reject = if grant.is_none() || ticket.action()["kind"] == "create" && !can_create() {
            Some("workspace")
        } else if native && ready["sessionTools"] != true
            || ticket.action().get("antigravityAccess").is_some()
                && (harness != "antigravity" || ready["antigravityInput"] != true)
            || ticket.command.get("notification").is_some() && ready["collaboration"] != true
            || ticket.command["idleWake"] == true
                && (ready["collaboration"] != true
                    || harness == "antigravity"
                    || !crate::device::HARNESSES.contains(&harness)
                    || !ticket.idle_wake())
        {
            Some("unsupported")
        } else if full {
            Some("outbox_full")
        } else {
            None
        };
        let core = core.clone();
        let deliver = deliver.clone();
        let pending = self.pending.clone();
        self.commands.spawn(async move {
            let expired = || ticket.reject("expired");
            let mut v = if let Some(reason) = reject {
                ticket.reject(reason)
            } else if !ticket.current() {
                expired()
            } else if let Some(a) = adapter {
                if core.allowed(&scope) != grant {
                    ticket.reject("workspace")
                } else {
                    // A disconnected lease cancels the Ticket, never re-dispatches it.
                    a.execute(ticket.clone())
                        .await
                        .unwrap_or_else(|_| ticket.receipt("unknown"))
                }
            } else {
                ticket.reject("unavailable")
            };
            if v["commandId"] != id || wire::encode(&json!({"type":"receipt","receipt":v})).is_err()
            {
                v = ticket.receipt("unknown")
            }
            let after = core
                .lock()
                .journal
                .finish(&v, barrier && v["state"] == "applied");
            match after {
                Ok(after) => {
                    let _ = deliver.send(Receipt {
                        value: v,
                        after,
                        scope,
                    });
                }
                Err(_) => core.failure.cancel(),
            }
            pending.lock().unwrap().remove(&id);
        });
        Ok(())
    }
    pub async fn close(mut self) {
        self.stop.cancel();
        while self.scans.join_next().await.is_some() {}
        futures_util::future::join_all(self.clients.iter().map(|c| c.close())).await;
        while self.commands.join_next().await.is_some() {}
        drop(self.ctx);
    }
}
