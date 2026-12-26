//! AGENT-CODE-HOOK | Remote Harness §12.22, §12.26, §12.28.
//! Register one login trigger per installation. Never edit an existing unit,
//! login job or shortcut that cannot be attributed to this exact manager.
use super::*;
use std::process::{Command, Stdio};
use std::{io::Read, time::Instant};

/// Preflight must work before a device has been paired. Other operations are
/// bound to the protected installation record and require the installed path.
pub fn startup(dir: &Path, exe: &Path, operation: &str) -> Result<&'static str> {
    ensure!(
        matches!(operation, "preflight" | "install" | "status" | "uninstall"),
        "invalid startup operation"
    );
    if operation == "preflight" {
        return apply(dir, exe, "", operation, None);
    }
    let store = Store::lock(dir, false)?;
    let channel = store.load()?;
    ensure!(
        store.path(&channel, &channel.manager)? == exe,
        "startup_conflict"
    );
    if operation == "install" {
        ensure!(!channel.removing, "cleanupPending");
        store.verify(&channel, &channel.manager)?;
    }
    apply(dir, exe, &channel.installation, operation, None)
}
fn path(p: &Path) -> Result<&str> {
    let s = p.to_str().context("startup_unavailable")?;
    ensure!(
        p.is_absolute() && !s.chars().any(char::is_control),
        "startup_unavailable"
    );
    Ok(s)
}

fn run(mut cmd: Command, limit: Duration) -> Result<(i32, String)> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|_| anyhow!("startup_unavailable"))?;
    let mut stdout = child.stdout.take().context("startup_unavailable")?;
    let reader = std::thread::spawn(move || {
        let mut data = Vec::new();
        (&mut stdout).take(65537).read_to_end(&mut data)?;
        Ok::<_, std::io::Error>(data)
    });
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            let data = reader
                .join()
                .map_err(|_| anyhow!("startup_unavailable"))??;
            ensure!(data.len() <= 65536, "startup_unavailable");
            return Ok((status.code().unwrap_or(-1), String::from_utf8(data)?));
        }
        if start.elapsed() > limit {
            let _ = child.kill();
            let _ = child.wait();
            bail!("startup_unavailable")
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(windows)]
pub(super) fn apply(
    dir: &Path,
    exe: &Path,
    id: &str,
    op: &str,
    fixture: Option<&Path>,
) -> Result<&'static str> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let shell = PathBuf::from(std::env::var_os("SystemRoot").context("startup_unavailable")?)
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    ensure!(shell.is_absolute(), "startup_unavailable");
    // Known-folder redirection is resolved by the account's shell. The test
    // directory is an internal argument, never a CLI or environment option.
    let script = r#"
$ErrorActionPreference='Stop'
$dir=$env:RH_LINK_FOLDER
if($env:RH_LINK_REAL -eq 'yes'){$dir=[Environment]::GetFolderPath('Startup')}
if(!$dir -or ![IO.Directory]::Exists($dir)){throw 'Missing Startup'}
if($env:RH_LINK_OP -eq 'preflight'){'absent';exit}
$path=Join-Path $dir ('Agent Chamber Remote '+$env:RH_LINK_ID+'.lnk')
$shell=New-Object -ComObject WScript.Shell
$target=Join-Path $PSHOME 'powershell.exe'
if(!(Test-Path -LiteralPath $path) -and $env:RH_LINK_OP -eq 'install'){
  $temp=Join-Path $dir (([guid]::NewGuid().ToString())+'.lnk')
  try {
    $item=$shell.CreateShortcut($temp)
    $item.TargetPath=$target
    $item.Arguments=$env:RH_LINK_ARGS
    $item.WindowStyle=7
    $item.Description='Agent Chamber Remote Connector'
    $item.Save()
    if($shell.CreateShortcut($temp).Arguments -cne $env:RH_LINK_ARGS){throw 'Invalid shortcut'}
    [IO.File]::Move($temp,$path)
  } finally { [IO.File]::Delete($temp) }
}
if(!(Test-Path -LiteralPath $path)){'absent';exit}
if(([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) -ne 0){'conflict';exit}
try{$item=$shell.CreateShortcut($path)}catch{'conflict';exit}
if($item.TargetPath -ne $target -or $item.WindowStyle -ne 7 -or
   $item.Description -cne 'Agent Chamber Remote Connector' -or
   $item.Arguments -cne $env:RH_LINK_ARGS){'conflict';exit}
if($env:RH_LINK_OP -eq 'uninstall'){[IO.File]::Delete($path);'absent';exit}
'enabled'
"#;
    let args = if op == "preflight" {
        String::new()
    } else {
        ensure!(valid_id(id), "invalid installation");
        // Pass paths as data, including spaces, quotes and shell metacharacters.
        let decode = |p: &str| {
            format!(
                "([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{}')))",
                STANDARD.encode(p)
            )
        };
        let launch = format!(
            "& {} login {id} --state-dir {}",
            decode(path(exe)?),
            decode(path(dir)?)
        );
        // WScript.Shell truncates a shortcut's arguments to 1,023 UTF-16
        // units on read. Only UUID and base64 data enter the fixed script.
        let args = format!(r#"-NoProfile -NonInteractive -WindowStyle Hidden -Command "{launch}""#);
        ensure!(args.encode_utf16().count() <= 1023, "startup_unavailable");
        args
    };
    let mut cmd = Command::new(shell);
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("RH_LINK_REAL", if fixture.is_none() { "yes" } else { "no" })
        .env("RH_LINK_FOLDER", fixture.unwrap_or_else(|| Path::new("")))
        .env("RH_LINK_OP", op)
        .env("RH_LINK_ID", id)
        .env("RH_LINK_ARGS", args);
    let (code, out) = run(cmd, Duration::from_secs(15))?;
    ensure!(code == 0, "startup_unavailable");
    match out.trim() {
        "enabled" => Ok("enabled"),
        "absent" => Ok("absent"),
        "conflict" => Ok("conflict"),
        _ => bail!("startup_unavailable"),
    }
}

#[cfg(unix)]
fn safe_dir(folder: &Path, op: &str, issue: &str) -> Result<bool> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    ensure!(folder.is_absolute(), "{issue}");
    let mut parent = folder;
    let mut missing = Vec::new();
    let stat = loop {
        match parent.symlink_metadata() {
            Ok(md) => break md,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                missing.push(parent);
                parent = parent.parent().context("startup_unavailable")?;
            }
            Err(_) => bail!("startup_unavailable"),
        }
    };
    ensure!(
        stat.is_dir()
            && parent.canonicalize()? == parent
            && stat.uid() == unsafe { libc::geteuid() }
            && stat.mode() & 0o022 == 0,
        "{issue}"
    );
    if op == "preflight" {
        use std::os::unix::ffi::OsStrExt;
        let path = std::ffi::CString::new(parent.as_os_str().as_bytes())?;
        // SAFETY: path is NUL terminated for the duration of the permission check.
        ensure!(
            unsafe { libc::access(path.as_ptr(), libc::W_OK | libc::X_OK) } == 0,
            "startup_unavailable"
        );
    }
    if op != "install" {
        return Ok(missing.is_empty());
    }
    for dir in missing.into_iter().rev() {
        fs::DirBuilder::new()
            .mode(0o700)
            .create(dir)
            .map_err(|_| anyhow!("startup_unavailable"))?;
        vault::private(dir, false)?;
    }
    Ok(true)
}

#[cfg(unix)]
fn create(file: &Path, content: &str) -> Result<()> {
    use std::io::Write;
    let mut temp = tempfile::NamedTempFile::new_in(file.parent().context("startup_unavailable")?)?;
    temp.write_all(content.as_bytes())?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(file)
        .map_err(|_| anyhow!("startup_conflict"))?;
    Ok(())
}

#[cfg(unix)]
fn inspect(file: &Path, content: &str) -> Result<&'static str> {
    match file.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("absent"),
        Err(_) => bail!("startup_unavailable"),
        Ok(_) => Ok(
            if vault::read(file, 16384).is_ok_and(|v| v == content.as_bytes()) {
                "enabled"
            } else {
                "conflict"
            },
        ),
    }
}

#[cfg(target_os = "linux")]
pub(super) fn apply(
    dir: &Path,
    exe: &Path,
    id: &str,
    op: &str,
    fixture: Option<&Path>,
) -> Result<&'static str> {
    use std::os::unix::fs::symlink;
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or(vault::home()?.join(".config"));
    let root = fixture
        .map(Path::to_owned)
        .unwrap_or_else(|| config.join("systemd/user"));
    let wants = root.join("default.target.wants");
    if !safe_dir(&root, op, "unsafe_unit_dir")? {
        return Ok("absent");
    }
    let has_wants = safe_dir(&wants, op, "unsafe_wants_dir")?;
    if op == "preflight" {
        return Ok("absent");
    }
    ensure!(valid_id(id), "invalid installation");
    let name = format!("agent-chamber-{id}.service");
    let link = wants.join(&name);
    let file = root.join(&name);
    let dest = PathBuf::from("..").join(&name);
    // systemd parses ExecStart without a shell. ':' prevents environment
    // expansion, and doubled percent signs are literal specifiers.
    let quote = |s: &str| json!(s.replace('%', "%%")).to_string();
    let content=format!("[Unit]\nDescription=Agent Chamber Remote Connector\n\n[Service]\nType=oneshot\nRemainAfterExit=yes\nUMask=0077\nExecStart=:{} login {id} --state-dir {}\n\n[Install]\nWantedBy=default.target\n",quote(path(exe)?),quote(path(dir)?));
    let state = inspect(&file, &content)?;
    if state == "conflict" {
        return Ok(state);
    }
    let entry = if !has_wants {
        false
    } else {
        match link.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Ok(md) if md.is_symlink() && fs::read_link(&link)? == dest && state == "enabled" => {
                true
            }
            _ => return Ok("conflict"),
        }
    };
    match op {
        "status" => return Ok(if entry { "enabled" } else { "absent" }),
        "install" => {
            if state == "absent" {
                create(&file, &content)?
            }
            if !entry {
                symlink(dest, &link)?
            }
        }
        "uninstall" => {
            if entry {
                fs::remove_file(link)?
            }
            if state == "enabled" {
                fs::remove_file(file)?
            }
        }
        _ => bail!("invalid operation"),
    }
    if fixture.is_none() && std::env::var_os("XDG_RUNTIME_DIR").is_some() {
        // A headless account may not have a user bus yet. The next login
        // reads the wants link directly, including after a failed reload.
        let mut reload = Command::new("/usr/bin/systemctl");
        reload.args(["--user", "daemon-reload"]);
        let _ = run(reload, Duration::from_secs(5));
    }
    Ok(if op == "install" { "enabled" } else { "absent" })
}

#[cfg(target_os = "macos")]
fn unload(label: &str, file: &Path) -> Result<bool> {
    let target = format!("gui/{}/{}", unsafe { libc::geteuid() }, label);
    let call = |op: &str| {
        let mut cmd = Command::new("/bin/launchctl");
        cmd.args([op, &target]);
        run(cmd, Duration::from_secs(5))
    };
    let (code, data) = call("print")?;
    if matches!(code, 113 | 125) {
        return Ok(true);
    }
    ensure!(code == 0, "startup_unavailable");
    let expected = format!("path = {}", path(file)?);
    if !data.lines().any(|s| s.trim_start() == expected) {
        return Ok(false);
    }
    ensure!(
        matches!(call("bootout")?.0, 0 | 113 | 125),
        "startup_unavailable"
    );
    Ok(true)
}

#[cfg(target_os = "macos")]
pub(super) fn apply(
    dir: &Path,
    exe: &Path,
    id: &str,
    op: &str,
    fixture: Option<&Path>,
) -> Result<&'static str> {
    let home = vault::home()?;
    let root = fixture
        .map(Path::to_owned)
        .unwrap_or_else(|| home.join("Library/LaunchAgents"));
    if !safe_dir(&root, op, "unsafe_launch_agents_dir")? || op == "preflight" {
        return Ok("absent");
    }
    ensure!(valid_id(id), "invalid installation");
    let label = format!("pro.tianyu.chamber.connector.{id}");
    let file = root.join(format!("{label}.plist"));
    let xml = |p: &Path| -> Result<String> {
        Ok(path(p)?
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;"))
    };
    let content = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>{label}</string>
<key>ProgramArguments</key><array>
<string>{}</string><string>login</string><string>{id}</string>
<string>--state-dir</string><string>{}</string>
</array>
<key>EnvironmentVariables</key><dict>
<key>HOME</key><string>{}</string>
<key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
</dict>
<key>Umask</key><integer>63</integer>
<key>RunAtLoad</key><true/>
<key>AbandonProcessGroup</key><true/>
</dict></plist>
"#,
        xml(exe)?,
        xml(dir)?,
        xml(&home)?
    );
    let state = inspect(&file, &content)?;
    if state == "conflict" || op == "status" {
        return Ok(state);
    }
    if op == "install" {
        if state == "absent" {
            create(&file, &content)?
        }
        Ok("enabled")
    } else {
        if state == "enabled" {
            if fixture.is_none() && !unload(&label, &file)? {
                return Ok("conflict");
            }
            fs::remove_file(file)?;
        }
        Ok("absent")
    }
}
