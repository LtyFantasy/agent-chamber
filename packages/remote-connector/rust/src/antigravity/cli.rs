//! =============================================================================
//! AGENT-CODE-HOOK | 修改本文件前必读
//! =============================================================================
//! [功能概念] RH-74 · Linux x64 的 Antigravity CLI
//! [代码职责] 空建和按 ID 续聊。仅读取本次进程的初始化和输入回执。
//! [权威文档] Agent Chamber plans/remote-harness-sessions-prototype.md §12.49
//! [关键不变量] 核对原 ID、目录、模型后只写一次。没有回执不重发。
//!   共享历史来自原生日志。按 ID 恢复不能证明附着到运行中的终端。
//! [关联代码] antigravity/{mod,index,creation,input}.rs
//! [修改检查] 核对原生版本、空根、跨项目、失权及写前与写后失败，同步文档反链。
//! =============================================================================
use super::{files, index, input, native_command, Entry, Grant, Ticket, MODEL};
use anyhow::{ensure, Context, Result};
use chrono::Utc;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tokio::{
    io::{self, AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout},
    time::timeout,
};
use tokio_util::task::TaskTracker;
use uuid::Uuid;

const WAIT: Duration = Duration::from_secs(10);

// The worker owns each CLI process even after the input receipt. Keep an
// update from terminating an active reply, including across a lease change.
pub(super) static TURNS: LazyLock<TaskTracker> = LazyLock::new(TaskTracker::new);

// A different executable invalidates both the version probe and old targets.
// Keep negative probes too, so a newer CLI isn't spawned on every scan.
static VERSION: Mutex<Option<(files::Stamp, Option<Uuid>)>> = Mutex::new(None);

fn executable() -> Result<(PathBuf, files::Stamp)> {
    let path = crate::vault::home()?
        .join(".local/bin/agy")
        .canonicalize()?;
    let stamp = files::identity(&path)?;
    Ok((path, stamp))
}

pub(super) async fn probe() {
    let Ok((path, stamp)) = executable() else {
        return;
    };
    if VERSION
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|(s, _)| s == &stamp)
    {
        return;
    }
    let output = timeout(
        Duration::from_secs(5),
        native_command(&path)
            .arg("--version")
            .kill_on_drop(true)
            .output(),
    )
    .await;
    let Ok(Ok(out)) = output else { return };
    if files::identity(&path).is_ok_and(|s| s == stamp) {
        let supported =
            out.status.success() && matches!(out.stdout.trim_ascii(), b"1.6.4" | b"1.6.5");
        *VERSION.lock().unwrap() = Some((stamp, supported.then(Uuid::new_v4)));
    }
}

fn installed() -> Result<(PathBuf, Uuid)> {
    let (path, stamp) = executable()?;
    let instance = VERSION
        .lock()
        .unwrap()
        .as_ref()
        .filter(|(s, _)| s == &stamp)
        .and_then(|(_, id)| *id)
        .context("unsupported agy installation")?;
    Ok((path, instance))
}

pub(super) fn supported() -> bool {
    installed().is_ok()
}

pub(super) async fn instance(_dir: &Path) -> Result<Uuid> {
    Ok(installed()?.1)
}
pub(super) use instance as creation_instance;

#[derive(Clone)]
pub(super) struct Binding {
    pub(super) instance: Uuid,
    pub(super) native: String,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct Created {
    pub(super) native: String,
    pub(super) created: String,
}

/// Opening history never launches a CLI session. The actual process must
/// confirm this target again before receiving any user input.
pub(super) async fn inspect(dir: &Path, entry: &Entry) -> Result<Binding> {
    Ok(Binding {
        instance: instance(dir).await?,
        native: entry.id.clone(),
    })
}

pub(super) fn fits(message: &str) -> bool {
    !message.trim().is_empty() && !message.contains('\0') && message.len() <= 128 * 1024
}

fn launch(cwd: &Path, expected: Uuid, native: Option<&str>) -> Result<Child> {
    let (path, id) = installed()?;
    ensure!(id == expected, "agy changed");
    let mut cmd = native_command(&path);
    cmd.current_dir(cwd)
        .arg("--no-server")
        .arg(format!("--model={MODEL}"))
        .args([
            "--disable-slash-commands",
            "--input-format=stream-json",
            "--output-format=stream-json",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if let Some(id) = native {
        cmd.arg("--conversation").arg(id);
    }
    Ok(cmd.spawn()?)
}

async fn event(output: &mut BufReader<ChildStdout>) -> Result<Value> {
    let mut line = String::new();
    ensure!(
        output.read_line(&mut line).await? != 0,
        "agy closed its stream"
    );
    Ok(serde_json::from_str(&line)?)
}

fn initialized(frame: &Value, cwd: &Path, expected: Option<&str>) -> Result<String> {
    let native = frame["conversation_id"]
        .as_str()
        .context("missing agy ID")?;
    ensure!(
        frame["event"] == "init"
            && index::valid_id(native)
            && expected.is_none_or(|id| id == native)
            && frame["init"]["model"] == MODEL
            && frame["init"]["cwd"].as_str().map(Path::new) == Some(cwd),
        "different agy target"
    );
    Ok(native.to_owned())
}

async fn drain(mut child: Child, mut output: BufReader<ChildStdout>) -> Result<()> {
    io::copy(&mut output, &mut io::sink()).await?;
    ensure!(child.wait().await?.success(), "agy failed");
    Ok(())
}

pub(super) async fn create(
    _dir: &Path,
    grant: &Grant,
    instance: Uuid,
    ticket: &Ticket,
    current: impl Fn() -> bool,
) -> Result<Option<Created>> {
    if !current() || !ticket.current() {
        return Ok(None);
    }
    let Ok(mut child) = launch(&grant.cwd, instance, None) else {
        return Ok(None);
    };
    // Launch itself can commit an empty root. After this point any failure is
    // unknown. Only the returned ID may be looked up in the two native stores.
    timeout(WAIT, async {
        let mut output = BufReader::new(child.stdout.take().context("missing agy output")?);
        let native = initialized(&event(&mut output).await?, &grant.cwd, None)?;
        drop(child.stdin.take());
        drain(child, output).await?;
        Ok(Some(Created {
            native,
            // agy has no creation timestamp in init. Display only, never identity.
            created: Utc::now().to_rfc3339(),
        }))
    })
    .await?
}

fn accepted(frame: &Value, entry: &Entry) -> bool {
    let step = &frame["step_update"];
    frame["event"] == "step_update"
        && step["conversation_id"] == entry.id
        && step["step_index"] == entry.steps
        && step["step_type"] == "user_input"
        && step["state"] == "DONE"
}

pub(super) async fn submit(
    _dir: &Path,
    entry: &Entry,
    binding: &Binding,
    message: &str,
    ticket: &Ticket,
    evidence: input::Evidence,
    current: impl Fn() -> bool,
) -> Result<bool> {
    if !current() || !ticket.current() || binding.native != entry.id {
        return Ok(false);
    }
    let Ok(mut child) = launch(&entry.cwd, binding.instance, Some(&entry.id)) else {
        return Ok(false);
    };
    let mut output = BufReader::new(child.stdout.take().expect("piped agy output"));
    let Ok(Ok(init)) = timeout(WAIT, event(&mut output)).await else {
        return Ok(false);
    };
    let Ok(home) = crate::vault::home() else {
        return Ok(false);
    };
    if initialized(&init, &entry.cwd, Some(&entry.id)).is_err()
        || !super::can_submit(
            entry,
            &home.join(".gemini").join(index::APP_DATA_DIR),
            &evidence,
        )
        || !current()
        || !ticket.current()
    {
        return Ok(false);
    }
    let mut stdin = child.stdin.take().expect("piped agy input");
    let mut line = json!({"event":"user","message":{"content":message}}).to_string();
    line.push('\n');
    // Even an interrupted write can have reached the process. Wait only for
    // this new user step. The independent transcript follower owns the reply.
    let result = timeout(WAIT, async {
        stdin.write_all(line.as_bytes()).await?;
        drop(stdin);
        loop {
            if accepted(&event(&mut output).await?, entry) {
                return Ok(true);
            }
        }
    })
    .await;
    TURNS.spawn(drain(child, output));
    result?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::antigravity::index::tests::{fixture, seed_trajectory, A, B};

    #[test]
    fn cli_requires_its_own_profile_project_and_root_source() -> Result<()> {
        let (_tmp, root, db, uri) = fixture()?;
        let store = seed_trajectory(&root, &uri)?;
        let entry = index::list(&root)?.remove(0);
        assert_eq!(entry.project, "default-cli-project");
        assert!(index::verify(&root, &entry).is_ok());
        store.execute("UPDATE trajectory_meta SET source=1", [])?;
        assert!(index::verify(&root, &entry).is_err());
        db.execute("UPDATE conversation_summaries SET project_id=?1", [B])?;
        assert!(index::list(&root)?.is_empty());
        db.execute("UPDATE conversation_summaries SET project_id='default-cli-project',app_data_dir='antigravity'", [])?;
        assert!(index::list(&root)?.is_empty());
        Ok(())
    }

    #[test]
    fn init_binds_model_directory_and_id_before_submission() -> Result<()> {
        let cwd = Path::new("/home/user/project");
        let mut init = json!({"event":"init","conversation_id":A,"init":{
            "model":"gemini-helium-low","cwd":cwd,"permission_mode":"always-proceed"
        }});
        assert_eq!(initialized(&init, cwd, None)?, A);
        assert_eq!(initialized(&init, cwd, Some(A))?, A);
        assert!(initialized(&init, cwd, Some(B)).is_err());
        assert!(initialized(&init, Path::new("/home/user/other"), Some(A)).is_err());
        init["init"]["model"] = json!("other");
        assert!(initialized(&init, cwd, Some(A)).is_err());
        Ok(())
    }

    #[test]
    fn only_our_next_completed_user_step_confirms_delivery() -> Result<()> {
        let (_tmp, root, _db, _uri) = fixture()?;
        let entry = index::list(&root)?.remove(0);
        let frame = json!({"event":"step_update","step_update":{
            "conversation_id":A,"step_index":entry.steps,"step_type":"user_input","state":"DONE"
        }});
        assert!(accepted(&frame, &entry));
        for (field, value) in [
            ("conversation_id", json!(B)),
            ("step_index", json!(0)),
            ("step_index", json!(entry.steps + 1)),
            ("step_type", json!("agent_response")),
            ("state", json!("ACTIVE")),
        ] {
            let mut other = frame.clone();
            other["step_update"][field] = value;
            assert!(!accepted(&other, &entry));
        }
        Ok(())
    }
}
