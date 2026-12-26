//! Single authenticated connection to one Cordis lifetime. Replies are
//! correlated by UUID and live events by the exact subscription stream.
use super::*;
use std::sync::Weak;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::oneshot,
};

#[derive(Debug)]
pub(super) struct Rejection(pub String);
impl std::fmt::Display for Rejection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "native {}", self.0)
    }
}
impl std::error::Error for Rejection {}

type Reply = oneshot::Sender<Result<Value>>;
pub(super) struct Pipe {
    pub connection: Descriptor,
    writer: AsyncMutex<Box<dyn AsyncWrite + Send + Unpin>>,
    calls: Mutex<HashMap<String, Reply>>,
    cancel: CancellationToken,
}
impl Drop for Pipe {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

#[cfg(windows)]
async fn connect(host: &str) -> Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    Ok(tokio::net::windows::named_pipe::ClientOptions::new()
        .open(format!(r"\\.\pipe\chamber-dsh-{host}"))?)
}
#[cfg(unix)]
async fn connect(host: &str) -> Result<tokio::net::UnixStream> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let uid = unsafe { libc::geteuid() };
    let dir = Path::new("/tmp")
        .canonicalize()?
        .join(format!("chamber-ipc-{uid}"));
    vault::private(&dir, false)?;
    let path = dir.join(format!("dsh-{host}.sock"));
    let st = path.symlink_metadata()?;
    ensure!(
        st.file_type().is_socket() && st.uid() == uid,
        "foreign Host"
    );
    let socket = tokio::net::UnixStream::connect(path).await?;
    ensure!(socket.peer_cred()?.uid() == uid, "foreign Host");
    Ok(socket)
}
async fn read<R: AsyncRead + Unpin>(input: &mut BufReader<R>) -> Result<Value> {
    let mut bytes = vec![];
    input
        .take(16 * 1024 * 1024 + 1)
        .read_until(b'\n', &mut bytes)
        .await?;
    ensure!(
        bytes.len() <= 16 * 1024 * 1024 && bytes.pop() == Some(b'\n'),
        "offline or oversize DSH frame"
    );
    Ok(serde_json::from_slice(&bytes)?)
}
impl Pipe {
    #[cfg(test)]
    pub(super) fn fixture(
        core: &Arc<Core>,
        connection: Descriptor,
    ) -> (Arc<Self>, tokio::io::DuplexStream) {
        let (client, server) = tokio::io::duplex(32768);
        let (reader, writer) = tokio::io::split(client);
        let pipe = Arc::new(Self {
            connection,
            writer: AsyncMutex::new(Box::new(writer)),
            calls: Mutex::new(HashMap::new()),
            cancel: core.stop.child_token(),
        });
        tokio::spawn(Self::listen(
            Arc::downgrade(&pipe),
            Arc::downgrade(core),
            pipe.cancel.clone(),
            BufReader::new(reader),
        ));
        (pipe, server)
    }
    pub async fn open(core: &Arc<Core>, connection: Descriptor) -> Result<Arc<Self>> {
        let (reader, writer) = timeout(Duration::from_secs(5), async {
            let mut socket = connect(&connection.host).await?;
            let auth = json!({"key":connection.key});
            socket.write_all(format!("{auth}\n").as_bytes()).await?;
            let (read_half, write_half) = tokio::io::split(socket);
            let mut reader = BufReader::new(read_half);
            ensure!(
                read(&mut reader).await?["ready"] == true,
                "Host authentication failed"
            );
            Ok::<_, anyhow::Error>((reader, write_half))
        })
        .await??;
        let pipe = Arc::new(Self {
            connection,
            writer: AsyncMutex::new(Box::new(writer)),
            calls: Mutex::new(HashMap::new()),
            cancel: core.stop.child_token(),
        });
        tokio::spawn(Self::listen(
            Arc::downgrade(&pipe),
            Arc::downgrade(core),
            pipe.cancel.clone(),
            reader,
        ));
        Ok(pipe)
    }
    async fn listen<R: AsyncRead + Unpin>(
        weak: Weak<Self>,
        owner: Weak<Core>,
        cancel: CancellationToken,
        mut reader: BufReader<R>,
    ) {
        loop {
            let Ok(frame) =
                (tokio::select! {_=cancel.cancelled()=>break,frame=read(&mut reader)=>frame})
            else {
                break;
            };
            let Some(pipe) = weak.upgrade() else { break };
            if let Some(id) = frame["id"].as_str() {
                let Some(tx) = pipe.calls.lock().unwrap().remove(id) else {
                    continue;
                };
                let reply = if let Some(reason) = frame["reason"].as_str() {
                    let reason = match reason {
                        "offline" | "workspace" | "stale_turn" | "stale_target"
                        | "title_too_long" | "title_invalid" | "not_open" | "unsupported"
                        | "settings_changed" | "busy" | "occupied" | "native_rejected" => reason,
                        _ => "native_error",
                    };
                    Err(Rejection(reason.into()).into())
                } else {
                    Ok(frame["result"].clone())
                };
                let _ = tx.send(reply);
            } else {
                let Some(core) = owner.upgrade() else { break };
                if core.event(&pipe, &frame).await.is_err() {
                    break;
                }
            }
        }
        if let Some(pipe) = weak.upgrade() {
            pipe.close();
            if let Some(core) = owner.upgrade() {
                core.lost(&pipe).await;
            }
        }
    }
    pub fn close(&self) {
        self.cancel.cancel();
        self.calls.lock().unwrap().clear();
    }
    pub fn alive(&self) -> bool {
        !self.cancel.is_cancelled()
    }
    pub async fn call(
        &self,
        method: &str,
        mut args: Value,
        valid: impl FnOnce() -> bool,
    ) -> Result<Value> {
        ensure!(args.is_object(), "invalid Host arguments");
        let id = uid();
        args["id"] = json!(id);
        args["method"] = json!(method);
        let payload = format!("{args}\n");
        ensure!(payload.len() <= 1024 * 1024, "oversized Host request");
        let (tx, rx) = oneshot::channel();
        let result = timeout(Duration::from_secs(15), async {
            {
                let mut writer = self.writer.lock().await;
                if !self.alive() || !valid() {
                    return Err(Rejection("stale_target".into()).into());
                }
                self.calls.lock().unwrap().insert(id.clone(), tx);
                if let Err(e) = writer.write_all(payload.as_bytes()).await {
                    self.close();
                    return Err(e.into());
                }
            }
            rx.await?
        })
        .await;
        self.calls.lock().unwrap().remove(&id);
        match result {
            Ok(r) => r,
            Err(_) => {
                self.close();
                anyhow::bail!("Host timeout")
            }
        }
    }
}
