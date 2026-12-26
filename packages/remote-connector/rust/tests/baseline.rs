use chamber_connector::{
    adapter::{uid, Grant},
    common::*,
};
use serde_json::{json, Value};
use std::fs;

/// Print an explicit case list when requested. Never treat this list as evidence
/// of native execution. Each platform's smoke harness consumes the same fixture.
#[test]
fn cross_product() {
    let matrix: Value = serde_json::from_str(include_str!("baseline.json")).unwrap();
    let mut n = 0;
    for p in matrix["platforms"].as_array().unwrap() {
        for (family, c) in matrix["families"].as_object().unwrap() {
            assert!(c["native"].is_array() && c["create"].is_array());
            println!("{} / {}", p.as_str().unwrap(), family);
            n += 1
        }
    }
    assert_eq!(n, 12);
}
#[test]
fn send_never_retargets_or_silently_queues() {
    let mut s =
        json!({"capabilities":{"send":true,"busySend":"native"},"phase":"active","turnId":"1"});
    let mut a = json!({"expectedTurnId":"1","mode":"steer"});
    assert_eq!(plan_send(&s, &a), Err("unsupported"));
    a["mode"] = json!("auto");
    assert_eq!(plan_send(&s, &a), Ok("native"));
    s["turnId"] = json!("2");
    assert_eq!(plan_send(&s, &a), Err("stale_turn"));
    s["turnId"] = Value::Null;
    s["phase"] = json!("idle");
    a["expectedTurnId"] = Value::Null;
    assert_eq!(plan_send(&s, &a), Ok("newTurn"));
    s["capabilities"]["controls"] = json!({"compaction":{"status":"running"}});
    assert_eq!(plan_send(&s, &a), Err("unavailable"));
}
#[test]
fn media_cannot_escape_or_replace_a_workspace() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let base = dunce::canonicalize(temp.path())?;
    let root = base.join("owner");
    fs::create_dir(&root)?;
    let (cwd, identity) = directory(&root)?;
    let g = Grant {
        cwd,
        identity,
        view: Value::Null,
    };
    let part = json!({"id":uid(),"name":"image.png"});
    let folder = root.join(".chamber-attachments").join("test");
    let file = save_copy(&g, &folder, &part, b"original")?;
    assert_eq!(fs::read(&file)?, b"original");
    assert!(save_copy(&g, &folder, &part, b"change").is_err());
    assert!(file.starts_with(&folder));
    let outside = base.join("outside");
    fs::write(&outside, b"no")?;
    assert!(read_media(&g, &outside, false, None).is_err());
    fs::rename(&root, base.join("old"))?;
    fs::create_dir(&root)?;
    assert!(save_copy(&g, &folder, &part, b"after").is_err());
    Ok(())
}
