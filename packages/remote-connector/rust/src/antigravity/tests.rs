//! Exercise the same permission checks, read cursor, wire validation and
//! durable journal as the device, without touching a real user profile.
use super::index::tests::{fixture, insert, seed_trajectory, A, B};
use super::*;
use crate::{
    device::{Codex, Device},
    host::Core,
};
use std::fs;

fn host(dir: &Path) -> Result<Arc<Core>> {
    let mut device = Device::prepare("http://127.0.0.1", &[], &[], Codex::Auto)?;
    device.endpoint_id = uid();
    device.journal(dir, true)?;
    let core = Core::new(dir.to_owned(), device, None)?;
    core.online(json!({"offline":true,"antigravity":true,"discovery":{"mode":"all","revision":1,"excludedHarnesses":[],"excludedProjects":[]}}), CancellationToken::new())?;
    Ok(core)
}

fn client(core: &Arc<Core>, root: &Path) -> Desktop {
    Desktop {
        root: root.to_owned(),
        ..Desktop::at(core.context(CancellationToken::new()), || true)
    }
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn agy_first_use_and_worker_handover() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    assert!(index::list(root)?.is_empty());
    let d = client(&host(root)?, root);
    let reply = cli::TURNS.token();
    assert!(d.handover_blocked());
    drop(reply);
    assert!(!d.handover_blocked());
    fs::write(root.join("conversation_summaries.db"), b"invalid")?;
    assert!(index::list(root).is_err());
    Ok(())
}

async fn open(d: &Desktop, id: &str, cursor: Option<&str>) -> Result<Value> {
    let item = d
        .snapshots()
        .await
        .into_iter()
        .find(|s| s["nativeId"] == id)
        .context("missing session")?;
    let mut action = json!({"kind":"open"});
    if let Some(page) = cursor {
        action["historyPage"] = json!(page);
    }
    d.execute(Ticket{command:json!({"target":item,"action":action,"commandId":uid(),"expiresAt":"2099-01-01T00:00:00Z"}),cancel:CancellationToken::new()}).await
}

fn last(core: &Core) -> Value {
    let s = core.lock();
    s.journal.get(s.journal.high).unwrap()["update"].clone()
}

fn line(i: usize) -> String {
    json!({"step_index":i,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE",
        "created_at":"2026-12-29T05:23:44Z","content":format!("reply {i}")})
    .to_string()
        + "\n"
}

#[tokio::test]
async fn selected_session_only_pages_and_follows_the_log_across_restarts() -> Result<()> {
    let (_tmp, root, db, uri) = fixture()?;
    insert(&db, B, &uri)?;
    let core = host(&root)?;
    let d = client(&core, &root);
    d.discover().await?;
    let sessions = d.snapshots().await;
    assert_eq!(sessions.len(), 2);
    assert!(sessions
        .iter()
        .all(|s| s["capabilities"]["offline"] == "catalog" && s["turnId"].is_null()));
    assert_eq!(last(&core)["messages"], json!([]));
    assert_eq!(d.ctx.grants(HARNESS)[0].view["create"], false);
    let _store = seed_trajectory(&root, &uri)?;
    let log = d.sessions.lock().await[A].log(&root);
    fs::create_dir_all(log.parent().unwrap())?;
    // Only a full log is a verified source. The ordinary log may silently truncate.
    fs::write(log.with_file_name("transcript.jsonl"), line(0))?;
    assert_eq!(open(&d, A, None).await?["reason"], "history_unavailable");
    let mut data = (0..60).map(line).collect::<String>();
    fs::write(&log, &data)?;
    assert_eq!(open(&d, A, None).await?["state"], "applied");
    let u = last(&core);
    let page = u["session"]["capabilities"]["historyPage"]
        .as_str()
        .unwrap();
    let runtime = &u["session"]["runtimeId"];
    assert_eq!(u["messages"][0]["text"], "reply 12");
    data.push_str(&line(60));
    fs::write(&log, &data)?;
    assert_eq!(open(&d, A, Some(page)).await?["state"], "applied");
    let p = last(&core);
    assert_eq!(p["messages"].as_array().unwrap().len(), 13);
    assert_eq!(p["messages"][12]["text"], "reply 60");
    assert_eq!(open(&d, A, Some(page)).await?["state"], "rejected");
    assert_eq!(
        d.sessions.lock().await[B].view()["capabilities"]["offline"],
        "catalog"
    );
    let d = client(&core, &root);
    d.discover().await?;
    assert_eq!(open(&d, A, None).await?["state"], "applied");
    assert_eq!(&last(&core)["session"]["runtimeId"], runtime);
    let high = core.lock().journal.high;
    fs::write(&log, line(0) + "{\"step_index\":")?;
    d.refresh().await;
    assert_eq!(
        core.lock().journal.high,
        high,
        "mid-rewrite is not a rewind"
    );
    fs::write(&log, line(0).trim_end())?;
    d.refresh().await;
    assert_ne!(&last(&core)["session"]["runtimeId"], runtime);
    assert_eq!(last(&core)["messages"].as_array().unwrap().len(), 1);
    fs::write(&log, line(0) + &line(1))?;
    d.refresh().await;
    assert_eq!(last(&core)["messages"][0]["text"], "reply 1");
    let high = core.lock().journal.high;
    db.execute(
        "UPDATE conversation_summaries SET app_data_dir='another'",
        [],
    )?;
    fs::write(&log, line(0) + &line(1) + &line(2))?;
    d.refresh().await;
    assert_eq!(core.lock().journal.high, high);
    assert_eq!(open(&d, A, None).await?["state"], "rejected");
    d.discover().await?;
    assert!(d.snapshots().await.is_empty());
    Ok(())
}

#[tokio::test]
async fn excludes_unnegotiated_devices_and_retains_old_scope() -> Result<()> {
    let (_tmp, root, _, _) = fixture()?;
    let core = host(&root)?;
    let d = client(&core, &root);
    d.discover().await?;
    let grant = d.ctx.grants(HARNESS).pop().unwrap();
    let policy = json!({"mode":"all","revision":2,"excludedHarnesses":[],"excludedProjects":[grant.view["projectId"]]});
    core.online(
        json!({"antigravity":true,"offline":true,"discovery":policy}),
        CancellationToken::new(),
    )?;
    assert!(!d.ctx.allowed(&grant));
    assert_eq!(
        d.execute(Ticket {
            command: json!({"action":{"kind":"send"}}),
            cancel: CancellationToken::new()
        })
        .await?["reason"],
        "unsupported"
    );
    core.online(json!({"offline":true,"discovery":{"mode":"all","revision":3,"excludedHarnesses":[],"excludedProjects":[]}}),CancellationToken::new())?;
    assert!(!d.ctx.enabled(HARNESS));
    let mut legacy = serde_json::to_value(&core.binding)?;
    legacy.as_object_mut().unwrap().remove("antigravity_aware");
    let old: Device = serde_json::from_value(legacy)?;
    assert!(old
        .recovery_request()?
        .excluded
        .contains(&HARNESS.to_owned()));
    Ok(())
}

fn input_line(i: usize, text: &str) -> String {
    json!({"step_index":i,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE",
        "created_at":"2026-12-29T05:23:44Z",
        "content":format!("<USER_REQUEST>\n{text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nprivate\n</ADDITIONAL_METADATA>")})
    .to_string()+"\n"
}

#[test]
fn files_require_the_exact_new_native_step_and_intact_prefix() -> Result<()> {
    let (_tmp, root, _, _) = fixture()?;
    let core = host(&root)?;
    let ctx = core.context(CancellationToken::new());
    let prior = line(0);
    let id = uid();
    let body=format!("same\n\nAttached file \"sample.txt\" (1 bytes): D:\\test\\.chamber-attachments\\{A}\\{id}\\sample.txt");
    let saved = json!({"steps":1,"bytes":prior.len(),"digest":<[u8;32]>::from(Sha256::digest(prior.as_bytes())),
        "attachments":[{"kind":"file","id":id}],"text":"same"});
    ctx.save(&input::copy_key(A, &body), &saved)?;
    let read = |native: &str, data: &str| -> Result<Vec<Value>> {
        let mut rows = history::parse(native, data.as_bytes())?;
        input::restore(&ctx, native, data.as_bytes(), &mut rows)?;
        Ok(rows)
    };
    let one = prior.clone() + &input_line(1, "same") + &input_line(2, &body);
    let two = one.clone() + &input_line(3, &body);
    assert!(read(A, &two)?.iter().all(|m| m["attachments"].is_null()));
    assert!(read(B, &one)?[2]["attachments"].is_null());
    assert!(read(A, &one.replace("reply 0", "reply 9"))?[2]["attachments"].is_null());
    let first = read(A, &one)?;
    assert_eq!(first[2]["text"], "same");
    assert_eq!(first[2]["attachments"][0]["id"], id);
    assert!(first[1]["attachments"].is_null());
    let replay = read(A, &two)?;
    assert_eq!(first[2], replay[2]);
    assert!(replay[3]["attachments"].is_null());
    Ok(())
}

#[tokio::test]
async fn idle_requires_matching_root_and_complete_terminal_log_even_after_upload() -> Result<()> {
    let (_tmp, root, db, uri) = fixture()?;
    db.execute_batch("ALTER TABLE conversation_summaries ADD COLUMN status;
        ALTER TABLE conversation_summaries ADD COLUMN not_fully_idle;
        UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE',not_fully_idle=0,step_count=1;")?;
    let _store = seed_trajectory(&root, &uri)?;
    let core = host(&root)?;
    let d = client(&core, &root);
    d.discover().await?;
    let mut sessions = d.sessions.lock().await;
    let item = sessions.get_mut(A).unwrap();
    let log = item.log(&root);
    fs::create_dir_all(log.parent().unwrap())?;
    let data = line(0);
    fs::write(&log, &data)?;
    d.read(item, None).await?;
    let mut evidence = input::Evidence {
        trajectory: index::verify(&root, &item.entry)?,
        created: None,
        digest: item.prefix.as_ref().unwrap().digest,
    };
    assert!(can_submit(&item.entry, &root, &evidence));
    for changed in [
        input_line(0, "same"),
        data.clone() + &input_line(1, "new"),
        data.clone() + "{",
        data.replace("DONE", "RUNNING"),
        data.replace(
            "\"status\"",
            r#""tool_calls":[{"name":"ask_question"}],"status""#,
        ),
        data.replace(
            "\"status\"",
            r#""tool_calls":[{"name":"run_command"}],"status""#,
        ),
    ] {
        fs::write(&log, &changed)?;
        evidence.digest = Sha256::digest(changed.as_bytes()).into();
        assert!(!can_submit(&item.entry, &root, &evidence));
    }
    fs::write(&log, &data)?;
    evidence.digest = item.prefix.as_ref().unwrap().digest;
    for change in [
        "status='CASCADE_RUN_STATUS_RUNNING'",
        "not_fully_idle=1",
        "step_count=2",
        "project_id='11111111-1111-4111-8111-111111111111'",
    ] {
        db.execute_batch(&format!(
            "SAVEPOINT edit; UPDATE conversation_summaries SET {change}; RELEASE edit;"
        ))?;
        assert!(!can_submit(&item.entry, &root, &evidence));
        if !change.starts_with("project") {
            db.execute_batch("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE',not_fully_idle=0,step_count=1;")?
        }
    }
    Ok(())
}

/// A missing transcript alone can never indicate a new chat, even in an
/// approved directory. agy uses the same source for manual and empty roots.
#[tokio::test]
async fn verified_empty_root_survives_reopen_and_yields_to_desktop_input() -> Result<()> {
    let (_tmp, root, db, uri) = fixture()?;
    db.execute_batch(
        "ALTER TABLE conversation_summaries ADD COLUMN status;
        ALTER TABLE conversation_summaries ADD COLUMN not_fully_idle;
        UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE',not_fully_idle=0,
        step_count=0,last_modified_time='0001-01-01 00:00:00+00:00';",
    )?;
    let store = seed_trajectory(&root, &uri)?;
    store.execute_batch("CREATE TABLE steps(idx INTEGER PRIMARY KEY);")?;
    #[cfg(not(target_os = "linux"))]
    store.execute_batch("UPDATE trajectory_meta SET source=19")?;
    let core = host(&root)?;
    let d = client(&core, &root);
    d.discover().await?;
    let (entry, grant) = {
        let sessions = d.sessions.lock().await;
        (sessions[A].entry.clone(), sessions[A].grant.clone())
    };
    let trajectory = index::created(&root, &entry, true)?;
    #[cfg(not(target_os = "linux"))]
    assert!(index::verify(&root, &entry).is_err());
    assert_eq!(open(&d, A, None).await?["reason"], "history_unavailable");
    let receipt = native::Created {
        native: A.into(),
        #[cfg(not(target_os = "linux"))]
        initialization: uid(),
        created: "2026-12-29T05:23:47Z".into(),
    };
    let origin = json!({"receipt":receipt,"trajectory":trajectory,"project":entry.project,"directory":grant.identity});
    let key = format!("antigravity.created.{A}");
    let mut wrong = origin.clone();
    wrong["project"] = json!(uid());
    d.ctx.save(&key, &wrong)?;
    assert_eq!(open(&d, A, None).await?["reason"], "history_unavailable");
    d.ctx.save(&key, &origin)?;
    let prefix = Prefix::empty();
    d.ctx.save(
        &format!("antigravity.prefix.{A}"),
        &serde_json::to_value(&prefix)?,
    )?;
    let d = client(&core, &root);
    d.discover().await?;
    assert_eq!(last(&core)["session"]["runtimeId"], prefix.runtime);
    assert_eq!(last(&core)["session"]["updatedAt"], receipt.created);
    assert_eq!(entry.updated, "0001-01-01T00:00:00.000Z");
    assert_eq!(open(&d, A, None).await?["state"], "applied");
    let initial = last(&core);
    assert_eq!(initial["session"]["runtimeId"], prefix.runtime);
    assert_eq!(initial["session"]["updatedAt"], receipt.created);
    assert_eq!(initial["messages"], json!([]));
    assert_eq!(initial["session"]["capabilities"]["offline"], "history");
    let d = client(&core, &root);
    d.discover().await?;
    assert_eq!(open(&d, A, None).await?["state"], "applied");
    let input = input::Evidence {
        trajectory,
        created: Some(receipt.clone()),
        digest: Sha256::digest([]).into(),
    };
    #[cfg(not(target_os = "linux"))]
    {
        assert!(input.matches_initialization(&receipt.initialization));
        assert!(!input.matches_initialization("another"));
    }
    assert!(can_submit(&entry, &root, &input));
    let log = input::log(&root, &entry);
    fs::create_dir_all(log.parent().unwrap())?;
    fs::write(&log, [])?;
    assert!(can_submit(&entry, &root, &input));
    store.execute("INSERT INTO steps VALUES(0)", [])?;
    assert!(
        !can_submit(&entry, &root, &input),
        "the app can beat both the index and the log"
    );
    fs::write(&log, input_line(0, "desktop first"))?;
    d.refresh().await;
    let update = last(&core);
    assert_eq!(update["messages"][0]["text"], "desktop first");
    assert_eq!(
        update["session"]["runtimeId"],
        initial["session"]["runtimeId"]
    );
    fs::remove_file(&log)?;
    store.execute("DELETE FROM steps", [])?;
    assert_eq!(open(&d, A, None).await?["reason"], "history_unavailable");
    Ok(())
}

#[tokio::test]
async fn first_file_cannot_be_claimed_by_a_later_copy_of_the_prompt() -> Result<()> {
    let (_tmp, root, _, _) = fixture()?;
    let core = host(&root)?;
    let ctx = core.context(CancellationToken::new());
    let id = uid();
    let body = format!(
        "Attached file \"note.txt\" (1 bytes): D:\\test\\.chamber-attachments\\{A}\\{id}\\note.txt"
    );
    ctx.save(
        &input::copy_key(A, &body),
        &json!({"steps":0,"bytes":0,
        "digest":<[u8;32]>::from(Sha256::digest([])),"text":"","attachments":[{"id":id}]}),
    )?;
    let read = |data: &str| -> Result<Vec<Value>> {
        let mut rows = history::parse(A, data.as_bytes())?;
        input::restore(&ctx, A, data.as_bytes(), &mut rows)?;
        Ok(rows)
    };
    let later = input_line(0, "desktop") + &input_line(1, &body);
    assert!(read(&later)?.iter().all(|m| m["attachments"].is_null()));
    let first = input_line(0, &body);
    assert_eq!(read(&first)?[0]["attachments"][0]["id"], id);
    let replay = read(&(first + &line(1) + &input_line(2, &body)))?;
    assert_eq!(replay[0]["text"], "");
    assert_eq!(replay[0]["attachments"][0]["id"], id);
    assert!(replay[2]["attachments"].is_null());
    Ok(())
}

#[test]
fn image_only_input_restores_one_card_and_ignores_tool_media() -> Result<()> {
    let (_tmp, root, _, _) = fixture()?;
    let ctx = host(&root)?.context(CancellationToken::new());
    let id = uid();
    let image = json!({"kind":"image","name":"paste.png","id":id,"mime":"image/png"});
    let label = input::attachment_label(&image, b"\x89PNG\r\n\x1a\n")?;
    assert!(label.contains("read_file"));
    assert!(input::attachment_label(&image, b"plain text").is_err());
    assert_eq!(
        input::attachment_label(&json!({"kind":"file","name":"note.txt"}), b"x")?,
        "Attached file \"note.txt\" (1 bytes)"
    );
    let body = format!("{label}: D:\\test\\.chamber-attachments\\{A}\\{id}\\paste.png");
    ctx.save(
        &input::copy_key(A, &body),
        &json!({"steps":0,"bytes":0,"digest":<[u8;32]>::from(Sha256::digest([])),
            "text":"","attachments":[image]}),
    )?;
    let tool = json!({"step_index":1,"source":"MODEL","type":"GENERIC","status":"DONE",
        "created_at":"2026-12-29T05:23:44Z","media":[{"path":"paste.png"}]});
    let data = input_line(0, &body) + &tool.to_string() + "\n";
    for _ in 0..2 {
        let mut rows = history::parse(A, data.as_bytes())?;
        input::restore(&ctx, A, data.as_bytes(), &mut rows)?;
        assert_eq!(rows[0]["text"], "");
        assert_eq!(rows[0]["attachments"], json!([image]));
        assert!(rows[1].get("attachments").is_none());
    }
    Ok(())
}

#[tokio::test]
async fn workspace_links_require_the_original_message_and_are_read_on_click() -> Result<()> {
    let (_tmp, root, _db, uri) = fixture()?;
    let _store = seed_trajectory(&root, &uri)?;
    let core = host(&root)?;
    core.online(
        json!({"offline":true,"antigravity":true,"antigravityInput":true,
        "antigravityMedia":true,"discovery":{"mode":"all","revision":2,
        "excludedHarnesses":[],"excludedProjects":[]}}),
        CancellationToken::new(),
    )?;
    let d = client(&core, &root);
    d.discover().await?;
    let mut sessions = d.sessions.lock().await;
    let item = sessions.get_mut(A).unwrap();
    let log = item.log(&root);
    fs::create_dir_all(log.parent().unwrap())?;
    let text = "a.txt [a](a%20b.txt#L12) [remote](https://example.com/a.txt) \
        [private](.chamber-attachments/a.txt) [outside](../outside.txt)";
    fs::write(&log, input_line(0, text) + &line(1))?;
    // Read history directly. No Sidecar or actual file is needed to project a link.
    d.read(item, None).await?;
    let u = last(&core);
    assert!(u["session"]["capabilities"]["media"].is_null());
    let row = &u["messages"][0];
    assert_eq!(row["attachments"].as_array().unwrap().len(), 1);
    let part = &row["attachments"][0];
    assert_eq!(part["kind"], "reference");
    assert_eq!(part["line"], 12);
    let mut action = json!({"kind":"fetch","messageId":row["messageId"],"attachmentId":part["id"]});
    let links = &item.opened.as_ref().unwrap().links;
    let path = links.resolve(&action).context("missing reference")?;
    assert_eq!(path, item.grant.cwd.join("a b.txt"));
    assert!(!path.exists());
    fs::write(path, "now")?;
    assert_eq!(
        crate::common::read_media(&item.grant, path, false, None)?,
        b"now"
    );
    action["offset"] = json!(1);
    assert!(links.resolve(&action).is_none());
    action["offset"] = json!(0);
    action["messageId"] = u["messages"][1]["messageId"].clone();
    assert!(links.resolve(&action).is_none());
    action["messageId"] = row["messageId"].clone();
    fs::write(log, line(0))?;
    d.read(item, None).await?;
    assert!(item
        .opened
        .as_ref()
        .unwrap()
        .links
        .resolve(&action)
        .is_none());
    Ok(())
}
