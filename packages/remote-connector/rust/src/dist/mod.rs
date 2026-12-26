//! =============================================================================
//! AGENT-CODE-HOOK | 修改本文件前必读
//! =============================================================================
//! [功能概念] Remote Connector · per-account installation and signed upgrades
//! [代码职责] Pin a site, endpoint, manager and Ed25519 issuer at installation.
//!   Stage a verified image before activating it for one specific launch.
//! [权威文档] Agent Chamber DocSpace /docs/integrations/oss-dual-repo.md §13–15,
//!   /plans/remote-harness-sessions-prototype.md §12.22, §12.24, §12.26, §12.28.
//! [关键不变量] The manager is never replaced. Rollback changes only the binary.
//!   The worker owns lease/idle gates and calls healthy only after readiness.
//! [修改检查]
//!   □ 已读权威文档，确认修改符合设计意图
//!   □ 已核对关键不变量与关联代码的影响面
//!   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
//!   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
//! =============================================================================
mod release;
mod startup;
mod store;

use crate::vault;
use anyhow::{anyhow, bail, ensure, Context, Result};
pub(crate) use release::version;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
pub use startup::startup;
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};
use store::{Image, Store};
use uuid::Uuid;

pub const VERSION: &str = match option_env!("RH_CONNECTOR_VERSION") {
    Some(v) => v,
    None => env!("CARGO_PKG_VERSION"),
};
const PUBLISHER: Option<&str> = option_env!("RH_CONNECTOR_PUBLIC_KEY");

/// Only a managed worker may opt in. Validate the actual executable's build
/// against the enrollment before advertising a channel or verifying a trial.
pub(crate) fn update_channel(dir: &Path) -> Result<Option<&'static str>> {
    let ch = Store::snapshot(dir)?;
    ensure!(
        !ch.removing && ch.public_key.as_deref() == publisher()? && ch.active.version == VERSION,
        "inactive worker release"
    );
    Ok(if ch.public_key.is_some() {
        Some(release::target()?.1)
    } else {
        None
    })
}

/// No signed channel in an unpackaged developer build. A partial release
/// configuration must fail before the account consents to automatic updates.
fn publisher() -> Result<Option<&'static str>> {
    release::version(VERSION)?;
    if let Some(key) = PUBLISHER {
        ensure!(
            option_env!("RH_CONNECTOR_VERSION").is_some(),
            "missing release version"
        );
        release::key(key)?;
    }
    Ok(PUBLISHER)
}

#[derive(Clone, Serialize, Deserialize)]
struct Trial {
    launch: String,
    previous: Image,
}

#[derive(Serialize, Deserialize)]
struct Channel {
    installation: String,
    endpoint: String,
    origin: String,
    /// A split deployment serves packages from its web origin, not the API.
    web: String,
    public_key: Option<String>,
    manager: Image,
    active: Image,
    pending: Option<Image>,
    trial: Option<Trial>,
    previous: Option<Image>,
    blocked: Option<String>,
    checked: Option<i64>,
    available: Option<String>,
    phase: String,
    /// A completed HTTP request may belong to a superseded process.
    generation: String,
    /// Images in use by a surviving Desktop Host are cleaned only after release.
    retired: Vec<Image>,
    removing: bool,
}
impl Channel {
    fn validate(&self) -> Result<()> {
        ensure!(
            valid_id(&self.installation)
                && valid_id(&self.endpoint)
                && release::origin(&self.origin)? == self.origin
                && release::origin(&self.web)? == self.web,
            "invalid release binding"
        );
        if let Some(key) = &self.public_key {
            release::key(key)?;
        }
        for i in self.images().chain(self.retired.iter()) {
            i.validate()?
        }
        if let Some(t) = &self.trial {
            ensure!(
                valid_id(&t.launch) && self.pending.is_none(),
                "invalid trial"
            )
        }
        if let Some(v) = &self.blocked {
            release::version(v)?;
        }
        Ok(())
    }
    fn images(&self) -> impl Iterator<Item = &Image> {
        [&self.manager, &self.active]
            .into_iter()
            .chain(&self.pending)
            .chain(&self.previous)
            .chain(self.trial.as_ref().map(|t| &t.previous))
    }
    fn summary(&self) -> Value {
        let phase = if self.trial.is_some() {
            "verifying"
        } else if self.pending.is_some() {
            "waitingForIdle"
        } else {
            &self.phase
        };
        let mut v = json!({"version":self.active.version,"phase":phase,"check":self.phase});
        if let Some(i) = &self.pending {
            v["pending"] = json!(i.version)
        }
        if let Some(t) = &self.trial {
            v["launch"] = json!(t.launch)
        }
        if let Some(blocked) = &self.blocked {
            v["blocked"] = json!(blocked)
        }
        if let Some(value) = &self.available {
            v["available"] = json!(value)
        }
        if let Some(time) = self.checked {
            v["checkedAt"] = json!(time)
        }
        if self.removing {
            v["cleanupPending"] = json!(true)
        }
        v
    }
    fn device(&self, server: &str, endpoint: &str) -> Result<()> {
        ensure!(
            self.endpoint == endpoint && self.origin == release::origin(server)?,
            "different device or site"
        );
        Ok(())
    }
    fn retire(&mut self, i: Option<Image>) {
        if let Some(i) = i {
            if !self.images().any(|image| image.sha256 == i.sha256) && !self.retired.contains(&i) {
                self.retired.push(i)
            }
        }
    }
    fn change(&mut self, phase: &str) {
        self.phase = phase.into();
        self.generation = Uuid::new_v4().to_string();
        self.available = None;
    }
    fn report(&mut self, phase: &str, available: Option<&str>) {
        // A routine probe of the blocked image must not erase evidence of
        // rollback. A newer authenticated offer may supersede this result.
        let blocked_failure = self.blocked.is_some()
            && self.available.is_none()
            && matches!(self.phase.as_str(), "rolledBack" | "rejected");
        if !blocked_failure || available.is_some() {
            self.phase = phase.into();
            self.available = available.map(str::to_owned);
        }
        self.checked = Some(chrono::Utc::now().timestamp_millis());
    }
    /// CLI callers need the result of this particular probe, even when the
    /// durable installation phase remains rolledBack.
    fn checked(&self, result: &str) -> Value {
        let mut view = self.summary();
        view["check"] = json!(result);
        view
    }
    fn decision(&self, image: &Image) -> Result<&'static str> {
        let mut floor = release::version(&self.manager.version)?;
        for v in [
            Some(self.active.version.as_str()),
            self.pending.as_ref().map(|i| i.version.as_str()),
            self.blocked.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            floor = floor.max(release::version(v)?)
        }
        let offered = release::version(&image.version)?;
        if offered > floor {
            return Ok("available");
        }
        if offered < floor
            || self.blocked.as_ref() == Some(&image.version)
            || self
                .images()
                .any(|i| i.version == image.version && i.sha256 != image.sha256)
        {
            return Ok("rejected");
        }
        Ok(if self.pending.is_some() {
            "staged"
        } else {
            "current"
        })
    }
}
fn valid_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|u| u.to_string() == id)
}

/// The CLI supplies its own executable, never a package path from a manifest.
pub fn install(dir: &Path, exe: &Path, server: &str, endpoint: &str) -> Result<PathBuf> {
    install_from(dir, exe, server, endpoint, None)
}

/// A web origin can be selected explicitly during enrollment. Subsequent
/// checks always use the authenticated enrollment, independent of CLI flags.
pub fn install_from(
    dir: &Path,
    exe: &Path,
    server: &str,
    endpoint: &str,
    web: Option<&str>,
) -> Result<PathBuf> {
    ensure!(
        dunce::canonicalize(std::env::current_exe()?)? == dunce::canonicalize(exe)?,
        "install requires current executable"
    );
    enroll(dir, exe, server, endpoint, web, VERSION, publisher()?)
}
fn enroll(
    dir: &Path,
    exe: &Path,
    server: &str,
    endpoint: &str,
    web: Option<&str>,
    version: &str,
    key: Option<&str>,
) -> Result<PathBuf> {
    release::target()?;
    release::version(version)?;
    ensure!(valid_id(endpoint), "invalid endpoint");
    let origin = release::origin(server)?;
    let web = web.map(release::origin).transpose()?;
    if let Some(key) = key {
        release::key(key)?;
    }
    let store = Store::lock(dir, true)?;
    if store.exists()? {
        let ch = store.load()?;
        ch.device(server, endpoint)?;
        ensure!(
            !ch.removing
                && ch.public_key.as_deref() == key
                && web.as_ref().is_none_or(|w| *w == ch.web),
            "different or inactive release channel"
        );
        return store.verify(&ch, &ch.manager);
    }
    let manager = Image {
        version: version.into(),
        sha256: store::digest(exe, false)?,
    };
    let ch = Channel {
        installation: Uuid::new_v4().to_string(),
        endpoint: endpoint.into(),
        web: web.unwrap_or_else(|| origin.clone()),
        origin,
        public_key: key.map(str::to_owned),
        active: manager.clone(),
        manager,
        pending: None,
        trial: None,
        previous: None,
        blocked: None,
        checked: None,
        available: None,
        phase: "idle".into(),
        generation: Uuid::new_v4().to_string(),
        retired: Vec::new(),
        removing: false,
    };
    store.copy_manager(exe, &ch)?;
    let file = store.verify(&ch, &ch.manager)?;
    store.save(&ch)?;
    Ok(file)
}

pub fn installation_id(dir: &Path) -> Result<String> {
    Ok(Store::lock(dir, false)?.load()?.installation)
}
pub fn assert_device(dir: &Path, server: &str, endpoint: &str) -> Result<()> {
    Store::lock(dir, false)?.load()?.device(server, endpoint)
}
pub fn status(dir: &Path) -> Result<Value> {
    Ok(Store::lock(dir, false)?.load()?.summary())
}
/// For reporting only. Decisions about activation and rollback still read
/// under the release lock and validate the selected image before use.
pub(crate) fn report(dir: &Path) -> Result<(String, Value)> {
    let channel = Store::snapshot(dir)?;
    let summary = channel.summary();
    Ok((channel.installation, summary))
}

/// Only authenticated local versions can suppress a new check permanently.
/// No hint is written to the installation record or used for activation.
pub(crate) fn update_floor(summary: &Value) -> [u64; 3] {
    ["version", "pending", "blocked"]
        .into_iter()
        .filter_map(|key| version(summary[key].as_str()?).ok())
        .max()
        .unwrap_or_default()
}

/// Only these three fields may cross a device lease. In particular, launch
/// tokens, installation IDs, paths and raw update errors stay on the device.
pub(crate) fn connector_update(summary: &Value) -> Value {
    let active = &summary["version"];
    let running = active.as_str().and_then(|v| version(v).ok());
    let newer = |k: &str| summary[k].as_str().filter(|s| version(s).ok() > running);
    let blocked = newer("blocked");
    let offered = newer("available");
    let (phase, target) = if summary["launch"].is_string() {
        ("verifying", active.as_str())
    } else if let Some(pending) = newer("pending") {
        ("waitingForIdle", Some(pending))
    } else if blocked.is_some() && offered.is_none() {
        (
            if summary["phase"] == "rejected" {
                "failed"
            } else {
                "rolledBack"
            },
            blocked,
        )
    } else {
        match summary["phase"].as_str() {
            Some("downloading") => ("downloading", offered),
            Some("checking" | "available") => ("checking", offered),
            Some("rejected") => ("failed", offered),
            Some("unavailable") => ("retrying", offered),
            Some("applied" | "current" | "idle") => ("current", None),
            _ => ("retrying", None),
        }
    };
    let mut result = json!({"version":active,"phase":phase});
    if let Some(v) = target {
        result["target"] = json!(v);
    }
    result
}
pub fn manager(dir: &Path) -> Result<PathBuf> {
    let store = Store::lock(dir, false)?;
    let ch = store.load()?;
    store.verify(&ch, &ch.manager)
}
pub fn active(dir: &Path) -> Result<PathBuf> {
    let store = Store::lock(dir, false)?;
    let ch = store.load()?;
    ensure!(!ch.removing, "uninstall in progress");
    store.verify(&ch, &ch.active)
}

/// The worker calls this on revocation/stop even if the actual transfer runs
/// in a different process. Losing the download race cannot enable an upgrade.
pub fn interrupt(dir: &Path) -> Result<()> {
    let store = Store::lock(dir, false)?;
    let mut ch = store.load()?;
    ch.generation = Uuid::new_v4().to_string();
    if matches!(ch.phase.as_str(), "checking" | "downloading") {
        ch.phase = "idle".into();
        ch.available = None;
    }
    store.save(&ch)
}

pub async fn check(dir: &Path, server: &str, check_only: bool) -> Result<Value> {
    check_with_progress(dir, server, check_only, |_| {}).await
}
/// The CLI and managed worker share the exact same signed transfer. Progress
/// observes committed local snapshots and cannot influence package selection.
pub(crate) async fn check_with_progress(
    dir: &Path,
    server: &str,
    check_only: bool,
    progress: impl Fn(&Value),
) -> Result<Value> {
    let key = publisher()?.context("no publisher in this build")?;
    transfer(dir, server, check_only, key, progress).await
}
async fn transfer(
    dir: &Path,
    server: &str,
    check_only: bool,
    key: &str,
    progress: impl Fn(&Value),
) -> Result<Value> {
    let _downloading = store::transfer_lock(dir)?;
    let origin = release::origin(server)?;
    let (installation, generation, web) = {
        let store = Store::lock(dir, false)?;
        let mut ch = store.load()?;
        ensure!(
            !ch.removing
                && ch.origin == origin
                && ch.trial.is_none()
                && ch.public_key.as_deref() == Some(key),
            "inactive update channel"
        );
        ch.report("checking", None);
        store.save(&ch)?;
        progress(&ch.summary());
        (ch.installation, ch.generation, ch.web)
    };
    // No command lock spans an await. Authenticate the generation again
    // under the lock for each status transition and for final publication.
    let current = || -> Result<(Store, Channel)> {
        let store = Store::lock(dir, false)?;
        let ch = store.load()?;
        ensure!(
            !ch.removing
                && ch.installation == installation
                && ch.generation == generation
                && ch.trial.is_none()
                && ch.public_key.as_deref() == Some(key)
                && ch.origin == origin
                && ch.web == web,
            "stale transfer"
        );
        Ok((store, ch))
    };
    let release = match release::manifest(&web, key).await {
        Ok(r) => r,
        Err(error) => {
            let (store, mut ch) = current()?;
            // Preserve the original CLI contract for a manifest that cannot
            // be authenticated. Distinguish bad signatures from lost network.
            ch.report(
                if release::unavailable(&error) {
                    "unavailable"
                } else {
                    "rejected"
                },
                None,
            );
            store.save(&ch)?;
            return Ok(ch.checked("unavailable"));
        }
    };
    let image = release.image();
    let bin = {
        let (store, mut ch) = current()?;
        let decision = ch.decision(&image)?;
        if decision != "available" || check_only {
            // Old signed catalogs can be seen during a rollout. Refusing a
            // downgrade is normal and must not trigger a failure notification.
            let stale = version(&image.version)? < version(&ch.active.version)?;
            ch.report(
                if stale { "current" } else { decision },
                (decision == "available").then_some(image.version.as_str()),
            );
            store.save(&ch)?;
            return Ok(ch.checked(decision));
        }
        ch.report("downloading", Some(&image.version));
        store.save(&ch)?;
        progress(&ch.summary());
        store.path(&ch, &image)?
    };
    let staged = release::download(&web, &release, &bin).await;
    let (store, mut ch) = current()?;
    ensure!(ch.decision(&image)? == "available", "superseded release");
    let created = match staged.and_then(|temp| store.publish(temp, &ch, &image)) {
        Ok(created) => created,
        Err(error) => {
            ch.report(
                if release::unavailable(&error) {
                    "unavailable"
                } else {
                    "rejected"
                },
                Some(&image.version),
            );
            store.save(&ch)?;
            return Ok(ch.summary());
        }
    };
    let obsolete = ch.pending.replace(image.clone());
    ch.retire(obsolete);
    ch.change("staged");
    ch.report("staged", Some(&image.version));
    if let Err(e) = store.save(&ch) {
        if created {
            let _ = store.delete(&ch, &image);
        }
        return Err(e);
    }
    store.collect(&mut ch);
    Ok(ch.summary())
}

/// Only the manager can start a trial, after handover gates have passed.
pub fn activate(dir: &Path, launch: &str) -> Result<PathBuf> {
    ensure!(valid_id(launch), "invalid launch");
    let store = Store::lock(dir, false)?;
    let mut ch = store.load()?;
    ensure!(
        !ch.removing && ch.trial.is_none(),
        "trial still in progress"
    );
    // A fresh install runs the manager image as its initial worker.
    // Identical digests resolve to the same immutable path in Store::path.
    if ch.manager.sha256 != ch.active.sha256 {
        store.verify(&ch, &ch.manager)?;
    }
    let current = store.verify(&ch, &ch.active)?;
    let Some(candidate) = ch.pending.take() else {
        return Ok(current);
    };
    let Ok(exe) = store.verify(&ch, &candidate) else {
        ch.blocked = Some(candidate.version.clone());
        ch.change("rejected");
        ch.retire(Some(candidate));
        store.save(&ch)?;
        return Ok(current);
    };
    ch.trial = Some(Trial {
        launch: launch.into(),
        previous: std::mem::replace(&mut ch.active, candidate),
    });
    ch.change("staged");
    store.save(&ch)?;
    Ok(exe)
}

/// Readiness is supplied by the live worker after both cloud and any inherited
/// Desktop Bridge have been verified. A stale launch cannot settle a newer trial.
pub fn healthy(dir: &Path, launch: &str) -> Result<()> {
    settle(dir, launch, true, false)
}
/// retry is reserved for a user pause. An actual failed launch blocks this
/// version permanently, even if it is offered under a different digest.
pub fn rollback(dir: &Path, launch: &str, retry: bool) -> Result<()> {
    settle(dir, launch, false, retry)
}
fn settle(dir: &Path, launch: &str, healthy: bool, retry: bool) -> Result<()> {
    let store = Store::lock(dir, false)?;
    let mut ch = store.load()?;
    ensure!(!ch.removing, "uninstall in progress");
    let Some(trial) = ch.trial.take() else {
        return Ok(());
    };
    ensure!(trial.launch == launch, "stale launch");
    if healthy {
        store.verify(&ch, &ch.active)?;
        let old = ch.previous.replace(trial.previous);
        ch.retire(old);
        // Once a higher build is healthy the active image itself enforces the
        // downgrade floor, including with the original installed manager.
        ch.blocked = None;
        ch.change("applied");
    } else {
        store.verify(&ch, &trial.previous)?;
        let failed = std::mem::replace(&mut ch.active, trial.previous);
        if retry {
            ch.pending = Some(failed);
            ch.change("staged")
        } else {
            ch.blocked = Some(failed.version.clone());
            ch.retire(Some(failed));
            ch.change("rolledBack")
        }
    }
    store.save(&ch)?;
    store.collect(&mut ch);
    Ok(())
}

/// Only delete known, digest-matched images. Keep pairing and event logs.
/// A running Windows executable may need a later retry from the downloaded CLI.
pub fn remove(dir: &Path) -> Result<bool> {
    let store = Store::lock(dir, false)?;
    if !store.exists()? {
        return Ok(true);
    }
    let mut ch = store.load()?;
    ch.removing = true;
    ch.change("idle");
    store.save(&ch)?;
    let mut clean = true;
    for image in ch
        .images()
        .chain(&ch.retired)
        .filter(|i| i.sha256 != ch.manager.sha256)
    {
        if store.delete(&ch, image).is_err() {
            clean = false
        }
    }
    if clean && store.delete(&ch, &ch.manager).is_ok() {
        store.clear()?;
        return Ok(true);
    }
    Ok(false)
}

/// Wall-clock deadlines survive sleep. Only the worker owns this timer. It
/// waits for the preceding transfer to finish before arming another deadline.
pub struct UpdateClock {
    due: SystemTime,
    started: Option<SystemTime>,
    earliest_hint: SystemTime,
}
impl Default for UpdateClock {
    fn default() -> Self {
        Self::new()
    }
}
impl UpdateClock {
    pub fn new() -> Self {
        Self {
            due: SystemTime::now() + Duration::from_secs(15),
            started: None,
            earliest_hint: SystemTime::now(),
        }
    }
    pub fn due(&mut self) -> bool {
        let now = SystemTime::now();
        if self.started.is_some() || now < self.due {
            return false;
        }
        self.started = Some(now);
        true
    }
    /// A server hint can only bring forward the next local check. Even a
    /// stream of distinct versions cannot force repeated network transfers.
    pub(crate) fn hint(&mut self) {
        self.due = self.due.min(self.earliest_hint);
    }
    pub fn next(&self) -> Duration {
        if self.started.is_some() {
            return Duration::from_secs(1800);
        }
        self.due
            .duration_since(SystemTime::now())
            .unwrap_or_default()
    }
    pub fn finish(&mut self, ok: bool) {
        let now = SystemTime::now();
        let started = self.started.take().unwrap_or(now);
        self.earliest_hint = now + Duration::from_secs(30);
        self.due = if ok {
            started + Duration::from_secs(6 * 3600)
        } else {
            now + Duration::from_secs(30 * 60)
        };
    }
}

#[cfg(test)]
mod tests;
