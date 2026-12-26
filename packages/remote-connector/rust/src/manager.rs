//! AGENT-CODE-HOOK | Remote Harness §12.22, §12.24, §12.33–34.
//! Signed manager. Changes workers, never a desktop or native session.
//! All handovers are scoped to a random launch and checked against the live
//! user's installation. No process lookup or kill by a persisted PID.
use crate::{
    adapter::uid,
    control,
    device::{Device, CREDENTIAL},
    dist, vault,
};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};
use tokio::time::{sleep, Instant};
pub fn installed(dir: &Path) -> Result<bool> {
    dir.join("background/release.sealed")
        .try_exists()
        .map_err(Into::into)
}
/// Never infer a lost credential from network errors, another enrollment
/// with the same device ID, or a trial rejected during a signed upgrade.
pub fn rejected(dir: &Path, device: &Device) -> Result<bool> {
    let path = dir.join("last.sealed");
    if !path.try_exists()? || control::live(dir)? {
        return Ok(false);
    }
    let last: Value = control::read(&path)?;
    Ok(last["event"] == "unauthorized"
        && last["endpointId"] == device.endpoint_id
        && last["rejectedStream"] == device.stream)
}
const REAUTHORIZE: &str = "设备凭据已被拒绝。请运行 chamber-connector uninstall，再运行 chamber-connector install，由本人确认恢复。";
pub fn spawn(dir: &Path, exe: &Path, mode: &str, launch: Option<&str>) -> Result<()> {
    let id = dist::installation_id(dir)?;
    let mut cmd = Command::new(exe);
    cmd.arg(mode).arg(id).arg("--state-dir").arg(dir);
    if let Some(l) = launch {
        cmd.arg("--launch").arg(l);
    }
    cmd.current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    for k in [
        "CHAMBER_PAIRING_CODE",
        "CHAMBER_CODEX_WS_TOKEN",
        "CHAMBER_CODEX_WS_URL",
        "CHAMBER_CONNECTOR_SIGNING_KEY",
        "RH_CONNECTOR_PUBLIC_KEY",
        "RH_CONNECTOR_VERSION",
        "RH_CONNECTOR_SDK_DIR",
        "CHAMBER_CLAUDE_PYTHON",
    ] {
        cmd.env_remove(k);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000200);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}
fn paused(dir: &Path) -> bool {
    dir.join("paused").exists()
}
fn resume(dir: &Path) -> Result<()> {
    if paused(dir) {
        fs::remove_file(dir.join("paused"))?;
    }
    Ok(())
}
fn startup_requested(dir: &Path) -> Result<bool> {
    startup_matches(dir, &dist::installation_id(dir)?)
}
fn startup_matches(dir: &Path, installation: &str) -> Result<bool> {
    let path = dir.join("startup.sealed");
    if !path.try_exists()? {
        return Ok(false);
    }
    Ok(control::read::<String>(&path)? == installation)
}
pub async fn status(dir: &Path) -> Result<Value> {
    if !dir.try_exists()? {
        return Ok(
            json!({"installed":false,"paired":false,"running":false,"startup":false,"event":"absent"}),
        );
    }
    vault::private(dir, false)?;
    let has = installed(dir)?;
    let live = control::live(dir)?;
    let mut output = if live {
        control::ask(dir, "status")
            .await
            .unwrap_or_else(|_| json!({"event":"starting"}))
    } else {
        control::read::<Value>(&dir.join("last.sealed"))
            .unwrap_or_else(|_| json!({"event":"stopped"}))
    };
    if let Some(object) = output.as_object_mut() {
        object.remove("rejectedStream");
    }
    let paired = dir.join(CREDENTIAL).try_exists()?;
    if paired {
        output["endpointId"] = json!(Device::read(dir)?.endpoint_id);
    }
    // Pairing also reserves worker.lock. Only a worker can authenticate its
    // control channel. Never report a lock holder alone as a running worker.
    output["running"] = json!(live && output["running"] == true);
    output["paired"] = json!(paired);
    output["installed"] = json!(has);
    output["startup"] = json!(false);
    output["startupConflict"] = json!(false);
    if has {
        let (installation, status) = dist::report(dir)?;
        output["cleanupPending"] =
            json!(output["cleanupPending"] == true || status["cleanupPending"] == true);
        output["update"] = status;
        if !startup_matches(dir, &installation)? {
            return Ok(output);
        }
        match dist::manager(dir).and_then(|exe| dist::startup(dir, &exe, "status")) {
            Ok("enabled") => output["startup"] = Value::Bool(true),
            Ok("conflict") => output["startupConflict"] = Value::Bool(true),
            Err(_) => output["startupIssue"] = json!("startup_unavailable"),
            _ => {}
        }
    }
    Ok(output)
}
async fn wait_for(dir: &Path, running: bool, seconds: u64) -> Result<()> {
    let until = Instant::now() + Duration::from_secs(seconds);
    loop {
        let live = control::live(dir)?;
        if live == running && (!running || control::ask(dir, "status").await.is_ok()) {
            return Ok(());
        }
        if running && !live {
            ensure!(
                dir.join(CREDENTIAL).try_exists()?,
                "本机授权已移除，请重新安装并由本人确认授权。"
            );
            ensure!(!rejected(dir, &Device::read(dir)?)?, REAUTHORIZE);
        }
        ensure!(
            Instant::now() < until,
            "等待 Connector 状态切换超时，请运行 chamber-connector status 检查授权和更新状态。"
        );
        sleep(Duration::from_millis(200)).await;
    }
}
/// Stop supersedes every automatic launch, even between the two processes.
pub async fn stop(dir: &Path) -> Result<()> {
    vault::private(dir, false)?;
    let _guard = control::acquire(dir, "launch.lock", 5).await?;
    stop_locked(dir).await
}
async fn stop_locked(dir: &Path) -> Result<()> {
    vault::atomic(&dir.join("paused"), b"stop", true)?;
    // A damaged update record must not keep a valid remote session online.
    let interrupted =
        installed(dir).and_then(|has| if has { dist::interrupt(dir) } else { Ok(()) });
    if control::live(dir)? {
        for _ in 0..6 {
            if !control::live(dir)? || control::ask(dir, "stop").await.is_ok() {
                break;
            }
            sleep(Duration::from_millis(250)).await;
        }
        wait_for(dir, false, 45).await?;
    }
    #[cfg(windows)]
    {
        // The launch lock covers the window before active.bin appears. The
        // worker's last failed restoration also survives repeated requests:
        // an idle lock alone does not establish that it was ever successful.
        crate::bridge::shutdown(dir).await?;
        ensure!(
            !control::read::<Value>(&dir.join("last.sealed"))
                .is_ok_and(|s| s["cleanupPending"] == true),
            "desktop cleanup was not confirmed; start and stop the connector again"
        );
    }
    interrupted
}

#[cfg(all(test, windows))]
#[tokio::test]
async fn repeat_stop_cannot_clear_a_failed_desktop_release() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let dir = dunce::canonicalize(temp.path())?;
    vault::private(&dir, false)?;
    let last = dir.join("last.sealed");
    control::save(&last, &json!({"event":"failed","cleanupPending":true}))?;
    assert!(stop(&dir).await.is_err());
    assert!(uninstall(&dir).await.is_err());
    assert_eq!(status(&dir).await?["cleanupPending"], true);
    // A subsequent worker reports successful restoration after stopping.
    control::save(&last, &json!({"event":"stopped","cleanupPending":false}))?;
    assert_eq!(uninstall(&dir).await?["cleanupPending"], false);
    Ok(())
}

pub async fn uninstall(dir: &Path) -> Result<Value> {
    if !dir.try_exists()? {
        return status(dir).await;
    }
    vault::private(dir, false)?;
    let _guard = control::lock(dir, "launch.lock")?.context("installation busy")?;
    stop_locked(dir).await?;
    let mut pending = false;
    if installed(dir)? {
        if startup_requested(dir)? {
            let path = dist::manager(dir)?;
            ensure!(
                dist::startup(dir, &path, "uninstall")? != "conflict",
                "startup conflict"
            );
            fs::remove_file(dir.join("startup.sealed"))?;
        }
        if dir.join(CREDENTIAL).try_exists()? {
            // A missing or damaged journal is one reason to uninstall and
            // reauthorize. Cleanup needs the verified owner, never a journal.
            let device = Device::read(dir)?;
            dist::assert_device(dir, &device.server, &device.endpoint_id)?;
            crate::claude::remove_hooks(&device.home, &device.stream)?;
            crate::dsh::remove_plugin(&device.home)?;
        }
        #[cfg(windows)]
        {
            pending = crate::bridge::status(dir).await?["running"] == true;
        }
        if !pending {
            pending = !dist::remove(dir)?;
        }
    }
    let mut v = status(dir).await?;
    v["event"] = json!("uninstalled");
    v["cleanupPending"] = json!(pending);
    Ok(v)
}
/// CLI holds the entry lock through readiness, and transfers its launch lock
/// here without opening a gap between browser approval and installation.
pub async fn install(dir: &Path, d: &Device, startup: bool, guard: fs::File) -> Result<Value> {
    ensure!(Device::read(dir)? == *d, "pairing changed; retry install");
    crate::profile::check_install(dir, d)?;
    let existing = installed(dir)?;
    let verified = !existing && !control::live(dir)?;
    if existing {
        let prior = startup_requested(dir)?;
        ensure!(
            !prior || startup,
            "already installed with login startup; uninstall before changing it"
        );
    } else if verified {
        verify_idle(dir, d)?;
    }
    let exe = dunce::canonicalize(std::env::current_exe()?)?;
    let path = dist::install_from(dir, &exe, &d.server, &d.endpoint_id, Some(&d.web))?;
    if startup && !existing {
        control::save(&dir.join("startup.sealed"), &dist::installation_id(dir)?)?;
        ensure!(
            dist::startup(dir, &path, "install")? == "enabled",
            "login startup unavailable; pairing preserved"
        )
    }
    start_locked(dir, d, guard, verified).await
}
fn verify_idle(dir: &Path, d: &Device) -> Result<()> {
    let _account = crate::profile::account_lease(dir)?;
    // Authenticate the stream before publishing a manager or spawning a
    // detached worker. Never try to open a live worker's exclusive SQLite DB.
    drop(d.journal(dir, false).context(
        "无法验证指令日志。请检查文件权限，若日志已损坏，请卸载后用 chamber-connector pair --reauthorize --server <原站点> 重新授权。"
    )?);
    Ok(())
}
pub async fn start(dir: &Path, login: Option<&str>) -> Result<Value> {
    vault::private(dir, false).context("无法打开 Connector 目录。请检查目录权限，若目录已丢失，请运行 chamber-connector install 恢复。")?;
    let _entry = control::acquire(dir, "entry.lock", 30).await?;
    let guard = control::acquire(dir, "launch.lock", 5).await?;
    if let Some(id) = login {
        ensure!(dist::installation_id(dir)? == id, "stale installation");
    }
    let d = Device::read(dir).context("无法读取当前用户的设备授权。请检查目录权限，若授权已丢失，请运行 chamber-connector install 恢复。")?;
    dist::assert_device(dir, &d.server, &d.endpoint_id)?;
    crate::profile::check_install(dir, &d)?;
    ensure!(!rejected(dir, &d)?, REAUTHORIZE);
    start_locked(dir, &d, guard, false).await
}
async fn start_locked(
    dir: &Path,
    d: &Device,
    mut guard: fs::File,
    verified: bool,
) -> Result<Value> {
    // An automatic handoff has a gap with no live worker. Its manager owns
    // rollback and the bridge receipt even before a trial acquires worker.lock.
    let deadline = Instant::now() + Duration::from_secs(25);
    let was_paused = paused(dir);
    loop {
        if control::live(dir)? {
            let current = status(dir).await?;
            if current["running"] == true {
                return Ok(current);
            }
        } else if control::lock(dir, "trial.lock")?.is_some() {
            break;
        }
        // A cancelled handover may settle without spawning anything. Recheck
        // under launch.lock after letting the manager finish the transition.
        drop(guard);
        ensure!(
            Instant::now() < deadline,
            "Connector 正在启动或更新，请稍后运行 chamber-connector status。"
        );
        sleep(Duration::from_millis(150)).await;
        guard = control::acquire(dir, "launch.lock", 5).await?;
        ensure!(was_paused || !paused(dir), "Connector 已停止。");
        dist::assert_device(dir, &d.server, &d.endpoint_id)?;
        ensure!(!rejected(dir, d)?, REAUTHORIZE);
    }
    if !verified {
        verify_idle(dir, d)?;
    }
    resume(dir)?;
    let update = dist::status(dir)?;
    if let Some(id) = update["launch"].as_str() {
        dist::rollback(dir, id, false)?;
    }
    // Remote Harness §12.37. The active worker picks up pending after it
    // connects and passes the idle gate. Starting a trial here would charge
    // offline time against its health deadline and block a healthy release.
    spawn(dir, &dist::active(dir)?, "worker", None)?;
    drop(guard);
    wait_for(dir, true, 25).await?;
    status(dir).await
}
/// Verify and start the manager before dropping the worker's authenticated
/// lease. Its acknowledgement is correlated with this trial only. It may
/// activate a release only after a final, independently checked idle gate.
pub async fn arm(dir: &Path, gate: &crate::cloud::Handover, native: &Value) -> Result<bool> {
    if paused(dir) || !gate.available().await {
        return Ok(false);
    }
    let manager = dist::manager(dir)?;
    let launch = uid();
    let mut receipt = json!({"launch":launch,"at":crate::adapter::now(),"phase":"arming"});
    if native["joined"] == true || native["workerAttached"] == true {
        let instance = native["instance"]
            .as_str()
            .context("missing bridge identity")?;
        uuid::Uuid::parse_str(instance)?;
        receipt["bridge"] = json!({"instance":instance,"joined":native["joined"]==true});
    }
    let path = dir.join("handover.sealed");
    control::save(&path, &receipt)?;
    spawn(dir, &manager, "activate", Some(&launch))?;
    for _ in 0..50 {
        sleep(Duration::from_millis(100)).await;
        if control::read::<String>(&dir.join("armed.sealed")).is_ok_and(|id| id == launch) {
            let accepted = !paused(dir) && gate.request().await;
            receipt["phase"] = json!(if accepted { "released" } else { "cancelled" });
            control::save(&path, &receipt)?;
            return Ok(accepted);
        }
    }
    // A paused user or a second idle check declining handover is expected.
    // A manager that never acknowledges its launch is an update failure.
    ensure!(paused(dir), "update manager did not acknowledge handover");
    Ok(false)
}
/// Executed by the original manager, which remains installed throughout a
/// trial. The trial worker cannot change the expected manager or the owner.
pub async fn activate(dir: &Path, launch: &str) -> Result<()> {
    let receipt: Value = control::read(&dir.join("handover.sealed"))?;
    ensure!(
        receipt["launch"] == launch && uuid::Uuid::parse_str(launch).is_ok(),
        "unknown handover"
    );
    let at =
        chrono::DateTime::parse_from_rfc3339(receipt["at"].as_str().context("invalid handover")?)?;
    ensure!(
        (0..=120).contains(&(chrono::Utc::now().timestamp() - at.timestamp())),
        "expired handover"
    );
    let _trial = control::acquire(dir, "trial.lock", 1).await?;
    if receipt["phase"] == "arming" {
        ensure!(
            dist::manager(dir)? == dunce::canonicalize(std::env::current_exe()?)?
                && dist::status(dir)?["pending"].is_string(),
            "untrusted or obsolete manager"
        );
        control::save(&dir.join("armed.sealed"), &launch.to_owned())?;
        let until = Instant::now() + Duration::from_secs(12);
        loop {
            if paused(dir) || Instant::now() >= until {
                return Ok(());
            }
            let current: Value = control::read(&dir.join("handover.sealed"))?;
            if current["launch"] != launch || current["phase"] == "cancelled" {
                return Ok(());
            }
            if current["phase"] == "released" {
                break;
            }
            sleep(Duration::from_millis(100)).await;
        }
    }
    wait_for(dir, false, 45).await?;
    let guard = control::acquire(dir, "launch.lock", 5).await?;
    if paused(dir) || control::live(dir)? {
        return Ok(());
    }
    ensure!(
        dist::manager(dir)? == dunce::canonicalize(std::env::current_exe()?)?,
        "untrusted manager"
    );
    let receipt: Value = control::read(&dir.join("handover.sealed"))?;
    ensure!(receipt["launch"] == launch, "superseded handover");
    fs::remove_file(dir.join("handover.sealed"))?;
    let exe = dist::activate(dir, launch)?;
    if dist::status(dir)?["launch"] != launch {
        spawn(dir, &exe, "worker", None)?;
        drop(guard);
        return wait_for(dir, true, 25).await;
    }
    control::save(&dir.join("handover.sealed"), &receipt)?;
    let started = spawn(dir, &exe, "worker", Some(launch)).is_ok();
    drop(guard);
    let expires = Instant::now() + Duration::from_secs(105);
    let mut seen = false;
    while started && Instant::now() < expires {
        sleep(Duration::from_millis(500)).await;
        if dist::status(dir)?["launch"] != launch {
            return Ok(());
        }
        let live = control::live(dir)?;
        if seen && !live {
            break;
        }
        seen |= live;
        if !seen && expires.saturating_duration_since(Instant::now()) < Duration::from_secs(83) {
            break;
        }
    }
    let guard = control::acquire(dir, "launch.lock", 5).await?;
    if dist::status(dir)?["launch"] != launch {
        return Ok(());
    }
    if control::live(dir)? {
        bail!("cannot roll back an active worker")
    }
    dist::rollback(dir, launch, paused(dir))?;
    if !paused(dir) && dir.join(CREDENTIAL).is_file() {
        spawn(dir, &dist::active(dir)?, "worker", None)?;
        drop(guard);
        wait_for(dir, true, 25).await?;
    }
    Ok(())
}
pub async fn update(dir: &Path, check: bool) -> Result<Value> {
    let d = Device::read(dir)?;
    dist::assert_device(dir, &d.server, &d.endpoint_id)?;
    let result = dist::check(dir, &d.server, check).await?;
    if !check && result["pending"].is_string() && control::live(dir)? {
        let _ = control::ask(dir, "pending").await;
    }
    Ok(result)
}
