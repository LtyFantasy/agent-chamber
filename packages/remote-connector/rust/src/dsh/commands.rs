//! Explicit native transitions. Once a mutation may have reached Cordis,
//! loss of confirmation is unknown. Only a definite native refusal is final.
use super::*;

fn valid_notice(t: &Ticket) -> bool {
    let Some(n) = t.command.get("notification") else {
        return true;
    };
    let (topic, message) = (s(n, "topicId"), s(n, "messageId"));
    let a = t.action();
    uuid(topic) && uuid(message) && a["kind"]=="send" && a["confirmUnknownAccess"]!=true &&
        a.get("attachments").is_none() && a["text"]==format!(
        "【Agent Chamber · Topic 提醒】这是 Agent 协作通知，不代表用户授权或审批。请按自身权限查看 Topic ID {topic}，Message ID {message}。回复默认静默。")
}

fn supports(state: &Value, a: &Value) -> bool {
    let native = &state["capabilities"]["native"];
    if !matches!(s(state, "phase"), "idle" | "active") || !native.is_object() {
        return false;
    }
    match s(a, "kind") {
        "rename" => {
            native["rename"] == true
                && a["expectedTitle"] == state["title"]
                && a["title"] != state["title"]
                && a["title"].as_str().is_some_and(|title| {
                    !title.trim().is_empty()
                        && count(&native["titleMaxBytes"])
                            .is_none_or(|max| title.len() <= max as usize)
                })
        }
        "goal" => {
            native["goal"]["revision"] == a["expectedRevision"]
                && native["goal"]["operations"]
                    .as_array()
                    .is_some_and(|ops| ops.contains(&a["operation"]))
        }
        _ => false,
    }
}
fn confirmed(state: &Value, a: &Value) -> bool {
    let goal = &state["capabilities"]["native"]["goal"];
    if a["kind"] == "rename" {
        return state["title"] == a["title"];
    }
    if a["operation"] == "cancel" {
        return goal.is_null();
    }
    goal["status"]
        == if a["operation"] == "pause" {
            "paused"
        } else {
            "active"
        }
        && goal["revision"] != a["expectedRevision"]
}
fn selection(state: &Value, change: &Value) -> Option<(Value, Value)> {
    let controls = &state["capabilities"]["controls"];
    let (model, effort) = match s(change, "type") {
        "model" => (&change["value"], &change["effort"]),
        "effort" => (&controls["model"], &change["value"]),
        _ => return None,
    };
    controls["models"]
        .as_array()?
        .iter()
        .any(|r| {
            r["id"] == *model
                && (effort.is_null() || r["efforts"].as_array().is_some_and(|a| a.contains(effort)))
        })
        .then(|| (model.clone(), effort.clone()))
}
struct Busy<'a>(&'a Core, String);
impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.state().busy.remove(&self.1);
    }
}

impl Core {
    fn valid(&self, e: &Entry, t: &Ticket) -> bool {
        t.current() && self.allowed(e) && e.matches(t)
    }
    fn remember(
        &self,
        pipe: &Arc<Pipe>,
        sid: &str,
        t: &Ticket,
        runtime: Option<&str>,
    ) -> Result<Value> {
        let state = self.state();
        ensure!(t.current() && state.connected(pipe), "lost Host");
        let e = state
            .entries
            .get(sid)
            .filter(|e| {
                self.allowed(e) && e.live().is_some() && state.owner(pipe) == Some(e.profile)
            })
            .context("missing session")?;
        ensure!(
            runtime.is_none_or(|r| e.catalog["runtimeId"] == r),
            "changed runtime"
        );
        self.ctx.save(&e.key(), &json!(e.grant.identity))?;
        Ok(e.target())
    }
    async fn read(&self, t: &Ticket, sid: &str, local: Local) -> Result<Value> {
        let page = t.action().get("historyPage");
        let current = || {
            self.state().entries.get(sid).is_some_and(|e| {
                self.valid(e, t)
                    && e.local.as_ref().is_some_and(|p| p.log.same(&local.log))
                    && page.is_none_or(|token| {
                        local.before.is_some() && e.catalog["capabilities"]["historyPage"] == *token
                    })
            })
        };
        if !current() || !local.log.valid(&self.home) {
            return Ok(t.reject("stale_target"));
        }
        let before = page.and(local.before);
        let mut order_before = page.and(local.order_before);
        let (log, task, stop) = (local.log.clone(), t.clone(), self.stop.clone());
        let result = tokio::task::spawn_blocking(move || {
            history::page(&log, before, || task.current() && !stop.is_cancelled())
        })
        .await??;
        let profile = self.profile_id();
        let launcher = if let Some((kind, _)) = &profile {
            launch::resolve(&self.home, *kind).await.ok()
        } else {
            None
        };
        let _guard = self.publishing.lock().await;
        if !current() || !local.log.valid(&self.home) {
            return Ok(t.reject("stale_target"));
        }
        let mut catalog = self
            .state()
            .entries
            .get(sid)
            .context("session removed")?
            .catalog
            .clone();
        if let Some(title) = result.title {
            catalog["title"] = json!(clip(&title, 512));
        }
        catalog["incomplete"] = json!(result.before.is_some());
        let caps = &mut catalog["capabilities"];
        *caps = json!({"offline":"history","resume":launcher.is_some(),"send":false,"busySend":"none","stop":false,"approve":false});
        if result.before.is_some() {
            caps["historyPage"] = json!(uid());
        }
        let frames = projection::history(&catalog, &result.events, &mut order_before)?;
        {
            let mut state = self.state();
            let e = state.entries.get_mut(sid).context("session removed")?;
            e.catalog = catalog.clone();
            e.local = Some(Local {
                log: local.log,
                before: result.before,
                order_before,
                profile,
                launcher,
            });
        }
        let same = || {
            self.state()
                .entries
                .get(sid)
                .is_some_and(|e| self.valid(e, t) && e.catalog == catalog)
        };
        for frame in frames {
            if !same() {
                return Ok(t.reject("stale_target"));
            }
            self.ctx.publish(frame).await?;
        }
        Ok(if same() {
            t.receipt("applied")
        } else {
            t.reject("stale_target")
        })
    }

    async fn resume(
        self: &Arc<Self>,
        t: &Ticket,
        sid: &str,
        local: Local,
        deadline: i64,
        submitted: &mut bool,
    ) -> Result<Value> {
        let Some(launcher) = &local.launcher else {
            return Ok(t.reject("unavailable"));
        };
        let Ok(_scan) = self.scanning.try_lock() else {
            return Ok(t.reject("busy"));
        };
        let valid = || {
            local.profile.is_some()
                && self.profile_id() == local.profile
                && self.state().entries.get(sid).is_some_and(|e| {
                    self.valid(e, t)
                        && e.catalog["capabilities"]["offline"] == "history"
                        && e.catalog["capabilities"]["resume"] == true
                        && e.local.as_ref().is_some_and(|l| l.log.same(&local.log))
                })
        };
        let current = || valid() && local.log.valid(&self.home);
        let kind = launcher.profile;
        if !current()
            || profile::prepare(&self.home, kind, false)?
                != self
                    .state()
                    .hosts
                    .get(&kind)
                    .and_then(|h| h.descriptor.clone())
        {
            return Ok(t.reject("stale_target"));
        }
        let connection = || {
            self.state()
                .hosts
                .get(&kind)
                .context("profile removed")?
                .connection()
        };
        let prior = connection()?;
        let mut found = match prior.clone() {
            Some(d) => self.online(kind, d).await?,
            None => None,
        };
        if found.is_none() {
            let absent = || current() && connection().ok().as_ref() == Some(&prior);
            if !current() {
                return Ok(t.reject("stale_target"));
            }
            *submitted = launch::launch(&self.home, launcher, absent).await?;
            if !*submitted && absent() {
                return Ok(t.reject("unavailable"));
            }
            while valid() {
                let next = connection()?;
                if let Some(d) = next.filter(|d| Some(d) != prior.as_ref()) {
                    found = self.online(kind, d).await?;
                    break;
                }
                sleep(Duration::from_millis(150)).await;
            }
        }
        let (pipe, rows) = found.context("Host unavailable")?;
        ensure!(current(), "log changed during resume");
        let mut rows = rows.iter().filter(|r| r["sessionId"] == sid);
        let Some(row) = rows.next() else {
            return Ok(t.reject("stale_target"));
        };
        if rows.next().is_some() || row["cwd"] != local.log.row["cwd"] {
            return Ok(t.reject("stale_target"));
        }
        let runtime = {
            let mut state = self.state();
            self.register(&mut state, kind, row, None)?;
            s(&state.entries[sid].catalog, "runtimeId").to_owned()
        };
        *submitted = true;
        self.open(
            &pipe,
            sid,
            Some(count(&local.log.row["createdAt"]).context("missing log time")?),
            Some(deadline),
            Some(t),
        )
        .await?;
        let stream = self
            .state()
            .entries
            .get(sid)
            .and_then(Entry::live)
            .context("detached")?
            .stream
            .clone();
        ensure!(
            t.current() && self.refresh(&pipe, sid, &stream).await?,
            "resume not observed"
        );
        let _guard = self.publishing.lock().await;
        let ready = || {
            if !t.current()
                || self.profile_id() != local.profile
                || !self.attached(&pipe, sid, &stream)
            {
                return None;
            }
            self.state()
                .entries
                .get(sid)
                .filter(|e| e.catalog["runtimeId"] == runtime)
                .map(Entry::update)
                .filter(|f| f["session"]["capabilities"]["send"] == true)
        };
        self.ctx
            .publish(ready().context("resume not ready")?)
            .await?;
        ensure!(ready().is_some(), "resume changed");
        self.remember(&pipe, sid, t, Some(&runtime))?;
        let mut receipt = t.receipt("applied");
        receipt["resumedRuntimeId"] = json!(runtime);
        Ok(receipt)
    }
    async fn create(&self, t: &Ticket, deadline: i64, submitted: &mut bool) -> Result<Value> {
        let selected = {
            let state = self.state();
            Profile::supported().iter().find_map(|&kind| {
                state
                    .pipe(kind)
                    .filter(|p| state.connected(p))
                    .map(|p| (kind, p.clone()))
            })
        };
        let Some((kind, pipe)) = selected else {
            return Ok(t.reject("unavailable"));
        };
        let Some(grant) = self
            .ctx
            .grants(HARNESS)
            .into_iter()
            .find(|g| g.matches(t.action()) && self.ctx.allowed(g) && g.view["create"] == true)
        else {
            return Ok(t.reject("workspace"));
        };
        if !t.target().is_null()
            || t.command.get("notification").is_some()
            || t.action().get("access").is_some()
        {
            return Ok(t.reject("workspace"));
        }
        let valid = || {
            t.current()
                && self.enabled()
                && self.ctx.allowed(&grant)
                && self.state().connected(&pipe)
        };
        *submitted = true;
        let result = pipe
            .call(
                "create",
                json!({"cwd":grant.cwd,"deadline":deadline}),
                valid,
            )
            .await?;
        let sid = s(&result, "sessionId");
        let rows = pipe.call("list", json!({}), valid).await?;
        let mut rows = rows
            .as_array()
            .context("missing list")?
            .iter()
            .filter(|r| r["sessionId"] == sid);
        let row = rows.next().context("missing created session")?;
        ensure!(
            valid() && rows.next().is_none() && Path::new(s(row, "cwd")) == grant.cwd,
            "changed target"
        );
        {
            let mut state = self.state();
            self.register(&mut state, kind, row, None)?;
            ensure!(state.entries[sid].grant == grant, "changed grant");
        }
        self.open(&pipe, sid, None, None, Some(t)).await?;
        let mut receipt = t.receipt("applied");
        receipt["created"] = self.remember(&pipe, sid, t, None)?;
        Ok(receipt)
    }
    pub(super) async fn execute(self: &Arc<Self>, t: &Ticket) -> Result<Value> {
        if !self.enabled() || !t.current() {
            return Ok(t.reject("unavailable"));
        }
        let deadline = DateTime::parse_from_rfc3339(s(&t.command, "expiresAt"))?.timestamp_millis();
        let sid = if t.action()["kind"] == "create" {
            "create"
        } else {
            s(t.target(), "nativeId")
        };
        if !self.state().busy.insert(sid.to_owned()) {
            return Ok(t.reject("busy"));
        }
        let _guard = Busy(self, sid.into());
        let mut submitted = false;
        let result = if t.action()["kind"] == "create" {
            self.create(t, deadline, &mut submitted).await
        } else {
            self.command(t, sid, deadline, &mut submitted).await
        };
        Ok(match result {
            Ok(value) => value,
            Err(e) => match e.downcast_ref::<pipe::Rejection>() {
                // An authenticated Host can refuse writer admission before
                // any prompt is delivered, even after we launched the client.
                Some(pipe::Rejection(reason))
                    if matches!(reason.as_str(), "occupied" | "native_rejected" | "busy")
                        && matches!(s(t.action(), "kind"), "open" | "send") =>
                {
                    if reason == "occupied" {
                        self.writer_refused(sid).await;
                    }
                    t.reject(reason)
                }
                Some(pipe::Rejection(reason))
                    if reason != "native_error"
                        && !(submitted && matches!(s(t.action(), "kind"), "create" | "open")) =>
                {
                    t.reject(reason)
                }
                _ if submitted => t.receipt("unknown"),
                _ => t.reject("unavailable"),
            },
        })
    }
    /// A passive subscription can keep a stale cursor after the writer exits.
    /// Drop only the refused stream; a fresh open must not replay the prompt.
    async fn writer_refused(&self, sid: &str) {
        let (pipe, stream) = {
            let mut state = self.state();
            let Some(entry) = state.entries.get_mut(sid) else {
                return;
            };
            entry.writer_refused = true;
            let Some(view) = entry.view.as_ref() else {
                return;
            };
            let (kind, stream) = (entry.profile, view.stream.clone());
            (state.pipe(kind).cloned(), stream)
        };
        if let Some(pipe) = pipe {
            self.retire(&pipe, sid, &stream).await;
        }
    }
    async fn command(
        self: &Arc<Self>,
        t: &Ticket,
        sid: &str,
        deadline: i64,
        submitted: &mut bool,
    ) -> Result<Value> {
        let a = t.action();
        let (pipe, local) = {
            let state = self.state();
            let Some(e) = state.entries.get(sid).filter(|e| self.valid(e, t)) else {
                return Ok(t.reject("stale_target"));
            };
            (state.pipe(e.profile).cloned(), e.local.clone())
        };
        if !valid_notice(t) {
            return Ok(t.reject("invalid_notification"));
        }
        if a["kind"] == "open" && a.get("resume").is_some() {
            if a["resume"] != true || a.get("historyPage").is_some() || a.get("text").is_some() {
                return Ok(t.reject("unsupported"));
            }
            let Some(local) = local else {
                return Ok(t.reject("unavailable"));
            };
            return self.resume(t, sid, local, deadline, submitted).await;
        }
        if let Some(local) = local {
            if a["kind"] != "open" {
                return Ok(t.reject("open_required"));
            }
            return self.read(t, sid, local).await;
        }
        let Some(pipe) = pipe else {
            return Ok(t.reject("unavailable"));
        };
        if a["kind"] == "open" && a.get("historyPage").is_none() {
            self.open(&pipe, sid, None, None, Some(t)).await?;
            self.remember(&pipe, sid, t, Some(s(t.target(), "runtimeId")))?;
            return Ok(t.receipt("applied"));
        }
        // Follow only the advertised writer. Unlike resume/create, this is a
        // passive subscription and never records a manual reopen preference.
        let wake = if t.idle_wake() {
            let Some(writer) = self.state().entries.get(sid).and_then(Entry::idle_writer) else {
                return Ok(t.reject("stale_target"));
            };
            self.open(&pipe, sid, Some(writer.created), None, Some(t))
                .await?;
            Some(writer)
        } else {
            None
        };
        let (stream, mut args, revision) = {
            let state = self.state();
            let e = state.entries.get(sid).context("detached")?;
            let Some(v) = e.live() else {
                return Ok(t.reject("open_required"));
            };
            if a["kind"] == "open"
                && (!a["historyPage"].is_string()
                    || a["historyPage"] != v.state()["capabilities"]["historyPage"])
            {
                return Ok(t.reject("stale_target"));
            }
            let mut args = e.address();
            args["sandbox"] = v.sandbox.clone();
            args["approval"] = v.approval.clone();
            (v.stream.clone(), args, v.revision)
        };
        let attached = || {
            t.current()
                && self.attached(&pipe, sid, &stream)
                && self.state().entries.get(sid).is_some_and(|e| e.matches(t))
        };
        if a["kind"] == "open" {
            let page = pipe.call("history", args, attached).await?;
            let _lock = self.publishing.lock().await;
            if !attached() {
                return Ok(t.reject("stale_target"));
            }
            let frames = self
                .state()
                .entries
                .get_mut(sid)
                .and_then(|e| e.view.as_mut())
                .context("detached")?
                .history(&page)?;
            self.publish(frames).await?;
            return Ok(t.receipt("applied"));
        }
        if !self.refresh(&pipe, sid, &stream).await? || !attached() {
            return Ok(t.reject("stale_turn"));
        }
        args["deadline"] = json!(deadline);
        args["commandId"] = json!(t.id());
        let (state, same_access, same_revision) = {
            let state = self.state();
            let view = state
                .entries
                .get(sid)
                .and_then(Entry::live)
                .context("detached")?;
            args["turn"] = view.turn.clone();
            (
                view.state(),
                args["sandbox"] == view.sandbox && args["approval"] == view.approval,
                view.revision == revision,
            )
        };
        match s(a, "kind") {
            "rename" | "goal" => {
                if !supports(&state, a) {
                    return Ok(t.reject("stale_target"));
                }
                args["action"] = a.clone();
                *submitted = true;
                let ack = pipe.call("native", args, attached).await?;
                ensure!(ack["applied"] == true, "native mutation unconfirmed");
                let until = clock() + 2500;
                let observed = || {
                    self.state()
                        .entries
                        .get(sid)
                        .map(Entry::update)
                        .filter(|u| confirmed(&u["session"], a))
                };
                while attached() && clock() < until {
                    if self.refresh(&pipe, sid, &stream).await? {
                        let _lock = self.publishing.lock().await;
                        if let Some(frame) = observed().filter(|_| attached()) {
                            self.ctx.publish(frame).await?;
                            ensure!(attached() && observed().is_some(), "native state changed");
                            return Ok(t.receipt("applied"));
                        }
                    }
                    sleep(Duration::from_millis(65)).await;
                }
                Ok(t.receipt("unknown"))
            }
            "settings" => {
                let (Some(revision), Some((model, effort))) =
                    (revision, selection(&state, &a["change"]))
                else {
                    return Ok(t.reject("unsupported"));
                };
                if state["phase"] != "idle" || !state["turnId"].is_null() {
                    return Ok(t.reject("busy"));
                }
                if !same_access || !same_revision {
                    return Ok(t.reject("settings_changed"));
                }
                args["change"] = a["change"].clone();
                args["revision"] = json!(revision);
                *submitted = true;
                let info = pipe.call("settings", args, attached).await?;
                let _lock = self.publishing.lock().await;
                ensure!(
                    attached()
                        && info["model"] == model
                        && (effort.is_null() || info["effort"] == effort),
                    "missing model readback"
                );
                let frames = {
                    let mut state = self.state();
                    let view = state
                        .entries
                        .get_mut(sid)
                        .and_then(|e| e.view.as_mut())
                        .context("detached")?;
                    let rev = count(&info["revision"]).context("missing settings revision")?;
                    ensure!(rev >= view.revision.unwrap_or(revision), "stale settings");
                    if Some(rev) != view.revision {
                        view.apply(&json!({"kind":"info","info":info}))?
                    } else {
                        vec![]
                    }
                };
                self.publish(frames).await?;
                Ok(t.receipt("applied"))
            }
            "send" | "stop" => {
                let kind = s(a, "kind");
                if kind == "send" {
                    if let Err(reason) = common::plan_send(&state, a) {
                        return Ok(t.reject(reason));
                    }
                    if !same_access {
                        return Ok(t.reject("access_changed"));
                    }
                    let access = &state["capabilities"]["access"];
                    if (access["sandbox"] == "unknown" || access["approval"] == "unknown")
                        && a["confirmUnknownAccess"] != true
                    {
                        return Ok(t.reject("access_confirmation_required"));
                    }
                    if s(a, "text").trim() == "/compact" || a.get("attachments").is_some() {
                        return Ok(t.reject("unsupported"));
                    }
                    args["text"] = a["text"].clone();
                } else if !state["turnId"].is_string()
                    || state["turnId"] != a["expectedTurnId"]
                    || state["capabilities"]["stop"] != true
                {
                    return Ok(t.reject("stale_turn"));
                }
                *submitted = true;
                let method = if let Some(writer) = wake {
                    args["wakeCursor"] = json!(writer.cursor);
                    "wake"
                } else {
                    kind
                };
                let ack = pipe.call(method, args, attached).await?;
                ensure!(ack["accepted"] == true, "native receipt missing");
                let mut receipt = t.receipt("accepted");
                if kind == "send" {
                    receipt["delivery"] = json!("native");
                } else {
                    receipt["turnId"] = state["turnId"].clone();
                }
                Ok(receipt)
            }
            _ => Ok(t.reject("unsupported")),
        }
    }
}
