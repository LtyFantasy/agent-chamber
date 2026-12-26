//! AGENT-CODE-HOOK | Remote Harness §3.6, §6.1.
//! Large payloads are separate from the ordered websocket. Images wait for
//! the placeholder ACK, and user file downloads require a live command.
use crate::{common::ATTACHMENT_LIMIT, device::Device, journal::Journal, pair, wire};
use anyhow::{ensure, Result};
use reqwest::{
    multipart::{Form, Part},
    Client,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};

pub fn same(a: &Value, b: &Value) -> bool {
    ["installationId", "workspaceId", "nativeId", "runtimeId"]
        .iter()
        .all(|&k| a[k].is_string() && a[k] == b[k])
}
#[derive(Clone)]
pub struct Image {
    pub target: Value,
    pub id: String,
    pub name: String,
    pub mime: String,
    pub bytes: Arc<Vec<u8>>,
    pub seq: Option<u64>,
    session: Value,
    message: Value,
}
#[derive(Default)]
pub struct Relay {
    jobs: BTreeMap<String, Image>,
    bytes: usize,
}
impl Relay {
    pub fn idle(&self) -> bool {
        self.jobs.is_empty()
    }
    pub fn add(
        &mut self,
        t: Value,
        id: String,
        name: String,
        mime: String,
        bytes: Vec<u8>,
    ) -> Result<()> {
        if let Some(job) = self.jobs.get(&id) {
            ensure!(same(&job.target, &t) && *job.bytes == bytes, "image reuse");
            return Ok(());
        }
        ensure!(
            bytes.len() <= ATTACHMENT_LIMIT
                && self.jobs.len() < 128
                && self.bytes + bytes.len() <= 128 * 1024 * 1024,
            "image queue full"
        );
        self.bytes += bytes.len();
        self.jobs.insert(
            id.clone(),
            Image {
                target: t,
                id,
                name,
                mime,
                bytes: Arc::new(bytes),
                seq: None,
                session: Value::Null,
                message: Value::Null,
            },
        );
        Ok(())
    }
    pub fn remove(&mut self, id: &str) -> Option<Image> {
        let old = self.jobs.remove(id)?;
        self.bytes -= old.bytes.len();
        Some(old)
    }
    pub fn next(&self, acked: u64) -> Option<Image> {
        self.jobs
            .values()
            .find(|i| i.seq.is_some_and(|s| s <= acked))
            .cloned()
    }
    pub fn committed(&mut self, u: &Value, seq: u64) {
        let s = &u["session"];
        self.jobs.retain(|_, job| {
            if !same(&job.target, s) {
                if ["installationId", "workspaceId", "nativeId"]
                    .iter()
                    .all(|&k| job.target[k] == s[k])
                {
                    self.bytes -= job.bytes.len();
                    return false;
                }
                return true;
            }
            job.session = s.clone();
            for m in u["messages"].as_array().into_iter().flatten() {
                if let Some(a) = m["attachments"]
                    .as_array()
                    .and_then(|v| v.iter().find(|a| a["id"] == job.id))
                {
                    if a["status"] != "pending" {
                        self.bytes -= job.bytes.len();
                        return false;
                    }
                    job.message = m.clone();
                    job.seq.get_or_insert(seq);
                } else if !job.message.is_null() && job.message["messageId"] == m["messageId"] {
                    self.bytes -= job.bytes.len();
                    return false;
                }
            }
            true
        });
    }
    /// Replace the attachment on the latest version of its message. Never
    /// restore an earlier turn, approval, or Goal after an async upload.
    pub fn finish(&mut self, j: &mut Journal, image: &Image, receipt: Option<Value>) -> Result<()> {
        if !self
            .jobs
            .get(&image.id)
            .is_some_and(|job| Arc::ptr_eq(&job.bytes, &image.bytes))
        {
            return Ok(());
        }
        let job = self.jobs.get(&image.id).unwrap();
        let mut message = job.message.clone();
        if let Some(parts) = message.get_mut("attachments").and_then(Value::as_array_mut) {
            for a in parts {
                if a["id"] == job.id {
                    if let Some(ref p) = receipt {
                        j.save(&format!("media.{}", job.id), p)?;
                        *a = p.clone()
                    } else {
                        a["status"] = json!("unavailable")
                    }
                }
            }
        }
        let update = json!({"session":job.session,"messages":[message]});
        let seq = j.enqueue(update.clone())?;
        self.committed(&update, seq);
        self.remove(&image.id);
        Ok(())
    }
}
fn base(d: &Device) -> String {
    format!("{}/api/v1/remote/device/attachments", d.server)
}
pub async fn download(http: &Client, d: &Device, command: &str, a: &Value) -> Result<Vec<u8>> {
    wire::validate("attachment", a)?;
    let id = a["id"].as_str().unwrap();
    let r = http
        .get(format!("{}/{id}/content", base(d)))
        .query(&[("commandId", command)])
        .bearer_auth(&d.token)
        .send()
        .await?;
    let bytes = pair::body(r, ATTACHMENT_LIMIT).await?;
    ensure!(
        a["size"].as_u64().is_none_or(|n| n == bytes.len() as u64),
        "incomplete download"
    );
    Ok(bytes)
}
pub async fn upload(
    http: &Client,
    d: &Device,
    t: &Value,
    id: &str,
    name: &str,
    mime: &str,
    bytes: Vec<u8>,
) -> Result<Value> {
    let len = bytes.len();
    ensure!(len <= ATTACHMENT_LIMIT, "file too large");
    let part = Part::bytes(bytes)
        .file_name(name.to_owned())
        .mime_str(mime)?;
    let form = Form::new()
        .text("target", t.to_string())
        .text("attachmentId", id.to_owned())
        .part("file", part);
    let r = http
        .post(base(d))
        .bearer_auth(&d.token)
        .multipart(form)
        .send()
        .await?
        .error_for_status()?;
    let v: Value = serde_json::from_slice(&pair::body(r, 65536).await?)?;
    let data = &v["data"];
    wire::validate("attachment", data)?;
    ensure!(
        data["id"] == id && data["size"].as_u64().is_none_or(|n| n == len as u64),
        "mismatched upload receipt"
    );
    Ok(data.clone())
}
