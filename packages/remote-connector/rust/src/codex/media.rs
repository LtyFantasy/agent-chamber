//! AGENT-CODE-HOOK | Remote Harness §3.6, §12.7, §12.10.
//! Only typed images may be copied immediately. File links stay opaque to
//! the browser. Fetch must refer to one previously projected message.
use super::*;
use base64::Engine;
use common::{image_mime, media_id, read_media, safe_name, save_copy, ATTACHMENT_LIMIT};
use regex::Regex;
use std::{collections::VecDeque, sync::LazyLock};

#[derive(Clone)]
enum Source {
    File(PathBuf),
    Output(Arc<[u8]>),
    Deferred(String),
}
#[derive(Clone)]
pub(super) struct Reference {
    message: String,
    name: String,
    source: Source,
}
impl Reference {
    fn size(&self) -> usize {
        if let Source::Output(b) = &self.source {
            b.len()
        } else {
            0
        }
    }
}
#[derive(Default)]
pub(super) struct Media {
    refs: HashMap<String, Reference>,
    order: VecDeque<String>,
    size: usize,
    pub images: HashMap<String, Image>,
    pub stop: CancellationToken,
}
pub(super) struct Image {
    path: Option<PathBuf>,
    url: V,
    reference: V,
    native_input: bool,
    index: usize,
    turn: V,
    message: String,
}
fn folder(grant: &Grant, target: &V) -> PathBuf {
    grant
        .cwd
        .join(".chamber-attachments")
        .join(media_id(target, "session", 0))
}
fn copy_key(base: &Path, id: &str) -> String {
    format!("codex.input.{}", common::media_parts(&json!([base, id])))
}
fn restored(ctx: &Context, base: &Path, path: &Path, kind: &str) -> Option<V> {
    let mut rel = path.strip_prefix(base).ok()?.iter();
    let id = rel.next()?.to_str()?;
    let name = rel.next()?.to_str()?;
    if rel.next().is_some() || !uuid(id) {
        return None;
    }
    let v = ctx.load(&copy_key(base, id))?;
    let part = &v["part"];
    (part["id"] == id && part["kind"] == kind && safe_name(s(&part["name"])) == name)
        .then(|| part.clone())
}
static LINK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[[^\]\r\n]{0,256}\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))\s*\)").unwrap()
});
static LINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:#L|:)([0-9]+)(?:(?:-L?|:)[0-9]+)?$").unwrap());

fn local_link(root: &Path, raw: &str) -> Option<(PathBuf, Option<u64>)> {
    let (value, line) = if let Some(c) = LINE.captures(raw) {
        (
            &raw[..c.get(0)?.start()],
            c[1].parse()
                .ok()
                .filter(|&n| n > 0 && n <= 9007199254740991),
        )
    } else {
        (raw, None)
    };
    let decoded = if value
        .get(..8)
        .is_some_and(|s| s.eq_ignore_ascii_case("file:///"))
    {
        let url = url::Url::parse(value).ok()?;
        if url.host().is_some() {
            return None;
        }
        url.to_file_path().ok()?.to_str()?.to_owned()
    } else {
        percent_encoding::percent_decode_str(value)
            .decode_utf8()
            .ok()?
            .into_owned()
    };
    let mut value = decoded.as_str();
    if cfg!(windows) && value.starts_with('/') && value.as_bytes().get(2) == Some(&b':') {
        value = &value[1..];
    }
    if value.is_empty()
        || value.starts_with('#')
        || value.contains('?')
        || value.chars().any(|c| c < ' ')
        || value
            .chars()
            .take(2)
            .filter(|c| matches!(c, '/' | '\\'))
            .count()
            == 2
    {
        return None;
    }
    let body = if cfg!(windows)
        && value.as_bytes().get(1) == Some(&b':')
        && Path::new(value).is_absolute()
    {
        &value[2..]
    } else {
        value
    };
    if body.contains(':') {
        return None;
    }
    let mut path = PathBuf::new();
    for c in root.join(value).components() {
        match c {
            std::path::Component::ParentDir => {
                if !path.pop() {
                    return None;
                }
            }
            std::path::Component::CurDir => {}
            _ => path.push(c),
        }
    }
    (path != root && path.starts_with(root)).then_some((path, line))
}

impl Media {
    pub fn clear(&mut self) {
        self.stop.cancel();
        *self = Self::default();
    }
    pub fn remember(&mut self, id: &str, item: Reference) {
        if let Some(prev) = self.refs.remove(id) {
            self.size -= prev.size();
        } else {
            self.order.push_back(id.into());
        }
        self.size += item.size();
        self.refs.insert(id.into(), item);
        while self.refs.len() > 4096 || self.size > 32 << 20 {
            if let Some(key) = self.order.pop_front() {
                self.size -= self.refs.remove(&key).unwrap().size();
            }
        }
    }
    pub fn reference(&self, a: &V) -> Option<Reference> {
        self.refs
            .get(s(&a["attachmentId"]))
            .filter(|r| r.message == a["messageId"])
            .cloned()
    }
    pub fn project(&mut self, ctx: &Context, g: &Grant, target: &V, m: &mut V, item: &V) {
        let message = s(&m["messageId"]).to_owned();
        let base = folder(g, target);
        let mut attachments = Vec::<V>::new();
        let mut push = |part: V| {
            if attachments.len() < 9 && !attachments.iter().any(|a| a["id"] == part["id"]) {
                attachments.push(part);
            }
            attachments.len() >= 9
        };
        let mut image = |part: &V, index: usize, native_input: bool| {
            let path = part["path"]
                .as_str()
                .filter(|_| native_input || item["type"] == "imageGeneration")
                .map(PathBuf::from);
            if native_input {
                if let Some(copy) = path
                    .as_deref()
                    .and_then(|p| restored(ctx, &base, p, "image"))
                {
                    return push(copy);
                }
            }
            let id = media_id(target, &message, index);
            if let Some(cached) = ctx.load(&format!("media.{id}")) {
                return push(cached);
            }
            let name = path
                .as_ref()
                .map(|p| safe_name(&p.to_string_lossy()))
                .unwrap_or_else(|| "image.png".into());
            let pending = json!({"id":id,"name":name,"kind":"image","status":"pending"});
            self.images.insert(
                id,
                Image {
                    path,
                    url: part["url"].clone(),
                    reference: part["imageRef"].clone(),
                    native_input,
                    index,
                    turn: m["turnId"].clone(),
                    message: message.clone(),
                },
            );
            push(pending)
        };
        let streaming = m["status"] == "streaming";
        if item["type"] == "userMessage" {
            for (index, part) in array(&item["content"]).iter().enumerate() {
                if matches!(s(&part["type"]), "image" | "localImage")
                    && image(part, index, part["type"] == "localImage")
                {
                    break;
                }
            }
        } else if item["type"] == "imageGeneration" && !streaming {
            let part = if !item["imageRef"].is_null() {
                json!({"imageRef":item["imageRef"]})
            } else if item["result"].is_string() {
                json!({"url":item["result"]})
            } else {
                json!({"path":item["savedPath"]})
            };
            image(&part, 0, false);
        } else if item["type"] == "commandExecution" {
            let id = media_id(target, &message, 0);
            let mut part = json!({"id":id,"name":"output.txt","kind":"output","mime":"text/plain"});
            let source = if item["outputDeferred"] == true {
                Some(Source::Deferred(s(&m["turnId"]).into()))
            } else if !streaming && !s(&item["aggregatedOutput"]).is_empty() {
                let output = s(&item["aggregatedOutput"]).as_bytes();
                part["size"] = json!(output.len());
                Some(Source::Output(output.into()))
            } else {
                None
            };
            if let Some(source) = source {
                self.remember(
                    &id,
                    Reference {
                        message: message.clone(),
                        name: "output.txt".into(),
                        source,
                    },
                );
                if !self.refs.contains_key(&id) {
                    part["status"] = json!("unavailable");
                }
                push(part);
            }
        }
        if item["type"] == "userMessage" || (!streaming && item["type"] == "agentMessage") {
            let text = s(&m["text"]);
            let mut display = text.to_owned();
            for caps in LINK.captures_iter(text) {
                if attachments.len() >= 9 {
                    break;
                }
                let matched = caps.get(0).unwrap();
                let Some((path, line)) = local_link(
                    &g.cwd,
                    caps.get(1).or_else(|| caps.get(2)).unwrap().as_str(),
                ) else {
                    continue;
                };
                if item["type"] == "userMessage" {
                    if let Some(copy) = restored(ctx, &base, &path, "file") {
                        if !attachments.iter().any(|a| a["id"] == copy["id"]) {
                            attachments.push(copy);
                        }
                        display = display
                            .replacen(matched.as_str(), "", 1)
                            .trim_end()
                            .to_owned();
                        continue;
                    }
                }
                if path
                    .iter()
                    .any(|x| x.eq_ignore_ascii_case(".chamber-attachments"))
                {
                    continue;
                }
                let id = media_id(
                    target,
                    &message,
                    9 + text[..matched.start()].encode_utf16().count(),
                );
                let name = safe_name(&path.to_string_lossy());
                let mut part = json!({"id":id,"name":name,"kind":"reference"});
                if let Some(n) = line {
                    part["line"] = json!(n);
                }
                self.remember(
                    &id,
                    Reference {
                        message: message.clone(),
                        name,
                        source: Source::File(path),
                    },
                );
                attachments.push(part);
            }
            m["text"] = json!(display);
        }
        if !attachments.is_empty() {
            m["attachments"] = V::Array(attachments);
        }
    }
}

impl Image {
    pub async fn defer(
        self,
        ctx: &Context,
        g: &Grant,
        target: &V,
        id: &str,
        rpc: &Rpc,
        stop: &CancellationToken,
    ) -> Result<()> {
        ensure!(ctx.allowed(g) && !stop.is_cancelled(), "image expired");
        let mut url = self.url;
        let r = self.reference;
        if !r.is_null() {
            ensure!(
                r["turnId"] == self.turn && r["itemId"] == self.message && r["index"] == self.index,
                "invalid image reference"
            );
            let mut params = json!({"threadId":target["nativeId"],"turnId":self.turn,"itemId":self.message,"index":self.index});
            if r["sourceKey"].is_string() {
                params["sourceKey"] = r["sourceKey"].clone();
            }
            let mut data = rpc
                .call("thread/images/read", params)
                .await
                .map_err(|_| anyhow::anyhow!("image refused"))?;
            url = if data["url"].is_string() {
                data["url"].take()
            } else {
                data["result"].take()
            };
        }
        ensure!(!stop.is_cancelled() && ctx.allowed(g), "expired");
        let bytes = if let Some(path) = &self.path {
            read_media(g, path, self.native_input, None)?
        } else {
            let raw = s(&url);
            let data = if let Some((prefix, data)) = raw.split_once(',') {
                ensure!(
                    matches!(
                        prefix.to_ascii_lowercase().as_str(),
                        "data:image/png;base64"
                            | "data:image/jpeg;base64"
                            | "data:image/gif;base64"
                            | "data:image/webp;base64"
                    ),
                    "not inline"
                );
                data
            } else {
                raw
            };
            ensure!(
                data.len() <= ATTACHMENT_LIMIT.div_ceil(3) * 4,
                "image too large"
            );
            base64::engine::general_purpose::STANDARD
                .decode(data)
                .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(data))?
        };
        let mime = image_mime(&bytes).context("invalid image")?;
        let name = self
            .path
            .map(|p| safe_name(&p.to_string_lossy()))
            .unwrap_or_else(|| format!("image.{}", &mime[6..]));
        ensure!(
            bytes.len() <= ATTACHMENT_LIMIT && ctx.allowed(g) && !stop.is_cancelled(),
            "expired"
        );
        ctx.defer_image(target.clone(), id.into(), name, mime.into(), bytes)
    }
}

impl Reference {
    pub async fn fetch(
        &self,
        ctx: &Context,
        g: &Grant,
        t: &Ticket,
        rpc: &Rpc,
        stop: &CancellationToken,
    ) -> Result<Option<Self>> {
        let valid =
            || ctx.allowed(g) && !stop.is_cancelled() && t.current() && !rpc.stop.is_cancelled();
        ensure!(valid(), "expired");
        let offset = t
            .action()
            .get("offset")
            .map(|o| o.as_u64().context("invalid offset"))
            .transpose()?
            .unwrap_or(0) as usize;
        let mut cached = None;
        let (bytes, mime) = if let Source::File(path) = &self.source {
            ensure!(offset == 0, "file offset");
            let bytes = read_media(g, path, false, None)?;
            let mime = image_mime(&bytes).unwrap_or("application/octet-stream");
            (bytes, mime)
        } else {
            let data: Arc<[u8]> = match &self.source {
                Source::Deferred(turn) => {
                    let data=rpc.call("thread/items/read",json!({"threadId":t.target()["nativeId"],"turnId":turn,"itemIds":[self.message],"deferImages":true})).await.map_err(|_|anyhow::anyhow!("missing output"))?;
                    let row = &data["data"][0];
                    ensure!(
                        row["turnId"] == *turn
                            && row["item"]["type"] == "commandExecution"
                            && row["item"]["id"] == self.message,
                        "foreign output"
                    );
                    let data: Arc<[u8]> = s(&row["item"]["aggregatedOutput"]).as_bytes().into();
                    cached = Some(Self {
                        source: Source::Output(data.clone()),
                        ..self.clone()
                    });
                    data
                }
                Source::Output(data) => data.clone(),
                _ => unreachable!(),
            };
            ensure!(offset < data.len(), "invalid offset");
            (
                data[offset..data.len().min(offset + 32768)].to_vec(),
                "text/plain",
            )
        };
        ensure!(valid(), "expired");
        ctx.upload(t.target(), t.id(), &self.name, mime, bytes)
            .await?;
        Ok(cached)
    }
}
pub(super) async fn inputs(
    ctx: &Context,
    g: &Grant,
    t: &Ticket,
    stop: &CancellationToken,
) -> Result<V> {
    let valid = || ctx.allowed(g) && !stop.is_cancelled() && t.current();
    let base = folder(g, t.target());
    let mut inputs = vec![];
    let mut text = s(&t.action()["text"]).to_owned();
    let parts = array(&t.action()["attachments"]);
    let mut unique = HashSet::new();
    ensure!(parts.len() <= 9, "too many attachments");
    for part in parts {
        let id = s(&part["id"]);
        ensure!(
            valid()
                && uuid(id)
                && unique.insert(id)
                && matches!(s(&part["kind"]), "file" | "image")
                && !s(&part["name"]).is_empty()
                && (part["status"].is_null() || part["status"] == "ready"),
            "invalid copy"
        );
        let name = safe_name(s(&part["name"]));
        let expected = base.join(id).join(&name);
        let key = copy_key(&base, id);
        let saved = ctx.load(&key);
        if !saved.is_some_and(|v| {
            v["part"] == *part && offline::stamp(&expected).is_ok_and(|st| v["stamp"] == st)
        }) {
            let bytes = ctx.download(t.id(), part).await?;
            ensure!(
                valid()
                    && part.get("size").is_none_or(|n| *n == bytes.len())
                    && (part["kind"] != "image" || image_mime(&bytes).is_some()),
                "invalid content"
            );
            let path = save_copy(g, &base, part, &bytes)?;
            ensure!(path == expected, "wrong path");
            ctx.save(&key, &json!({"part":part,"stamp":offline::stamp(&path)?}))?;
        }
        ensure!(valid(), "expired");
        if part["kind"] == "image" {
            inputs.push(json!({"type":"localImage","path":expected}));
        } else {
            if !text.is_empty() {
                text.push_str("\n\n");
            }
            let link = expected
                .to_str()
                .context("path encoding")?
                .replace(std::path::MAIN_SEPARATOR, "/")
                .replace('%', "%25")
                .replace('#', "%23");
            text.push_str(&format!("[{}](<{link}>)", name.replace(['[', ']'], "_")));
        }
    }
    if !text.is_empty() {
        inputs.insert(0, json!({"type":"text","text":text}));
    }
    ensure!(!inputs.is_empty(), "empty input");
    Ok(V::Array(inputs))
}
