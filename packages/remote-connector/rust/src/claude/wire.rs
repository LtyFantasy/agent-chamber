//! One authenticated local exchange per native Hook. A disconnected hook
//! cancels the request. Only PermissionRequest can emit a native decision.
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use tokio::{
    io::{
        AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt,
        BufReader,
    },
    sync::{oneshot, Semaphore},
};

const LIMIT: u64 = 512 * 1024;
const HELLO: Duration = Duration::from_millis(1500);
const DEADLINE: Duration = Duration::from_secs(90);

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Connection {
    version: u32,
    address: String,
    secret: String,
}

impl Connection {
    pub fn new() -> Self {
        Self {
            version: 1,
            address: uid(),
            secret: uid(),
        }
    }
    pub fn read(dir: &Path) -> Result<Self> {
        #[cfg(unix)]
        files::private(dir)?;
        let value: Self = serde_json::from_str(
            &files::small(&dir.join("connection.json"), 1024)?.context("missing listener")?,
        )?;
        ensure!(
            value.version == 1
                && identifier(&value.address).is_some()
                && identifier(&value.secret).is_some(),
            "invalid listener"
        );
        Ok(value)
    }
    #[cfg(windows)]
    fn endpoint(&self) -> Result<PathBuf> {
        Ok(PathBuf::from(format!(
            r"\\.\pipe\LOCAL\chamber-claude-{}",
            self.address
        )))
    }
    #[cfg(unix)]
    fn endpoint(&self) -> Result<PathBuf> {
        use std::os::unix::fs::DirBuilderExt;
        let dir = Path::new("/tmp")
            .canonicalize()?
            .join(format!("chamber-ipc-{}", unsafe { libc::getuid() }));
        if !dir.try_exists()? {
            std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
        }
        files::private(&dir)?;
        Ok(dir.join(format!("claude-{}.sock", self.address)))
    }
    fn mac(&self, message: &str) -> Hmac<Sha256> {
        let mut tag = Hmac::<Sha256>::new_from_slice(self.secret.as_bytes())
            .expect("HMAC accepts any key length");
        tag.update(message.as_bytes());
        tag
    }
    fn sign(&self, message: &str) -> String {
        URL_SAFE_NO_PAD.encode(self.mac(message).finalize().into_bytes())
    }
    fn verify(&self, message: &str, proof: &str) -> Result<()> {
        ensure!(
            proof.len() == 43
                && self
                    .mac(message)
                    .verify_slice(&URL_SAFE_NO_PAD.decode(proof)?)
                    .is_ok(),
            "unauthenticated hook"
        );
        Ok(())
    }
}

pub(super) type Reply = oneshot::Sender<&'static str>;

async fn line(socket: &mut (impl AsyncBufRead + Unpin), max: u64) -> Result<String> {
    let mut line = String::new();
    socket.take(max + 1).read_line(&mut line).await?;
    ensure!(
        line.len() <= max as usize && line.pop() == Some('\n'),
        "invalid hook line"
    );
    Ok(line)
}

async fn serve<S: AsyncRead + AsyncWrite + Unpin>(
    core: Arc<Core>,
    socket: S,
    t: Connection,
) -> Result<()> {
    let mut io = BufReader::new(socket);
    let challenge = uid();
    let (nonce, event) = timeout(HELLO, async {
        let nonce = line(&mut io, 40).await?;
        ensure!(identifier(&nonce).is_some(), "invalid challenge");
        let mac = t.sign(&format!("server:{nonce}:{challenge}"));
        io.write_all(format!("{challenge} {mac}\n").as_bytes())
            .await?;
        let input = line(&mut io, LIMIT + 64).await?;
        let (proof, body) = input.split_once(' ').context("invalid hook")?;
        t.verify(&format!("hook:{challenge}:{body}"), proof)?;
        Ok::<_, anyhow::Error>((nonce, serde_json::from_str::<Value>(body)?))
    })
    .await??;
    let (tx, rx) = oneshot::channel();
    let held = core.receive(event, tx, &t).await?;
    let answer = if let Some((sid, request)) = held {
        let result = tokio::select! {
            biased;
            _=io.read_u8()=>None,
            _=tokio::time::sleep(DEADLINE)=>None,
            decision=rx=>decision.ok(),
        };
        core.withdraw(&sid, &request).await;
        result.unwrap_or("pass")
    } else {
        "pass"
    };
    let proof = t.sign(&format!("result:{nonce}:{challenge}:{answer}"));
    timeout(
        HELLO,
        io.write_all(format!("{answer} {proof}\n").as_bytes()),
    )
    .await??;
    Ok(())
}

/// Bind before publishing the descriptor. A replacement process has both
/// a fresh random endpoint and secret, so old workers cannot answer its calls.
pub(super) fn listen(core: &Arc<Core>, t: Connection, stop: CancellationToken) -> Result<()> {
    let endpoint = t.endpoint()?;
    #[cfg(windows)]
    let mut listener = tokio::net::windows::named_pipe::ServerOptions::new()
        .first_pipe_instance(true)
        .reject_remote_clients(true)
        .create(&endpoint)?;
    #[cfg(unix)]
    let listener = tokio::net::UnixListener::bind(&endpoint)?;
    let weak = Arc::downgrade(core);
    tokio::spawn(async move {
        let limit = Arc::new(Semaphore::new(96));
        loop {
            #[cfg(windows)]
            let socket = {
                let ready = tokio::select! {_=stop.cancelled()=>break,r=listener.connect()=>r};
                if ready.is_err() {
                    break;
                }
                let Ok(next) = tokio::net::windows::named_pipe::ServerOptions::new()
                    .reject_remote_clients(true)
                    .create(&endpoint)
                else {
                    break;
                };
                std::mem::replace(&mut listener, next)
            };
            #[cfg(unix)]
            let socket = {
                let ready = tokio::select! {_=stop.cancelled()=>break,r=listener.accept()=>r};
                let Ok((stream, _)) = ready else { break };
                if !stream
                    .peer_cred()
                    .is_ok_and(|p| p.uid() == unsafe { libc::getuid() })
                {
                    continue;
                }
                stream
            };
            let Ok(permit) = limit.clone().try_acquire_owned() else {
                continue;
            };
            let Some(core) = weak.upgrade() else { break };
            let token = stop.clone();
            let ticket = t.clone();
            tokio::spawn(async move {
                let _permit = permit;
                tokio::select! {_=token.cancelled()=>{},_=serve(core,socket,ticket)=>{}}
            });
        }
        stop.cancel();
        #[cfg(unix)]
        let _ = std::fs::remove_file(endpoint);
    });
    Ok(())
}

pub(super) fn reduce(input: &Value, address: &str, token: &str) -> Option<Value> {
    let sid = identifier(s(input, "session_id"))?;
    let name = s(input, "hook_event_name");
    if !hooks::EVENTS.contains(&name) {
        return None;
    }
    let mut out = json!({"name":name,"sid":sid,"address":address,"token":token,"cwd":input["cwd"],"path":input["transcript_path"],"prompt":input["prompt_id"]});
    if matches!(name, "SubagentStart" | "SubagentStop") {
        let id = label(&input["agent_id"], 128)?;
        if !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            || !input["parent_agent_id"].is_null()
        {
            return None;
        }
        out["child"] = json!(id);
        return Some(out);
    }
    if !input["agent_id"].is_null() {
        return None;
    }
    for (key, src) in [
        ("tool", "tool_name"),
        ("toolId", "tool_use_id"),
        ("mode", "permission_mode"),
        ("model", "model"),
    ] {
        if let Some(v) = input.get(src) {
            out[key] = v.clone();
        }
    }
    out["effort"] = input["effort"]["level"].clone();
    out["limit"] = input["context_window"]["context_window_size"].clone();
    if name == "MessageDisplay" {
        for (key, src) in [
            ("message", "message_id"),
            ("index", "index"),
            ("delta", "delta"),
            ("final", "final"),
        ] {
            out[key] = input[src].clone();
        }
    }
    if matches!(name, "PreToolUse" | "PermissionRequest") && input["tool_name"] != TOPIC_POST {
        out["input"] = input["tool_input"].clone();
    }
    if name == "PostToolUse" && input["tool_name"] == TOPIC_POST {
        let result = &input["tool_response"];
        let receipt = match result {
            Value::String(text) => {
                common::chamber_receipt(&json!({"content":[{"type":"text","text":text}]}))
            }
            Value::Array(_) => common::chamber_receipt(&json!({"content":result})),
            _ => common::chamber_receipt(result),
        };
        if let Some(r) = receipt {
            out["receipt"] = r;
        }
    }
    Some(out)
}

pub(super) async fn exchange(ticket: &Connection, event: &Value) -> Result<Option<String>> {
    let nonce = uid();
    let body = event.to_string();
    ensure!(body.len() <= LIMIT as usize, "oversized hook");
    let ask = event["name"] == "PermissionRequest";
    let (mut io, challenge) = timeout(HELLO, async {
        #[cfg(windows)]
        let socket = loop {
            match tokio::net::windows::named_pipe::ClientOptions::new().open(ticket.endpoint()?) {
                Ok(s) => break s,
                Err(e) if e.raw_os_error() == Some(231) => {
                    tokio::time::sleep(Duration::from_millis(10)).await
                }
                Err(e) => return Err(e.into()),
            }
        };
        #[cfg(unix)]
        let socket = tokio::net::UnixStream::connect(ticket.endpoint()?).await?;
        let mut io = BufReader::new(socket);
        io.write_all(format!("{nonce}\n").as_bytes()).await?;
        let hello = line(&mut io, 128).await?;
        let (challenge, tag) = hello.split_once(' ').context("missing authentication")?;
        ensure!(identifier(challenge).is_some(), "invalid authentication");
        ticket.verify(&format!("server:{nonce}:{challenge}"), tag)?;
        let proof = ticket.sign(&format!("hook:{challenge}:{body}"));
        io.write_all(format!("{proof} {body}\n").as_bytes()).await?;
        Ok::<_, anyhow::Error>((io, challenge.to_owned()))
    })
    .await??;
    let reply = timeout(
        if ask { DEADLINE + HELLO } else { HELLO },
        line(&mut io, 128),
    )
    .await??;
    let (value, proof) = reply.split_once(' ').context("missing response")?;
    ticket.verify(&format!("result:{nonce}:{challenge}:{value}"), proof)?;
    Ok((ask && matches!(value, "allow" | "deny")).then(|| value.to_owned()))
}

/// Entry point for 'claude-hook <managed-folder>'. The default on any
/// failure is native handling with no stdout, stderr or model mutation.
pub async fn run_hook(folder: &Path) -> Result<()> {
    let Ok(ticket) = Connection::read(folder) else {
        return Ok(());
    };
    let mut bytes = vec![];
    if tokio::io::stdin()
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .await
        .is_err()
        || bytes.len() > LIMIT as usize
    {
        return Ok(());
    }
    let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(());
    };
    let (Ok(address), Ok(token)) = (
        std::env::var("CLAUDE_CODE_MESSAGING_SOCKET"),
        std::env::var("CLAUDE_CODE_MESSAGING_TOKEN"),
    ) else {
        return Ok(());
    };
    let Some(event) = reduce(&input, &address, &token) else {
        return Ok(());
    };
    if let Ok(Some(value)) = exchange(&ticket, &event).await {
        let decision = json!({"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":value}}});
        let _ = tokio::io::stdout()
            .write_all(format!("{decision}\n").as_bytes())
            .await;
    }
    Ok(())
}
