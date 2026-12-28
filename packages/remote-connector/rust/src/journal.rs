//! AGENT-CODE-HOOK | Remote Harness §6.1, §12.10, §12.18.
//! Only one process may use a device stream. An absent journal is never
//! re-created for an existing binding. The write-ahead claim survives a crash.
use crate::{adapter::Grant, wire};
use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use anyhow::{bail, ensure, Result};
use chrono::Utc;
use hmac::{Hmac, Mac};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;

pub struct Journal {
    db: Connection,
    key: [u8; 32],
    cipher: Aes256Gcm,
    pub stream: String,
    pub high: u64,
    pub acked: u64,
    bytes: u64,
}
pub struct Receipt {
    pub value: Value,
    pub scope: Value,
    pub after: u64,
}
const LIMIT: u64 = 256 * 1024 * 1024;

/// A native record may exceed both the per-message limit and the frame limit.
/// Keep pieces contiguous in the same transaction. Do not split a UTF-8 scalar,
/// mint extra timeline identities, or publish a terminal outcome before its text.
fn split_update(mut update: Value) -> Vec<Value> {
    const UNITS: usize = 32768;
    let long = |m: &Value| {
        m["text"]
            .as_str()
            .is_some_and(|s| s.len() > UNITS && s.encode_utf16().count() > UNITS)
    };
    if !update["messages"]
        .as_array()
        .is_some_and(|rows| rows.iter().any(long))
    {
        return vec![update];
    }
    let mut frames = Vec::new();
    let rows = update["messages"].take();
    for row in rows.as_array().into_iter().flatten() {
        if !long(row) {
            frames.push(json!({"session":update["session"],"messages":[row]}));
            continue;
        }
        let text = row["text"].as_str().unwrap();
        let revision = uuid::Uuid::new_v4().to_string();
        let mut part = row.clone();
        let mut start = 0;
        let mut units = 0;
        for (end, len) in text
            .char_indices()
            .map(|(i, c)| (i, c.len_utf16()))
            .chain([(text.len(), 0)])
        {
            let last = end == text.len();
            if last || units + len > UNITS {
                part["text"] = json!(&text[start..end]);
                part["textPart"] = json!({"revision":revision, "offset":start, "final":last});
                frames.push(json!({"session":update["session"],"messages":[part]}));
                start = end;
                units = 0;
            }
            units += len;
        }
    }
    if let Some(tail) = frames.last_mut() {
        update["messages"] = tail["messages"].take();
        *tail = update;
    }
    frames
}

impl Journal {
    pub fn open(path: &Path, stream: &str, key: [u8; 32], create: bool) -> Result<Self> {
        uuid::Uuid::parse_str(stream)?;
        if create {
            let mut opts = std::fs::OpenOptions::new();
            opts.create_new(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            opts.open(path)?;
        }
        ensure!(
            path.symlink_metadata()?.is_file(),
            "unavailable device journal"
        );
        let db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_NOFOLLOW
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        db.busy_timeout(std::time::Duration::ZERO)?;
        db.execute_batch(
            "PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
     PRAGMA secure_delete=ON; PRAGMA max_page_count=81920; BEGIN EXCLUSIVE;",
        )?;
        if create {
            db.execute_batch("CREATE TABLE stream(id TEXT PRIMARY KEY, seq INTEGER NOT NULL, ack INTEGER NOT NULL, bytes INTEGER NOT NULL);
       CREATE TABLE outbox(seq INTEGER PRIMARY KEY, frame BLOB NOT NULL);
       CREATE TABLE commands(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, scope BLOB NOT NULL, receipt BLOB, barrier INTEGER NOT NULL DEFAULT 0, completed INTEGER);
       CREATE INDEX results ON commands(completed);
       CREATE TABLE grants(id TEXT PRIMARY KEY, grant BLOB NOT NULL);
       CREATE TABLE cache(id TEXT PRIMARY KEY, value BLOB NOT NULL);")?;
            db.execute("INSERT INTO stream VALUES (?,0,0,0)", [stream])?;
        }
        let (high, acked, bytes): (u64, u64, u64) = db.query_row(
            "SELECT seq,ack,bytes FROM stream WHERE id=?",
            [stream],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let mut j = Self {
            db,
            key,
            cipher: Aes256Gcm::new((&key).into()),
            stream: stream.into(),
            high,
            acked,
            bytes,
        };
        if create {
            j.save("device.stream", &json!(stream))?
        }
        ensure!(
            j.load("device.stream")? == Some(json!(stream)),
            "incorrect journal key"
        );
        j.db.execute(
            "UPDATE commands SET completed=? WHERE receipt IS NULL AND completed IS NULL",
            [Utc::now().timestamp_millis()],
        )?;
        j.db.execute_batch("COMMIT;")?;
        Ok(j)
    }
    fn index(&self, key: &str) -> String {
        let mut h = <Hmac<sha2::Sha256> as Mac>::new_from_slice(&self.key).unwrap();
        h.update(key.as_bytes());
        hex::encode(h.finalize().into_bytes())
    }
    fn seal(&self, name: &str, bytes: &[u8]) -> Result<Vec<u8>> {
        let nonce = rand::random::<[u8; 12]>();
        let data = self
            .cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: bytes,
                    aad: name.as_bytes(),
                },
            )
            .map_err(|_| anyhow::anyhow!("journal encryption"))?;
        Ok([&nonce[..], data.as_slice()].concat())
    }
    fn read(&self, name: &str, bytes: Vec<u8>) -> Result<Value> {
        ensure!(bytes.len() >= 28, "short record");
        let data = self
            .cipher
            .decrypt(
                Nonce::from_slice(&bytes[..12]),
                Payload {
                    msg: &bytes[12..],
                    aad: name.as_bytes(),
                },
            )
            .map_err(|_| anyhow::anyhow!("journal integrity"))?;
        Ok(serde_json::from_slice(&data)?)
    }
    pub fn save(&mut self, key: &str, value: &Value) -> Result<()> {
        let id = self.index(key);
        if value.is_null() {
            self.db.execute("DELETE FROM cache WHERE id=?", [id])?;
        } else {
            self.db.execute(
                "INSERT OR REPLACE INTO cache VALUES (?,?)",
                params![id, self.seal(&id, &serde_json::to_vec(value)?)?],
            )?;
        }
        Ok(())
    }
    pub fn load(&self, key: &str) -> Result<Option<Value>> {
        let id = self.index(key);
        self.db
            .query_row("SELECT value FROM cache WHERE id=?", [&id], |r| r.get(0))
            .optional()?
            .map(|bytes| self.read(&id, bytes))
            .transpose()
    }
    pub fn remember(&mut self, g: &Grant) -> Result<()> {
        let id = g.view["workspaceId"].as_str().unwrap();
        self.db.execute(
            "INSERT INTO grants VALUES (?,?)",
            params![
                id,
                self.seal(&format!("grant.{id}"), &serde_json::to_vec(g)?)?
            ],
        )?;
        Ok(())
    }
    pub fn grants(&self) -> Result<Vec<Grant>> {
        let mut query = self
            .db
            .prepare("SELECT id,grant FROM grants ORDER BY rowid")?;
        let mut rows = query.query([])?;
        let mut result = Vec::new();
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            result.push(serde_json::from_value(
                self.read(&format!("grant.{id}"), r.get(1)?)?,
            )?)
        }
        Ok(result)
    }
    pub fn full(&self) -> bool {
        self.bytes >= LIMIT
    }
    pub fn enqueue(&mut self, u: Value) -> Result<u64> {
        ensure!(!self.full(), "outbox full");
        let mut seq = self.high;
        let mut total = self.bytes;
        let mut packets = Vec::new();
        for update in split_update(u) {
            seq += 1;
            let frame = wire::encode(
                &json!({"type":"update","streamId":self.stream,"seq":seq,"update":update}),
            )?;
            let bytes = self.seal(&format!("frame.{seq}"), &frame)?;
            total += bytes.len() as u64;
            ensure!(total <= LIMIT, "outbox full");
            packets.push((seq, bytes));
        }
        let tx = self.db.transaction()?;
        for (n, bytes) in packets {
            tx.execute("INSERT INTO outbox VALUES (?,?)", params![n, bytes])?;
        }
        tx.execute("UPDATE stream SET seq=?,bytes=?", params![seq, total])?;
        tx.commit()?;
        self.high = seq;
        self.bytes = total;
        Ok(seq)
    }
    pub fn get(&self, seq: u64) -> Result<Value> {
        self.read(
            &format!("frame.{seq}"),
            self.db
                .query_row("SELECT frame FROM outbox WHERE seq=?", [seq], |r| r.get(0))?,
        )
    }
    pub fn ack(&mut self, seq: u64) -> Result<()> {
        ensure!(seq <= self.high, "ack exceeds high water");
        if seq <= self.acked {
            return Ok(());
        }
        let tx = self.db.transaction()?;
        let size: u64 = tx.query_row(
            "SELECT coalesce(sum(length(frame)),0) FROM outbox WHERE seq<=?",
            [seq],
            |r| r.get(0),
        )?;
        let bytes = self
            .bytes
            .checked_sub(size)
            .ok_or_else(|| anyhow::anyhow!("outbox corrupt"))?;
        tx.execute("UPDATE stream SET ack=?,bytes=?", params![seq, bytes])?;
        ensure!(
            tx.execute("DELETE FROM outbox WHERE seq<=?", [seq])? as u64 == seq - self.acked,
            "missing frame"
        );
        tx.commit()?;
        self.bytes = bytes;
        self.acked = seq;
        Ok(())
    }
    /// Only a new claim returns None. A repeated ID with different arguments
    /// cannot disclose the original receipt, even if its new grant is valid.
    pub fn claim(&mut self, c: &Value, scope: &Value) -> Result<Option<Receipt>> {
        let id = c["commandId"].as_str().unwrap();
        // Keep the exact pre-RH-37 fingerprint for all unmarked commands.
        let mut parts = vec![&c["action"], &c["target"], &c["notification"]];
        if let Some(wake) = c.get("idleWake") {
            parts.push(wake);
        }
        let fingerprint = self.index(&serde_json::to_string(&parts)?);
        let view =
            json!({"installationId":scope["installationId"],"workspaceId":scope["workspaceId"]});
        if self.db.execute(
            "INSERT OR IGNORE INTO commands(id,fingerprint,scope) VALUES (?,?,?)",
            params![
                id,
                fingerprint,
                self.seal(&format!("scope.{id}"), &serde_json::to_vec(&view)?)?
            ],
        )? > 0
        {
            return Ok(None);
        }
        let (prior, receipt, after): (String, Option<Vec<u8>>, u64) = self.db.query_row(
            "SELECT fingerprint,receipt,barrier FROM commands WHERE id=?",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        if prior != fingerprint {
            return Ok(Some(Receipt {
                value: json!({"state":"rejected","commandId":id,"reason":"workspace"}),
                scope: view,
                after: 0,
            }));
        }
        let value = match receipt {
            Some(b) => self.read(&format!("receipt.{id}"), b)?,
            None => json!({"commandId":id,"state":"unknown"}),
        };
        Ok(Some(Receipt {
            value,
            scope: view,
            after,
        }))
    }
    pub fn finish(&mut self, value: &Value, barrier: bool) -> Result<u64> {
        let id = value["commandId"].as_str().unwrap();
        let after = if barrier || !value["created"].is_null() {
            self.high
        } else {
            0
        };
        wire::encode(&json!({"type":"receipt","receipt":value}))?;
        if self.db.execute(
            "UPDATE commands SET receipt=?,barrier=?,completed=? WHERE id=? AND receipt IS NULL",
            params![
                self.seal(&format!("receipt.{id}"), &serde_json::to_vec(value)?)?,
                after,
                Utc::now().timestamp_millis(),
                id
            ],
        )? != 1
        {
            bail!("claim not pending")
        }
        Ok(after)
    }
    pub fn recent(&self) -> Result<Vec<Receipt>> {
        let mut q = self.db.prepare(
            "SELECT id,receipt,scope FROM commands WHERE completed>=? ORDER BY completed",
        )?;
        let mut rows = q.query([Utc::now().timestamp_millis() - 86400000])?;
        let mut out = Vec::new();
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            let value = match r.get::<_, Option<Vec<u8>>>(1)? {
                Some(b) => self.read(&format!("receipt.{id}"), b)?,
                None => json!({"commandId":id,"state":"unknown"}),
            };
            out.push(Receipt {
                value,
                scope: self.read(&format!("scope.{id}"), r.get(2)?)?,
                after: self.high,
            });
        }
        Ok(out)
    }
}
impl Drop for Journal {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.key.zeroize();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::uid;
    #[test]
    fn text_fragments_preserve_utf8_identity_and_order() {
        let long = format!("{}🌍{}", "x".repeat(32767), "工具\n".repeat(18000));
        let update = json!({"session":{"runtimeId":"a"},"messages":[
            {"messageId":"first","text":"one"},
            {"messageId":"tool","role":"tool","text":long,
             "at":"2026-12-01T12:00:00.100Z","historyOrderAt":"2026-12-01T12:00:00.099Z"},
            {"messageId":"last","text":"end"}],"turnOutcomes":[{"status":"completed"}]});
        let pages = split_update(update);
        assert!(pages.len() > 3);
        assert_eq!(pages[0]["messages"][0]["text"], "one");
        assert_eq!(
            pages.last().unwrap()["turnOutcomes"][0]["status"],
            "completed"
        );
        let mut value = String::new();
        for (index, page) in pages.iter().enumerate().skip(1).take(pages.len() - 2) {
            let row = &page["messages"][0];
            assert!(page.get("turnOutcomes").is_none());
            assert_eq!(row["messageId"], "tool");
            assert_eq!(row["at"], "2026-12-01T12:00:00.100Z");
            assert_eq!(row["historyOrderAt"], "2026-12-01T12:00:00.099Z");
            assert_eq!(row["textPart"]["offset"], value.len());
            assert_eq!(row["textPart"]["final"], index == pages.len() - 2);
            assert_eq!(
                row["textPart"]["revision"],
                pages[1]["messages"][0]["textPart"]["revision"]
            );
            let s = row["text"].as_str().unwrap();
            assert!(s.encode_utf16().count() <= 32768);
            value.push_str(s);
        }
        assert_eq!(value, long);
    }
    #[test]
    fn crash_recovery_and_scope() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = dunce::canonicalize(dir.path())?.join("journal.db");
        let id = uid();
        let mut j = Journal::open(&db, &id, [5; 32], true)?;
        ensure!(Journal::open(&db, &id, [5; 32], false).is_err());
        let mut cmd = json!({"commandId":uid(),"target":{"workspaceId":"test","installationId":"one"},"action":{"kind":"send","text":"private string"}});
        let scope = cmd["target"].clone();
        j.save("private key", &json!("private value"))?;
        assert!(j.claim(&cmd, &scope)?.is_none());
        drop(j);
        assert!(Journal::open(&db, &id, [0; 32], false).is_err());
        assert!(!String::from_utf8_lossy(&std::fs::read(&db)?).contains("private"));
        let mut j = Journal::open(&db, &id, [5; 32], false)?;
        assert_eq!(j.recent()?[0].value["state"], "unknown");
        assert_eq!(j.claim(&cmd, &scope)?.unwrap().value["state"], "unknown");
        let mut wake = cmd.clone();
        wake["idleWake"] = json!(true);
        assert_eq!(j.claim(&wake, &scope)?.unwrap().value["state"], "rejected");
        cmd["target"]["installationId"] = json!("two");
        assert_eq!(
            j.claim(&cmd, &cmd["target"])?.unwrap().value["state"],
            "rejected"
        );
        assert!(j.ack(1).is_err());
        Ok(())
    }
}
