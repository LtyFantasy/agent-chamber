//! =============================================================================
//! AGENT-CODE-HOOK | 修改本文件前必读
//! =============================================================================
//! [功能概念] Kimi Code Desktop / Web · KAP 1.0 · 2.10.x，Desktop 另兼容 2.11.0、2.11.1
//! [代码职责] Resolve the verified installation, catalog, history and live session.
//! [权威文档] Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md
//!   §3.5–6, §12.16–18, §12.29–32, §12.41. Contract in packages/remote-protocol.
//! [关键不变量] Pin each native ID to one installation. Discovery reads metadata
//!   only. No process launch without a separate explicit resume. Never replay
//!   a write after a disconnect or retarget a stale command.
//! [修改检查]
//!   □ 已读权威文档，确认修改符合设计意图
//!   □ 已核对关键不变量与关联代码的影响面
//!   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
//!   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
//! =============================================================================
mod channel;
mod commands;
use crate::local_files as files;
mod kap;
mod media;
mod native;
mod offline;
mod projection;

use crate::{
    adapter::{
        now, uid, Adapter, Context, Grant, Ticket, OBSERVATION_LIMIT, OBSERVATION_MAX_AGE_MS,
    },
    common::ATTACHMENT_LIMIT as MAX_FILE,
};
use anyhow::{anyhow, bail, ensure, Result};
use async_trait::async_trait;
use channel::Channel;
use chrono::{DateTime, SecondsFormat, Utc};
use kap::Kap;
use regex::Regex;
use serde_json::{json, Value as V};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
    time::Duration,
};
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;

const DESKTOP: &str = "kimi-desktop";
const WEB: &str = "kimi-web";

fn text(v: &V) -> &str {
    v.as_str().unwrap_or_default()
}
fn field<'a>(v: &'a V, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .ok_or_else(|| anyhow!("missing KAP field {key}"))
}
fn array(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn rows(v: &V) -> Result<&[V]> {
    v.as_array()
        .filter(|a| a.iter().all(V::is_object))
        .map(Vec::as_slice)
        .ok_or_else(|| anyhow!("invalid KAP rows"))
}
fn remove(v: &mut V, k: &str) {
    if let Some(o) = v.as_object_mut() {
        o.remove(k);
    }
}
fn optional<T: serde::Serialize>(v: &mut V, k: &str, x: Option<T>) {
    if let Some(t) = x {
        v[k] = json!(t)
    } else {
        remove(v, k)
    }
}
fn trim_units(s: &str, limit: usize) -> &str {
    let mut units = 0;
    for (idx, c) in s.char_indices() {
        units += c.len_utf16();
        if units > limit {
            return &s[..idx];
        }
    }
    s
}
fn millis(value: i64) -> Option<String> {
    if !(1..253402300800000).contains(&value) {
        return None;
    }
    Some(
        DateTime::<Utc>::from_timestamp_millis(value)?.to_rfc3339_opts(SecondsFormat::Millis, true),
    )
}
fn iso(v: &V) -> Option<String> {
    millis(
        DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()?
            .timestamp_millis(),
    )
}
fn valid_id(id: &str) -> bool {
    id.strip_prefix("session_")
        .is_some_and(|id| id.len() == 36 && uuid::Uuid::parse_str(id).is_ok())
}
fn valid_workspace(id: &str) -> bool {
    (4..=243).contains(&id.len())
        && (id.starts_with("wm_") || id.starts_with("wd_"))
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_.-".contains(&b))
}
fn allows(grant: &Grant, path: &V) -> bool {
    path.as_str().is_some_and(|s| {
        crate::common::directory(Path::new(s))
            .is_ok_and(|(cwd, id)| cwd == grant.cwd && id == grant.identity)
    })
}
fn matches(d: &V, grant: &Grant, ws: &str, id: &str) -> bool {
    d["id"] == id
        && d["workspace_id"] == ws
        && d["archived"] == false
        && d["parent_id"].is_null()
        && d["parent_session_id"].is_null()
        && (d["metadata"].is_null()
            || d["metadata"].is_object() && d["metadata"]["parent_session_id"].is_null())
        && allows(grant, &d["cwd"])
        && (d["workspace_root"].is_null()
            || d["workspace_root"] == ""
            || allows(grant, &d["workspace_root"]))
        && d.get("client_kind")
            .is_none_or(|k| matches!(text(k), "desktop" | "cli/web"))
}
fn no_additional(project: &V) -> bool {
    project
        .get("additional_dirs")
        .is_none_or(|d| d.as_array().is_some_and(Vec::is_empty))
}
fn disabled() -> V {
    json!({"send":false,"busySend":"none","stop":false,"approve":false,"resume":false})
}
/// Only a live KAP service can attest idle. The on-disk index can contain the
/// same fields after shutdown, but never qualifies as an observation.
fn idle_in_kap(d: &V) -> bool {
    d["activity"] == "idle" && d["pending_interaction"] == "none" && d["archived"] == false
}
fn catalog(d: &V, grant: &Grant, ws: &str, root: bool) -> Option<V> {
    let id = d["id"].as_str()?;
    if !valid_id(id) || !valid_workspace(ws) || !matches(d, grant, ws, id) {
        return None;
    }
    let updated = iso(&d["updated_at"])?;
    let os = if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let mut dir = json!({"os":os,"origin":false,"lastActivityAt":updated});
    optional(&mut dir, "createdAt", iso(&d["created_at"]));
    if let Some(cwd) = grant
        .cwd
        .to_str()
        .filter(|s| s.encode_utf16().count() <= 4096 && !s.chars().any(|c|c.is_control()||matches!(c,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}')))
    {
        dir["cwd"] = json!(cwd);
        if root || d["workspace_root"].is_string() {
            dir["projectRoot"] = json!(cwd)
        }
    }
    let mut c = grant.target(id, &uid());
    c["updatedAt"] = json!(updated);
    c["directory"] = dir;
    c["title"] = json!(trim_units(&text(&d["title"]).replace('\0', ""), 512));
    c["phase"] = json!("unloaded");
    c["turnId"] = V::Null;
    c["approvals"] = json!([]);
    c["capabilities"] = disabled();
    c["capabilities"]["resume"] = json!(true);
    Some(c)
}

async fn sessions(host: &Kap, workspace: &str) -> Result<Vec<V>> {
    ensure!(valid_workspace(workspace), "invalid project");
    let mut all = vec![];
    let mut pages = HashSet::new();
    for page in 1usize.. {
        let mut response=host.get(&format!("sessions?view=flat&archived=false&workspace_id={workspace}&page_size=100&page={page}")).await?;
        let items = rows(&response["items"])?;
        let more = response["has_more"] == true;
        if more {
            let ids = items
                .iter()
                .map(|i| text(&i["id"]).to_owned())
                .collect::<Vec<_>>();
            ensure!(!ids.is_empty() && pages.insert(ids), "invalid Kimi page");
        }
        all.append(response["items"].as_array_mut().unwrap());
        if !more {
            break;
        }
    }
    Ok(all)
}

struct Candidate {
    harness: &'static str,
    grant: Grant,
    workspace: String,
    row: V,
    item: V,
    host: Option<Arc<Kap>>,
}
struct Entry {
    harness: &'static str,
    grant: Grant,
    workspace: String,
    id: String,
    catalog: Mutex<V>,
    host: Option<Arc<Kap>>,
    history: Option<Mutex<offline::History>>,
    channel: Mutex<Option<Arc<Channel>>>,
    cancel: CancellationToken,
    op: AsyncMutex<()>,
}
impl Entry {
    fn new(c: Candidate, cancel: CancellationToken) -> Arc<Self> {
        let id = text(&c.row["id"]).to_owned();
        let history = c.host.is_none().then(|| {
            Mutex::new(offline::History {
                row: c.row,
                cursor: None,
                source: None,
            })
        });
        Arc::new(Self {
            harness: c.harness,
            grant: c.grant,
            workspace: c.workspace,
            id,
            catalog: Mutex::new(c.item),
            host: c.host,
            history,
            channel: Default::default(),
            cancel,
            op: Default::default(),
        })
    }
    fn view(&self) -> V {
        self.catalog.lock().unwrap().clone()
    }
    fn channel(&self) -> Option<Arc<Channel>> {
        self.channel.lock().unwrap().clone()
    }
    fn target(&self) -> V {
        self.grant
            .target(&self.id, text(&self.catalog.lock().unwrap()["runtimeId"]))
    }
    fn opened_key(&self) -> String {
        format!(
            "kimi.open.{}.{}",
            text(&self.grant.view["installationId"]),
            self.id
        )
    }
    fn remember(&self, ctx: &Context) -> Result<()> {
        ctx.save(&self.opened_key(), &self.grant.view["workspaceId"])
    }
    fn live(&self, ctx: &Context) -> bool {
        !self.cancel.is_cancelled() && ctx.enabled(self.harness) && ctx.allowed(&self.grant)
    }
    fn same(&self, c: &Candidate) -> bool {
        if self.cancel.is_cancelled()
            || self.grant != c.grant
            || self.workspace != c.workspace
            || self.harness != c.harness
        {
            return false;
        }
        match (&self.host, &c.host) {
            (Some(old), Some(next)) => Arc::ptr_eq(old, next),
            (None, None) => self
                .history
                .as_ref()
                .is_some_and(|h| h.lock().unwrap().row == c.row),
            _ => false,
        }
    }
    async fn open(&self, ctx: &Context) -> Result<Arc<Channel>> {
        if let Some(ch) = self.channel() {
            ensure!(ch.ready(), "stale subscription");
            return Ok(ch);
        }
        let host = self
            .host
            .clone()
            .ok_or_else(|| anyhow!("offline session"))?;
        ensure!(self.live(ctx), "revoked Kimi session");
        let scope = media::Scope {
            ctx: ctx.clone(),
            grant: self.grant.clone(),
            target: self.target(),
            kap: host,
            cancel: self.cancel.clone(),
        };
        let ch = Channel::open(scope, self.workspace.clone(), self.view()).await?;
        *self.channel.lock().unwrap() = Some(ch.clone());
        Ok(ch)
    }
}
impl Drop for Entry {
    fn drop(&mut self) {
        self.cancel.cancel()
    }
}

/// Resolve the shared index *before* registering any project with Chamber.
/// Existing ownership is sticky. A live listing takes precedence over an
/// offline duplicate. A live service may list a fresh row one scan late.
fn local_owner(
    desktop: bool,
    web: bool,
    kind: &str,
    pinned: Option<&str>,
    live: bool,
) -> Option<&'static str> {
    if live {
        return None;
    }
    match pinned {
        Some(DESKTOP) if desktop => Some(DESKTOP),
        Some(WEB) if web => Some(WEB),
        Some(_) => None,
        None if web && (kind == "cli/web" || !desktop) => Some(WEB),
        None if desktop => Some(DESKTOP),
        None => None,
    }
}

struct Kimi {
    ctx: Context,
    life: CancellationToken,
    entries: Mutex<HashMap<String, Arc<Entry>>>,
    hosts: Mutex<HashMap<&'static str, Arc<Kap>>>,
    scan: AsyncMutex<()>,
    resuming: AtomicBool,
    index: Mutex<offline::Index>,
    stream: Mutex<String>,
    // Timestamp the scan, not the later heartbeat that consumes it.
    listed: Mutex<Option<DateTime<Utc>>>,
}

pub fn new(ctx: Context) -> Arc<dyn Adapter> {
    Arc::new(Kimi {
        ctx,
        life: CancellationToken::new(),
        entries: Default::default(),
        hosts: Default::default(),
        scan: Default::default(),
        resuming: Default::default(),
        index: Default::default(),
        stream: Default::default(),
        listed: Default::default(),
    })
}
impl Kimi {
    fn owner(&self, id: &str, grant: &Grant, assign: bool) -> Result<bool> {
        let key = format!("kimi.owner.{id}");
        let installation = &grant.view["installationId"];
        if let Some(saved) = self.ctx.load(&key) {
            return Ok(*installation == saved);
        }
        if !assign {
            return Ok(false);
        }
        self.ctx.save(&key, installation)?;
        Ok(self.ctx.load(&key).as_ref() == Some(installation))
    }
    fn insert(&self, c: Candidate) -> Arc<Entry> {
        let entry = Entry::new(c, self.life.child_token());
        if let Some(old) = self
            .entries
            .lock()
            .unwrap()
            .insert(entry.id.clone(), entry.clone())
        {
            old.cancel.cancel()
        }
        entry
    }
    fn entry(&self, id: &str) -> Option<Arc<Entry>> {
        self.entries.lock().unwrap().get(id).cloned()
    }
    fn all(&self) -> Vec<Arc<Entry>> {
        self.entries.lock().unwrap().values().cloned().collect()
    }
    fn host(&self, harness: &str) -> Option<Arc<Kap>> {
        self.hosts.lock().unwrap().get(harness).cloned()
    }

    async fn online(&self, harness: &'static str, host: Arc<Kap>) -> Result<Vec<Candidate>> {
        let mut found = vec![];
        for w in rows(&host.get("workspaces").await?["items"])? {
            let ws = text(&w["id"]);
            if !valid_workspace(ws) {
                continue;
            }
            let Some(grant) = self.ctx.resolve(harness, Path::new(text(&w["root"]))) else {
                continue;
            };
            if !allows(&grant, &w["root"]) {
                continue;
            }
            for row in sessions(&host, ws).await? {
                if let Some(mut item) = catalog(&row, &grant, ws, true) {
                    if idle_in_kap(&row) {
                        item["phase"] = json!("idle");
                    }
                    found.push(Candidate {
                        harness,
                        grant: grant.clone(),
                        workspace: ws.into(),
                        row,
                        item,
                        host: Some(host.clone()),
                    });
                }
            }
        }
        Ok(found)
    }
    fn local_rows(&self, harness: &'static str, online: bool) -> Vec<V> {
        if online
            || !self.ctx.enabled(harness)
            || (harness == DESKTOP
                && !cfg!(windows)
                && kap::executable(harness, &self.ctx.home()).is_none())
        {
            return vec![];
        }
        self.index
            .lock()
            .unwrap()
            .list(&self.ctx.kimi_home(), harness)
            .unwrap_or_default()
    }

    fn local(
        &self,
        desktop_online: bool,
        web_online: bool,
        live: &HashMap<String, Candidate>,
    ) -> Vec<Candidate> {
        let home = self.ctx.kimi_home();
        let mut possible = HashMap::new();
        for (harness, online) in [(DESKTOP, desktop_online), (WEB, web_online)] {
            for row in self.local_rows(harness, online) {
                let id = text(&row["id"]).to_owned();
                let slot = possible.entry(id).or_insert((false, false, row));
                if harness == DESKTOP {
                    slot.0 = true;
                } else {
                    slot.1 = true;
                }
            }
        }
        if possible.is_empty() {
            return vec![];
        }
        let mut owners = HashMap::new();
        for h in [DESKTOP, WEB] {
            for g in self.ctx.grants(h) {
                owners.insert(text(&g.view["installationId"]).to_owned(), h);
            }
        }
        let mut candidates = vec![];
        let mut projects = HashMap::new();
        for (id, (desktop, web, row)) in possible {
            let kind = text(&row["client_kind"]);
            let saved = self.ctx.load(&format!("kimi.owner.{id}"));
            // An excluded or absent owner must never cause a fallback to a sibling.
            let pinned = saved
                .as_ref()
                .map(|k| owners.get(text(k)).copied().unwrap_or(""));
            let native_pending = pinned.is_none()
                && ((desktop_online && kind == "desktop") || (web_online && kind == "cli/web"));
            let Some(harness) = local_owner(
                desktop,
                web,
                kind,
                pinned,
                live.contains_key(&id) || native_pending,
            ) else {
                continue;
            };
            if !offline::present(&home, &row) {
                continue;
            }
            let cwd = text(&row["cwd"]);
            let Some(grant) = projects
                .entry((harness, cwd.to_owned()))
                .or_insert_with(|| self.ctx.resolve(harness, Path::new(cwd)))
                .clone()
            else {
                continue;
            };
            let workspace = text(&row["workspace_id"]).to_owned();
            if let Some(mut item) = catalog(&row, &grant, &workspace, false) {
                item["capabilities"]["offline"] = json!("catalog");
                candidates.push(Candidate {
                    harness,
                    grant,
                    workspace,
                    row,
                    item,
                    host: None,
                })
            }
        }
        candidates
    }
    async fn probe(&self, harness: &'static str) -> (Option<Arc<Kap>>, Vec<Candidate>) {
        if !self.ctx.enabled(harness) {
            return (None, vec![]);
        }
        let host = if let Some(host) = self.host(harness) {
            host.verify().await.ok().map(|()| host)
        } else {
            Kap::connect(&self.ctx.kimi_home(), harness)
                .await
                .ok()
                .flatten()
        };
        if let Some(host) = host {
            if let Ok(found) = self.online(harness, host.clone()).await {
                return (Some(host), found);
            }
        }
        (None, vec![])
    }
    async fn poll(&self) -> Result<()> {
        let Ok(_scan) = self.scan.try_lock() else {
            return Ok(());
        };
        if self.life.is_cancelled() {
            return Ok(());
        }
        let listed = Utc::now();
        let stream = self.ctx.stream_id();
        let announce = *self.stream.lock().unwrap() != stream;
        // Wait for both *complete* scans before assigning unlabelled sessions.
        // Desktop wins ties. A persisted owner always wins over native hints.
        let (desktop, web) = tokio::join!(self.probe(DESKTOP), self.probe(WEB));
        if self.life.is_cancelled() {
            return Ok(());
        }
        let desktop_online = desktop.0.is_some();
        let web_online = web.0.is_some();
        let mut selected: HashMap<String, Candidate> = HashMap::new();
        for (harness, (host, found)) in [(DESKTOP, desktop), (WEB, web)] {
            if let Some(h) = host {
                self.hosts.lock().unwrap().insert(harness, h);
            } else {
                self.hosts.lock().unwrap().remove(harness);
            }
            for c in found {
                let id = text(&c.row["id"]).to_owned();
                if !self.ctx.allowed(&c.grant) {
                    continue;
                }
                let existing = self.ctx.load(&format!("kimi.owner.{id}"));
                if existing
                    .as_ref()
                    .is_some_and(|k| *k != c.grant.view["installationId"])
                {
                    continue;
                }
                let explicit = c.row["client_kind"]
                    == if harness == DESKTOP {
                        "desktop"
                    } else {
                        "cli/web"
                    };
                if !selected.contains_key(&id) || explicit {
                    selected.insert(id, c);
                }
            }
        }
        for c in self.local(desktop_online, web_online, &selected) {
            selected.insert(text(&c.row["id"]).to_owned(), c);
        }
        let mut seen = HashSet::new();
        let mut reopen = vec![];
        for (id, c) in selected {
            if !self.owner(&id, &c.grant, true)? {
                continue;
            }
            seen.insert(id.clone());
            let old = self.entry(&id);
            let mut changed = announce;
            let entry = if let Some(e) = old.filter(|e| e.same(&c)) {
                if e.host.is_some() && e.channel().is_none() {
                    let mut item = c.item;
                    let mut cached = e.catalog.lock().unwrap();
                    item["runtimeId"] = cached["runtimeId"].clone();
                    changed |= *cached != item;
                    *cached = item;
                }
                e
            } else {
                changed = true;
                self.insert(c)
            };
            if changed && entry.live(&self.ctx) {
                let session = entry
                    .channel()
                    .map_or_else(|| entry.view(), |ch| ch.snapshot());
                self.ctx
                    .publish(json!({"session":session,"messages":[]}))
                    .await?;
            }
            if entry.host.is_some()
                && entry.channel().is_none()
                && self.ctx.load(&entry.opened_key()).as_ref()
                    == Some(&entry.grant.view["workspaceId"])
            {
                reopen.push(entry)
            }
        }
        for e in self.all().into_iter().filter(|e| !seen.contains(&e.id)) {
            self.entries.lock().unwrap().remove(&e.id);
            e.cancel.cancel();
            if !self.life.is_cancelled() && self.ctx.allowed(&e.grant) {
                let mut s = e.view();
                s["capabilities"] = disabled();
                s["phase"] = json!("unknown");
                s["incomplete"] = json!(true);
                s["runtimeId"] = json!(uid());
                self.ctx.publish(json!({"session":s,"messages":[]})).await?;
            }
        }
        *self.listed.lock().unwrap() = Some(listed);
        *self.stream.lock().unwrap() = stream;
        for e in reopen {
            let ctx = self.ctx.clone();
            tokio::spawn(async move {
                if let Ok(_guard) = e.op.try_lock() {
                    if let Some(host) = &e.host {
                        if host
                            .get(&format!("sessions/{}", e.id))
                            .await
                            .is_ok_and(|d| matches(&d, &e.grant, &e.workspace, &e.id))
                        {
                            let _ = e.open(&ctx).await;
                        }
                    }
                }
            });
        }
        Ok(())
    }
}

#[async_trait]
impl Adapter for Kimi {
    fn harnesses(&self) -> &'static [&'static str] {
        &[DESKTOP, WEB]
    }
    async fn discover(&self) -> Result<()> {
        self.poll().await
    }
    async fn execute(&self, t: Ticket) -> Result<V> {
        Ok(self.dispatch(t).await)
    }
    async fn snapshots(&self) -> Vec<V> {
        self.all()
            .into_iter()
            .filter(|e| e.live(&self.ctx))
            .map(|e| e.channel().map_or_else(|| e.view(), |ch| ch.snapshot()))
            .collect()
    }
    fn presence(&self) -> Vec<V> {
        let listed = self
            .listed
            .lock()
            .unwrap()
            .filter(|at| (Utc::now() - *at).num_milliseconds() <= OBSERVATION_MAX_AGE_MS);
        // Existing live subscriptions take priority within the heartbeat limit.
        let mut live = Vec::new();
        let mut idle = Vec::new();
        for e in self.all() {
            if let Some(ch) = e.channel() {
                if let Ok(_guard) = e.op.try_lock() {
                    live.extend(ch.observation());
                }
                if live.len() == OBSERVATION_LIMIT {
                    return live;
                }
            } else if listed.is_some() && e.host.is_some() {
                let catalog = e.catalog.lock().unwrap();
                if catalog["phase"] == "idle" {
                    idle.push((catalog["updatedAt"].clone(), e.clone()));
                }
            }
        }
        let Some(at) = listed else { return live };
        // More hosted histories can be idle than will fit. Prefer recent work
        // over arbitrary HashMap iteration, after all subscribed sessions.
        idle.sort_unstable_by(|(a, _), (b, _)| text(b).cmp(text(a)));
        let at = json!(at.to_rfc3339_opts(SecondsFormat::Millis, true));
        live.into_iter()
            .chain(idle.into_iter().filter_map(|(_, e)| {
                let _guard = e.op.try_lock().ok()?;
                if !e.live(&self.ctx)
                    || e.channel().is_some()
                    || e.catalog.lock().unwrap()["phase"] != "idle"
                {
                    return None;
                }
                let mut target = e.target();
                target["phase"] = json!("idle");
                target["turnId"] = V::Null;
                target["observedAt"] = at.clone();
                Some(target)
            }))
            .take(OBSERVATION_LIMIT)
            .collect()
    }
    fn handover_blocked(&self) -> bool {
        self.resuming.load(Ordering::Acquire)
            || self.all().iter().any(|e| {
                e.channel()
                    .is_some_and(|ch| ch.scope.live() && ch.state.lock().unwrap().blocked())
            })
    }
    async fn close(&self) {
        self.life.cancel();
        self.entries.lock().unwrap().clear();
        self.hosts.lock().unwrap().clear();
    }
}
#[cfg(test)]
mod tests;
