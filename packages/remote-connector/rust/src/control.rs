//! Per-installation user control. A file lock determines liveness. The
//! loopback listener accepts only a fresh mutually authenticated challenge,
//! never trusts a PID from disk, and sleeps when there are no requests.
use crate::{adapter::uid, vault};
use anyhow::{ensure, Result};
use fs2::FileExt;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{File, OpenOptions},
    path::Path,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot},
    time::timeout,
};
use tokio_util::sync::CancellationToken;
type Auth = Hmac<sha2::Sha256>;

pub fn lock(dir: &Path, name: &str) -> Result<Option<File>> {
    let p = dir.join(name);
    let mut f = OpenOptions::new();
    f.create(true).truncate(false).write(true).read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        f.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        f.custom_flags(0x00200000);
    }
    let lock = f.open(&p)?;
    ensure!(
        p.symlink_metadata()?.is_file() && crate::common::file_ref(&lock)?.1 == 1,
        "unsafe lock"
    );
    match FileExt::try_lock_exclusive(&lock) {
        Ok(_) => Ok(Some(lock)),
        Err(e) if e.raw_os_error() == fs2::lock_contended_error().raw_os_error() => Ok(None),
        Err(e) => Err(e.into()),
    }
}
pub fn live(dir: &Path) -> Result<bool> {
    Ok(lock(dir, "worker.lock")?.is_none())
}
/// Wait only for genuine contention. Invalid files, permissions and I/O errors
/// must surface immediately. A slow enrollment cannot block a second CLI forever.
pub async fn acquire(dir: &Path, name: &str, seconds: u64) -> Result<File> {
    let until = tokio::time::Instant::now() + Duration::from_secs(seconds);
    loop {
        if let Some(guard) = lock(dir, name)? {
            return Ok(guard);
        }
        ensure!(
            tokio::time::Instant::now() < until,
            "Connector 正在执行其他操作。请先完成当前授权或稍后运行 chamber-connector status。"
        );
        tokio::time::sleep(Duration::from_millis(60)).await;
    }
}
pub fn save<T: Serialize>(p: &Path, v: &T) -> Result<()> {
    vault::atomic(p, &vault::protect(true, &serde_json::to_vec(v)?)?, true)
}
pub fn read<T: serde::de::DeserializeOwned>(p: &Path) -> Result<T> {
    Ok(serde_json::from_slice(&vault::protect(
        false,
        &vault::read(p, 65536)?,
    )?)?)
}
#[derive(Serialize, Deserialize)]
struct Port {
    port: u16,
    key: [u8; 32],
    id: String,
}
fn mac(p: &Port, nonce: &[u8], label: &[u8], bytes: &[u8]) -> Auth {
    let mut h = Auth::new_from_slice(&p.key).unwrap();
    h.update(p.id.as_bytes());
    h.update(nonce);
    h.update(label);
    h.update(bytes);
    h
}
async fn put(s: &mut TcpStream, p: &Port, n: &[u8], label: &[u8], payload: &Value) -> Result<()> {
    let b = serde_json::to_vec(payload)?;
    ensure!(b.len() <= 16384);
    s.write_u32(b.len() as u32).await?;
    s.write_all(&b).await?;
    s.write_all(&mac(p, n, label, &b).finalize().into_bytes())
        .await?;
    Ok(())
}
async fn get(s: &mut TcpStream, p: &Port, n: &[u8], label: &[u8]) -> Result<Value> {
    let len = s.read_u32().await? as usize;
    ensure!(len <= 16384);
    let mut b = vec![0; len];
    let mut signature = [0u8; 32];
    s.read_exact(&mut b).await?;
    s.read_exact(&mut signature).await?;
    mac(p, n, label, &b)
        .verify_slice(&signature)
        .map_err(|_| anyhow::anyhow!("invalid local response"))?;
    Ok(serde_json::from_slice(&b)?)
}
pub async fn ask(dir: &Path, action: &str) -> Result<Value> {
    let port: Port = read(&dir.join("control.sealed"))?;
    timeout(Duration::from_secs(4), async {
        let mut s = TcpStream::connect(("127.0.0.1", port.port)).await?;
        let mut nonce = [0; 64];
        nonce[..32].copy_from_slice(&rand::random::<[u8; 32]>());
        s.write_all(&nonce[..32]).await?;
        s.read_exact(&mut nonce[32..]).await?;
        ensure!(get(&mut s, &port, &nonce, b"server").await? == true);
        put(&mut s, &port, &nonce, b"action", &json!(action)).await?;
        get(&mut s, &port, &nonce, b"result").await
    })
    .await?
}
pub struct Request {
    pub action: String,
    pub answer: oneshot::Sender<Value>,
}
async fn serve(mut s: TcpStream, p: Arc<Port>, tx: mpsc::Sender<Request>) -> Result<()> {
    let mut nonce = [0; 64];
    s.read_exact(&mut nonce[..32]).await?;
    nonce[32..].copy_from_slice(&rand::random::<[u8; 32]>());
    s.write_all(&nonce[32..]).await?;
    put(&mut s, &p, &nonce, b"server", &json!(true)).await?;
    let v = get(&mut s, &p, &nonce, b"action").await?;
    let action = v.as_str().unwrap_or_default();
    ensure!(matches!(action, "status" | "stop" | "pending"));
    let (answer, rx) = oneshot::channel();
    tx.send(Request {
        action: action.into(),
        answer,
    })
    .await
    .map_err(|_| anyhow::anyhow!("worker offline"))?;
    put(&mut s, &p, &nonce, b"result", &rx.await?).await?;
    Ok(())
}
pub async fn listen(dir: &Path, stop: CancellationToken) -> Result<mpsc::Receiver<Request>> {
    let socket = TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = Arc::new(Port {
        port: socket.local_addr()?.port(),
        key: rand::random(),
        id: uid(),
    });
    save(&dir.join("control.sealed"), &*port)?;
    let (tx, rx) = mpsc::channel(16);
    tokio::spawn(async move {
        let permits = Arc::new(tokio::sync::Semaphore::new(16));
        loop {
            tokio::select! {
             _=stop.cancelled()=>return,
             next=socket.accept()=>{
              let Ok((stream,_))=next else{return};
              if let Ok(permit)=permits.clone().try_acquire_owned(){
                let (tx,p)=(tx.clone(),port.clone());
                tokio::spawn(async move{let _permit=permit;let _=timeout(Duration::from_secs(4),serve(stream,p,tx)).await;});
              }
             }
            }
        }
    });
    Ok(rx)
}
#[test]
fn lock_is_authoritative() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let guard = lock(dir.path(), "worker.lock")?.unwrap();
    assert!(live(dir.path())?);
    drop(guard);
    assert!(!live(dir.path())?);
    Ok(())
}

#[tokio::test]
async fn contention_is_bounded_and_a_reservation_is_not_a_worker() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let dir = dunce::canonicalize(tmp.path())?.join("device");
    vault::private(&dir, true)?;
    let reservation = acquire(&dir, "worker.lock", 0).await?;
    assert!(acquire(&dir, "worker.lock", 0).await.is_err());
    assert_eq!(crate::manager::status(&dir).await?["running"], false);
    let release = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        drop(reservation);
    });
    let _next = acquire(&dir, "worker.lock", 2).await?;
    release.await?;
    Ok(())
}
