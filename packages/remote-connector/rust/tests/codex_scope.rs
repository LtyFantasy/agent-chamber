//! Ordered, synthetic native replies for scope changes and protocol errors
//! that cannot be forced on the Store client. No user configuration is read.
mod codex_support;
use chamber_connector::{
    adapter::{Adapter, Endpoint, Grant},
    codex, common,
};
use codex_support::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value as V};
use std::sync::{atomic::Ordering, Arc, Mutex};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Normal,
    Reject,
    NewRoute,
    Moved,
    Omitted,
    MovedOnResume,
    Event,
}
struct Server {
    _tmp: tempfile::TempDir,
    f: Arc<Fixture>,
    a: Arc<dyn Adapter>,
    native: Arc<Mutex<Mode>>,
    calls: Arc<Mutex<Vec<V>>>,
    drop_socket: tokio_util::sync::CancellationToken,
}
impl Server {
    async fn new(fixed: bool, initial: Mode) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let mut host = Fixture::new(temp.path());
        let dir = host.home.join("also-approved");
        std::fs::create_dir_all(&dir).unwrap();
        let (cwd, identity) = common::directory(&dir).unwrap();
        host.additional.push(Grant {
            cwd,
            identity,
            view: json!({"harness":"codex","installationId":"i","workspaceId":"other"}),
        });
        host.desktop = true;
        host.fixed = fixed;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        *host.endpoint.lock().unwrap() = Some(Endpoint {
            home: host.home.clone(),
            url: format!("ws://{}/local", listener.local_addr().unwrap()),
            token: "fixture".into(),
        });
        let host = Arc::new(host);
        let native = Arc::new(Mutex::new(initial));
        let trace = Arc::new(Mutex::new(Vec::<V>::new()));
        let server = Self {
            _tmp: temp,
            a: codex::new(host.clone()),
            f: host.clone(),
            native: native.clone(),
            calls: trace.clone(),
            drop_socket: tokio_util::sync::CancellationToken::new(),
        };
        let abort = server.drop_socket.clone();
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            drop(listener);
            let mut ws = accept_async(tcp).await.unwrap();
            while let Some(Ok(Message::Text(raw))) =
                tokio::select! { _=abort.cancelled()=>None, frame=ws.next()=>frame }
            {
                let request: V = serde_json::from_str(&raw).unwrap();
                trace.lock().unwrap().push(request.clone());
                let mode = *native.lock().unwrap();
                let p = &request["params"];
                let mut moved = false;
                let mut reject = false;
                let mut t = json!({"id":"t","name":"ok","cwd":host.grant.cwd,"status":{"type":"idle"},"turns":[],"updatedAt":1700000000});
                let data = match request["method"].as_str().unwrap() {
                    "initialize" => json!({"codexHome":host.home,"userAgent":"codex/0.159.0"}),
                    "initialized" => continue,
                    "model/list" => json!({"data":[]}),
                    "thread/loaded/list" => json!({"data":["t","unrelated"]}),
                    "thread/list" if mode == Mode::Reject => {
                        reject = true;
                        V::Null
                    }
                    "thread/list" if p["cwd"] == json!(host.additional[0].cwd) => {
                        json!({"data":[]})
                    }
                    "thread/list" if mode == Mode::Omitted => json!({"data":[]}),
                    "thread/list" => {
                        if mode == Mode::NewRoute {
                            host.endpoint.lock().unwrap().as_mut().unwrap().token =
                                "replacement".into();
                        }
                        if mode == Mode::Moved {
                            t["cwd"] = json!(host.home);
                            moved = true;
                        }
                        if mode == Mode::Event {
                            moved = true;
                        }
                        json!({"data":[t,{"id":"unrelated","cwd":host.home,"name":"secret"},
                            {"id":"mixed","cwd":host.additional[0].cwd,"name":"secret"}]})
                    }
                    "thread/read" => {
                        assert_eq!(p["threadId"], "t");
                        assert_eq!(p["includeTurns"], false);
                        if mode == Mode::Omitted {
                            t["cwd"] = json!(host.home);
                            moved = true;
                        }
                        json!({"thread":t})
                    }
                    "thread/resume" => {
                        if mode == Mode::MovedOnResume {
                            t["cwd"] = json!(host.home);
                            moved = true;
                        }
                        json!({"thread":t,"approvalPolicy":"never","sandbox":{"type":"readOnly"}})
                    }
                    method => panic!("unexpected call {method}"),
                };
                let mut frames = vec![if reject {
                    json!({"id":request["id"],"error":{"code":-32602,"message":"unsupported"}})
                } else {
                    json!({"id":request["id"],"result":data})
                }];
                if moved {
                    if mode == Mode::Event {
                        frames.push(json!({"method":"thread/settings/updated","params":{"threadId":"t","threadSettings":{"cwd":host.home}}}));
                    }
                    frames.push(json!({"method":"thread/name/updated","params":{"threadId":"t","threadName":"secret"}}));
                    frames.push(json!({"method":"turn/started","params":{"threadId":"t","turn":{"id":"new"}}}));
                    frames.push(json!({"method":"item/completed","params":{"threadId":"t","turnId":"new","item":{"id":"item","type":"agentMessage","text":"secret"}}}));
                }
                for frame in frames {
                    if ws.send(Message::text(frame.to_string())).await.is_err() {
                        return;
                    }
                }
            }
        });
        server.a.discover().await.unwrap();
        server
    }
    fn calls(&self, method: &str) -> Vec<V> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|v| v["method"] == method)
            .map(|v| v["params"].clone())
            .collect()
    }
    async fn open(&self) -> V {
        self.f.run(&self.a, json!({"kind":"open"})).await
    }
}
#[tokio::test]
async fn fixed_scans_are_partitioned_and_automatic_scans_remain_global() {
    for fixed in [true, false] {
        let r = Server::new(fixed, Mode::Normal).await;
        let queries = r.calls("thread/list");
        if fixed {
            assert_eq!(queries.len(), 2);
            for (i, g) in [&r.f.grant, &r.f.additional[0]].into_iter().enumerate() {
                assert_eq!(queries[i]["cwd"], json!(g.cwd));
                assert_eq!(
                    queries[i]["sourceKinds"],
                    json!(["cli", "vscode", "appServer"])
                );
            }
        } else {
            assert_eq!(queries.len(), 1);
            assert!(queries[0].get("cwd").is_none() && queries[0].get("sourceKinds").is_none());
        }
        assert!(r.calls("thread/read").is_empty());
        assert_eq!(r.a.snapshots().await, vec![r.f.latest()]);
        assert_eq!(r.f.updates.lock().unwrap().len(), 1);
        assert_eq!(r.f.latest()["nativeId"], "t");
        let proof = r.f.discovered.lock().unwrap()[0].clone();
        assert!(!proof.is_cancelled());
        r.f.allowed.store(false, Ordering::SeqCst);
        assert!(r.a.snapshots().await.is_empty());
        r.a.close().await;
        assert!(proof.is_cancelled());
    }
}
#[tokio::test]
async fn handover_proof_requires_the_same_pipe_and_a_live_adapter() {
    let stale = Server::new(true, Mode::NewRoute).await;
    assert!(stale.f.discovered.lock().unwrap().is_empty());
    assert!(stale.a.snapshots().await.is_empty());
    stale.a.close().await;
    let r = Server::new(true, Mode::Normal).await;
    let proof = r.f.discovered.lock().unwrap()[0].clone();
    assert!(!proof.is_cancelled());
    r.drop_socket.cancel();
    tokio::time::timeout(std::time::Duration::from_secs(2), proof.cancelled())
        .await
        .unwrap();
    r.a.close().await;
}
#[tokio::test]
async fn rejecting_native_cwd_does_not_trigger_unfiltered_fallback() {
    let r = Server::new(true, Mode::Reject).await;
    let queries = r.calls("thread/list");
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0]["cwd"], json!(r.f.grant.cwd));
    assert!(r.f.discovered.lock().unwrap().is_empty());
    assert!(r.a.snapshots().await.is_empty());
    assert!(r.f.updates.lock().unwrap().is_empty());
    r.a.close().await;
}
#[tokio::test]
async fn lost_project_authority_invalidates_opened_target_before_the_next_native_frame() {
    for mode in [Mode::Omitted, Mode::Moved, Mode::MovedOnResume, Mode::Event] {
        let r = Server::new(true, Mode::Normal).await;
        let original = r.f.target();
        if mode == Mode::MovedOnResume {
            *r.native.lock().unwrap() = mode;
            assert_eq!(r.open().await["state"], "rejected");
        } else {
            assert_eq!(r.open().await["state"], "applied");
            *r.native.lock().unwrap() = mode;
            r.a.discover().await.unwrap();
        }
        let before = r.calls("thread/read").len();
        let v =
            r.a.execute(ticket(original, send("not authorized")))
                .await
                .unwrap();
        assert_eq!(v["state"], "rejected");
        assert_eq!(before, r.calls("thread/read").len());
        assert!(r.a.presence().is_empty());
        assert!(r.a.snapshots().await.is_empty());
        assert!(!json!(&*r.f.updates.lock().unwrap())
            .to_string()
            .contains("secret"));
        assert!(r.calls("turn/start").is_empty());
        *r.native.lock().unwrap() = Mode::Normal;
        r.a.discover().await.unwrap();
        assert_eq!(
            r.calls("thread/resume").len(),
            1,
            "revoked subscriptions need a fresh open"
        );
        assert_eq!(r.f.latest()["directory"]["origin"], false);
        r.a.close().await;
    }
}
