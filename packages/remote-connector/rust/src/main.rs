//! AGENT-CODE-HOOK | Remote Harness §12.18, §12.33–34, §12.46.
//! Native device entry point. Installation and interactive pairing are
//! explicit. Hook calls must be transparent to the terminal on any failure.
use anyhow::{bail, ensure, Context, Result};
use chamber_connector::{
    background, bridge, claude, control,
    device::{self, Codex, Device},
    dist, manager, pair, vault,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io::IsTerminal,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

const HELP: &str = r#"Agent Chamber remote sessions
chamber-connector install [--server <HTTPS origin> [--web-origin <HTTPS origin>] [--name <device>]] [--no-startup]
  Reuses this user's worker, authorization and startup settings. If local state was lost,
  run install again in a terminal and confirm recovery in your browser.
chamber-connector pair --server <HTTPS origin> [--name <device>] [--no-browser] [--reauthorize]
  Confirm in your browser, scan the QR code, or enter the short code on /remote and confirm the account here.
  Expired or rejected credential? Uninstall, then pair --reauthorize --server <origin> and install again.
  Reauthorization requires browser approval. An interrupted local switch resumes the previous approval.
  Defaults to auto discovery. Use --workspace <absolute path> (repeatable) to restrict projects.
  Windows install prefers the Store desktop for unbound profiles. Add --proxy <absolute Codex CLI path> when pairing or installing for CLI only.
  --harness <comma-separated names> restricts discovery.
  Native session access and interruption follow each client. History is read-only until explicit resume.
  Claude Code uses hooks, external inbox delivery and Esc in the local terminal. DSH uses a local host plugin.
chamber-connector run [--proxy <absolute Codex CLI path>]
  CHAMBER_CODEX_WS_URL and CHAMBER_CODEX_WS_TOKEN select one authenticated loopback App Server.
chamber-connector desktop [--once]
  Windows only. Share Desktop after saving work and restarting ChatGPT. Some desktop tools may be unavailable.
chamber-connector status
chamber-connector stop
chamber-connector start
chamber-connector update [--check]
  Signed installations check at startup and every six hours. Switching waits for idle time.
chamber-connector uninstall
  Removes this installation's startup entry and hooks. Revoke the device on the web to withdraw access.
chamber-connector --version
  Advanced: --state-dir <absolute path> selects an isolated device profile."#;

#[derive(Default)]
struct Args {
    options: HashMap<String, String>,
    flags: HashSet<String>,
    paths: Vec<PathBuf>,
    harness: Vec<String>,
    id: Option<String>,
}
impl Args {
    fn parse(mode: &str, args: &[String]) -> Result<Self> {
        let mut o = Self::default();
        let mut it = args.iter();
        if matches!(mode, "worker" | "activate" | "desktop-host" | "login") {
            let id = it.next().context("missing installation ID")?;
            uuid::Uuid::parse_str(id)?;
            o.id = Some(id.clone());
        }
        while let Some(flag) = it.next() {
            let key = flag.strip_prefix("--").context("expected --option")?;
            let pair = matches!(mode, "install" | "pair");
            let valid = match key {
                "state-dir" => true,
                "server" | "web-origin" | "name" | "workspace" | "harness" | "no-browser" => pair,
                "proxy" => pair || mode == "run",
                "reauthorize" => mode == "pair",
                "once" => mode == "desktop",
                "no-startup" => mode == "install",
                "allow-create" => {
                    device::ANTIGRAVITY_DESKTOP
                        && matches!(mode, "antigravity-sidecar" | "antigravity-manifest")
                }
                "launch" => matches!(mode, "activate" | "worker"),
                "check" => mode == "update",
                _ => false,
            };
            ensure!(valid, "invalid option");
            if matches!(
                key,
                "no-browser" | "once" | "no-startup" | "check" | "reauthorize" | "allow-create"
            ) {
                ensure!(o.flags.insert(key.into()), "duplicate option");
                continue;
            }
            let value = it.next().context("option requires value")?;
            ensure!(
                !value.is_empty() && !value.starts_with("--"),
                "invalid value"
            );
            match key {
                "workspace" => o.paths.push(value.into()),
                "harness" => o.harness.push(value.clone()),
                _ => ensure!(
                    o.options.insert(key.into(), value.clone()).is_none(),
                    "duplicate option"
                ),
            }
        }
        if o.flag("reauthorize") {
            ensure!(
                o.get("server").is_some(),
                "reauthorize requires a server and browser approval"
            );
        }
        if o.get("server").is_none() {
            ensure!(
                o.paths.is_empty()
                    && o.harness.is_empty()
                    && o.get("name").is_none()
                    && o.get("web-origin").is_none()
                    && (!o.flag("no-browser") || mode == "install"),
                "missing server"
            )
        }
        Ok(o)
    }
    fn flag(&self, k: &str) -> bool {
        self.flags.contains(k)
    }
    fn get(&self, k: &str) -> Option<&str> {
        self.options.get(k).map(String::as_str)
    }
}
fn transport(o: &Args) -> Result<Codex> {
    let url = std::env::var("CHAMBER_CODEX_WS_URL").ok();
    let token = std::env::var("CHAMBER_CODEX_WS_TOKEN").ok();
    if url.is_some() || token.is_some() {
        ensure!(o.get("proxy").is_none(), "multiple transports");
        return Codex::external(
            &url.context("missing URL")?,
            &token.context("missing token")?,
        );
    }
    if let Some(p) = o.get("proxy") {
        let path = PathBuf::from(p);
        ensure!(path.is_absolute() && path.is_file(), "invalid proxy path");
        return Ok(Codex::Proxy(dunce::canonicalize(path)?));
    }
    Ok(Codex::Auto)
}
fn hostname() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .or_else(|| {
            std::process::Command::new("/bin/hostname")
                .output()
                .ok()
                .map(|s| String::from_utf8_lossy(&s.stdout).to_string())
        })
        .unwrap_or_else(|| format!("Chamber-{}", std::env::consts::OS))
        .trim()
        .into()
}
/// Reinstalling cannot switch sites, widen access or replace a native client.
fn verify_selection(d: &Device, o: &Args, transport: &Codex) -> Result<()> {
    if let Some(server) = o.get("server") {
        ensure!(
            device::origin(server)? == d.server,
            "指定站点与原授权不同，请核对 --server。"
        );
    }
    if let Some(web) = o.get("web-origin") {
        ensure!(
            device::origin(web)? == d.web,
            "网页站点与原授权不同，请核对 --web-origin。"
        );
    }
    ensure!(
        d.matches_selection(&o.paths, &o.harness)?
            && (matches!(transport, Codex::Auto) || *transport == d.transport),
        "已有设备授权。请用 chamber-connector install 沿用原设置，在网页上调整授权范围。"
    );
    Ok(())
}

async fn pair_or_open(dir: &Path, o: &Args, install: bool, transport: Codex) -> Result<Device> {
    let _guard = control::lock(dir, "enroll.lock")?.context("already pairing")?;
    let explicit = o.flag("reauthorize");
    let active = dir.join(device::CREDENTIAL).try_exists()?;
    if !explicit && active {
        ensure!(install, "already paired; uninstall then pair --reauthorize --server <origin> for a new authorization");
        let d = Device::read(dir)?;
        verify_selection(&d, o, &transport)?;
        if d.has_journal(dir)? && !manager::rejected(dir, &d)? {
            return Ok(d);
        }
    }
    ensure!(
        !manager::installed(dir)?,
        "已有安装。请先运行 chamber-connector uninstall，再运行 chamber-connector install，由本人在浏览器确认恢复。"
    );
    let _worker = control::acquire(dir, "worker.lock", 1)
        .await
        .context("请先运行 chamber-connector stop 停止原实例，再配对。")?;
    let _account = pair::account_lease(dir)?;
    // Both generations use the same executable path. Reject an occupied slot
    // before asking the owner to approve a new device on the server.
    let manager = dir
        .join("bin")
        .join(format!("chamber-connector{}", std::env::consts::EXE_SUFFIX));
    ensure!(
        matches!(manager.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound),
        "existing Connector detected; finish uninstalling the previous version before pairing"
    );
    let retained = pair::recovery(dir, o.get("server"), explicit)?;
    let web = match &retained {
        Some(saved) => {
            if let Some(web) = o.get("web-origin") {
                ensure!(
                    device::origin(web)? == saved.web,
                    "网页站点与原授权不同，请核对 --web-origin。"
                );
            }
            Some(saved.web.clone())
        }
        None => o.get("web-origin").map(str::to_owned),
    };
    let reauthorize = explicit || retained.is_some();
    let mut d = if let Some(saved) = retained.filter(|_| !explicit) {
        verify_selection(&saved, o, &transport)?;
        ensure!(
            !active || Device::read(dir)? == saved,
            "conflicting service profile"
        );
        eprintln!(
            "已找到原设备，需由本人在浏览器确认恢复。将沿用原客户端和项目范围，旧指令不会重放。"
        );
        saved.recovery_request()?
    } else {
        ensure!(
            !active || explicit,
            "本机缺少指令日志和保留的授权。请运行 chamber-connector pair --reauthorize --server <原站点>，由本人确认。"
        );
        let site = o
            .get("server")
            .context("首次配对请使用 chamber-connector install --server <站点>。")?;
        Device::prepare(site, &o.paths, &o.harness, transport)?
    };
    if install && !o.flag("no-startup") {
        dist::startup(dir, &std::env::current_exe()?, "preflight")?;
    }
    let name = o.get("name").map(str::to_string).unwrap_or_else(hostname);
    ensure!(
        std::io::stderr().is_terminal(),
        "请在交互终端中运行命令，由本人在浏览器确认授权。"
    );
    eprintln!(
        "设备 {name}，站点 {}。{}",
        d.server,
        if d.grants.is_empty() {
            "自动发现所选客户端的全部项目。"
        } else {
            "仅共享指定项目。"
        }
    );
    if install && !o.flag("no-startup") {
        eprintln!("授权后将在当前用户登录时自动启动。");
    }
    if cfg!(windows)
        && !d.excluded.iter().any(|h| h == "codex")
        && matches!(d.transport, Codex::Auto)
    {
        eprintln!("首次自动接入优先使用已安装的商店版 ChatGPT，并设置当前用户的连接地址。只用 CLI 可在安装时指定 --proxy。仅在提示 waitingForDesktop 时，保存工作后自行退出并重开 ChatGPT。部分桌面工具可能不可用。");
    }
    pair::bind(
        &mut d,
        dir,
        &name,
        web.as_deref(),
        reauthorize,
        pair::Terminal {
            browse: !o.flag("no-browser"),
        },
    )
    .await?;
    Ok(d)
}
async fn signal(stop: CancellationToken) {
    #[cfg(unix)]
    {
        if let Ok(mut term) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! {_=term.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
            stop.cancel();
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
    stop.cancel()
}
async fn execute(mode: &str, o: Args, t: Codex) -> Result<()> {
    let dir = if let Some(p) = o.get("state-dir") {
        PathBuf::from(p)
    } else {
        vault::state_dir()?
    };
    ensure!(dir.is_absolute(), "state directory must be absolute");
    #[cfg(any(windows, all(target_os = "macos", target_arch = "aarch64")))]
    if mode == "antigravity-manifest" {
        // Print only. The user chooses whether to register and enable it in Desktop.
        vault::private(&dir, false)?;
        // An installation upgraded from an older manager may only contain
        // this command in the active worker. Prefer a verified current image.
        let executable = dist::active(&dir).or_else(|_| std::env::current_exe())?;
        // The original manifest remains input-only after a worker upgrade.
        let mut args = vec![
            json!("antigravity-sidecar"),
            json!("--state-dir"),
            json!(dir),
        ];
        let description = if o.flag("allow-create") {
            args.push(json!("--allow-create"));
            "Create conversations in authorized local projects and send your messages and files with Gemini Helium (Low). App events may include the full input."
        } else {
            "Send your messages and ordinary files to an opened idle session with Gemini Helium (Low). App events may include the full input."
        };
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "command":executable, "args":args,
                "display_name":"Agent Chamber","restart_policy":"never",
                "description":description
            }))?
        );
        return Ok(());
    }
    #[cfg(any(windows, all(target_os = "macos", target_arch = "aarch64")))]
    if mode == "antigravity-sidecar" {
        vault::private(&dir, false)?;
        return chamber_connector::antigravity::serve(dir, o.flag("allow-create")).await;
    }
    let stop = CancellationToken::new();
    tokio::spawn(signal(stop.clone()));
    if let Some(id) = &o.id {
        vault::private(&dir, false)?;
        if mode == "desktop-host" {
            return bridge::run(&dir, id, stop).await;
        }
        if mode == "login" {
            manager::start(&dir, Some(id)).await?;
            return Ok(());
        }
        ensure!(*id == dist::installation_id(&dir)?, "stale installation");
        let launch = o.get("launch");
        if let Some(l) = launch {
            uuid::Uuid::parse_str(l)?;
        }
        match mode {
            "activate" => return manager::activate(&dir, launch.context("missing launch")?).await,
            "worker" => {
                if dir.join("paused").exists() {
                    return Ok(());
                }
                return background::run(
                    &dir,
                    Device::read(&dir)?,
                    true,
                    launch.map(str::to_owned),
                    false,
                    stop,
                )
                .await;
            }
            _ => bail!("unsupported command"),
        }
    }
    let v = match mode {
        "status" => manager::status(&dir).await?,
        "install" | "pair" => {
            vault::private(&dir, true)?;
            // Keep callers serialized until a worker authenticates, while
            // allowing a pending update manager to reacquire launch.lock.
            let _entry = control::acquire(&dir, "entry.lock", 30).await?;
            let launch = control::acquire(&dir, "launch.lock", 5).await?;
            let d = tokio::select! {_=stop.cancelled()=>bail!("cancelled"),r=pair_or_open(&dir,&o,mode=="install",t)=>r?};
            if mode == "install" {
                manager::install(&dir, &d, !o.flag("no-startup"), launch).await?
            } else {
                json!({"event":"paired","endpointId":d.endpoint_id})
            }
        }
        "start" => manager::start(&dir, None).await?,
        "stop" => {
            manager::stop(&dir).await?;
            manager::status(&dir).await?
        }
        "uninstall" => manager::uninstall(&dir).await?,
        "update" => json!({"update":manager::update(&dir,o.flag("check")).await?}),
        "run" | "desktop" => {
            let mut d = Device::read(&dir)?;
            if mode == "desktop" {
                ensure!(
                    cfg!(windows) && matches!(t, Codex::Auto),
                    "desktop requires Windows"
                );
                d.transport = Codex::Desktop;
            } else if !matches!(t, Codex::Auto) {
                d.transport = t;
            }
            return background::run(&dir, d, false, None, o.flag("once"), stop).await;
        }
        _ => bail!("unknown command; see --help"),
    };
    println!("{v}");
    if matches!(mode, "install" | "start") {
        ensure!(v["running"] == true, "worker not running")
    }
    if mode == "update" {
        ensure!(
            !matches!(
                v["update"]["check"].as_str(),
                Some("unavailable" | "rejected")
            ),
            "update check failed"
        )
    }
    if mode == "uninstall" {
        ensure!(
            v["cleanupPending"] != Value::Bool(true),
            "close the desktop normally, then retry uninstall"
        )
    }
    Ok(())
}
fn run() -> Result<()> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let mode = args.first().map(String::as_str).unwrap_or("--help");
    if mode == "--version" {
        println!("{}", option_env!("RH_CONNECTOR_VERSION").unwrap_or("dev"));
        return Ok(());
    }
    if matches!(mode, "help" | "--help") || args.iter().any(|a| a == "--help") {
        println!("{HELP}");
        println!(
            "Use --harness with any of {}.",
            device::selection(&[], false)?.join(",")
        );
        if device::ANTIGRAVITY_DESKTOP {
            println!(
                r#"Antigravity Desktop can show history without a Sidecar. Enable the Sidecar to send messages and files.
chamber-connector antigravity-manifest [--allow-create] [--state-dir <path>]
  --allow-create also allows new conversations in an authorized local project.
  Save the output as {} and enable Agent Chamber in the app.
chamber-connector antigravity-sidecar [--allow-create] [--state-dir <path>]
  Launch from Antigravity only."#,
                if cfg!(windows) {
                    r"%USERPROFILE%\.gemini\config\sidecars\agent-chamber\sidecar.json"
                } else {
                    "~/.gemini/config/sidecars/agent-chamber/sidecar.json"
                }
            );
        }
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        println!("Antigravity uses ~/.local/bin/agy 1.6.4 or 1.6.5. It resumes idle sessions by ID with Gemini Helium Low and the CLI's native non-interactive permissions.");
        return Ok(());
    }
    if mode == "claude-hook" {
        if args.len() == 2 && Path::new(&args[1]).is_absolute() {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?;
            let _ = rt.block_on(claude::run_hook(Path::new(&args[1])));
        }
        return Ok(());
    }
    let o = Args::parse(mode, &args[1..])?;
    let t = if matches!(mode, "install" | "run" | "desktop")
        || mode == "pair" && o.get("proxy").is_some()
    {
        transport(&o)?
    } else {
        Codex::Auto
    };
    // Single-threaded bootstrap: never forward credentials to native children.
    for k in [
        "CHAMBER_PAIRING_CODE",
        "CHAMBER_CODEX_WS_URL",
        "CHAMBER_CODEX_WS_TOKEN",
        "CHAMBER_CONNECTOR_SIGNING_KEY",
    ] {
        std::env::remove_var(k);
    }
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    let result = rt.block_on(execute(mode, o, t));
    rt.shutdown_timeout(Duration::from_millis(400));
    result
}
/// Do not let a detached worker inherit the caller's captured console pipes.
/// Windows callers waiting on EOF must finish as soon as install/start returns.
#[cfg(windows)]
fn private_stdio() {
    use windows_sys::Win32::{
        Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE},
        System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE},
    };
    // SAFETY: the process still owns its borrowed standard handles. Only the
    // inheritance flag changes, before any runtime or child process exists.
    unsafe {
        for id in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            let handle = GetStdHandle(id);
            if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
}
fn main() {
    #[cfg(windows)]
    private_stdio();
    if let Err(err) = run() {
        // Report fixed diagnostics only. Do not echo response bodies or native args.
        eprintln!("chamber-connector: {err}");
        std::process::exit(1)
    }
}
#[tokio::test]
async fn occupied_manager_blocks_new_enrollment() {
    let root = tempfile::tempdir().unwrap();
    let dir = dunce::canonicalize(root.path()).unwrap().join("device");
    vault::private(&dir, true).unwrap();
    let bin = dir.join("bin");
    std::fs::create_dir(&bin).unwrap();
    let previous = bin.join(format!("chamber-connector{}", std::env::consts::EXE_SUFFIX));
    std::fs::write(&previous, b"previous manager").unwrap();
    let args = Args::parse("install", &[]).unwrap();
    let err = pair_or_open(&dir, &args, true, Codex::Auto)
        .await
        .err()
        .unwrap();
    assert!(err.to_string().contains("existing Connector detected"));
    assert_eq!(std::fs::read(previous).unwrap(), b"previous manager");
    assert!(!dir.join(device::CREDENTIAL).exists());
}

#[test]
fn flags_and_sites_are_not_silently_reused() {
    let args = |s: &str| {
        s.split_ascii_whitespace()
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    assert!(Args::parse("install", &args("--server x --server y")).is_err());
    assert!(Args::parse("install", &args("--workspace /tmp")).is_err());
    assert!(Args::parse("run", &args("--server x")).is_err());
    assert!(Args::parse("update", &args("--check")).is_ok());
    assert!(Args::parse("pair", &args("--server x --reauthorize")).is_ok());
    assert!(Args::parse("pair", &args("--server x --reauthorize --proxy cli")).is_ok());
    assert!(Args::parse("pair", &args("--reauthorize")).is_err());
    for mode in ["pair", "install"] {
        assert!(Args::parse(mode, &args("--server x --legacy")).is_err());
    }
    assert!(Args::parse("run", &args("--reauthorize")).is_err());
    assert!(Args::parse("run", &args("--allow-create")).is_err());
    for mode in ["antigravity-sidecar", "antigravity-manifest"] {
        assert!(!Args::parse(mode, &[]).unwrap().flag("allow-create"));
        assert_eq!(
            Args::parse(mode, &args("--allow-create")).is_ok(),
            device::ANTIGRAVITY_DESKTOP
        );
    }
}
