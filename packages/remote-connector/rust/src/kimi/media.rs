//! AGENT-CODE-HOOK | Remote Harness §3.6, §12.17.
//! File reads require a current subscription's observed reference. Browser
//! copies are reusable only for the exact installation, project, prompt and file.
use super::*;
use crate::common::{image_mime, media_parts, read_media, safe_name};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::path::Component;

#[derive(Clone)]
pub(super) struct Scope {
    pub ctx: Context,
    pub grant: Grant,
    pub target: V,
    pub kap: Arc<Kap>,
    pub cancel: CancellationToken,
}
impl Scope {
    pub fn live(&self) -> bool {
        !self.cancel.is_cancelled() && self.ctx.allowed(&self.grant)
    }
    pub fn id(&self) -> &str {
        text(&self.target["nativeId"])
    }
    fn hash(&self, tail: V) -> String {
        let mut parts = json!([
            "kimi",
            self.target["installationId"],
            self.target["workspaceId"],
            self.target["nativeId"]
        ]);
        parts
            .as_array_mut()
            .unwrap()
            .extend_from_slice(array(&tail));
        media_parts(&parts)
    }
    fn receipt(&self, prompt: &str, file: &str) -> String {
        format!("kimi.input.{}", self.hash(json!([prompt, file])))
    }
    pub async fn inputs(&self, t: &Ticket) -> Result<V> {
        let a = t.action();
        let mut parts = vec![];
        if !text(&a["text"]).is_empty() {
            parts.push(json!({"type":"text","text":a["text"]}))
        }
        let mut ids = HashSet::new();
        for part in array(&a["attachments"]) {
            let id = field(part, "id")?;
            ensure!(
                ids.len() < 9
                    && ids.insert(id)
                    && uuid::Uuid::parse_str(id).is_ok()
                    && part.get("status").is_none_or(|v| *v == "ready")
                    && part
                        .get("size")
                        .is_none_or(|v| v.as_u64().is_some_and(|n| n <= MAX_FILE as u64))
                    && matches!(text(&part["kind"]), "file" | "image")
                    && self.kap.supports_files()
                    && t.current()
                    && self.live(),
                "invalid Kimi input"
            );
            let data = self.ctx.download(t.id(), part).await?;
            ensure!(
                t.current() && self.live() && part.get("size").is_none_or(|n| *n == data.len()),
                "expired input"
            );
            let image = part["kind"] == "image";
            let mime = if image {
                image_mime(&data).ok_or_else(|| anyhow!("invalid image"))?
            } else {
                part["mime"].as_str().unwrap_or("application/octet-stream")
            };
            let name = safe_name(field(part, "name")?);
            let file = self.kap.upload(&name, mime, data).await?;
            ensure!(t.current() && self.live(), "expired upload");
            self.ctx
                .save(&self.receipt(t.id(), text(&file["id"])), part)?;
            parts.push(if image{json!({"type":"image","name":name,"source":{"kind":"file","file_id":file["id"]}})}
            else{json!({"type":"file","name":name,"file_id":file["id"],"media_type":file["media_type"],"size":file["size"]})});
        }
        ensure!(!parts.is_empty(), "empty prompt");
        Ok(V::Array(parts))
    }
    pub async fn fetch(&self, t: &Ticket, r: Reference) -> Result<()> {
        ensure!(self.live() && t.current(), "inactive KAP");
        let bytes = match r.source {
            Source::File(f, size) => self.kap.download(self.id(), &f, size).await?,
            Source::Local(path) => {
                let grant = self.grant.clone();
                tokio::task::spawn_blocking(move || read_media(&grant, &path, false, None))
                    .await??
            }
            _ => bail!("invalid reference"),
        };
        ensure!(self.live() && t.current(), "expired fetch");
        self.ctx
            .upload(
                &self.target,
                t.id(),
                &r.name,
                image_mime(&bytes).unwrap_or("application/octet-stream"),
                bytes,
            )
            .await?;
        ensure!(self.live() && t.current(), "expired fetch");
        Ok(())
    }
    pub async fn defer(&self, part: &V, source: Source) -> Result<()> {
        ensure!(self.live(), "inactive image");
        self.kap.verify().await?;
        ensure!(self.live(), "expired image");
        let data = match source {
            Source::File(f, size) => self.kap.download(self.id(), &f, size).await?,
            Source::Inline(b) => STANDARD.decode(b)?,
            _ => bail!("invalid image"),
        };
        let mime = image_mime(&data).ok_or_else(|| anyhow!("invalid image bytes"))?;
        ensure!(data.len() <= MAX_FILE && self.live(), "image unavailable");
        self.ctx.defer_image(
            self.target.clone(),
            field(part, "id")?.into(),
            field(part, "name")?.into(),
            mime.into(),
            data,
        )
    }
}

#[derive(Clone)]
pub(super) enum Source {
    File(String, Option<u64>),
    Local(PathBuf),
    Inline(String),
}
#[derive(Clone)]
pub(super) struct Reference {
    message: String,
    name: String,
    source: Source,
}

fn link(root: &Path, raw: &str) -> Option<(PathBuf, Option<u64>)> {
    static LINE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)(?:#L|:)([0-9]+)(?:(?:-L?|:)[0-9]+)?$").unwrap());
    let capture = LINE.captures(raw);
    let line = capture
        .as_ref()
        .and_then(|c| c[1].parse().ok())
        .filter(|&v| v > 0 && v <= 9_007_199_254_740_991u64);
    let raw = if let Some(c) = capture {
        &raw[..c.get(0)?.start()]
    } else {
        raw
    };
    let mut decoded = if raw
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("file:///"))
    {
        url::Url::parse(raw)
            .ok()?
            .to_file_path()
            .ok()?
            .to_str()?
            .to_owned()
    } else {
        percent_encoding::percent_decode_str(raw)
            .decode_utf8()
            .ok()?
            .into_owned()
    };
    if cfg!(windows) && decoded.starts_with('/') && decoded.as_bytes().get(2) == Some(&b':') {
        decoded.remove(0);
    }
    if decoded.is_empty()
        || decoded.starts_with('#')
        || decoded.contains('?')
        || decoded.chars().any(|c| c < ' ')
        || ["//", "\\\\", "/\\", "\\/"]
            .iter()
            .any(|&v| decoded.starts_with(v))
    {
        return None;
    }
    let path = root.join(&decoded);
    let mut clean = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => {
                clean.pop().then_some(())?;
            }
            Component::CurDir => {}
            Component::Normal(s)
                if s.eq_ignore_ascii_case(".chamber-attachments") || s.to_str()?.contains(':') =>
            {
                return None
            }
            _ => clean.push(c),
        }
    }
    if clean == root || !clean.starts_with(root) {
        return None;
    }
    Some((clean, line))
}
fn inline(v: &V) -> Option<Source> {
    let (prefix, bytes) = v.as_str()?.split_once(',')?;
    if bytes.len() > MAX_FILE.div_ceil(3) * 4
        || !matches!(
            prefix.to_ascii_lowercase().as_str(),
            "data:image/png;base64"
                | "data:image/jpeg;base64"
                | "data:image/webp;base64"
                | "data:image/gif;base64"
        )
    {
        return None;
    }
    Some(Source::Inline(bytes.to_owned()))
}

#[derive(Default)]
pub(super) struct Media {
    pub scope: Option<Scope>,
    references: HashMap<String, Reference>,
    order: VecDeque<String>,
    partial: HashMap<String, Vec<V>>,
    pub jobs: HashMap<String, Source>,
}
impl Media {
    pub fn capabilities(&self) -> Option<V> {
        let enabled = self.scope.as_ref()?.kap.supports_files();
        Some(json!({"images":enabled,"files":enabled,"fetch":true}))
    }
    fn remember(&mut self, id: String, mid: &str, name: &str, source: Source) {
        let r = Reference {
            message: mid.into(),
            name: name.into(),
            source,
        };
        if self.references.insert(id.clone(), r).is_none() {
            self.order.push_back(id)
        }
        if self.order.len() > 4096 {
            self.references.remove(&self.order.pop_front().unwrap());
        }
    }
    pub fn reference(&self, a: &V) -> Option<Reference> {
        self.references
            .get(text(&a["attachmentId"]))
            .filter(|r| a["messageId"] == r.message && a.get("offset").is_none_or(|v| *v == 0))
            .cloned()
    }
    pub fn project(&mut self, msg: &mut V, raw: &V) {
        let Some(scope) = self.scope.clone() else {
            return;
        };
        let mid = text(&msg["messageId"]);
        let tool =
            msg["role"] == "tool" && (raw["type"] == "tool_call" || raw.get("type").is_none());
        if msg["status"] == "streaming" {
            if tool && raw["media"].is_array() {
                let ids = array(&raw["media"])
                    .iter()
                    .take(9)
                    .map(|m| {
                        if m["kind"] == "image" && kap::valid_file(text(&m["file_id"])) {
                            json!({"kind":"image","file_id":m["file_id"]})
                        } else {
                            V::Null
                        }
                    })
                    .collect();
                if self.partial.len() >= 256 {
                    self.partial.retain(|id, _| id == mid)
                }
                self.partial.insert(mid.into(), ids);
            }
            return;
        }
        if !scope.live() {
            return;
        }
        let user = msg["role"] == "user" && raw["type"] == "user_message";
        let cached = self.partial.remove(mid);
        let items = if user {
            array(&raw["attachments"])
        } else if tool {
            raw["media"]
                .as_array()
                .map(Vec::as_slice)
                .or(cached.as_deref())
                .unwrap_or_default()
        } else {
            &[]
        };
        let mut out = vec![];
        let enabled = scope.kap.supports_files();
        for (i, item) in items.iter().take(9).enumerate() {
            let image = item["kind"] == "image";
            if !image && !(user && item["kind"] == "file") {
                continue;
            }
            let file = item["file_id"].as_str().filter(|f| kap::valid_file(f));
            let size = native::count(&item["size"]);
            if let Some(f) = file.filter(|_| user) {
                let previous = array(&raw["prompt_ids"])
                    .iter()
                    .take(32)
                    .filter_map(V::as_str)
                    .filter(|p| p.len() <= 128)
                    .filter_map(|p| scope.ctx.load(&scope.receipt(p, f)))
                    .find(|c| c["kind"] == item["kind"] && size.is_none_or(|v| c["size"] == v));
                if let Some(copy) = previous {
                    if !out.iter().any(|a: &V| a["id"] == copy["id"]) {
                        out.push(copy)
                    }
                    continue;
                }
            }
            let name = item["name"]
                .as_str()
                .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 512)
                .map(safe_name)
                .unwrap_or_else(|| {
                    if image {
                        "image.png".into()
                    } else {
                        "attachment".into()
                    }
                });
            let id = scope.hash(json!(["media", mid, i, file.unwrap_or("inline")]));
            let mut part = json!({"id":id,"name":name,"kind":if image{"image"}else{"reference"}});
            let src = if enabled && size.is_none_or(|s| s <= MAX_FILE as u64) {
                if let Some(file) = file {
                    Some(Source::File(file.into(), size))
                } else if image {
                    inline(&item["url"])
                } else {
                    None
                }
            } else {
                None
            };
            if !image {
                optional(&mut part, "size", size)
            }
            if image {
                if let Some(saved) = scope
                    .ctx
                    .load(&format!("media.{id}"))
                    .filter(|v| v["id"] == id && v["kind"] == "image")
                {
                    out.push(saved);
                    continue;
                }
            }
            match src {
                Some(source) if image && self.jobs.len() < 128 => {
                    self.jobs.insert(id, source);
                    part["status"] = json!("pending")
                }
                Some(source) if !image => self.remember(id, mid, &name, source),
                _ => part["status"] = json!("unavailable"),
            }
            out.push(part);
        }
        if matches!(text(&msg["role"]), "user" | "assistant") {
            static MARKDOWN: LazyLock<Regex> = LazyLock::new(|| {
                Regex::new(r"\[[^\]\r\n]{0,256}\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))\s*\)").unwrap()
            });
            let body = text(&msg["text"]);
            for cap in MARKDOWN.captures_iter(body) {
                if out.len() >= 9 {
                    break;
                }
                let Some((path, line)) = link(
                    &scope.grant.cwd,
                    cap.get(1).or_else(|| cap.get(2)).unwrap().as_str(),
                ) else {
                    continue;
                };
                let name = safe_name(&path.to_string_lossy());
                let index = body[..cap.get(0).unwrap().start()].encode_utf16().count();
                let id = scope.hash(json!(["link", mid, index, path]));
                let mut part = json!({"id":id,"kind":"reference","name":name});
                optional(&mut part, "line", line);
                self.remember(id, mid, &name, Source::Local(path));
                out.push(part)
            }
        }
        if !out.is_empty() {
            msg["attachments"] = V::Array(out)
        }
    }
}
