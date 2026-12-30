//! AGENT-CODE-HOOK | Remote Harness §3.6, §12.48. URLs and local paths
//! supplied by a browser are never file access grants.
use super::*;
use crate::common::{image_mime, media_parts, read_media, safe_name, workspace_links};

/// Rebuilt from the verified transcript, after restoring Web uploads. Never
/// cache file bytes or carry an index over a native log rewrite.
#[derive(Default)]
pub(super) struct Links {
    observed: HashMap<String, (String, PathBuf)>,
}

impl Links {
    pub(super) fn project(&mut self, grant: &Grant, rows: &mut [Value]) {
        // Match the per-session reference budget of the other adapters.
        for row in rows.iter_mut().rev() {
            if self.observed.len() >= 4096 {
                break;
            }
            if !matches!(row["role"].as_str(), Some("user" | "assistant"))
                || row["status"] == "streaming"
            {
                continue;
            }
            let body = row["text"].as_str().unwrap_or_default();
            if !body.contains("](") {
                continue;
            }
            let message = row["messageId"].as_str().unwrap();
            let used = row["attachments"].as_array().map_or(0, Vec::len);
            let mut links = Vec::new();
            for (index, path, line) in workspace_links(&grant.cwd, body)
                .take(9usize.saturating_sub(used).min(4096 - self.observed.len()))
            {
                // The message id includes the native root and step. Runtime
                // changes on each idle interval, so it must not identify a card.
                let id = media_parts(&json!([
                    HARNESS,
                    grant.view["installationId"],
                    grant.view["workspaceId"],
                    message,
                    row["at"],
                    index,
                    path
                ]));
                let name = safe_name(&path.to_string_lossy());
                let mut part = json!({"id":id,"kind":"reference","name":name});
                if let Some(n) = line {
                    part["line"] = json!(n);
                }
                self.observed.insert(id, (message.to_owned(), path));
                links.push(part);
            }
            if !links.is_empty() {
                if let Some(parts) = row.get_mut("attachments").and_then(Value::as_array_mut) {
                    parts.extend(links);
                } else {
                    row["attachments"] = Value::Array(links);
                }
            }
        }
    }

    pub(super) fn resolve(&self, action: &Value) -> Option<&Path> {
        let (message, path) = self.observed.get(action["attachmentId"].as_str()?)?;
        (action["messageId"] == message.as_str() && action.get("offset").is_none_or(|n| *n == 0))
            .then_some(path.as_path())
    }
}

impl Desktop {
    /// The caller holds the selected session and checks its grant and runtime.
    /// A read does not require an idle turn or authorize any native input.
    pub(super) async fn fetch(&self, item: &Session, ticket: &Ticket) -> Result<()> {
        let open = item.opened.as_ref().context("missing session")?;
        let valid = || {
            ticket.current()
                && self.ctx.antigravity_media()
                && self.ctx.allowed(&item.grant)
                && open
                    .live
                    .as_ref()
                    .is_some_and(|l| l.media && !l.lease.is_cancelled())
                && self.profile().is_ok()
        };
        ensure!(valid(), "expired scope");
        let path = open
            .links
            .resolve(ticket.action())
            .context("unknown reference")?
            .to_owned();
        let name = safe_name(&path.to_string_lossy());
        let log = item.log(&self.root);
        let stamp = open.stamp.clone().context("missing log")?;
        let grant = item.grant.clone();
        let root = self.root.clone();
        let entry = item.entry.clone();
        let created = open.origin.is_some();
        let trajectory = self
            .ctx
            .load(&format!("antigravity.trajectory.{}", entry.id))
            .context("missing trajectory")?;
        let bytes = tokio::task::spawn_blocking(move || -> Result<_> {
            let current = if created {
                index::created(&root, &entry, false)?
            } else {
                index::verify(&root, &entry)?
            };
            ensure!(
                trajectory == current && files::identity(&log)? == stamp,
                "stale reference"
            );
            let bytes = read_media(&grant, &path, false, None)?;
            ensure!(files::identity(&log)? == stamp, "log changed");
            Ok(bytes)
        })
        .await??;
        ensure!(valid(), "expired scope");
        self.ctx
            .upload(
                ticket.target(),
                ticket.id(),
                &name,
                image_mime(&bytes).unwrap_or("application/octet-stream"),
                bytes,
            )
            .await?;
        ensure!(valid(), "expired scope");
        Ok(())
    }
}
