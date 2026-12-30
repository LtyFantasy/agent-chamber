//! =============================================================================
//! AGENT-CODE-HOOK | 修改本文件前必读
//! =============================================================================
//! [功能概念] RH-57、RH-64、RH-73 · 本人指定的 Antigravity Desktop 普通项目空建与输入
//! [代码职责] App 托管的本地 Sidecar。按设备档案核对双方实例，分开提交空建与输入。
//! [权威文档] Agent Chamber plans/remote-harness-sessions-prototype.md §12.3、12.6、12.45–47
//! [关键不变量] 不能把日志代次当作 Sidecar 身份。元信息只证明目标，发送前另查
//!   空闲和目录。收件人匹配仅代表受理。提交后失联只对账，禁止更换通道或重发。
//! [关联代码] antigravity/mod.rs、index.rs、conversation.rs、macos.rs、bridge/windows.rs、vault.rs、journal.rs
//! [修改检查]
//!   □ 已读 [权威文档]，确认修改符合设计意图
//!   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
//!   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
//!   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
//! =============================================================================
#[cfg(target_os = "macos")]
use super::macos;
use super::{
    conversation::{default_environment, Service},
    index::{valid_id, workspace, Entry},
    MODEL,
};
#[cfg(windows)]
use crate::bridge;
use crate::{adapter::Ticket, common, dist, local_files as files, vault};
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, Utc};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
#[cfg(windows)]
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient as Client, NamedPipeServer as Server, ServerOptions,
};
#[cfg(target_os = "macos")]
use tokio::net::{UnixStream as Client, UnixStream as Server};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    process::{Child, Command},
    sync::Mutex,
    task::JoinSet,
    time::timeout,
};
use uuid::Uuid;
#[cfg(windows)]
use windows_sys::Win32::System::{
    Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId},
    Threading::CREATE_NO_WINDOW,
};
use zeroize::Zeroizing;

const FRAME: usize = 256 * 1024;
const WAIT: Duration = Duration::from_secs(6);
const SEND: [&str; 2] = ["send-message", "--as-user"];

/// Ephemeral proof for this exact Desktop target. Never publish it in a session update.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Binding {
    pub(super) instance: Uuid,
    pub(super) initialization: String,
    native: String,
    project: String,
    directory: String,
}

/// The first exchange can only inspect. No user content enters the stream until
/// the Connector has checked the returned binding against its own selection.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Probe {
    challenge: Uuid,
    id: String,
    project: String,
    cwd: PathBuf,
    steps: u64,
    updated: String,
    /// Only new peers with explicit creation capability exchange this field.
    /// A plain inspect/send keeps the exact RH-57 frame.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    creation: Option<Uuid>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Ready {
    challenge: Uuid,
    binding: Binding,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    challenge: Uuid,
    expires: DateTime<Utc>,
    message: String,
    evidence: super::input::Evidence,
}

/// Deliberately disjoint from Input. The project comes from the checked sample
/// in the probe. No content or environment can be supplied in the commit.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateCommit {
    challenge: Uuid,
    expires: DateTime<Utc>,
}

/// Local proof only. The worker separately binds it to this profile, project,
/// physical directory and the new conversation's unique stored trajectory.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Created {
    pub(super) native: String,
    pub(super) initialization: String,
    pub(super) created: String,
}

#[derive(Serialize, Deserialize)]
enum Outcome {
    NotSent,
    Accepted,
    Unknown,
}

/// A replaced directory, even at the same path, must have a different address.
/// Only its derived name appears in the local IPC endpoint.
fn scope(dir: &Path) -> Result<String> {
    vault::private(dir, false)?;
    let root = vault::home()?.join(".gemini/antigravity");
    Ok(common::media_parts(&json!([
        "antigravity-v1",
        dir,
        files::direct(dir)?,
        root,
        files::direct(&root)?
    ])))
}

#[cfg(windows)]
fn pipe(scope: &str) -> String {
    format!(r"\\.\pipe\chamber-antigravity-{scope}")
}

/// In development both ends use one image. An upgraded worker has a new
/// filename while the App still launches the locally installed manager.
fn peer(dir: &Path, pid: u32, server: bool) -> Result<()> {
    #[cfg(windows)]
    let matches = |expected: &Path| bridge::verify_pipe(pid, Some(expected)).is_ok();
    #[cfg(target_os = "macos")]
    let matches = {
        let actual = macos::image(pid)?;
        move |expected: &Path| actual == expected
    };
    let own = std::env::current_exe()?;
    if matches(&own) {
        return Ok(());
    }
    let expected = if server {
        dist::manager(dir)?
    } else {
        dist::active(dir)?
    };
    ensure!(matches(&expected), "different process image");
    Ok(())
}

async fn send<W: AsyncWrite + Unpin, T: Serialize>(io: &mut W, value: &T) -> Result<()> {
    let raw = Zeroizing::new(serde_json::to_vec(value)?);
    let packet = vault::protect(true, &raw)?;
    ensure!(packet.len() <= FRAME, "oversized Sidecar frame");
    io.write_u32_le(packet.len() as u32).await?;
    io.write_all(&packet).await?;
    io.flush().await?;
    Ok(())
}

async fn read<T: DeserializeOwned>(io: &mut (impl AsyncRead + Unpin)) -> Result<T> {
    let n = io.read_u32_le().await? as usize;
    ensure!((1..=FRAME).contains(&n), "invalid Sidecar frame");
    let mut packet = vec![0; n];
    io.read_exact(&mut packet).await?;
    let raw = Zeroizing::new(vault::protect(false, &packet)?);
    serde_json::from_slice(&raw).context("invalid Sidecar response")
}

#[cfg(windows)]
fn executable() -> Result<PathBuf> {
    let local = PathBuf::from(std::env::var_os("LOCALAPPDATA").context("missing app directory")?);
    ensure!(local.is_absolute(), "invalid app directory");
    Ok(local.join("Programs/Antigravity/resources/bin/language_server.exe"))
}

/// Allow for quotes around the argument and the extra backslashes that
/// Windows escaping may require before a quote or at the end of the argument.
#[cfg(windows)]
fn argument_len(message: &str) -> usize {
    let mut len = 2;
    let mut slashes = 0;
    for c in message.chars() {
        len += c.len_utf16();
        if c == '\\' {
            slashes += 1;
        } else {
            if c == '"' {
                len += slashes + 1;
            }
            slashes = 0;
        }
    }
    len + slashes
}

/// Check after file links are appended. Never truncate or split an input.
#[cfg(windows)]
pub(super) fn fits(message: &str) -> bool {
    use std::os::windows::ffi::OsStrExt;
    !message.trim().is_empty()
        && !message.contains('\0')
        && executable().is_ok_and(|exe| {
            // Quoted exe, spaces, agentapi, fixed flags, "--", UUID and terminating NUL.
            let fixed = exe.as_os_str().encode_wide().count()
                + 2
                + " agentapi".len()
                + SEND.iter().map(|s| s.len() + 1).sum::<usize>()
                + " --model=".len()
                + MODEL.len()
                + " -- ".len()
                + 36
                + 2;
            fixed + argument_len(message) <= 32767
        })
}

/// macOS receives one UTF-8 argument directly, without shell escaping. Leave
/// room for the App environment and JSON framing in the local exchange.
#[cfg(target_os = "macos")]
pub(super) fn fits(message: &str) -> bool {
    !message.trim().is_empty() && !message.contains('\0') && message.len() <= 128 * 1024
}

/// Only execute the fixed installed binary. The App supplies its own agentapi
/// context. No shell, PATH search, user-supplied flags or inherited stdio.
fn command() -> Result<Command> {
    // The installer uses both "antigravity" and "Antigravity". Verify all
    // parents before using the directory spelling returned by Windows.
    #[cfg(windows)]
    let exe = {
        let expected = executable()?;
        let (parent, _) = common::directory(expected.parent().context("missing app directory")?)?;
        parent.join("language_server.exe")
    };
    #[cfg(target_os = "macos")]
    let exe = macos::executable();
    files::identity(&exe)?;
    let mut cmd = super::native_command(&exe);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.arg("agentapi")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    Ok(cmd)
}

async fn response(mut child: Child) -> Result<Value> {
    let mut bytes = Zeroizing::new(Vec::new());
    let stdout = child.stdout.take().context("missing agentapi output")?;
    stdout.take(1024 * 1024 + 1).read_to_end(&mut bytes).await?;
    ensure!(
        bytes.len() <= 1024 * 1024 && child.wait().await?.success(),
        "agentapi failed"
    );
    let result: Value = serde_json::from_slice(&bytes).context("invalid agentapi output")?;
    ensure!(
        result["error"].is_null() && result["response"]["error"].is_null(),
        "agentapi error"
    );
    Ok(result)
}

fn metadata(entry: &Entry, result: &Value) -> Result<String> {
    let m = &result["response"]["conversationMetadata"]["metadata"];
    let init = m["initializationStateId"]
        .as_str()
        .context("missing initialization")?;
    ensure!(
        valid_id(&entry.id)
            && valid_id(&entry.project)
            && m["rootConversationId"] == entry.id
            && m["projectId"] == entry.project
            && !init.trim().is_empty()
            && init.len() <= 512
            && !init.chars().any(char::is_control)
            && m.get("conversationId")
                .is_none_or(|v| v.as_str() == Some(entry.id.as_str()))
            // Desktop 2.43.1 emits unset protobuf fields as explicit nulls
            // and the absent parent ID as an empty string.
            && ["sourceMetadata", "parentConversationId", "subagentSpec"]
                .iter()
                .all(|k| m[*k].is_null() || m[*k] == ""),
        "different Antigravity conversation"
    );
    let single = |v: &Value| v.as_array().is_some_and(|a| a.len() == 1);
    let uris = &m["workspaceUris"];
    let roots = &m["workspaces"];
    ensure!(
        single(uris)
            && single(roots)
            && workspace(uris[0].as_str().context("missing workspace")?)? == entry.cwd
            && workspace(
                roots[0]["workspaceFolderAbsoluteUri"]
                    .as_str()
                    .context("missing folder")?
            )? == entry.cwd,
        "different Antigravity workspace"
    );
    Ok(init.to_owned())
}

async fn initialization(entry: &Entry, local: bool) -> Result<String> {
    let child = command()?
        .args(["get-conversation-metadata", &entry.id])
        .spawn()?;
    let result = response(child).await?;
    ensure!(
        !local || default_environment(&result["response"]["conversationMetadata"]["metadata"]),
        "different Antigravity environment"
    );
    metadata(entry, &result)
}

#[derive(Deserialize, Serialize)]
struct Hello {
    scope: String,
    instance: Uuid,
    challenge: Uuid,
    #[serde(default)]
    create: bool,
}

#[cfg(windows)]
fn connect(address: &str) -> Result<(Client, u32)> {
    let io = ClientOptions::new().open(pipe(address))?;
    let mut pid = 0;
    // SAFETY: the connected pipe handle is retained throughout this exchange.
    ensure!(
        unsafe { GetNamedPipeServerProcessId(io.as_raw_handle(), &mut pid) } != 0,
        "cannot identify Sidecar"
    );
    bridge::verify_pipe(pid, None)?;
    Ok((io, pid))
}

async fn open(dir: &Path) -> Result<(Client, Hello, u32)> {
    let address = scope(dir)?;
    #[cfg(windows)]
    let (mut io, pid) = connect(&address)?;
    #[cfg(target_os = "macos")]
    let (mut io, pid) = macos::connect(&address).await?;
    let hello: Hello = read(&mut io).await?;
    ensure!(
        hello.scope == address && !hello.instance.is_nil() && !hello.challenge.is_nil(),
        "stale Sidecar"
    );
    Ok((io, hello, pid))
}

/// A heartbeat only checks the local user, profile and process incarnation.
/// Do not poll agentapi or take the release lock on this path.
pub(super) async fn instance(dir: &Path) -> Result<Uuid> {
    Ok(timeout(Duration::from_secs(1), open(dir))
        .await??
        .1
        .instance)
}

/// Same heartbeat as RH-57. A legacy manifest or missing application context
/// must not advertise creation. The commit path checks the image in prepare.
pub(super) async fn creation_instance(dir: &Path) -> Result<Uuid> {
    let (_, hello, _) = timeout(Duration::from_secs(1), open(dir)).await??;
    ensure!(hello.create, "Antigravity creation disabled");
    Ok(hello.instance)
}

async fn prepare(dir: &Path, entry: &Entry, creation: Option<Uuid>) -> Result<(Client, Ready)> {
    let (mut io, hello, pid) = open(dir).await?;
    peer(dir, pid, true)?;
    ensure!(
        creation.is_none_or(|id| hello.create && hello.instance == id),
        "different creation instance"
    );
    let directory = common::directory(&entry.cwd)?.1;
    let req = Probe {
        challenge: hello.challenge,
        id: entry.id.clone(),
        project: entry.project.clone(),
        cwd: entry.cwd.clone(),
        steps: entry.steps,
        updated: entry.updated.clone(),
        creation,
    };
    send(&mut io, &req).await?;
    let ready: Ready = read(&mut io).await?;
    let b = &ready.binding;
    ensure!(
        ready.challenge == hello.challenge
            && b.instance == hello.instance
            && b.native == entry.id
            && b.project == entry.project
            && b.directory == directory,
        "different Sidecar target"
    );
    Ok((io, ready))
}

pub(super) async fn inspect(dir: &Path, entry: &Entry) -> Result<Binding> {
    Ok(timeout(WAIT, prepare(dir, entry, None)).await??.1.binding)
}

fn creation_ticket(ticket: &Ticket) -> bool {
    let action = ticket.action();
    ticket.current()
        && ticket.target().is_null()
        && ticket.command.get("idleWake").is_none()
        && ticket.command.get("notification").is_none()
        && action["kind"] == "create"
        && action["access"] == "native"
        && action["antigravityProject"].as_str().is_some_and(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
        && action["workspaceId"].is_string()
        && action["installationId"].is_string()
        && action.as_object().is_some_and(|fields| fields.len() == 5)
}

/// None is a proven non-submission. After the last local check, even a lost
/// write can have committed, so never fall back to a second creation.
pub(super) async fn create(
    dir: &Path,
    anchor: &Entry,
    instance: Uuid,
    ticket: &Ticket,
    current: impl Fn() -> bool,
) -> Result<Option<Created>> {
    if !creation_ticket(ticket) || !current() {
        return Ok(None);
    }
    let Ok(Ok((mut io, ready))) = timeout(WAIT, prepare(dir, anchor, Some(instance))).await else {
        return Ok(None);
    };
    let Some(expires) = ticket.command["expiresAt"]
        .as_str()
        .and_then(|v| DateTime::parse_from_rfc3339(v).ok())
    else {
        return Ok(None);
    };
    if !current() || !ticket.current() {
        return Ok(None);
    }
    let commit = CreateCommit {
        challenge: ready.challenge,
        expires: expires.with_timezone(&Utc),
    };
    let (challenge, created) = tokio::select! {
        biased;
        _ = ticket.cancel.cancelled() => anyhow::bail!("expired during creation"),
        r = timeout(WAIT * 2, async {
            send(&mut io, &commit).await?;
            read::<(Uuid, Option<Created>)>(&mut io).await
        }) => r??,
    };
    ensure!(challenge == ready.challenge, "stale creation receipt");
    Ok(created)
}

/// Only a complete commit can start agentapi send-message. The final challenge
/// lets the Connector recheck its lease after the Sidecar reads the native log.
pub(super) async fn submit(
    dir: &Path,
    entry: &Entry,
    binding: &Binding,
    message: &str,
    ticket: &Ticket,
    evidence: super::input::Evidence,
    current: impl Fn() -> bool,
) -> Result<bool> {
    if !ticket.current()
        || !fits(message)
        || ticket.target()["nativeId"] != entry.id
        || !super::input::human_input(ticket)
    {
        return Ok(false);
    }
    let Ok(Ok((mut io, ready))) = timeout(WAIT, prepare(dir, entry, None)).await else {
        return Ok(false);
    };
    if &ready.binding != binding || !ticket.current() {
        return Ok(false);
    }
    let Some(expires) = ticket.command["expiresAt"]
        .as_str()
        .and_then(|v| DateTime::parse_from_rfc3339(v).ok())
    else {
        return Ok(false);
    };
    let input = Input {
        challenge: ready.challenge,
        expires: expires.with_timezone(&Utc),
        message: message.to_owned(),
        evidence,
    };
    let Ok(Ok(challenge)) = timeout(WAIT, async {
        send(&mut io, &input).await?;
        read::<Uuid>(&mut io).await
    })
    .await
    else {
        return Ok(false);
    };
    if challenge != ready.challenge || !current() || !ticket.current() {
        return Ok(false);
    }
    // Even a cancelled write can have reached the peer in full.
    let (challenge, outcome) = tokio::select! {
        _ = ticket.cancel.cancelled() => anyhow::bail!("expired during submission"),
        r = timeout(WAIT, async {
            send(&mut io, &challenge).await?;
            read::<(Uuid, Outcome)>(&mut io).await
        }) => r??,
    };
    ensure!(challenge == ready.challenge, "stale receipt");
    match outcome {
        Outcome::NotSent => Ok(false),
        Outcome::Accepted => Ok(true),
        Outcome::Unknown => anyhow::bail!("Antigravity submission unconfirmed"),
    }
}

#[cfg(windows)]
fn worker_pid(io: &Server) -> Result<u32> {
    let mut pid = 0;
    // SAFETY: io owns this pipe, and the OS writes exactly one process ID.
    ensure!(
        unsafe { GetNamedPipeClientProcessId(io.as_raw_handle(), &mut pid) } != 0,
        "cannot identify worker"
    );
    bridge::verify_pipe(pid, None)?;
    Ok(pid)
}

async fn exchange(
    mut io: Server,
    dir: &Path,
    hello: Hello,
    writer: &Mutex<()>,
    service: Option<&Service>,
) -> Result<()> {
    #[cfg(windows)]
    let pid = worker_pid(&io)?;
    #[cfg(target_os = "macos")]
    let pid = macos::peer_pid(&io)?;
    send(&mut io, &hello).await?;
    // The client closes here for a heartbeat, or immediately after Ready for an inspection.
    let probe: Probe = read(&mut io).await?;
    peer(dir, pid, false)?;
    ensure!(
        probe.challenge == hello.challenge
            && valid_id(&probe.id)
            && valid_id(&probe.project)
            && probe
                .creation
                .is_none_or(|id| hello.create && id == hello.instance)
            && super::supported()
            && scope(dir)? == hello.scope,
        "invalid Antigravity probe"
    );
    let entry = Entry {
        id: probe.id,
        project: probe.project,
        cwd: probe.cwd,
        steps: probe.steps,
        updated: probe.updated,
        title: String::new(),
    };
    let root = vault::home()?.join(".gemini/antigravity");
    let directory = common::directory(&entry.cwd)?.1;
    let creating = probe.creation.is_some();
    if creating {
        ensure!(
            super::creation_anchor(&root, &entry),
            "invalid creation sample"
        );
        service
            .context("creation disabled")?
            .verify(&entry.id, &entry.project, None)
            .await?;
    }
    let binding = Binding {
        instance: hello.instance,
        initialization: initialization(&entry, creating || entry.steps == 0).await?,
        native: entry.id.clone(),
        project: entry.project.clone(),
        directory,
    };
    let ready = Ready {
        challenge: hello.challenge,
        binding,
    };
    let current = || {
        scope(dir).is_ok_and(|s| s == hello.scope)
            && super::supported()
            && common::directory(&entry.cwd).is_ok_and(|v| v.1 == ready.binding.directory)
    };
    if creating {
        let service = service.context("creation disabled")?;
        let guard = writer.try_lock().context("Sidecar busy")?;
        send(&mut io, &ready).await?;
        let commit: CreateCommit = read(&mut io).await?;
        let created = if commit.challenge == hello.challenge
            && current()
            && super::creation_anchor(&root, &entry)
            && commit.expires > Utc::now()
        {
            // No negative receipt after this line. A failure anywhere below
            // closes the stream, leaving reconciliation to the original command.
            let (native, created) = service.create(&entry.id, &entry.project).await?;
            let new_entry = Entry {
                id: native.clone(),
                ..entry.clone()
            };
            let initialization = initialization(&new_entry, true).await?;
            ensure!(current(), "changed Antigravity project");
            Some(Created {
                native,
                initialization,
                created,
            })
        } else {
            None
        };
        drop(guard);
        send(&mut io, &(hello.challenge, created)).await?;
        let _ = io.read_u8().await;
        return Ok(());
    }
    send(&mut io, &ready).await?;
    let input: Input = read(&mut io).await?;
    // Do not queue a second input behind a slow one. Heartbeats remain independent.
    let guard = writer.try_lock().context("Sidecar busy")?;
    let first = input.evidence.first_created_at();
    let can_submit = || {
        current() && super::can_submit(&entry, &root, &input.evidence) && input.expires > Utc::now()
    };
    ensure!(
        input.challenge == hello.challenge
            && fits(&input.message)
            && input
                .evidence
                .matches_initialization(&ready.binding.initialization)
            && (entry.steps == 0) == first.is_some()
            && (first.is_none() || service.is_some())
            && can_submit(),
        "stale input"
    );
    // Finish the native round trip before asking the worker to recheck its
    // lease and file copies. After commit only local step/idle checks remain.
    if let Some(created) = first {
        service
            .context("creation disabled")?
            .verify(&entry.id, &entry.project, Some(created))
            .await?;
    }
    send(&mut io, &hello.challenge).await?;
    let commit: Uuid = read(&mut io).await?;
    let response = if commit == hello.challenge && can_submit() {
        deliver(&entry.id, &input.message).await
    } else {
        Outcome::NotSent
    };
    drop(guard);
    send(&mut io, &(hello.challenge, response)).await?;
    // Keep the server handle until the worker has drained its one response.
    let _ = io.read_u8().await;
    Ok(())
}

fn confirmed(result: &Value, native: &str) -> bool {
    result["response"]["sendMessage"]["recipientId"] == native
}

async fn deliver(native: &str, message: &str) -> Outcome {
    let Ok(mut cmd) = command() else {
        return Outcome::NotSent;
    };
    cmd.args(SEND).arg(format!("--model={MODEL}"));
    // Preserve data beginning with '-' as a single positional argument.
    if message.starts_with('-') {
        cmd.arg("--");
    }
    // A spawn error may also come from setting up the child's async streams.
    // Once spawn was attempted, conservatively require a native receipt.
    let Ok(child) = cmd.arg(native).arg(message).spawn() else {
        return Outcome::Unknown;
    };
    match response(child).await {
        Ok(v) if confirmed(&v, native) => Outcome::Accepted,
        _ => Outcome::Unknown,
    }
}

/// Only the App starts this command. One process owns the address for the
/// whole lifetime. Keep a fresh listener while closing a previous connection.
pub async fn serve(dir: PathBuf, allow_create: bool) -> Result<()> {
    let scope = scope(&dir)?;
    let instance = Uuid::new_v4();
    let service = (allow_create && super::supported())
        .then(Service::from_app)
        .flatten();
    let writer = Arc::new(Mutex::new(()));
    let mut peers = JoinSet::new();
    #[cfg(windows)]
    let listener = |first| {
        ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .max_instances(6)
            .create(pipe(&scope))
    };
    #[cfg(windows)]
    let mut server = listener(true)?;
    #[cfg(target_os = "macos")]
    let (_lock, server) = macos::listen(&dir, &scope)?;
    loop {
        // Bounded parallel inspections and liveness checks. There is no input queue.
        while peers.try_join_next().is_some() {}
        if peers.len() >= 4 {
            let _ = peers.join_next().await;
        }
        #[cfg(windows)]
        let io = {
            server.connect().await?;
            std::mem::replace(&mut server, listener(false)?)
        };
        #[cfg(target_os = "macos")]
        let (io, _) = server.accept().await?;
        let hello = Hello {
            scope: scope.clone(),
            instance,
            challenge: Uuid::new_v4(),
            create: service.is_some(),
        };
        // A dropped connection, caller timeout or bad input only retires that exchange.
        let dir = dir.clone();
        let writer = writer.clone();
        let service = service.clone();
        peers.spawn(async move {
            let _ = timeout(
                WAIT * 3,
                exchange(io, &dir, hello, &writer, service.as_ref()),
            )
            .await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_peers_remain_send_only_and_create_commits_cannot_carry_content() -> Result<()> {
        let hello: Hello = serde_json::from_value(json!({
            "scope":"profile", "instance":Uuid::new_v4(), "challenge":Uuid::new_v4()
        }))?;
        assert!(!hello.create);
        let mut probe = Probe {
            challenge: hello.challenge,
            id: Uuid::new_v4().to_string(),
            project: Uuid::new_v4().to_string(),
            cwd: PathBuf::from(r"D:\RH 64"),
            steps: 2,
            updated: String::new(),
            creation: None,
        };
        let legacy = serde_json::to_value(&probe)?;
        assert!(legacy.get("creation").is_none());
        assert!(serde_json::from_value::<Probe>(legacy)?.creation.is_none());
        probe.creation = Some(hello.instance);
        assert_eq!(
            serde_json::to_value(&probe)?["creation"],
            json!(hello.instance)
        );
        let mut commit = json!({"challenge":hello.challenge, "expires":Utc::now()});
        assert!(serde_json::from_value::<CreateCommit>(commit.clone()).is_ok());
        assert!(serde_json::from_value::<Input>(commit.clone()).is_err());
        commit["message"] = json!("unexpected");
        assert!(serde_json::from_value::<CreateCommit>(commit).is_err());
        Ok(())
    }

    #[test]
    fn desktop_input_requires_one_human_intent() {
        use super::super::input::human_input;
        let mut ticket = Ticket {
            command: json!({
                "action":{"kind":"send","text":"msg","mode":"auto","expectedTurnId":null}
            }),
            cancel: tokio_util::sync::CancellationToken::new(),
        };
        assert!(!human_input(&ticket));
        ticket.command["action"]["antigravityAccess"] = json!("native");
        assert!(human_input(&ticket));
        for key in ["idleWake", "notification"] {
            let mut other = ticket.clone();
            other.command[key] = json!(true);
            assert!(!human_input(&other));
        }
        ticket.command["action"]["confirmUnknownAccess"] = json!(true);
        assert!(!human_input(&ticket));
        ticket.command["action"]
            .as_object_mut()
            .unwrap()
            .remove("antigravityAccess");
        assert!(human_input(&ticket));
    }

    #[test]
    fn creation_requires_one_native_project_and_a_current_human_ticket() {
        let ticket = Ticket {
            command: json!({
                "target":null, "expiresAt":Utc::now() + chrono::Duration::minutes(1),
                "action":{"kind":"create", "access":"native", "antigravityProject":"a".repeat(64),
                    "installationId":"i", "workspaceId":"w"}
            }),
            cancel: tokio_util::sync::CancellationToken::new(),
        };
        assert!(creation_ticket(&ticket));
        for (key, value) in [
            ("access", json!("auto")),
            ("antigravityProject", json!("bad")),
            ("kind", json!("send")),
            ("text", json!("question")),
            ("attachments", json!([])),
            ("projectId", json!("unscoped")),
        ] {
            let mut changed = ticket.clone();
            changed.command["action"][key] = value;
            assert!(!creation_ticket(&changed));
        }
        for key in ["target", "idleWake", "notification"] {
            let mut changed = ticket.clone();
            changed.command[key] = json!(true);
            assert!(!creation_ticket(&changed));
        }
        ticket.cancel.cancel();
        assert!(!creation_ticket(&ticket));
    }

    #[test]
    fn metadata_binds_both_workspace_claims_and_the_root() {
        #[cfg(windows)]
        let (cwd, uri, folder) = (r"D:\RH 57", "file:///d%3A/RH%2057", "file:///D:/RH%2057");
        #[cfg(target_os = "macos")]
        let (cwd, uri, folder) = (
            "/Users/test/RH 57",
            "file:///Users/test/RH%2057",
            "file:///Users/test/RH%2057/",
        );
        let entry = Entry {
            id: Uuid::new_v4().to_string(),
            project: Uuid::new_v4().to_string(),
            cwd: PathBuf::from(cwd),
            title: String::new(),
            steps: 2,
            updated: String::new(),
        };
        let sample = json!({
            "rootConversationId": entry.id,
            "projectId": entry.project,
            "initializationStateId": "init",
            "sourceMetadata": null, "parentConversationId":"", "subagentSpec": null,
            "workspaceUris": [uri],
            "workspaces": [{"workspaceFolderAbsoluteUri":folder}]
        });
        let check = |m: &Value| {
            metadata(
                &entry,
                &json!({"response":{"conversationMetadata":{"metadata":m}}}),
            )
        };
        assert_eq!(check(&sample).unwrap(), "init");
        for (k, v) in [
            ("rootConversationId", json!(Uuid::new_v4())),
            ("projectId", json!(Uuid::new_v4())),
            ("initializationStateId", json!("")),
            ("sourceMetadata", json!({})),
            ("parentConversationId", json!(Uuid::new_v4())),
            ("subagentSpec", json!({})),
            ("workspaceUris", json!([uri, format!("{uri}/other")])),
            (
                "workspaces",
                json!([{"workspaceFolderAbsoluteUri":format!("{uri}/other")}]),
            ),
        ] {
            let mut different = sample.clone();
            different[k] = v;
            assert!(check(&different).is_err(), "{k}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_input_counts_utf8_bytes_including_attachment_paths() {
        assert!(!fits(" "));
        assert!(!fits("a\0b"));
        let full = "😀".repeat(32 * 1024);
        assert!(fits(&full));
        assert!(!fits(&format!(
            "{full}\n\nAttached file: /Users/test/资料.txt"
        )));
    }

    #[cfg(windows)]
    #[test]
    fn escaped_unicode_input_uses_the_whole_command_line_budget() {
        assert_eq!(argument_len("中😀"), 5);
        assert_eq!(argument_len("\\"), 4);
        assert_eq!(argument_len("\\\""), 6);
        assert!(!fits(""));
        assert!(!fits("a\0b"));
        assert!(!fits(&"😀".repeat(16_384)));
    }

    #[test]
    fn matching_recipient_is_required_even_on_process_success() {
        let target = Uuid::new_v4().to_string();
        let accepted = json!({"response":{"sendMessage":{"recipientId":target}}});
        assert!(confirmed(&accepted, &target));
        assert!(!confirmed(&accepted, &Uuid::new_v4().to_string()));
        assert!(!confirmed(&json!({"recipientId":target}), &target));
        assert!(!confirmed(&Value::Null, &target));
    }
}
