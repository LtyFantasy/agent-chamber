//! AGENT-CODE-HOOK | Remote Harness §4, §6.1, §7.1, §12.29–32, §12.41, §12.46–48.
//! The host owns authority, lease, sequencing and persistence. Adapters own
//! native sessions. A reconnect must never retry a possibly applied command.
use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio_util::sync::CancellationToken;

/// Matches remote-protocol's OBSERVATION_LIMIT across all adapters on a device.
pub(crate) const OBSERVATION_LIMIT: usize = 96;
/// A heartbeat may report the timestamp of a recent native observation. It
/// never extends the lifetime of a cached idle sample.
pub(crate) const OBSERVATION_MAX_AGE_MS: i64 = 20_000;

/// Issued locally after verifying the directory identity and current policy.
/// Only the fields in view may travel in a catalog frame.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Grant {
    pub view: Value,
    pub cwd: PathBuf,
    pub identity: String,
}
impl Grant {
    pub fn matches(&self, target: &Value) -> bool {
        ["installationId", "workspaceId"].iter().all(|&key| {
            self.view[key]
                .as_str()
                .is_some_and(|s| !s.is_empty() && target[key] == s)
        })
    }
    pub fn target(&self, native_id: &str, runtime_id: &str) -> Value {
        json!({"installationId":self.view["installationId"],"workspaceId":self.view["workspaceId"],
               "nativeId":native_id,"runtimeId":runtime_id})
    }
}

/// The token dies on disconnect or revocation. Recheck after any await and
/// just before a native mutation. An in-flight failure has unknown outcome.
#[derive(Clone)]
pub struct Ticket {
    pub command: Value,
    pub cancel: CancellationToken,
}
impl Ticket {
    pub fn current(&self) -> bool {
        !self.cancel.is_cancelled()
            && self.command["expiresAt"]
                .as_str()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .is_some_and(|t| t > Utc::now())
    }
    /// The cloud grants this only for one idle collaboration send. A Web send
    /// cannot opt in, and an invalid envelope must never open a new channel.
    pub fn idle_wake(&self) -> bool {
        self.command["idleWake"] == true && crate::wire::idle_wake_action(self.action())
    }
    pub fn action(&self) -> &Value {
        &self.command["action"]
    }
    pub fn target(&self) -> &Value {
        &self.command["target"]
    }
    pub fn id(&self) -> &str {
        self.command["commandId"].as_str().unwrap_or_default()
    }
    pub fn receipt(&self, state: &str) -> Value {
        json!({"commandId":self.id(),"state":state})
    }
    pub fn reject(&self, reason: &str) -> Value {
        json!({"commandId":self.id(),"state":"rejected","reason":reason})
    }
}

/// Optional Codex Desktop bridge authenticated transport. Never log its token.
#[derive(Clone)]
pub struct Endpoint {
    pub url: String,
    pub token: String,
    pub home: PathBuf,
}

/// Only the host may issue a workspace, publish a frame or perform HTTP media
/// transfer. Implementations are shared by the application and fixture hosts.
#[async_trait]
pub trait Host: Send + Sync {
    fn state_dir(&self) -> PathBuf;
    fn stream_id(&self) -> String;
    fn distribution_origin(&self) -> Option<String> {
        None
    }
    fn load(&self, key: &str) -> Option<Value>;
    fn save(&self, key: &str, value: &Value) -> Result<()>;
    fn codex_home(&self) -> PathBuf {
        self.home().join(".codex")
    }
    fn codex_proxy(&self) -> Option<PathBuf> {
        None
    }
    fn codex_desktop(&self) -> bool {
        false
    }
    async fn wake_codex(&self) -> Option<Endpoint> {
        None
    }
    fn home(&self) -> PathBuf;
    fn kimi_home(&self) -> PathBuf {
        self.home().join(".kimi-code")
    }
    fn codex_endpoint(&self) -> Option<Endpoint> {
        None
    }
    /// Never list unapproved workspaces for a fixed project grant.
    fn automatic(&self) -> bool {
        true
    }
    /// Only a live, successfully scanned connection proves Desktop readiness.
    fn codex_discovered(&self, _ep: &Endpoint, _stop: CancellationToken) {}
    /// Desktop input is independent of directory access and defaults to off on legacy peers.
    fn antigravity_input(&self) -> Option<CancellationToken> {
        None
    }
    /// RH-65. A file-only connection must never dispatch a screenshot as ordinary text.
    fn antigravity_media(&self) -> bool {
        false
    }
    fn enabled(&self, harness: &str) -> bool;
    fn grants(&self, harness: &str) -> Vec<Grant>;
    fn resolve(&self, harness: &str, cwd: &Path) -> Option<Grant>;
    fn allowed(&self, grant: &Grant) -> bool;
    /// A complete SessionUpdate. Success means a durable sequence exists.
    async fn publish(&self, update: Value) -> Result<u64>;
    /// Volatile topic origin frame, already attributed to a live native turn.
    fn origin(&self, frame: Value);
    async fn download(&self, command_id: &str, attachment: &Value) -> Result<Vec<u8>>;
    async fn upload(
        &self,
        target: &Value,
        id: &str,
        name: &str,
        mime: &str,
        bytes: Vec<u8>,
    ) -> Result<Value>;
    /// Queue generated images until their outbound placeholder has been ACKed.
    fn defer_image(
        &self,
        target: Value,
        id: String,
        name: String,
        mime: String,
        bytes: Vec<u8>,
    ) -> Result<()>;
}
pub type Context = Arc<dyn Host>;

/// One independent supervisor per family. discover is periodic and idempotent.
/// Commands can run concurrently, including approvals during an active turn.
#[async_trait]
pub trait Adapter: Send + Sync {
    fn harnesses(&self) -> &'static [&'static str];
    async fn discover(&self) -> Result<()>;
    async fn execute(&self, ticket: Ticket) -> Result<Value>;
    /// On a new cloud lease re-announce only existing sessions, never commands or turns.
    async fn snapshots(&self) -> Vec<Value> {
        Vec::new()
    }
    /// Full observations, including observedAt. Do not renew stale observations.
    /// RH-64. Live choices only, never persisted as a workspace permission.
    async fn antigravity_projects(&self) -> Vec<Value> {
        Vec::new()
    }
    fn presence(&self) -> Vec<Value>;
    fn handover_blocked(&self) -> bool;
    async fn close(&self);
}
pub fn now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub fn uid() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lease_and_deadline_both_apply() {
        let mut ticket = Ticket {
            command: json!({"expiresAt":"2099-01-01T00:00:00Z"}),
            cancel: CancellationToken::new(),
        };
        assert!(ticket.current());
        ticket.cancel.cancel();
        assert!(!ticket.current());
        ticket.cancel = CancellationToken::new();
        for t in ["bad", "2000-01-01T00:00:00Z"] {
            ticket.command["expiresAt"] = json!(t);
            assert!(!ticket.current());
        }
    }
    #[test]
    fn grant_checks_both_keys() {
        let g = Grant {
            view: json!({"installationId":"a","workspaceId":"b"}),
            cwd: PathBuf::new(),
            identity: "test".into(),
        };
        assert!(g.matches(&g.target("test", "runtime")));
        assert!(!g.matches(&json!({"installationId":"unrelated","workspaceId":"b"})));
        assert!(!g.matches(&Value::Null));
    }
}
