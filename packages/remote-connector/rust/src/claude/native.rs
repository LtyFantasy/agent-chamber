//! Claude CLI process verification, native peer transport and explicit --bg.
//! A registry row proves occupancy only. A parent hook must also attest the
//! messaging endpoint, and we check the connected peer before sending a token.
use super::*;
use std::{fs, process::Stdio};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};

#[derive(Clone, Debug)]
pub(super) struct Instance {
    pub pid: u32,
    pub start: i64,
    pub identity: String,
    pub cwd: PathBuf,
    pub status: String,
    pub address: String,
    pub title: Option<String>,
    pub supported: bool,
}

#[derive(Clone, Debug, Default)]
pub(super) enum Occupant {
    #[default]
    Absent,
    Conflict,
    Process(Instance),
}
impl Occupant {
    pub fn active(&self) -> Option<&Instance> {
        if let Self::Process(row) = self {
            Some(row)
        } else {
            None
        }
    }
    pub fn matches(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Process(a), Self::Process(b)) => {
                a.identity == b.identity && a.address == b.address && files::same(&a.cwd, &b.cwd)
            }
            (Self::Absent, Self::Absent) | (Self::Conflict, Self::Conflict) => true,
            _ => false,
        }
    }
    pub fn phase(&self) -> &'static str {
        match self {
            Self::Absent => "unloaded",
            Self::Conflict => "unknown",
            Self::Process(r) => match r.status.as_str() {
                "idle" => "idle",
                "busy" => "active",
                "waiting" => "input",
                _ => "unknown",
            },
        }
    }
}

#[cfg(windows)]
fn current(pid: u32, record: &Value) -> Option<String> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME, STILL_ACTIVE},
        System::Threading::{
            GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        },
    };
    // SAFETY: the handle is local, checked, and closed on every path. No
    // process memory or command-line arguments are read.
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return None;
        }
        let mut created = FILETIME::default();
        let mut code = 0;
        let valid = GetExitCodeProcess(h, &mut code) != 0
            && code == STILL_ACTIVE as u32
            && GetProcessTimes(
                h,
                &mut created,
                &mut FILETIME::default(),
                &mut FILETIME::default(),
                &mut FILETIME::default(),
            ) != 0;
        CloseHandle(h);
        let birth = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        let ms = (birth / 10000).checked_sub(11644473600000)?;
        (valid && ms <= record["startedAt"].as_u64()?).then(|| birth.to_string())
    }
}
#[cfg(target_os = "linux")]
fn current(pid: u32, record: &Value) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let dir = PathBuf::from(format!("/proc/{pid}"));
    if dir.symlink_metadata().ok()?.uid() != unsafe { libc::getuid() } {
        return None;
    }
    let stat = fs::read_to_string(dir.join("stat")).ok()?;
    let mut fields = stat.rsplit_once(") ")?.1.split_ascii_whitespace();
    if fields.next()? == "Z" {
        return None;
    }
    let birth = fields.nth(18)?;
    (record["procStart"] == birth).then(|| birth.to_owned())
}
#[cfg(target_os = "macos")]
fn current(pid: u32, record: &Value) -> Option<String> {
    if record["pidDomain"] != "darwin" {
        return None;
    }
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let len = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    // SAFETY: proc_pidinfo writes into a suitably sized, aligned buffer.
    // Only inspect it after a full-size return.
    unsafe {
        if libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            len,
        ) != len
        {
            return None;
        }
        let info = info.assume_init();
        let ms = info.pbi_start_tvsec * 1000 + info.pbi_start_tvusec / 1000;
        (info.pbi_uid == libc::getuid()
            && info.pbi_pid == pid
            && info.pbi_status != libc::SZOMB
            && ms <= record["startedAt"].as_u64()?)
        .then(|| ms.to_string())
    }
}

#[cfg(windows)]
fn address_ok(address: &str, _pid: u32) -> bool {
    address
        .to_ascii_lowercase()
        .strip_prefix(r"\\.\pipe\local\cc-msg-")
        .is_some_and(|v| {
            (8..=100).contains(&v.len())
                && v.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
}
#[cfg(unix)]
fn address_ok(address: &str, pid: u32) -> bool {
    #[cfg(target_os = "linux")]
    let (mut roots, vars) = (
        vec![
            format!("/run/user/{}", unsafe { libc::getuid() }),
            "/tmp".into(),
        ],
        vec!["XDG_RUNTIME_DIR", "TMPDIR"],
    );
    #[cfg(target_os = "macos")]
    let (mut roots, vars): (Vec<String>, _) = (
        vec!["/tmp".into(), "/private/tmp".into()],
        // With an XDG runtime, 2.1.357 also selects it on Darwin. Keep
        // the exact PID filename, owner, mode and peer credentials mandatory.
        vec!["CLAUDE_CODE_TMPDIR", "XDG_RUNTIME_DIR"],
    );
    roots.extend(
        vars.into_iter()
            .filter_map(|k| std::env::var(k).ok())
            .filter(|p| p.starts_with('/') && !p.chars().any(char::is_control)),
    );
    roots
        .into_iter()
        .any(|p| Path::new(&p).join(format!("cc-socks/{pid}.sock")).to_str() == Some(address))
}

fn parse(pid: u32, r: &Value) -> Option<(String, Instance)> {
    let id = identifier(s(r, "sessionId"))?;
    let cwd = PathBuf::from(s(r, "cwd"));
    let start = r["startedAt"].as_i64()?;
    if r["pid"] != pid || pid == 0 || start < 1 || start > clock() + 60000 || !cwd.is_absolute() {
        return None;
    }
    let birth = current(pid, r)?;
    let address = s(r, "messagingSocketPath");
    let supported = s(r, "version").strip_prefix("2.1.").is_some_and(|v| {
        v.bytes().all(|c| c.is_ascii_digit()) && v.parse::<u32>().is_ok_and(|n| n >= 355)
    }) && r["peerProtocol"] == 1
        && r["entrypoint"] == "cli"
        && matches!(s(r, "kind"), "bg" | "interactive")
        && address_ok(address, pid);
    let identity = format!("{pid}:{start}:{birth}:{}:{id}", s(r, "procStart"));
    Some((
        id.into(),
        Instance {
            pid,
            start,
            identity,
            cwd,
            status: s(r, "status").into(),
            address: address.into(),
            title: label(&r["name"], 512).map(str::to_owned),
            supported,
        },
    ))
}

/// Duplicated session identifiers are an occupancy conflict even if only
/// one process has the supported CLI entrypoint.
pub(super) fn registry(home: &Path) -> Result<HashMap<String, Occupant>> {
    let mut map = HashMap::new();
    let folder = home.join("sessions");
    if !folder.try_exists()? {
        return Ok(map);
    }
    files::canonical(&folder)?;
    for file in fs::read_dir(folder)? {
        let file = file?;
        let Some(pid) = file
            .file_name()
            .to_str()
            .and_then(|v| v.strip_suffix(".json"))
            .and_then(|v| v.parse::<u32>().ok())
        else {
            continue;
        };
        if file.file_name() != std::ffi::OsStr::new(&format!("{pid}.json")) {
            continue;
        }
        let Some((sid, row)) = files::small(&file.path(), 128 * 1024)
            .ok()
            .flatten()
            .and_then(|x| serde_json::from_str(&x).ok())
            .and_then(|r| parse(pid, &r))
        else {
            continue;
        };
        map.entry(sid)
            .and_modify(|v| *v = Occupant::Conflict)
            .or_insert(Occupant::Process(row));
    }
    Ok(map)
}

#[cfg(windows)]
async fn inbox(row: &Instance) -> Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;
    let pipe = tokio::net::windows::named_pipe::ClientOptions::new().open(&row.address)?;
    let mut pid = 0;
    // SAFETY: the client owns the open pipe during this lookup.
    ensure!(
        unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid) } != 0
            && pid == row.pid,
        "unexpected native inbox owner"
    );
    Ok(pipe)
}

#[cfg(unix)]
async fn inbox(row: &Instance) -> Result<tokio::net::UnixStream> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let path = Path::new(&row.address);
    #[cfg(target_os = "macos")]
    let canonical = path
        .strip_prefix("/tmp")
        .map(|tail| Path::new("/private/tmp").join(tail))
        .unwrap_or_else(|_| path.to_owned());
    #[cfg(target_os = "linux")]
    let canonical = path.to_owned();
    files::private(canonical.parent().context("socket parent")?)?;
    let meta = path.symlink_metadata()?;
    let uid = unsafe { libc::getuid() };
    ensure!(
        path.canonicalize()? == canonical
            && meta.file_type().is_socket()
            && meta.uid() == uid
            && meta.mode() & 0o077 == 0,
        "foreign inbox"
    );
    let socket = tokio::net::UnixStream::connect(path).await?;
    let peer = socket.peer_cred()?;
    ensure!(
        peer.uid() == uid && peer.pid() == Some(row.pid as i32),
        "unexpected native inbox owner"
    );
    Ok(socket)
}

/// No reply exists on the peer socket. Err means we never attempted a write.
/// A partial write or timeout has unknown delivery and must not be retried.
pub(super) async fn post(
    row: &Instance,
    token: &str,
    text: &str,
    valid: impl FnOnce() -> Result<history::Receipts>,
) -> Result<Option<history::Receipts>> {
    ensure!(
        row.supported && address_ok(&row.address, row.pid),
        "unsupported inbox"
    );
    let socket = timeout(Duration::from_millis(1600), inbox(row)).await??;
    write_inbox(socket, token, text, valid).await
}

pub(super) async fn write_inbox(
    mut socket: impl tokio::io::AsyncWrite + Unpin,
    token: &str,
    text: &str,
    valid: impl FnOnce() -> Result<history::Receipts>,
) -> Result<Option<history::Receipts>> {
    let auth = json!({"type":"auth","token":token});
    let input = json!({"type":"user","message":{"role":"user","content":text}});
    let bytes = format!("{auth}\n{input}\n");
    let receipts = valid()?;
    let write = timeout(
        Duration::from_millis(1600),
        socket.write_all(bytes.as_bytes()),
    )
    .await;
    Ok(matches!(write, Ok(Ok(()))).then_some(receipts))
}

#[cfg(windows)]
pub(super) fn cli(home: &Path) -> Option<PathBuf> {
    let path = home.join(".local/bin/claude.exe");
    files::canonical(path.parent()?).ok()?;
    path.symlink_metadata().ok()?.is_file().then_some(path)
}
#[cfg(unix)]
pub(super) fn cli(home: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    [
        ".local/bin",
        ".npm-global/bin",
        "bin",
        ".local/share/pnpm",
        "/usr/local/bin",
        "/usr/bin",
        "/opt/homebrew/bin",
    ]
    .iter()
    .map(|d| home.join(d).join("claude"))
    .find(|file| {
        let Ok(real) = file.canonicalize() else {
            return false;
        };
        let Ok(meta) = real.symlink_metadata() else {
            return false;
        };
        meta.is_file()
            && meta.mode() & 0o111 != 0
            && meta.mode() & 0o022 == 0
            && (meta.uid() == 0 || meta.uid() == unsafe { libc::getuid() })
            && [home, Path::new("/usr"), Path::new("/opt")]
                .iter()
                .any(|root| real.starts_with(root))
    })
}

pub(super) fn command(path: &Path) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.kill_on_drop(true);
    cmd
}

async fn invoke(
    home: &Path,
    bin: &Path,
    cwd: &Path,
    args: &[&str],
) -> Result<(bool, String, String)> {
    ensure!(cli(home).as_deref() == Some(bin), "CLI changed");
    let mut cmd = command(bin);
    for (key, _) in std::env::vars_os() {
        let k = key.to_string_lossy().to_ascii_uppercase();
        if k.starts_with("CHAMBER_")
            || k.starts_with("CLAUDE_CODE_MESSAGING_")
            || matches!(
                k.as_str(),
                "CLAUDE_CONFIG_DIR" | "CLAUDECODE" | "NODE_OPTIONS" | "ELECTRON_RUN_AS_NODE"
            )
        {
            cmd.env_remove(key);
        }
    }
    // Match the user's actual home, including isolated test installations.
    cmd.env("HOME", home).env("USERPROFILE", home);
    let mut child = cmd
        .current_dir(cwd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdout = child
        .stdout
        .take()
        .context("stdout")?
        .take(2 * 1024 * 1024 + 1);
    let mut stderr = child
        .stderr
        .take()
        .context("stderr")?
        .take(2 * 1024 * 1024 + 1);
    let (mut out, mut err) = (String::new(), String::new());
    let (status, n, m) = timeout(Duration::from_secs(12), async {
        tokio::try_join!(
            child.wait(),
            stdout.read_to_string(&mut out),
            stderr.read_to_string(&mut err)
        )
    })
    .await??;
    ensure!(
        n <= 2 * 1024 * 1024 && m <= 2 * 1024 * 1024,
        "oversized CLI result"
    );
    Ok((status.success(), out, err))
}

pub(super) async fn agents(home: &Path, bin: &Path, cwd: &Path) -> Result<Vec<Value>> {
    let (ok, out, _) = invoke(home, bin, cwd, &["agents", "--json"]).await?;
    ensure!(ok, "Claude catalog unavailable");
    let rows: Vec<Value> = serde_json::from_str(&out)?;
    ensure!(
        rows.iter().all(|r| identifier(s(r, "sessionId")).is_some()),
        "invalid Claude catalog"
    );
    Ok(rows)
}

pub(super) async fn background(
    home: &Path,
    bin: &Path,
    cwd: &Path,
    resume: Option<&str>,
    mode: &str,
) -> Result<Option<String>> {
    let mut args = vec!["--bg"];
    if let Some(sid) = resume {
        args.extend(["--resume", sid]);
    } else if mode != "native" {
        ensure!(
            matches!(mode, "manual" | "plan" | "acceptEdits"),
            "unsupported Claude mode"
        );
        args.extend(["--permission-mode", mode]);
    }
    let (ok, out, err) = invoke(home, bin, cwd, &args).await?;
    if !ok && err.contains("Workspace not trusted") {
        return Ok(None);
    }
    ensure!(ok, "launch unconfirmed");
    let pattern = regex::Regex::new(r"(?i)\bbackgrounded\s*·\s*([0-9a-f]{8})\b")?;
    Ok(Some(
        pattern.captures(&out).context("missing job")?[1].to_owned(),
    ))
}
