//! =============================================================================
//! AGENT-CODE-HOOK | 修改本文件前必读
//! =============================================================================
//! [功能概念] Antigravity Desktop 和 Linux agy · 目录、空建、按需历史和输入
//! [代码职责] 按原生 ID 跟进完整日志。桌面版走 Sidecar，Linux 按原 ID 启动 CLI。
//! [权威文档] Agent Chamber plans/remote-harness-sessions-prototype.md §3.6、12.18、12.29、12.45–49
//! [关键不变量] 目录不取正文。档案、项目或根轨迹改变均不能沿用旧目标。
//!   日志回退须换代。目录步数可滞后，不能据此推断轮次、发送或取消。
//! [修改检查] 同步核对协议、失权、翻页和云端换代投影，更新文档侧映射。
//! =============================================================================
#[cfg(target_os = "linux")]
mod cli;
#[cfg(not(target_os = "linux"))]
mod conversation;
mod creation;
mod history;
mod index;
mod input;
#[cfg(target_os = "macos")]
mod macos;
mod media;
#[cfg(not(target_os = "linux"))]
mod sidecar;
#[cfg(target_os = "linux")]
use cli::{self as native, supported};
#[cfg(not(target_os = "linux"))]
use creation::creation_anchor;
use creation::Origin;
use input::{can_submit, Live};
#[cfg(target_os = "macos")]
use macos::supported;
#[cfg(not(target_os = "linux"))]
use sidecar as native;
#[cfg(not(target_os = "linux"))]
pub use sidecar::serve;
#[cfg(test)]
mod tests;

use crate::{
    adapter::{uid, Adapter, Context, Grant, Ticket},
    local_files as files,
};
use anyhow::{ensure, Context as _, Result};
use index::Entry;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

const HARNESS: &str = "antigravity";
/// Pin creation and every subsequent input independently of the host default.
const MODEL: &str = "gemini-helium-low";
const PAGE: usize = 48;
const LOG_LIMIT: usize = 64 * 1024 * 1024;

/// Never pass Chamber's pairing, signing or proxy credentials to a native client.
fn native_command(path: &Path) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(path);
    for name in [
        "CHAMBER_PAIRING_CODE",
        "CHAMBER_CODEX_WS_URL",
        "CHAMBER_CODEX_WS_TOKEN",
        "CHAMBER_CONNECTOR_SIGNING_KEY",
    ] {
        cmd.env_remove(name);
    }
    cmd
}

#[cfg(windows)]
fn supported() -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FIXEDFILEINFO,
    };
    let Some(local) = std::env::var_os("LOCALAPPDATA") else {
        return false;
    };
    let exe = PathBuf::from(local).join("Programs/Antigravity/Antigravity.exe");
    let path: Vec<u16> = exe.as_os_str().encode_wide().chain([0]).collect();
    // SAFETY: the path is NUL terminated, the buffer stays live and the root
    // version resource is checked before reading its fixed-size header.
    unsafe {
        let size = GetFileVersionInfoSizeW(path.as_ptr(), std::ptr::null_mut());
        if !(1..=1024 * 1024).contains(&size) {
            return false;
        }
        let mut bytes = vec![0u8; size as usize];
        let mut ptr = std::ptr::null_mut();
        let mut len = 0;
        if GetFileVersionInfoW(path.as_ptr(), 0, size, bytes.as_mut_ptr().cast()) == 0
            || VerQueryValueW(
                bytes.as_ptr().cast(),
                [92u16, 0].as_ptr(),
                &mut ptr,
                &mut len,
            ) == 0
            || ptr.is_null()
            || (len as usize) < std::mem::size_of::<VS_FIXEDFILEINFO>()
        {
            return false;
        }
        let info = ptr.cast::<VS_FIXEDFILEINFO>().read_unaligned();
        info.dwSignature == 0xFEEF04BD
            && info.dwFileVersionMS == (2 << 16 | 43)
            && info.dwFileVersionLS == 1 << 16
    }
}

pub(super) fn new(ctx: Context) -> Arc<dyn Adapter> {
    let client = Arc::new(Desktop::at(ctx, supported));
    let weak = Arc::downgrade(&client);
    let stop = client.stop.clone();
    // Only inspect the stamps of opened conversations between normal catalog scans.
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = stop.cancelled() => return,
                _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            }
            let Some(client) = weak.upgrade() else { return };
            client.refresh().await;
        }
    });
    client
}

struct Desktop {
    ctx: Context,
    root: PathBuf,
    supported: fn() -> bool,
    sessions: Mutex<HashMap<String, Session>>,
    stop: CancellationToken,
}

struct Session {
    entry: Entry,
    // The Desktop index uses year one before first input. Only the display
    // timestamp may fall back to the receipt. Keep the raw entry for can_submit.
    created_at: Option<String>,
    grant: Grant,
    runtime: String,
    prefix: Option<Prefix>,
    opened: Option<Opened>,
}

/// A reconnect is not a rewind. Persist only the journaled prefix identity,
/// never the file contents or a page cursor from a previous lease.
#[derive(serde::Serialize, serde::Deserialize)]
struct Prefix {
    runtime: String,
    bytes: usize,
    digest: [u8; 32],
    count: usize,
}

struct Opened {
    /// Missing only for a verified zero-step root awaiting its first log.
    stamp: Option<files::Stamp>,
    origin: Option<Origin>,
    page: Option<(String, usize)>,
    settled: Option<u64>,
    live: Option<Live>,
    links: media::Links,
}

impl Session {
    fn log(&self, root: &Path) -> PathBuf {
        input::log(root, &self.entry)
    }

    fn view(&self) -> Value {
        let mut session = self.grant.target(&self.entry.id, &self.runtime);
        let mut caps = json!({"offline": if self.opened.is_some() {"history"} else {"catalog"},
            "send":false,"busySend":"none","stop":false,"approve":false,"resume":false});
        if let Some((key, _)) = self.opened.as_ref().and_then(|o| o.page.as_ref()) {
            caps["historyPage"] = json!(key);
        }
        session["phase"] = json!("unloaded");
        if let Some(live) = self
            .opened
            .as_ref()
            .and_then(|o| o.live.as_ref())
            .filter(|l| !l.lease.is_cancelled())
        {
            caps.as_object_mut().unwrap().remove("offline");
            caps["media"] = json!({"files":true,"images":live.media,"fetch":live.media});
            caps["send"] = json!(live.idle);
            session["phase"] = json!(if live.idle { "idle" } else { "unknown" });
        }
        session["capabilities"] = caps;
        session["title"] = json!(self.entry.title);
        session["turnId"] = Value::Null;
        session["approvals"] = json!([]);
        let updated = if self.entry.steps == 0 && self.entry.updated == "0001-01-01T00:00:00.000Z" {
            self.created_at.as_deref().unwrap_or(&self.entry.updated)
        } else {
            &self.entry.updated
        };
        session["updatedAt"] = json!(updated);
        session
    }
}

fn pin(ctx: &Context, key: &str, identity: Value) -> Result<()> {
    match ctx.load(key) {
        Some(prior) => ensure!(prior == identity, "Antigravity identity changed"),
        None => ctx.save(key, &identity)?,
    }
    Ok(())
}

impl Desktop {
    fn at(ctx: Context, supported: fn() -> bool) -> Self {
        Self {
            root: ctx.home().join(".gemini").join(index::APP_DATA_DIR),
            ctx,
            supported,
            sessions: Mutex::new(HashMap::new()),
            stop: CancellationToken::new(),
        }
    }

    fn profile(&self) -> Result<()> {
        ensure!(
            !self.stop.is_cancelled() && self.ctx.enabled(HARNESS) && (self.supported)(),
            "Antigravity unavailable"
        );
        pin(
            &self.ctx,
            "antigravity.profile",
            json!(files::direct(&self.root)?),
        )
    }

    async fn scan(&self) -> Result<()> {
        #[cfg(target_os = "linux")]
        if !(self.supported)() {
            cli::probe().await;
        }
        // Snapshot and apply under the same lock as create. A scan taken before
        // native creation must never evict the root just acknowledged to Web.
        let mut sessions = self.sessions.lock().await;
        if !self.root.join("conversation_summaries.db").try_exists()? || !(self.supported)() {
            sessions.clear();
            return Ok(());
        }
        self.profile()?;
        let dir = self.root.clone();
        let rows = tokio::task::spawn_blocking(move || index::list(&dir)).await??;
        self.profile()?;
        let mut seen = std::collections::HashSet::new();
        for entry in rows {
            let Some(grant) = self.ctx.resolve(HARNESS, &entry.cwd) else {
                continue;
            };
            let id = entry.id.clone();
            if !self.ctx.allowed(&grant)
                || pin(
                    &self.ctx,
                    &format!("antigravity.root.{id}"),
                    json!([
                        entry.project,
                        grant.view["installationId"],
                        grant.view["workspaceId"]
                    ]),
                )
                .is_err()
            {
                continue;
            }
            seen.insert(id.clone());
            if let Some(prior) = sessions.get_mut(&id) {
                if prior.grant == grant
                    && prior.entry.title == entry.title
                    && prior.entry.updated == entry.updated
                    && prior.entry.steps == entry.steps
                {
                    continue;
                }
                if prior.grant != grant {
                    prior.grant = grant;
                    prior.opened = None;
                } else if let Some(live) = prior.opened.as_mut().and_then(|o| o.live.as_mut()) {
                    live.idle = false;
                }
                prior.entry = entry;
                self.ctx
                    .publish(json!({"session":prior.view(),"messages":[]}))
                    .await?;
            } else {
                let prefix: Option<Prefix> = self
                    .ctx
                    .load(&format!("antigravity.prefix.{id}"))
                    .map(serde_json::from_value)
                    .transpose()?;
                let item = Session {
                    created_at: if entry.steps == 0 {
                        Origin::load(&self.ctx, &entry, &grant)
                            .ok()
                            .flatten()
                            .map(|o| o.receipt.created)
                    } else {
                        None
                    },
                    entry,
                    grant,
                    runtime: prefix.as_ref().map_or_else(uid, |p| p.runtime.clone()),
                    prefix,
                    opened: None,
                };
                self.ctx
                    .publish(json!({"session":item.view(),"messages":[]}))
                    .await?;
                sessions.insert(id, item);
            }
        }
        sessions.retain(|id, _| seen.contains(id));
        Ok(())
    }

    async fn refresh(&self) {
        let mut sessions = self.sessions.lock().await;
        let instance = if sessions.values().any(|s| s.opened.is_some())
            && self.ctx.antigravity_input().is_some()
        {
            native::instance(&self.ctx.state_dir()).await.ok()
        } else {
            None
        };
        for item in sessions.values_mut() {
            let Some(open) = &item.opened else { continue };
            if !self.ctx.allowed(&item.grant) {
                continue;
            }
            if files::identity(&item.log(&self.root)).is_ok_and(|s| Some(s) != open.stamp) {
                // A writer may still hold a partial line or be committing a WAL. Retry on the next tick.
                let _ = self.read(item, None).await;
            }
            let _ = self.refresh_input(item, instance).await;
        }
    }

    async fn read(&self, item: &mut Session, ticket: Option<&Ticket>) -> Result<()> {
        self.profile()?;
        let active = || ticket.is_none_or(Ticket::current) && self.ctx.allowed(&item.grant);
        ensure!(active(), "expired scope");
        let before = ticket.and_then(|t| t.action()["historyPage"].as_str());
        let previous = item.opened.as_ref();
        let page_end = if let Some(cursor) = before {
            Some(
                previous
                    .and_then(|o| o.page.as_ref())
                    .filter(|(id, _)| id == cursor)
                    .context("stale page")?
                    .1,
            )
        } else {
            None
        };
        let root = self.root.clone();
        let log = item.log(&root);
        let entry = item.entry.clone();
        let ctx = self.ctx.clone();
        let grant = item.grant.clone();
        let origin = Origin::load(&self.ctx, &entry, &grant)?;
        let (stamp, bytes, digest, appended, settled, mut rows, links) = {
            let created = origin.clone();
            let prefix = item.prefix.as_ref().map(|p| (p.bytes, p.digest));
            tokio::task::spawn_blocking(move || -> Result<_> {
                let verify = |empty| {
                    if let Some(origin) = &created {
                        let id = index::created(&root, &entry, empty)?;
                        ensure!(id == origin.trajectory, "changed Desktop trajectory");
                        Ok(id)
                    } else {
                        ensure!(!empty, "unverified empty root");
                        index::verify(&root, &entry)
                    }
                };
                let trajectory = verify(false)?;
                pin(
                    &ctx,
                    &format!("antigravity.trajectory.{}", entry.id),
                    json!(trajectory),
                )?;
                ensure!(ctx.allowed(&grant), "revoked project");
                let stamp = input::log_stamp(&log)?;
                let data = if stamp.is_some() {
                    files::read(&log, LOG_LIMIT)?
                } else {
                    vec![]
                };
                let empty = created.is_some() && data.is_empty();
                if empty {
                    ensure!(
                        prefix.is_none_or(|(len, _)| len == 0)
                            && entry.steps == 0
                            && index::current(&root, &entry)?.1,
                        "not a fresh Desktop root"
                    );
                } else {
                    ensure!(stamp.is_some(), "missing Desktop log");
                }
                let boundary = data.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
                let partial = boundary < data.len()
                    && serde_json::from_slice::<serde::de::IgnoredAny>(&data[boundary..]).is_err();
                let n = if partial { boundary } else { data.len() };
                let committed = &data[..n];
                ensure!(
                    n > 0 || empty || (created.is_none() && entry.steps == 0),
                    "no complete Antigravity history"
                );
                let mut messages = history::parse(&entry.id, committed)?;
                input::restore(&ctx, &entry.id, committed, &mut messages)?;
                let mut links = media::Links::default();
                // A first open publishes history before the Sidecar becomes
                // live. Only live capabilities permit reading a reference.
                if ctx.antigravity_media() {
                    links.project(&grant, &mut messages);
                }
                let appended = prefix.is_some_and(|(len, digest)| {
                    committed
                        .get(..len)
                        .is_some_and(|p| <[u8; 32]>::from(Sha256::digest(p)) == digest)
                });
                ensure!(
                    !partial || prefix.is_none() || appended,
                    "rewrite in progress"
                );
                ensure!(
                    input::log_stamp(&log)? == stamp && verify(empty)? == trajectory,
                    "history changed"
                );
                Ok((
                    stamp,
                    n,
                    <[u8; 32]>::from(Sha256::digest(committed)),
                    appended,
                    if empty {
                        Some(0)
                    } else {
                        history::settled(&data)
                    },
                    messages,
                    links,
                ))
            })
            .await??
        };
        self.profile()?;
        ensure!(
            active() && (page_end.is_none() || appended),
            "stale Antigravity page"
        );
        let count = rows.len();
        let end = page_end.unwrap_or(count);
        // Prefix rows already acknowledged by the host stay in the same generation.
        // A rewind starts from a fresh last page, never upserting into the removed tail.
        let delta = appended && previous.is_some() && page_end.is_none();
        let prior_count = item.prefix.as_ref().map_or(0, |p| p.count);
        let start = if delta {
            prior_count
        } else if appended && previous.is_none() {
            // After reconnect also bridge any gap larger than one page.
            end.saturating_sub(PAGE).min(prior_count)
        } else {
            end.saturating_sub(PAGE)
        };
        ensure!(start <= end && end <= count, "invalid page");
        let page = if delta {
            previous.unwrap().page.clone()
        } else {
            (start > 0).then(|| (uid(), start))
        };
        let runtime = if appended {
            item.runtime.clone()
        } else {
            uid()
        };
        let prefix = Prefix {
            runtime: runtime.clone(),
            bytes,
            digest,
            count,
        };
        let saved = serde_json::to_value(&prefix)?;
        let next = Session {
            created_at: origin.as_ref().map(|o| o.receipt.created.clone()),
            grant: item.grant.clone(),
            entry: item.entry.clone(),
            runtime,
            prefix: Some(prefix),
            opened: Some(Opened {
                stamp,
                origin,
                page,
                settled,
                links,
                live: if appended {
                    previous.and_then(|o| o.live.clone()).map(|mut live| {
                        if bytes != item.prefix.as_ref().unwrap().bytes {
                            live.idle = false;
                        }
                        live
                    })
                } else {
                    None
                },
            }),
        };
        // Keep the order of already stored messages stable even when several
        // native steps share a second and arrive in different refreshes.
        let mut last = i64::MIN;
        for row in &mut rows {
            let at = chrono::DateTime::parse_from_rfc3339(row["at"].as_str().context("time")?)?
                .timestamp_millis();
            last = at.max(last + 1);
            if last != at {
                row["historyOrderAt"] =
                    json!(chrono::DateTime::from_timestamp_millis(last)
                        .context("invalid timestamp")?);
            }
        }
        // A paging request can race with an append. Publish both ranges before
        // advancing the stamp or the refresh loop would miss the new tail.
        let tail = if page_end.is_some() {
            ensure!(
                end <= prior_count && prior_count <= count,
                "stale history cursor"
            );
            rows.split_off(prior_count)
        } else {
            Vec::new()
        };
        let view = next.view();
        // Individual long messages are chunked transactionally by Journal. Bound
        // ordinary batches as well, including tool output and JSON escaping.
        let mut batch = Vec::new();
        let mut size = 0;
        for row in rows.drain(start..end).chain(tail) {
            let len = row.to_string().len();
            if !batch.is_empty() && (batch.len() == PAGE || size + len > 240 * 1024) {
                ensure!(active(), "expired scope");
                self.ctx
                    .publish(json!({"session":view,"messages":batch}))
                    .await?;
                batch.clear();
                size = 0;
            }
            size += len;
            batch.push(row);
        }
        if !batch.is_empty() || ticket.is_some() || !appended {
            ensure!(active(), "expired scope");
            self.ctx
                .publish(json!({"session":view,"messages":batch}))
                .await?;
        }
        self.ctx
            .save(&format!("antigravity.prefix.{}", item.entry.id), &saved)?;
        *item = next;
        Ok(())
    }
}

#[async_trait::async_trait]
impl Adapter for Desktop {
    fn harnesses(&self) -> &'static [&'static str] {
        &[HARNESS]
    }
    async fn discover(&self) -> Result<()> {
        self.scan().await
    }
    async fn execute(&self, ticket: Ticket) -> Result<Value> {
        if ticket.action()["kind"] == "create"
            && !ticket.idle_wake()
            && ticket.command.get("notification").is_none()
        {
            return self.create(&ticket).await;
        }
        if !matches!(
            ticket.action()["kind"].as_str(),
            Some("open" | "send" | "fetch")
        ) || (ticket.action()["kind"] == "send" && self.ctx.antigravity_input().is_none())
            || (ticket.action()["kind"] == "fetch" && !self.ctx.antigravity_media())
            || ticket.action()["resume"] == true
            || ticket.idle_wake()
            || ticket.command.get("notification").is_some()
        {
            return Ok(ticket.reject("unsupported"));
        }
        let mut sessions = self.sessions.lock().await;
        let target = ticket.target();
        let Some(item) = target["nativeId"]
            .as_str()
            .and_then(|id| sessions.get_mut(id))
            .filter(|i| i.grant.matches(target) && target["runtimeId"] == i.runtime)
        else {
            return Ok(ticket.reject("stale_target"));
        };
        if ticket.action()["kind"] == "send" {
            return self.send(item, &ticket).await;
        }
        if ticket.action()["kind"] == "fetch" {
            return Ok(if self.fetch(item, &ticket).await.is_ok() {
                ticket.receipt("applied")
            } else {
                ticket.reject("file_unavailable")
            });
        }
        Ok(if self.read(item, Some(&ticket)).await.is_ok() {
            if self.ctx.antigravity_input().is_some() {
                let instance = native::instance(&self.ctx.state_dir()).await.ok();
                let _ = self.refresh_input(item, instance).await;
            }
            ticket.receipt("applied")
        } else {
            ticket.reject("history_unavailable")
        })
    }
    async fn snapshots(&self) -> Vec<Value> {
        if self.profile().is_err() {
            return vec![];
        }
        self.sessions
            .lock()
            .await
            .values()
            .filter(|s| self.ctx.allowed(&s.grant))
            .map(Session::view)
            .collect()
    }
    async fn antigravity_projects(&self) -> Vec<Value> {
        self.project_choices().await
    }
    fn presence(&self) -> Vec<Value> {
        vec![]
    }
    fn handover_blocked(&self) -> bool {
        #[cfg(target_os = "linux")]
        return !cli::TURNS.is_empty();
        #[cfg(not(target_os = "linux"))]
        false
    }
    async fn close(&self) {
        self.stop.cancel();
        self.sessions.lock().await.clear();
    }
}
