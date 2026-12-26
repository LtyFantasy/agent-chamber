//! Local release records are authenticated by the account vault. All version
//! pointers and immutable image publication share one short, cross-process lock.
use super::*;
use fs2::FileExt;
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    time::Instant,
};
use tempfile::NamedTempFile;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Image {
    pub version: String,
    pub sha256: String,
}
impl Image {
    pub fn validate(&self) -> Result<()> {
        release::version(&self.version)?;
        ensure!(
            self.sha256.len() == 64
                && self
                    .sha256
                    .bytes()
                    .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f')),
            "invalid release digest"
        );
        Ok(())
    }
}

fn options() -> OpenOptions {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .mode(0o600);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    opts
}
fn regular(file: &File, private: bool) -> Result<(String, u64)> {
    let md = file.metadata()?;
    let (id, links) = crate::common::file_ref(file)?;
    ensure!(
        md.is_file() && (!private || links == 1),
        "unsafe release file"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            !private || md.uid() == unsafe { libc::geteuid() } && md.mode() & 0o077 == 0,
            "unexpected release owner or mode"
        );
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(md.file_attributes() & 0x400 == 0, "release reparse point");
    }
    Ok((id, md.len()))
}
fn lock(dir: &Path, name: &str, wait: bool) -> Result<File> {
    vault::private(dir, false)?;
    let path = dir.join(name);
    let file = options()
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)?;
    let id = regular(&file, true)?.0;
    let start = Instant::now();
    loop {
        match file.try_lock_exclusive() {
            Ok(()) => break,
            Err(error)
                if wait
                    && start.elapsed() < Duration::from_secs(3)
                    && (error.kind() == std::io::ErrorKind::WouldBlock
                        || error.raw_os_error() == fs2::lock_contended_error().raw_os_error()) =>
            {
                std::thread::sleep(Duration::from_millis(25))
            }
            Err(_) => bail!("another release operation is active"),
        }
    }
    ensure!(
        regular(&options().open(path)?, true)?.0 == id,
        "release lock changed"
    );
    Ok(file)
}
pub(super) fn transfer_lock(dir: &Path) -> Result<File> {
    vault::private(dir, false)?;
    lock(&dir.join("background"), "release-download.lock", false)
}

pub(super) fn digest(path: &Path, private: bool) -> Result<String> {
    ensure!(path.symlink_metadata()?.is_file(), "not a file");
    let mut file = options().open(path)?;
    let (id, len) = regular(&file, private)?;
    ensure!(
        len > 0 && len <= release::MAX_BYTES,
        "invalid executable size"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            !private || file.metadata()?.mode() & 0o100 != 0,
            "not executable"
        );
    }
    let mtime = file.metadata()?.modified()?;
    let mut buf = vec![0; 128 * 1024];
    let mut sha = Sha256::new();
    let mut total = 0;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total += n as u64;
        ensure!(total <= len, "executable changed");
        sha.update(&buf[..n]);
    }
    ensure!(
        total == len
            && file.metadata()?.modified()? == mtime
            && regular(&options().open(path)?, private)? == (id, len),
        "executable changed"
    );
    Ok(hex::encode(sha.finalize()))
}

pub(super) fn sync_image(file: &File) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o700))?;
    }
    file.sync_all()?;
    Ok(())
}
pub(super) struct Store {
    _guard: File,
    record: PathBuf,
    bin: PathBuf,
}
impl Store {
    pub fn lock(dir: &Path, create: bool) -> Result<Self> {
        vault::private(dir, create)?;
        let root = dir.join("background");
        vault::private(&root, create)?;
        let guard = lock(&root, "release-command.lock", true)?;
        let bin = dir.join("bin");
        vault::private(&bin, create)?;
        Ok(Self {
            _guard: guard,
            record: root.join("release.sealed"),
            bin,
        })
    }
    pub fn exists(&self) -> Result<bool> {
        match self.record.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
            Ok(_) => Ok(true),
        }
    }
    pub fn load(&self) -> Result<Channel> {
        Self::read_record(&self.record)
    }
    /// Observation only. save() atomically publishes a complete sealed record.
    /// A status reader need not wait for the potentially slow verification of
    /// candidate images. An unlink racing the file checks gets one locked read.
    pub(super) fn snapshot(dir: &Path) -> Result<Channel> {
        let root = dir.join("background");
        vault::private(dir, false)?;
        vault::private(&root, false)?;
        vault::private(&dir.join("bin"), false)?;
        Self::read_record(&root.join("release.sealed")).or_else(|_| Self::lock(dir, false)?.load())
    }
    fn read_record(path: &Path) -> Result<Channel> {
        let sealed = vault::read(path, 256 * 1024)?;
        let channel: Channel = serde_json::from_slice(&vault::protect(false, &sealed)?)?;
        channel.validate()?;
        Ok(channel)
    }
    pub fn save(&self, ch: &Channel) -> Result<()> {
        ch.validate()?;
        let sealed = vault::protect(true, &serde_json::to_vec(ch)?)?;
        ensure!(
            sealed.len() <= 256 * 1024,
            "too many pending image removals"
        );
        vault::atomic(&self.record, &sealed, true)
    }
    pub fn clear(&self) -> Result<()> {
        fs::remove_file(&self.record)?;
        Ok(())
    }
    pub fn path(&self, ch: &Channel, image: &Image) -> Result<PathBuf> {
        image.validate()?;
        let name = if image.sha256 == ch.manager.sha256 {
            "chamber-connector".to_owned()
        } else {
            format!("worker-{}", image.sha256)
        };
        Ok(self
            .bin
            .join(format!("{name}{}", std::env::consts::EXE_SUFFIX)))
    }
    pub fn verify(&self, ch: &Channel, image: &Image) -> Result<PathBuf> {
        let path = self.path(ch, image)?;
        ensure!(
            digest(&path, true)? == image.sha256,
            "untrusted installed image"
        );
        Ok(path)
    }
    pub fn copy_manager(&self, source: &Path, ch: &Channel) -> Result<()> {
        let target = self.path(ch, &ch.manager)?;
        if !target.try_exists()? {
            let mut temp = NamedTempFile::new_in(&self.bin)?;
            std::io::copy(
                &mut options().open(source)?.take(release::MAX_BYTES + 1),
                temp.as_file_mut(),
            )?;
            temp.flush()?;
            sync_image(temp.as_file())?;
            self.publish(Some(temp), ch, &ch.manager)?;
        }
        self.verify(ch, &ch.manager)
            .map_err(|_| anyhow!("occupied_manager"))?;
        Ok(())
    }
    pub fn publish(
        &self,
        temp: Option<NamedTempFile>,
        ch: &Channel,
        image: &Image,
    ) -> Result<bool> {
        let path = self.path(ch, image)?;
        vault::private(&self.bin, false)?;
        if let Some(temp) = temp {
            ensure!(
                temp.path().parent() == Some(&self.bin)
                    && digest(temp.path(), true)? == image.sha256,
                "release digest mismatch"
            );
            temp.persist_noclobber(&path)
                .map_err(|_| anyhow!("occupied image path"))?;
            #[cfg(unix)]
            File::open(&self.bin)?.sync_all()?;
            Ok(true)
        } else {
            self.verify(ch, image)?;
            Ok(false)
        }
    }
    pub fn delete(&self, ch: &Channel, image: &Image) -> Result<()> {
        let path = self.path(ch, image)?;
        match path.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
            Ok(_) => {}
        }
        self.verify(ch, image)?;
        fs::remove_file(&path)?;
        Ok(())
    }
    pub fn collect(&self, ch: &mut Channel) {
        let old = std::mem::take(&mut ch.retired);
        let n = old.len();
        for image in old {
            if !ch.images().any(|i| i.sha256 == image.sha256) && self.delete(ch, &image).is_err() {
                ch.retired.push(image)
            }
        }
        if n != ch.retired.len() {
            let _ = self.save(ch);
        }
    }
}
