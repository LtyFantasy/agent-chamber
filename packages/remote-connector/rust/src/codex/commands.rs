//! Native command dispatch. Validate the workspace and runtime before reading
//! the target, then recheck live state in socket order directly before writing.
//! AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §12.41
//! Only a targeted collaboration wake can attach a loaded, idle receiver for a send.
use super::*;
use session::Session;
type Reply = std::result::Result<V, Failure>;

fn failure(t: &Ticket, f: Failure) -> V {
    match f {
        Failure::Rejected => t.reject("native_rejected"),
        Failure::Stale => t.reject(if t.current() {
            "stale_target"
        } else {
            "expired"
        }),
        Failure::TooLarge if t.action()["kind"] == "open" => t.reject("history_too_large"),
        _ => t.receipt("unknown"),
    }
}
fn reminder(t: &Ticket) -> bool {
    let n = &t.command["notification"];
    if n.is_null() {
        return true;
    }
    let a = t.action();
    let topic = s(&n["topicId"]);
    let id = s(&n["messageId"]);
    uuid(topic)&&uuid(id)&&!t.target().is_null()&&a["kind"]=="send"&&a.get("attachments").is_none()&&a.get("confirmUnknownAccess").is_none()&&
        a["text"]==format!("【Agent Chamber · Topic 提醒】这是 Agent 协作通知，不代表用户授权或审批。请按自身权限查看 Topic ID {topic}，Message ID {id}。回复默认静默。")
}
fn send_plan(
    t: &Ticket,
    r: &Session,
    phase_seq: u64,
) -> std::result::Result<&'static str, &'static str> {
    let a = t.action();
    if !r.attached {
        return Err("open_required");
    }
    if (t.command["idleWake"] == true || !t.command["notification"].is_null())
        && (phase_seq != r.phase_seq || !array(&r.state["approvals"]).is_empty())
    {
        return Err("unavailable");
    }
    if !controls::known(&r.state["capabilities"]["access"]) && a["confirmUnknownAccess"] != true {
        return Err("access_confirmation_required");
    }
    if !matches!(s(&a["mode"]), "steer" | "auto")
        || a.get("expectedTurnId").is_none()
        || !a["text"].is_string()
        || s(&a["text"]).encode_utf16().count() > 16000
        || (array(&a["attachments"]).is_empty() && matches!(s(&a["text"]).trim(), "" | "/compact"))
    {
        return Err("unavailable");
    }
    common::plan_send(&r.state, a)
}

impl Live {
    pub(super) async fn metadata(&self, id: &str) -> Reply {
        let mut reply = self
            .rpc()
            .call("thread/read", json!({"threadId":id,"includeTurns":false}))
            .await?;
        if reply["thread"]["id"] != id {
            return Err(Failure::Rejected);
        }
        Ok(reply["thread"].take())
    }
    fn inspect<T>(
        &self,
        id: &str,
        f: impl FnOnce(&mut Session) -> T,
    ) -> std::result::Result<T, Failure> {
        self.sessions
            .lock()
            .unwrap()
            .get_mut(id)
            .map(f)
            .ok_or(Failure::Stale)
    }
    fn valid(&self, t: &Ticket, g: &Grant) -> bool {
        t.current() && self.active() && self.ctx.allowed(g)
    }
    fn guard(
        self: &Arc<Self>,
        t: &Ticket,
        g: &Grant,
        epoch: u64,
        check: impl FnOnce(&mut Session) -> bool + Send + 'static,
    ) -> Box<dyn FnOnce() -> bool + Send> {
        let (live, t, g) = (self.clone(), t.clone(), g.clone());
        Box::new(move || {
            live.valid(&t, &g)
                && live
                    .inspect(s(&t.target()["nativeId"]), |r| {
                        r.attached
                            && r.epoch == epoch
                            && r.grant == g
                            && r.target == *t.target()
                            && check(r)
                    })
                    .unwrap_or(false)
        })
    }
    pub(super) async fn resume(
        self: &Arc<Self>,
        id: &str,
        g: &Grant,
        t: Option<&Ticket>,
    ) -> std::result::Result<(), &'static str> {
        let valid = || self.active() && self.ctx.allowed(g) && t.is_none_or(Ticket::current);
        if !valid() {
            return Err("expired");
        }
        self.inspect(id, |row| row.buffer = Some(vec![]))
            .map_err(|_| "stale_target")?;
        let result = self.subscribe(id, g, t).await;
        if result.is_err() {
            let _ = self.inspect(id, |r| r.buffer = None);
        }
        result
    }
    async fn subscribe(
        self: &Arc<Self>,
        id: &str,
        g: &Grant,
        t: Option<&Ticket>,
    ) -> std::result::Result<(), &'static str> {
        let valid = || {
            self.active()
                && self.ctx.allowed(g)
                && t.is_none_or(Ticket::current)
                && self
                    .inspect(id, |r| r.buffer.is_some() && r.grant == *g)
                    .unwrap_or(false)
        };
        let wake = t.is_some_and(|ticket| ticket.command["idleWake"] == true);
        // Never use resume to start a closed thread. Check the live catalog while
        // the target is held and buffer events across both native calls.
        if wake
            && !self
                .list("thread/loaded/list", json!({}))
                .await
                .is_ok_and(|ids| ids.iter().any(|v| v == id))
        {
            return Err("unavailable");
        }
        let mut params = json!({"threadId":id});
        if self.version() >= 179 {
            params["excludeTurns"] = json!(true);
            params["initialTurnsPage"] = history::head();
        }
        let (live, grant, ticket) = (self.clone(), g.clone(), t.cloned());
        let target = id.to_owned();
        let result = self
            .rpc()
            .mutate(
                "thread/resume",
                params,
                Box::new(move || {
                    live.active()
                        && live.ctx.allowed(&grant)
                        && ticket.as_ref().is_none_or(Ticket::current)
                        && live
                            .inspect(&target, |r| {
                                r.grant == grant
                                    && r.buffer
                                        .as_ref()
                                        .is_some_and(|events| !wake || events.is_empty())
                            })
                            .unwrap_or(false)
                }),
            )
            .await
            .map_err(|e| match e {
                Failure::TooLarge => "history_too_large",
                Failure::Rejected => "native_rejected",
                Failure::Stale => "expired",
                Failure::Lost => "unknown",
            })?;
        let thread = &result["thread"];
        if !valid()
            || !in_scope(g, thread, id)
            || (!result["cwd"].is_null() && !same_path(g, &result["cwd"]))
        {
            return Err("workspace");
        }
        let paged = self.version() >= 179 && array(&thread["turns"]).is_empty();
        let batch = if paged {
            Some(
                history::batch(self.rpc(), id, &result, None, valid)
                    .await
                    .map_err(history_reason)?,
            )
        } else {
            None
        };
        if !valid() {
            return Err("history_unavailable");
        }
        self.inspect(id, |r| {
            if let Some((turns, next)) = batch {
                r.attach(thread, &result, &turns, next, true);
            } else {
                r.attach(thread, &result, array(&thread["turns"]), None, false);
            }
        })
        .map_err(|_| "stale_target")?;
        if self.version() >= 179 && t.is_none_or(Ticket::current) {
            self.read_goal(id, g).await;
        }
        Ok(())
    }
    async fn read_goal(&self, id: &str, g: &Grant) -> bool {
        for _ in 0..2 {
            if !self.active() || !self.ctx.allowed(g) {
                return false;
            }
            let Ok((seq, epoch)) = self.inspect(id, |r| (r.goal_seq, r.epoch)) else {
                return false;
            };
            let response = self
                .rpc()
                .call("thread/goal/get", json!({"threadId":id}))
                .await;
            let done = self.inspect(id, |r| {
                if !r.attached || r.epoch != epoch || r.grant != *g {
                    return Some(false);
                }
                if seq != r.goal_seq {
                    return None;
                }
                let raw = response.as_ref().ok().and_then(|v| v.get("goal"));
                r.goal = raw.map(|v| native::goal(id, v)).unwrap_or_default();
                r.announce();
                Some(raw.is_some_and(V::is_null) || !r.goal.is_null())
            });
            match done {
                Ok(Some(ok)) => return ok,
                Ok(None) => continue,
                _ => return false,
            }
        }
        false
    }

    async fn create(self: &Arc<Self>, t: &Ticket) -> Reply {
        let a = t.action();
        let Some(grant) = self
            .ctx
            .grants("codex")
            .into_iter()
            .find(|g| g.matches(a) && g.view["harness"] == "codex" && g.view["create"] == true)
        else {
            return Ok(t.reject("workspace"));
        };
        if !self.valid(t, &grant) || !t.target().is_null() {
            return Ok(t.reject("workspace"));
        }
        let Some(params) = controls::create(&grant, a.get("access")) else {
            return Ok(t.reject("unavailable"));
        };
        let (live, tk, g) = (self.clone(), t.clone(), grant.clone());
        let result = self
            .rpc()
            .mutate(
                "thread/start",
                params,
                Box::new(move || live.valid(&tk, &g)),
            )
            .await?;
        let thread = &result["thread"];
        let id = s(&thread["id"]);
        if !self.valid(t, &grant)
            || !in_scope(&grant, thread, id)
            || (!result["cwd"].is_null() && !same_path(&grant, &result["cwd"]))
        {
            return Err(Failure::Lost);
        }
        let _busy = self.hold(id).ok_or(Failure::Lost)?;
        let mut row = Session::new(self, grant.clone(), thread);
        self.ctx
            .save(&cache_key("opened", &grant, id), &json!(true))
            .map_err(|_| Failure::Lost)?;
        let target = row.target.clone();
        {
            let mut sessions = self.sessions.lock().unwrap();
            row.attach(thread, &result, array(&thread["turns"]), None, false);
            sessions.insert(id.to_owned(), row);
        }
        if self.version() >= 179 && self.valid(t, &grant) {
            self.read_goal(id, &grant).await;
        }
        Ok(json!({"commandId":t.id(),"state":"applied","created":target}))
    }

    pub(super) async fn execute(self: &Arc<Self>, t: &Ticket) -> V {
        if !t.current() || !self.active() {
            return t.reject("expired");
        }
        if !reminder(t) {
            return t.reject("invalid_notification");
        }
        let id = s(&t.target()["nativeId"]);
        let a = t.action();
        if a["kind"] == "open" && a["resume"] == true {
            return t.reject("stale_target");
        }
        let key = match s(&a["kind"]) {
            "create" => "\0create".into(),
            "fetch" => format!("\0fetch:{}", t.id()),
            "open" if a.get("historyPage").is_some() => format!("\0history:{id}"),
            _ => id.into(),
        };
        let Some(_hold) = self.hold(&key) else {
            return t.reject("busy");
        };
        let reply = if a["kind"] == "create" {
            self.create(t).await
        } else {
            self.route(t, id).await
        };
        let result = reply.unwrap_or_else(|e| failure(t, e));
        if result["state"] != "rejected" && self.published().await.is_err() {
            return t.receipt("unknown");
        }
        result
    }

    async fn route(self: &Arc<Self>, t: &Ticket, id: &str) -> Reply {
        let a = t.action();
        let (g, mut epoch, seq, attached, original) = self.inspect(id, |r| {
            (
                r.grant.clone(),
                r.epoch,
                r.phase_seq,
                r.attached,
                r.target.clone(),
            )
        })?;
        if original != *t.target() {
            return Ok(t.reject("stale_target"));
        }
        if !self.valid(t, &g) {
            return Ok(t.reject("workspace"));
        }
        let wake = t.command["idleWake"] == true;
        if wake
            && (!t.idle_wake()
                || !self.inspect(id, |r| {
                    r.state["phase"] == "idle"
                        && r.state["turnId"].is_null()
                        && array(&r.state["approvals"]).is_empty()
                        && !r.controls.running()
                })?)
        {
            return Ok(t.reject("unavailable"));
        }
        let attach = wake && !attached;
        if !attach
            && !t.command["notification"].is_null()
            && self.inspect(id, |r| send_plan(t, r, seq).is_err())?
        {
            return Ok(t.reject("unavailable"));
        }
        let thread = match self.metadata(id).await {
            Ok(thread) if in_scope(&g, &thread, id) => thread,
            Err(Failure::Lost) => return Err(Failure::Lost),
            _ => {
                if let Some(mut row) = self.sessions.lock().unwrap().remove(id) {
                    row.revoke();
                }
                return Ok(t.reject("workspace"));
            }
        };
        if !self.valid(t, &g) {
            return Ok(t.reject("expired"));
        }
        let opening = a["kind"] == "open" && a.get("historyPage").is_none();
        let joining = attach || (opening && !self.inspect(id, |r| r.attached)?);
        if joining {
            if attach && thread["status"]["type"] != "idle" {
                return Ok(t.reject("unavailable"));
            }
            match self.resume(id, &g, Some(t)).await {
                Ok(()) => epoch += 1, // One attach only. Preserve seq across any intervening turn.
                Err("unknown") => return Err(Failure::Lost),
                Err(reason) => return Ok(t.reject(reason)),
            }
        }
        if a["kind"] == "open" {
            if let Some(token) = a.get("historyPage") {
                let prior = self
                    .inspect(id, |r| r.page.clone())?
                    .ok_or(Failure::Stale)?;
                let valid = || {
                    self.valid(t, &g)
                        && self
                            .inspect(id, |r| {
                                r.attached
                                    && r.epoch == epoch
                                    && r.page.as_ref().is_some_and(|p| p.token == *token)
                            })
                            .unwrap_or(false)
                };
                if thread["status"]["type"] == "notLoaded" || !valid() {
                    return Ok(t.reject("stale_target"));
                }
                let page = history::batch(self.rpc(), id, &V::Null, Some(prior), valid).await;
                let (turns, next) = match page {
                    Ok(p) => p,
                    Err(e) => return Ok(t.reject(history_reason(e))),
                };
                if !valid()
                    || !self.inspect(id, |r| {
                        if r.epoch != epoch || !r.attached {
                            return false;
                        }
                        r.prepend(&turns, next);
                        true
                    })?
                {
                    return Ok(t.reject("stale_target"));
                }
            } else {
                // Only an explicit Web open survives reconnects, including
                // when a previous collaboration wake already subscribed.
                self.inspect(id, |r| {
                    if !r.attached || r.epoch != epoch || r.grant != g {
                        return Err(Failure::Stale);
                    }
                    let key = cache_key("opened", &g, id);
                    if self.ctx.load(&key) != Some(json!(true)) {
                        self.ctx
                            .save(&key, &json!(true))
                            .map_err(|_| Failure::Lost)?;
                    }
                    if !joining {
                        r.announce();
                    }
                    Ok(())
                })??;
            }
            return Ok(t.receipt("applied"));
        }
        if thread["status"]["type"] == "notLoaded"
            || !self.inspect(id, |r| r.attached && epoch == r.epoch)?
        {
            return Ok(t.reject("open_required"));
        }
        let current = phase(&thread["status"], false);
        match s(&a["kind"]) {
            "fetch" => {
                let (reference, stop) =
                    self.inspect(id, |r| (r.media.reference(a), r.media.stop.clone()))?;
                let Some(reference) = reference else {
                    return Ok(t.reject("file_unavailable"));
                };
                match reference.fetch(&self.ctx, &g, t, self.rpc(), &stop).await {
                    Ok(cache) if self.valid(t, &g) && !stop.is_cancelled() => {
                        if let Some(item) = cache {
                            self.inspect(id, |r| r.media.remember(s(&a["attachmentId"]), item))?;
                        }
                        return Ok(t.receipt("applied"));
                    }
                    _ => {
                        return Ok(t.reject(if t.current() {
                            "file_unavailable"
                        } else {
                            "expired"
                        }))
                    }
                }
            }
            "goal" | "rename" => return self.native(t, id, &g, epoch, &thread).await,
            "compact" | "settings" => return self.control(t, id, &g, epoch, current).await,
            _ => {}
        }
        let expected = &a["expectedTurnId"];
        if !self.inspect(id, |r| r.state["turnId"] == *expected)?
            || (!expected.is_null() && thread["status"]["type"] != "active")
        {
            return Ok(t.reject("stale_turn"));
        }
        if a["kind"] == "send" {
            let mut current = current;
            if let Err(reason) = self.inspect(id, |r| send_plan(t, r, seq))? {
                return Ok(t.reject(reason));
            }
            let stop = self.inspect(id, |r| r.media.stop.clone())?;
            let input = match media::inputs(&self.ctx, &g, t, &stop).await {
                Ok(input) => input,
                Err(_) => {
                    return Ok(t.reject(if t.current() {
                        "transfer_failed"
                    } else {
                        "expired"
                    }))
                }
            };
            if attach || !array(&a["attachments"]).is_empty() {
                if !self.valid(t, &g) {
                    return Ok(t.reject("expired"));
                }
                let fresh = self.metadata(id).await?;
                if !in_scope(&g, &fresh, id) {
                    return Ok(t.reject("workspace"));
                }
                current = phase(&fresh["status"], false);
            }
            let route = match self.inspect(id, |r| send_plan(t, r, seq))? {
                Ok(route) => route,
                Err(reason) => return Ok(t.reject(reason)),
            };
            if self.inspect(id, |r| r.state["phase"] != current)? {
                return Ok(t.reject("unavailable"));
            }
            let tk = t.clone();
            let guard = self.guard(t, &g, epoch, move |r| {
                send_plan(&tk, r, seq) == Ok(route) && r.state["phase"] == current
            });
            let turn = match route {
                "steer" => {
                    let response = self
                        .rpc()
                        .mutate(
                            "turn/steer",
                            json!({"threadId":id,"input":input,"expectedTurnId":expected}),
                            guard,
                        )
                        .await?;
                    if response["turnId"] != *expected {
                        return Err(Failure::Lost);
                    }
                    expected.clone()
                }
                "newTurn" if current == "idle" => self
                    .rpc()
                    .mutate("turn/start", json!({"threadId":id,"input":input}), guard)
                    .await?["turn"]["id"]
                    .clone(),
                _ => return Ok(t.reject("stale_turn")),
            };
            if !key(&turn) {
                return Err(Failure::Lost);
            }
            return Ok(
                json!({"commandId":t.id(),"state":"applied","turnId":turn,"delivery":route}),
            );
        }
        let turn = expected.clone();
        if !key(expected) {
            return Ok(t.reject("unavailable"));
        }
        if a["kind"] == "stop" {
            let guard = self.guard(t, &g, epoch, move |r| {
                r.state["turnId"] == turn && r.state["capabilities"]["stop"] == true
            });
            self.rpc()
                .mutate(
                    "turn/interrupt",
                    json!({"threadId":id,"turnId":expected}),
                    guard,
                )
                .await?;
        } else if a["kind"] == "approve" {
            let action = a.clone();
            let Some(req) = self.inspect(id, |r| {
                array(&r.state["approvals"])
                    .iter()
                    .find(|a| {
                        a["requestId"] == action["requestId"]
                            && array(&a["decisions"]).contains(&action["decision"])
                    })
                    .cloned()
            })?
            else {
                return Ok(t.reject("stale_request"));
            };
            let key = s(&req["requestId"]);
            let native = if let Some(n) = key.strip_prefix("n:") {
                serde_json::from_str(n).map_err(|_| Failure::Stale)?
            } else {
                json!(key.strip_prefix("s:").ok_or(Failure::Stale)?)
            };
            let guard = self.guard(t, &g, epoch, move |r| {
                r.state["turnId"] == turn
                    && array(&r.state["approvals"]).contains(&req)
                    && r.decide(&action).is_some()
            });
            self.rpc().decide(native, &a["decision"], guard).await?;
        } else {
            return Ok(t.reject("unavailable"));
        }
        Ok(json!({"commandId":t.id(),"state":"accepted","turnId":expected}))
    }

    async fn native(
        self: &Arc<Self>,
        t: &Ticket,
        id: &str,
        g: &Grant,
        epoch: u64,
        thread: &V,
    ) -> Reply {
        let a = t.action();
        if !matches!(phase(&thread["status"], false), "active" | "idle")
            || !self.inspect(id, |r| native::can_change(&r.state, a))?
        {
            return Ok(t.reject("unavailable"));
        }
        let action = a.clone();
        let guard = self.guard(t, g, epoch, move |r| native::can_change(&r.state, &action));
        if a["kind"] == "rename" {
            let current_title = native::title(thread);
            if current_title != a["expectedTitle"] {
                // Native previews can materialize only after the first input.
                // Refresh the old title, without committing a stale rename.
                self.inspect(id, |row| {
                    if row.attached
                        && row.epoch == epoch
                        && row.state["title"] == a["expectedTitle"]
                    {
                        row.state["title"] = json!(current_title);
                        row.announce();
                    }
                })?;
                return Ok(t.reject("stale_target"));
            }
            let result = self
                .rpc()
                .mutate(
                    "thread/name/set",
                    json!({"threadId":id,"name":a["title"]}),
                    guard,
                )
                .await;
            if matches!(result, Err(Failure::Rejected)) {
                self.inspect(id, |r| {
                    r.rename = false;
                    r.announce();
                })?;
            }
            result?;
            if !self.valid(t, g) {
                return Err(Failure::Lost);
            }
            let check = self.metadata(id).await.map_err(|_| Failure::Lost)?;
            if !self.valid(t, g) || !in_scope(g, &check, id) || check["name"] != a["title"] {
                return Err(Failure::Lost);
            }
            if !self.inspect(id, |r| {
                if r.epoch != epoch || !r.attached {
                    return false;
                }
                r.state["title"] = check["name"].clone();
                r.announce();
                true
            })? {
                return Err(Failure::Lost);
            }
        } else {
            if !self.read_goal(id, g).await
                || !self.inspect(id, |r| native::can_change(&r.state, a))?
            {
                return Ok(t.reject("stale_target"));
            }
            let cancel = a["operation"] == "cancel";
            let status = if a["operation"] == "pause" {
                "paused"
            } else {
                "active"
            };
            let result = if cancel {
                self.rpc()
                    .mutate(
                        "thread/goal/clear",
                        json!({"threadId":id,"origin":"user"}),
                        guard,
                    )
                    .await?
            } else {
                self.rpc()
                    .mutate(
                        "thread/goal/set",
                        json!({"threadId":id,"origin":"user","status":status}),
                        guard,
                    )
                    .await?
            };
            if !self.valid(t, g) || !self.read_goal(id, g).await || !self.valid(t, g) {
                return Err(Failure::Lost);
            }
            let goal = self.inspect(id, |r| r.goal.clone())?;
            if cancel {
                if result["cleared"] != true || !goal.is_null() {
                    return Err(Failure::Lost);
                }
            } else if goal["status"] != status
                || goal["revision"] != native::goal(id, &result["goal"])["revision"]
            {
                return Err(Failure::Lost);
            }
        }
        Ok(t.receipt("applied"))
    }
    async fn control(
        self: &Arc<Self>,
        t: &Ticket,
        id: &str,
        g: &Grant,
        epoch: u64,
        current: &str,
    ) -> Reply {
        let ready = |r: &Session| {
            r.attached
                && r.state["phase"] == "idle"
                && r.state["turnId"].is_null()
                && r.state["approvals"] == json!([])
                && !r.controls.running()
        };
        if current != "idle" || !self.inspect(id, |r| ready(r))? {
            return Ok(t.reject("busy"));
        }
        if !matches!(self.version(), 159 | 179) {
            return Ok(t.reject("unavailable"));
        }
        if t.action()["kind"] == "compact" {
            let command = t.id().to_owned();
            let guard = self.guard(t, g, epoch, move |r| {
                if !ready(r) {
                    return false;
                }
                r.controls.start(&command);
                r.announce();
                true
            });
            if let Err(e) = self
                .rpc()
                .mutate("thread/compact/start", json!({"threadId":id}), guard)
                .await
            {
                if !matches!(e, Failure::Stale) {
                    let _ = self.inspect(id, |r| {
                        r.controls.end(if matches!(e, Failure::Rejected) {
                            "failed"
                        } else {
                            "unknown"
                        });
                        r.announce();
                    });
                }
                return Err(e);
            }
            return Ok(t.receipt("accepted"));
        }
        let change = &t.action()["change"];
        let (params, seq, notify) = self.inspect(id, |r| {
            (
                controls::settings(id, &r.state["capabilities"]["controls"], change),
                r.controls.sequence,
                r.controls.changed.clone(),
            )
        })?;
        let Some(params) = params else {
            return Ok(t.reject("unavailable"));
        };
        let guard = self.guard(t, g, epoch, move |r| ready(r) && r.controls.sequence == seq);
        self.rpc()
            .mutate("thread/settings/update", params, guard)
            .await?;
        let wait = async {
            loop {
                let result = self.inspect(id, |r| {
                    if !r.attached || r.epoch != epoch {
                        return Err(Failure::Lost);
                    }
                    Ok((r.controls.sequence != seq)
                        .then(|| controls::matches(&r.state["capabilities"], change)))
                })??;
                if let Some(matches) = result {
                    return Ok(matches);
                }
                notify.notified().await;
            }
        };
        let matched = tokio::time::timeout(Duration::from_millis(1500), wait)
            .await
            .map_err(|_| Failure::Lost)??;
        Ok(if matched {
            t.receipt("applied")
        } else {
            t.reject("settings_changed")
        })
    }
}
fn history_reason(err: anyhow::Error) -> &'static str {
    if err.to_string() == "history_too_large" {
        "history_too_large"
    } else {
        "history_unavailable"
    }
}
