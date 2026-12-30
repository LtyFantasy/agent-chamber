//! =============================================================================
//! AGENT-CODE-HOOK | 修改本文件前必读
//! =============================================================================
//! [功能概念] Windows 受管 Codex Desktop Bridge
//! [代码职责] 独立守护用户入口、App Server 与经过验证的桌面连接。
//! [权威文档] Agent Chamber DocSpace plans/remote-harness-sessions-prototype.md、§12.46
//!   §12.21、§12.24、§12.27、§12.29、§12.33。
//! [关键不变量] CLI / 外部 WS 不经此处。令牌只留内存和 DPAPI 管道。
//!   不重放控制，旧引擎确认退出后才允许新引擎恢复订阅。
//! [修改检查]
//!   □ 已读 [权威文档]，确认修改符合设计意图
//!   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
//!   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
//!   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
//! =============================================================================
use crate::adapter::Endpoint;
use anyhow::Result;
use serde_json::{json, Value};
use std::path::Path;
use tokio_util::sync::CancellationToken;

#[cfg(windows)]
mod control;
#[cfg(windows)]
mod engine;
#[cfg(windows)]
mod hub;
#[cfg(windows)]
mod relay;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use control::{run, shutdown, status, Client};
#[cfg(windows)]
pub(crate) use windows::{automatic_desktop, verify_pipe};

#[cfg(not(windows))]
pub use unsupported::*;
#[cfg(not(windows))]
mod unsupported {
    use super::*;
    #[derive(Clone)]
    pub struct Client;
    pub async fn shutdown(_dir: &Path) -> Result<()> {
        Ok(())
    }
    impl Client {
        pub async fn connect(_dir: &Path, _home: &Path, _once: bool) -> Result<Client> {
            anyhow::bail!("Codex Desktop requires Windows")
        }
        pub fn endpoint(&self) -> Option<Endpoint> {
            None
        }
        pub async fn wake(&self) -> Option<Endpoint> {
            None
        }
        pub async fn retire(&self) -> bool {
            false
        }
        pub fn status(&self) -> Value {
            json!({"running":false})
        }
        pub async fn shutdown(&self) -> Result<()> {
            Ok(())
        }
    }
    pub async fn run(_dir: &Path, _id: &str, _cancel: CancellationToken) -> Result<()> {
        anyhow::bail!("Codex Desktop requires Windows")
    }
    pub async fn status(_dir: &Path) -> Result<Value> {
        Ok(json!({"running":false}))
    }
}

#[cfg(windows)]
mod shared {
    pub(super) use super::*;
    pub(super) use crate::{adapter::uid, vault};
    pub(super) use anyhow::{ensure, Context};
    pub(super) use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    pub(super) use futures_util::{SinkExt, StreamExt};
    pub(super) use serde::{Deserialize, Serialize};
    pub(super) use sha2::{Digest, Sha256};
    pub(super) use std::{
        collections::{HashMap, HashSet},
        path::PathBuf,
        process::Stdio,
        sync::{
            atomic::{AtomicBool, AtomicU64, Ordering},
            Arc, Mutex,
        },
        time::Duration,
    };
    pub(super) use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
        process::{Child, Command},
        sync::{mpsc, oneshot},
        time::{sleep, timeout, Instant},
    };
    pub(super) use tokio_tungstenite::{tungstenite::Message, WebSocketStream};
    pub(super) type Socket = WebSocketStream<TcpStream>;
    pub(super) fn ws_limits() -> tokio_tungstenite::tungstenite::protocol::WebSocketConfig {
        tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
            .max_message_size(Some(128 << 20))
            .max_frame_size(Some(128 << 20))
    }
    pub(super) const LOOPBACK: &str = "127.0.0.1";
    pub(super) fn random<const N: usize>() -> String
    where
        rand::distributions::Standard: rand::distributions::Distribution<[u8; N]>,
    {
        URL_SAFE_NO_PAD.encode(rand::random::<[u8; N]>())
    }
}
