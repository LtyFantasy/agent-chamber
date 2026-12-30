//! RH-48. Exercise the real dispatcher and journal. Only the RPC boundary is
//! scripted here. Native protocol and capability checks live with each family.
use super::*;
use crate::{
    adapter::{uid, Grant},
    device::{Codex, Device},
};
use std::path::Path;
use tokio::{sync::oneshot, time::timeout};

type Call = (Ticket, oneshot::Sender<Value>);

struct Probe {
    native: Family,
    ctx: Context,
    calls: mpsc::UnboundedSender<Call>,
}

#[async_trait::async_trait]
impl Adapter for Probe {
    fn harnesses(&self) -> &'static [&'static str] {
        self.native.harnesses()
    }
    async fn discover(&self) -> Result<()> {
        Ok(())
    }
    async fn execute(&self, ticket: Ticket) -> Result<Value> {
        assert!(
            self.harnesses().iter().any(|h| {
                self.ctx
                    .grants(h)
                    .iter()
                    .any(|g| g.matches(ticket.target()))
            }),
            "routed to the wrong family"
        );
        let (reply, result) = oneshot::channel();
        self.calls.send((ticket, reply)).unwrap();
        Ok(result.await?)
    }
    fn presence(&self) -> Vec<Value> {
        vec![]
    }
    fn handover_blocked(&self) -> bool {
        false
    }
    async fn close(&self) {}
}

fn device(dir: &Path) -> Result<Device> {
    let mut d = Device::prepare(
        "http://127.0.0.1",
        &[dir.to_owned()],
        &["codex,kimi-desktop,deepseek-harness,claude-code".into()],
        Codex::Auto,
    )?;
    d.endpoint_id = uid();
    d.journal(dir, true)?;
    Ok(d)
}

fn command(g: &Grant, thread: &str, action: Value) -> Value {
    json!({"commandId":uid(),"expiresAt":"2099-01-01T00:00:00Z",
        "target":g.target(thread, "r1"),"action":action})
}

struct Fixture {
    core: Arc<Core>,
    pool: Pool,
    ready: Value,
    deliver: mpsc::UnboundedSender<Receipt>,
    receipts: mpsc::UnboundedReceiver<Receipt>,
    calls: mpsc::UnboundedReceiver<Call>,
}

impl Fixture {
    fn start(dir: &Path, d: &Device) -> Result<Self> {
        let core = Core::new(dir.to_owned(), d.clone(), None)?;
        let ready = json!({"dsh":true,"claude":true});
        core.online(ready.clone(), CancellationToken::new())?;
        let (tx, calls) = mpsc::unbounded_channel();
        let factory: Factory = Arc::new(move |ctx| {
            [
                crate::codex::new(ctx.clone()),
                crate::kimi::new(ctx.clone()),
                crate::dsh::new(ctx.clone()),
                crate::claude::new(ctx.clone()),
            ]
            .into_iter()
            .map(|native| {
                Arc::new(Probe {
                    native,
                    ctx: ctx.clone(),
                    calls: tx.clone(),
                }) as Family
            })
            .collect()
        });
        let events: Events = Arc::new(|_| {});
        let pool = Pool::new(&core, &factory, &events);
        let (deliver, receipts) = mpsc::unbounded_channel();
        Ok(Self {
            core,
            pool,
            ready,
            deliver,
            receipts,
            calls,
        })
    }
    fn dispatch(&mut self, cmd: &Value) -> Result<()> {
        wire::validate("serverFrame", &json!({"type":"command","command":cmd}))?;
        self.pool
            .command(&self.core, cmd.clone(), &self.ready, &self.deliver)
    }
    async fn started(&mut self, cmd: &Value) -> Result<Call> {
        let call = timeout(Duration::from_secs(2), self.calls.recv())
            .await?
            .unwrap();
        assert_eq!(&call.0.command, cmd);
        Ok(call)
    }
    async fn expect(&mut self, value: &Value) -> Result<()> {
        let r = timeout(Duration::from_secs(2), self.receipts.recv())
            .await?
            .unwrap();
        assert_eq!(&r.value, value);
        Ok(())
    }
    async fn finish(mut self) -> Result<()> {
        timeout(Duration::from_secs(2), self.pool.close()).await?;
        assert!(self.calls.try_recv().is_err(), "unexpected extra dispatch");
        assert!(
            self.receipts.try_recv().is_err(),
            "unexpected extra receipt"
        );
        Ok(())
    }
}

#[tokio::test]
async fn desktop_input_cannot_target_other_harnesses() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let dir = dunce::canonicalize(tmp.path())?;
    let d = device(&dir)?;
    let mut f = Fixture::start(&dir, &d)?;
    f.ready["antigravityInput"] = json!(true);
    for g in &d.grants {
        let cmd = command(
            g,
            "thread",
            json!({"kind":"send","text":"test","mode":"auto","expectedTurnId":null,
                "antigravityAccess":"native"}),
        );
        f.dispatch(&cmd)?;
        f.expect(&json!({"commandId":cmd["commandId"],"state":"rejected","reason":"unsupported"}))
            .await?;
    }
    f.finish().await
}

#[tokio::test]
async fn lease_loss_before_and_after_dispatch_across_families() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let dir = dunce::canonicalize(tmp.path())?;
    let d = device(&dir)?;
    let mut f = Fixture::start(&dir, &d)?;
    for g in &d.grants {
        let send = || {
            command(
                g,
                "thread",
                json!({"kind":"send","text":"test","mode":"auto","expectedTurnId":null}),
            )
        };
        let cancelled = send();
        f.dispatch(&cancelled)?;
        // The claim is synchronous. On this current-thread runtime the spawned
        // work cannot start until the first await, so cancellation wins here.
        f.core.offline();
        f.expect(
            &json!({"commandId":cancelled["commandId"],"state":"rejected","reason":"expired"}),
        )
        .await?;
        f.core.online(f.ready.clone(), CancellationToken::new())?;

        let cmd = send();
        f.dispatch(&cmd)?;
        let (ticket, reply) = f.started(&cmd).await?;
        f.core.offline();
        f.core.online(f.ready.clone(), CancellationToken::new())?;
        assert!(!ticket.current());
        f.dispatch(&cmd)?; // duplicate while old RPC is still in flight
        drop(reply); // the old lease lost the result after submission
        let unknown = ticket.receipt("unknown");
        f.expect(&unknown).await?;
        f.dispatch(&cmd)?;
        f.expect(&unknown).await?;
        for key in ["nativeId", "runtimeId"] {
            let mut other = cmd.clone();
            other["target"][key] = json!("replacement");
            f.dispatch(&other)?;
            f.expect(&ticket.reject("workspace")).await?;
        }
    }
    f.finish().await
}

#[tokio::test]
async fn failed_claim_never_dispatches_and_failed_finish_recovers_unknown() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let dir = dunce::canonicalize(tmp.path())?;
    let d = device(&dir)?;
    let blocked = command(&d.grants[0], "a", json!({"kind":"open"}));
    let stop = command(
        &d.grants[0],
        "b",
        json!({"kind":"stop","expectedTurnId":"live"}),
    );
    // Install faults before the journal takes its exclusive lock. Recovery
    // marks unresolved claims completed without writing a receipt.
    rusqlite::Connection::open(dir.join(format!("{}.sqlite", d.endpoint_id)))?.execute_batch(
        &format!(
            "CREATE TRIGGER fail_claim BEFORE INSERT ON commands WHEN NEW.id = '{}'
                  BEGIN SELECT RAISE(ABORT,'claim failed'); END;
                  CREATE TRIGGER fail_finish BEFORE UPDATE OF receipt ON commands
                  BEGIN SELECT RAISE(ABORT,'finish failed'); END;",
            blocked["commandId"].as_str().unwrap()
        ),
    )?;
    let mut f = Fixture::start(&dir, &d)?;
    assert!(f
        .dispatch(&blocked)
        .unwrap_err()
        .to_string()
        .contains("claim failed"));
    f.dispatch(&stop)?;
    let (ticket, reply) = f.started(&stop).await?;
    reply.send(ticket.receipt("applied")).unwrap();
    timeout(Duration::from_secs(2), f.core.failure.cancelled()).await?;
    f.finish().await?;

    let mut restarted = Fixture::start(&dir, &d)?;
    let recent = restarted.core.lock().journal.recent()?;
    assert_eq!(recent.len(), 1);
    assert_eq!(recent[0].value, ticket.receipt("unknown"));
    restarted.dispatch(&stop)?;
    restarted.expect(&ticket.receipt("unknown")).await?;
    restarted.finish().await
}

#[tokio::test]
async fn stalled_open_allows_stop_in_another_session_and_lease_cancellation() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let dir = dunce::canonicalize(tmp.path())?;
    let d = device(&dir)?;
    let mut f = Fixture::start(&dir, &d)?;
    let g = &d.grants[0];
    let open = command(g, "slow", json!({"kind":"open"}));
    f.dispatch(&open)?;
    let (pending, reply) = f.started(&open).await?;
    for turn in ["stale", "live"] {
        let stop = command(g, "other", json!({"kind":"stop","expectedTurnId":turn}));
        f.dispatch(&stop)?;
        let (ticket, done) = f.started(&stop).await?;
        let result = if turn == "live" {
            ticket.receipt("applied")
        } else {
            ticket.reject("stale_turn")
        };
        done.send(result.clone()).unwrap();
        f.expect(&result).await?;
        f.dispatch(&stop)?;
        f.expect(&result).await?;
    }
    assert!(pending.current());
    f.core.offline();
    assert!(!pending.current());
    drop(reply);
    f.expect(&pending.receipt("unknown")).await?;
    f.finish().await
}
