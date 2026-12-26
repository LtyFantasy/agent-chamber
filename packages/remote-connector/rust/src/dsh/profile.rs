//! The shipped Cordis plugin stays inside DSH. Edit only its managed YAML
//! byte range. Never read the provider settings into a remote observation.
use super::*;
use serde::{Deserialize, Serialize};
use serde_yaml::Value as Yaml;
use std::{
    fs,
    io::{Read, Write},
};

const MANAGED: &str = "chamber-remote";
const MARKER: &str = "# Agent Chamber Remote Harness (managed)";
const SOURCE: &[u8] = include_bytes!("../../../scripts/dsh-host.cjs");

/// Ordered by preference for new sessions and unclaimed histories. macOS
/// shares the session store across Desktop and Web, but not their IPC files.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(super) enum Profile {
    Desktop,
    Web,
}
impl Profile {
    pub fn supported() -> &'static [Self] {
        if cfg!(target_os = "macos") {
            &[Self::Desktop, Self::Web]
        } else if cfg!(windows) {
            &[Self::Desktop]
        } else {
            &[Self::Web]
        }
    }
    pub fn dir(self, home: &Path) -> PathBuf {
        home.join(".dsh/profiles").join(match self {
            Self::Desktop => "desktop",
            Self::Web => "web",
        })
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Descriptor {
    pub host: String,
    pub key: String,
    version: u32,
}

fn content(path: &Path) -> Result<Option<String>> {
    const MAX: u64 = 2 * 1024 * 1024;
    if !path.try_exists()? {
        ensure!(path.symlink_metadata().is_err(), "unexpected symlink");
        return Ok(None);
    }
    common::directory(path.parent().context("profile path")?)?;
    ensure!(path.symlink_metadata()?.is_file(), "invalid profile file");
    let f = fs::File::open(path)?;
    ensure!(
        f.metadata()?.len() <= MAX && common::file_ref(&f)?.1 == 1,
        "invalid Desktop file"
    );
    let mut text = String::new();
    f.take(MAX + 1).read_to_string(&mut text)?;
    ensure!(text.len() <= MAX as usize, "oversized Desktop file");
    Ok(Some(text))
}
fn replace(path: &Path, old: Option<&str>, new: &str) -> Result<()> {
    if old == Some(new) {
        return Ok(());
    }
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().context("profile path")?)?;
    tmp.write_all(new.as_bytes())?;
    tmp.as_file().sync_data()?;
    ensure!(content(path)?.as_deref() == old, "profile changed");
    if old.is_some() {
        tmp.persist(path)?;
    } else {
        tmp.persist_noclobber(path)?;
    }
    Ok(())
}

pub(super) fn descriptor(file: &Path) -> Result<Option<Descriptor>> {
    let Some(text) = content(file)? else {
        return Ok(None);
    };
    let d: Descriptor = serde_json::from_str(&text)?;
    ensure!(
        d.version == 1 && uuid(&d.host) && uuid(&d.key),
        "invalid DSH descriptor"
    );
    Ok(Some(d))
}

fn yaml(raw: &str) -> Result<Yaml> {
    serde_yaml::from_str(raw).map_err(|_| anyhow::anyhow!("invalid Desktop patch"))
}
/// Cordis may rewrite a long quoted path with escaped line continuations.
/// Match the unfolded *and* the YAML-decoded value, then delete original bytes.
fn managed(raw: &str, expected: &str) -> Option<std::ops::Range<usize>> {
    let start = raw.find(MARKER)?;
    if start > 0 && !raw[..start].ends_with('\n') {
        return None;
    }
    let mut lines = raw[start..].split_inclusive('\n');
    let first = lines.next()?;
    let next = lines.next()?;
    if first.trim_end() != MARKER || next.trim_end() != "- insert:" {
        return None;
    }
    let end = start
        + first.len()
        + next.len()
        + lines
            .take_while(|l| l.starts_with([' ', '\t']))
            .map(str::len)
            .sum::<usize>();
    let rest = format!("{}{}", &raw[..start], &raw[end..]);
    if rest.contains(MANAGED) || rest.contains(MARKER) {
        return None;
    }
    let normalized = raw[start..end].replace("\r\n", "\n");
    if normalized != expected {
        let line = regex::Regex::new(r"\\\n[ \t]+").ok()?;
        if line.replace_all(&normalized, "") != expected
            || yaml(&normalized).ok()? != yaml(expected).ok()?
        {
            return None;
        }
    }
    Some(start..end)
}

pub(super) fn prepare(home: &Path, kind: Profile, remove: bool) -> Result<Option<PathBuf>> {
    let dir = kind.dir(home);
    if !dir.try_exists()? {
        return Ok(None);
    }
    let (dir, _) = common::directory(&dir)?;
    let Some(raw_manifest) = content(&dir.join("package.json"))? else {
        return Ok(None);
    };
    let manifest: Value = serde_json::from_str(&raw_manifest)?;
    let (name, bundle) = if kind == Profile::Desktop {
        ("dsh-profile-desktop", "@deepseek-ai/dsh-desktop-host")
    } else {
        ("dsh-profile-web", "@deepseek-ai/dsh-web-app")
    };
    if manifest["name"] != name
        || !manifest["dsh"]["profile"]["bundles"]
            .as_array()
            .is_some_and(|a| a.iter().any(|x| x == bundle))
    {
        return Ok(None);
    }
    let folder = dir.join(MANAGED);
    let plugin = folder.join("host.cjs");
    let file = folder.join("connection.json");
    let patch = dir.join("cordis.patch.yml");
    let old = content(&patch)?;
    let raw = old.as_deref().unwrap_or("");
    let path = serde_json::to_string(
        &plugin
            .to_str()
            .context("non-UTF8 plugin path")?
            .replace('\\', "/"),
    )?;
    let block = format!("{MARKER}\n- insert:\n    - id: {MANAGED}\n      name: {path}\n");
    let existing = managed(raw, &block);
    if folder.try_exists()? {
        vault::private(&folder, false)?;
    }
    let prior = content(&plugin)?;
    if prior.as_deref().is_some_and(|source| {
        !source
            .replace("\r\n", "\n")
            .starts_with("'use strict';\n\n// Agent Chamber / Remote Harness §10.4")
    }) {
        return Ok(None);
    }
    let source = std::str::from_utf8(SOURCE)?;
    if remove {
        let Some(range) = existing else {
            return Ok(None);
        };
        let mut next = raw.to_owned();
        next.replace_range(range, "");
        yaml(&next)?;
        let retiring = descriptor(&file).ok().flatten().filter(|_| prior.is_some());
        replace(&patch, old.as_deref(), &next)?;
        if prior.is_some() && content(&plugin)? == prior {
            fs::remove_file(&plugin)?;
        }
        if retiring.is_some() && descriptor(&file).ok().flatten() == retiring {
            if let Err(e) = fs::remove_file(file) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(e.into());
                }
            }
        }
        return Ok(None);
    }
    if existing.is_none() {
        // A plugin left behind without its managed block means a manual opt-out.
        if prior.is_some() || raw.contains(MARKER) || raw.contains(MANAGED) {
            return Ok(None);
        }
        let mut entries = match yaml(raw)? {
            Yaml::Null => vec![],
            Yaml::Sequence(list) => list,
            _ => return Ok(None),
        };
        let empty = regex::Regex::new(r"(?m)^\[\][ \t]*(\r?)$")?;
        let prefix = empty.replace(raw, "$1");
        let next = format!(
            "{}{}{}",
            prefix,
            if !prefix.is_empty() && !prefix.ends_with('\n') {
                "\n"
            } else {
                ""
            },
            block
        );
        entries.extend(
            yaml(&block)?
                .as_sequence()
                .context("missing insert")?
                .clone(),
        );
        if yaml(&next)? != Yaml::Sequence(entries) {
            return Ok(None);
        }
        vault::private(&folder, true)?;
        replace(&plugin, None, source)?;
        if let Err(err) = replace(&patch, old.as_deref(), &next) {
            if content(&plugin)?.as_deref() == Some(source)
                && content(&patch)?.is_none_or(|s| !s.contains(MANAGED))
            {
                fs::remove_file(&plugin)?;
            }
            return Err(err);
        }
    } else {
        vault::private(&folder, false)?;
        replace(&plugin, prior.as_deref(), source)?;
    }
    Ok(Some(file))
}
