use super::*;

fn address() -> String {
    format!("ws://127.0.0.1:1/desktop/{}", random::<24>())
}

#[tokio::test]
async fn lease_requires_positive_start_and_release() -> Result<()> {
    assert!(Lease::acquire("ws://localhost:1234/not-a-lease", true)
        .await
        .is_err());
    let addr = address();
    let conflict = format!("$env:CODEX_APP_SERVER_WS_URL='other'\n{}", Lease::SCRIPT);
    assert!(Lease::start(&addr, true, &conflict).await.is_err());
    let first = Lease::acquire(&addr, true).await?;
    assert!(Lease::acquire(&address(), true).await.is_err());
    first.release().await?;
    let failure = format!("{}\nexit 4", Lease::SCRIPT);
    let last = Lease::start(&addr, true, &failure).await?;
    assert!(last.release().await.is_err());
    Ok(())
}

// The production script never accepts configurable key or mutex names.
// Substitute both in the test binary only, never borrow the real Desktop
// lease even when the test is run in a developer's active Windows session.
fn fixture() -> (String, String, String) {
    let prefix = format!("RH_TEST_{}", uid().replace('-', ""));
    let key = format!("{prefix}_URL");
    let tag = format!("{prefix}_TAG");
    let script = Lease::SCRIPT
        .replace("CODEX_APP_SERVER_WS_URL", &key)
        .replace("CHAMBER_MANAGED_CODEX_ADDRESS", &tag)
        .replace("AgentChamber.Remote.", &format!("{prefix}."));
    assert!(script.contains(&key) && script.contains(&tag));
    assert!(!script.contains("AgentChamber.Remote."));
    (script, key, tag)
}

async fn verify(key: &str, tag: &str, values: (&str, &str)) -> Result<()> {
    let script = format!(
        "if ([Environment]::GetEnvironmentVariable('{key}','User') -cne {} -or \
         [Environment]::GetEnvironmentVariable('{tag}','User') -cne {}) {{ exit 1 }}",
        values.0, values.1
    );
    ensure!(
        powershell(&script)?.output().await?.status.success(),
        "unexpected test lease"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires interactive Explorer, touches only unique test environment variables"]
async fn isolated_user_lease() -> Result<()> {
    let (script, key, tag) = fixture();
    let addr = address();
    let quoted = format!("'{addr}'");
    let clear = ("$null", "$null");
    verify(&key, &tag, clear).await?;
    let start = Instant::now();
    let mut lease = Lease::start(&addr, false, &script).await?;
    println!("user lease ready in {:?}", start.elapsed());
    verify(&key, &tag, (&quoted, &quoted)).await?;
    assert!(Lease::start(&address(), false, &script).await.is_err());
    // A parent crash closes stdin. The helper must still finish cleanup.
    let release = Instant::now();
    drop(lease.helper.stdin.take());
    ensure!(timeout(Duration::from_secs(15), lease.helper.wait())
        .await??
        .success());
    println!("user lease released in {:?}", release.elapsed());
    verify(&key, &tag, clear).await?;

    // A shell that is not ready must not leave a half-published address.
    let unavailable = script.replace("Shell_TrayWnd", &key);
    assert!(Lease::start(&addr, false, &unavailable).await.is_err());
    verify(&key, &tag, clear).await?;

    // A new value installed after acquisition is not ours to remove.
    let lease = Lease::start(&addr, false, &script).await?;
    let replace = format!(
        "$r=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true); \
         $r.SetValue('{key}','replacement'); $r.Dispose()"
    );
    ensure!(powershell(&replace)?.output().await?.status.success());
    let result = lease.release().await;
    let preserved = verify(&key, &tag, ("'replacement'", "$null")).await;
    let remove = replace.replace(
        &format!("$r.SetValue('{key}','replacement')"),
        &format!("if ($r.GetValue('{key}') -ceq 'replacement') {{ $r.DeleteValue('{key}') }}"),
    );
    ensure!(powershell(&remove)?.output().await?.status.success());
    result?;
    preserved?;
    verify(&key, &tag, clear).await
}
