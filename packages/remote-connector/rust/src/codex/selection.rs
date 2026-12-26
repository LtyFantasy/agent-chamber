//! AGENT-CODE-HOOK | Remote Harness §12.21, §12.24, §12.29, §12.33.
//! Windows discovery is local. A directory entry is only a hint. A probe
//! initializes the CLI proxy and closes it without listing sessions, writing
//! a binding or starting a server. Explicit CLI and external WS bypass this.
use super::*;
use crate::{adapter::Host, bridge};
use std::sync::Weak;
use tokio::time::{sleep, timeout};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Owner {
    Desktop,
    Proxy,
}
type Profile = (PathBuf, String);

/// A saved preference has to match the same filesystem object, not just
/// the printed path. Unknown and external bindings fail closed in discovery.
fn binding(
    record: Option<V>,
    profile: &Profile,
    sticky: Option<Owner>,
    only: bool,
) -> Result<Option<Owner>> {
    let saved = if let Some(v) = record {
        ensure!(
            v["path"] == json!(profile.0) && v["identity"] == profile.1,
            "different Codex installation"
        );
        Some(match s(&v["kind"]) {
            "desktop" => Owner::Desktop,
            "proxy" => Owner::Proxy,
            _ => anyhow::bail!("unsupported Codex binding"),
        })
    } else {
        None
    };
    let forced = only.then_some(Owner::Desktop);
    let selected = saved.or(sticky).or(forced);
    ensure!(
        [saved, sticky, forced]
            .into_iter()
            .flatten()
            .all(|p| Some(p) == selected),
        "different Codex transport"
    );
    Ok(selected)
}

fn control_hint(home: &Path) -> Result<bool> {
    match std::fs::read_dir(home.join("app-server-control")) {
        Ok(rows) => {
            for row in rows {
                // Windows AF_UNIX socket entries can reject metadata().
                if row?.file_name() == "app-server-control.sock" {
                    return Ok(true);
                }
            }
            Ok(false)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

async fn identify(
    candidates: &[PathBuf],
    home: &Path,
    cancel: &CancellationToken,
) -> Result<Option<PathBuf>> {
    if !control_hint(home)? {
        return Ok(None);
    }
    let attempt = Duration::from_millis((4500 / candidates.len().max(1) as u64).max(500));
    let probe = async {
        let mut uncertain = false;
        for bin in candidates {
            let connect = async {
                let proxy = Rpc::connect(None, Some(bin), home, Weak::new()).await?;
                let result = proxy.initialize(home).await;
                proxy.stop.cancel();
                result
            };
            match timeout(attempt, connect).await {
                Ok(Ok(_)) => return Ok(Some(bin.clone())),
                Ok(Err(e)) if e.to_string() == "Codex profile changed" => return Err(e),
                Ok(Err(_)) => {}
                Err(_) => uncertain = true,
            }
        }
        ensure!(!uncertain, "Codex probe timed out");
        Ok(None)
    };
    tokio::select! {
        _=cancel.cancelled()=>anyhow::bail!("worker stopped"),
        r=timeout(Duration::from_secs(5),probe)=>r?
    }
}

#[derive(Default)]
struct State {
    owner: Option<Owner>,
    client: Option<bridge::Client>,
    proxy: Option<PathBuf>,
    // A negative registration lookup is short-lived. Keep looking for
    // a newly started CLI in the meantime without spawning PowerShell.
    absent_until: Option<Instant>,
    retry: Option<Instant>,
    // Exists only after the adapter finished discovery on this worker pipe.
    // The token is cancelled immediately on a WebSocket loss or scope change.
    proof: Option<CancellationToken>,
    ended: bool,
}
impl State {
    fn defer_desktop(&mut self, once: bool) {
        self.retry = Some(Instant::now() + Duration::from_secs(30));
        self.ended = once;
    }

    fn attached(&self) -> bool {
        self.client.as_ref().is_some_and(|client| {
            let status = client.status();
            status["joined"] == true
                || status["workerAttached"] == true
                || client.endpoint().is_some()
        })
    }
    fn update(&mut self, once: bool) {
        if self.attached() {
            self.owner = Some(Owner::Desktop);
        }
        if self
            .client
            .as_ref()
            .is_some_and(|c| c.status()["running"] != true)
        {
            self.client = None;
            self.proof = None;
            self.defer_desktop(once);
        }
    }
}

/// One controller per Windows discovery worker. The Core forwards its four
/// Codex access methods here. Cancellation disconnects just this worker's
/// local pipe. Explicit revocation additionally calls bridge::shutdown.
pub struct Controller {
    once: bool,
    desktop_only: bool,
    session: OnceLock<(Weak<dyn Host>, CancellationToken)>,
    profile: OnceLock<Profile>,
    state: Mutex<State>,
    choosing: AsyncMutex<()>,
}
impl Controller {
    /// Simulate a confirmed negative Store lookup on a machine with the
    /// Store build installed, without a runtime environment override.
    #[cfg(test)]
    pub(crate) fn simulate_cli_only(&self) {
        self.state.lock().unwrap().absent_until = Some(Instant::now() + Duration::from_secs(90));
    }

    pub fn new(once: bool, desktop_only: bool) -> Self {
        Self {
            once,
            desktop_only,
            session: OnceLock::new(),
            profile: OnceLock::new(),
            state: Mutex::default(),
            choosing: AsyncMutex::new(()),
        }
    }
    /// While unbound, a missing desktop endpoint keeps automatic discovery
    /// read-only. Only an explicit offline resume can ask wake() to claim.
    pub fn desktop(&self) -> bool {
        self.state.lock().unwrap().owner != Some(Owner::Proxy)
    }
    pub fn endpoint(&self) -> Option<Endpoint> {
        self.state.lock().unwrap().client.as_ref()?.endpoint()
    }
    pub fn proxy(&self) -> Option<PathBuf> {
        self.state.lock().unwrap().proxy.clone()
    }
    pub fn discovered(&self, endpoint: &Endpoint, stop: CancellationToken) {
        let mut state = self.state.lock().unwrap();
        let current = state.client.as_ref().and_then(bridge::Client::endpoint);
        if !stop.is_cancelled() && current.as_ref().is_some_and(|v| same_endpoint(v, endpoint)) {
            state.proof = Some(stop);
        }
    }
    pub fn status(&self) -> V {
        let state = self.state.lock().unwrap();
        if let Some(client) = &state.client {
            let mut status = client.status();
            status["discovered"] = json!(
                status["running"] == true
                    && client.endpoint().is_some()
                    && state
                        .proof
                        .as_ref()
                        .is_some_and(|stop| !stop.is_cancelled())
            );
            return status;
        }
        let event = if state.ended {
            "desktopEnded"
        } else if state.owner == Some(Owner::Proxy) {
            "codexProxy"
        } else if state.retry.is_some() {
            "desktopServerUnavailable"
        } else {
            "discoveringCodex"
        };
        json!({"running":false,"joined":false,"workerAttached":false,"discovered":false,"clients":0,"event":event})
    }
    /// Run independently from other harnesses and from the server heartbeat.
    pub async fn run(&self, ctx: Context, cancel: CancellationToken) {
        if self
            .session
            .set((Arc::downgrade(&ctx), cancel.clone()))
            .is_err()
        {
            return;
        }
        while !cancel.is_cancelled() {
            if ctx.enabled("codex") {
                let _ = self.select(&ctx, &cancel, false).await;
            }
            if self.state.lock().unwrap().ended {
                break;
            }
            tokio::select! {_=cancel.cancelled()=>break,_=sleep(Duration::from_secs(3))=>{}}
        }
        let _guard = self.choosing.lock().await;
        let mut state = self.state.lock().unwrap();
        state.client = None;
        state.proof = None;
        state.ended = true;
    }
    pub async fn wake(&self) -> Option<Endpoint> {
        let (host, cancel) = self.session.get()?;
        let ctx = host.upgrade()?;
        self.select(&ctx, cancel, true).await.ok()?;
        self.endpoint()
    }

    async fn select(&self, ctx: &Context, cancel: &CancellationToken, claim: bool) -> Result<()> {
        let _guard = self.choosing.lock().await;
        ensure!(
            !cancel.is_cancelled() && ctx.enabled("codex"),
            "Codex disabled"
        );
        let record = ctx.load("codex.profile");
        if self.profile.get().is_none() && record.is_none() && !ctx.codex_home().try_exists()? {
            crate::vault::private(&ctx.codex_home(), true)?;
        }
        let profile = offline::home(ctx)?;
        ensure!(
            self.profile.get_or_init(|| profile.clone()) == &profile,
            "replaced Codex profile"
        );
        let (owner, mut client, retry, absent_until) = {
            let mut state = self.state.lock().unwrap();
            state.update(self.once);
            ensure!(!state.ended, "desktop ended");
            let owner = binding(record, &profile, state.owner, self.desktop_only)?;
            state.owner = owner;
            (owner, state.client.clone(), state.retry, state.absent_until)
        };
        // No probing or channel switching after a successful handshake,
        // even while a worker or native service is being replaced.
        if owner == Some(Owner::Proxy) {
            return Ok(());
        }
        let check = || -> Result<()> {
            ensure!(
                !cancel.is_cancelled() && ctx.enabled("codex") && offline::home(ctx)? == profile,
                "expired Codex claim"
            );
            let current = binding(
                ctx.load("codex.profile"),
                &profile,
                owner,
                self.desktop_only,
            )?;
            ensure!(current == owner, "Codex binding changed");
            Ok(())
        };
        let dir = ctx.state_dir();
        // A worker replacement reattaches before making any new choice.
        // Even a waiting host owns the desktop launch address. A CLI starting
        // between installation and the user's restart must not retire it.
        if client.is_none() && bridge::status(&dir).await?["running"] == true {
            check()?;
            let existing = bridge::Client::connect(&dir, &profile.0, self.once).await?;
            check()?;
            self.state.lock().unwrap().client = Some(existing.clone());
            client = Some(existing);
        }
        if owner.is_none() {
            // Decide before probing the CLI. A transient registration error
            // must not pin this profile to a different transport on disk.
            let lookup =
                client.is_none() && absent_until.is_none_or(|until| Instant::now() >= until);
            let desktop = if lookup {
                ensure!(
                    retry.is_none_or(|at| Instant::now() >= at),
                    "desktop retry pending"
                );
                bridge::automatic_desktop().await.inspect_err(|_| {
                    self.state.lock().unwrap().defer_desktop(self.once);
                })?
            } else {
                client.is_some()
            };
            check()?;
            if !desktop {
                if lookup {
                    let mut state = self.state.lock().unwrap();
                    state.retry = None;
                    state.absent_until = Some(Instant::now() + Duration::from_secs(30));
                }
                let paths = rpc::candidates(ctx);
                let found = identify(&paths, &profile.0, cancel).await?;
                check()?;
                // Only a human resume may start a CLI that isn't running.
                if let Some(bin) = found.or_else(|| paths.first().filter(|_| claim).cloned()) {
                    let mut state = self.state.lock().unwrap();
                    state.owner = Some(Owner::Proxy);
                    state.proxy = Some(bin);
                }
                return Ok(());
            }
            // Worker-local intent survives a failed launch. Only the native
            // adapter may persist a binding after a verified handshake.
            self.state.lock().unwrap().owner = Some(Owner::Desktop);
        }
        if client.is_none() {
            ensure!(
                retry.is_none_or(|at| Instant::now() >= at),
                "desktop retry pending"
            );
            check()?;
            match bridge::Client::connect(&dir, &profile.0, self.once).await {
                Ok(created) => {
                    check()?;
                    let mut state = self.state.lock().unwrap();
                    state.retry = None;
                    state.client = Some(created.clone());
                    client = Some(created);
                }
                Err(error) => {
                    self.state.lock().unwrap().defer_desktop(self.once);
                    return Err(error);
                }
            }
        }
        if claim {
            check()?;
            let client = client.context("desktop unavailable")?;
            client.wake().await.context("desktop claim rejected")?;
            check()?;
            self.state.lock().unwrap().owner = Some(Owner::Desktop);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn registration_failure_is_not_absence() {
        let controller = Controller::new(false, false);
        controller.state.lock().unwrap().defer_desktop(false);
        assert_eq!(controller.status()["event"], "desktopServerUnavailable");
        assert!(controller.desktop());
        let state = controller.state.lock().unwrap();
        assert!(state.absent_until.is_none() && state.proxy.is_none() && !state.ended);
        assert!(state.retry.is_some_and(|at| at > Instant::now()));
    }

    #[test]
    fn profile_and_transport_are_pinned_across_handoffs() {
        let p = (PathBuf::from("home"), String::from("stable"));
        let record = |kind: &str| Some(json!({"kind":kind,"path":p.0,"identity":"stable"}));
        assert_eq!(binding(None, &p, None, false).unwrap(), None);
        assert_eq!(
            binding(record("proxy"), &p, None, false).unwrap(),
            Some(Owner::Proxy)
        );
        assert_eq!(binding(None, &p, None, true).unwrap(), Some(Owner::Desktop));
        assert_eq!(
            binding(None, &p, Some(Owner::Desktop), false).unwrap(),
            Some(Owner::Desktop)
        );
        assert!(binding(record("proxy"), &p, Some(Owner::Desktop), false).is_err());
        assert_eq!(
            binding(record("desktop"), &p, Some(Owner::Desktop), false).unwrap(),
            Some(Owner::Desktop)
        );
        assert!(binding(record("desktop"), &p, Some(Owner::Proxy), false).is_err());
        assert!(binding(record("proxy"), &p, None, true).is_err());
        assert!(binding(record("external"), &p, None, false).is_err());
        let other = (p.0.clone(), String::from("replaced"));
        assert!(binding(record("desktop"), &other, None, false).is_err());
    }
    #[tokio::test]
    async fn a_leftover_socket_is_not_a_binding() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path();
        let cancel = CancellationToken::new();
        assert!(!control_hint(home)?);
        std::fs::create_dir(home.join("app-server-control"))?;
        std::fs::write(home.join("app-server-control/app-server-control.sock"), [])?;
        assert!(control_hint(home)?);
        assert!(identify(&[home.join("missing.exe")], home, &cancel)
            .await?
            .is_none());
        Ok(())
    }
}
