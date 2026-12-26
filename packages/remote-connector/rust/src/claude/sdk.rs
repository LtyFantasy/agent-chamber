//! Short-lived SDK helper. The interpreter gets a read-only probe first.
//! The title is sent over stdin only after a fresh worker authorization.
use super::*;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[derive(Clone, PartialEq)]
pub(super) struct Source {
    pub runtime: String,
    pub stamp: files::Stamp,
    pub path: PathBuf,
    pub cwd: PathBuf,
    pub sid: String,
    pub custom: Option<String>,
    pub title: Option<String>,
}
impl Source {
    pub fn read(home: &Path, e: &Session) -> Result<Self> {
        ensure!(e.opened && e.identity.is_some(), "unopened history");
        let file = e.file.as_ref().context("missing transcript")?;
        files::check_path(home, file, &e.sid)?;
        let cwd = &e.grant.cwd;
        files::canonical(cwd)?;
        let slug: String = cwd
            .to_str()
            .context("project path")?
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect();
        let expected = home
            .join("projects")
            .join(&slug)
            .join(format!("{}.jsonl", e.sid));
        ensure!(
            slug.len() <= 200 && files::same(&expected, file),
            "unexpected Claude project"
        );
        let stamp = files::stamp(file)?;
        let tail = files::read(file, &e.sid, files::Range::Back(None), 65536)?;
        ensure!(
            Some(stamp.id) == e.identity
                && stamp.id == tail.id
                && tail.next == stamp.len
                && stamp.len > 0,
            "incomplete transcript"
        );
        let row = files::summary(file, &e.sid, stamp.id)?;
        ensure!(
            files::same(cwd, &row.cwd) && stamp == files::stamp(file)?,
            "changed session"
        );
        Ok(Self {
            runtime: e.runtime.clone(),
            stamp,
            path: file.clone(),
            cwd: cwd.clone(),
            sid: e.sid.clone(),
            custom: row.custom,
            title: row.title,
        })
    }
    pub fn apply(&self, e: &mut Session) {
        e.rename = true;
        if let Some(title) = &self.title {
            e.title = title.clone();
        }
        e.custom = self.custom.clone();
    }
}

fn python(ctx: &Context) -> Result<PathBuf> {
    let path = std::env::var_os("CHAMBER_CLAUDE_PYTHON")
        .map(PathBuf::from)
        .unwrap_or_else(|| super::bundle::interpreter(ctx));
    ensure!(path.is_absolute() && path.is_file(), "missing Claude SDK");
    Ok(path)
}

/// The caller maps failures after the write boundary to "unknown".
pub(super) struct Client {
    child: tokio::process::Child,
    stdout: BufReader<tokio::process::ChildStdout>,
}
impl Client {
    pub async fn start(ctx: &Context, home: &Path, source: &Source) -> Result<Self> {
        let mut cmd = native::command(&python(ctx)?);
        // No project code, system PATH, SDK API key, provider config or user
        // site-packages may be loaded by this metadata-only process.
        cmd.env_clear()
            .env("CLAUDE_CONFIG_DIR", home)
            .env("PATH", "")
            .env("HOME", ctx.home())
            .env("USERPROFILE", ctx.home());
        for k in [
            "SYSTEMROOT",
            "WINDIR",
            "TEMP",
            "TMP",
            "TMPDIR",
            "LOCALAPPDATA",
            "APPDATA",
        ] {
            if let Some(v) = std::env::var_os(k) {
                cmd.env(k, v);
            }
        }
        let mut child = cmd
            .args(["-I", "-B", "-X", "utf8", "-c", include_str!("sdk.py")])
            .current_dir(home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut stdout = BufReader::new(child.stdout.take().context("SDK stdout")?);
        let body = json!({"path":source.path,"cwd":source.cwd,"sid":source.sid,"custom":source.custom,
            "size":source.stamp.len,"ino":source.stamp.id.ino,"dev":source.stamp.id.dev});
        let mut line = String::new();
        timeout(Duration::from_secs(10), async {
            child
                .stdin
                .as_mut()
                .context("SDK stdin")?
                .write_all(format!("{body}\n").as_bytes())
                .await?;
            stdout.read_line(&mut line).await?;
            ensure!(line.trim_end() == "ready", "SDK lookup failed");
            Ok::<_, anyhow::Error>(())
        })
        .await??;
        Ok(Self { child, stdout })
    }

    pub async fn finish(mut self, title: Option<&str>) -> Result<()> {
        timeout(Duration::from_secs(5), async {
            let mut stdin = self.child.stdin.take().context("SDK stdin")?;
            if let Some(title) = title {
                let command = json!({"title":title});
                stdin.write_all(format!("{command}\n").as_bytes()).await?;
            }
            drop(stdin);
            let mut line = String::new();
            if title.is_some() {
                self.stdout.read_line(&mut line).await?;
                ensure!(line.trim_end() == "confirmed", "SDK rename unconfirmed");
            }
            ensure!(self.child.wait().await?.success(), "SDK exit");
            Ok::<_, anyhow::Error>(())
        })
        .await?
    }
}
