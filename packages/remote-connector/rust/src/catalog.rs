//! AGENT-CODE-HOOK | Remote Harness §12.18, §12.21, §12.45.
//! A project has one opaque ID shared by native clients. Rebuilding a directory
//! or moving its inode must never bypass a project exclusion.
use crate::{
    adapter::{uid, Grant},
    common::directory,
    device::{grant, Device, ANTIGRAVITY, HARNESSES},
    journal::Journal,
};
use anyhow::{ensure, Result};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
};
pub struct Catalog {
    pub ready: Value,
    pub(crate) auto: bool,
    groups: HashSet<&'static str>,
    all: Vec<Grant>,
    denied: HashSet<String>,
    pub pending: BTreeMap<String, Value>,
    missing: HashSet<String>,
}
fn valid(g: &Grant) -> bool {
    directory(&g.cwd).is_ok_and(|(p, i)| g.cwd == p && g.identity == i)
}
fn key(g: &Grant) -> String {
    g.view["workspaceId"].as_str().unwrap().into()
}
impl Catalog {
    pub fn new(d: &Device, j: &mut Journal, ready: Value) -> Result<Self> {
        let policy = &ready["discovery"];
        let auto = policy["mode"] == "all";
        ensure!(auto || !d.grants.is_empty(), "missing approval");
        let mut groups = HashSet::new();
        for h in HARNESSES {
            if (h == "deepseek-harness" && ready["dsh"] != true)
                || (h == "antigravity"
                    && (!ANTIGRAVITY || ready["antigravity"] != true || ready["offline"] != true))
                || (h == "claude-code" && ready["claude"] != true)
            {
                continue;
            }
            if if auto {
                !policy["excludedHarnesses"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|v| v == h)
            } else {
                d.grants.iter().any(|g| g.view["harness"] == h)
            } {
                groups.insert(h);
            }
        }
        let denied = policy["excludedProjects"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p.as_str().map(str::to_owned))
            .collect();
        let mut all = if auto { j.grants()? } else { d.grants.clone() };
        if auto {
            for g in &d.grants {
                if all.iter().any(|v| v.matches(&g.view)) {
                    continue;
                }
                let project = all
                    .iter()
                    .find(|v| v.identity == g.identity)
                    .map(|x| x.view["projectId"].clone())
                    .unwrap_or_else(|| Value::String(uid()));
                let mut pinned = g.clone();
                pinned.view["projectId"] = project;
                j.remember(&pinned)?;
                all.push(pinned);
            }
        }
        let mut out = Self {
            auto,
            ready,
            groups,
            denied,
            all,
            pending: BTreeMap::new(),
            missing: HashSet::new(),
        };
        out.announce();
        Ok(out)
    }
    pub fn announce(&mut self) {
        self.pending.clear();
        self.missing.clear();
        if !self.auto {
            return;
        }
        for g in &self.all {
            if self.in_scope(g) {
                if valid(g) {
                    self.pending.insert(key(g), g.view.clone());
                } else {
                    self.missing.insert(key(g));
                }
            }
        }
    }
    pub fn enabled(&self, h: &str) -> bool {
        self.groups.contains(h)
    }
    fn in_scope(&self, g: &Grant) -> bool {
        self.enabled(g.view["harness"].as_str().unwrap_or_default())
            && !g.view["projectId"]
                .as_str()
                .is_some_and(|p| self.denied.contains(p))
    }
    pub fn find(&self, t: &Value) -> Option<&Grant> {
        self.all
            .iter()
            .find(|g| g.matches(t) && self.in_scope(g) && valid(g))
    }
    pub fn grants(&self, h: &str) -> Vec<Grant> {
        self.all
            .iter()
            .filter(|g| g.view["harness"] == h && self.in_scope(g) && valid(g))
            .cloned()
            .collect()
    }
    pub fn resolve(&mut self, j: &mut Journal, h: &str, path: &Path) -> Result<Option<Grant>> {
        if !self.enabled(h) {
            return Ok(None);
        }
        let (cwd, identity) = directory(path)?;
        let mut project = None;
        let mut installation = None;
        for g in &self.all {
            if g.view["harness"] == h {
                installation = g.view["installationId"].as_str();
            }
            if g.cwd == cwd
                || g.identity == identity
                || (cfg!(windows)
                    && g.cwd
                        .to_string_lossy()
                        .eq_ignore_ascii_case(&cwd.to_string_lossy()))
            {
                if g.cwd != cwd || g.identity != identity {
                    return Ok(None);
                }
                if g.view["harness"] == h {
                    if !self.in_scope(g) {
                        return Ok(None);
                    }
                    if self.missing.remove(&key(g)) {
                        self.pending.insert(key(g), g.view.clone());
                    }
                    return Ok(Some(g.clone()));
                }
                project = g.view["projectId"].as_str();
            }
        }
        if !self.auto || project.is_some_and(|p| self.denied.contains(p)) {
            return Ok(None);
        }
        let (new_project, new_installation) = (uid(), uid());
        let g = grant(
            cwd,
            identity,
            h,
            installation.unwrap_or(&new_installation),
            Some(project.unwrap_or(&new_project)),
        )?;
        j.remember(&g)?;
        self.pending.insert(key(&g), g.view.clone());
        self.all.push(g.clone());
        Ok(Some(g))
    }
}
#[test]
fn exclusions_follow_identity_across_clients() -> Result<()> {
    use crate::device::Codex;
    use serde_json::json;
    let tmp = tempfile::tempdir()?;
    let dir = dunce::canonicalize(tmp.path())?;
    let project = dir.join("project");
    std::fs::create_dir(&project)?;
    let mut j = Journal::open(&dir.join("db"), &uid(), [5; 32], true)?;
    let d = Device::prepare("https://example.org", &[], &[], Codex::Auto)?;
    let mut r = json!({"discovery":{"mode":"all","revision":1,"excludedHarnesses":[],"excludedProjects":[]}});
    let mut c = Catalog::new(&d, &mut j, r.clone())?;
    let a = c.resolve(&mut j, "codex", &project)?.unwrap();
    let b = c.resolve(&mut j, "kimi-web", &project)?.unwrap();
    assert_eq!(a.view["projectId"], b.view["projectId"]);
    assert_ne!(a.view["workspaceId"], b.view["workspaceId"]);
    assert!(!c.enabled("claude-code"));
    r["discovery"]["excludedProjects"] = json!([a.view["projectId"]]);
    let mut c = Catalog::new(&d, &mut j, r)?;
    assert!(c.find(&b.view).is_none());
    assert!(c.pending.is_empty());
    assert!(c.resolve(&mut j, "kimi-desktop", &project)?.is_none());
    std::fs::rename(&project, dir.join("moved"))?;
    std::fs::create_dir(&project)?;
    assert!(c.resolve(&mut j, "codex", &project)?.is_none());
    assert!(c.resolve(&mut j, "codex", &dir.join("moved"))?.is_none());
    Ok(())
}
