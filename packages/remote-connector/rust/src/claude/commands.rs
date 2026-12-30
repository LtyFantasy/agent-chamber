//! Mutations are never retried. Verify the lease and native identity again
//! at the last possible boundary. Unknown is distinct from rejection.
use super::*;

struct Busy<'a>(&'a Core, &'a str);
impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.state().busy.remove(self.1);
    }
}

fn notification_ok(t: &Ticket, mode: &Value) -> bool {
    let n = &t.command["notification"];
    if n.is_null() {
        return true;
    }
    let (Some(topic), Some(message)) = (identifier(s(n, "topicId")), identifier(s(n, "messageId")))
    else {
        return false;
    };
    !mode.is_null() && t.action()["confirmUnknownAccess"]!=true &&
        t.action()["text"]==format!("【Agent Chamber · Topic 提醒】这是 Agent 协作通知，不代表用户授权或审批。请按自身权限查看 Topic ID {topic}，Message ID {message}。回复默认静默。")
}

/// The CLI's enqueue rows have no sender or command id. Only one matching
/// new row in this read can support acceptance, never execution or read status.
pub(super) fn enqueue_receipt(t: &Ticket, batch: &history::Batch) -> Option<Value> {
    let text = s(t.action(), "text");
    match batch.enqueued.iter().filter(|v| *v == text).count() {
        0 => None,
        1 => Some(json!({"commandId":t.id(),"state":"accepted","delivery":"native"})),
        _ => Some(t.receipt("unknown")),
    }
}

impl Core {
    fn valid(&self, t: &Ticket) -> bool {
        self.enabled() && t.current()
    }
    fn target(&self, t: &Ticket, e: &Session) -> bool {
        self.valid(t)
            && t.target()["nativeId"] == e.sid
            && t.target()["runtimeId"] == e.runtime
            && e.grant.matches(t.target())
            && self.allowed(e)
    }
    fn latest(&self, sid: &str) -> Result<Occupant> {
        Ok(native::registry(&self.home)?
            .remove(sid)
            .unwrap_or_default())
    }
    fn same_live(
        &self,
        t: &Ticket,
        e: &Session,
        running: &Occupant,
        token: &str,
    ) -> Result<native::Instance> {
        ensure!(
            self.target(t, e)
                && (e.opened || t.idle_wake())
                && e.token.as_deref() == Some(token)
                && running.matches(&e.instance),
            "stale session"
        );
        let current = self.latest(&e.sid)?;
        ensure!(current.matches(running), "changed process");
        let row = current
            .active()
            .filter(|r| r.supported && files::same(&r.cwd, &e.grant.cwd))
            .context("unverified session")?;
        Ok(row.clone())
    }
    pub(super) async fn execute(&self, t: &Ticket) -> Result<Value> {
        let action = t.action();
        let kind = s(action, "kind");
        let sid = if kind == "create" {
            "create"
        } else {
            s(t.target(), "nativeId")
        };
        if !self.valid(t) {
            return Ok(t.reject("unavailable"));
        }
        if !t.command["notification"].is_null() && kind != "send" {
            return Ok(t.reject("unsupported"));
        }
        {
            let mut state = self.state();
            if state.bin.is_none() {
                return Ok(t.reject("unavailable"));
            }
            if !state.busy.insert(sid.into()) {
                return Ok(t.reject("busy"));
            }
        }
        let _busy = Busy(self, sid);
        if kind == "create" {
            return self.launch(t, None).await;
        }
        let listening = {
            let state = self.state();
            self.listening(&state)
        };
        let observed = self
            .update(sid, |e| {
                ensure!(self.target(t, e), "stale target");
                let running = self.latest(sid)?;
                e.observe(&self.ctx, running.clone(), listening)?;
                if let Err(err) = e.refresh() {
                    e.invalidate(&self.ctx);
                    return Err(err);
                }
                ensure!(self.target(t, e), "changed process");
                Ok((running, e.token.clone(), e.command_state(t.idle_wake())))
            })
            .await;
        let Ok((running, token, state)) = observed else {
            return Ok(t.reject("stale_turn"));
        };
        match kind {
            "open" if action["resume"] == true => return self.launch(t, Some(sid)).await,
            "open" => {
                if self
                    .update(sid, |e| {
                        ensure!(self.target(t, e), "expired");
                        e.open(&self.ctx, action["historyPage"].as_str())
                    })
                    .await
                    .is_err()
                {
                    return Ok(t.reject("history_unavailable"));
                }
                if action["historyPage"].is_null() {
                    self.probe(sid).await;
                }
                return Ok(t.receipt("applied"));
            }
            "rename" => return self.rename(t, sid, &running, &state).await,
            "send" | "approve" => {}
            _ => return Ok(t.reject("unsupported")),
        }
        let Some(token) = token else {
            return Ok(t.reject("stale_turn"));
        };
        if !listening
            || state["turnId"] != action["expectedTurnId"]
            || state["capabilities"]["claude"] != "live"
        {
            return Ok(t.reject("stale_turn"));
        }
        let approve = kind == "approve";
        let (mut read, tool) = if approve {
            if state["capabilities"]["approve"] != true || running.phase() != "input" {
                return Ok(t.reject("unavailable"));
            }
            let result = {
                let _gate = self.publish.lock().await;
                let (read, tool, frames) = {
                    let mut state = self.state();
                    if !self.listening(&state) {
                        return Ok(t.reject("unavailable"));
                    }
                    let e = state.entries.get_mut(sid).context("missing target")?;
                    let Ok(row) = self.same_live(t, e, &running, &token) else {
                        return Ok(t.reject("stale_turn"));
                    };
                    if row.status != "waiting" || e.state()["turnId"] != action["expectedTurnId"] {
                        return Ok(t.reject("stale_turn"));
                    }
                    let read = e.receipts()?;
                    if !self.valid(t) {
                        return Ok(t.reject("expired"));
                    }
                    let Some(tool) = e.decide(action) else {
                        return Ok(t.reject("stale_turn"));
                    };
                    (read, tool, e.flush())
                };
                self.send_frames(frames).await?;
                (read, Some(tool))
            };
            result
        } else {
            let text = s(action, "text");
            let mode = &state["capabilities"]["access"]["claudeMode"];
            if !notification_ok(t, mode)
                || text.trim().is_empty()
                || text.trim() == "/compact"
                || action.get("attachments").is_some()
                || !matches!(s(action, "mode"), "auto" | "steer")
            {
                return Ok(t.reject("unsupported"));
            }
            if let Err(reason) = common::plan_send(&state, action) {
                return Ok(t.reject(reason));
            }
            if mode.is_null() && action["confirmUnknownAccess"] != true {
                return Ok(t.reject("access_confirmation_required"));
            }
            let status = if state["phase"] == "idle" {
                "idle"
            } else {
                "busy"
            };
            let Some(row) = running.active().filter(|r| r.status == status) else {
                return Ok(t.reject("stale_turn"));
            };
            let result = native::post(row, &token, text, || {
                let state = self.state();
                ensure!(self.listening(&state), "hook disabled");
                let e = state.entries.get(sid).context("missing target")?;
                let current = self.same_live(t, e, &running, &token)?;
                let view = e.command_state(t.idle_wake());
                ensure!(
                    current.status == status
                        && view["capabilities"]["access"]["claudeMode"] == *mode
                        && common::plan_send(&view, action).is_ok(),
                    "changed mode or turn"
                );
                let read = e.receipts()?;
                ensure!(self.valid(t), "expired");
                Ok(read)
            })
            .await;
            match result {
                Ok(Some(read)) => (read, None),
                Ok(None) => return Ok(t.receipt("unknown")),
                Err(_) => return Ok(t.reject("stale_turn")),
            }
        };

        for _ in 0..if approve { 38 } else { 30 } {
            sleep(Duration::from_millis(if approve { 85 } else { 80 })).await;
            if !self.valid(t) || !self.listening(&self.state()) {
                break;
            }
            let batch = self
                .update(sid, |e| {
                    self.same_live(t, e, &running, &token)?;
                    e.refresh()?;
                    read.next(sid, &e.grant.cwd)
                })
                .await?;
            if let Some(tool) = &tool {
                if let Some((_, choice, source)) =
                    batch.decisions.iter().find(|(id, _, _)| id == tool)
                {
                    let expected = if action["decision"] == "accept" {
                        "accept"
                    } else {
                        "reject"
                    };
                    return Ok(if source == "hook" && choice == expected {
                        t.receipt("applied")
                    } else {
                        t.reject("stale_turn")
                    });
                }
            } else if let Some(receipt) = enqueue_receipt(t, &batch) {
                return Ok(receipt);
            }
        }
        Ok(t.receipt("unknown"))
    }

    async fn launch(&self, t: &Ticket, resume: Option<&str>) -> Result<Value> {
        let action = t.action();
        let mode = s(action, "access");
        let (bin, grant) = {
            let state = self.state();
            if !self.listening(&state) {
                return Ok(t.reject("unavailable"));
            }
            let grant = if let Some(sid) = resume {
                let e = state.entries.get(sid).context("missing history")?;
                if !action["historyPage"].is_null() || !self.resumable(t, e) {
                    return Ok(t.reject("unavailable"));
                }
                e.grant.clone()
            } else {
                if !t.target().is_null()
                    || !matches!(mode, "native" | "manual" | "plan" | "acceptEdits")
                {
                    return Ok(t.reject("unsupported"));
                }
                let Some(g) = self
                    .ctx
                    .grants(HARNESS)
                    .into_iter()
                    .find(|g| g.matches(action) && self.ctx.allowed(g))
                else {
                    return Ok(t.reject("workspace"));
                };
                if g.view["create"] != true {
                    return Ok(t.reject("unsupported"));
                }
                g
            };
            (state.bin.clone().context("no CLI")?, grant)
        };
        let home = self.ctx.home();
        let before = native::agents(&home, &bin, &grant.cwd).await?;
        if let Some(sid) = resume {
            let state = self.state();
            if before.iter().any(|r| r["sessionId"] == sid)
                || !matches!(self.latest(sid)?, Occupant::Absent)
                || !state.entries.get(sid).is_some_and(|e| self.resumable(t, e))
            {
                return Ok(t.reject("occupied"));
            }
        }
        if !self.listening(&self.state()) || !self.ctx.allowed(&grant) || !self.valid(t) {
            return Ok(t.reject("expired"));
        }
        let Some(job) = native::background(&home, &bin, &grant.cwd, resume, mode).await? else {
            return Ok(t.reject("claude_untrusted"));
        };
        for _ in 0..12 {
            if !self.valid(t) || !self.ctx.allowed(&grant) {
                break;
            }
            let rows = native::agents(&home, &bin, &grant.cwd).await?;
            let mut matches = rows
                .iter()
                .filter(|r| r["id"] == job && r["kind"] == "background");
            if let Some(row) = matches.next() {
                let sid = s(row, "sessionId");
                if matches.next().is_some()
                    || !self.valid(t)
                    || !files::same(Path::new(s(row, "cwd")), &grant.cwd)
                    || resume.is_some_and(|id| id != sid)
                    || (resume.is_none() && before.iter().any(|r| r["sessionId"] == sid))
                {
                    break;
                }
                self.reconcile().await?;
                let result = self
                    .update(sid, |e| {
                        let Some(process) = e
                            .instance
                            .active()
                            .filter(|p| p.supported && row["pid"] == p.pid)
                        else {
                            return Ok(None);
                        };
                        if e.token.is_none()
                            || e.grant != grant
                            || !self.valid(t)
                            || !self.latest(sid)?.matches(&e.instance)
                            || !files::same(&process.cwd, &grant.cwd)
                            || t.target()["runtimeId"] == e.runtime
                        {
                            return Ok(None);
                        }
                        e.open(&self.ctx, None)?;
                        if e.state()["capabilities"]["claude"] != "live" {
                            return Ok(None);
                        }
                        Ok(Some(e.grant.target(sid, &e.runtime)))
                    })
                    .await;
                if let Ok(Some(target)) = result {
                    if !self.valid(t) || !self.listening(&self.state()) {
                        break;
                    }
                    let mut receipt = t.receipt("applied");
                    if resume.is_some() {
                        receipt["resumedRuntimeId"] = target["runtimeId"].clone();
                    } else {
                        receipt["created"] = target;
                    }
                    return Ok(receipt);
                }
            }
            sleep(Duration::from_millis(200)).await;
        }
        Ok(t.receipt("unknown"))
    }
    fn resumable(&self, t: &Ticket, e: &Session) -> bool {
        self.target(t, e)
            && !e.blocked()
            && e.state()["capabilities"]["resume"] == true
            && matches!(e.instance, Occupant::Absent)
            && e.file.as_ref().is_some_and(|path| {
                let Ok(stamp) = files::stamp(path) else {
                    return false;
                };
                Some(stamp.id) == e.identity
                    && files::summary(path, &e.sid, stamp.id)
                        .is_ok_and(|r| files::same(&r.cwd, &e.grant.cwd))
            })
    }

    pub(super) async fn probe(&self, sid: &str) {
        let Some(source) = self
            .state()
            .entries
            .get(sid)
            .filter(|e| self.allowed(e))
            .and_then(|e| sdk::Source::read(&self.home, e).ok())
        else {
            return;
        };
        let verified = match sdk::Client::start(&self.ctx, &self.home, &source).await {
            Ok(client) => client.finish(None).await.is_ok(),
            _ => false,
        };
        let _ = self
            .update(sid, |e| {
                if source.runtime == e.runtime {
                    e.rename = false;
                    if verified && sdk::Source::read(&self.home, e)? == source {
                        source.apply(e);
                    }
                }
                Ok(())
            })
            .await;
    }
    fn rename_source(&self, t: &Ticket, running: &Occupant, sid: &str) -> Result<sdk::Source> {
        let state = self.state();
        let e = state.entries.get(sid).context("missing session")?;
        ensure!(
            self.target(t, e) && e.rename && !e.blocked() && e.instance.matches(running),
            "stale title"
        );
        if matches!(running, Occupant::Absent) {
            ensure!(
                matches!(self.latest(sid)?, Occupant::Absent),
                "session occupied"
            );
        } else {
            let instance =
                self.same_live(t, e, running, e.token.as_deref().context("missing hook")?)?;
            ensure!(
                matches!(instance.status.as_str(), "idle" | "busy") && self.listening(&state),
                "unverified process"
            );
        }
        sdk::Source::read(&self.home, e)
    }
    async fn rename(
        &self,
        t: &Ticket,
        sid: &str,
        running: &Occupant,
        state: &Value,
    ) -> Result<Value> {
        let action = t.action();
        let title = s(action, "title");
        if state["capabilities"]["native"]["rename"] != true
            || action["expectedTitle"] != state["title"]
            || title == state["title"]
            || title.trim() != title
            || title.is_empty()
            || title.encode_utf16().count() > 200
            || title
                .chars()
                .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
        {
            return Ok(t.reject("unavailable"));
        }
        let Ok(before) = self.rename_source(t, running, sid) else {
            return Ok(t.reject("stale_target"));
        };
        let current = self.state().entries.get(sid).is_some_and(|e| {
            before.custom == e.custom
                && before
                    .title
                    .as_deref()
                    .is_none_or(|name| state["title"] == name)
        });
        if !current {
            self.probe(sid).await;
            return Ok(t.reject("stale_target"));
        }
        let Ok(client) = sdk::Client::start(&self.ctx, &self.home, &before).await else {
            return Ok(t.reject("stale_target"));
        };
        if !self
            .rename_source(t, running, sid)
            .is_ok_and(|source| source == before)
            || !self.valid(t)
        {
            return Ok(t.reject("stale_target"));
        }
        client.finish(Some(title)).await?;
        let after = self.rename_source(t, running, sid)?;
        if before.stamp.id != after.stamp.id || after.custom.as_deref() != Some(title) {
            return Ok(t.receipt("unknown"));
        }
        self.update(sid, |e| {
            ensure!(
                self.target(t, e) && sdk::Source::read(&self.home, e)? == after,
                "rename uncertain"
            );
            after.apply(e);
            e.refresh()?;
            e.republish();
            Ok(())
        })
        .await?;
        Ok(t.receipt("applied"))
    }
}
