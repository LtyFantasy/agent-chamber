//! AGENT-CODE-HOOK | Remote Harness §12.9, §12.33–34.
//! Keep the active binding and journal in place for old managers and failed
//! updates. A retained grant alone is never authority to start a worker.
use crate::{
    device::{origin, Device, CREDENTIAL},
    identity::{Identity, Site},
    vault,
};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{fs, path::Path};
use zeroize::Zeroizing;

#[cfg(test)]
mod tests;

/// These states are encrypted, account-scoped and bound to one origin and key.
/// Only a browser-approved enrollment may replace an existing authorization.
#[derive(Serialize, Deserialize)]
struct Record {
    version: u8,
    identity: [u8; 32],
    device: Device,
}
impl Record {
    fn read(site: &Site, name: &str) -> Result<Option<Self>> {
        let record = Self::load(&site.profile, name)?;
        ensure!(
            record
                .as_ref()
                .is_none_or(|r| r.device.server == site.server),
            "misplaced service profile"
        );
        Ok(record)
    }
    fn load(profile: &Path, name: &str) -> Result<Option<Self>> {
        let path = profile.join(name);
        if !path.try_exists()? {
            return Ok(None);
        }
        vault::private(profile, false)?;
        let plain = Zeroizing::new(vault::protect(
            false,
            &vault::read(&path, 2 * 1024 * 1024)?,
        )?);
        let record: Self = serde_json::from_slice(&plain).context("invalid service profile")?;
        record.device.validate()?;
        ensure!(record.version == 1, "incompatible service profile");
        Ok(Some(record))
    }
    fn create(&self, site: &Site, name: &str) -> Result<()> {
        let plain = Zeroizing::new(serde_json::to_vec(self)?);
        vault::atomic(
            &site.profile.join(name),
            &vault::protect(true, &plain)?,
            false,
        )
    }
}

const PENDING: &str = "approved.v1";
const READY: &str = "retired.v1";
const INTERRUPTED: &str = "interrupted enrollment; run pair --reauthorize --server <origin>";

/// A missing active directory must not let a second worker take over while a
/// first one is still running. Use a lock outside the disposable runtime too.
pub fn account_lease(dir: &Path) -> Result<fs::File> {
    let account = Site::account(dir)?;
    let root = account.join("identity");
    // Shells and systemd may disagree even on the effective XDG roots. Keep
    // only the default lock in the same place for this Linux user. Credentials
    // and all runtime data stay in the selected XDG directories.
    #[cfg(target_os = "linux")]
    let root = if dir.parent() == Some(account.as_path()) {
        vault::home()?.join(".local/state/agent-chamber/locks")
    } else {
        root
    };
    vault::private(&root, true)?;
    crate::control::lock(&root, "worker.lock")?
        .context("该用户已有 Connector 正在运行或配对。请先检查原安装的状态。")
}

fn verify_record(site: &Site, record: &Record) -> Result<()> {
    ensure!(
        site.identity(false)?.public() == record.identity,
        "本机身份与保留的授权不匹配，请检查原用户的身份文件。"
    );
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn verify_account(site: &Site, current: &Device) -> Result<()> {
    let saved = Record::read(site, CREDENTIAL)?.context("missing original service profile")?;
    ensure!(saved.device == *current, "conflicting service profile");
    verify_record(site, &saved)
}

/// A retained profile can only supply defaults to a new browser request.
/// Even a valid backup is never published as an executable device binding.
pub fn recovery(dir: &Path, server: Option<&str>, explicit: bool) -> Result<Option<Device>> {
    let server = server.map(origin).transpose()?;
    let base = Site::account(dir)?;
    let profiles = base.join("profiles");
    if !profiles.try_exists()? {
        return Ok(None);
    }
    vault::private(&profiles, false)?;
    let mut selected = None;
    let mut other = false;
    for entry in fs::read_dir(&profiles)? {
        let entry = entry?;
        // Ignore OS metadata such as Finder's .DS_Store. Every potential
        // site directory must still be private and match the sealed origin.
        if !entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            continue;
        }
        let path = entry.path();
        vault::private(&path, false)?;
        if path.join(PENDING).try_exists()? || path.join(READY).try_exists()? {
            if explicit
                && server
                    .as_ref()
                    .is_some_and(|s| Site::at(&base, s).is_ok_and(|site| site.profile == path))
            {
                // Enrollment::resume authenticates the pending record and
                // finishes it locally before making any browser request.
                return Ok(None);
            }
            anyhow::bail!(INTERRUPTED);
        }
        let Some(record) = Record::load(&path, CREDENTIAL)? else {
            continue;
        };
        let site = Site::at(&base, &record.device.server)?;
        ensure!(site.profile == path, "misplaced service profile");
        if server.as_ref().is_some_and(|s| *s != site.server) {
            other = true;
            continue;
        }
        ensure!(
            selected.is_none(),
            "保留了多个站点的授权，请用 --server 指定要恢复的原站点。"
        );
        if !explicit {
            verify_record(&site, &record)?;
        }
        selected = Some(record.device);
    }
    ensure!(
        selected.is_some() || !other,
        "指定站点与保留的授权不符，请核对 --server。"
    );
    Ok(selected)
}

fn active(dir: &Path, site: &Site) -> Result<Option<Device>> {
    if !dir.join(CREDENTIAL).try_exists()? {
        return Ok(None);
    }
    let d = Device::read(dir)?;
    ensure!(d.server == site.server, "different server");
    Ok(Some(d))
}

/// Called only after opening the existing authenticated journal. A migration is
/// additive, including during a trial. Neither the grant nor stream is rotated.
pub fn online(dir: &Path, device: &Device) -> Result<Identity> {
    let site = Site::open(dir, &device.server)?;
    ensure!(!interrupted(&site)?, INTERRUPTED);
    let current = active(dir, &site)?.context("missing binding")?;
    // Foreground run and desktop can override transport for this process.
    ensure!(
        current.stream == device.stream
            && current.endpoint_id == device.endpoint_id
            && current.token == device.token,
        "stale device binding"
    );
    let saved = Record::read(&site, CREDENTIAL)?;
    let key = site.identity(saved.is_none())?;
    if let Some(record) = saved {
        ensure!(
            record.identity == key.public() && record.device == current,
            "conflicting service profile"
        );
    } else {
        Record {
            version: 1,
            identity: key.public(),
            device: current,
        }
        .create(&site, CREDENTIAL)?;
    }
    Ok(key)
}

fn interrupted(site: &Site) -> Result<bool> {
    Ok(site.profile.join(PENDING).try_exists()? || site.profile.join(READY).try_exists()?)
}

/// An interrupted switch can leave the old binding in place after its journal
/// has moved. Do not install a manager that could neither run nor uninstall.
pub fn check_install(dir: &Path, device: &Device) -> Result<()> {
    let site = Site::open(dir, &device.server)?;
    ensure!(!interrupted(&site)?, INTERRUPTED);
    if let Some(record) = Record::read(&site, CREDENTIAL)? {
        ensure!(record.device == *device, "conflicting service profile");
        verify_record(&site, &record)?;
    } else if site.has_identity()? {
        // A migration may precede the first retained record. Validate an
        // existing key now, before starting a detached worker.
        site.identity(false)?;
    }
    ensure!(
        device.has_journal(dir)?,
        "指令日志缺失。请先运行 chamber-connector uninstall，再运行 chamber-connector install，由本人在浏览器确认恢复。"
    );
    Ok(())
}

pub fn revoke(dir: &Path, device: &Device) -> Result<()> {
    let current = Device::read(dir)?;
    if current.stream != device.stream || current.server != device.server {
        return Ok(());
    }
    // Invalidate the worker entry point even when profile cleanup fails. A
    // stale retained record can never recreate a deleted or revoked binding.
    // Resolve a login service's original account before removing the active
    // proof, but invalidate the worker even if resolving that path failed.
    let site = Site::open(dir, &device.server);
    fs::remove_file(dir.join(CREDENTIAL))?;
    let site = site?;
    if Record::read(&site, CREDENTIAL)?.is_some_and(|r| r.device == current) {
        fs::remove_file(site.profile.join(CREDENTIAL))?;
    }
    Ok(())
}

/// The CLI holds both the enrollment and worker locks through activation.
pub struct Enrollment {
    site: Site,
    pub key: Identity,
}
impl Enrollment {
    pub fn open(dir: &Path, server: &str, replace: bool, legacy: bool) -> Result<Self> {
        let site = Site::open(dir, server)?;
        let previous = active(dir, &site)?;
        let saved = Record::read(&site, CREDENTIAL)?;
        ensure!(
            !legacy || !replace && saved.is_none(),
            "use browser authorization to recover a device"
        );
        ensure!(replace || previous.is_none(), "already paired");
        let ready = site.profile.join(READY).try_exists()?;
        if let (Some(d), Some(r), false) = (&previous, &saved, ready) {
            ensure!(*d == r.device, "conflicting service profile");
        }
        let pending = site.profile.join(PENDING).try_exists()? || ready;
        ensure!(replace || !pending, INTERRUPTED);
        // Only an explicit reauthorization can replace a lost identity. A
        // routine install must never create a new key over an existing record.
        let key = site.identity(!pending && (saved.is_none() || replace))?;
        if let Some(saved) = saved {
            ensure!(
                replace || key.public() == saved.identity,
                "conflicting device identity"
            );
        }
        Ok(Self { site, key })
    }

    /// Persist a claimed token before moving anything. A retry after a file
    /// lock or crash finishes locally, without consuming another approval.
    pub fn commit(&self, dir: &Path, d: &mut Device, endpoint: &str, token: &str) -> Result<()> {
        d.accept(endpoint, token)?;
        ensure!(d.server == self.site.server, "different server");
        Record {
            version: 1,
            identity: self.key.public(),
            device: d.clone(),
        }
        .create(&self.site, PENDING)?;
        ensure!(
            self.resume(dir).context(INTERRUPTED)?.is_some(),
            INTERRUPTED
        );
        Ok(())
    }

    pub fn resume(&self, dir: &Path) -> Result<Option<Device>> {
        let site = &self.site;
        if let Some(next) = Record::read(site, PENDING)? {
            ensure!(
                next.identity == self.key.public() && !site.profile.join(READY).try_exists()?,
                "conflicting enrollment"
            );
            let previous = active(dir, site)?;
            let retired = dir.join("retired").join(&next.device.stream);
            let mut endpoints = vec![next.device.endpoint_id.clone()];
            if let Some(old) = previous.or(Record::read(site, CREDENTIAL)?.map(|r| r.device)) {
                ensure!(old.stream != next.device.stream, "repeated stream");
                if old.endpoint_id != next.device.endpoint_id {
                    endpoints.push(old.endpoint_id);
                }
            }
            // Move all SQLite sidecars before the old binding. This phase can
            // be resumed even if only some files reached the archive.
            for id in endpoints {
                for suffix in ["", "-journal", "-wal", "-shm"] {
                    archive(dir, &retired, &format!("{id}.sqlite{suffix}"))?;
                }
            }
            archive(dir, &retired, CREDENTIAL)?;
            transition(site, PENDING, READY)?;
        }

        let Some(next) = Record::read(site, READY)? else {
            return Ok(None);
        };
        ensure!(
            next.identity == self.key.public(),
            "different device identity"
        );
        let d = &next.device;
        let existing = active(dir, site)?;
        ensure!(
            existing.as_ref().is_none_or(|current| current == d),
            "binding changed"
        );
        let name = format!("{}.sqlite", d.endpoint_id);
        let destination = dir.join(&name);
        if !destination.try_exists()? {
            ensure!(existing.is_none(), "missing active journal");
            // Never leave a half-initialized journal at the active name.
            let staging = tempfile::tempdir_in(dir)?;
            drop(d.journal(staging.path(), true)?);
            fs::rename(staging.path().join(name), destination)?;
        }
        drop(d.journal(dir, false)?);
        if existing.is_none() {
            d.publish(dir)?;
        }
        transition(site, READY, CREDENTIAL)?;
        Ok(Some(next.device))
    }
}

fn transition(site: &Site, from: &str, to: &str) -> Result<()> {
    fs::rename(site.profile.join(from), site.profile.join(to))?;
    #[cfg(unix)]
    fs::File::open(&site.profile)?.sync_all()?;
    Ok(())
}

fn archive(dir: &Path, retired: &Path, name: &str) -> Result<()> {
    let path = dir.join(name);
    match path.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        other => ensure!(other?.is_file(), "unsafe device archive source"),
    }
    vault::private(retired, true)?;
    let target = retired.join(name);
    ensure!(
        matches!(target.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound),
        "device archive already occupied"
    );
    Ok(fs::rename(path, target)?)
}
