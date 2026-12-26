//! Manage exact Hook entries without rewriting other settings, comments or a
//! UTF-8 BOM. Removing or editing an installed entry is an explicit opt-out.
use super::*;
use jsonc_parser::{
    ast::Object,
    common::{Range, Ranged},
    parse_to_ast,
    tokens::Token,
    CollectOptions, ParseOptions,
};
use std::{fs, io::Write};
use wire::Connection;

pub(super) const EVENTS: [&str; 14] = [
    "SessionStart",
    "UserPromptSubmit",
    "MessageDisplay",
    "PreToolUse",
    "PermissionRequest",
    "PostToolUse",
    "PostToolUseFailure",
    "SubagentStart",
    "SubagentStop",
    "Notification",
    "Stop",
    "StopFailure",
    "Interrupt",
    "SessionEnd",
];
pub(super) const FOLDER: &str = "chamber-remote";
const LIMIT: u64 = 1024 * 1024;

fn command(dir: &Path) -> Result<String> {
    let quote = |p: &Path| -> Result<String> {
        let path = dunce::simplified(p)
            .to_str()
            .context("unsupported hook path")?;
        ensure!(
            p.is_absolute()
                && !path.contains(['"', '$', '%', '!', '`'])
                && !path.chars().any(char::is_control),
            "unsafe hook path"
        );
        Ok(format!("\"{}\"", path.replace('\\', "/")))
    };
    Ok(format!(
        "{} claude-hook {}",
        quote(&std::env::current_exe()?)?,
        quote(dir)?
    ))
}

fn entry(name: &str, cmd: &str) -> Value {
    json!({"hooks":[{"type":"command","command":cmd,"timeout":if name=="PermissionRequest"{95}else{3}}]})
}

struct Settings<'a> {
    raw: &'a str,
    root: Object<'a>,
    commas: Vec<usize>,
}
fn unique(obj: &Object<'_>) -> bool {
    let mut names = HashSet::new();
    obj.properties.iter().all(|p| names.insert(p.name.as_str()))
}
impl<'a> Settings<'a> {
    fn parse(raw: &'a str) -> Result<Self> {
        let parsed = parse_to_ast(
            raw,
            &CollectOptions {
                tokens: true,
                ..Default::default()
            },
            &ParseOptions {
                allow_comments: true,
                allow_trailing_commas: true,
                allow_loose_object_property_names: false,
                allow_missing_commas: false,
                allow_single_quoted_strings: false,
                allow_hexadecimal_numbers: false,
                allow_unary_plus_numbers: false,
            },
        )
        .map_err(|_| anyhow::anyhow!("invalid Claude settings"))?;
        let Some(jsonc_parser::ast::Value::Object(root)) = parsed.value else {
            anyhow::bail!("invalid settings")
        };
        ensure!(
            unique(&root)
                && (root.get("hooks").is_none() || root.get_object("hooks").is_some_and(unique)),
            "invalid hooks"
        );
        let commas = parsed
            .tokens
            .unwrap_or_default()
            .into_iter()
            .filter_map(|t| matches!(t.token, Token::Comma).then_some(t.range.start))
            .collect();
        Ok(Self { raw, root, commas })
    }
    fn hooks(&self) -> Option<&Object<'a>> {
        self.root.get_object("hooks")
    }
    fn enabled(&self) -> bool {
        self.root.get("disableAllHooks").is_none()
            || self
                .root
                .get_boolean("disableAllHooks")
                .is_some_and(|x| !x.value)
    }
    /// Count first, then modify only one unambiguous, exact managed entry.
    /// A user-modified command still counts as a possible conflicting handler.
    fn find(&self, name: &str, cmd: &str) -> Result<(usize, Option<usize>)> {
        let Some(hooks) = self.hooks() else {
            return Ok((0, None));
        };
        if hooks.get(name).is_none() {
            return Ok((0, None));
        }
        let arr = hooks.get_array(name).context("expected hook array")?;
        let mut count = 0;
        let mut found = None;
        for (i, item) in arr.elements.iter().enumerate() {
            let handlers = item.as_object().and_then(|o| o.get_array("hooks"));
            if handlers.is_some_and(|a| {
                a.elements.iter().any(|h| {
                    h.as_object()
                        .and_then(|obj| obj.get_string("command"))
                        .is_some_and(|v| v.value.contains(" claude-hook "))
                })
            }) {
                count += 1;
                if serde_json::from_str::<Value>(item.text(self.raw)).ok() == Some(entry(name, cmd))
                {
                    found = Some(i);
                }
            }
        }
        Ok((count, found))
    }
    fn verify(&self, cmd: &str) -> bool {
        self.enabled()
            && EVENTS
                .iter()
                .all(|n| matches!(self.find(n, cmd), Ok((1, Some(_)))))
    }
    /// Insert at the start of a container so a trailing comma or a line
    /// comment cannot consume the new entry.
    fn insert(&self, at: usize, data: String, comma: bool) -> String {
        let mut raw = self.raw.to_owned();
        raw.insert_str(at + 1, &(data + if comma { "," } else { "" }));
        raw
    }
    fn add(&self, name: &str, cmd: &str) -> String {
        let item = entry(name, cmd);
        let Some(hooks) = self.hooks() else {
            return self.insert(
                self.root.start(),
                format!(r#""hooks":{{"{name}":[{item}]}}"#),
                !self.root.properties.is_empty(),
            );
        };
        if let Some(arr) = hooks.get_array(name) {
            self.insert(arr.start(), item.to_string(), !arr.elements.is_empty())
        } else {
            self.insert(
                hooks.start(),
                format!(r#""{name}":[{item}]"#),
                !hooks.properties.is_empty(),
            )
        }
    }
    fn remove(&self, members: &[Range], index: usize, end: usize) -> Result<String> {
        let node = members[index];
        let after = members.get(index + 1).map_or(end, |n| n.start);
        let comma = self
            .commas
            .iter()
            .copied()
            .find(|&p| node.end <= p && p < after)
            .or_else(|| {
                if index == 0 {
                    None
                } else {
                    self.commas
                        .iter()
                        .copied()
                        .find(|&p| members[index - 1].end <= p && p < node.start)
                }
            });
        ensure!(comma.is_some() || members.len() == 1, "missing separator");
        let mut raw = self.raw.to_owned();
        if let Some(p) = comma.filter(|p| *p >= node.end) {
            raw.remove(p);
        }
        raw.replace_range(node.start..node.end, "");
        if let Some(p) = comma.filter(|p| *p < node.start) {
            raw.remove(p);
        }
        Ok(raw)
    }
    fn remove_prop(&self, obj: &Object<'_>, name: &str) -> Result<String> {
        let idx = obj
            .properties
            .iter()
            .position(|p| p.name.as_str() == name)
            .context("missing hook")?;
        self.remove(
            &obj.properties.iter().map(Ranged::range).collect::<Vec<_>>(),
            idx,
            obj.end(),
        )
    }
}

fn replace(file: &Path, before: Option<&str>, after: &str) -> Result<()> {
    if before == Some(after) {
        return Ok(());
    }
    ensure!(after.len() <= LIMIT as usize, "oversized settings");
    let mut tmp = tempfile::NamedTempFile::new_in(file.parent().context("settings parent")?)?;
    tmp.write_all(after.as_bytes())?;
    tmp.as_file().sync_data()?;
    ensure!(
        files::small(file, LIMIT)?.as_deref() == before,
        "settings changed"
    );
    tmp.persist(file)?;
    Ok(())
}

fn folder(home: &Path, create: bool) -> Result<PathBuf> {
    files::canonical(home)?;
    let dir = home.join(FOLDER);
    if create && !dir.try_exists()? {
        #[allow(unused_mut)]
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&dir)?;
    }
    files::canonical(&dir)?;
    #[cfg(unix)]
    files::private(&dir)?;
    Ok(dir)
}

pub(super) fn active(home: &Path, owner: &str, ticket: &Connection) -> bool {
    let check = || -> Result<bool> {
        let dir = folder(home, false)?;
        ensure!(Connection::read(&dir)? == *ticket, "different listener");
        let marker: Value = serde_json::from_str(
            &files::small(&dir.join("hooks.json"), 8192)?.context("no marker")?,
        )?;
        let cmd = command(&dir)?;
        ensure!(
            marker["version"] == 1 && marker["owner"] == owner && marker["command"] == cmd,
            "changed marker"
        );
        let raw = files::small(&home.join("settings.json"), LIMIT)?.context("no settings")?;
        Ok(Settings::parse(raw.trim_start_matches('\u{feff}'))?.verify(&cmd))
    };
    check().unwrap_or(false)
}

/// Ownership is the pairing stream, not the executable version. Refresh
/// command paths only when the entire prior installation is still intact.
pub(super) fn configure(home: &Path, owner: &str, ticket: Option<&Connection>) -> Result<()> {
    ensure!(!owner.is_empty(), "empty owner");
    if ticket.is_none() && !home.join(FOLDER).try_exists()? {
        return Ok(());
    }
    let dir = folder(home, ticket.is_some())?;
    let marker = dir.join("hooks.json");
    let descriptor = dir.join("connection.json");
    let file = home.join("settings.json");
    let prior = files::small(&marker, 8192)?;
    if prior.is_none() && ticket.is_none() {
        return Ok(());
    }
    let old = prior
        .as_deref()
        .map(serde_json::from_str::<Value>)
        .transpose()?
        .unwrap_or(Value::Null);
    let prev_cmd = s(&old, "command");
    if prior.is_some() {
        if old["owner"] != owner && ticket.is_none() {
            return Ok(());
        }
        ensure!(
            old["owner"] == owner && old["version"] == 1 && prev_cmd.contains(" claude-hook "),
            "foreign hook owner"
        );
    }
    let prev = files::small(&descriptor, 1024)?;
    if prev.is_some() {
        Connection::read(&dir)?;
    }
    let before = files::small(&file, LIMIT)?;
    let raw = before.as_deref().unwrap_or("{}\n");
    let bom = if raw.starts_with('\u{feff}') {
        "\u{feff}"
    } else {
        ""
    };
    let original = Settings::parse(&raw[bom.len()..])?;
    let mut text = original.raw.to_owned();
    let cmd = command(&dir)?;
    let mut created = old["created"].as_array().cloned().unwrap_or_default();
    let empty = old["empty"].as_bool().unwrap_or(original.hooks().is_none());
    if ticket.is_some() {
        ensure!(original.enabled(), "hooks disabled");
    }
    for name in EVENTS {
        let (count, index) = original.find(name, prev_cmd)?;
        if ticket.is_some() {
            if prior.is_none() {
                ensure!(count == 0, "existing unowned hooks");
                if original.hooks().is_none_or(|h| h.get(name).is_none()) {
                    created.push(json!(name));
                }
                text = Settings::parse(&text)?.add(name, &cmd);
            } else {
                ensure!(count == 1 && index.is_some(), "managed hooks changed");
                if prev_cmd != cmd {
                    let cfg = Settings::parse(&text)?;
                    let arr = cfg
                        .hooks()
                        .and_then(|h| h.get_array(name))
                        .context("changed hook")?;
                    let r = arr.elements[index.context("missing index")?].range();
                    text.replace_range(r.start..r.end, &entry(name, &cmd).to_string());
                }
            }
        } else if let Some(i) = index.filter(|_| count == 1) {
            let cfg = Settings::parse(&text)?;
            let hooks = cfg.hooks().context("changed hooks")?;
            let arr = hooks.get_array(name).context("changed hook")?;
            text = if arr.elements.len() == 1 && created.contains(&json!(name)) {
                cfg.remove_prop(hooks, name)?
            } else {
                cfg.remove(
                    &arr.elements.iter().map(Ranged::range).collect::<Vec<_>>(),
                    i,
                    arr.end(),
                )?
            }
        }
    }
    if let Some(ticket) = ticket {
        ensure!(
            Settings::parse(&text)?.verify(&cmd),
            "invalid managed hooks"
        );
        let record =
            json!({"version":1,"owner":owner,"command":cmd,"created":created,"empty":empty});
        let next = format!("{bom}{text}");
        replace(&file, before.as_deref(), &next)?;
        if let Err(err) = replace(&marker, prior.as_deref(), &record.to_string()) {
            let _ = replace(&file, Some(&next), raw);
            return Err(err);
        }
        replace(
            &descriptor,
            prev.as_deref(),
            &serde_json::to_string(ticket)?,
        )?;
    } else {
        let cfg = Settings::parse(&text)?;
        if empty && cfg.hooks().is_some_and(|h| h.properties.is_empty()) {
            text = cfg.remove_prop(&cfg.root, "hooks")?;
        }
        Settings::parse(&text)?;
        if before.is_some() {
            replace(&file, before.as_deref(), &format!("{bom}{text}"))?;
        }
        if prev.is_some() && files::small(&descriptor, 1024)? == prev {
            fs::remove_file(descriptor)?;
        }
        if files::small(&marker, 8192)? == prior {
            fs::remove_file(marker)?;
        }
    }
    Ok(())
}

pub(super) fn drop_ticket(home: &Path, ticket: &Connection) {
    if let Ok(dir) = folder(home, false) {
        if Connection::read(&dir).ok().as_ref() == Some(ticket) {
            let _ = fs::remove_file(dir.join("connection.json"));
        }
    }
}
