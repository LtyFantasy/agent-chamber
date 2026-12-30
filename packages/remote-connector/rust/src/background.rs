//! AGENT-CODE-HOOK | Remote Harness §12.22, §12.24, §12.27, §12.45.
//! This process owns one device lease. Native sessions, Desktop Bridge and
//! installed manager have independent lifetimes. Never kill a native client.
use crate::{
    adapter::Context,
    cloud::{Exit, Service},
    control,
    device::{Codex, Device},
    dist,
    host::Core,
    manager,
};
use anyhow::{ensure, Context as _, Result};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc, watch},
    time::{sleep, sleep_until, Instant},
};
use tokio_util::sync::CancellationToken;

#[cfg(windows)]
#[async_trait::async_trait]
impl crate::host::Desktop for crate::codex::Controller {
    fn discovered(&self, ep: &crate::adapter::Endpoint, stop: CancellationToken) {
        self.discovered(ep, stop)
    }
    fn desktop(&self) -> bool {
        self.desktop()
    }
    fn endpoint(&self) -> Option<crate::adapter::Endpoint> {
        self.endpoint()
    }
    fn proxy(&self) -> Option<std::path::PathBuf> {
        self.proxy()
    }
    async fn wake(&self) -> Option<crate::adapter::Endpoint> {
        self.wake().await
    }
}
fn clients(ctx: Context) -> Vec<crate::cloud::Family> {
    let mut list = vec![];
    if ctx.enabled("codex") {
        list.push(crate::codex::new(ctx.clone()))
    }
    if ctx.enabled("kimi-desktop") || ctx.enabled("kimi-web") {
        list.push(crate::kimi::new(ctx.clone()))
    }
    if ctx.enabled("deepseek-harness") {
        list.push(crate::dsh::new(ctx.clone()))
    }
    #[cfg(any(
        windows,
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64")
    ))]
    if ctx.enabled("antigravity") {
        list.push(crate::antigravity::new(ctx.clone()))
    }
    if ctx.enabled("claude-code") {
        list.push(crate::claude::new(ctx))
    } else {
        let _ = crate::claude::uninstall(&ctx);
    }
    list
}
#[cfg(windows)]
type Controller = Arc<crate::codex::Controller>;
#[cfg(unix)]
type Controller = ();
fn native_info(c: &Option<Controller>, d: &Device) -> Value {
    #[cfg(windows)]
    if let Some(c) = c {
        return c.status();
    }
    #[cfg(unix)]
    let _ = c;
    json!({"event":if matches!(d.transport,Codex::External{..}){"external"}else{"proxy"}})
}
/// A Desktop process already attached to the bridge is not proof that a
/// new worker has discovered even one native service. Require both signals.
fn verified_bridge(expected: &Value, actual: &Value) -> bool {
    expected.is_null()
        || (expected["instance"].is_string()
            && expected["instance"] == actual["instance"]
            && actual["running"] == true
            && actual["discovered"] == true
            && (expected["joined"] != true || actual["joined"] == true))
}
fn snapshot(event: &str, c: &Option<Controller>, d: &Device) -> Value {
    let native = native_info(c, d);
    let state = native["event"].as_str().unwrap_or_default();
    let v = if event == "ready" && state == "waitingForDesktop" {
        state
    } else {
        event
    };
    json!({"event":v,"running":true,"online":event=="ready","endpointId":d.endpoint_id,"codex":state,"bridge":native,"pid":std::process::id()})
}
/// The lease only sees whitelisted values. In particular, a busy retry
/// cannot hide a previously confirmed manager error on the same image.
fn publish(tx: &watch::Sender<Value>, next: Value) {
    tx.send_if_modified(|state| {
        if *state == next
            || (state["phase"] == "failed"
                && next["phase"] == "waitingForIdle"
                && state["target"] == next["target"])
        {
            return false;
        }
        *state = next;
        true
    });
}

/// Both the timer and release hints wake this one signed transfer loop.
/// Network delays are isolated from native approvals and manager stop requests.
async fn poll(
    dir: std::path::PathBuf,
    server: String,
    tx: mpsc::Sender<()>,
    mut hints: watch::Receiver<[u64; 3]>,
    reports: watch::Sender<Value>,
    cancel: CancellationToken,
) {
    let mut clock = dist::UpdateClock::new();
    loop {
        tokio::select! {
            _ = cancel.cancelled() => return,
            hint = hints.changed() => {
                if hint.is_err() { return }
                let next = *hints.borrow_and_update();
                // A manual install or the preceding transfer may already
                // have staged this version while its hint was in flight.
                if dist::report(&dir).is_ok_and(|(_, view)| dist::update_floor(&view) >= next) {
                    continue
                }
                clock.hint();
            }
            _ = sleep(clock.next()) => {}
        }
        if clock.due() {
            let r = tokio::select! {
                _ = cancel.cancelled() => return,
                r = dist::check_with_progress(&dir, &server, false,
                    |view| publish(&reports, dist::connector_update(view))) => r
            };
            match r {
                Ok(view) => {
                    let mut result = dist::connector_update(&view);
                    // A replica may still serve an older signed catalog. Do
                    // not mistake it for a successful update or trust a hint
                    // as the local target before seeing a signed manifest.
                    if result["phase"] == "current" && *hints.borrow() > dist::update_floor(&view) {
                        result["phase"] = json!("retrying");
                    }
                    clock.finish(view["check"] != "unavailable" && result["phase"] != "retrying");
                    publish(&reports, result);
                    if view["pending"].is_string() {
                        let _ = tx.try_send(());
                    }
                }
                Err(error) => {
                    clock.finish(false);
                    // Concurrent CLI checks and superseded transfers can
                    // race this poll. They do not prove an update failed.
                    if !matches!(
                        reports.borrow()["phase"].as_str(),
                        Some("failed" | "rolledBack" | "waitingForIdle")
                    ) {
                        // HTTP errors are already classified by the transfer.
                        // An actual local file error can prevent installation.
                        let phase = if error.is::<std::io::Error>() {
                            "failed"
                        } else {
                            "retrying"
                        };
                        publish(&reports, json!({"version":dist::VERSION,"phase":phase}));
                    }
                }
            }
        }
    }
}
pub async fn run(
    dir: &Path,
    d: Device,
    installed: bool,
    trial: Option<String>,
    once: bool,
    stop: CancellationToken,
) -> Result<()> {
    // A foreground run cannot take the journal while an installer is checking
    // it. A managed worker already has a launcher and never waits for that lock.
    let launch = if installed {
        None
    } else {
        Some(control::acquire(dir, "launch.lock", 3).await?)
    };
    // A status probe briefly owns the same lock when no worker is running.
    let _worker = control::acquire(dir, "worker.lock", 1)
        .await
        .context("Connector 已在运行或正在配对，请先运行 chamber-connector status。")?;
    let _account = crate::profile::account_lease(dir)?;
    drop(launch);
    if installed {
        if dir.join("paused").try_exists()? {
            return Ok(());
        }
        dist::assert_device(dir, &d.server, &d.endpoint_id)?;
        ensure!(
            dist::active(dir)? == dunce::canonicalize(std::env::current_exe()?)?,
            "not active worker"
        );
        ensure!(
            dist::status(dir)?["launch"].as_str() == trial.as_deref(),
            "wrong launch"
        );
    }
    let life = CancellationToken::new();
    let _cancel = life.clone().drop_guard();
    let mut requests = control::listen(dir, life.clone()).await?;
    #[cfg(windows)]
    let controller = if matches!(d.transport, Codex::Desktop)
        || installed && matches!(d.transport, Codex::Auto)
    {
        Some(Arc::new(crate::codex::Controller::new(
            once,
            matches!(d.transport, Codex::Desktop),
        )))
    } else {
        None
    };
    #[cfg(unix)]
    let (controller, _) = (None::<Controller>, once);
    #[cfg(windows)]
    let desktop = controller
        .as_ref()
        .map(|v| v.clone() as Arc<dyn crate::host::Desktop>);
    #[cfg(unix)]
    let desktop = None;
    let core = Core::new(dir.to_path_buf(), d, desktop)?;
    #[cfg(windows)]
    let desktop_task = controller.clone().map(|c| {
        let ctx = core.context(life.child_token());
        let handle = life.child_token();
        tokio::spawn(async move { c.run(ctx, handle).await })
    });
    let d = &core.binding;
    let (tx, mut events) = mpsc::unbounded_channel();
    let (mut service, gate) = Service::new(
        core.clone(),
        Arc::new(clients),
        Arc::new(move |s| {
            let _ = tx.send(s.to_string());
        }),
    );
    let updates = if installed {
        match dist::update_channel(dir)? {
            Some(channel) => Some(service.enable_updates(channel, &dist::report(dir)?.1)),
            None => None,
        }
    } else {
        None
    };
    let quit = life.child_token();
    let mut worker = tokio::spawn(service.run(quit.clone()));
    let mut event = "connecting".to_string();
    let mut probation = trial.clone();
    let expiry = Instant::now() + Duration::from_secs(90);
    let inherited = if let Some(id) = &trial {
        let receipt: Value = control::read(&dir.join("handover.sealed"))?;
        ensure!(receipt["launch"] == *id, "missing handover");
        receipt["bridge"].clone()
    } else {
        Value::Null
    };
    let mut confirming = false;
    let mut polling = false;
    let (pending, mut wake) = mpsc::channel(1);
    let mut staged = installed && dist::status(dir)?["pending"].is_string();
    let mut next = Instant::now() + Duration::from_secs(3);
    let mut stopping = false;
    let mut timed_out = false;
    let result = loop {
        tokio::select! {
            r = &mut worker => break r?,
            _ = stop.cancelled(), if !stopping => {
                stopping = true;
                quit.cancel();
            }
            Some(req) = requests.recv() => {
                let response = match req.action.as_str() {
                    "stop" => {
                        stopping = true;
                        quit.cancel();
                        json!(true)
                    }
                    "pending" => {
                        if installed {
                            staged = true;
                            next = Instant::now();
                        }
                        json!(installed)
                    }
                    _ => snapshot(&event, &controller, d),
                };
                let _ = req.answer.send(response);
            }
            Some(e) = events.recv() => {
                if matches!(e.as_str(), "ready" | "disconnected" | "unauthorized" | "revoked") {
                    event = e;
                    if !installed {
                        println!("{}", snapshot(&event, &controller, d));
                    }
                    if event == "ready" && probation.is_some() {
                        confirming = true;
                        next = Instant::now();
                    }
                }
            }
            Some(_) = wake.recv() => {
                staged = true;
                next = Instant::now();
            }
            _ = sleep_until(expiry), if probation.is_some() && !stopping => {
                timed_out = true;
                stopping = true;
                quit.cancel();
            }
            _ = sleep_until(next), if !stopping && installed && event == "ready" && (staged || confirming || !polling) => {
                next = Instant::now() + Duration::from_secs(5);
                if let Some(ref launch) = probation {
                    if !verified_bridge(&inherited, &native_info(&controller, d)) {
                        continue
                    }
                    if dist::healthy(dir, launch).is_err() {
                        timed_out = true;
                        stopping = true;
                        quit.cancel();
                        continue
                    }
                    probation = None;
                    confirming = false;
                    if let Some((_, tx)) = &updates {
                        // A read-only status failure cannot undo a committed
                        // health check or terminate the newly active worker.
                        let view = dist::report(dir)
                            .map(|(_, view)| dist::connector_update(&view))
                            .unwrap_or_else(|_| json!({"version":dist::VERSION,"phase":"retrying"}));
                        publish(tx, view);
                    }
                }
                if !polling {
                    polling = true;
                    if let Some((hints, reports)) = &updates {
                        tokio::spawn(poll(dir.to_path_buf(), d.server.clone(), pending.clone(),
                            hints.clone(), reports.clone(), life.child_token()));
                    }
                }
                if staged {
                    let Ok((_, view)) = dist::report(dir) else { continue };
                    staged = view["pending"].is_string();
                    if !staged { continue }
                    if let Some((_, tx)) = &updates {
                        publish(tx, dist::connector_update(&view));
                    }
                    match manager::arm(dir, &gate, &native_info(&controller, d)).await {
                        Ok(true) => stopping = true,
                        Ok(false) => {} // Native workload, unacknowledged ping or user pause.
                        Err(_) if !dir.join("paused").exists() => {
                            if let Some((_, tx)) = &updates {
                                publish(tx, json!({"version":dist::VERSION,"phase":"failed","target":view["pending"]}));
                            }
                            next = Instant::now() + Duration::from_secs(60);
                        }
                        Err(_) => {}
                    }
                }
            }
        }
    };
    life.cancel();
    #[cfg(windows)]
    if let Some(t) = desktop_task {
        let _ = t.await;
    }
    let changing = matches!(result, Ok(Exit::Handover))
        || timed_out
        || probation.is_some() && !matches!(result, Ok(Exit::Revoked | Exit::Closed));
    let revoked = matches!(result, Ok(Exit::Revoked));
    if installed && !changing {
        let _ = dist::interrupt(dir);
    }
    if revoked {
        let ctx = core.context(CancellationToken::new());
        let _ = crate::claude::uninstall(&ctx);
        let _ = crate::dsh::uninstall(&ctx);
    }
    let cleanup = if !changing && controller.is_some() {
        crate::bridge::shutdown(dir).await
    } else {
        Ok(())
    };
    let reason = match result {
        Ok(Exit::Revoked) => "revoked",
        Ok(Exit::Unauthorized) => "unauthorized",
        Ok(Exit::Handover) => "updating",
        _ if cleanup.is_err() => "failed",
        Err(_) => "failed",
        _ => "stopped",
    };
    let mut last =
        json!({"event":reason,"endpointId":d.endpoint_id,"cleanupPending":cleanup.is_err()});
    // A failed trial must still be allowed to roll back using the previous
    // worker. A confirmed rejection outside a trial belongs to this grant only.
    if reason == "unauthorized" && probation.is_none() {
        last["rejectedStream"] = json!(d.stream);
    }
    control::save(&dir.join("last.sealed"), &last)?;
    if let Some(l) = probation {
        if !timed_out && matches!(result, Ok(Exit::Closed)) {
            let _ = dist::rollback(dir, &l, true);
        }
    }
    let outcome = result?;
    cleanup?;

    ensure!(
        !timed_out && !matches!(outcome, Exit::Unauthorized | Exit::Revoked),
        "device not authorized or update expired"
    );
    Ok(())
}

#[test]
fn inherited_bridge_requires_same_host_and_verified_scan() {
    let before = json!({"instance":"a","joined":true});
    let mut after = json!({"instance":"a","running":true,"joined":true});
    assert!(!verified_bridge(&before, &after));
    after["discovered"] = json!(true);
    assert!(verified_bridge(&before, &after));
    after["instance"] = json!("b");
    assert!(!verified_bridge(&before, &after));
    assert!(verified_bridge(&Value::Null, &Value::Null));
}

#[test]
fn manager_error_survives_idle_rechecks_until_recovery() {
    let failed = json!({"version":"2.0.3","phase":"failed","target":"2.0.4"});
    let (tx, mut rx) = watch::channel(failed.clone());
    let mut busy = failed.clone();
    busy["phase"] = json!("waitingForIdle");
    publish(&tx, busy.clone());
    assert!(!rx.has_changed().unwrap());
    assert_eq!(*rx.borrow(), failed);
    busy["target"] = json!("2.0.5");
    publish(&tx, busy.clone());
    assert_eq!(*rx.borrow_and_update(), busy);
    publish(&tx, busy);
    assert!(!rx.has_changed().unwrap());
}
