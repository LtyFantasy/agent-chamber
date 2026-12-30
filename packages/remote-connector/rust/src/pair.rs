//! AGENT-CODE-HOOK | Remote Harness §12.9, §12.18, §12.34.
//! Device and approval codes never enter a URL, the log or process arguments.
//! A repeated claim uses the exact same locally generated credential.
pub use crate::profile::{account_lease, recovery};
use crate::{
    device::{origin, Device},
    profile::Enrollment,
    vault, wire,
};
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, Utc};
use reqwest::{header::HeaderMap, Client, Response};
use serde_json::{json, Value};
use std::{io::IsTerminal, path::Path, process::Stdio, time::Duration};
use tokio::time::{sleep, timeout};

pub fn client() -> Result<Client> {
    Ok(Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .connect_timeout(Duration::from_secs(10))
        .build()?)
}
pub async fn body(mut r: Response, limit: usize) -> Result<Vec<u8>> {
    ensure!(
        r.status().is_success() && r.content_length().is_none_or(|s| s <= limit as u64),
        "unexpected response"
    );
    let mut data = vec![];
    while let Some(chunk) = r.chunk().await? {
        ensure!(data.len() + chunk.len() <= limit, "body too large");
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}
async fn post(
    client: &Client,
    server: &str,
    op: &str,
    data: &Value,
    headers: HeaderMap,
    retry: Option<Duration>,
) -> Result<Value> {
    loop {
        let mut req = client
            .post(format!("{server}/api/v1/remote/authorizations/{op}"))
            .headers(headers.clone())
            .json(data)
            .timeout(Duration::from_secs(15));
        if op == "start" {
            req = req
                .header("X-Chamber-DSH", "1")
                .header("X-Chamber-Claude", "1");
        }
        if let Ok(r) = req.send().await {
            let status = r.status();
            if status.is_success() {
                if let Ok(b) = body(r, 65536).await {
                    let v: Value = serde_json::from_slice(&b)?;
                    let d = &v["data"];
                    wire::validate(
                        match op {
                            "start" => "authorizationStartResult",
                            "poll" => "authorizationPollResult",
                            _ => "authorizationClaimResult",
                        },
                        d,
                    )?;
                    return Ok(d.clone());
                }
            } else if !status.is_server_error() && !matches!(status.as_u16(), 408 | 429) {
                bail!("authorization declined ({status})")
            }
        }
        sleep(retry.context("authorization request failed")?).await;
    }
}
fn open(url: &str) -> Result<()> {
    use std::process::Command;
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new(
            std::path::PathBuf::from(std::env::var_os("SystemRoot").context("Windows")?)
                .join("System32/rundll32.exe"),
        );
        c.creation_flags(0x08000000)
            .arg("url.dll,FileProtocolHandler");
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("/usr/bin/open");
    #[cfg(target_os = "linux")]
    let mut cmd = Command::new("/usr/bin/xdg-open");
    let mut handle = cmd
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    std::thread::spawn(move || {
        let _ = handle.wait();
    });
    Ok(())
}
pub trait Approval {
    fn show(&self, url: &str, code: &str, web: &str, expires: &str) -> Result<()>;
    fn confirm(&self, account: &str) -> Result<bool>;
}
#[derive(Clone, Copy)]
pub struct Terminal {
    pub browse: bool,
}
impl Approval for Terminal {
    fn show(&self, url: &str, code: &str, web: &str, expires: &str) -> Result<()> {
        ensure!(std::io::stderr().is_terminal(), "请在交互终端授权");
        eprintln!("请核对浏览器中的账号和设备范围，或手机扫码。请勿分享链接和授权码。\n{url}");
        if let Ok(qr) = qrcode::QrCode::new(url.as_bytes()) {
            let s = qr
                .render::<qrcode::render::unicode::Dense1x2>()
                .quiet_zone(true)
                .build();
            for line in s.lines() {
                eprintln!("\x1b[30;47m{line}\x1b[0m")
            }
        }
        eprintln!("也可在 {web}/remote 输入 {code}，再回到本机确认。到期时间 {expires}。");
        if self.browse && open(url).is_err() {
            eprintln!("未打开浏览器，请用授权链接或扫码。")
        }
        Ok(())
    }
    fn confirm(&self, account: &str) -> Result<bool> {
        ensure!(
            std::io::stdin().is_terminal() && std::io::stderr().is_terminal(),
            "请在本机交互确认"
        );
        eprintln!("远程控制请求来自账号 {account}。核对网页，一致时输入 Y 并回车。");
        let mut answer = String::new();
        std::io::stdin().read_line(&mut answer)?;
        Ok(matches!(
            answer.trim().to_ascii_lowercase().as_str(),
            "y" | "yes"
        ))
    }
}
pub async fn bind<U: Approval + Send + Sync + 'static>(
    d: &mut Device,
    dir: &Path,
    name: &str,
    web: Option<&str>,
    reauthorize: bool,
    ui: U,
) -> Result<()> {
    vault::private(dir, true)?;
    let name = name.trim();
    ensure!(
        !name.is_empty()
            && name.encode_utf16().count() <= 96
            && !name.chars().any(char::is_control),
        "invalid device name"
    );
    let client = client()?;
    let server = d.server.clone();
    let web = origin(web.unwrap_or(&server))?;
    d.web = web.clone();
    let enrollment = Enrollment::open(dir, &server, reauthorize)?;
    if let Some(approved) = enrollment.resume(dir)? {
        eprintln!("已恢复上次批准的配对，沿用当时确认的授权范围。");
        *d = approved;
        return Ok(());
    }
    let mut request = json!({"name":name,"workspaces":d.workspaces()});
    if d.grants.is_empty() {
        // An older server rejects unknown exclusions. Without the capability
        // header a new server keeps Antigravity out of this request as well.
        request["discovery"] = json!({"excludedHarnesses":d.excluded.iter().filter(|h|h.as_str()!="antigravity").collect::<Vec<_>>()});
    }
    let mut headers = enrollment.key.start()?;
    if d.antigravity_aware && !d.excluded.iter().any(|h| h == "antigravity") {
        headers.insert("X-Chamber-Antigravity", "1".parse()?);
    }
    let start = post(&client, &server, "start", &request, headers, None).await?;
    let expires = start["expiresAt"].as_str().unwrap();
    let remaining = (DateTime::parse_from_rfc3339(expires)?.with_timezone(&Utc) - Utc::now())
        .to_std()
        .context("authorization expired")?;
    let interval = Duration::from_secs(start["intervalSeconds"].as_u64().unwrap());
    let url = format!("{web}/remote#connect={}", start["linkId"].as_str().unwrap());
    let code = &start["deviceCode"];
    timeout(remaining, async {
        ui.show(&url, start["userCode"].as_str().unwrap(), &web, expires)?;
        loop {
            sleep(interval).await;
            let poll = post(
                &client,
                &server,
                "poll",
                &json!({"deviceCode":code}),
                HeaderMap::new(),
                Some(interval),
            )
            .await?;
            match poll["status"].as_str() {
                Some("pending") => continue,
                Some("approved") => {}
                _ => bail!("authorization denied or expired"),
            }
            if poll["confirmOnDevice"] == true {
                let account = poll["account"].as_str().unwrap().to_owned();
                ensure!(
                    tokio::task::spawn_blocking(move || ui.confirm(&account)).await??,
                    "account not confirmed"
                );
            }
            let token = format!("rh1_{}", URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>()));
            let proof = enrollment.key.claim(
                code.as_str().context("missing device code")?,
                poll["approvalId"].as_str().context("missing approval")?,
                &token,
            )?;
            let claim = post(
                &client,
                &server,
                "claim",
                &json!({"deviceCode":code,"approvalId":poll["approvalId"],"token":token}),
                proof,
                Some(interval),
            )
            .await?;
            return enrollment.commit(dir, d, claim["endpointId"].as_str().unwrap(), &token);
        }
    })
    .await
    .context("authorization expired")?
}
