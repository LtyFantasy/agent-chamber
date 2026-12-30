//! AGENT-CODE-HOOK | Remote Harness §12.47, §12.49. An authorized workspace names a
//! directory shared by several clients, never an Antigravity project ID.
//! Create an empty native root exactly once, then publish the normal catalog
//! entry. Neither a command receipt nor a fresh timestamp identifies a reply.
use super::*;
#[cfg(not(target_os = "linux"))]
use crate::common::directory;
use uuid::Uuid;

/// Retained in this device's encrypted journal. Sharing a folder is not proof
/// that this device created the empty conversation.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct Origin {
    pub(super) receipt: native::Created,
    project: String,
    directory: String,
    pub(super) trajectory: String,
}

impl Prefix {
    /// The creation ACK and even a reconnect before first open share one
    /// runtime. An empty prefix is valid only after native zero-step proof.
    pub(super) fn empty() -> Self {
        Self {
            runtime: uid(),
            bytes: 0,
            digest: Sha256::digest([]).into(),
            count: 0,
        }
    }
}

impl Origin {
    fn key(native: &str) -> String {
        format!("antigravity.created.{native}")
    }

    pub(super) fn load(ctx: &Context, entry: &Entry, grant: &Grant) -> Result<Option<Self>> {
        let Some(raw) = ctx.load(&Self::key(&entry.id)) else {
            return Ok(None);
        };
        let saved: Self = serde_json::from_value(raw)?;
        ensure!(
            saved.receipt.native == entry.id
                && saved.project == entry.project
                && saved.directory == grant.identity,
            "changed Antigravity origin"
        );
        #[cfg(not(target_os = "linux"))]
        ensure!(
            !saved.receipt.initialization.is_empty(),
            "missing Desktop initialization"
        );
        Ok(Some(saved))
    }
}

/// Rechecked both before inspecting the anchor and at the Sidecar commit.
/// A shared directory is not permission to pick between native projects.
#[cfg(not(target_os = "linux"))]
pub(super) fn creation_anchor(root: &Path, anchor: &Entry) -> bool {
    let Ok((_, identity)) = directory(&anchor.cwd) else {
        return false;
    };
    index::list(root).is_ok_and(|rows| {
        project_anchor(root, &by_directory(&rows), &identity)
            .is_ok_and(|r| r.project == anchor.project)
            && index::verify(root, anchor).is_ok()
    })
}

/// Windows can spell one physical directory several ways. Group once per
/// snapshot, not once per grant, and never use path case to choose a project.
#[cfg(not(target_os = "linux"))]
fn by_directory(rows: &[Entry]) -> HashMap<String, Vec<&Entry>> {
    let mut paths = HashMap::new();
    let mut groups = HashMap::new();
    for row in rows {
        let key = paths
            .entry(&row.cwd)
            .or_insert_with(|| directory(&row.cwd).ok().map(|v| v.1));
        if let Some(id) = key {
            groups.entry(id.clone()).or_insert_with(Vec::new).push(row);
        }
    }
    groups
}

/// Check ambiguity before looking for a verified manual root. An unreadable
/// second project must not turn the first one into an implicit selection.
#[cfg(not(target_os = "linux"))]
fn project_anchor<'a>(
    root: &Path,
    groups: &HashMap<String, Vec<&'a Entry>>,
    identity: &str,
) -> Result<&'a Entry, &'static str> {
    let rows = groups.get(identity).ok_or("unavailable")?;
    let first = rows.first().ok_or("unavailable")?;
    if rows.iter().any(|r| r.project != first.project) {
        return Err("ambiguous");
    }
    rows.iter()
        .copied()
        .find(|r| index::verify(root, r).is_ok())
        .ok_or("unavailable")
}

/// An opaque selection expires with the native instance or a project/physical root
/// change. It carries no directory, native project ID or unscoped permission.
fn selection(grant: &Grant, project: &str, instance: Uuid) -> String {
    let parts = json!([
        instance,
        grant.view["installationId"],
        grant.view["workspaceId"],
        grant.identity,
        project
    ]);
    hex::encode(Sha256::digest(parts.to_string()))
}

impl Desktop {
    pub(super) async fn project_choices(&self) -> Vec<Value> {
        if self.ctx.antigravity_input().is_none() || self.profile().is_err() {
            return vec![];
        }
        let grants = self.ctx.grants(HARNESS);
        if grants.is_empty() {
            return vec![];
        }
        let instance = native::creation_instance(&self.ctx.state_dir()).await.ok();
        #[cfg(not(target_os = "linux"))]
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            #[cfg(not(target_os = "linux"))]
            let rows = instance
                .and_then(|_| index::list(&root).ok())
                .unwrap_or_default();
            #[cfg(not(target_os = "linux"))]
            let groups = by_directory(&rows);
            grants
                .iter()
                .take(256)
                .map(|g| {
                    // agy selects its workspace by cwd, even before a first native chat.
                    #[cfg(target_os = "linux")]
                    let project = instance.map_or_else(
                        || "unavailable".into(),
                        |id| selection(g, index::CLI_PROJECT, id),
                    );
                    #[cfg(not(target_os = "linux"))]
                    let project = match (instance, project_anchor(&root, &groups, &g.identity)) {
                        (Some(id), Ok(anchor)) => selection(g, &anchor.project, id),
                        (_, Err(reason)) => reason.into(),
                        _ => "unavailable".into(),
                    };
                    json!({
                        "installationId":g.view["installationId"],
                        "workspaceId":g.view["workspaceId"],
                        "project":project
                    })
                })
                .collect()
        })
        .await
        .unwrap_or_default()
    }

    pub(super) async fn create(&self, ticket: &Ticket) -> Result<Value> {
        let action = ticket.action();
        let Some(grant) = self
            .ctx
            .grants(HARNESS)
            .into_iter()
            .find(|g| g.matches(action))
        else {
            return Ok(ticket.reject("workspace"));
        };
        let current = || {
            ticket.current()
                && self.ctx.allowed(&grant)
                && self.ctx.antigravity_input().is_some()
                && self.profile().is_ok()
        };
        if !current() || action["access"] != "native" || !ticket.target().is_null() {
            return Ok(ticket.reject("unsupported"));
        }
        let dir = self.ctx.state_dir();
        let Ok(instance) = native::creation_instance(&dir).await else {
            return Ok(ticket.reject("unavailable"));
        };
        let Ok(rows) = index::list(&self.root) else {
            return Ok(ticket.reject("workspace"));
        };
        // Desktop needs a verified sample. The CLI uses the authorized directory
        // directly, without borrowing a native ID from another conversation.
        #[cfg(not(target_os = "linux"))]
        let Ok(anchor) = project_anchor(&self.root, &by_directory(&rows), &grant.identity) else {
            return Ok(ticket.reject("workspace"));
        };
        #[cfg(not(target_os = "linux"))]
        let project = anchor.project.as_str();
        #[cfg(target_os = "linux")]
        let (anchor, project) = (&grant, index::CLI_PROJECT);
        if action["antigravityProject"] != selection(&grant, project, instance) {
            return Ok(ticket.reject("stale_target"));
        }
        // Serialize publication with discovery so the catalog and created
        // receipt always carry the same initial generation.
        let mut sessions = self.sessions.lock().await;
        if !current() {
            return Ok(ticket.reject("workspace"));
        }
        let Some(receipt) = native::create(&dir, anchor, instance, ticket, current).await? else {
            return Ok(ticket.reject("unavailable"));
        };
        let id = receipt.native.clone();
        // From here onwards a failed check is an unknown outcome. The journal
        // owns this command ID and cannot invoke CreateConversation again.
        ensure!(
            current()
                && !rows.iter().any(|r| r.id == id)
                && !sessions.contains_key(&id)
                && self.ctx.load(&format!("antigravity.root.{id}")).is_none(),
            "unconfirmed new conversation"
        );
        let mut entry = Entry {
            id: id.clone(),
            project: project.to_owned(),
            cwd: anchor.cwd.clone(),
            steps: 0,
            title: String::new(),
            updated: String::new(),
        };
        // The API and the two SQLite stores can commit at slightly different
        // times. Re-read only the returned ID and never repeat the mutation.
        let mut committed = None;
        for _ in 0..20 {
            ensure!(current(), "expired creation");
            if let Ok((row, true)) = index::current(&self.root, &entry) {
                if row.steps == 0 {
                    if let Ok(trajectory) = index::created(&self.root, &row, true) {
                        entry = row;
                        committed = Some(trajectory);
                        break;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let trajectory = committed.context("new root was not confirmed")?;
        ensure!(current(), "expired creation");
        pin(
            &self.ctx,
            &format!("antigravity.root.{id}"),
            json!([
                project,
                grant.view["installationId"],
                grant.view["workspaceId"]
            ]),
        )?;
        pin(
            &self.ctx,
            &format!("antigravity.trajectory.{id}"),
            json!(trajectory),
        )?;
        let origin = Origin {
            receipt,
            project: project.into(),
            directory: grant.identity.clone(),
            trajectory,
        };
        pin(&self.ctx, &Origin::key(&id), serde_json::to_value(&origin)?)?;
        let prefix = Prefix::empty();
        pin(
            &self.ctx,
            &format!("antigravity.prefix.{id}"),
            serde_json::to_value(&prefix)?,
        )?;
        let item = Session {
            created_at: Some(origin.receipt.created),
            entry,
            grant: grant.clone(),
            runtime: prefix.runtime.clone(),
            prefix: Some(prefix),
            opened: None,
        };
        let target = grant.target(&id, &item.runtime);
        self.ctx
            .publish(json!({"session":item.view(),"messages":[]}))
            .await?;
        sessions.insert(id, item);
        Ok(json!({"commandId":ticket.id(),"state":"applied","created":target}))
    }
}

#[cfg(all(test, not(target_os = "linux")))]
mod tests {
    use super::super::index::tests::{fixture, insert, seed_trajectory, A, B};
    use super::*;

    #[test]
    fn native_project_requires_one_verified_directory_and_live_sidecar() -> Result<()> {
        let (_tmp, root, db, uri) = fixture()?;
        let store = seed_trajectory(&root, &uri)?;
        let anchor = index::list(&root)?.remove(0);
        assert!(creation_anchor(&root, &anchor));
        let grant = Grant {
            view: json!({"workspaceId":uid(),"installationId":uid()}),
            cwd: anchor.cwd.clone(),
            identity: directory(&anchor.cwd)?.1,
        };
        let instance = Uuid::new_v4();
        let key = selection(&grant, &anchor.project, instance);
        assert_eq!(key.len(), 64);
        assert_ne!(key, selection(&grant, &anchor.project, Uuid::new_v4()));
        assert_ne!(key, selection(&grant, &uid(), instance));
        store.execute("UPDATE trajectory_meta SET source=19", [])?;
        assert_eq!(
            project_anchor(&root, &by_directory(&index::list(&root)?), &grant.identity).err(),
            Some("unavailable")
        );
        store.execute("UPDATE trajectory_meta SET source=1", [])?;
        let alias = if cfg!(windows) {
            uri.replace("project", "PROJECT")
        } else {
            uri.clone()
        };
        insert(&db, B, &alias)?;
        assert!(creation_anchor(&root, &anchor));
        db.execute(
            "UPDATE conversation_summaries SET project_id=?1 WHERE conversation_id=?2",
            rusqlite::params![uid(), B],
        )?;
        assert_eq!(
            project_anchor(&root, &by_directory(&index::list(&root)?), &grant.identity).err(),
            Some("ambiguous")
        );
        assert!(!creation_anchor(&root, &anchor));
        db.execute(
            "DELETE FROM conversation_summaries WHERE conversation_id=?1",
            [A],
        )?;
        assert!(!creation_anchor(&root, &anchor));
        Ok(())
    }
}
