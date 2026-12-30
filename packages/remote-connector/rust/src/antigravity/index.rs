//! AGENT-CODE-HOOK | Remote Harness §2.3, §12.18, §12.29, §12.45–47, §12.49.
//! Discovery reads only the native index. A click must also
//! prove that the independently stored trajectory belongs to this project.
use crate::local_files::{sqlite_open, sqlite_version};
use anyhow::{bail, ensure, Context, Result};
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params_from_iter, Connection, Row};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};
use url::Url;
use uuid::Uuid;

const INDEX: &str = "conversation_summaries.db";
const TABLES: &[&str] = &["conversation_summaries", "conversation_parents"];
pub(super) const APP_DATA_DIR: &str = if cfg!(target_os = "linux") {
    "antigravity-cli"
} else {
    "antigravity"
};
// Every CLI workspace has this same project label. Only its verified directory
// and the grant identify the project. Never accept the label in a Desktop DB.
#[cfg(target_os = "linux")]
pub(super) const CLI_PROJECT: &str = "default-cli-project";
const NATIVE_SOURCE: i64 = if cfg!(target_os = "linux") { 17 } else { 1 };
const CREATED_SOURCE: i64 = if cfg!(target_os = "linux") { 17 } else { 19 };

#[derive(Clone, Debug)]
pub(super) struct Entry {
    pub id: String,
    pub title: String,
    pub project: String,
    pub cwd: PathBuf,
    pub updated: String,
    pub steps: u64,
}

/// Pin the DB, its containing directory and any live WAL across the read.
/// Only accept real tables, including when a DB has the expected filename.
fn checked<T>(
    path: &Path,
    tables: &[&str],
    mut read: impl FnMut(&Connection) -> Result<T>,
) -> Result<T> {
    let (mut version, mut url) = sqlite_version(path)?;
    let mut can_reopen = path.ends_with(INDEX);
    loop {
        let db = sqlite_open(&url)?;
        for &name in tables {
            let kind: String = db.query_row(
                "SELECT type FROM pragma_table_list WHERE schema='main' AND name=?1",
                [name],
                |row| row.get(0),
            )?;
            ensure!(kind == "table", "invalid Antigravity table");
        }
        let value = read(&db)?;
        let (next, next_url) = sqlite_version(path)?;
        if next == version {
            return Ok(value);
        }
        // Another conversation can advance the shared WAL. Discard this snapshot
        // and require one stable read from the same profile and main database.
        ensure!(
            can_reopen && version.only_wal_changed(&next),
            "Antigravity database changed"
        );
        can_reopen = false;
        version = next;
        url = next_url;
    }
}

pub(super) fn valid_id(s: &str) -> bool {
    s.len() == 36 && Uuid::parse_str(s).is_ok_and(|id| !id.is_nil() && id.to_string() == s)
}

/// Reject aliases before URL parsing normalizes dot segments and separators.
/// The caller resolves the resulting path against the current project grant.
pub(super) fn workspace(uri: &str) -> Result<PathBuf> {
    let raw = uri.strip_prefix("file:///").context("nonlocal workspace")?;
    ensure!(
        !raw.starts_with('/') && !raw.contains(['?', '#']),
        "invalid workspace URI"
    );
    for part in raw.strip_suffix('/').unwrap_or(raw).split('/') {
        let decoded = percent_encoding::percent_decode_str(part).decode_utf8()?;
        ensure!(
            !matches!(decoded.as_ref(), "" | "." | "..")
                && !decoded.contains(['/', '\\'])
                && !decoded.chars().any(char::is_control),
            "invalid workspace component"
        );
    }
    // Desktop writes both file:///d%3A/... and file:///d:/... for the same root.
    #[cfg(windows)]
    let normalized;
    #[cfg(windows)]
    let uri = {
        let (drive, tail) = raw.split_once('/').context("missing drive")?;
        let drive = percent_encoding::percent_decode_str(drive).decode_utf8()?;
        ensure!(
            drive.len() == 2 && drive.as_bytes()[0].is_ascii_alphabetic() && drive.ends_with(':'),
            "nonlocal drive"
        );
        normalized = format!("file:///{}/{tail}", drive.to_ascii_uppercase());
        normalized.as_str()
    };
    let path = Url::parse(uri)?
        .to_file_path()
        .map_err(|_| anyhow::anyhow!("invalid local path"))?;
    ensure!(
        path.is_absolute() && path.parent().is_some(),
        "root workspace"
    );
    Ok(path)
}

fn entry(row: &Row<'_>) -> Result<Entry> {
    let id: String = row.get(0)?;
    let project: String = row.get(1)?;
    ensure!(valid_id(&id), "invalid conversation identity");
    #[cfg(target_os = "linux")]
    ensure!(project == CLI_PROJECT, "invalid CLI project");
    #[cfg(not(target_os = "linux"))]
    ensure!(valid_id(&project), "invalid Desktop project");
    let [uri]: [String; 1] = serde_json::from_str(&row.get::<_, String>(2)?)?;
    let updated = DateTime::parse_from_str(&row.get::<_, String>(3)?, "%Y-%m-%d %H:%M:%S%.f%:z")?
        .with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    // SQLite's substr bounds Unicode scalars. The wire limit counts UTF-16.
    let mut title = row.get::<_, Option<String>>(4)?.unwrap_or_default();
    let mut units = 0;
    title.retain(|c| {
        units += c.len_utf16();
        units <= 512
    });
    Ok(Entry {
        id,
        project,
        cwd: workspace(&uri)?,
        updated,
        title,
        steps: row.get(5)?,
    })
}

fn summaries(db: &Connection, only: Option<&str>) -> Result<Vec<Entry>> {
    // Keep the indexed equality predicate for repeated single-session checks.
    // A parent may have children. Only exclude a conversation's own parent edges.
    let filter = if only.is_some() {
        "AND s.conversation_id=?1"
    } else {
        ""
    };
    let mut stmt = db.prepare(&format!(
        "SELECT s.conversation_id, s.project_id, s.workspace_uris, s.last_modified_time,
                substr(s.title,1,512), s.step_count
           FROM conversation_summaries AS s
          WHERE s.app_data_dir='{APP_DATA_DIR}' AND s.source='' AND s.killed=0
            AND s.parent_conversation_id='' AND s.nesting_depth=0
            AND s.battle_id='' AND s.winning_conversation_id=''
            AND length(s.workspace_uris)<=32768 {filter}
            AND NOT EXISTS (SELECT 1 FROM conversation_parents AS p
                             WHERE p.conversation_id=s.conversation_id)"
    ))?;
    let mut rows = stmt.query(params_from_iter(only))?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    while let Some(row) = rows.next()? {
        // One malformed or unsupported project must not hide unrelated sessions.
        let Ok(item) = entry(row) else { continue };
        ensure!(
            seen.insert(item.id.clone()),
            "duplicate Antigravity conversation"
        );
        out.push(item);
    }
    Ok(out)
}

pub(super) fn list(root: &Path) -> Result<Vec<Entry>> {
    // The first agy session in a fixed, authorized folder can create the
    // index. Existing but unreadable or invalid databases still fail below.
    #[cfg(target_os = "linux")]
    if root
        .join(INDEX)
        .symlink_metadata()
        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    {
        return Ok(Vec::new());
    }
    checked(&root.join(INDEX), TABLES, |db| summaries(db, None))
}

/// Read only this opened conversation. The native index may lead or lag the
/// transcript. An idle row alone never authorizes input.
pub(super) fn current(root: &Path, entry: &Entry) -> Result<(Entry, bool)> {
    checked(&root.join(INDEX), TABLES, |db| {
        let [row]: [Entry; 1] = summaries(db, Some(&entry.id))?
            .try_into()
            .map_err(|_| anyhow::anyhow!("missing conversation"))?;
        ensure!(
            row.project == entry.project && row.cwd == entry.cwd,
            "different project"
        );
        let idle = db.query_row(
            "SELECT status='CASCADE_RUN_STATUS_IDLE' AND not_fully_idle=0
               FROM conversation_summaries WHERE conversation_id=?1",
            [&entry.id],
            |r| r.get::<_, bool>(0),
        )?;
        Ok((row, idle))
    })
}

fn varint(data: &mut &[u8]) -> Result<u64> {
    let mut n = 0u64;
    for shift in (0..=63).step_by(7) {
        let (&byte, rest) = data.split_first().context("truncated protobuf")?;
        *data = rest;
        ensure!(shift < 63 || byte <= 1, "protobuf overflow");
        n |= u64::from(byte & 0x7f) << shift;
        if byte < 128 {
            return Ok(n);
        }
    }
    bail!("invalid protobuf")
}

/// Extract one length-delimited field from bounded trajectory metadata.
/// Unknown scalar fields may coexist, but duplicate claims are ambiguous.
fn field(mut data: &[u8], number: u64) -> Result<&[u8]> {
    let mut value = None;
    while !data.is_empty() {
        let tag = varint(&mut data)?;
        ensure!((8..=u32::MAX as u64).contains(&tag), "invalid protobuf tag");
        let size = match tag & 7 {
            0 => {
                varint(&mut data)?;
                0
            }
            1 => 8,
            2 => usize::try_from(varint(&mut data)?)?,
            5 => 4,
            _ => bail!("unsupported protobuf type"),
        };
        let (part, rest) = data
            .split_at_checked(size)
            .context("short protobuf field")?;
        if tag >> 3 == number {
            ensure!(
                tag & 7 == 2 && value.is_none(),
                "ambiguous trajectory metadata"
            );
            value = Some(part);
        }
        data = rest;
    }
    value.context("missing trajectory metadata")
}

fn trajectory(db: &Connection, entry: &Entry, source: i64) -> Result<String> {
    // Reject multi-trajectory stores and forks before materializing the blob.
    let (id, data): (String, Vec<u8>) = db.query_row(
        "SELECT t.trajectory_id, b.data FROM trajectory_meta AS t CROSS JOIN trajectory_metadata_blob AS b
          WHERE t.cascade_id=?1 AND t.trajectory_type=4 AND t.source=?2
            AND (SELECT count(*) FROM trajectory_meta)=1
            AND NOT EXISTS (SELECT 1 FROM parent_references)
            AND (SELECT count(*) FROM trajectory_metadata_blob)=1
            AND typeof(b.data)='blob' AND length(b.data) BETWEEN 1 AND 1048576",
        rusqlite::params![entry.id, source],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let root = field(field(&data, 1)?, 1)?;
    ensure!(
        valid_id(&id)
            && field(&data, 6)? == entry.id.as_bytes()
            && workspace(std::str::from_utf8(field(&data, 7)?)?)? == entry.cwd
            && workspace(std::str::from_utf8(root)?)? == entry.cwd,
        "trajectory ownership mismatch"
    );
    Ok(id)
}

/// Titles, timestamps and step counts can advance while following a log.
/// Never let those mutable fields substitute for project or session identity.
pub(super) fn verify(root: &Path, entry: &Entry) -> Result<String> {
    verify_source(root, entry, NATIVE_SOURCE, false)
}

/// Desktop's ConversationService has its own source. The CLI always uses 17.
/// Only callers with a checked creation receipt may use the empty-root path.
pub(super) fn created(root: &Path, entry: &Entry, empty: bool) -> Result<String> {
    verify_source(root, entry, CREATED_SOURCE, empty)
}

fn verify_source(root: &Path, entry: &Entry, source: i64, empty: bool) -> Result<String> {
    checked(&root.join(INDEX), TABLES, |db| {
        let rows = summaries(db, Some(&entry.id))?;
        ensure!(
            matches!(rows.as_slice(), [r] if r.id == entry.id && r.project == entry.project && r.cwd == entry.cwd),
            "conversation left project"
        );
        let tables = [
            "trajectory_meta",
            "parent_references",
            "trajectory_metadata_blob",
            "steps",
        ];
        if empty {
            ensure!(rows[0].steps == 0, "Desktop has already received input");
        }
        checked(
            &root.join("conversations").join(format!("{}.db", entry.id)),
            if empty { &tables } else { &tables[..3] },
            |db| {
                let id = trajectory(db, entry, source)?;
                if empty {
                    // An idle summary may lag the real first step, even after a reply.
                    let has_steps: bool =
                        db.query_row("SELECT EXISTS(SELECT 1 FROM steps)", [], |r| r.get(0))?;
                    ensure!(!has_steps, "Desktop wrote the first step");
                }
                Ok(id)
            },
        )
    })
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use rusqlite::params;
    use serde_json::json;
    use tempfile::TempDir;

    pub(in crate::antigravity) const A: &str = "17685c5c-d391-491a-9240-1c46f3eca11a";
    pub(in crate::antigravity) const B: &str = "372026ce-c6a2-45c5-80a1-8819ef749cbb";
    #[cfg(not(target_os = "linux"))]
    const PROJECT: &str = "aa7df7c6-6ed6-4161-9b1b-396c355c6b41";
    #[cfg(target_os = "linux")]
    const PROJECT: &str = CLI_PROJECT;
    const TRAJECTORY: &str = "e12b4434-ab35-4133-a97c-eac43bd0d30c";

    pub(in crate::antigravity) fn insert(db: &Connection, id: &str, uri: &str) -> Result<()> {
        db.execute(
            "INSERT INTO conversation_summaries VALUES
             (?1,'Same title',4,'2026-12-29 05:23:47.7103834+00:00',?2,'',?3,'',0,'','',0,?4)",
            params![id, json!([uri]).to_string(), PROJECT, APP_DATA_DIR],
        )?;
        Ok(())
    }

    pub(in crate::antigravity) fn fixture() -> Result<(TempDir, PathBuf, Connection, String)> {
        let tmp = tempfile::tempdir()?;
        let root = dunce::canonicalize(tmp.path())?;
        let cwd = root.join("project 空间");
        std::fs::create_dir(&cwd)?;
        let uri = Url::from_file_path(cwd).unwrap().to_string();
        let db = Connection::open(root.join(INDEX))?;
        // No preview, summary payload, FTS or transcript exists in this fixture.
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE conversation_summaries (
               conversation_id TEXT PRIMARY KEY, title, step_count, last_modified_time,
               workspace_uris, source, project_id, parent_conversation_id, nesting_depth,
               battle_id, winning_conversation_id, killed, app_data_dir
             );
             CREATE TABLE conversation_parents (conversation_id, parent_id);",
        )?;
        insert(&db, A, &uri)?;
        Ok((tmp, root, db, uri))
    }

    fn push(out: &mut Vec<u8>, number: u8, data: &[u8]) {
        out.push(number << 3 | 2);
        let mut len = data.len();
        while len >= 128 {
            out.push(len as u8 | 128);
            len >>= 7;
        }
        out.push(len as u8);
        out.extend_from_slice(data);
    }
    fn blob(id: &str, project: &str, workspace: &str) -> Vec<u8> {
        let mut inner = Vec::new();
        push(&mut inner, 1, project.as_bytes());
        let mut bytes = vec![16, 1]; // An unrelated scalar.
        push(&mut bytes, 1, &inner);
        push(&mut bytes, 6, id.as_bytes());
        push(&mut bytes, 7, workspace.as_bytes());
        bytes
    }

    pub(in crate::antigravity) fn seed_trajectory(root: &Path, uri: &str) -> Result<Connection> {
        let dir = root.join("conversations");
        std::fs::create_dir(&dir)?;
        let db = Connection::open(dir.join(format!("{A}.db")))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE trajectory_meta (trajectory_id, cascade_id, trajectory_type, source);
             CREATE TABLE parent_references (parent_id);
             CREATE TABLE trajectory_metadata_blob (data);",
        )?;
        db.execute(
            "INSERT INTO trajectory_meta VALUES (?1,?2,4,?3)",
            params![TRAJECTORY, A, NATIVE_SOURCE],
        )?;
        db.execute(
            "INSERT INTO trajectory_metadata_blob VALUES (?1)",
            [blob(A, uri, uri)],
        )?;
        Ok(db)
    }

    #[test]
    fn catalog_never_opens_history_and_keeps_same_project_ids_distinct() -> Result<()> {
        let (_tmp, root, db, uri) = fixture()?;
        insert(&db, B, &uri)?;
        drop(db);
        let rows = list(&root)?;
        assert_eq!(rows.len(), 2);
        assert_ne!(rows[0].id, rows[1].id);
        for row in &rows {
            assert_eq!(row.title, "Same title");
            assert_eq!(row.project, PROJECT);
            assert_eq!(row.cwd, root.join("project 空间"));
            assert_eq!(row.updated, "2026-12-29T05:23:47.710Z");
            assert_eq!(row.steps, 4);
            assert!(verify(&root, row).is_err());
        }
        assert!(!root.join("conversations").exists());
        assert!(!root.join(format!("{INDEX}-shm")).exists());
        assert!(!root.join(format!("{INDEX}-wal")).exists());
        Ok(())
    }

    #[test]
    fn unsupported_metadata_does_not_hide_valid_siblings() -> Result<()> {
        let (_tmp, root, db, uri) = fixture()?;
        for invalid in [
            "killed=1",
            "source='remote'",
            "app_data_dir='other'",
            "project_id=''",
            "parent_conversation_id='parent'",
            "nesting_depth=1",
            "step_count=-1",
            "battle_id='battle'",
            "winning_conversation_id='winner'",
            "workspace_uris='[]'",
            "workspace_uris='[\"file:///D:/a\",\"file:///D:/b\"]'",
            "workspace_uris='[\"file://server/share\"]'",
            "workspace_uris='not JSON'",
        ] {
            insert(&db, B, &uri)?;
            db.execute(
                &format!("UPDATE conversation_summaries SET {invalid} WHERE conversation_id=?1"),
                [B],
            )?;
            let rows = list(&root)?;
            assert!(matches!(rows.as_slice(), [r] if r.id == A), "{invalid}");
            db.execute(
                "DELETE FROM conversation_summaries WHERE conversation_id=?1",
                [B],
            )?;
        }
        insert(&db, B, &uri)?;
        db.execute("INSERT INTO conversation_parents VALUES (?1,?2)", [B, A])?;
        assert!(matches!(list(&root)?.as_slice(), [r] if r.id == A));
        Ok(())
    }

    #[test]
    fn shared_wal_change_discards_the_first_idle_sample() -> Result<()> {
        let (_tmp, root, writer, uri) = fixture()?;
        insert(&writer, B, &uri)?;
        writer.execute_batch(
            "ALTER TABLE conversation_summaries ADD COLUMN not_fully_idle DEFAULT 0;
             UPDATE conversation_summaries SET step_count=0;",
        )?;
        for (target, change) in [(B, "title='renamed'"), (A, "not_fully_idle=1")] {
            let mut reads = 0;
            let idle = checked(&root.join(INDEX), TABLES, |reader| {
                let idle: bool = reader.query_row(
                    "SELECT not_fully_idle=0 FROM conversation_summaries WHERE conversation_id=?1",
                    [A],
                    |row| row.get(0),
                )?;
                reads += 1;
                if reads == 1 {
                    assert!(idle);
                    writer.execute(
                        &format!(
                            "UPDATE conversation_summaries SET {change} WHERE conversation_id=?1"
                        ),
                        [target],
                    )?;
                }
                Ok(idle)
            })?;
            assert_eq!(reads, 2);
            assert_eq!(idle, target == B);
        }
        Ok(())
    }

    #[test]
    fn shared_wal_must_be_stable_on_the_second_read() -> Result<()> {
        let (_tmp, root, writer, uri) = fixture()?;
        insert(&writer, B, &uri)?;
        let mut reads = 0;
        let result = checked(&root.join(INDEX), TABLES, |reader| {
            let rows = summaries(reader, Some(A))?;
            reads += 1;
            writer.execute(
                "UPDATE conversation_summaries SET title=title||'!' WHERE conversation_id=?1",
                [B],
            )?;
            Ok(rows)
        });
        assert!(result.is_err());
        assert_eq!(reads, 2);
        Ok(())
    }

    #[test]
    fn rechecks_both_wals_and_allows_only_non_identity_changes() -> Result<()> {
        let (_tmp, root, db, uri) = fixture()?;
        let log = seed_trajectory(&root, &uri)?;
        let row = list(&root)?.remove(0);
        db.execute(
            "UPDATE conversation_summaries SET step_count=5, title='renamed'",
            [],
        )?;
        assert_eq!(verify(&root, &row)?, TRAJECTORY);
        db.execute("UPDATE conversation_summaries SET project_id=?1", [B])?;
        assert!(verify(&root, &row).is_err());
        db.execute("UPDATE conversation_summaries SET project_id=?1", [PROJECT])?;
        assert_eq!(verify(&root, &row)?, TRAJECTORY);
        log.execute("INSERT INTO parent_references VALUES (?1)", [B])?;
        assert!(verify(&root, &row).is_err());
        log.execute("DELETE FROM parent_references", [])?;
        log.execute("UPDATE trajectory_meta SET cascade_id=?1", [B])?;
        assert!(verify(&root, &row).is_err());
        log.execute("UPDATE trajectory_meta SET cascade_id=?1", [A])?;
        log.execute(
            "INSERT INTO trajectory_meta SELECT * FROM trajectory_meta",
            [],
        )?;
        assert!(verify(&root, &row).is_err());
        Ok(())
    }

    #[test]
    fn conflicting_duplicate_or_truncated_ownership_claims_fail_closed() -> Result<()> {
        let (_tmp, root, db, uri) = fixture()?;
        let log = seed_trajectory(&root, &uri)?;
        let row = list(&root)?.remove(0);
        let other = format!("{uri}/another");
        let mut duplicate = blob(A, &uri, &uri);
        push(&mut duplicate, 6, A.as_bytes());
        for malformed in [
            blob(B, &uri, &uri),
            blob(A, &other, &uri),
            blob(A, &uri, &other),
            blob(A, &other, &other),
            duplicate,
            vec![0x80; 12],
            vec![10, 9, 1],
        ] {
            log.execute("UPDATE trajectory_metadata_blob SET data=?1", [malformed])?;
            assert!(verify(&root, &row).is_err());
        }
        log.execute(
            "UPDATE trajectory_metadata_blob SET data=?1",
            [blob(A, &uri, &uri)],
        )?;
        assert_eq!(verify(&root, &row)?, TRAJECTORY);
        db.execute("UPDATE conversation_summaries SET killed=1", [])?;
        assert!(list(&root)?.is_empty());
        assert!(verify(&root, &row).is_err());
        Ok(())
    }
}
