//! Only explicit human resume may reach spawn. A new PID is not readiness.
//! The Cordis Host must still authenticate and acquire the native writer.
use super::*;
use std::{fs, process::Stdio};
use tokio::process::Command;

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Launcher {
    pub profile: Profile,
    bin: PathBuf,
    node: Option<PathBuf>,
    identity: Vec<(String, u64, std::time::SystemTime)>,
}

#[cfg(windows)]
fn system32() -> Result<PathBuf> {
    let dir = PathBuf::from(std::env::var_os("SystemRoot").context("missing SystemRoot")?)
        .join("System32");
    Ok(common::directory(&dir)?.0)
}
#[cfg(windows)]
async fn installed(_home: &Path, _profile: Profile) -> Result<(PathBuf, Option<PathBuf>)> {
    let shell = system32()?.join("WindowsPowerShell/v1.0/powershell.exe");
    // Registered user install only. Never execute an uninstall string,
    // shell alias or a Windows search-path result.
    let script = r#"$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$app=Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\1bf39983-50d0-5fe0-9ef4-cece76f67c5e'
if($app.DisplayName -ne 'DeepSeek Harness' -or $app.InstallLocation -notmatch '^[A-Za-z]:[\\/]'){exit 1}
$file=Get-Item -LiteralPath (Join-Path $app.InstallLocation 'DeepSeek Harness.exe')
if($file.VersionInfo.ProductName -ne 'DeepSeek Harness'){exit 1}
[Console]::Write($file.FullName)"#;
    let output = timeout(
        Duration::from_secs(4),
        Command::new(shell)
            .creation_flags(0x08000000)
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .kill_on_drop(true)
            .output(),
    )
    .await??;
    ensure!(output.status.success(), "missing Desktop");
    let bin = PathBuf::from(std::str::from_utf8(&output.stdout)?.trim_start_matches('\u{feff}'));
    let dir = common::directory(bin.parent().context("missing install")?)?.0;
    ensure!(
        dir.join("DeepSeek Harness.exe") == bin
            && bin.symlink_metadata()?.is_file()
            && dir.join("resources/app.asar").symlink_metadata()?.is_file(),
        "invalid Desktop"
    );
    Ok((bin, None))
}

#[cfg(unix)]
fn trusted(home: &Path, file: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    let target = file.canonicalize().ok()?;
    let meta = target.symlink_metadata().ok()?;
    (meta.is_file()
        && meta.mode() & 0o111 != 0
        && meta.mode() & 0o022 == 0
        && (meta.uid() == 0 || meta.uid() == unsafe { libc::geteuid() })
        && [
            home,
            Path::new("/usr"),
            Path::new("/opt"),
            Path::new("/Applications"),
        ]
        .iter()
        .any(|p| target.starts_with(p)))
    .then_some(target)
}
#[cfg(target_os = "macos")]
async fn installed(home: &Path, profile: Profile) -> Result<(PathBuf, Option<PathBuf>)> {
    let file = match profile {
        Profile::Desktop => {
            Path::new("/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness")
        }
        Profile::Web => {
            Path::new("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh")
        }
    };
    let bin = trusted(home, file)
        .filter(|p| p == file)
        .context("missing DSH CLI")?;
    Ok((bin, None))
}
#[cfg(target_os = "linux")]
async fn installed(home: &Path, _profile: Profile) -> Result<(PathBuf, Option<PathBuf>)> {
    let dirs = [
        home.join(".npm-global/bin"),
        home.join(".local/bin"),
        "/usr/local/bin".into(),
        "/usr/bin".into(),
    ];
    let bin = dirs
        .iter()
        .find_map(|d| trusted(home, &d.join("dsh")))
        .filter(|p| p.ends_with("@deepseek-ai/dsh/lib/bin.js"))
        .context("missing DSH package")?;
    let mut nvm = vec![];
    let root = home.join(".nvm/versions/node");
    if root.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        for row in fs::read_dir(root)?.flatten() {
            let name = row.file_name();
            let Some(version) = name.to_str().and_then(|s| s.strip_prefix('v')) else {
                continue;
            };
            let Some(v) = version
                .split('.')
                .map(|part| part.parse::<u32>().ok())
                .collect::<Option<Vec<_>>>()
            else {
                continue;
            };
            if v.len() == 3 && (v[0] == 24 || v[0] >= 26) {
                nvm.push((v, row.path().join("bin")));
            }
        }
    }
    nvm.sort_by(|a, b| b.0.cmp(&a.0));
    let node = nvm
        .iter()
        .map(|(_, p)| p)
        .chain(dirs.iter())
        .find_map(|d| trusted(home, &d.join("node")))
        .context("missing DSH Node runtime")?;
    Ok((bin, Some(node)))
}
pub(super) async fn resolve(home: &Path, profile: Profile) -> Result<Launcher> {
    ensure!(vault::home()? == home, "nonstandard DSH profile");
    let (bin, node) = installed(home, profile).await?;
    let mut identity = vec![];
    for path in std::iter::once(&bin).chain(node.iter()) {
        let file = fs::File::open(path)?;
        let meta = file.metadata()?;
        identity.push((common::file_ref(&file)?.0, meta.len(), meta.modified()?));
    }
    Ok(Launcher {
        profile,
        bin,
        node,
        identity,
    })
}
#[cfg(windows)]
async fn occupied(_profile: Profile) -> Result<bool> {
    let out = timeout(
        Duration::from_secs(3),
        Command::new(system32()?.join("tasklist.exe"))
            .creation_flags(0x08000000)
            .args([
                "/NH",
                "/FO",
                "CSV",
                "/FI",
                "IMAGENAME eq DeepSeek Harness.exe",
            ])
            .kill_on_drop(true)
            .output(),
    )
    .await??;
    ensure!(out.status.success(), "desktop occupancy unknown");
    Ok(String::from_utf8_lossy(&out.stdout)
        .to_ascii_lowercase()
        .contains("deepseek harness.exe"))
}
#[cfg(unix)]
async fn occupied(profile: Profile) -> Result<bool> {
    // An existing Desktop may still need a manual restart to load the plugin.
    // Never start a competing Web writer or a second GUI in that case.
    let pattern = match profile {
        Profile::Desktop => {
            "^/Applications/DeepSeek Harness[.]app/Contents/MacOS/DeepSeek Harness( |$)"
        }
        Profile::Web => "(dsh|dsh/lib/bin.js|dsh-desktop-host/lib/cli.js) +(--profile +)?web( |$)",
    };
    let out = timeout(
        Duration::from_secs(2),
        Command::new("/usr/bin/pgrep")
            .args(["-u", &unsafe { libc::geteuid() }.to_string(), "-f", pattern])
            .kill_on_drop(true)
            .output(),
    )
    .await??;
    Ok(out.status.code() != Some(1))
}
pub(super) async fn launch(
    home: &Path,
    expected: &Launcher,
    still_absent: impl Fn() -> bool,
) -> Result<bool> {
    if !still_absent()
        || occupied(expected.profile).await?
        || &resolve(home, expected.profile).await? != expected
    {
        return Ok(false);
    }
    let mut command = Command::new(expected.node.as_ref().unwrap_or(&expected.bin));
    #[cfg(windows)]
    command.creation_flags(0x08000208);
    #[cfg(unix)]
    {
        command.process_group(0);
        if let Some(node) = &expected.node {
            command.arg(&expected.bin);
            command.env(
                "PATH",
                format!(
                    "{}:/usr/local/bin:/usr/bin:/bin",
                    node.parent().context("node folder")?.display()
                ),
            );
        }
        if expected.profile == Profile::Web {
            command.args(["web", "--no-open", "--host", "127.0.0.1", "--port", "0"]);
        }
    }
    for (key, _) in std::env::vars_os() {
        let k = key.to_string_lossy().to_ascii_uppercase();
        if (k != "CODEX_HOME"
            && ["CHAMBER_", "RH_", "CHATGPT_", "CODEX_"]
                .iter()
                .any(|p| k.starts_with(p)))
            || matches!(
                k.as_str(),
                "NODE_OPTIONS" | "NODE_PATH" | "ELECTRON_RUN_AS_NODE" | "DSH_PRIMARY_RUNTIME"
            )
        {
            command.env_remove(key);
        }
    }
    command
        .env("DSH_HOME", home.join(".dsh"))
        .current_dir(common::directory(&expected.profile.dir(home))?.0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if !still_absent() {
        return Ok(false);
    }
    let mut child = command.spawn()?;
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(true)
}
