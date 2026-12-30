//! =============================================================================
//! AGENT-CODE-HOOK | 修改本文件前必读
//! =============================================================================
//! [功能概念] RH-64、RH-73 · Antigravity Desktop 普通项目空建
//! [代码职责] 仅由 App 启动的 Sidecar 调用本机 ConversationService。
//! [权威文档] Agent Chamber plans/remote-harness-sessions-prototype.md §12.45–47
//! [关键不变量] 仅在已核实的默认环境中按原生项目 ID 空建一次，凭回执按 ID 回读。
//!   首问独立提交。禁止代理、重定向、重试或把调用上下文交给 Connector。
//! [关联代码] antigravity/sidecar.rs、index.rs、input.rs
//! [修改检查]
//!   □ 已读 [权威文档]，确认修改符合设计意图
//!   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
//!   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
//!   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
//! =============================================================================
use super::{index::valid_id, MODEL};
use anyhow::{ensure, Context, Result};
use chrono::DateTime;
use reqwest::{header::HeaderValue, redirect::Policy, Client, StatusCode};
use serde_json::{json, Value};
use std::{net::SocketAddr, time::Duration};
use zeroize::Zeroizing;

/// Parse the App's host:port without DNS, URL authority syntax or a fallback host.
fn local_address(raw: &str) -> Option<SocketAddr> {
    let address = if let Some(port) = raw.strip_prefix("localhost:") {
        format!("127.0.0.1:{port}").parse::<SocketAddr>().ok()?
    } else {
        raw.parse::<SocketAddr>().ok()?
    };
    (address.ip().is_loopback()
        && address.port() != 0
        && !matches!(address, SocketAddr::V6(v6) if v6.scope_id() != 0))
    .then_some(address)
}

/// A different environment may run in a remote workspace. The tested local
/// Desktop version leaves this field empty in both metadata representations.
pub(super) fn default_environment(metadata: &Value) -> bool {
    metadata["environmentId"].is_null() || metadata["environmentId"] == ""
}

/// The timestamp joins the immutable Create and Get receipts across restarts.
/// Never take a last-modified time, summary or newest list entry in its place.
fn created_at<'a>(conversation: &'a Value, id: &str, project: &str) -> Result<&'a str> {
    let metadata = &conversation["metadata"];
    ensure!(
        conversation["id"] == id
            && metadata["rootConversationId"] == id
            && metadata["projectId"] == project
            && default_environment(metadata)
            && ["parentConversationId", "sourceMetadata", "subagentSpec"]
                .iter()
                .all(|k| metadata[*k].is_null() || metadata[*k] == "")
            && conversation["annotations"]
                .get("archived")
                .is_none_or(|v| v == false),
        "different Antigravity root"
    );
    let created = metadata["createTime"]
        .as_str()
        .context("missing creation time")?;
    ensure!(
        DateTime::parse_from_rfc3339(created).is_ok(),
        "invalid creation time"
    );
    Ok(created)
}

fn verify_get(response: &Value, id: &str, project: &str, empty: Option<&str>) -> Result<()> {
    // Desktop returns a Conversation directly or in a single Connect envelope.
    let conversation = response.get("conversation").unwrap_or(response);
    let created = created_at(conversation, id, project)?;
    if let Some(expected) = empty {
        ensure!(
            created == expected && conversation["state"]["runState"] == "RUN_STATE_IDLE",
            "different or active Antigravity root"
        );
    }
    Ok(())
}

fn receipt<'a>(response: &'a Value, sample: &str, project: &str) -> Result<(&'a str, &'a str)> {
    let conversation = &response["conversation"];
    let id = conversation["id"]
        .as_str()
        .context("missing created root")?;
    ensure!(valid_id(id) && id != sample, "invalid created root");
    Ok((id, created_at(conversation, id, project)?))
}

/// Omit prompt entirely. There is no message, permission override, model
/// fallback or alternative destination in this request.
fn request(project: &str) -> Value {
    json!({"projectId": project, "model": MODEL})
}

#[derive(Clone)]
pub(super) struct Service {
    address: SocketAddr,
    client: Client,
    csrf: HeaderValue,
}

impl Service {
    /// Only the App-launched Sidecar may initialize this local client. Nothing
    /// from the pipe, a project, or the paired device selects these values.
    pub(super) fn from_app() -> Option<Self> {
        let raw = Zeroizing::new(std::env::var("ANTIGRAVITY_CSRF_TOKEN").ok()?);
        Self::local(&std::env::var("ANTIGRAVITY_LS_ADDRESS").ok()?, &raw)
    }

    fn local(address: &str, raw: &str) -> Option<Self> {
        let address = local_address(address)?;
        if raw.is_empty() || raw.len() > 4096 || !raw.bytes().all(|b| b.is_ascii_graphic()) {
            return None;
        }
        let mut csrf = HeaderValue::from_bytes(raw.as_bytes()).ok()?;
        csrf.set_sensitive(true);
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .retry(reqwest::retry::never())
            .http1_only()
            .pool_max_idle_per_host(0)
            .timeout(Duration::from_secs(4))
            .build()
            .ok()?;
        Some(Self {
            address,
            client,
            csrf,
        })
    }

    /// Only the two fixed methods below are used. Never surface a raw transport
    /// error, request body or native response to the pipe or application logs.
    async fn post(&self, method: &str, body: Value) -> Result<Value> {
        let mut response = self
            .client
            .post(format!(
                "http://{}/product.v1.ConversationService/{method}",
                self.address
            ))
            .header("connect-protocol-version", "1")
            .header("x-antigravity-csrf-token", self.csrf.clone())
            .json(&body)
            .send()
            .await
            .ok()
            .context("Antigravity service unavailable")?;
        ensure!(
            response.status() == StatusCode::OK,
            "Antigravity request failed"
        );
        let mut bytes = Zeroizing::new(Vec::new());
        while let Some(chunk) = response.chunk().await.ok().context("incomplete response")? {
            ensure!(
                bytes.len() + chunk.len() <= 1024 * 1024,
                "oversized response"
            );
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes)
            .ok()
            .context("invalid response")?;
        ensure!(value["error"].is_null(), "Antigravity service error");
        Ok(value)
    }

    /// The sample can be busy. An empty root must still be idle and have its
    /// original creation timestamp. The Connector separately verifies zero steps.
    pub(super) async fn verify(&self, id: &str, project: &str, empty: Option<&str>) -> Result<()> {
        let response = self
            .post("GetConversation", json!({"conversationId": id}))
            .await?;
        verify_get(&response, id, project, empty)
    }

    /// Called once after commit. Any failure now has an unknown outcome.
    pub(super) async fn create(&self, sample: &str, project: &str) -> Result<(String, String)> {
        ensure!(
            valid_id(sample) && valid_id(project),
            "invalid Antigravity sample"
        );
        let response = self.post("CreateConversation", request(project)).await?;
        let (id, created) = receipt(&response, sample, project)?;
        self.verify(id, project, Some(created)).await?;
        Ok((id.to_owned(), created.to_owned()))
    }
}

#[cfg(test)]
mod tests {
    use super::super::index::tests::{A, B};
    use super::*;

    const PROJECT: &str = "e3d61d5f-b00e-4cb4-8f58-df65eff24392";
    const CREATED: &str = "2026-12-29T09:00:23.123456700Z";

    fn conversation() -> Value {
        json!({
            "id": B,
            "metadata": {
                "projectId": PROJECT, "rootConversationId": B,
                "createTime": CREATED, "environmentId": "", "parentConversationId": ""
            },
            "state": {"runState": "RUN_STATE_IDLE"}
        })
    }

    #[test]
    fn only_the_apps_local_socket_is_accepted() {
        for valid in ["127.0.0.1:4321", "localhost:4321", "[::1]:4321"] {
            let address = local_address(valid).unwrap();
            assert!(address.ip().is_loopback());
            assert_eq!(address.port(), 4321);
        }
        for invalid in [
            "192.0.2.1:80",
            "0.0.0.0:80",
            "[::]:80",
            "127.0.0.1:0",
            "http://localhost:8080",
            "localhost.example:8080",
            "localhost:42/path",
            "127.0.0.1:443@example.org:80",
            "localhost:80?next=other",
            "localhost:65536",
        ] {
            assert!(local_address(invalid).is_none());
        }
        for invalid in ["", " ", "bad\r\nheader"] {
            assert!(Service::local("127.0.0.1:1234", invalid).is_none());
        }
    }

    #[test]
    fn only_create_receipts_for_a_new_ordinary_root_can_be_checked() -> Result<()> {
        let direct = conversation();
        let wrapped = json!({"conversation":direct});
        assert_eq!(receipt(&wrapped, A, PROJECT)?, (B, CREATED));
        assert!(receipt(&direct, A, PROJECT).is_err());
        assert!(receipt(&wrapped, B, PROJECT).is_err());
        for response in [&direct, &wrapped] {
            verify_get(response, B, PROJECT, Some(CREATED))?;
            assert!(verify_get(response, B, PROJECT, Some("2026-12-29T09:00:23Z")).is_err());
            assert!(verify_get(response, A, PROJECT, None).is_err());
        }
        for (field, value) in [
            ("environmentId", json!("other")),
            ("rootConversationId", json!(A)),
            ("projectId", json!(A)),
            ("parentConversationId", json!(A)),
            ("subagentSpec", json!({})),
            ("sourceMetadata", json!({"sidecar":true})),
            ("createTime", json!("yesterday")),
            ("createTime", Value::Null),
        ] {
            let mut altered = direct.clone();
            altered["metadata"][field] = value;
            assert!(verify_get(&altered, B, PROJECT, None).is_err());
            assert!(receipt(&json!({"conversation":altered}), A, PROJECT).is_err());
        }
        let mut busy = direct;
        busy["state"]["runState"] = json!("RUN_STATE_RUNNING");
        verify_get(&busy, B, PROJECT, None)?;
        assert!(verify_get(&busy, B, PROJECT, Some(CREATED)).is_err());
        busy["annotations"] = json!({"archived":true});
        assert!(verify_get(&busy, B, PROJECT, None).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn creation_is_empty_and_never_redirected_or_retried() -> Result<()> {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;
        for redirect in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let service = Service::local(&listener.local_addr()?.to_string(), "fixture").unwrap();
            let capture = async {
                let (mut io, _) = listener.accept().await?;
                let mut reader = BufReader::new(&mut io);
                let mut headers = String::new();
                while !headers.ends_with("\r\n\r\n") {
                    ensure!(reader.read_line(&mut headers).await? > 0, "short request");
                }
                assert!(headers.starts_with(
                    "POST /product.v1.ConversationService/CreateConversation HTTP/1.1\r\n"
                ));
                let headers = headers.to_ascii_lowercase();
                assert!(headers.contains("\r\nconnect-protocol-version: 1\r\n"));
                assert!(headers.contains("\r\nx-antigravity-csrf-token: fixture\r\n"));
                let size: usize = headers
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .context("missing request length")?
                    .parse()?;
                let mut body = vec![0; size];
                reader.read_exact(&mut body).await?;
                assert_eq!(
                    serde_json::from_slice::<Value>(&body)?,
                    json!({"projectId":PROJECT, "model":"gemini-helium-low"})
                );
                if redirect {
                    io.write_all(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /other\r\nContent-Length: 0\r\n\r\n").await?;
                }
                Ok::<_, anyhow::Error>(())
            };
            let (outcome, captured) = tokio::time::timeout(Duration::from_secs(6), async {
                tokio::join!(service.create(A, PROJECT), capture)
            })
            .await?;
            captured?;
            assert!(outcome.is_err());
            // Tokio hands back a nonblocking listener. A second request would
            // already be in the backlog once the client future has completed.
            assert_eq!(
                listener.into_std()?.accept().unwrap_err().kind(),
                std::io::ErrorKind::WouldBlock
            );
        }
        Ok(())
    }
}
