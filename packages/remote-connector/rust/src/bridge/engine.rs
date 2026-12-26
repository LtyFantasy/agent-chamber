//! Only a process created and retained by this bridge can be terminated.
//! Every socket, including both startup probes, verifies its TCP owner before
//! sending a bearer token. Anonymous 101 is a hard failure.
use super::{
    shared::*,
    windows::{self, Install},
};
use tokio_tungstenite::{
    client_async, client_async_with_config,
    tungstenite::{client::IntoClientRequest, Error as WsError},
};

pub(super) struct Engine {
    pub install: Install,
    pub home: PathBuf,
    pid: u32,
    port: u16,
    token: zeroize::Zeroizing<String>,
    child: Mutex<Option<Child>>,
}
impl Engine {
    pub async fn launch(install: Install, home: &Path) -> Result<Arc<Self>> {
        ensure!(
            install.complete() && home.is_absolute() && home.is_dir(),
            "invalid desktop environment"
        );
        let port = TcpListener::bind((LOOPBACK, 0)).await?.local_addr()?.port();
        let token = zeroize::Zeroizing::new(random::<32>());
        let digest = hex::encode(Sha256::digest(token.as_bytes()));
        let mut cmd = Command::new(&install.codex);
        windows::isolate(&mut cmd, home);
        #[cfg(test)]
        {
            // Native smoke tests can launch only with the explicit loopback
            // provider in a fresh profile. Inherit no account credentials.
            let config = std::fs::read_to_string(home.join("config.toml"))?;
            ensure!(
                config.contains("http://127.0.0.1:"),
                "isolated profile required"
            );
            cmd.env_clear();
            for key in [
                "SystemRoot",
                "windir",
                "PATH",
                "ComSpec",
                "PATHEXT",
                "ProgramFiles",
                "ProgramData",
            ] {
                if let Some(value) = std::env::var_os(key) {
                    cmd.env(key, value);
                }
            }
            for key in [
                "HOME",
                "USERPROFILE",
                "CODEX_HOME",
                "APPDATA",
                "LOCALAPPDATA",
                "XDG_CONFIG_HOME",
                "XDG_CACHE_HOME",
                "TEMP",
                "TMP",
                "TMPDIR",
            ] {
                cmd.env(key, home);
            }
            for key in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] {
                cmd.env(key, "http://127.0.0.1:1");
            }
            cmd.env("NO_PROXY", "localhost,127.0.0.1");
        }
        let child = cmd
            .args([
                "app-server",
                "--listen",
                &format!("ws://{LOOPBACK}:{port}"),
                "--ws-auth",
                "capability-token",
                "--ws-token-sha256",
                &digest,
            ])
            .current_dir(home)
            .kill_on_drop(true)
            .spawn()?;
        let pid = child.id().context("engine launch failed")?;
        let engine = Arc::new(Self {
            install,
            home: home.into(),
            pid,
            port,
            token,
            child: Mutex::new(Some(child)),
        });
        let socket = timeout(Duration::from_secs(12), engine.socket(true)).await??;
        let probe = timeout(Duration::from_secs(5), client_async(engine.url(), socket)).await?;
        ensure!(
            matches!(probe,Err(WsError::Http(r)) if matches!(r.status().as_u16(),401|403)),
            "anonymous engine access not denied"
        );
        let mut ws = engine.open().await?;
        initialize(&mut ws, &hello(), home).await?;
        ensure!(engine.live(), "engine exited");
        Ok(engine)
    }
    pub fn live(&self) -> bool {
        self.child
            .lock()
            .unwrap()
            .as_mut()
            .is_some_and(|c| matches!(c.try_wait(), Ok(None)))
    }
    pub async fn close(&self) -> Result<()> {
        let child = self.child.lock().unwrap().take();
        if let Some(mut c) = child {
            if c.try_wait()?.is_none() {
                c.kill().await?;
            }
            c.wait().await?;
        }
        Ok(())
    }
    fn url(&self) -> String {
        format!("ws://{LOOPBACK}:{}", self.port)
    }
    async fn socket(&self, starting: bool) -> Result<TcpStream> {
        for _ in 0..if starting { 100 } else { 1 } {
            ensure!(self.live(), "engine exited");
            if let Ok(stream) = TcpStream::connect((LOOPBACK, self.port)).await {
                stream.set_nodelay(true)?;
                windows::verify_socket(&stream, Some(self.pid), &self.install.codex, None)?;
                ensure!(self.live(), "engine changed");
                return Ok(stream);
            }
            if starting {
                sleep(Duration::from_millis(100)).await;
            }
        }
        anyhow::bail!("engine unavailable")
    }
    pub async fn open(&self) -> Result<Socket> {
        timeout(Duration::from_secs(5), async {
            let socket = self.socket(false).await?;
            let mut req = self.url().into_client_request()?;
            let mut auth = tokio_tungstenite::tungstenite::http::HeaderValue::from_str(&format!(
                "Bearer {}",
                self.token.as_str()
            ))?;
            auth.set_sensitive(true);
            req.headers_mut().insert("Authorization", auth);
            let (ws, _) = client_async_with_config(req, socket, Some(super::shared::ws_limits()))
                .await
                .map_err(|_| anyhow::anyhow!("engine handshake rejected"))?;
            Ok(ws)
        })
        .await?
    }
    pub async fn idle(&self) -> Result<bool> {
        let mut ws = self.open().await?;
        initialize(&mut ws, &hello(), &self.home).await?;
        if !counters(
            &call(&mut ws, "server/diagnostics", json!({})).await?,
            self.pid,
            None,
        ) {
            return Ok(false);
        }
        let mut cursor = Value::Null;
        let mut seen = HashSet::new();
        let mut ids = HashSet::new();
        loop {
            let page = call(
                &mut ws,
                "thread/loaded/list",
                json!({"limit":100,"cursor":cursor}),
            )
            .await?;
            let rows = page["data"].as_array().context("invalid thread page")?;
            for row in rows {
                let id = row
                    .as_str()
                    .filter(|v| !v.is_empty())
                    .context("invalid thread")?;
                ensure!(ids.insert(id.to_owned()), "duplicate thread");
            }
            cursor = page["nextCursor"].clone();
            if cursor.is_null() {
                break;
            }
            ensure!(
                !rows.is_empty()
                    && cursor.as_str().is_some_and(|s| !s.is_empty())
                    && seen.insert(cursor.clone()),
                "invalid cursor"
            );
        }
        for id in &ids {
            for method in ["thread/queue/list", "thread/backgroundTerminals/list"] {
                let result = call(&mut ws, method, json!({"threadId":id,"limit":1})).await?;
                if !result["data"].as_array().is_some_and(Vec::is_empty)
                    || !result["nextCursor"].is_null()
                {
                    return Ok(false);
                }
            }
        }
        Ok(counters(
            &call(&mut ws, "server/diagnostics", json!({})).await?,
            self.pid,
            Some(ids.len()),
        ))
    }
}
fn counters(result: &Value, pid: u32, loaded: Option<usize>) -> bool {
    let mut gauges = HashMap::new();
    let Some(rows) = result["gauges"].as_array() else {
        return false;
    };
    for row in rows {
        let Some(name) = row["name"].as_str() else {
            return false;
        };
        if gauges.insert(name, &row["value"]).is_some() {
            return false;
        }
    }
    let get = |name: &str| gauges.get(name).map(|v| v.as_f64().unwrap_or(f64::NAN));
    let live = get("core.threads.live").unwrap_or(0.);
    result["process"]["id"] == pid
        && get("app.requests.in_flight") == Some(1.)
        && get("app.requests.queued").unwrap_or(0.) == 0.
        && loaded.is_none_or(|n| live == n as f64)
        && get("core.turns.active").map_or(live == 0., |v| v == 0.)
}
fn hello() -> Value {
    json!({"clientInfo":{"name":"agent_chamber_bridge","version":"1"},"capabilities":{"experimentalApi":true}})
}

pub(super) async fn call(ws: &mut Socket, method: &str, params: Value) -> Result<Value> {
    let id = uid();
    timeout(Duration::from_secs(5), async {
        ws.send(Message::Text(
            json!({"method":method,"id":id,"params":params})
                .to_string()
                .into(),
        ))
        .await?;
        loop {
            let frame = ws.next().await.context("engine disconnected")??;
            if !frame.is_text() && !frame.is_binary() {
                continue;
            }
            let mut row: Value = serde_json::from_slice(frame.into_data().as_ref())?;
            if row["method"].is_string() {
                ensure!(row["id"].is_null(), "unexpected request during handoff");
                continue;
            }
            if row["id"] != id {
                continue;
            }
            ensure!(
                row["error"].is_null() && !row["result"].is_null(),
                "engine request rejected"
            );
            return Ok(row["result"].take());
        }
    })
    .await?
}
pub(super) async fn initialize(ws: &mut Socket, params: &Value, home: &Path) -> Result<()> {
    let result = call(ws, "initialize", params.clone()).await?;
    let actual = Path::new(result["codexHome"].as_str().context("missing profile")?);
    ensure!(
        actual.is_absolute() && dunce::canonicalize(actual)? == home,
        "unexpected profile"
    );
    ws.send(Message::Text(
        json!({"method":"initialized"}).to_string().into(),
    ))
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn idle_is_a_process_wide_observation() {
        let mut r =
            json!({"process":{"id":7},"gauges":[{"name":"app.requests.in_flight","value":1}]});
        assert!(counters(&r, 7, Some(0)));
        assert!(!counters(&r, 8, None));
        assert!(!counters(&r, 7, Some(1)));
        r["gauges"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name":"core.threads.live","value":1}));
        assert!(!counters(&r, 7, Some(1)));
        r["gauges"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name":"core.turns.active","value":0}));
        assert!(counters(&r, 7, Some(1)));
        r["gauges"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name":"app.requests.queued","value":1}));
        assert!(!counters(&r, 7, Some(1)));
    }
}
