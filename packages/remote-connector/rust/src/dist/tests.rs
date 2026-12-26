//! Private, isolated profile tests only. Child processes cannot see the user's
//! state, key directory or startup folder. No fake image is ever executed.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{pkcs8::EncodePublicKey, Signer, SigningKey};
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

fn id() -> String {
    Uuid::new_v4().to_string()
}

fn isolated(name: &str) -> Result<Option<PathBuf>> {
    if let Ok(token) = std::env::var("RH24_DIST_TEST") {
        let home = vault::home()?;
        ensure!(
            home.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("rh24-dist-")
                && valid_id(&token)
                && fs::read_to_string(home.join("fixture"))? == token
                && PathBuf::from(std::env::var_os("XDG_CONFIG_HOME").unwrap())
                    == home.join(".config"),
            "test profile required"
        );
        return Ok(Some(home));
    }
    let temp = tempfile::Builder::new().prefix("rh24-dist-").tempdir()?;
    let home = dunce::canonicalize(temp.path())?;
    let token = id();
    fs::write(home.join("fixture"), &token)?;
    // Re-exec the one test so parallel tests retain their own environment.
    let result = std::process::Command::new(std::env::current_exe()?)
        .args(["--exact", &format!("dist::tests::{name}"), "--nocapture"])
        .env("RH24_DIST_TEST", token)
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("LOCALAPPDATA", &home)
        .env("APPDATA", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .env("XDG_STATE_HOME", home.join(".local/state"))
        .output()?;
    let output = String::from_utf8_lossy(&result.stdout);
    ensure!(
        result.status.success() && output.contains("1 passed"),
        "isolated test failed: {output} {}",
        String::from_utf8_lossy(&result.stderr)
    );
    Ok(None)
}

fn signed(version: &str, bytes: &[u8]) -> Result<(String, Value)> {
    let key = SigningKey::from_bytes(&[77; 32]);
    let publisher = STANDARD.encode(key.verifying_key().to_public_key_der()?.as_bytes());
    let platform = release::target()?.0;
    let digest = hex::encode(Sha256::digest(bytes));
    let signature = STANDARD.encode(
        key.sign(&serde_json::to_vec(&json!([
            1,
            platform,
            version,
            bytes.len(),
            digest
        ]))?)
        .to_bytes(),
    );
    Ok((
        publisher,
        json!({"schema":1,"platform":platform,"version":version,"bytes":bytes.len(),"sha256":digest,"signature":signature}),
    ))
}

#[test]
fn signed_tuple_target_and_version_limits() -> Result<()> {
    let (key, r) = signed("1.10.0", b"fixture")?;
    let parse = |r: &Value| release::Release::parse(&serde_json::to_vec(r).unwrap(), &key);
    assert_eq!(parse(&r)?.image().version, "1.10.0");
    for (field, val) in [
        ("schema", json!(2)),
        ("platform", json!("foreign")),
        ("version", json!("1.11.0")),
        ("bytes", json!(0)),
        ("bytes", json!(8)),
        ("bytes", json!(release::MAX_BYTES + 1)),
        ("sha256", json!("a".repeat(64))),
        ("signature", json!(STANDARD.encode([0; 64]))),
        ("url", json!("https://other.invalid/a")),
    ] {
        let mut altered = r.clone();
        altered[field] = val;
        assert!(parse(&altered).is_err(), "{field}");
    }
    assert!(release::Release::parse(&serde_json::to_vec(&r)?, &STANDARD.encode([0; 32])).is_err());
    assert!(release::Release::parse(&[0; 16385], &key).is_err());
    for v in [
        "1",
        "1.00.0",
        "-1.0.0",
        "1.0.0-beta",
        "1.2.3.4",
        "1.9007199254740992.0",
        "1.1.0\n",
    ] {
        assert!(release::version(v).is_err(), "{v}")
    }
    assert!(release::version("1.10.0")? > release::version("1.9.99")?);
    assert!(release::version("9007199254740991.0.0").is_ok());
    for url in [
        "http://example.invalid",
        "https://a:b@example.invalid",
        "https://example.invalid/path",
        "https://example.invalid?a",
        "https://example.invalid#frag",
        "file:///tmp",
    ] {
        assert!(release::origin(url).is_err())
    }
    Ok(())
}

#[test]
fn clock_once_per_wake_no_reentry_backoff_from_finish() {
    let mut c = UpdateClock::new();
    assert!(c.next().as_secs() <= 15 && !c.due());
    c.due = SystemTime::now() - Duration::from_secs(72 * 3600);
    assert!(c.due() && !c.due());
    let started = c.started.unwrap();
    c.finish(true);
    assert_eq!(c.due, started + Duration::from_secs(6 * 3600));
    c.due = SystemTime::now() - Duration::from_secs(1);
    assert!(c.due());
    c.started = Some(SystemTime::now() - Duration::from_secs(900));
    c.finish(false);
    assert!((1799..=1800).contains(&c.next().as_secs()));
}

#[test]
fn hints_bring_forward_checks_without_bypassing_backoff_or_reentering() {
    let mut clock = UpdateClock::new();
    clock.hint();
    assert!(clock.due());
    clock.hint();
    assert!(!clock.due());
    clock.finish(false);
    clock.hint();
    assert!((29..=30).contains(&clock.next().as_secs()));
    let due = clock.due;
    clock.hint();
    assert_eq!(clock.due, due);
}

#[test]
fn only_local_versions_and_phase_are_reported() {
    let mut view = json!({"version":"2.0.3","phase":"applied","blocked":"2.0.2",
        "checkedAt":1,"installation":"private","origin":"https://example.invalid"});
    assert_eq!(update_floor(&view), [2, 0, 3]);
    assert_eq!(
        connector_update(&view),
        json!({"version":"2.0.3","phase":"current"})
    );
    view["available"] = json!("https://example.invalid/not-a-version");
    view["phase"] = json!("unknown private error");
    assert_eq!(
        connector_update(&view),
        json!({"version":"2.0.3","phase":"retrying"})
    );
    view["pending"] = json!("2.0.10");
    assert_eq!(update_floor(&view), [2, 0, 10]);
    assert_eq!(
        connector_update(&view),
        json!({"version":"2.0.3","phase":"waitingForIdle","target":"2.0.10"})
    );
    view["launch"] = json!(id());
    assert_eq!(
        connector_update(&view),
        json!({"version":"2.0.3","phase":"verifying","target":"2.0.3"})
    );
}

#[test]
fn startup_fixture() -> Result<()> {
    let Some(home) = isolated("startup_fixture")? else {
        return Ok(());
    };
    let dir = home.join("测试 & (% $) ' Connector");
    vault::private(&dir, true)?;
    let exe = dir.join(format!("chamber-connector{}", std::env::consts::EXE_SUFFIX));
    fs::write(&exe, b"fixture")?;
    let folder = home.join("test startup");
    vault::private(&folder, true)?;
    let installation = id();
    let apply = |op: &str, exe: &Path| startup::apply(&dir, exe, &installation, op, Some(&folder));
    assert_eq!(apply("preflight", &exe)?, "absent");
    assert_eq!(apply("install", &exe)?, "enabled");
    assert_eq!(apply("status", &exe)?, "enabled");
    assert_eq!(apply("install", &exe)?, "enabled");
    assert_eq!(apply("uninstall", &dir.join("foreign"))?, "conflict");
    assert_eq!(apply("status", &exe)?, "enabled");
    assert_eq!(apply("uninstall", &exe)?, "absent");
    assert_eq!(apply("status", &exe)?, "absent");
    Ok(())
}

#[tokio::test]
async fn concurrent_login_and_start_join_an_authenticated_handover() -> Result<()> {
    use crate::{
        control,
        device::{Codex, Device},
        manager,
        profile::Enrollment,
    };
    use tokio_util::sync::CancellationToken;
    let Some(home) = isolated("concurrent_login_and_start_join_an_authenticated_handover")? else {
        return Ok(());
    };
    let site = Site::create(&home).await?;
    let dir = &site.dir;
    let installation = installation_id(dir)?;
    let mut d = Device::prepare(&site.origin, &[], &[], Codex::Auto)?;
    d.web = format!("http://{}", site.listener.local_addr()?);
    Enrollment::open(dir, &site.origin, false, false)?.commit(
        dir,
        &mut d,
        &site.endpoint,
        "test",
    )?;
    ensure!(manager::start(dir, Some(&id())).await.is_err());
    // A trial manager temporarily has no worker, and must be allowed to
    // reacquire launch.lock. Neither caller may roll back or spawn over it.
    let trial = control::acquire(dir, "trial.lock", 0).await?;
    let stop = CancellationToken::new();
    let worker = async {
        tokio::time::sleep(Duration::from_millis(80)).await;
        let launch = control::acquire(dir, "launch.lock", 2).await?;
        let _worker = control::acquire(dir, "worker.lock", 2).await?;
        let _journal = d.journal(dir, false)?;
        let mut requests = control::listen(dir, stop.clone()).await?;
        drop(launch);
        drop(trial);
        loop {
            tokio::select! {
                // Once both clients have verified this worker, cancellation
                // also closes the listener. Prefer that known shutdown over
                // a simultaneous EOF, but fail on any premature close.
                biased;
                _ = stop.cancelled() => break,
                req = requests.recv() => {
                    let r = req.context("closed control channel")?;
                    ensure!(r.action == "status");
                    let _ = r.answer.send(json!({"running":true,"pid":42,"event":"ready"}));
                }
            }
        }
        Ok::<_, anyhow::Error>(())
    };
    let clients = async {
        let (login, start) = tokio::try_join!(
            manager::start(dir, Some(&installation)),
            manager::start(dir, None)
        )?;
        ensure!(login["pid"] == 42 && start["pid"] == 42);
        stop.cancel();
        Ok::<_, anyhow::Error>(())
    };
    tokio::time::timeout(Duration::from_secs(8), async {
        tokio::try_join!(worker, clients)
    })
    .await??;
    Ok(())
}

struct Site {
    dir: PathBuf,
    endpoint: String,
    listener: TcpListener,
    _api: TcpListener,
    origin: String,
    key: String,
    exe: PathBuf,
}

impl Site {
    async fn create(home: &Path) -> Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let api = TcpListener::bind("127.0.0.1:0").await?;
        let origin = format!("http://{}", api.local_addr()?);
        let endpoint = id();
        let key = signed("1.0.0", b"manager")?.0;
        let exe = home.join("fixture");
        let dir = home.join("test state");
        let this = Self {
            dir,
            endpoint,
            listener,
            _api: api,
            origin,
            key,
            exe,
        };
        this.install()?;
        Ok(this)
    }
    fn install(&self) -> Result<PathBuf> {
        enroll(
            &self.dir,
            &self.exe,
            &self.origin,
            &self.endpoint,
            Some(&format!("http://{}", self.listener.local_addr()?)),
            "1.0.0",
            Some(&self.key),
        )
    }
    async fn request(&self, asset: &str) -> Result<tokio::net::TcpStream> {
        let (mut client, addr) = self.listener.accept().await?;
        ensure!(addr.ip().is_loopback(), "loopback required");
        let mut data = vec![];
        while !data.ends_with(b"\r\n\r\n") {
            ensure!(data.len() <= 4096, "headers too long");
            data.push(client.read_u8().await?);
        }
        let headers = String::from_utf8(data)?;
        let channel = release::target()?.1;
        assert!(headers.starts_with(&format!("GET /connector/{channel}/{asset} HTTP/1.1\r\n")));
        let lower = headers.to_ascii_lowercase();
        assert!(!lower.contains("authorization:") && !lower.contains("cookie:"));
        assert!(
            lower.contains("accept-encoding: identity")
                && lower.contains("cache-control: no-cache")
        );
        Ok(client)
    }
    async fn respond(mut stream: tokio::net::TcpStream, data: &[u8]) -> Result<()> {
        // Chunked transport forces length enforcement independent of Content-Length.
        stream
            .write_all(
                b"HTTP/1.1 200 OK\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n",
            )
            .await?;
        for chunk in data.chunks(128) {
            stream
                .write_all(format!("{:x}\r\n", chunk.len()).as_bytes())
                .await?;
            stream.write_all(chunk).await?;
            stream.write_all(b"\r\n").await?;
        }
        stream.write_all(b"0\r\n\r\n").await?;
        stream.shutdown().await?;
        Ok(())
    }
    async fn offer(
        &self,
        version: &str,
        expected: &[u8],
        sent: Option<&[u8]>,
        check_only: bool,
        interrupt_first: bool,
    ) -> Result<Value> {
        let (_, manifest) = signed(version, expected)?;
        let serve = async {
            Self::respond(
                self.request("rust-release.json").await?,
                &serde_json::to_vec(&manifest)?,
            )
            .await?;
            if let Some(data) = sent {
                let asset = format!(
                    "chamber-connector-{version}{}",
                    std::env::consts::EXE_SUFFIX
                );
                let client = self.request(&asset).await?;
                if interrupt_first {
                    assert_eq!(status(&self.dir)?["phase"], "downloading");
                    assert!(transfer(&self.dir, &self.origin, false, &self.key, |_| {})
                        .await
                        .is_err());
                    interrupt(&self.dir)?;
                }
                Self::respond(client, data).await?;
            }
            Ok::<_, anyhow::Error>(())
        };
        let browser = transfer(&self.dir, &self.origin, check_only, &self.key, |_| {});
        let (out, reply) = tokio::time::timeout(Duration::from_secs(12), async {
            tokio::join!(browser, serve)
        })
        .await?;
        reply?;
        out
    }
    async fn stage(&self, version: &str, bytes: &[u8]) -> Result<PathBuf> {
        let staged = self
            .offer(version, bytes, Some(bytes), false, false)
            .await?;
        assert_eq!(staged["check"], "staged");
        assert_eq!(staged["phase"], "waitingForIdle");
        assert_eq!(staged["pending"], version);
        let path = self.dir.join("bin").join(format!(
            "worker-{}{}",
            hex::encode(Sha256::digest(bytes)),
            std::env::consts::EXE_SUFFIX
        ));
        assert_eq!(fs::read(&path)?, bytes);
        Ok(path)
    }
}

#[tokio::test]
async fn stage_confirm_rollback_and_remove() -> Result<()> {
    let Some(home) = isolated("stage_confirm_rollback_and_remove")? else {
        return Ok(());
    };
    let site = Site::create(&home).await?;
    let dir = &site.dir;
    let manager = manager(dir)?;
    let installation = installation_id(dir)?;
    assert_eq!(site.install()?, manager);
    assert!(enroll(
        dir,
        &site.exe,
        &site.origin,
        &site.endpoint,
        Some(&site.origin),
        "1.0.0",
        Some(&site.key)
    )
    .is_err());
    assert_eq!(installation_id(dir)?, installation);
    assert_device(dir, &site.origin, &site.endpoint)?;
    assert!(assert_device(dir, &site.origin, &id()).is_err());
    assert!(assert_device(dir, "http://127.0.0.1:1", &site.endpoint).is_err());
    assert!(
        transfer(dir, "http://127.0.0.1:1", false, &site.key, |_| {})
            .await
            .is_err()
    );
    assert!(transfer(dir, &site.origin, false, "unrelated", |_| {})
        .await
        .is_err());
    assert_eq!(active(dir)?, manager);
    let pairing = dir.join("device.sealed");
    fs::write(&pairing, b"fixture")?;
    let a = b"new image";
    let available = site.offer("1.1.0", a, None, true, false).await?;
    assert_eq!(available["available"], "1.1.0");
    assert_eq!(available["check"], "available");
    assert!(available.get("pending").is_none());
    let image = site.stage("1.1.0", a).await?;
    assert_eq!(active(dir)?, manager);
    assert_eq!(
        site.offer("1.1.0", b"changed", None, false, false).await?["check"],
        "rejected"
    );
    assert!(activate(dir, "../../invalid").is_err());
    let first = id();
    assert_eq!(activate(dir, &first)?, image);
    assert_eq!(status(dir)?["phase"], "verifying");
    assert!(healthy(dir, &id()).is_err());
    assert!(activate(dir, &id()).is_err());
    assert!(rollback(dir, &id(), false).is_err());
    assert!(transfer(dir, &site.origin, false, &site.key, |_| {})
        .await
        .is_err());
    rollback(dir, &first, true)?;
    assert_eq!(active(dir)?, manager);
    assert_eq!(status(dir)?["pending"], "1.1.0");
    let second = id();
    assert_eq!(activate(dir, &second)?, image);
    assert!(healthy(dir, &first).is_err());
    healthy(dir, &second)?;
    assert_eq!(status(dir)?["phase"], "applied");
    assert_eq!(active(dir)?, image);
    let b = site.stage("1.2.0", b"bad startup").await?;
    let third = id();
    assert_eq!(activate(dir, &third)?, b);
    rollback(dir, &third, false)?;
    assert_eq!(active(dir)?, image);
    assert_eq!(status(dir)?["blocked"], "1.2.0");
    assert_eq!(status(dir)?["phase"], "rolledBack");
    assert_eq!(update_floor(&report(dir)?.1), [1, 2, 0]);
    assert!(!b.try_exists()?);
    for (v, data) in [
        ("1.0.1", "downgrade"),
        ("1.2.0", "bad startup"),
        ("1.2.0", "other"),
    ] {
        assert_eq!(
            site.offer(v, data.as_bytes(), None, false, false).await?["check"],
            "rejected"
        );
        assert_eq!(
            connector_update(&report(dir)?.1),
            json!({"version":"1.1.0","phase":"rolledBack","target":"1.2.0"})
        );
    }
    let c = site.stage("1.3.0", b"good startup").await?;
    let fourth = id();
    assert_eq!(activate(dir, &fourth)?, c);
    assert_eq!(connector_update(&report(dir)?.1)["phase"], "verifying");
    healthy(dir, &fourth)?;
    let after = report(dir)?.1;
    assert!(after.get("blocked").is_none());
    assert_eq!(
        connector_update(&after),
        json!({"version":"1.3.0","phase":"current"})
    );
    assert_eq!(
        site.offer("1.2.0", b"stale", None, false, false).await?["check"],
        "rejected"
    );
    assert_eq!(connector_update(&report(dir)?.1)["phase"], "current");
    assert_eq!(active(dir)?, c);
    assert!(manager.exists() && image.exists());
    assert!(remove(dir)?);
    assert!(remove(dir)?);
    assert!(!manager.exists() && !image.exists() && !c.exists() && site.exe.exists());
    assert_eq!(fs::read(pairing)?, b"fixture");
    Ok(())
}

#[tokio::test]
async fn discard_interrupted_invalid_or_tampered_images() -> Result<()> {
    let Some(home) = isolated("discard_interrupted_invalid_or_tampered_images")? else {
        return Ok(());
    };
    let site = Site::create(&home).await?;
    let dir = &site.dir;
    let manager = manager(dir)?;
    let request = transfer(dir, &site.origin, false, &site.key, |_| {});
    let redirect = async {
        let mut s = site.request("rust-release.json").await?;
        s.write_all(b"HTTP/1.1 302 Found\r\nLocation: /alternate\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
        s.shutdown().await?;
        Ok::<_, anyhow::Error>(())
    };
    let (out, reply) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(request, redirect)
    })
    .await?;
    reply?;
    let unavailable = out?;
    assert_eq!(unavailable["check"], "unavailable");
    assert_eq!(connector_update(&unavailable)["phase"], "retrying");
    let a = b"image";
    assert_eq!(
        site.offer("1.1.0", a, Some(a), false, true)
            .await
            .unwrap_err()
            .to_string(),
        "stale transfer"
    );
    assert_eq!(status(dir)?["phase"], "idle");
    for bytes in [b"shorter".as_slice(), b"bad", b"wrong"] {
        assert_eq!(
            site.offer("1.1.0", a, Some(bytes), false, false).await?["check"],
            "rejected"
        );
        assert_eq!(fs::read_dir(dir.join("bin"))?.count(), 1);
        assert_eq!(
            connector_update(&report(dir)?.1),
            json!({"version":"1.0.0","phase":"failed","target":"1.1.0"})
        );
    }
    let candidate = site.stage("1.1.0", a).await?;
    fs::write(&candidate, b"changed")?;
    assert_eq!(activate(dir, &id())?, manager);
    assert_eq!(status(dir)?["blocked"], "1.1.0");
    assert_eq!(connector_update(&report(dir)?.1)["phase"], "failed");
    assert!(!remove(dir)?);
    assert_eq!(fs::read(&candidate)?, b"changed");
    assert!(active(dir).is_err());
    assert!(site.install().is_err());
    fs::remove_file(&candidate)?;
    assert!(remove(dir)?);
    Ok(())
}

#[tokio::test]
async fn bad_manifest_and_transient_binary_failure_are_distinct() -> Result<()> {
    let Some(home) = isolated("bad_manifest_and_transient_binary_failure_are_distinct")? else {
        return Ok(());
    };
    let site = Site::create(&home).await?;
    for bad_signature in [true, false] {
        let (_, mut manifest) = signed("1.1.0", b"fixture")?;
        if bad_signature {
            manifest["signature"] = json!(STANDARD.encode([0; 64]));
        }
        let server = async {
            Site::respond(
                site.request("rust-release.json").await?,
                &serde_json::to_vec(&manifest)?,
            )
            .await?;
            if !bad_signature {
                let name = format!("chamber-connector-1.1.0{}", std::env::consts::EXE_SUFFIX);
                let mut conn = site.request(&name).await?;
                conn.write_all(
                    b"HTTP/1.1 503 Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                )
                .await?;
                conn.shutdown().await?;
            }
            Ok::<_, anyhow::Error>(())
        };
        let seen = std::cell::RefCell::new(Vec::new());
        let download = transfer(&site.dir, &site.origin, false, &site.key, |view| {
            seen.borrow_mut().push(connector_update(view));
        });
        let (snapshot, _) = tokio::time::timeout(Duration::from_secs(8), async {
            tokio::try_join!(download, server)
        })
        .await??;
        assert_eq!(snapshot["check"], "unavailable");
        assert!(!snapshot["pending"].is_string());
        let seen = seen.into_inner();
        assert_eq!(seen[0], json!({"version":"1.0.0","phase":"checking"}));
        if bad_signature {
            assert_eq!(seen.len(), 1);
            assert_eq!(
                connector_update(&snapshot),
                json!({"version":"1.0.0","phase":"failed"})
            );
        } else {
            assert_eq!(
                seen[1],
                json!({"version":"1.0.0","phase":"downloading","target":"1.1.0"})
            );
            assert_eq!(
                connector_update(&snapshot),
                json!({"version":"1.0.0","phase":"retrying","target":"1.1.0"})
            );
        }
    }
    site.stage("1.1.0", b"fixture").await?;
    assert_eq!(
        connector_update(&report(&site.dir)?.1)["phase"],
        "waitingForIdle"
    );
    Ok(())
}

/// Frozen public fixture from Node crypto.sign(null, JSON.stringify(tuple)).
/// It is unrelated to release signing and has no private material here.
#[test]
fn node_release_fixture() -> Result<()> {
    let publisher = "MCowBQYDK2VwAyEAgDHvgI33RW3C1naam6SIqRS8Gv0KYOHgfQGKZ/jTTfY=";
    let bytes = b"Node fixture";
    let digest = hex::encode(Sha256::digest(bytes));
    for (platform, signature) in [
        ("win32-x64","QfnFcRJ2JewKnRbE5i+fwDGyqnrIWbRJ8wwPTYgCSIhgB+CcqzkvlIh2H/jPhuTivdS/jyR09q1iOSOoRSjuBA=="),
        ("linux-x64","fbUq2bAr3W2+zJIx6fz5tNcQU8cv8vU2uT8SJ4EkcWyT2CW3oyuUHKQd+Uf4bhgrgl1an3bTa85sEuqaiANrDw=="),
        ("darwin-arm64","K0j6mFTwwd0LLXDCGNWV2ibjaTnz8gc6RTNYsRHn5Au3eE3JRTMKgqRobzvVn22BeR7ion9+zENOYOp81Vs4BQ=="),
    ]{
        let data=serde_json::to_vec(&json!({"schema":1,"platform":platform,"version":"1.7.3","bytes":bytes.len(),"sha256":digest,"signature":signature}))?;
        assert_eq!(release::Release::parse(&data,publisher).is_ok(),platform==release::target()?.0);
    }
    Ok(())
}

#[tokio::test]
async fn protect_paired_state_and_occupied_manager() -> Result<()> {
    let Some(home) = isolated("protect_paired_state_and_occupied_manager")? else {
        return Ok(());
    };
    let site = Site::create(&home).await?;
    let dir = &site.dir;
    let mgr = manager(dir)?;
    // A manager doing slow image I/O must not starve a read-only CLI probe.
    // Keeping the writer alive makes a lock-taking regression deterministic.
    {
        let writer = Store::lock(dir, false)?;
        let view = crate::manager::status(dir).await?;
        assert_eq!(view["update"], writer.load()?.summary());
        assert_eq!(view["running"], false);
    }
    assert!(install(dir, &site.exe, &site.origin, &site.endpoint).is_err());
    if PUBLISHER.is_none() {
        assert!(check(dir, &site.origin, false).await.is_err());
    }
    let record = dir.join("background/release.sealed");
    let bytes = fs::read(&record)?;
    assert!(!String::from_utf8_lossy(&bytes).contains(&site.endpoint));
    let mut altered = bytes.clone();
    let half = altered.len() / 2;
    altered[half] ^= 1;
    fs::write(&record, &altered)?;
    assert!(status(dir).is_err() && site.install().is_err() && remove(dir).is_err());
    assert!(crate::manager::status(dir).await.is_err());
    assert!(mgr.exists());
    fs::write(&record, &bytes)?;
    let link = home.join("extra link");
    fs::hard_link(&mgr, &link)?;
    assert!(active(dir).is_err());
    assert!(!remove(dir)?);
    assert_eq!(fs::read(&link)?, fs::read(&site.exe)?);
    fs::remove_file(link)?;
    assert!(remove(dir)?);
    fs::write(&mgr, b"occupied")?;
    assert!(site.install().is_err());
    assert_eq!(fs::read(&mgr)?, b"occupied");
    assert!(!record.exists());
    Ok(())
}

#[tokio::test]
async fn superseded_pending_images_and_owned_cleanup() -> Result<()> {
    let Some(home) = isolated("superseded_pending_images_and_owned_cleanup")? else {
        return Ok(());
    };
    let site = Site::create(&home).await?;
    let first = site.stage("1.1.0", b"first").await?;
    assert_eq!(
        site.offer("1.1.0", b"first", None, false, false).await?["check"],
        "staged"
    );
    let second = site.stage("1.2.0", b"second").await?;
    assert!(!first.exists());
    let launch = id();
    assert_eq!(activate(&site.dir, &launch)?, second);
    healthy(&site.dir, &launch)?;
    let third = site.stage("1.3.0", b"third").await?;
    let launch = id();
    assert_eq!(activate(&site.dir, &launch)?, third);
    healthy(&site.dir, &launch)?;
    let fourth = site.stage("1.4.0", b"fourth").await?;
    let launch = id();
    assert_eq!(activate(&site.dir, &launch)?, fourth);
    healthy(&site.dir, &launch)?;
    assert!(!second.exists() && third.exists() && fourth.exists());
    assert!(manager(&site.dir)?.exists());
    let unrelated = site.dir.join("bin/unrelated");
    fs::write(&unrelated, b"retained")?;
    assert!(remove(&site.dir)?);
    assert_eq!(fs::read(&unrelated)?, b"retained");
    Ok(())
}

#[cfg(unix)]
#[test]
fn startup_rejects_unsafe_or_redirected_folders() -> Result<()> {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let Some(home) = isolated("startup_rejects_unsafe_or_redirected_folders")? else {
        return Ok(());
    };
    let folder = home.join("login");
    let alias = home.join("alias");
    let exe = home.join("fixture");
    let installation = id();
    let apply = |op: &str, p: &Path| startup::apply(&home, &exe, &installation, op, Some(p));
    vault::private(&folder, true)?;
    symlink(&folder, &alias)?;
    assert!(apply("preflight", &alias).is_err());
    assert!(apply("install", &alias).is_err());
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o770))?;
    assert!(apply("preflight", &folder).is_err());
    assert!(apply("install", &folder).is_err());
    assert_eq!(fs::read_dir(&folder)?.count(), 0);
    Ok(())
}
