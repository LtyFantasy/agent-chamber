//! Socket-level regressions for race conditions not deterministic on live clients.
mod codex_support;
use chamber_connector::{
    adapter::{uid, Adapter, Endpoint},
    codex,
};
use codex_support::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value as V};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{net::TcpListener, sync::mpsc};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        handshake::server::{Request, Response},
        Message,
    },
};

struct Rig {
    _tmp: tempfile::TempDir,
    f: Arc<Fixture>,
    a: Arc<dyn Adapter>,
    events: mpsc::Sender<V>,
    calls: Arc<Mutex<Vec<V>>>,
    loaded: Arc<AtomicBool>,
    on_resume: Arc<Mutex<Vec<V>>>,
}
impl Rig {
    async fn new(active: bool, known: bool) -> Self {
        let rig = Self::detached(active, known).await;
        assert_eq!(rig.run(json!({"kind":"open"})).await["state"], "applied");
        rig
    }
    async fn detached(active: bool, known: bool) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let mut fixture = Fixture::new(tmp.path());
        fixture.desktop = true;
        let f = Arc::new(fixture);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        *f.endpoint.lock().unwrap() = Some(Endpoint {
            url: format!("ws://{}/api", listener.local_addr().unwrap()),
            token: "fixture-only".into(),
            home: f.home.clone(),
        });
        let calls = Arc::new(Mutex::new(vec![]));
        let trace = calls.clone();
        let loaded = Arc::new(AtomicBool::new(true));
        let live = loaded.clone();
        let on_resume = Arc::new(Mutex::new(Vec::new()));
        let inject = on_resume.clone();
        let (events, mut rx) = mpsc::channel::<V>(64);
        let host = f.clone();
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = accept_hdr_async(tcp, |req: &Request, res: Response| {
                assert_eq!(req.headers()["authorization"], "Bearer fixture-only");
                Ok(res)
            })
            .await
            .unwrap();
            let mut status = if active { "active" } else { "idle" };
            let mut thread = json!({"id":"thread","cwd":host.grant.cwd,"turns":[],"name":"fixture","createdAt":1700000000,"updatedAt":1700000100,"status":{"type":status}});
            loop {
                let input = tokio::select! {
                    msg=rx.recv()=>{
                        let Some(event)=msg else{break};
                        if event.is_null(){break}
                        if event["method"]=="turn/started"{status="active"}
                        if event["method"]=="turn/completed"&&event["params"]["turn"]["id"]=="now"{status="idle"}
                        if ws.send(Message::Text(event.to_string().into())).await.is_err(){break}
                        continue
                    }
                    data=ws.next()=>data
                };
                let Some(Ok(Message::Text(text))) = input else {
                    break;
                };
                let msg: V = serde_json::from_str(&text).unwrap();
                trace.lock().unwrap().push(msg.clone());
                let p = &msg["params"];
                thread["status"]["type"] = json!(status);
                let mut out = vec![];
                let result = match msg["method"].as_str() {
                    None | Some("initialized") => continue,
                    Some("initialize") => {
                        json!({"codexHome":host.home,"userAgent":"codex/0.179.2-alpha.5"})
                    }
                    Some("model/list") => {
                        json!({"data":[{"model":"fixture","supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"high"}]},{"model":"hidden","hidden":true}]})
                    }
                    Some("thread/loaded/list") if !live.load(Ordering::SeqCst) => {
                        json!({"data":["foreign"]})
                    }
                    Some("thread/loaded/list") => json!({"data":["thread","foreign"]}),
                    Some("thread/list") => {
                        json!({"data":[thread,{"id":"child","parentThreadId":"thread","cwd":host.grant.cwd,"preview":"SECRET"},{"id":"foreign","cwd":host.home}]})
                    }
                    Some("thread/read") => {
                        assert_eq!(p["threadId"], "thread");
                        assert_eq!(p["includeTurns"], false);
                        json!({"thread":thread})
                    }
                    Some("thread/resume") => {
                        assert_eq!(p["threadId"], "thread");
                        assert!(p.get("sandbox").is_none() && p.get("approvalPolicy").is_none());
                        out.append(&mut inject.lock().unwrap());
                        assert_eq!(p["excludeTurns"], true);
                        assert_eq!(p["initialTurnsPage"]["limit"], 8);
                        assert_eq!(p["initialTurnsPage"]["itemsView"], "notLoaded");
                        if active {
                            // Deliberately reuse the exact pending client request id.
                            out.push(json!({"id":msg["id"],"method":"item/commandExecution/requestApproval","params":{"threadId":"thread","turnId":"now","itemId":"exec","cwd":host.grant.cwd,"command":"echo fixture","availableDecisions":["decline","cancel"]}}));
                        }
                        let mut heads = vec![
                            json!({"id":"now","status":if active{"inProgress"}else{"completed"},"startedAt":1700000050}),
                        ];
                        for i in 0..7 {
                            heads.push(json!({"id":format!("older{i}"),"status":"completed","startedAt":1700000001}));
                        }
                        let mut value = json!({"thread":thread,"initialTurnsPage":{"data":heads},"model":"fixture","reasoningEffort":"low"});
                        if known {
                            value["sandbox"] = json!({"type":"readOnly"});
                            value["approvalPolicy"] = json!("on-request");
                        }
                        value
                    }
                    Some("thread/items/list") => {
                        assert_eq!(p["deferImages"], true);
                        assert_eq!(p["deferOutput"]["commandExecution"], false);
                        assert_eq!(p["deferOutput"]["mcpToolCall"], false);
                        assert_eq!(p["limit"], 16);
                        let turn = &p["turnId"];
                        if turn == "now" {
                            json!({"data":[
                                {"turnId":turn,"item":{"id":"out","type":"commandExecution","status":"completed"},"outputDeferred":true},
                                {"turnId":turn,"item":{"id":"deferred-mcp","type":"mcpToolCall","tool":"list","status":"completed"},"outputDeferred":true},
                                {"turnId":turn,"item":{"id":"img","type":"imageGeneration","imageRef":{"turnId":turn,"itemId":"img","index":0}}},
                                {"turnId":turn,"item":{"id":"file","type":"agentMessage","text":"[source](file.txt#L7) [not local](https://example.org)"},"completedAtMs":1700000001002i64},
                                {"turnId":turn,"item":{"id":"history-mcp","type":"mcpToolCall","server":"demo","tool":"open","arguments":{"path":"a.txt"},"result":{"content":[{"type":"text","text":"historical output"}]},"status":"completed"}},
                                {"turnId":turn,"item":{"id":"hidden","type":"reasoning","text":"SECRET"}}
                            ]})
                        } else {
                            json!({"data":[{"turnId":turn,"item":{"id":if turn=="older6"{"late"}else{turn.as_str().unwrap()},"type":"agentMessage","text":"earlier"}}]})
                        }
                    }
                    Some("thread/images/read") => {
                        json!({"url":"data:image/png;base64,iVBORw0KGgo="})
                    }
                    Some("thread/items/read") => {
                        json!({"data":[
                            {"turnId":"other","item":{"id":"deferred-mcp","type":"mcpToolCall","result":{"text":"SECRET"}}},
                            {"turnId":"now","item":{"id":"deferred-mcp","type":"mcpToolCall","result":{"text":"resolved fallback"}}},
                            {"turnId":"now","item":{"id":"out","type":"commandExecution","aggregatedOutput":format!("{}tail","x".repeat(32768))}}
                        ]})
                    }
                    Some("thread/goal/get") => json!({"goal":null}),
                    Some("thread/settings/update") => {
                        assert_eq!(p["effort"], "high");
                        out.push(json!({"method":"thread/settings/updated","params":{"threadId":"thread","threadSettings":{
                            "cwd":host.grant.cwd,"model":"fixture","effort":"high","approvalPolicy":"on-request","sandboxPolicy":{"type":"readOnly"}}}}));
                        json!({})
                    }
                    Some("thread/compact/start") => {
                        out.extend([
                            json!({"method":"turn/started","params":{"threadId":"thread","turn":{"id":"compact"}}}),
                            json!({"method":"item/completed","params":{"threadId":"thread","turnId":"compact","item":{"type":"contextCompaction"}}}),
                            json!({"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"compact","status":"completed"}}})
                        ]);
                        json!({})
                    }
                    Some("turn/start") => json!({"turn":{"id":"new"}}),
                    // The test controls the ACK boundary and can drop the socket instead.
                    Some("turn/steer") => continue,
                    Some("turn/interrupt") => json!({}),
                    Some(m) => panic!("unexpected method {m}"),
                };
                out.push(json!({"id":msg["id"],"result":result}));
                for frame in out {
                    if ws
                        .send(Message::Text(frame.to_string().into()))
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
            }
        });
        let a = codex::new(f.clone());
        a.discover().await.unwrap();
        assert_eq!(f.updates.lock().unwrap().len(), 1);
        assert_eq!(f.latest()["capabilities"]["send"], false);
        Self {
            loaded,
            on_resume,
            _tmp: tmp,
            f,
            a,
            events,
            calls,
        }
    }
    fn count(&self, method: &str) -> usize {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c["method"] == method)
            .count()
    }
    async fn wake(&self) -> V {
        let mut t = ticket(self.f.target(), send("hello"));
        t.command["idleWake"] = json!(true);
        self.a.execute(t).await.unwrap()
    }
    async fn event(&self, method: &str, mut params: V) {
        if params.get("threadId").is_none() {
            params["threadId"] = json!("thread");
        }
        self.events
            .send(json!({"method":method,"params":params}))
            .await
            .unwrap();
    }
    async fn run(&self, a: V) -> V {
        self.f.run(&self.a, a).await
    }
}

#[tokio::test]
async fn steer_echo_does_not_replace_an_ack_or_prove_interrupt_completion() {
    for lose_ack in [false, true] {
        let rig = Rig::new(false, true).await;
        let f = &rig.f;
        rig.event("turn/started", json!({"turn":{"id":"live"}}))
            .await;
        f.wait("active turn", |s| s["turnId"] == "live").await;
        let steer = json!({"kind":"send","mode":"steer","expectedTurnId":"live","text":"same"});
        let mut stale = f.target();
        stale["runtimeId"] = json!(uid());
        let old = rig.a.execute(ticket(stale, steer.clone())).await.unwrap();
        assert_eq!(old["reason"], "stale_target");
        assert_eq!(rig.count("turn/steer"), 0);
        let (receipt, ()) = tokio::join!(rig.run(steer), async {
            f.wait("native steer", |_| rig.count("turn/steer") == 1)
                .await;
            let request = rig.calls.lock().unwrap().last().unwrap().clone();
            assert_eq!(request["params"]["expectedTurnId"], "live");
            assert_eq!(request["params"]["threadId"], "thread");
            assert!(request["params"].get("clientUserMessageId").is_none());
            // Same text on this socket, without a trustworthy link to our command.
            for (method, thread, turn, id) in [
                ("item/completed", "foreign", "live", "foreign-item"),
                ("item/completed", "thread", "old", "late-item"),
                ("item/started", "thread", "live", "local-item"),
                ("item/completed", "thread", "live", "local-item"),
            ] {
                let item =
                    json!({"id":id,"type":"userMessage","content":[{"type":"text","text":"same"}]});
                rig.event(method, json!({"threadId":thread,"turnId":turn,"item":item}))
                    .await;
            }
            f.wait("echo before ACK", |_| {
                f.messages()
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|m| m["messageId"] == "local-item" && m["status"] == "completed")
            })
            .await;
            let reply = if lose_ack {
                V::Null
            } else {
                json!({"id":request["id"],"result":{"turnId":"live"}})
            };
            rig.events.send(reply).await.unwrap();
        });
        if lose_ack {
            assert_eq!(receipt["state"], "unknown");
            assert!(receipt["delivery"].is_null());
        } else {
            assert_eq!(receipt["state"], "applied");
            assert_eq!(receipt["delivery"], "steer");
            assert_eq!(receipt["turnId"], "live");
            let stop = rig
                .run(json!({"kind":"stop","expectedTurnId":"live"}))
                .await;
            assert_eq!(stop["state"], "accepted");
            assert_eq!(rig.count("turn/interrupt"), 1);
            rig.events.send(V::Null).await.unwrap();
        }
        f.wait("lost connection", |s| s["phase"] == "unknown").await;
        assert_eq!(rig.count("turn/steer"), 1);
        assert_eq!(rig.count("turn/start"), 0);
        assert!(!f.updates.lock().unwrap().iter().any(|u| u["turnOutcomes"]
            .as_array()
            .is_some_and(|a| a.iter().any(|o| o["turnId"] == "live"))));
        let messages = f.messages().to_string();
        assert!(!messages.contains("foreign-item") && !messages.contains("late-item"));
        rig.a.close().await;
    }
}

#[tokio::test]
async fn scoped_approval_stream_history_outcomes_and_realtime_only_origin() {
    let rig = Rig::new(true, true).await;
    let f = &rig.f;
    assert!(rig.a.handover_blocked());
    assert_eq!(f.latest()["phase"], "approval");
    let page = f.latest()["capabilities"]["historyPage"].clone();
    let request = f.latest()["approvals"][0]["requestId"].clone();
    assert!(request.as_str().unwrap().starts_with("n:"));
    let mut a =
        json!({"kind":"approve","requestId":request,"decision":"accept","expectedTurnId":"now"});
    assert_eq!(rig.run(a.clone()).await["reason"], "stale_request");
    a["decision"] = json!("decline");
    assert_eq!(rig.run(a).await["state"], "accepted");
    rig.event("thread/status/changed", json!({"status":{"type":"active"}}))
        .await;
    rig.event("turn/plan/updated",json!({"turnId":"now","plan":[{"step":"test","status":"inProgress","private":"SECRET"}],"explanation":"SECRET"})).await;
    rig.event(
        "item/agentMessage/delta",
        json!({"turnId":"now","itemId":"late","delta":"streamed"}),
    )
    .await;
    f.wait("stream delta", |_| {
        f.messages().to_string().contains("streamed")
    })
    .await;
    assert!(rig
        .calls
        .lock()
        .unwrap()
        .iter()
        .any(|v| v["result"]["decision"] == "decline"));
    assert_eq!(
        f.latest()["activity"]["steps"],
        json!([{"step":"test","status":"inProgress"}])
    );
    rig.event(
        "item/completed",
        json!({"turnId":"now","item":{"id":"late","type":"agentMessage","text":"completed live"}}),
    )
    .await;
    let action = json!({"kind":"open","historyPage":page});
    assert_eq!(rig.run(action.clone()).await["state"], "applied");
    assert_eq!(rig.run(action).await["reason"], "stale_target");
    assert!(!f
        .messages()
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["messageId"] == "late" && m["text"] == "earlier"));
    let proof = uid();
    let mut item = json!({"id":"mcp","type":"mcpToolCall","status":"completed","server":"chamber","tool":"topic_controller_send_message","arguments":"secret=raw-argument",
        "result":{"structuredContent":{"id":uid(),"notification":{"proof":proof}}}});
    rig.event("item/completed", json!({"turnId":"other","item":item}))
        .await;
    rig.event("item/completed", json!({"turnId":"now","item":item}))
        .await;
    item["result"]["idempotentReplay"] = json!(true);
    rig.event("item/completed", json!({"turnId":"now","item":item}))
        .await;
    rig.event("turn/started", json!({"turn":{"id":"next"}}))
        .await;
    rig.event(
        "turn/completed",
        json!({"turn":{"id":"now","status":"interrupted"}}),
    )
    .await;
    rig.event(
        "turn/completed",
        json!({"turn":{"id":"now","status":"completed"}}),
    )
    .await;
    f.wait("new turn", |s| {
        s["turnId"] == "next"
            && f.updates
                .lock()
                .unwrap()
                .iter()
                .any(|u| u["turnOutcomes"][0]["status"] == "interrupted")
    })
    .await;
    assert_eq!(f.origins.lock().unwrap().len(), 1);
    let frames = json!(*f.updates.lock().unwrap()).to_string();
    assert!(!frames.contains("SECRET"));
    assert!(frames.contains("secret=raw-argument") && frames.contains("historical output"));
    assert!(frames.contains("topic_controller_send_message"));
    assert!(frames.contains("resolved fallback") && frames.contains("xxxtail"));
    // The live native receipt is still processed exactly once. Neither the
    // serialized tool result nor the identifier alone can emit an origin.
    assert!(frames.contains(&proof));
    assert_eq!(f.latest()["turnId"], "next");
    assert!(rig.a.presence().is_empty());
    rig.a.close().await;
}

#[tokio::test]
async fn media_and_deferred_output_and_controls() {
    let rig = Rig::new(false, true).await;
    let f = &rig.f;
    assert_eq!(rig.a.presence().len(), 1);
    assert_eq!(f.images.lock().unwrap().len(), 1);
    assert!(f.uploads.lock().unwrap().is_empty());
    let messages = f.messages();
    let attachment = |id: &str| {
        messages
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["messageId"] == id)
            .unwrap()["attachments"][0]
            .clone()
    };
    assert_eq!(attachment("file")["line"], 7);
    let mut fetch =
        json!({"kind":"fetch","messageId":"other","attachmentId":attachment("file")["id"]});
    assert_eq!(rig.run(fetch.clone()).await["reason"], "file_unavailable");
    fetch["messageId"] = json!("file");
    std::fs::write(f.grant.cwd.join("file.txt"), "new bytes").unwrap();
    assert_eq!(rig.run(fetch).await["state"], "applied");
    assert_eq!(f.uploads.lock().unwrap()[0], b"new bytes");
    let output = json!({"kind":"fetch","messageId":"out","attachmentId":attachment("out")["id"],"offset":32768});
    assert_eq!(rig.run(output).await["state"], "applied");
    assert_eq!(f.uploads.lock().unwrap()[1], b"tail");
    let effort = |value: &str| json!({"kind":"settings","change":{"type":"effort","value":value}});
    assert_eq!(rig.run(effort("unsupported")).await["state"], "rejected");
    assert_eq!(rig.run(effort("high")).await["state"], "applied");
    let compact = rig.run(json!({"kind":"compact"})).await;
    assert_eq!(compact["state"], "accepted");
    assert_eq!(
        f.latest()["capabilities"]["controls"]["compaction"],
        json!({"commandId":compact["commandId"],"status":"completed"})
    );
    let mut a = send("mixed");
    let image = uid();
    let file = uid();
    a["attachments"] = json!([{"id":image,"kind":"image","name":"same.png","size":8},{"id":file,"kind":"file","name":"same.png","size":5}]);
    f.downloads
        .lock()
        .unwrap()
        .extend([b"\x89PNG\r\n\x1a\n".to_vec(), b"hello".to_vec()]);
    assert_eq!(rig.run(a.clone()).await["state"], "applied");
    assert_eq!(rig.run(a).await["state"], "applied");
    let last = rig.calls.lock().unwrap().last().unwrap().clone();
    assert_eq!(last["method"], "turn/start");
    assert_eq!(last["params"]["input"][1]["type"], "localImage");
    assert!(last["params"]["input"][0]["text"]
        .as_str()
        .unwrap()
        .contains(&file));
    assert!(last["params"].get("sandbox").is_none());
    assert!(last["params"].get("approvalPolicy").is_none());
    rig.a.close().await;
}
#[tokio::test]
async fn first_wake_attaches_only_for_this_connection() {
    let rig = Rig::detached(false, true).await;
    assert_eq!(rig.run(send("ordinary")).await["reason"], "open_required");
    assert_eq!(rig.count("thread/resume"), 0);
    assert_eq!(rig.wake().await["delivery"], "newTurn");
    assert_eq!(rig.count("thread/resume"), 1);
    assert_eq!(rig.count("turn/start"), 1);
    // Rediscover the same native ID after the subscription closes.
    rig.event("thread/closed", json!({})).await;
    rig.f.wait("closed", |s| s["phase"] == "unloaded").await;
    rig.a.discover().await.unwrap();
    assert_eq!(rig.count("thread/resume"), 1);
    assert_eq!(rig.f.latest()["capabilities"]["send"], false);

    // A subsequent explicit Web open while attached must preserve normal reconnects.
    assert_eq!(rig.wake().await["delivery"], "newTurn");
    assert_eq!(rig.run(json!({"kind":"open"})).await["state"], "applied");
    assert_eq!(rig.count("thread/resume"), 2);
    rig.event("thread/closed", json!({})).await;
    rig.f.wait("closed", |s| s["phase"] == "unloaded").await;
    rig.a.discover().await.unwrap();
    assert_eq!(rig.count("thread/resume"), 3);
    assert_eq!(rig.count("turn/start"), 2);
    rig.a.close().await;
}

#[tokio::test]
async fn first_wake_never_resumes_closed_or_busy_threads_or_overrides_access() {
    for active in [true, false] {
        let rig = Rig::detached(active, true).await;
        // Keep thread/read idle in the second case, but drop this ID from loaded/list.
        rig.loaded.store(active, Ordering::SeqCst);
        assert_eq!(rig.wake().await["state"], "rejected");
        assert_eq!(rig.count("thread/resume"), 0);
        assert_eq!(rig.count("turn/start"), 0);
        rig.a.close().await;
    }
    let rig = Rig::detached(false, false).await;
    assert_eq!(rig.wake().await["reason"], "access_confirmation_required");
    assert_eq!(rig.count("thread/resume"), 1);
    assert_eq!(rig.count("turn/start"), 0);
    rig.a.close().await;
}

#[tokio::test]
async fn a_turn_during_resume_invalidates_the_original_idle_sample() {
    let rig = Rig::detached(false, true).await;
    rig.on_resume.lock().unwrap().extend([
        json!({"method":"turn/started","params":{"threadId":"thread","turn":{"id":"intervening"}}}),
        json!({"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"intervening","status":"completed"}}}),
    ]);
    assert_eq!(rig.wake().await["state"], "rejected");
    assert_eq!(rig.f.latest()["phase"], "idle");
    assert_eq!(rig.count("turn/start"), 0);
    assert_eq!(rig.count("turn/steer"), 0);
    rig.a.close().await;
}

#[tokio::test]
async fn stale_grants_notifications_and_confirmation() {
    let rig = Rig::new(false, false).await;
    let f = &rig.f;
    let mut t = ticket(f.target(), send("not the fixed template"));
    t.command["notification"] = json!({"topicId":uid(),"messageId":uid()});
    assert_eq!(
        rig.a.execute(t).await.unwrap()["reason"],
        "invalid_notification"
    );
    assert_eq!(
        rig.run(send("hi")).await["reason"],
        "access_confirmation_required"
    );
    let mut a = send("confirmed");
    a["confirmUnknownAccess"] = json!(true);
    assert_eq!(rig.run(a.clone()).await["state"], "applied");
    a["attachments"] = json!([{"id":uid(),"name":"a.txt","kind":"file","size":2}]);
    f.revoke_on_download.store(true, Ordering::SeqCst);
    f.downloads.lock().unwrap().push(b"ok".to_vec());
    assert_eq!(rig.run(a).await["state"], "rejected");
    tokio::time::sleep(Duration::from_millis(10)).await;
    assert_eq!(
        rig.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|v| v["method"] == "turn/start")
            .count(),
        1
    );
    rig.a.close().await;
}
