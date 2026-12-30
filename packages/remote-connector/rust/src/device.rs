//! Device binding, immutable grants and profile pinning. Transport and policy
//! are separate so scope changes cannot silently move a native identity.
use crate::{
    adapter::{uid, Endpoint, Grant},
    common::directory,
    journal::Journal,
    vault, wire,
};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};
use url::Url;
pub const HARNESSES: [&str; 6] = [
    "codex",
    "kimi-desktop",
    "kimi-web",
    "deepseek-harness",
    "claude-code",
    "antigravity",
];
/// Keep the full wire list for saved exclusions, even on platforms without Desktop.
pub const ANTIGRAVITY_DESKTOP: bool = cfg!(any(
    windows,
    all(target_os = "macos", target_arch = "aarch64")
));
/// Linux pairs the CLI with the same wire harness. Manifest and Sidecar stay Desktop-only.
pub(crate) const ANTIGRAVITY: bool =
    ANTIGRAVITY_DESKTOP || cfg!(all(target_os = "linux", target_arch = "x86_64"));
pub const CREDENTIAL: &str = "binding.v1";
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum Codex {
    Auto,
    Proxy(PathBuf),
    External { url: String, token: String },
    Desktop,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct Device {
    pub server: String,
    pub web: String,
    pub token: String,
    pub endpoint_id: String,
    pub stream: String,
    pub key: [u8; 32],
    pub grants: Vec<Grant>,
    pub excluded: Vec<String>,
    /// An old selection enumerated only the original clients, even if no exclusions were stored.
    #[serde(default)]
    pub antigravity_aware: bool,
    pub home: PathBuf,
    pub kimi: PathBuf,
    pub codex: PathBuf,
    pub transport: Codex,
}
pub fn origin(s: &str) -> Result<String> {
    let u = Url::parse(s)?;
    ensure!(
        (u.scheme() == "https" || u.scheme() == "http" && local(&u))
            && u.host_str().is_some()
            && u.username().is_empty()
            && u.password().is_none()
            && u.path() == "/"
            && u.query().is_none()
            && u.fragment().is_none(),
        "use an HTTPS origin or local development origin"
    );
    Ok(u.origin().ascii_serialization())
}
fn local(u: &Url) -> bool {
    matches!(u.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"))
}
impl Codex {
    pub fn external(url: &str, token: &str) -> Result<Self> {
        let u = Url::parse(url)?;
        ensure!(
            u.scheme() == "ws"
                && local(&u)
                && u.port().is_some()
                && u.username().is_empty()
                && u.password().is_none()
                && u.fragment().is_none()
                && u.query().is_none()
                && !token.is_empty()
                && token.len() <= 4096
                && token.as_bytes().iter().all(u8::is_ascii_graphic),
            "expected authenticated loopback WebSocket"
        );
        Ok(Self::External {
            url: url.into(),
            token: token.into(),
        })
    }
    pub fn endpoint(&self, home: &Path) -> Option<Endpoint> {
        if let Self::External { url, token } = self {
            Some(Endpoint {
                url: url.clone(),
                token: token.clone(),
                home: home.to_owned(),
            })
        } else {
            None
        }
    }
}
/// CLI harness names may be repeated or comma separated. Require an explicit,
/// unambiguous set when restricting projects and never serialize a local path.
pub fn selection(names: &[String], fixed: bool) -> Result<Vec<&'static str>> {
    let mut set = HashSet::new();
    for s in names.iter().flat_map(|v| v.split(',')) {
        ensure!(
            HARNESSES.contains(&s) && (ANTIGRAVITY || s != "antigravity") && set.insert(s),
            "invalid or repeated harness"
        );
    }
    if set.is_empty() && fixed {
        set.insert("codex");
    }
    ensure!(
        !fixed || !(set.contains("kimi-desktop") && set.contains("kimi-web")),
        "select one Kimi installation for fixed projects"
    );
    Ok(HARNESSES
        .into_iter()
        .filter(|h| (ANTIGRAVITY || *h != "antigravity") && (set.is_empty() || set.contains(h)))
        .collect())
}
pub fn grant(
    cwd: PathBuf,
    identity: String,
    h: &str,
    installation: &str,
    project: Option<&str>,
) -> Result<Grant> {
    let label = cwd
        .file_name()
        .and_then(|s| s.to_str())
        .context("project label")?;
    ensure!(
        !label.trim().is_empty()
            && label.encode_utf16().count() <= 256
            && !label.contains(['\\', '/'])
            && !label.chars().any(char::is_control),
        "invalid workspace label"
    );
    let mut view = json!({"installationId":installation,"workspaceId":uid(),"label":label,"create":h != "antigravity","harness":h});
    if let Some(p) = project {
        view["projectId"] = json!(p);
        wire::encode(&json!({"type":"catalog","workspaces":[&view]}))?;
    }
    Ok(Grant {
        view,
        cwd,
        identity,
    })
}
fn profile(k: &str, d: PathBuf) -> Result<PathBuf> {
    let p = std::env::var_os(k).map(PathBuf::from).unwrap_or(d);
    ensure!(p.is_absolute(), "expected absolute native profile");
    if p.try_exists()? {
        Ok(dunce::canonicalize(p)?)
    } else {
        Ok(p)
    }
}
impl Device {
    pub fn prepare(
        server: &str,
        paths: &[PathBuf],
        names: &[String],
        transport: Codex,
    ) -> Result<Self> {
        let server = origin(server)?;
        let selected = selection(names, !paths.is_empty())?;
        let excluded = HARNESSES
            .iter()
            .filter(|h| !selected.contains(h))
            .map(|s| s.to_string())
            .collect();
        ensure!(paths.len() * selected.len() <= 128, "too many workspaces");
        let mut seen = HashSet::new();
        let mut roots = vec![];
        for p in paths {
            let (cwd, identity) = directory(p)?;
            ensure!(seen.insert(identity.clone()), "duplicate workspace");
            roots.push((cwd, identity));
        }
        let mut grants = vec![];
        for h in selected {
            let installation = uid();
            for (cwd, id) in &roots {
                grants.push(grant(cwd.clone(), id.clone(), h, &installation, None)?);
            }
        }
        let home = vault::home()?;
        Ok(Self {
            web: server.clone(),
            server,
            token: String::new(),
            endpoint_id: String::new(),
            stream: uid(),
            key: rand::random(),
            grants,
            excluded,
            antigravity_aware: true,
            kimi: profile("KIMI_CODE_HOME", home.join(".kimi-code"))?,
            codex: profile("CODEX_HOME", home.join(".codex"))?,
            home,
            transport,
        })
    }
    fn excludes(&self, harness: &str) -> bool {
        (!self.antigravity_aware && harness == "antigravity")
            || self.excluded.iter().any(|x| x == harness)
    }
    /// A retry after browser approval may repeat, but cannot widen, its
    /// original project/harness selection. Paths are pinned to file identity.
    pub fn matches_selection(&self, paths: &[PathBuf], names: &[String]) -> Result<bool> {
        if !names.is_empty() {
            let selected = selection(names, !self.grants.is_empty())?;
            if HARNESSES
                .iter()
                .any(|h| selected.contains(h) == self.excludes(h))
            {
                return Ok(false);
            }
        }
        if !paths.is_empty() {
            let set = paths
                .iter()
                .map(|p| directory(p))
                .collect::<Result<HashSet<_>>>()?;
            let granted = self
                .grants
                .iter()
                .map(|g| (g.cwd.clone(), g.identity.clone()))
                .collect::<HashSet<_>>();
            if set.len() != paths.len() || set != granted {
                return Ok(false);
            }
        }
        Ok(true)
    }
    pub fn workspaces(&self) -> Vec<&Value> {
        self.grants.iter().map(|g| &g.view).collect()
    }
    /// Rebuild a browser request from a validated profile. Preserve the
    /// original scope and native profiles, never reuse a token or a stream.
    pub fn recovery_request(&self) -> Result<Self> {
        let mut paths = vec![];
        for grant in &self.grants {
            if !paths.contains(&grant.cwd) {
                paths.push(grant.cwd.clone());
            }
        }
        let harnesses: Vec<_> = HARNESSES
            .iter()
            .filter(|h| !self.excludes(h))
            .map(|h| h.to_string())
            .collect();
        ensure!(
            !harnesses.is_empty() && self.matches_selection(&paths, &harnesses)?,
            "原项目目录或客户端已改变。请用 pair --reauthorize --server <原站点> 明确选择新的范围。"
        );
        let mut request = Self::prepare(&self.server, &paths, &harnesses, self.transport.clone())?;
        request.web = self.web.clone();
        request.kimi = self.kimi.clone();
        request.codex = self.codex.clone();
        Ok(request)
    }
    pub(crate) fn accept(&mut self, endpoint: &str, token: &str) -> Result<()> {
        self.endpoint_id = endpoint.into();
        self.token = token.into();
        self.validate()
    }
    pub(crate) fn validate(&self) -> Result<()> {
        ensure!(
            origin(&self.server)? == self.server
                && origin(&self.web)? == self.web
                && uuid::Uuid::parse_str(&self.endpoint_id).is_ok()
                && uuid::Uuid::parse_str(&self.stream).is_ok()
                && !self.token.is_empty()
                && self.token.len() <= 4096
                && self.token.as_bytes().iter().all(u8::is_ascii_graphic)
                && self.home == vault::home()?,
            "wrong device profile"
        );
        Ok(())
    }
    pub(crate) fn publish(&self, dir: &Path) -> Result<()> {
        let data = vault::protect(true, &zeroize::Zeroizing::new(serde_json::to_vec(self)?))?;
        vault::atomic(&dir.join(CREDENTIAL), &data, false)
    }
    pub fn read(dir: &Path) -> Result<Self> {
        vault::private(dir, false)?;
        let bytes = vault::read(&dir.join(CREDENTIAL), 1024 * 1024)?;
        let plain = zeroize::Zeroizing::new(vault::protect(false, &bytes)?);
        let d: Self = serde_json::from_slice(&plain)?;
        d.validate()?;
        Ok(d)
    }
    pub fn journal(&self, dir: &Path, create: bool) -> Result<Journal> {
        Journal::open(
            &dir.join(format!("{}.sqlite", self.endpoint_id)),
            &self.stream,
            self.key,
            create,
        )
    }
    /// A directory, a dangling symlink or an access error is never evidence
    /// that an old journal is absent and may be replaced.
    pub fn has_journal(&self, dir: &Path) -> Result<bool> {
        match dir
            .join(format!("{}.sqlite", self.endpoint_id))
            .symlink_metadata()
        {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            other => {
                ensure!(other?.is_file(), "unsafe device journal");
                Ok(true)
            }
        }
    }
    pub fn revoke(&self, dir: &Path) -> Result<()> {
        crate::profile::revoke(dir, self)
    }
}
pub fn creation(h: &str, access: &Value) -> bool {
    if access.is_null() {
        return h == "codex" || h == "deepseek-harness";
    }
    let modes: &[&str] = match h {
        "codex" => &["native", "readOnly", "workspaceWrite", "dangerFullAccess"],
        "kimi-desktop" | "kimi-web" => &["native", "manual", "auto", "yolo"],
        "claude-code" => &["native", "manual", "plan", "acceptEdits"],
        _ => &[],
    };
    modes.contains(&access.as_str().unwrap_or_default())
}
#[test]
fn origin_and_grants() {
    for x in [
        "http://example.org",
        "https://u:x@example.com",
        "https://example.org/?q",
        "https://example.org/x",
    ] {
        assert!(origin(x).is_err());
    }
    assert_eq!(
        origin("http://127.0.0.1:123/").unwrap(),
        "http://127.0.0.1:123"
    );
    let all = selection(&[], false).unwrap();
    let supported = cfg!(any(
        windows,
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64")
    ));
    assert_eq!(all.len(), if supported { 6 } else { 5 });
    assert_eq!(all.contains(&"antigravity"), supported);
    assert_eq!(selection(&["antigravity".into()], true).is_ok(), supported);
    assert_eq!(selection(&[], true).unwrap(), vec!["codex"]);
    assert!(!creation("claude-code", &json!("yolo")));
    assert!(creation("deepseek-harness", &Value::Null));
}
