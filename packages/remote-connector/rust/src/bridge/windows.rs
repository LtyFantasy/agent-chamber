//! Windows process identity and the independently restored environment lease.
//! One process handle stays open for all checks and the final TCP owner query.
use super::shared::*;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows_sys::Win32::{
    Foundation::{ERROR_INSUFFICIENT_BUFFER, HANDLE},
    NetworkManagement::IpHelper::{GetExtendedTcpTable, TCP_TABLE_OWNER_PID_CONNECTIONS},
    Security::{EqualSid, GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER},
    Storage::Packaging::Appx::GetPackageFullName,
    System::{
        RemoteDesktop::ProcessIdToSessionId,
        Threading::{
            GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
    },
};

fn owner(local: u16, remote: u16) -> Result<u32> {
    let mut size = 65536;
    for _ in 0..3 {
        ensure!(
            (4..=16 * 1024 * 1024).contains(&size),
            "invalid TCP table size"
        );
        let mut words = vec![0u32; (size as usize).div_ceil(4)];
        // SAFETY: a DWORD-aligned writable table with size bytes is allocated.
        let result = unsafe {
            GetExtendedTcpTable(
                words.as_mut_ptr().cast(),
                &mut size,
                0,
                2,
                TCP_TABLE_OWNER_PID_CONNECTIONS,
                0,
            )
        };
        if result == ERROR_INSUFFICIENT_BUFFER {
            continue;
        }
        ensure!(
            result == 0
                && size >= 4
                && size as usize <= words.len() * 4
                && words[0] <= (size - 4) / 24,
            "invalid TCP owner table"
        );
        let mut matched = None;
        let loopback = u32::from_ne_bytes([127, 0, 0, 1]);
        for row in words[1..].chunks_exact(6).take(words[0] as usize) {
            if row[0] == 5
                && row[1] == loopback
                && row[3] == loopback
                && u16::from_be(row[2] as u16) == local
                && u16::from_be(row[4] as u16) == remote
            {
                ensure!(row[5] != 0 && matched.is_none(), "ambiguous TCP peer");
                matched = Some(row[5]);
            }
        }
        return matched.context("unverified TCP owner");
    }
    anyhow::bail!("unstable TCP owner table")
}
fn token_user(process: HANDLE) -> Result<Vec<usize>> {
    let mut token = std::ptr::null_mut();
    let mut data = vec![0usize; 256];
    let mut n = 0;
    // SAFETY: OpenProcessToken returns an owned kernel handle. The token SID
    // points inside the aligned buffer, which is retained by the caller.
    unsafe {
        ensure!(
            OpenProcessToken(process, TOKEN_QUERY, &mut token) != 0,
            "cannot read token"
        );
        let token = OwnedHandle::from_raw_handle(token);
        ensure!(
            GetTokenInformation(
                token.as_raw_handle(),
                TokenUser,
                data.as_mut_ptr().cast(),
                (data.len() * std::mem::size_of::<usize>()) as u32,
                &mut n
            ) != 0
                && n as usize >= std::mem::size_of::<TOKEN_USER>(),
            "cannot verify user"
        );
    }
    Ok(data)
}
fn process(pid: u32, image: Option<&Path>, package: Option<&str>) -> Result<OwnedHandle> {
    let (mut ours, mut theirs) = (0, 0);
    // SAFETY: each call uses a live process handle and buffers sized in
    // characters; both security descriptors stay allocated through EqualSid.
    unsafe {
        let raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        ensure!(!raw.is_null(), "peer process unavailable");
        let process = OwnedHandle::from_raw_handle(raw);
        ensure!(
            ProcessIdToSessionId(pid, &mut theirs) != 0
                && ProcessIdToSessionId(std::process::id(), &mut ours) != 0
                && ours == theirs,
            "foreign logon session"
        );
        let local = token_user(GetCurrentProcess())?;
        let peer = token_user(raw)?;
        ensure!(
            EqualSid(
                (*(local.as_ptr().cast::<TOKEN_USER>())).User.Sid,
                (*(peer.as_ptr().cast::<TOKEN_USER>())).User.Sid
            ) != 0,
            "foreign user"
        );
        if let Some(expected) = image {
            let mut path = vec![0u16; 32768];
            let mut len = path.len() as u32;
            ensure!(
                QueryFullProcessImageNameW(raw, 0, path.as_mut_ptr(), &mut len) != 0
                    && String::from_utf16(&path[..len as usize])?
                        .eq_ignore_ascii_case(&dunce::simplified(expected).to_string_lossy()),
                "different process image"
            );
        }
        if let Some(full) = package {
            let mut buf = [0u16; 512];
            let mut len = buf.len() as u32;
            ensure!(
                GetPackageFullName(raw, &mut len, buf.as_mut_ptr()) == 0
                    && len > 1
                    && String::from_utf16(&buf[..len as usize - 1])?.eq_ignore_ascii_case(full),
                "different Store package"
            );
        }
        Ok(process)
    }
}
/// Shared local pipe peer check for the Desktop bridge and Antigravity (§12.46).
pub(crate) fn verify_pipe(pid: u32, expected: Option<&Path>) -> Result<()> {
    process(pid, expected, None).map(drop)
}
pub(super) fn verify_socket(
    stream: &TcpStream,
    pid: Option<u32>,
    image: &Path,
    package: Option<&str>,
) -> Result<()> {
    let (peer, here) = (stream.peer_addr()?, stream.local_addr()?);
    ensure!(
        peer.ip() == std::net::Ipv4Addr::LOCALHOST
            && here.ip() == std::net::Ipv4Addr::LOCALHOST
            && (pid.is_some() || package.is_some()),
        "not local"
    );
    let actual = owner(peer.port(), here.port())?;
    ensure!(pid.is_none_or(|v| v == actual), "unexpected process");
    let _pinned = process(actual, Some(image), package)?;
    ensure!(
        owner(peer.port(), here.port())? == actual,
        "TCP peer changed"
    );
    Ok(())
}

#[derive(Deserialize, Clone, PartialEq, Eq)]
pub(super) struct Install {
    pub app: PathBuf,
    pub codex: PathBuf,
    pub package: String,
    pub version: String,
}
impl Install {
    pub fn complete(&self) -> bool {
        let Some(base) = self.codex.parent() else {
            return false;
        };
        [
            &self.app,
            &self.codex,
            &base.join("codex-code-mode-host.exe"),
        ]
        .into_iter()
        .all(|p| p.is_absolute() && p.metadata().is_ok_and(|m| m.is_file() && m.len() > 0))
    }
}

pub(super) fn isolate(cmd: &mut Command, home: &Path) {
    for (key, _) in std::env::vars_os() {
        let k = key.to_string_lossy().to_ascii_uppercase();
        if ["RH_", "CHAMBER_", "CODEX_", "CHATGPT_"]
            .iter()
            .any(|prefix| k.starts_with(prefix))
        {
            cmd.env_remove(key);
        }
    }
    cmd.env("CODEX_HOME", home)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(0x08000000);
}

fn powershell(script: &str) -> Result<Command> {
    let mut root = vec![0u16; 32768];
    // SAFETY: the Windows directory API receives the actual output capacity.
    let n = unsafe {
        windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW(
            root.as_mut_ptr(),
            root.len() as u32,
        )
    };
    ensure!(
        n > 0 && n < root.len() as u32,
        "invalid Windows system directory"
    );
    let path = PathBuf::from(String::from_utf16(&root[..n as usize])?)
        .join("WindowsPowerShell/v1.0/powershell.exe");
    let mut cmd = Command::new(&path);
    cmd.env_clear()
        .env("PSModulePath", path.with_file_name("Modules"));
    for key in [
        "SystemRoot",
        "windir",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "ProgramData",
        "ProgramFiles",
    ] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    let encoded = base64::engine::general_purpose::STANDARD.encode(
        script
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    );
    cmd.args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x08000000);
    Ok(cmd)
}

/// Only a confirmed absence or a noninteractive Windows session permits
/// automatic CLI fallback. An error during a Store update is inconclusive.
pub(crate) async fn automatic_desktop() -> Result<bool> {
    Ok(registration(true).await?.is_some())
}

/// Recheck the signed package when actually opening a desktop connection.
pub(super) async fn discover() -> Result<Install> {
    registration(false)
        .await?
        .context("signed Store package unavailable")
}

async fn registration(automatic: bool) -> Result<Option<Install>> {
    const DISCOVER: &str = r#"
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
if($env:RH_AUTO -eq '1' -and ![Environment]::UserInteractive){exit 3}
$packages=@(Get-AppxPackage -Name OpenAI.Codex | Where-Object {
  $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' -and $_.SignatureKind -eq 'Store'
})
if(!$packages.Count){exit 3}
$pkg=$packages | Where-Object {
  $_.Status -eq 'Ok'
} | Sort-Object Version -Descending | Select-Object -First 1
if (!$pkg.PackageFullName -or !$pkg.InstallLocation) {exit 4}
@{app=Join-Path $pkg.InstallLocation 'app\ChatGPT.exe';codex=Join-Path $pkg.InstallLocation 'app\resources\codex.exe';version=$pkg.Version.ToString();package=$pkg.PackageFullName} | ConvertTo-Json -Compress
"#;
    let result = timeout(
        Duration::from_secs(12),
        powershell(DISCOVER)?
            .env("RH_AUTO", if automatic { "1" } else { "0" })
            .kill_on_drop(true)
            .output(),
    )
    .await??;
    if result.status.code() == Some(3) {
        return Ok(None);
    }
    ensure!(
        result.status.success() && result.stdout.len() <= 32768,
        "signed Store package unavailable"
    );
    let install: Install = serde_json::from_slice(&result.stdout)?;
    ensure!(
        install.complete()
            && install.package.starts_with("OpenAI.Codex_")
            && install.package.ends_with("__2p2nqsd0c76g0"),
        "incomplete Store package"
    );
    Ok(Some(install))
}

pub(super) async fn desktop(stream: &TcpStream) -> Result<Install> {
    for attempt in 0..2 {
        if attempt == 1 {
            sleep(Duration::from_millis(100)).await;
        }
        if let Ok(image) = discover().await {
            if verify_socket(stream, None, &image.app, Some(&image.package)).is_ok() {
                return Ok(image);
            }
        }
    }
    anyhow::bail!("unverified desktop")
}

/// A separate stdin-bound helper survives a bridge crash long enough to
/// remove only its own value. Do not inherit worker credentials or raw tokens.
pub(super) struct Lease {
    helper: Child,
}
impl Lease {
    const SCRIPT: &'static str = include_str!("environment.ps1");

    pub async fn acquire(address: &str, process_only: bool) -> Result<Self> {
        Self::start(address, process_only, Self::SCRIPT).await
    }

    async fn start(address: &str, process_only: bool, script: &str) -> Result<Self> {
        ensure!(
            regex::Regex::new(r"^ws://127\.0\.0\.1:[0-9]{1,5}/desktop/[a-zA-Z0-9_-]{32}$")?
                .is_match(address),
            "invalid lease"
        );
        let mut helper = powershell(script)?
            .env("RH_SCOPE", if process_only { "Process" } else { "User" })
            .env("RH_ADDRESS", address)
            .stdin(Stdio::piped())
            .spawn()?;
        let mut stdout = helper.stdout.take().context("missing lease output")?;
        let mut ready = [0; 5];
        if !matches!(timeout(Duration::from_secs(15), stdout.read_exact(&mut ready)).await, Ok(Ok(_)) if &ready == b"ready")
        {
            // Keep the host lock until the helper has had a chance to undo
            // a partial publication. Never kill it with the address active.
            drop(helper.stdin.take());
            let _ = timeout(Duration::from_secs(6), helper.wait()).await;
            anyhow::bail!("lease unavailable");
        }
        Ok(Self { helper })
    }
    pub fn live(&mut self) -> bool {
        matches!(self.helper.try_wait(), Ok(None))
    }
    pub async fn release(mut self) -> Result<()> {
        drop(self.helper.stdin.take());
        ensure!(
            timeout(Duration::from_secs(15), self.helper.wait())
                .await??
                .success(),
            "cannot verify desktop setting restoration"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests;
