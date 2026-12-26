//! No tests in this module run with a real user's OS paths or Unix vault key.
use super::*;
use crate::{adapter::uid, device::Codex};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::path::PathBuf;

const SERVER: &str = "https://one.example";
fn fixture(name: &str, check: fn(&Path) -> Result<()>) -> Result<()> {
    if let Ok(marker) = std::env::var("RH25_FIXTURE") {
        let home = vault::home()?;
        let dir = vault::state_dir()?;
        ensure!(
            home.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("rh25-")
                && dir.starts_with(&home)
                && fs::read_to_string(home.join(".fixture"))? == marker
                && std::env::var_os("XDG_CONFIG_HOME").unwrap() == home.join(".config")
        );
        vault::private(&dir, true)?;
        return check(&dir);
    }
    let temp = tempfile::Builder::new().prefix("rh25-").tempdir()?;
    let home = dunce::canonicalize(temp.path())?;
    let marker = uid();
    fs::write(home.join(".fixture"), &marker)?;
    let result = std::process::Command::new(std::env::current_exe()?)
        .args(["--exact", &format!("profile::tests::{name}"), "--nocapture"])
        .current_dir(&home)
        .env("RH25_FIXTURE", marker)
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("LOCALAPPDATA", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .env("XDG_STATE_HOME", home.join(".local/state"))
        .env_remove("CODEX_HOME")
        .env_remove("KIMI_CODE_HOME")
        .output()?;
    let output = String::from_utf8_lossy(&result.stdout);
    ensure!(
        result.status.success() && output.contains("1 passed"),
        "isolated fixture: {output} {}",
        String::from_utf8_lossy(&result.stderr)
    );
    Ok(())
}
fn device() -> Result<Device> {
    Device::prepare(SERVER, &[], &[], Codex::Auto)
}
fn secret(dir: &Path, server: &str) -> PathBuf {
    dir.parent().unwrap().join("identity").join(format!(
        "{}.v1",
        hex::encode(Sha256::digest(server.as_bytes()))
    ))
}

#[test]
fn origin_and_profile_isolation() -> Result<()> {
    fixture("origin_and_profile_isolation", |dir| {
        let custom = dir.join("other");
        vault::private(&custom, true)?;
        let isolated = Site::open(&custom, SERVER)?.identity(true)?.public();
        ensure!(!secret(dir, SERVER).exists());
        let site = Site::open(dir, SERVER)?;
        let key = site.identity(true)?;
        ensure!(key.public() != isolated);
        ensure!(
            Site::open(dir, "HTTPS://ONE.example:443/")?
                .identity(false)?
                .public()
                == key.public()
        );
        let other = Site::open(dir, "https://one.example:8443")?;
        ensure!(other.identity(true)?.public() != key.public());
        let a = secret(dir, SERVER);
        let b = secret(dir, &other.server);
        vault::atomic(&b, &fs::read(&a)?, true)?;
        ensure!(other.identity(true).is_err());
        vault::atomic(&b, b"damaged", true)?;
        ensure!(other.identity(true).is_err() && fs::read(&b)? == b"damaged");
        ensure!(site.identity(false)?.public() == key.public());
        ensure!(key.connect(&uid(), "fake")?["X-Chamber-Proof"].is_sensitive());
        Ok(())
    })
}

#[test]
fn upgrade_reinstall_and_revoke() -> Result<()> {
    fixture("upgrade_reinstall_and_revoke", |dir| {
        // An original Rust installation, prior to identity/profile registration.
        let mut d = device()?;
        d.accept(&uid(), "legacy")?;
        d.journal(dir, true)?.save("probe", &json!("survives"))?;
        d.publish(dir)?;
        let original = fs::read(dir.join(CREDENTIAL))?;
        let key = online(dir, &d)?.public();
        let site = Site::open(dir, SERVER)?;
        ensure!(Record::read(&site, CREDENTIAL)?.unwrap().device == d);
        ensure!(fs::read(dir.join(CREDENTIAL))? == original);
        ensure!(d.journal(dir, false)?.load("probe")? == Some(json!("survives")));
        let mut foreground = Device::read(dir)?;
        foreground.transport = Codex::Desktop;
        ensure!(online(dir, &foreground)?.public() == key);
        let other = Site::open(dir, "https://two.example")?;
        vault::atomic(
            &other.profile.join(CREDENTIAL),
            &fs::read(site.profile.join(CREDENTIAL))?,
            false,
        )?;
        ensure!(Record::read(&other, CREDENTIAL).is_err());
        let saved = fs::read(site.profile.join(CREDENTIAL))?;
        let last = dir.join("last.sealed");
        let mut state = json!({"event":"unauthorized","endpointId":d.endpoint_id});
        crate::control::save(&last, &state)?;
        ensure!(!crate::manager::rejected(dir, &d)?);
        state["rejectedStream"] = json!(d.stream);
        crate::control::save(&last, &state)?;
        ensure!(crate::manager::rejected(dir, &d)?);
        let mut replacement = d.clone();
        replacement.stream = uid();
        ensure!(!crate::manager::rejected(dir, &replacement)?);
        state["event"] = json!("disconnected");
        crate::control::save(&last, &state)?;
        ensure!(!crate::manager::rejected(dir, &d)?);
        vault::atomic(&site.profile.join(CREDENTIAL), b"broken", true)?;
        ensure!(online(dir, &d).is_err());
        vault::atomic(&site.profile.join(CREDENTIAL), &saved, true)?;
        d.revoke(dir)?;
        ensure!(!site.profile.join(CREDENTIAL).exists() && !dir.join(CREDENTIAL).exists());
        ensure!(site.identity(false)?.public() == key);
        // A crash or downgrade could leave a stale copy. Never boot it.
        vault::atomic(&site.profile.join(CREDENTIAL), &saved, false)?;
        ensure!(online(dir, &d).is_err() && Device::read(dir).is_err());
        ensure!(Enrollment::open(dir, SERVER, false, true).is_err());
        Ok(())
    })
}

#[test]
fn rebuilding_runtime_requires_browser_and_new_stream() -> Result<()> {
    fixture(
        "rebuilding_runtime_requires_browser_and_new_stream",
        |dir| {
            let first = Enrollment::open(dir, SERVER, false, false)?;
            let mut original = device()?;
            first.commit(dir, &mut original, &uid(), "old")?;
            let key = online(dir, &original)?.public();
            let lease = account_lease(dir)?;
            fs::rename(dir, dir.with_file_name("previous-installation"))?;
            vault::private(dir, true)?;
            ensure!(account_lease(dir).is_err());
            let custom = dir.join("independent");
            vault::private(&custom, true)?;
            let _other = account_lease(&custom)?;
            ensure!(recovery(&custom, None, false)?.is_none());
            drop(lease);
            let _new_lease = account_lease(dir)?;
            ensure!(recovery(dir, None, false)? == Some(original.clone()));
            ensure!(recovery(dir, Some("https://two.example"), false).is_err());
            ensure!(recovery(dir, Some("https://two.example"), true).is_err());
            let recovered = Enrollment::open(dir, SERVER, false, false)?;
            ensure!(recovered.key.public() == key && recovered.resume(dir)?.is_none());
            ensure!(Device::read(dir).is_err() && original.journal(dir, false).is_err());
            let mut new = device()?;
            recovered.commit(dir, &mut new, &original.endpoint_id, "fresh")?;
            ensure!(online(dir, &new)?.public() == key && new.stream != original.stream);
            ensure!(new.journal(dir, false)?.high == 0);
            ensure!(original.journal(dir, false).is_err());
            original.revoke(dir)?;
            ensure!(Device::read(dir)? == new);
            fs::remove_file(secret(dir, SERVER))?;
            ensure!(online(dir, &new).is_err());
            ensure!(check_install(dir, &new).is_err());
            ensure!(recovery(dir, None, false).is_err());
            ensure!(recovery(dir, Some(SERVER), true)? == Some(new.clone()));
            ensure!(Enrollment::open(dir, SERVER, false, false).is_err());
            ensure!(!secret(dir, SERVER).exists());
            let replacement = Enrollment::open(dir, SERVER, true, false)?;
            ensure!(replacement.key.public() != key && Device::read(dir)? == new);
            Ok(())
        },
    )
}

#[test]
fn recovery_keeps_scope_and_site_but_discards_old_commands() -> Result<()> {
    fixture(
        "recovery_keeps_scope_and_site_but_discards_old_commands",
        |dir| {
            let cwd = vault::home()?.join("workspace");
            vault::private(&cwd, true)?;
            let names = vec!["kimi-web".to_string(), "claude-code".to_string()];
            let paths = vec![cwd.clone()];
            let mut original = Device::prepare(SERVER, &paths, &names, Codex::Auto)?;
            original.web = "https://web.example".to_owned();
            let first = Enrollment::open(dir, SERVER, false, false)?;
            first.commit(dir, &mut original, &uid(), "old")?;
            let db = dir.join(format!("{}.sqlite", original.endpoint_id));
            original.journal(dir, false)?.save("probe", &json!("old"))?;
            fs::remove_file(&db)?;
            ensure!(!original.has_journal(dir)? && check_install(dir, &original).is_err());
            let saved = recovery(dir, Some("HTTPS://ONE.example:443/"), false)?.unwrap();
            let mut request = saved.recovery_request()?;
            ensure!(request.token.is_empty() && request.endpoint_id.is_empty());
            ensure!(request.key != original.key && request.stream != original.stream);
            ensure!(request.web == original.web && request.server == original.server);
            ensure!(request.matches_selection(&paths, &names)? && request.grants.len() == 2);
            ensure!(!request.matches_selection(&[], &["codex".to_string()])?);
            ensure!(Device::read(dir)? == original && !db.exists());
            fs::create_dir(&db)?;
            ensure!(original.has_journal(dir).is_err());
            fs::remove_dir(&db)?;
            let approval = Enrollment::open(dir, SERVER, true, false)?;
            ensure!(approval.key.public() == first.key.public());
            approval.commit(dir, &mut request, &original.endpoint_id, "new")?;
            ensure!(request.journal(dir, false)?.load("probe")?.is_none());
            ensure!(original.journal(dir, false).is_err());
            let other = Site::open(dir, "https://other.example")?;
            let mut second = request.clone();
            second.server = other.server.clone();
            Record {
                version: 1,
                identity: other.identity(true)?.public(),
                device: second,
            }
            .create(&other, CREDENTIAL)?;
            ensure!(recovery(dir, None, false).is_err());
            ensure!(recovery(dir, Some(SERVER), false)? == Some(request.clone()));
            let old = secret(dir, SERVER);
            vault::atomic(&old, b"broken", true)?;
            ensure!(check_install(dir, &request).is_err());
            ensure!(recovery(dir, Some(SERVER), false).is_err());
            ensure!(fs::read(&old)? == b"broken");
            fs::rename(&cwd, cwd.with_file_name("changed"))?;
            ensure!(saved.recovery_request().is_err());
            Ok(())
        },
    )
}

#[cfg(target_os = "linux")]
#[test]
fn login_resolves_original_xdg_account_only_with_matching_binding() -> Result<()> {
    fixture(
        "login_resolves_original_xdg_account_only_with_matching_binding",
        |default_dir| {
            let base = vault::home()?.join("shell-state/agent-chamber");
            let dir = base.join("remote-connector");
            vault::private(&dir, true)?;
            let site = Site::at(&base, SERVER)?;
            vault::private(&base.join("identity"), true)?;
            vault::private(&site.profile, true)?;
            let mut d = device()?;
            d.accept(&uid(), "original")?;
            d.publish(&dir)?;
            ensure!(Site::account(&dir).is_err());
            let key = site.identity(true)?.public();
            Record {
                version: 1,
                identity: key,
                device: d.clone(),
            }
            .create(&site, CREDENTIAL)?;
            ensure!(Site::account(&dir)? == base);
            // The two default paths still correspond to one Linux account.
            let default_lease = account_lease(default_dir)?;
            ensure!(account_lease(&dir).is_err());
            drop(default_lease);
            let _lease = account_lease(&dir)?;
            ensure!(!dir.join("account").exists());
            revoke(&dir, &d)?;
            ensure!(!site.profile.join(CREDENTIAL).exists());
            Ok(())
        },
    )
}

#[test]
fn same_endpoint_interrupted_switch_and_archive() -> Result<()> {
    fixture("same_endpoint_interrupted_switch_and_archive", |dir| {
        let mut old = device()?;
        let endpoint = uid();
        let first = Enrollment::open(dir, SERVER, false, false)?;
        first.commit(dir, &mut old, &endpoint, "old")?;
        old.journal(dir, false)?.save("probe", &json!("old"))?;
        let db = format!("{endpoint}.sqlite");
        let bytes = fs::read(dir.join(&db))?;
        let saved = fs::read(dir.join(CREDENTIAL))?;
        let wal = dir.join(format!("{db}-wal"));
        fs::create_dir(&wal)?; // Stranded file after approval. Do not overwrite it.
        ensure!(Enrollment::open(dir, "https://two.example", true, false).is_err());
        ensure!(Enrollment::open(dir, SERVER, false, false).is_err());
        let next = Enrollment::open(dir, SERVER, true, false)?;
        ensure!(next.key.public() == first.key.public());
        let mut new = device()?;
        ensure!(next.commit(dir, &mut new, &endpoint, "fresh").is_err());
        ensure!(online(dir, &old).is_err());
        ensure!(check_install(dir, &old).is_err());
        ensure!(recovery(dir, Some(SERVER), false).is_err());
        ensure!(recovery(dir, Some(SERVER), true)?.is_none());
        ensure!(Record::read(&next.site, PENDING)?.unwrap().device == new);
        fs::remove_dir(&wal)?;
        for suffix in ["-wal", "-shm"] {
            fs::write(dir.join(format!("{db}{suffix}")), b"sidecar")?;
        }
        let retry = Enrollment::open(dir, SERVER, true, false)?;
        ensure!(retry.resume(dir)? == Some(new.clone()));
        check_install(dir, &new)?;
        ensure!(retry.resume(dir)?.is_none());
        let archive = dir.join("retired").join(&new.stream);
        ensure!(
            fs::read(archive.join(&db))? == bytes && fs::read(archive.join(CREDENTIAL))? == saved
        );
        for suffix in ["-wal", "-shm"] {
            ensure!(fs::read(archive.join(format!("{db}{suffix}")))? == b"sidecar");
            ensure!(!dir.join(format!("{db}{suffix}")).exists());
        }
        ensure!(new.journal(dir, false)?.load("probe")?.is_none());
        ensure!(old.journal(dir, false).is_err() && online(dir, &old).is_err());
        ensure!(online(dir, &new)?.public() == first.key.public());
        Ok(())
    })
}
