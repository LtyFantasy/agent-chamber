//! AGENT-CODE-HOOK | Remote Harness §3.4–6, §12.17, §12.29–31, §12.41.
//! Serialize per native session. Recheck the live head after staging, and
//! distinguish a proven refusal from a write whose response was lost.
use super::*;
use tokio::time::{sleep, Instant};

struct ResumeGuard<'a>(&'a AtomicBool);
impl Drop for ResumeGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release)
    }
}

fn valid_notification(t: &Ticket) -> bool {
    let n = &t.command["notification"];
    if n.is_null() {
        return true;
    }
    let a = t.action();
    let topic = text(&n["topicId"]);
    let id = text(&n["messageId"]);
    uuid::Uuid::parse_str(topic).is_ok() && uuid::Uuid::parse_str(id).is_ok() && a["kind"]=="send" && a.get("attachments").is_none() && a.get("confirmUnknownAccess").is_none()
        && a["text"]==format!("【Agent Chamber · Topic 提醒】这是 Agent 协作通知，不代表用户授权或审批。请按自身权限查看 Topic ID {topic}，Message ID {id}。回复默认静默。")
}

impl Kimi {
    pub(super) async fn dispatch(&self, t: Ticket) -> V {
        if self.life.is_cancelled() || !t.current() {
            return t.reject("expired");
        }
        if !valid_notification(&t) {
            return t.reject("invalid_notification");
        }
        let mut submitted = false;
        let result = self.execute_inner(&t, &mut submitted).await;
        match result {
            Ok(r) => r,
            Err(err) => {
                if let Some(r) = err.downcast_ref::<kap::Rejected>() {
                    if !submitted
                        || !matches!(
                            text(&t.action()["kind"]),
                            "create" | "rename" | "goal" | "settings" | "open"
                        )
                    {
                        return t.reject(if r.0 == 40902 {
                            "stale_request"
                        } else {
                            "native_rejected"
                        });
                    }
                }
                if submitted {
                    t.receipt("unknown")
                } else {
                    t.reject("unavailable")
                }
            }
        }
    }
    async fn execute_inner(&self, t: &Ticket, submitted: &mut bool) -> Result<V> {
        let a = t.action();
        let kind = text(&a["kind"]);
        if kind == "create" {
            return self.create(t, submitted).await;
        }
        let Some(entry) = self.entry(text(&t.target()["nativeId"])) else {
            return Ok(t.reject("stale_target"));
        };
        let e = &*entry;
        if !e.grant.matches(t.target())
            || e.view()["runtimeId"] != t.target()["runtimeId"]
            || e.cancel.is_cancelled()
        {
            return Ok(t.reject("stale_target"));
        }
        let Ok(_guard) = e.op.try_lock() else {
            return Ok(t.reject("busy"));
        };
        let live = || e.live(&self.ctx) && t.current();
        if !live() {
            return Ok(t.reject("expired"));
        }
        if e.history.is_some() {
            return self.history(t, e, submitted).await;
        }
        let Some(host) = &e.host else {
            return Ok(t.reject("unavailable"));
        };
        if a["resume"] == true || a.get("historyPage").is_some() {
            return Ok(t.reject("unavailable"));
        }
        host.verify().await?;
        let wake = t.idle_wake();
        if kind == "open" || wake {
            let detail = host.get(&format!("sessions/{}", e.id)).await?;
            if !live() || !matches(&detail, &e.grant, &e.workspace, &e.id) {
                return Ok(t.reject("workspace"));
            }
            // A collaboration send cannot launch a service or persist a Web open.
            if wake && (!idle_in_kap(&detail) || e.view()["phase"] != "idle") {
                return Ok(t.reject("unavailable"));
            }
            let ch = e.open(&self.ctx).await?;
            if !live() || !ch.ready() {
                return Ok(t.reject("stale_target"));
            }
            if !wake {
                e.remember(&self.ctx)?;
                return Ok(t.receipt("applied"));
            }
        }
        let Some(ch) = e.channel().filter(|ch| ch.ready()) else {
            return Ok(t.reject("open_required"));
        };
        let profile = native::profile(&ch.snapshot());
        if kind == "settings" && a["change"]["type"] != "access" {
            ch.models().await?
        }
        ch.refresh().await?;
        if !live() {
            return Ok(t.reject("expired"));
        }
        if matches!(kind, "rename" | "goal") {
            return ch.change(t, submitted).await;
        }
        if kind == "fetch" {
            let reference = ch
                .state
                .lock()
                .unwrap()
                .projection
                .media
                .reference(a)
                .ok_or_else(|| anyhow!("unknown Kimi reference"))?;
            tokio::select! {
                _=t.cancel.cancelled()=>return Ok(t.reject("expired")),
                _=e.cancel.cancelled()=>return Ok(t.reject("expired")),
                result=ch.scope.fetch(t,reference)=>result?
            }
            return Ok(t.receipt("applied"));
        }
        if matches!(kind, "compact" | "settings") {
            if !ch.check_turn(&V::Null).await? || !live() {
                return Ok(t.reject("stale_turn"));
            }
            let state = ch.snapshot();
            if state["phase"] != "idle"
                || ch.state.lock().unwrap().blocked()
                || state["capabilities"]["controls"]["compaction"]["status"] == "running"
            {
                return Ok(t.reject("unavailable"));
            }
            if native::profile(&state) != profile {
                return Ok(t.reject("settings_changed"));
            }
            if kind == "compact" {
                if state["capabilities"]["controls"]["compact"] != true {
                    return Ok(t.reject("unavailable"));
                }
                return ch.compact(t, submitted).await;
            }
            let Some(patch) = native::patch(&state, &a["change"]) else {
                return Ok(t.reject("unavailable"));
            };
            return ch.configure(t, patch, submitted).await;
        }
        let Some(turn) = a.get("expectedTurnId") else {
            return Ok(t.reject("unsupported"));
        };
        if !ch.check_turn(turn).await? || !live() {
            return Ok(t.reject("stale_turn"));
        }
        let s = ch.snapshot();
        if profile[0] != native::profile(&s)[0] {
            return Ok(t.reject("access_changed"));
        }
        if kind == "send" {
            let route = match crate::common::plan_send(&s, a) {
                Ok(route) => route,
                Err(reason) => return Ok(t.reject(reason)),
            };
            if ch.state.lock().unwrap().blocked()
                || (profile[0].is_null() && a["confirmUnknownAccess"] != true)
            {
                return Ok(t.reject("access_confirmation_required"));
            }
            if text(&a["text"]).trim() == "/compact" {
                return Ok(t.reject("unsupported"));
            }
            let content = tokio::select! {
                _=t.cancel.cancelled()=>return Ok(t.reject("expired")),
                _=e.cancel.cancelled()=>return Ok(t.reject("expired")),
                result=ch.scope.inputs(t)=>result?
            };
            if wake || a.get("attachments").is_some() {
                host.verify().await?;
                ch.refresh().await?;
                if !ch.check_turn(turn).await? {
                    return Ok(t.reject("stale_turn"));
                }
            }
            let latest = ch.snapshot();
            if !live()
                || !ch.state.lock().unwrap().confirmed()
                || latest["phase"] != s["phase"]
                || ch.state.lock().unwrap().blocked()
                || native::profile(&latest)[0] != profile[0]
                || crate::common::plan_send(&latest, a) != Ok(route)
            {
                return Ok(t.reject("stale_turn"));
            }
            *submitted = true;
            let ack = host
                .post(
                    &ch.route(if route == "newTurn" {
                        "/prompts"
                    } else {
                        "/steer"
                    }),
                    json!({"prompt_id":t.id(),"content":content}),
                )
                .await?;
            if ack["prompt_id"] != t.id() {
                return Ok(t.receipt("unknown"));
            }
            return Ok(match text(&ack["status"]) {
                "queued" => json!({"commandId":t.id(),"state":"queued","delivery":"queue"}),
                "failed" | "blocked" => t.reject("native_rejected"),
                "running" => {
                    if route == "newTurn" {
                        if let Some(turn) = ch.opener(t.id()).await {
                            ch.drain().await?;
                            return Ok(
                                json!({"commandId":t.id(),"state":"applied","turnId":turn,"delivery":"newTurn"}),
                            );
                        }
                    }
                    json!({"commandId":t.id(),"state":"accepted","delivery":"native"})
                }
                _ => t.receipt("unknown"),
            });
        }
        if kind == "stop" && s["capabilities"]["stop"] == true && turn.is_string() {
            *submitted = true;
            let result = host
                .post(&ch.route(":cancel"), json!({"agent_id":"main"}))
                .await?;
            return Ok(if result["cancelled"] == true {
                json!({"commandId":t.id(),"state":"accepted","turnId":turn})
            } else {
                t.reject("stale_turn")
            });
        }
        if kind == "approve"
            && s["phase"] == "approval"
            && array(&s["approvals"]).iter().any(|v| {
                v["turnId"] == *turn
                    && a["requestId"] == v["requestId"]
                    && array(&v["decisions"]).contains(&a["decision"])
            })
        {
            let decision = if a["decision"] == "accept" {
                "approved"
            } else {
                "rejected"
            };
            let request = field(a, "requestId")?;
            ensure!(!matches!(request, "." | ".."), "invalid interaction");
            let id =
                percent_encoding::utf8_percent_encode(request, percent_encoding::NON_ALPHANUMERIC);
            *submitted = true;
            let ack = host
                .post(
                    &ch.route(&format!("/interactions/{id}")),
                    json!({"kind":"approval","decision":decision}),
                )
                .await?;
            return Ok(if ack["outcome"] == decision {
                json!({"commandId":t.id(),"state":"applied","turnId":turn})
            } else {
                t.receipt("unknown")
            });
        }
        Ok(t.reject("unavailable"))
    }

    async fn create(&self, t: &Ticket, submitted: &mut bool) -> Result<V> {
        let _scan = self.scan.lock().await;
        let a = t.action();
        let Some((harness, grant)) = [DESKTOP, WEB]
            .into_iter()
            .filter(|h| self.ctx.enabled(h))
            .find_map(|h| {
                self.ctx
                    .grants(h)
                    .into_iter()
                    .find(|g| g.matches(a))
                    .map(|g| (h, g))
            })
        else {
            return Ok(t.reject("workspace"));
        };
        let Some(host) = self.host(harness) else {
            return Ok(t.reject("workspace"));
        };
        if !t.target().is_null()
            || !t.command["notification"].is_null()
            || grant.view["create"] != true
            || !matches!(text(&a["access"]), "native" | "manual" | "auto" | "yolo")
        {
            return Ok(t.reject("workspace"));
        }
        let live = || {
            t.current()
                && self.ctx.allowed(&grant)
                && !self.life.is_cancelled()
                && self.ctx.enabled(harness)
        };
        host.verify().await?;
        let projects = host.get("workspaces").await?;
        let mut all = rows(&projects["items"])?
            .iter()
            .filter(|w| allows(&grant, &w["root"]))
            .collect::<Vec<_>>();
        let managed = |w: &&V| w["kind"] == "managed" || text(&w["id"]).starts_with("wm_");
        if all.iter().any(managed) {
            all.retain(managed)
        }
        if all.len() > 1
            || all
                .first()
                .is_some_and(|w| !valid_workspace(text(&w["id"])) || !no_additional(w))
        {
            return Ok(t.reject("workspace"));
        }
        let mut body = if let Some(w) = all.first() {
            json!({"workspace_id":w["id"]})
        } else {
            json!({"workspace_root":grant.cwd})
        };
        if a["access"] != "native" {
            body["agent_config"] = json!({"permission_mode":a["access"]})
        }
        if !live() {
            return Ok(t.reject("expired"));
        }
        *submitted = true;
        let row = match host.post("sessions", body).await {
            Err(err) if err.is::<kap::Rejected>() => {
                return Ok(t.reject(
                    if err
                        .downcast_ref::<kap::Rejected>()
                        .is_some_and(|r| r.0 == 40902)
                    {
                        "stale_request"
                    } else {
                        "native_rejected"
                    },
                ))
            }
            r => r?,
        };
        let workspace = field(&row, "workspace_id")?.to_owned();
        let item =
            catalog(&row, &grant, &workspace, false).ok_or_else(|| anyhow!("invalid create"))?;
        ensure!(
            live()
                && all.first().is_none_or(|w| w["id"] == workspace)
                && self.entry(text(&row["id"])).is_none()
                && self.owner(text(&row["id"]), &grant, true)?,
            "unverified Kimi create"
        );
        let e = self.insert(Candidate {
            harness,
            grant: grant.clone(),
            workspace,
            row,
            item,
            host: Some(host),
        });
        let _guard = e.op.lock().await;
        let ch = e.open(&self.ctx).await?;
        ensure!(live() && ch.ready(), "Kimi create not confirmed");
        e.remember(&self.ctx)?;
        Ok(json!({"commandId":t.id(),"state":"applied","created":e.target()}))
    }

    async fn history(&self, t: &Ticket, e: &Entry, submitted: &mut bool) -> Result<V> {
        let a = t.action();
        let resume = a["resume"] == true;
        let page = a.get("historyPage");
        if a["kind"] != "open" || !t.command["notification"].is_null() || (resume && page.is_some())
        {
            return Ok(t.reject("unavailable"));
        }
        let _guard = if resume {
            let Ok(lock) = self.scan.try_lock() else {
                return Ok(t.reject("busy"));
            };
            self.resuming.store(true, Ordering::Release);
            Some((lock, ResumeGuard(&self.resuming)))
        } else {
            if self.resuming.load(Ordering::Acquire) {
                return Ok(t.reject("busy"));
            }
            None
        };
        let cap = e.view()["capabilities"].clone();
        let local = e.history.as_ref().unwrap();
        let (row, cursor, source) = {
            let h = local.lock().unwrap();
            (h.row.clone(), h.cursor.clone(), h.source.clone())
        };
        if page.is_some_and(|id| cursor.as_ref().is_none_or(|c| *id != c.id)) {
            return Ok(t.reject("stale_target"));
        }
        if resume && (cap["offline"] != "history" || cap["resume"] != true) {
            return Ok(t.reject("unavailable"));
        }
        let live = || e.live(&self.ctx) && t.current();
        let home = self.ctx.kimi_home();
        let verify = || offline::verify(&self.index, &home, e.harness, &e.grant, &row);
        let verified = verify()?;
        if !live()
            || !self.owner(&e.id, &e.grant, false)?
            || ((resume || page.is_some()) && Some(&verified) != source.as_ref())
        {
            return Ok(t.reject("stale_target"));
        }
        if !resume {
            let copy = verified.clone();
            let token = t.clone();
            let cancel = e.cancel.clone();
            let more = page.is_some();
            let (messages, next) = tokio::task::spawn_blocking(move || {
                offline::history(&copy, if more { cursor.as_ref() } else { None }, || {
                    !cancel.is_cancelled() && token.current()
                })
            })
            .await??;
            let can_resume = kap::executable(e.harness, &self.ctx.home()).is_some();
            if !live() || verified != verify()? {
                return Ok(t.reject("stale_target"));
            }
            let mut session = e.view();
            let mut capabilities = disabled();
            capabilities["offline"] = json!("history");
            capabilities["resume"] = json!(can_resume);
            if let Some(c) = &next {
                capabilities["historyPage"] = json!(c.id)
            }
            session["capabilities"] = capabilities;
            for frame in projection::frames(&session, messages, vec![]) {
                if !live() {
                    return Ok(t.reject("expired"));
                }
                self.ctx.publish(frame).await?;
            }
            *e.catalog.lock().unwrap() = session;
            let mut h = local.lock().unwrap();
            h.cursor = next;
            h.source = Some(verified);
            return Ok(t.receipt("applied"));
        }
        let preflight = || {
            ensure!(
                live() && verify()? == verified && self.owner(&e.id, &e.grant, false)?,
                "history changed"
            );
            Ok(())
        };
        let host = if let Some(h) = self.host(e.harness) {
            h
        } else {
            kap::wake(&self.ctx.home(), &home, e.harness, preflight, submitted).await?
        };
        ensure!(live(), "expired launch");
        host.verify().await?;
        let projects = host.get("workspaces").await?;
        let roots = rows(&projects["items"])?
            .iter()
            .filter(|p| p["id"] == e.workspace)
            .collect::<Vec<_>>();
        if roots.len() != 1 || !allows(&e.grant, &roots[0]["root"]) || !no_additional(roots[0]) {
            return Ok(t.reject("workspace"));
        }
        if !sessions(&host, &e.workspace)
            .await?
            .iter()
            .any(|v| matches(v, &e.grant, &e.workspace, &e.id))
        {
            return Ok(t.reject("stale_target"));
        }
        let row = host.get(&format!("sessions/{}", e.id)).await?;
        let Some(item) = catalog(&row, &e.grant, &e.workspace, true) else {
            return Ok(t.reject("workspace"));
        };
        if !live() || row["id"] != e.id || !self.owner(&e.id, &e.grant, false)? {
            return Ok(t.reject("stale_target"));
        }
        self.hosts.lock().unwrap().insert(e.harness, host.clone());
        let next = self.insert(Candidate {
            harness: e.harness,
            grant: e.grant.clone(),
            workspace: e.workspace.clone(),
            row,
            item,
            host: Some(host),
        });
        let _op = next.op.lock().await;
        *submitted = true;
        let ch = next.open(&self.ctx).await?;
        ensure!(
            ch.ready() && t.current() && ch.snapshot()["capabilities"]["send"] == true,
            "resume unconfirmed"
        );
        ch.drain().await?;
        ensure!(
            ch.ready() && t.current() && ch.snapshot()["capabilities"]["send"] == true,
            "resume changed"
        );
        next.remember(&self.ctx)?;
        Ok(
            json!({"commandId":t.id(),"state":"applied","resumedRuntimeId":next.view()["runtimeId"]}),
        )
    }
}

impl Channel {
    async fn compact(&self, t: &Ticket, submitted: &mut bool) -> Result<V> {
        ensure!(self.ready() && t.current(), "expired compact");
        self.state.lock().unwrap().compact = Some(native::Compact::new(t.id()));
        *submitted = true;
        let ack = self
            .scope
            .kap
            .post(&self.route(":compact"), json!({"prompt_id":t.id()}))
            .await;
        let good = ack
            .as_ref()
            .is_ok_and(|v| v["prompt_id"] == t.id() && v["accepted_as"] == "compact")
            && self.ready();
        {
            let mut state = self.state.lock().unwrap();
            if !good {
                state.compact = None;
                ack?;
                bail!("unconfirmed compaction")
            }
            if let Some(c) = &mut state.compact {
                c.admit()
            }
            state.progress()?;
        }
        self.drain().await?;
        Ok(t.receipt("accepted"))
    }
    async fn configure(&self, t: &Ticket, patch: V, submitted: &mut bool) -> Result<V> {
        ensure!(self.ready() && t.current(), "expired settings");
        *submitted = true;
        let mut result = match self
            .scope
            .kap
            .post(&self.route("/profile"), json!({"agent_config":patch}))
            .await
        {
            Err(err) if err.is::<kap::Rejected>() => {
                return Ok(t.reject(
                    if err
                        .downcast_ref::<kap::Rejected>()
                        .is_some_and(|r| r.0 == 40902)
                    {
                        "stale_request"
                    } else {
                        "native_rejected"
                    },
                ))
            }
            r => r?,
        };
        let detail = self.scope.kap.get(&self.route("")).await?;
        let changed = &result["session"];
        ensure!(
            self.ready()
                && self.matches(&detail)
                && changed["id"] == self.scope.id()
                && changed["archived"] == false
                && ["workspace_id", "cwd", "workspace_root"]
                    .iter()
                    .all(|&k| changed.get(k) == detail.get(k)),
            "unexpected Kimi profile target"
        );
        let mut agent = result["agent"].take();
        ensure!(
            native::count(&agent["profile_revision"]).is_some(),
            "missing profile revision"
        );
        agent["type"] = json!("agent");
        agent["session_id"] = json!(self.scope.id());
        agent["agent_id"] = json!("main");
        {
            let mut state = self.state.lock().unwrap();
            let frames = state.projection.ingest(&agent);
            state.emit(frames, false)?;
        }
        self.drain().await?;
        ensure!(self.ready() && t.current(), "expired settings");
        Ok(if native::confirmed(&self.snapshot(), &patch) {
            t.receipt("applied")
        } else {
            t.reject("settings_changed")
        })
    }
    async fn change(&self, t: &Ticket, submitted: &mut bool) -> Result<V> {
        let a = t.action();
        let rename = a["kind"] == "rename";
        let turn = self.snapshot()["turnId"].clone();
        let writable = |goal: Option<&V>| {
            if !self.scope.live() || !t.current() {
                return false;
            }
            let state = self.state.lock().unwrap();
            let p = &state.projection;
            state.confirmed()
                && !state.blocked()
                && p.state["turnId"] == turn
                && native::native_allowed(&p.state, a)
                && goal.is_none_or(|v| p.native.matches(v))
        };
        if !writable(None) {
            return Ok(t.reject("stale_target"));
        }
        let goal = if rename {
            None
        } else {
            Some(self.scope.kap.fresh_goal(self.scope.id()).await?)
        };
        if !self.check_turn(&turn).await? || !writable(goal.as_ref()) {
            return Ok(t.reject("stale_target"));
        }
        let body = if rename {
            json!({"title":a["title"]})
        } else {
            json!({"agent_config":{"goal_control":a["operation"]}})
        };
        *submitted = true;
        let result = match self.scope.kap.post(&self.route("/profile"), body).await {
            Err(err) if err.is::<kap::Rejected>() => {
                return Ok(t.reject(
                    if err
                        .downcast_ref::<kap::Rejected>()
                        .is_some_and(|r| r.0 == 40902)
                    {
                        "stale_request"
                    } else {
                        "native_rejected"
                    },
                ))
            }
            r => r?,
        };
        ensure!(
            self.matches(&result["session"]),
            "invalid Kimi update target"
        );
        let confirmed = || {
            if !self.scope.live() || !t.current() {
                return false;
            }
            let state = self.state.lock().unwrap();
            state.confirmed()
                && if rename {
                    result["session"]["title"] == a["title"]
                        && state.projection.state["title"] == a["title"]
                } else {
                    goal.as_ref()
                        .is_some_and(|g| state.projection.native.applied(g, text(&a["operation"])))
                }
        };
        let until = Instant::now() + Duration::from_millis(2500);
        while self.ready() && t.current() && Instant::now() < until {
            self.refresh().await?;
            if confirmed() {
                self.drain().await?;
                if confirmed() {
                    return Ok(t.receipt("applied"));
                }
            }
            sleep(Duration::from_millis(75)).await;
        }
        Ok(t.receipt("unknown"))
    }
}
