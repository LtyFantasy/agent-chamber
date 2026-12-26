//! Duplex RPC accounting and a two-phase pause. Abandoning preparation
//! drops the commit sender, unfreezing the original streams with no replay.
use super::{engine, shared::*};

#[derive(Default)]
struct Activity {
    requests: HashMap<Value, (String, Option<String>, Option<String>)>,
    prompts: HashSet<Value>,
    processes: HashSet<String>,
    active: HashSet<String>,
    realtime: HashSet<String>,
    unsaved: HashSet<String>,
    ephemeral: HashSet<String>,
    subscriptions: HashSet<String>,
    hello: Option<Value>,
    unknown: bool,
}
fn text(v: &Value) -> Option<String> {
    v.as_str().filter(|s| !s.is_empty()).map(String::from)
}
impl Activity {
    fn idle(&self) -> bool {
        self.hello.is_some()
            && !self.unknown
            && self.requests.is_empty()
            && self.prompts.is_empty()
            && self.processes.is_empty()
            && self.active.is_empty()
            && self.realtime.is_empty()
            && self.unsaved.is_empty()
            && self.ephemeral.is_empty()
    }
    fn detach(&mut self, id: &str) {
        for set in [
            &mut self.subscriptions,
            &mut self.active,
            &mut self.realtime,
            &mut self.unsaved,
            &mut self.ephemeral,
        ] {
            set.remove(id);
        }
    }
    fn observe(&mut self, client: bool, value: &Value) {
        let method = value["method"].as_str();
        let params = &value["params"];
        let id = &value["id"];
        if !value.is_object() || (!id.is_null() && !id.is_string() && !id.is_number()) {
            self.unknown = true;
            return;
        }
        match (client, method) {
            (true, Some(m)) => {
                if m == "initialize" && params["clientInfo"].is_object() {
                    let mut hello = json!({"clientInfo":params["clientInfo"]});
                    if let Some(c) = params.get("capabilities") {
                        hello["capabilities"] = c.clone();
                    }
                    self.hello = Some(hello);
                }
                if !id.is_null() {
                    let handle = if m == "process/spawn" {
                        text(&params["processHandle"])
                    } else {
                        None
                    };
                    if let Some(h) = &handle {
                        self.processes.insert(h.clone());
                    }
                    if self
                        .requests
                        .insert(
                            id.clone(),
                            (m.to_owned(), text(&params["threadId"]), handle),
                        )
                        .is_some()
                    {
                        self.unknown = true;
                    }
                }
            }
            (false, Some(m)) => {
                if !id.is_null() {
                    self.prompts.insert(id.clone());
                }
                let thread = text(&params["threadId"]).unwrap_or_default();
                match m {
                    "serverRequest/resolved" => {
                        self.prompts.remove(&params["requestId"]);
                    }
                    "process/exited" => {
                        if let Some(h) = text(&params["processHandle"]) {
                            self.processes.remove(&h);
                        }
                    }
                    "thread/realtime/started" => {
                        self.realtime.insert(thread);
                    }
                    "thread/realtime/closed" => {
                        self.realtime.remove(&thread);
                    }
                    "thread/status/changed" => {
                        if params["status"]["type"] == "active" {
                            self.active.insert(thread);
                        } else if params["status"]["type"] == "idle" && self.active.remove(&thread)
                        {
                            self.unsaved.remove(&thread);
                        }
                    }
                    "turn/completed" => {
                        self.unsaved.remove(&thread);
                    }
                    "thread/closed" | "thread/archived" => self.detach(&thread),
                    _ => {}
                }
            }
            (true, None) => {
                self.prompts.remove(id);
            }
            (false, None) => {
                let Some((method, thread, handle)) = self.requests.remove(id) else {
                    return;
                };
                if !value["error"].is_null() {
                    if let Some(h) = handle {
                        self.processes.remove(&h);
                    }
                    if method == "initialize" {
                        self.unknown = true;
                    }
                    return;
                }
                match method.as_str() {
                    "thread/unsubscribe" => {
                        if let Some(t) = thread {
                            self.detach(&t);
                        }
                    }
                    "thread/start" | "thread/resume" | "thread/fork" => {
                        let t = &value["result"]["thread"];
                        let Some(key) = text(&t["id"]) else {
                            self.unknown = true;
                            return;
                        };
                        self.subscriptions.insert(key.clone());
                        if t["ephemeral"] == true {
                            self.ephemeral.insert(key);
                        } else if method == "thread/start" || text(&t["path"]).is_none() {
                            self.unsaved.insert(key);
                        }
                    }
                    _ => {}
                }
            }
        }
    }
}

struct Freeze {
    ready: oneshot::Sender<()>,
    commit: oneshot::Receiver<Option<Socket>>,
    done: oneshot::Sender<bool>,
}
pub(super) struct Paused {
    pub commit: oneshot::Sender<Option<Socket>>,
    pub done: oneshot::Receiver<bool>,
}
pub(super) struct Link {
    pub desktop: bool,
    activity: Mutex<Activity>,
    freeze: mpsc::Sender<Freeze>,
    pub epoch: Arc<AtomicU64>,
    forwarding: AtomicBool,
}
impl Link {
    pub fn idle(&self) -> bool {
        !self.forwarding.load(Ordering::Acquire) && self.activity.lock().unwrap().idle()
    }
    pub fn hello(&self) -> Option<Value> {
        self.activity.lock().unwrap().hello.clone()
    }
    pub async fn pause(&self) -> Result<Paused> {
        let (ready, rx) = oneshot::channel();
        let (tx, commit) = oneshot::channel();
        let (done, finished) = oneshot::channel();
        self.freeze
            .try_send(Freeze {
                ready,
                commit,
                done,
            })
            .map_err(|_| anyhow::anyhow!("connection changed"))?;
        timeout(Duration::from_secs(1), rx).await??;
        Ok(Paused {
            commit: tx,
            done: finished,
        })
    }
    async fn pass(&self, client: bool, data: Message, to: &mut Socket) -> Result<()> {
        ensure!(!data.is_close(), "socket closed");
        if data.is_ping() || data.is_pong() {
            return Ok(());
        }
        self.forwarding.store(true, Ordering::Release);
        self.epoch.fetch_add(1, Ordering::AcqRel);
        {
            let mut activity = self.activity.lock().unwrap();
            // Never retain a body or a native turn. Unknown formats continue to
            // pass through, but inhibit handoff on this connection.
            match serde_json::from_slice::<Value>(data.clone().into_data().as_ref()) {
                Ok(value) => activity.observe(client, &value),
                Err(_) => activity.unknown = true,
            }
        }
        // Await sink readiness and flush before reading more from the peer.
        to.send(data).await?;
        self.forwarding.store(false, Ordering::Release);
        Ok(())
    }
}

pub(super) struct Relay {
    pub link: Arc<Link>,
    control: mpsc::Receiver<Freeze>,
    downstream: Socket,
    upstream: Socket,
}
impl Relay {
    pub fn new(downstream: Socket, upstream: Socket, desktop: bool, epoch: Arc<AtomicU64>) -> Self {
        let (tx, control) = mpsc::channel(1);
        let link = Arc::new(Link {
            desktop,
            activity: Mutex::default(),
            freeze: tx,
            epoch,
            forwarding: AtomicBool::new(false),
        });
        Self {
            link,
            control,
            downstream,
            upstream,
        }
    }
    async fn resume(&mut self, mut ws: Socket) -> Result<()> {
        let ids = self.link.activity.lock().unwrap().subscriptions.clone();
        for id in ids {
            let result = engine::call(
                &mut ws,
                "thread/resume",
                json!({"threadId":id,"excludeTurns":true}),
            )
            .await?;
            ensure!(result["thread"]["id"] == id, "unexpected subscription");
        }
        self.upstream = ws;
        Ok(())
    }
    pub async fn run(mut self) -> Result<()> {
        loop {
            tokio::select! {
                msg=self.downstream.next()=>{
                    let msg=msg.context("client closed")??;
                    if msg.is_ping(){self.downstream.flush().await?;}
                    self.link.pass(true,msg,&mut self.upstream).await?;
                }
                msg=self.upstream.next()=>{
                    let msg=msg.context("server closed")??;
                    if msg.is_ping(){self.upstream.flush().await?;}
                    self.link.pass(false,msg,&mut self.downstream).await?;
                }
                Some(freeze)=self.control.recv()=>{
                    if !self.link.idle(){continue}
                    if freeze.ready.send(()).is_err(){continue}
                    // No socket reads while the commit is pending. If a sibling
                    // becomes busy the coordinator simply drops every sender.
                    match freeze.commit.await {
                        Err(_)=>continue,
                        Ok(None)=>{let _=freeze.done.send(true);return Ok(())}
                        Ok(Some(staged))=>{
                            let ok=self.resume(staged).await;
                            let _=freeze.done.send(ok.is_ok());
                            ok?;
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn idle_needs_both_rpc_directions_and_a_persisted_thread() {
        let mut a = Activity::default();
        a.observe(true,&json!({"method":"initialize","params":{"clientInfo":{"name":"fixture"},"ignored":"private"},"id":1}));
        a.observe(
            false,
            &json!({"method":"item/commandExecution/requestApproval","id":1}),
        );
        a.observe(false, &json!({"id":1,"result":{}}));
        assert!(!a.idle());
        a.observe(true, &json!({"id":1,"result":{"decision":"decline"}}));
        assert!(a.idle());
        assert!(a.hello.as_ref().unwrap().get("ignored").is_none());
        a.observe(true, &json!({"method":"thread/start","id":"req"}));
        a.observe(false, &json!({"id":"req","result":{"thread":{"id":"abc"}}}));
        assert!(!a.idle());
        a.observe(
            false,
            &json!({"method":"turn/completed","params":{"threadId":"abc"}}),
        );
        assert!(a.idle());
        a.observe(
            true,
            &json!({"method":"process/spawn","id":10,"params":{"processHandle":"h"}}),
        );
        a.observe(false, &json!({"id":10,"result":{}}));
        assert!(!a.idle());
        a.observe(
            false,
            &json!({"method":"process/exited","params":{"processHandle":"h"}}),
        );
        assert!(a.idle());
        a.observe(
            false,
            &json!({"method":"thread/realtime/started","params":{"threadId":"abc"}}),
        );
        assert!(!a.idle());
        a.observe(
            false,
            &json!({"method":"thread/closed","params":{"threadId":"abc"}}),
        );
        assert!(a.idle() && a.subscriptions.is_empty());
    }
}
