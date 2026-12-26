//! AGENT-CODE-HOOK | Remote Harness §12.9, §12.33–34.
//! A key identifies this OS account to one API origin. Never derive it from a
//! hardware identifier, send the secret to the API or put it in binding.v1.
use crate::{device::origin, vault};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ed25519_dalek::{Signer, SigningKey};
use reqwest::header::{HeaderMap, HeaderValue};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use zeroize::{Zeroize, Zeroizing};

#[derive(Serialize, Deserialize)]
struct Secret {
    version: u8,
    server: String,
    seed: [u8; 32],
}
impl Drop for Secret {
    fn drop(&mut self) {
        self.seed.zeroize();
    }
}

/// Resolve by actual installation path. Login, manager and trial workers pass
/// --state-dir internally, including for the standard system location.
pub(super) struct Site {
    pub server: String,
    pub profile: PathBuf,
    secret: PathBuf,
}
impl Site {
    /// Login services can have a different XDG_STATE_HOME from the installing
    /// shell. An existing standard installation has its account beside the
    /// runtime. An isolated profile always keeps its own account inside it.
    pub fn account(dir: &Path) -> Result<PathBuf> {
        vault::private(dir, false)?;
        let parent = dir.parent().context("missing account root")?;
        let custom = dir.join("account");
        if dir == vault::state_dir()? {
            return Ok(parent.to_owned());
        }
        #[cfg(target_os = "linux")]
        if dir.ends_with("agent-chamber/remote-connector")
            && !custom.try_exists()?
            && dir.join(crate::device::CREDENTIAL).try_exists()?
            && parent.join("profiles").try_exists()?
        {
            let current = crate::device::Device::read(dir)?;
            let site = Self::at(parent, &current.server)?;
            crate::profile::verify_account(&site, &current)?;
            return Ok(parent.to_owned());
        }
        Ok(custom)
    }
    pub fn at(base: &Path, server: &str) -> Result<Self> {
        let server = origin(server)?;
        let id = hex::encode(Sha256::digest(server.as_bytes()));
        Ok(Self {
            server,
            profile: base.join("profiles").join(&id),
            secret: base.join("identity").join(format!("{id}.v1")),
        })
    }
    pub fn open(dir: &Path, server: &str) -> Result<Self> {
        let base = Self::account(dir)?;
        let site = Self::at(&base, server)?;
        vault::private(&base.join("identity"), true)?;
        vault::private(&site.profile, true)?;
        Ok(site)
    }
    pub fn has_identity(&self) -> Result<bool> {
        match self.secret.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            other => {
                ensure!(other?.is_file(), "unsafe device identity");
                Ok(true)
            }
        }
    }
    /// Creation is permitted for a new browser flow or a pre-identity Rust
    /// migration. A damaged file is never treated as a missing file.
    pub fn identity(&self, create: bool) -> Result<Identity> {
        if !self.has_identity()? {
            ensure!(
                create,
                "本机身份文件缺失。请先卸载，再运行 chamber-connector pair --reauthorize --server <原站点>，由本人确认恢复。"
            );
            let secret = Secret {
                version: 1,
                server: self.server.clone(),
                seed: rand::random(),
            };
            let sealed = vault::protect(true, &Zeroizing::new(serde_json::to_vec(&secret)?))?;
            // Another creator may have won. Always read the persisted winner.
            if let Err(e) = vault::atomic(&self.secret, &sealed, false) {
                if !self.secret.try_exists()? {
                    return Err(e);
                }
            }
        }
        vault::private(
            self.secret.parent().context("missing identity root")?,
            false,
        )?;
        let plain = Zeroizing::new(vault::protect(false, &vault::read(&self.secret, 4096)?)?);
        let secret: Secret = serde_json::from_slice(&plain).context("invalid device identity")?;
        ensure!(
            secret.version == 1 && secret.server == self.server,
            "incompatible or misplaced device identity"
        );
        Ok(Identity(SigningKey::from_bytes(&secret.seed)))
    }
}

pub(super) struct Identity(SigningKey);
impl Identity {
    pub fn public(&self) -> [u8; 32] {
        self.0.verifying_key().to_bytes()
    }
    pub fn start(&self) -> Result<HeaderMap> {
        let mut headers = HeaderMap::new();
        headers.insert(
            "X-Chamber-Identity",
            URL_SAFE_NO_PAD.encode(self.public()).parse()?,
        );
        Ok(headers)
    }
    pub fn claim(&self, code: &str, approval: &str, token: &str) -> Result<HeaderMap> {
        self.sign(&["chamber.remote.claim.v1", code, approval, token])
    }
    pub fn connect(&self, endpoint: &str, token: &str) -> Result<HeaderMap> {
        self.sign(&["chamber.remote.identity.v1", endpoint, token])
    }
    fn sign(&self, fields: &[&str]) -> Result<HeaderMap> {
        let payload = Zeroizing::new(serde_json::to_vec(fields)?);
        let signature = self.0.sign(&payload);
        let mut proof: HeaderValue = URL_SAFE_NO_PAD.encode(signature.to_bytes()).parse()?;
        proof.set_sensitive(true);
        let mut headers = self.start()?;
        headers.insert("X-Chamber-Proof", proof);
        Ok(headers)
    }
}
