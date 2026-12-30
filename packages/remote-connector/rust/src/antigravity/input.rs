//! AGENT-CODE-HOOK | Remote Harness §3.6, §12.45–49. A native receipt records
//! acceptance only. Never synthesize a native user step, a reply or a turn.
use super::*;
use crate::common;
use uuid::Uuid;

/// RH-76. Desktop owns approvals. Accept either this human input's native
/// intent or an older Web client's explicit confirmation, never both.
pub(super) fn human_input(ticket: &Ticket) -> bool {
    let a = ticket.action();
    a["kind"] == "send"
        && a["mode"] == "auto"
        && a.get("expectedTurnId").is_some_and(Value::is_null)
        && ticket.command.get("idleWake").is_none()
        && ticket.command.get("notification").is_none()
        && match (a.get("antigravityAccess"), a.get("confirmUnknownAccess")) {
            (Some(value), None) => value == "native",
            (None, Some(value)) => value == true,
            _ => false,
        }
}

#[derive(Clone)]
pub(super) struct Live {
    binding: native::Binding,
    pub(super) lease: CancellationToken,
    pub(super) idle: bool,
    /// Bound to the negotiated connection, just like the input lease.
    pub(super) media: bool,
}

/// The Sidecar must see the same root trajectory and the exact complete
/// transcript the Connector opened. A stand-alone IDLE index row can be stale.
#[derive(serde::Serialize, serde::Deserialize)]
pub(super) struct Evidence {
    pub(super) trajectory: String,
    pub(super) digest: [u8; 32],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) created: Option<native::Created>,
}

impl Evidence {
    #[cfg(not(target_os = "linux"))]
    pub(super) fn matches_initialization(&self, id: &str) -> bool {
        self.created.as_ref().is_none_or(|c| c.initialization == id)
    }

    pub(super) fn first_created_at(&self) -> Option<&str> {
        self.created
            .as_ref()
            .filter(|_| self.digest == <[u8; 32]>::from(Sha256::digest([])))
            .map(|c| c.created.as_str())
    }
}

// The Desktop has an additional initialization ID. A CLI init identifies
// only the native conversation. Both must also pass the trajectory check.
fn matches_origin(receipt: &native::Created, binding: &native::Binding) -> bool {
    #[cfg(target_os = "linux")]
    {
        receipt.native == binding.native
    }
    #[cfg(not(target_os = "linux"))]
    {
        receipt.initialization == binding.initialization
    }
}

/// Only an absent file is a missing log. Inaccessible, replaced or invalid
/// files must never be treated as evidence that the session is empty.
pub(super) fn log_stamp(path: &Path) -> Result<Option<files::Stamp>> {
    match std::fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
        Ok(_) => files::identity(path).map(Some),
    }
}

pub(super) fn log(root: &Path, entry: &Entry) -> PathBuf {
    root.join("brain")
        .join(&entry.id)
        .join(".system_generated/logs/transcript_full.jsonl")
}

pub(super) fn can_submit(entry: &Entry, root: &Path, evidence: &Evidence) -> bool {
    let first = evidence.first_created_at().is_some();
    let verified = match &evidence.created {
        Some(c) if c.native == entry.id => index::created(root, entry, first),
        Some(_) => return false,
        None => index::verify(root, entry),
    };
    if !verified.is_ok_and(|id| id == evidence.trajectory) {
        return false;
    }
    let log_matches = if first {
        entry.steps == 0
            && log_stamp(&log(root, entry)).is_ok_and(|stamp| stamp.is_none_or(|s| s.len == 0))
    } else {
        files::read(&log(root, entry), LOG_LIMIT).is_ok_and(|bytes| {
            history::settled(&bytes) == Some(entry.steps)
                && <[u8; 32]>::from(Sha256::digest(bytes)) == evidence.digest
        })
    };
    // The target may have become busy while verifying the trajectory or log.
    log_matches
        && index::current(root, entry).is_ok_and(|(current, idle)| {
            idle && current.steps == entry.steps && current.updated == entry.updated
        })
}

fn pending_key(id: &str) -> String {
    format!("antigravity.pending.{id}")
}

/// Each device file path contains its own uploaded UUID. Preserve the original
/// text and descriptors only against that whole prompt and the preceding log.
pub(super) fn copy_key(native: &str, body: &str) -> String {
    format!(
        "antigravity.files.{native}.{:x}",
        Sha256::digest(body.as_bytes())
    )
}

pub(super) fn restore(ctx: &Context, native: &str, data: &[u8], rows: &mut [Value]) -> Result<()> {
    let mut matches: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, row) in rows.iter().enumerate().filter(|(_, r)| r["role"] == "user") {
        let body = row["text"].as_str().unwrap_or_default();
        if body.contains(".chamber-attachments") {
            matches.entry(copy_key(native, body)).or_default().push(i);
        }
    }
    for (key, indices) in matches {
        let Some(mut saved) = ctx.load(&key) else {
            continue;
        };
        let Some(bytes) = saved["bytes"].as_u64().and_then(|n| data.get(..n as usize)) else {
            continue;
        };
        if saved["digest"] != json!(<[u8; 32]>::from(Sha256::digest(bytes))) {
            continue;
        }
        // A pasted reference or a second echo must never take the card. Once
        // attributed, only the original native step (including timestamp) can own it.
        let id = |i: usize| json!([rows[i]["messageId"], rows[i]["at"]]);
        let owner = if saved["owner"].is_null() {
            let [i] = indices.as_slice() else { continue };
            let step = rows[*i]["messageId"]
                .as_str()
                .and_then(|s| s.split(':').nth(2))
                .and_then(|s| s.parse::<u64>().ok());
            // An empty prefix matches every later log. Only the original
            // user step zero may ever claim the first attachment.
            if step < saved["steps"].as_u64() || (saved["steps"] == 0 && step != Some(0)) {
                continue;
            }
            saved["owner"] = id(*i);
            ctx.save(&key, &saved)?;
            *i
        } else {
            let Some(i) = indices.into_iter().find(|i| id(*i) == saved["owner"]) else {
                continue;
            };
            i
        };
        rows[owner]["text"] = saved["text"].take();
        rows[owner]["attachments"] = saved["attachments"].take();
    }
    Ok(())
}

/// The Desktop accepts a single text argument. Always include the image
/// instruction, even for a first message without a caption. Keep the exact
/// file spelling used by save_copy so the user step can be matched on replay.
pub(super) fn attachment_label(part: &Value, bytes: &[u8]) -> Result<String> {
    let name = common::safe_name(part["name"].as_str().unwrap_or_default());
    let size = bytes.len();
    match part["kind"].as_str() {
        Some("file") => Ok(format!("Attached file \"{name}\" ({size} bytes)")),
        Some("image") => {
            let mime = common::image_mime(bytes).context("invalid image")?;
            ensure!(
                part.get("mime").is_none_or(|m| m == mime),
                "image type mismatch"
            );
            Ok(format!(
                "Attached image \"{name}\" ({size} bytes), use read_file to view"
            ))
        }
        _ => anyhow::bail!("unsupported attachment"),
    }
}

impl Desktop {
    /// Only an opened session can acquire an inbox. Heartbeats talk to the
    /// existing local pipe, never to the model or a desktop window.
    pub(super) async fn refresh_input(
        &self,
        item: &mut Session,
        instance: Option<Uuid>,
    ) -> Result<()> {
        let Some(open) = item.opened.as_ref() else {
            return Ok(());
        };
        if instance.is_none() && open.live.is_none() {
            return Ok(());
        }
        let prior = item.view();
        let mut live = open
            .live
            .clone()
            .filter(|l| Some(l.binding.instance) == instance && !l.lease.is_cancelled());
        let first = open.origin.is_some() && open.settled == Some(0);
        let instance = if first && instance.is_some() {
            native::creation_instance(&self.ctx.state_dir())
                .await
                .ok()
                .filter(|id| Some(*id) == instance)
        } else {
            instance
        };
        if instance.is_none() {
            live = None;
        }
        let fresh = live.is_none();
        if fresh && instance.is_some() && self.profile().is_ok() {
            if let Some(lease) = self.ctx.antigravity_input() {
                if let Ok(binding) = native::inspect(&self.ctx.state_dir(), &item.entry).await {
                    if Some(binding.instance) == instance
                        && !lease.is_cancelled()
                        && open
                            .origin
                            .as_ref()
                            .is_none_or(|o| matches_origin(&o.receipt, &binding))
                    {
                        live = Some(Live {
                            binding,
                            lease,
                            idle: false,
                            media: self.ctx.antigravity_media(),
                        });
                    }
                }
            }
        }
        if let Some(l) = &mut live {
            l.idle = false;
            let root_matches = !first
                || open.origin.as_ref().is_some_and(|o| {
                    index::created(&self.root, &item.entry, true).is_ok_and(|t| t == o.trajectory)
                });
            if let Ok((current, idle)) = index::current(&self.root, &item.entry) {
                item.entry = current;
                // Written before the one permitted submission. A response timeout
                // or restart must not re-enable the unchanged old idle sample.
                let pending = self.ctx.load(&pending_key(&item.entry.id));
                let advanced = pending
                    .as_ref()
                    .is_none_or(|p| p.as_u64().is_some_and(|n| item.entry.steps > n));
                l.idle = idle
                    && root_matches
                    && advanced
                    && open.settled == Some(item.entry.steps)
                    && log_stamp(&item.log(&self.root)).is_ok_and(|s| s == open.stamp);
                if l.idle && pending.is_some() {
                    self.ctx.save(&pending_key(&item.entry.id), &Value::Null)?;
                }
            }
            if fresh || (l.idle && prior["capabilities"]["send"] != true) {
                // Each verified idle interval gets a fresh target, independently of
                // the history cursor. A live transition does not purge messages.
                item.runtime = uid();
                let prefix = item.prefix.as_mut().context("missing history")?;
                prefix.runtime.clone_from(&item.runtime);
                self.ctx.save(
                    &format!("antigravity.prefix.{}", item.entry.id),
                    &serde_json::to_value(prefix)?,
                )?;
            }
        }
        item.opened.as_mut().unwrap().live = live;
        let next = item.view();
        if prior != next && self.ctx.allowed(&item.grant) {
            self.ctx
                .publish(json!({"session":next,"messages":[]}))
                .await?;
        }
        Ok(())
    }

    fn authorized(&self, item: &Session, ticket: &Ticket) -> bool {
        ticket.current()
            && self.ctx.allowed(&item.grant)
            && self.ctx.antigravity_input().is_some()
            && (self.ctx.antigravity_media()
                || ticket.action()["attachments"]
                    .as_array()
                    .is_none_or(|parts| parts.iter().all(|p| p["kind"] == "file")))
            && item
                .opened
                .as_ref()
                .and_then(|o| o.live.as_ref())
                .is_some_and(|l| l.idle && !l.lease.is_cancelled())
            && self.profile().is_ok()
    }

    async fn prepare(
        &self,
        item: &Session,
        ticket: &Ticket,
    ) -> Result<(String, Vec<(PathBuf, files::Stamp)>)> {
        let action = ticket.action();
        let mut message = action["text"]
            .as_str()
            .context("missing prompt")?
            .to_owned();
        let mut copies = Vec::new();
        let folder = item
            .grant
            .cwd
            .join(".chamber-attachments")
            .join(&item.entry.id);
        for part in action["attachments"].as_array().into_iter().flatten() {
            ensure!(self.authorized(item, ticket), "unavailable");
            let bytes = self.ctx.download(ticket.id(), part).await?;
            ensure!(
                self.authorized(item, ticket) && part.get("size").is_none_or(|s| *s == bytes.len()),
                "invalid download"
            );
            let label = attachment_label(part, &bytes)?;
            let path = common::save_copy(&item.grant, &folder, part, &bytes)?;
            if !message.is_empty() {
                message.push_str("\n\n");
            }
            message.push_str(&format!("{label}: {}", path.to_str().context("file path")?));
            let stamp = files::identity(&path)?;
            copies.push((path, stamp));
        }
        Ok((message, copies))
    }

    pub(super) async fn send(&self, item: &mut Session, ticket: &Ticket) -> Result<Value> {
        let action = ticket.action();
        if !human_input(ticket) {
            return Ok(ticket.reject("unsupported"));
        }
        if let Err(reason) = common::plan_send(&item.view(), action) {
            return Ok(ticket.reject(reason));
        }
        let Some(prefix) = item.prefix.as_ref() else {
            return Ok(ticket.reject("busy"));
        };
        let Some(live) = item.opened.as_ref().and_then(|o| o.live.clone()) else {
            return Ok(ticket.reject("busy"));
        };
        let key = pending_key(&item.entry.id);
        let Some(trajectory) = self
            .ctx
            .load(&format!("antigravity.trajectory.{}", item.entry.id))
            .and_then(|v| v.as_str().map(str::to_owned))
        else {
            return Ok(ticket.reject("stale_target"));
        };
        let evidence = Evidence {
            trajectory,
            digest: prefix.digest,
            created: item
                .opened
                .as_ref()
                .and_then(|o| o.origin.as_ref())
                .map(|o| o.receipt.clone()),
        };
        if !self.authorized(item, ticket)
            || evidence
                .created
                .as_ref()
                .is_some_and(|c| !matches_origin(c, &live.binding))
            || self.ctx.load(&key).is_some()
            || !can_submit(&item.entry, &self.root, &evidence)
            || native::instance(&self.ctx.state_dir()).await.ok() != Some(live.binding.instance)
        {
            return Ok(ticket.reject("busy"));
        }
        let Ok((message, copies)) = self.prepare(item, ticket).await else {
            return Ok(ticket.reject("attachment_failed"));
        };
        if !native::fits(&message) {
            return Ok(ticket.reject("input_too_large"));
        }
        let current = || {
            self.authorized(item, ticket)
                && copies
                    .iter()
                    .all(|(path, stamp)| files::identity(path).is_ok_and(|v| v == *stamp))
        };
        if !current() || !can_submit(&item.entry, &self.root, &evidence) {
            return Ok(ticket.reject("busy"));
        }
        let mapping = copy_key(&item.entry.id, &message);
        if !copies.is_empty() {
            self.ctx.save(
                &mapping,
                &json!({"bytes":prefix.bytes,"digest":prefix.digest,"steps":item.entry.steps,
                "text":action["text"],"attachments":action["attachments"]}),
            )?;
        }
        self.ctx.save(&key, &json!(item.entry.steps))?;
        let result = native::submit(
            &self.ctx.state_dir(),
            &item.entry,
            &live.binding,
            &message,
            ticket,
            evidence,
            current,
        )
        .await;
        if matches!(result, Ok(false)) {
            self.ctx.save(&key, &Value::Null)?;
            if !copies.is_empty() {
                self.ctx.save(&mapping, &Value::Null)?;
            }
            // Even a running Sidecar may have acquired a new initialization
            // identity. Drop the old target before the next inspection.
            self.refresh_input(item, None).await?;
            return Ok(ticket.reject("busy"));
        }
        // There may have been a write. Suppress input until a new settled log
        // exists. The normal refresh path supplies all actual chat content.
        item.opened.as_mut().unwrap().live.as_mut().unwrap().idle = false;
        let _ = self
            .ctx
            .publish(json!({"session":item.view(),"messages":[]}))
            .await;
        Ok(if result.is_ok() {
            let mut receipt = ticket.receipt("accepted");
            receipt["delivery"] = json!("native");
            receipt
        } else {
            ticket.receipt("unknown")
        })
    }
}
