//! AGENT-CODE-HOOK | Remote Harness §12.16–17, §12.29.
//! A launch is only allowed on confirmed absence. A malformed registration,
//! ambiguous owner, failed authentication or unknown version must never launch.
use super::*;
use futures_util::{SinkExt, StreamExt};
use reqwest::{multipart, redirect::Policy, Client, Response};
use std::{
    fs,
    process::Stdio,
    sync::atomic::{AtomicBool, Ordering},
};
use tokio::{
    net::TcpStream,
    process::Command,
    time::{sleep, timeout, Instant},
};
use tokio_tungstenite::{
    tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Message},
    WebSocketStream,
};
use zeroize::Zeroizing;

const LIMIT: usize = 16 << 20;
#[derive(Debug)]
pub(super) struct Rejected(pub i64);
impl std::fmt::Display for Rejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "KAP rejected request ({})", self.0)
    }
}
impl std::error::Error for Rejected {}

#[derive(PartialEq, Eq)]
struct Instance {
    host: String,
    pid: u32,
    server: String,
    product: &'static str,
    version: String,
    profile: String,
}

#[cfg(windows)]
fn running(pid: u32) -> Result<bool> {
    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0, WAIT_TIMEOUT,
        },
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };
    // Query existence without requesting terminate or process memory rights.
    unsafe {
        let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if h.is_null() {
            ensure!(
                GetLastError() == ERROR_INVALID_PARAMETER,
                "unverifiable pid"
            );
            return Ok(false);
        }
        let state = WaitForSingleObject(h, 0);
        CloseHandle(h);
        ensure!(
            matches!(state, WAIT_TIMEOUT | WAIT_OBJECT_0),
            "unverifiable pid"
        );
        Ok(state == WAIT_TIMEOUT)
    }
}

#[cfg(unix)]
fn running(pid: u32) -> Result<bool> {
    let result = unsafe { libc::kill(i32::try_from(pid)?, 0) };
    if result == 0 {
        return Ok(true);
    }
    ensure!(
        std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH),
        "unverifiable pid"
    );
    Ok(false)
}

fn supported(harness: &str, version: &str) -> bool {
    // Desktop 1.8.0 and 1.8.1 ship these servers. Keep the product, handshake,
    // KAP 1.0 and meta checks in force, including on every revalidation.
    (harness == DESKTOP && matches!(version, "2.11.0" | "2.11.1"))
        || version
            .strip_prefix("2.10.")
            .is_some_and(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
}

#[test]
fn verified_desktop_versions_do_not_expand_web_or_untested_patches() {
    for version in ["2.11.0", "2.11.1"] {
        assert!(supported(DESKTOP, version));
        assert!(!supported(WEB, version));
    }
    for harness in [DESKTOP, WEB] {
        assert!(supported(harness, "2.10.1"));
        for version in ["2.10.", "2.10.x", "2.11.0-beta", "2.11.2", "2.12.0"] {
            assert!(!supported(harness, version));
        }
    }
}

fn registry(home: &Path, harness: &str) -> Result<Option<Instance>> {
    let product = match harness {
        DESKTOP => "kimi-code-desktop",
        WEB => "kimi-code-cli",
        _ => bail!("invalid Kimi harness"),
    };
    let profile = files::direct(home)?;
    let mut dir = home.to_path_buf();
    for part in ["server", "instances"] {
        dir.push(part);
        match fs::symlink_metadata(&dir) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            _ => {
                files::direct(&dir)?;
            }
        }
    }
    let mut found = None;
    for file in fs::read_dir(&dir)? {
        let file = file?;
        let name = file.file_name();
        let Some(server) = name.to_str().and_then(|n| n.strip_suffix(".json")) else {
            continue;
        };
        if !(1..=128).contains(&server.len())
            || !server
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            continue;
        }
        let row: V = serde_json::from_slice(&files::read(&file.path(), 65536)?)?;
        if field(&row, "product")? != product {
            continue;
        }
        let pid = u32::try_from(
            row["pid"]
                .as_u64()
                .ok_or_else(|| anyhow!("invalid Kimi PID"))?,
        )?;
        ensure!(pid > 0, "invalid Kimi PID");
        if !running(pid)? {
            continue;
        }
        let port = u16::try_from(
            row["port"]
                .as_u64()
                .ok_or_else(|| anyhow!("invalid Kimi port"))?,
        )?;
        let version = field(&row, "host_version")?;
        ensure!(
            found.is_none()
                && port > 0
                && row["server_id"] == server
                && supported(harness, version),
            "occupied Kimi profile"
        );
        let host = match text(&row["host"]) {
            "localhost" | "127.0.0.1" | "0.0.0.0" => "127.0.0.1",
            "::" | "::1" => "[::1]",
            _ => bail!("non-local Kimi host"),
        };
        found = Some(Instance {
            host: format!("{host}:{port}"),
            pid,
            server: server.into(),
            product,
            version: version.into(),
            profile: profile.clone(),
        });
    }
    Ok(found)
}

pub(super) fn valid_file(id: &str) -> bool {
    id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id.len() <= 256
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}
async fn bytes(mut response: Response, limit: usize) -> Result<Vec<u8>> {
    ensure!(
        response.content_length().unwrap_or(0) <= limit as u64,
        "KAP response too large"
    );
    let mut b = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(b.len() + chunk.len() <= limit, "KAP response too large");
        b.extend_from_slice(&chunk)
    }
    Ok(b)
}
async fn envelope(response: Response, limit: usize) -> Result<V> {
    let status = response.status();
    let mut data: V = serde_json::from_slice(&bytes(response, limit).await?)?;
    if let Some(c) = data["code"]
        .as_i64()
        .filter(|&c| c > 0 && !status.is_server_error())
    {
        return Err(Rejected(c).into());
    }
    ensure!(
        status.is_success() && data["code"] == 0 && data["data"].is_object(),
        "invalid KAP envelope"
    );
    Ok(data["data"].take())
}

pub(super) struct Kap {
    home: PathBuf,
    harness: &'static str,
    info: Instance,
    token: Zeroizing<String>,
    client: Client,
    files: AtomicBool,
}

impl Kap {
    pub async fn connect(home: &Path, harness: &'static str) -> Result<Option<Arc<Self>>> {
        let Some(info) = registry(home, harness)? else {
            return Ok(None);
        };
        let raw = Zeroizing::new(String::from_utf8(files::read(
            &home.join("server.token"),
            8192,
        )?)?);
        let token = raw.trim();
        ensure!(
            !token.is_empty() && token.len() <= 4096 && token.bytes().all(|b| b.is_ascii_graphic()),
            "invalid Kimi token"
        );
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(5))
            .build()?;
        let host = Arc::new(Self {
            home: home.into(),
            harness,
            info,
            token: Zeroizing::new(token.to_owned()),
            client,
            files: AtomicBool::new(false),
        });
        host.verify().await?;
        Ok(Some(host))
    }
    pub async fn verify(&self) -> Result<()> {
        ensure!(
            registry(&self.home, self.harness)?.as_ref() == Some(&self.info),
            "Kimi instance changed"
        );
        let m = self.get("meta").await?;
        ensure!(
            m["server_id"] == self.info.server
                && m["product"] == self.info.product
                && m["server_version"] == self.info.version
                && m["kimi_agent_protocol_version"] == "1.0.0"
                && m["dangerous_bypass_auth"] == false
                && m["capabilities"]["websocket"] == true
                && Path::new(field(&m, "home_dir")?) == self.home,
            "unverified Kimi host"
        );
        self.files
            .store(m["capabilities"]["file_upload"] == true, Ordering::Relaxed);
        Ok(())
    }
    pub fn supports_files(&self) -> bool {
        self.files.load(Ordering::Relaxed)
    }
    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        self.client
            .request(method, format!("http://{}/api/v1/{path}", self.info.host))
            .bearer_auth(self.token.as_str())
    }
    pub async fn get(&self, path: &str) -> Result<V> {
        envelope(
            self.request(reqwest::Method::GET, path).send().await?,
            LIMIT,
        )
        .await
    }
    pub async fn post(&self, path: &str, body: V) -> Result<V> {
        envelope(
            self.request(reqwest::Method::POST, path)
                .json(&body)
                .send()
                .await?,
            LIMIT,
        )
        .await
    }
    pub async fn upload(&self, name: &str, mime: &str, data: Vec<u8>) -> Result<V> {
        let size = data.len();
        ensure!(
            self.supports_files() && (1..=MAX_FILE).contains(&size),
            "invalid attachment"
        );
        let part = multipart::Part::bytes(data)
            .file_name(name.to_owned())
            .mime_str(mime)?;
        let resp = self
            .request(reqwest::Method::POST, "files")
            .timeout(Duration::from_secs(20))
            .multipart(multipart::Form::new().part("file", part))
            .send()
            .await?;
        let row = envelope(resp, 65536).await?;
        static MIME: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9.+_-]+/[a-zA-Z0-9.+_-]+$").unwrap());
        let typ = field(&row, "media_type")?;
        ensure!(
            valid_file(field(&row, "id")?)
                && row["size"] == size
                && !field(&row, "name")?.is_empty()
                && typ.len() <= 128
                && MIME.is_match(typ),
            "invalid KAP upload"
        );
        Ok(row)
    }
    pub async fn download(&self, id: &str, file: &str, size: Option<u64>) -> Result<Vec<u8>> {
        ensure!(
            self.supports_files() && valid_id(id) && valid_file(file),
            "invalid KAP media"
        );
        let resp = self
            .request(reqwest::Method::GET, &format!("sessions/{id}/media/{file}"))
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        ensure!(resp.status() == 200, "KAP media unavailable");
        let data = bytes(resp, MAX_FILE).await?;
        ensure!(
            size.is_none_or(|n| n == data.len() as u64),
            "incomplete KAP media"
        );
        Ok(data)
    }
    pub async fn subscribe(&self, id: &str) -> Result<Socket> {
        ensure!(valid_id(id), "invalid session");
        let mut req = format!("ws://{}/api/v1/ws", self.info.host).into_client_request()?;
        let mut auth: tokio_tungstenite::tungstenite::http::HeaderValue =
            format!("Bearer {}", self.token.as_str()).parse()?;
        auth.set_sensitive(true);
        req.headers_mut().insert("authorization", auth);
        let config = WebSocketConfig::default()
            .max_message_size(Some(LIMIT))
            .max_frame_size(Some(LIMIT));
        let tcp = TcpStream::connect(&self.info.host).await?;
        let (mut ws, _) = tokio_tungstenite::client_async_with_config(req, tcp, Some(config))
            .await
            .map_err(|_| anyhow!("KAP upgrade failed"))?;
        let request = uid();
        ws.send(Message::text(
            json!({"type":"subscribe","request_id":request,"session_id":id,"agent_ids":["main"]})
                .to_string(),
        ))
        .await?;
        loop {
            if let Some(v) = receive(&mut ws).await? {
                if v["type"] == "response" && v["request_id"] == request {
                    ensure!(v["code"] == 0, "KAP subscription rejected");
                    return Ok(ws);
                }
            }
        }
    }
    pub async fn fresh_goal(&self, id: &str) -> Result<V> {
        timeout(Duration::from_secs(3), async {
            let mut ws = self.subscribe(id).await?;
            loop {
                if let Some(mut e) = receive(&mut ws).await? {
                    if e["type"] == "goal" && e["agent_id"] == "main" && e["session_id"] == id {
                        ensure!(e["goal"].is_object(), "no current goal");
                        return Ok(e["goal"].take());
                    }
                }
            }
        })
        .await?
    }
}

pub(super) type Socket = WebSocketStream<TcpStream>;
pub(super) async fn receive(ws: &mut Socket) -> Result<Option<V>> {
    let frame = ws
        .next()
        .await
        .ok_or_else(|| anyhow!("KAP stream ended"))??;
    match frame {
        Message::Pong(_) => Ok(None),
        Message::Ping(_) => {
            ws.flush().await?;
            Ok(Some(V::Null))
        }
        Message::Text(_) | Message::Binary(_) => {
            let v: V = serde_json::from_slice(&frame.into_data())?;
            ensure!(v.is_object(), "invalid KAP event");
            if v["type"] == "ping" {
                ws.send(Message::text(r#"{"type":"pong"}"#)).await?;
                return Ok(Some(V::Null));
            }
            Ok(Some(v))
        }
        _ => bail!("KAP stream closed"),
    }
}

#[cfg(windows)]
fn desktop_exe() -> Option<PathBuf> {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ};
    let key: Vec<_> =
        r"Software\Microsoft\Windows\CurrentVersion\Uninstall\8e1a5331-d39b-57b9-8da5-3dc7219b2990"
            .encode_utf16()
            .chain([0])
            .collect();
    let name: Vec<_> = "DisplayIcon".encode_utf16().chain([0]).collect();
    let mut value = [0u16; 4096];
    let mut len = std::mem::size_of_val(&value) as u32;
    // SAFETY: Both names are NUL-terminated and len is the output buffer's byte length.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            name.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            value.as_mut_ptr().cast(),
            &mut len,
        )
    };
    if status == 0 {
        let path = String::from_utf16(&value[..len as usize / 2]).ok()?;
        let path = path.trim_end_matches('\0').trim();
        return Some(PathBuf::from(
            path.strip_suffix(",0").unwrap_or(path).trim_matches('"'),
        ));
    }
    let local = std::env::var_os("LOCALAPPDATA")?;
    Some(default_desktop(Path::new(&local)))
}

#[cfg(windows)]
fn default_desktop(local: &Path) -> PathBuf {
    // Keep generated paths in native spelling. The canonical parent check
    // below deliberately rejects aliases, including in registry values.
    local.join(r"Programs\Kimi Code\Kimi Code.exe")
}

#[cfg(windows)]
pub(super) fn executable(harness: &str, user: &Path) -> Option<PathBuf> {
    let desktop = harness == DESKTOP;
    let path = if desktop {
        desktop_exe()?
    } else {
        user.join(r".kimi-code\bin\kimi.exe")
    };
    let base = path.parent()?;
    let expected = if desktop { "Kimi Code.exe" } else { "kimi.exe" };
    if !path.is_absolute()
        || !path.file_name()?.to_str()?.eq_ignore_ascii_case(expected)
        || !fs::symlink_metadata(&path).ok()?.is_file()
    {
        return None;
    }
    let root = crate::common::directory(base).ok()?.0;
    if !root.to_str()?.eq_ignore_ascii_case(base.to_str()?) {
        return None;
    }
    if desktop
        && !fs::symlink_metadata(base.join("resources/app.asar"))
            .ok()?
            .is_file()
    {
        return None;
    }
    Some(path)
}

#[cfg(all(windows, test))]
#[test]
fn windows_install_paths_match_their_canonical_parents() {
    let temp = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(temp.path()).unwrap();
    let web = home.join(".kimi-code").join("bin").join("kimi.exe");
    fs::create_dir_all(web.parent().unwrap()).unwrap();
    assert!(executable(WEB, &home).is_none());
    fs::write(&web, []).unwrap();
    assert_eq!(executable(WEB, &home), Some(web));
    assert!(executable(WEB, &home.join(".kimi-code").join("..")).is_none());

    // Cover the fallback independently of any real Desktop registration.
    let desktop = default_desktop(&home);
    let base = desktop.parent().unwrap();
    fs::create_dir_all(base).unwrap();
    assert_eq!(
        base.as_os_str(),
        dunce::canonicalize(base).unwrap().as_os_str()
    );
}

#[cfg(unix)]
pub(super) fn executable(harness: &str, user: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    fn trusted(p: &Path) -> Option<PathBuf> {
        let md = p.symlink_metadata().ok()?;
        (md.is_file()
            && md.mode() & 0o111 != 0
            && md.mode() & 0o022 == 0
            && (md.uid() == 0 || md.uid() == unsafe { libc::geteuid() }))
        .then(|| p.to_owned())
    }
    if harness == DESKTOP {
        let contents = Path::new("/Applications/Kimi Code.app/Contents");
        let bin = contents.join("MacOS/Kimi Code");
        if !cfg!(target_os = "macos")
            || bin.canonicalize().ok()? != bin
            || !contents
                .join("Resources/app.asar")
                .symlink_metadata()
                .ok()?
                .is_file()
        {
            return None;
        }
        return trusted(&bin);
    }
    [
        ".kimi-code/bin",
        ".local/bin",
        ".npm-global/bin",
        "bin",
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
    ]
    .into_iter()
    .find_map(|dir| {
        let bin = user.join(dir).join("kimi").canonicalize().ok()?;
        if bin.starts_with(user) || bin.starts_with("/usr") || bin.starts_with("/opt") {
            trusted(&bin)
        } else {
            None
        }
    })
}
fn command(bin: &Path, user: &Path, home: &Path) -> Command {
    let mut cmd = Command::new(bin);
    for (name, _) in std::env::vars_os() {
        let k = name.to_string_lossy().to_ascii_uppercase();
        if k != "CODEX_HOME"
            && ["CHAMBER_", "RH_", "CHATGPT_", "CODEX_"]
                .iter()
                .any(|s| k.starts_with(s))
        {
            cmd.env_remove(name);
        }
    }
    #[cfg(windows)]
    cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    cmd.env("KIMI_CODE_HOME", home)
        .current_dir(user)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    cmd
}

/// Explicit resume only. Neither project path nor draft is supplied to the executable.
pub(super) async fn wake(
    user: &Path,
    home: &Path,
    harness: &'static str,
    preflight: impl Fn() -> Result<()>,
    submitted: &mut bool,
) -> Result<Arc<Kap>> {
    if let Some(h) = Kap::connect(home, harness).await? {
        return Ok(h);
    }
    let bin = executable(harness, user).ok_or_else(|| anyhow!("missing Kimi"))?;
    preflight()?;
    let mut cmd = command(&bin, user, home);
    if harness == WEB {
        let v = timeout(
            Duration::from_secs(4),
            command(&bin, user, home)
                .arg("--version")
                .kill_on_drop(true)
                .output(),
        )
        .await??;
        ensure!(
            v.status.success()
                && v.stdout.len() < 8192
                && supported(WEB, std::str::from_utf8(&v.stdout)?.trim()),
            "unsupported Kimi"
        );
        let port = std::net::TcpListener::bind(("127.0.0.1", 0))?
            .local_addr()?
            .port();
        cmd.args([
            "web",
            "--no-open",
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
        ]);
    }
    if let Some(h) = Kap::connect(home, harness).await? {
        return Ok(h);
    }
    ensure!(
        executable(harness, user).as_ref() == Some(&bin),
        "Kimi installation changed"
    );
    preflight()?;
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(
        windows_sys::Win32::System::Threading::CREATE_NO_WINDOW
            | windows_sys::Win32::System::Threading::CREATE_NEW_PROCESS_GROUP,
    );
    let mut child = cmd.stdout(Stdio::null()).spawn()?;
    *submitted = true;
    // Native services outlive the adapter, including a failed or revoked resume.
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    let until = Instant::now() + Duration::from_secs(12);
    while Instant::now() < until {
        sleep(Duration::from_millis(200)).await;
        if let Ok(Some(h)) = Kap::connect(home, harness).await {
            return Ok(h);
        }
    }
    bail!("unconfirmed Kimi start")
}
