//! AGENT-CODE-HOOK | Connector distribution §13–15. Validate the signed
//! canonical tuple before any binary GET. The site supplies no URI, public
//! key, file name, local destination or launch argument.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{pkcs8::DecodePublicKey, Signature, VerifyingKey};
use reqwest::{redirect::Policy, Client, Response};
use tempfile::NamedTempFile;
use tokio::io::AsyncWriteExt;

pub(super) const MAX_BYTES: u64 = 150 * 1024 * 1024;
const MAX_MANIFEST: u64 = 16384;
pub(super) fn target() -> Result<(&'static str, &'static str)> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Ok(("win32-x64", "windows-x64")),
        ("linux", "x86_64") => Ok(("linux-x64", "linux-x64")),
        ("macos", "aarch64") => Ok(("darwin-arm64", "macos-arm64")),
        _ => bail!("unsupported release platform"),
    }
}
pub(super) fn origin(server: &str) -> Result<String> {
    let url = url::Url::parse(server)?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"));
    ensure!(
        (url.scheme() == "https" || (local && url.scheme() == "http"))
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none(),
        "invalid update origin"
    );
    Ok(url.origin().ascii_serialization())
}
pub(crate) fn version(v: &str) -> Result<[u64; 3]> {
    let mut parsed = [0; 3];
    let mut parts = v.split('.');
    for n in &mut parsed {
        let part = parts.next().context("missing version component")?;
        ensure!(
            (1..=16).contains(&part.len())
                && (part == "0" || !part.starts_with('0'))
                && part.bytes().all(|b| b.is_ascii_digit()),
            "invalid release version"
        );
        *n = part.parse()?;
        ensure!(*n <= 9_007_199_254_740_991, "version component overflow");
    }
    ensure!(parts.next().is_none(), "invalid version");
    Ok(parsed)
}
pub(super) fn key(encoded: &str) -> Result<VerifyingKey> {
    let key = VerifyingKey::from_public_key_der(&STANDARD.decode(encoded)?)?;
    ensure!(!key.is_weak(), "invalid publisher");
    Ok(key)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Release {
    schema: u8,
    platform: String,
    version: String,
    bytes: u64,
    sha256: String,
    signature: String,
}
impl Release {
    pub fn image(&self) -> Image {
        Image {
            version: self.version.clone(),
            sha256: self.sha256.clone(),
        }
    }
    pub fn parse(body: &[u8], publisher: &str) -> Result<Self> {
        ensure!(body.len() <= MAX_MANIFEST as usize, "oversized release");
        let r: Self = serde_json::from_slice(body)?;
        ensure!(
            r.schema == 1 && r.platform == target()?.0 && (1..=MAX_BYTES).contains(&r.bytes),
            "unsupported release"
        );
        r.image().validate()?;
        ensure!(
            r.signature.len() == 88 && r.signature.ends_with("=="),
            "invalid release signature"
        );
        let bytes =
            serde_json::to_vec(&json!([r.schema, r.platform, r.version, r.bytes, r.sha256]))?;
        let signature = Signature::from_slice(&STANDARD.decode(&r.signature)?)?;
        key(publisher)?.verify_strict(&bytes, &signature)?;
        Ok(r)
    }
}
/// Transport failures and an absent channel can recover without user action.
/// A completed response with invalid signed data must remain distinguishable.
#[derive(Debug)]
struct Unavailable;
impl std::fmt::Display for Unavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("release unavailable")
    }
}
impl std::error::Error for Unavailable {}
pub(super) fn unavailable(e: &anyhow::Error) -> bool {
    e.is::<Unavailable>() || e.is::<reqwest::Error>()
}

async fn get(server: &str, asset: &str, max: u64, seconds: u64) -> Result<Response> {
    let origin = origin(server)?;
    let channel = target()?.1;
    let mut builder = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(seconds));
    if origin.starts_with("http://") {
        builder = builder.no_proxy();
    }
    let response = builder
        .build()?
        .get(format!("{origin}/connector/{channel}/{asset}"))
        .header("cache-control", "no-cache")
        .header("accept-encoding", "identity")
        .send()
        .await?;
    ensure!(response.status() == 200, Unavailable);
    ensure!(
        response.content_length().unwrap_or(0) <= max,
        "oversized release"
    );
    Ok(response)
}
pub(super) async fn manifest(server: &str, publisher: &str) -> Result<Release> {
    // Never fall back to the Node channel. The two managers have distinct state formats.
    let mut response = get(server, "rust-release.json", MAX_MANIFEST, 15).await?;
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            data.len() + chunk.len() <= MAX_MANIFEST as usize,
            "manifest too large"
        );
        data.extend_from_slice(&chunk);
    }
    Release::parse(&data, publisher)
}

/// Write into the final directory, durably flush, and return an uncommitted
/// private file. The caller revalidates both the image and installation under
/// the command lock. Dropping this future discards the temporary file.
pub(super) async fn download(
    origin: &str,
    r: &Release,
    target: &Path,
) -> Result<Option<NamedTempFile>> {
    if target.try_exists()? {
        let md = target.symlink_metadata()?;
        ensure!(md.is_file() && md.len() == r.bytes, "occupied image path");
        return Ok(None);
    }
    let dir = target.parent().context("missing release directory")?;
    vault::private(dir, false)?;
    let temp = NamedTempFile::new_in(dir)?;
    let mut file = tokio::fs::File::from_std(temp.as_file().try_clone()?);
    let name = format!(
        "chamber-connector-{}{}",
        r.version,
        std::env::consts::EXE_SUFFIX
    );
    let mut response = get(origin, &name, r.bytes, 300).await?;
    let mut total = 0u64;
    while let Some(chunk) = response.chunk().await? {
        total += chunk.len() as u64;
        ensure!(total <= r.bytes, "excess update bytes");
        file.write_all(&chunk).await?;
    }
    ensure!(total == r.bytes, "truncated update");
    file.flush().await?;
    drop(file);
    store::sync_image(temp.as_file())?;
    Ok(Some(temp))
}
