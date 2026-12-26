#![allow(dead_code)]
use anyhow::Result;
use async_trait::async_trait;
use chamber_connector::{
    adapter::{uid, Adapter, Endpoint, Grant, Host, Ticket},
    common,
};
use serde_json::{json, Value as V};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio_util::sync::CancellationToken;

pub struct Fixture {
    pub home: PathBuf,
    pub grant: Grant,
    pub endpoint: Mutex<Option<Endpoint>>,
    pub proxy: Option<PathBuf>,
    pub desktop: bool,
    pub fixed: bool,
    pub additional: Vec<Grant>,
    pub discovered: Mutex<Vec<CancellationToken>>,
    pub allowed: AtomicBool,
    pub store: Mutex<HashMap<String, V>>,
    pub updates: Mutex<Vec<V>>,
    pub origins: Mutex<Vec<V>>,
    pub images: Mutex<Vec<Vec<u8>>>,
    pub uploads: Mutex<Vec<Vec<u8>>>,
    pub downloads: Mutex<Vec<Vec<u8>>>,
    pub revoke_on_download: AtomicBool,
}
impl Fixture {
    pub fn new(home: &Path) -> Self {
        let home = dunce::canonicalize(home).unwrap();
        let cwd = home.join("project");
        std::fs::create_dir_all(cwd.join(".git")).unwrap();
        let (cwd, identity) = common::directory(&cwd).unwrap();
        Self {
            home,
            grant: Grant {
                cwd,
                identity,
                view: json!({"installationId":"i","workspaceId":"w","harness":"codex","label":"fixture","create":true}),
            },
            endpoint: Mutex::default(),
            proxy: None,
            desktop: false,
            fixed: false,
            additional: Vec::new(),
            discovered: Mutex::default(),
            allowed: AtomicBool::new(true),
            store: Mutex::default(),
            updates: Mutex::default(),
            origins: Mutex::default(),
            images: Mutex::default(),
            uploads: Mutex::default(),
            downloads: Mutex::default(),
            revoke_on_download: AtomicBool::default(),
        }
    }
    pub fn latest(&self) -> V {
        self.updates
            .lock()
            .unwrap()
            .last()
            .map(|u| u["session"].clone())
            .unwrap_or_default()
    }
    pub fn target(&self) -> V {
        let last = self.latest();
        self.grant.target(
            last["nativeId"].as_str().unwrap(),
            last["runtimeId"].as_str().unwrap(),
        )
    }
    pub fn messages(&self) -> V {
        V::Array(
            self.updates
                .lock()
                .unwrap()
                .iter()
                .flat_map(|u| u["messages"].as_array().unwrap().clone())
                .collect(),
        )
    }
    pub async fn run(&self, adapter: &Arc<dyn Adapter>, action: V) -> V {
        let target = if action["kind"] == "create" {
            V::Null
        } else {
            self.target()
        };
        adapter.execute(ticket(target, action)).await.unwrap()
    }
    pub async fn wait(&self, label: &str, condition: impl Fn(&V) -> bool) {
        for _ in 0..300 {
            if condition(&self.latest()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
        panic!(
            "timeout waiting for {label}, phase {:?}",
            self.latest()["phase"]
        );
    }
}
pub fn ticket(target: V, action: V) -> Ticket {
    Ticket {
        command: json!({"target":target,"action":action,"commandId":uid(),"expiresAt":"2099-01-01T00:00:00Z"}),
        cancel: CancellationToken::new(),
    }
}
pub fn send(text: &str) -> V {
    json!({"kind":"send","expectedTurnId":null,"mode":"auto","text":text})
}
pub fn create() -> V {
    json!({"kind":"create","access":"native","installationId":"i","workspaceId":"w"})
}

#[async_trait]
impl Host for Fixture {
    fn state_dir(&self) -> PathBuf {
        self.home.join("state")
    }
    fn home(&self) -> PathBuf {
        self.home.clone()
    }
    fn stream_id(&self) -> String {
        "local".to_owned()
    }
    fn load(&self, key: &str) -> Option<V> {
        self.store.lock().unwrap().get(key).cloned()
    }
    fn save(&self, key: &str, value: &V) -> Result<()> {
        self.store.lock().unwrap().insert(key.into(), value.clone());
        Ok(())
    }
    fn codex_home(&self) -> PathBuf {
        self.home.clone()
    }
    fn codex_endpoint(&self) -> Option<Endpoint> {
        self.endpoint.lock().unwrap().clone()
    }
    fn codex_proxy(&self) -> Option<PathBuf> {
        self.proxy.clone()
    }
    fn codex_desktop(&self) -> bool {
        self.desktop
    }
    fn automatic(&self) -> bool {
        !self.fixed
    }
    fn codex_discovered(&self, ep: &Endpoint, stop: CancellationToken) {
        assert!(self.desktop);
        let lock = self.endpoint.lock().unwrap();
        let expected = lock.as_ref().unwrap();
        assert!(ep.url == expected.url && ep.token == expected.token && ep.home == expected.home);
        self.discovered.lock().unwrap().push(stop);
    }
    fn enabled(&self, harness: &str) -> bool {
        harness == "codex" && self.allowed.load(Ordering::SeqCst)
    }
    fn grants(&self, _: &str) -> Vec<Grant> {
        std::iter::once(self.grant.clone())
            .chain(self.additional.iter().cloned())
            .collect()
    }
    fn resolve(&self, harness: &str, cwd: &Path) -> Option<Grant> {
        assert!(
            !self.fixed,
            "fixed workspaces must not resolve new projects"
        );
        (self.enabled(harness)
            && common::directory(cwd)
                .is_ok_and(|(p, id)| p == self.grant.cwd && id == self.grant.identity))
        .then(|| self.grant.clone())
    }
    fn allowed(&self, g: &Grant) -> bool {
        self.enabled("codex") && (g == &self.grant || self.additional.contains(g))
    }
    async fn publish(&self, update: V) -> Result<u64> {
        assert!(update.to_string().len() + 128 <= 512 << 10);
        assert!(update["messages"].as_array().unwrap().len() <= 200);
        let mut frames = self.updates.lock().unwrap();
        frames.push(update);
        Ok(frames.len() as u64)
    }
    fn origin(&self, frame: V) {
        self.origins.lock().unwrap().push(frame);
    }
    async fn download(&self, _: &str, _: &V) -> Result<Vec<u8>> {
        if self.revoke_on_download.load(Ordering::SeqCst) {
            self.allowed.store(false, Ordering::SeqCst);
        }
        Ok(self.downloads.lock().unwrap().remove(0))
    }
    async fn upload(&self, _: &V, id: &str, name: &str, mime: &str, bytes: Vec<u8>) -> Result<V> {
        self.uploads.lock().unwrap().push(bytes);
        Ok(json!({"id":id,"name":name,"mime":mime,"status":"ready","kind":"file"}))
    }
    fn defer_image(&self, _: V, _: String, _: String, _: String, bytes: Vec<u8>) -> Result<()> {
        self.images.lock().unwrap().push(bytes);
        Ok(())
    }
}
