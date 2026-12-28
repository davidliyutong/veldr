//! Ordinary file operations are complete on the machine. The transport
//! supplies framing and counters, not a second authority for publication.
mod pending;
#[cfg(test)]
mod tests;
mod upload;
use crate::{compute_file_prefix_fd, PrefixOptions, PrefixProof, WorkToken};
use pending::Pending;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io,
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt},
    sync::Semaphore,
    task::spawn_blocking,
};
pub use upload::{receive, Progress};

const MAX_FILE: u64 = 64 << 30;
const MAX_HEADER: usize = 1 << 20;
const MAX_SAFE: u64 = (1 << 53) - 1;

#[derive(Deserialize, Serialize, Default, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    #[default]
    Overwrite,
    Rename,
    Skip,
    Fail,
}

#[derive(Deserialize)]
struct Request {
    op: String,
    action: Option<String>,
    path: Option<String>,
    #[serde(default)]
    offset: u64,
    length: Option<i64>,
    max_size: Option<i64>,
    #[serde(default)]
    verify_prefix: bool,
    #[serde(default)]
    mkdirs: bool,
    #[serde(default)]
    unique: bool,
    #[serde(default)]
    guarded: bool,
    #[serde(default)]
    early_reply: bool,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    upload_mode: Mode,
    upload_id: Option<String>,
    total_bytes: Option<u64>,
    mtime_ms: Option<f64>,
    source_fingerprint: Option<String>,
}

#[derive(Debug)]
struct Failure {
    code: &'static str,
    detail: Option<String>,
}
impl Failure {
    fn new(code: &'static str) -> Self {
        Self { code, detail: None }
    }
    fn offset(actual: u64) -> Self {
        Self {
            code: "offset_mismatch",
            detail: Some(actual.to_string()),
        }
    }
    fn reply(self) -> Value {
        let mut r = json!({"ok":false,"code":self.code,"error":self.code});
        if let Some(d) = self.detail {
            r["detail"] = d.into();
        }
        r
    }
}
impl From<io::Error> for Failure {
    fn from(e: io::Error) -> Self {
        let code = match e.raw_os_error() {
            Some(libc::ENOSPC | libc::EDQUOT) => "no_space",
            Some(libc::EROFS) => "read_only_fs",
            Some(libc::EACCES | libc::EPERM) => "denied",
            Some(libc::ENOTDIR | libc::ENOENT) => "not_found",
            Some(libc::EISDIR) => "is_dir",
            Some(libc::ELOOP) => "conflict",
            Some(libc::EEXIST) => "exists",
            _ => match e.kind() {
                io::ErrorKind::NotFound => "not_found",
                io::ErrorKind::WouldBlock => "busy",
                io::ErrorKind::PermissionDenied => "denied",
                io::ErrorKind::AlreadyExists => "exists",
                io::ErrorKind::StorageFull => "no_space",
                io::ErrorKind::FileTooLarge => "too_large",
                io::ErrorKind::TimedOut
                | io::ErrorKind::UnexpectedEof
                | io::ErrorKind::ConnectionReset
                | io::ErrorKind::ConnectionAborted
                | io::ErrorKind::BrokenPipe
                | io::ErrorKind::NotConnected => "interrupted",
                _ => "failed",
            },
        };
        Self::new(code)
    }
}
impl From<machine_sys::SysError> for Failure {
    fn from(e: machine_sys::SysError) -> Self {
        io::Error::from_raw_os_error(e.errno).into()
    }
}
impl From<tokio::task::JoinError> for Failure {
    fn from(_: tokio::task::JoinError) -> Self {
        Self::new("failed")
    }
}
type Result<T> = std::result::Result<T, Failure>;
fn invalid() -> Failure {
    Failure::new("bad_params")
}

fn expand(home: &Path, path: &str) -> Result<PathBuf> {
    if path.is_empty() || path.contains('\0') {
        return Err(invalid());
    }
    let raw = match path {
        "~" => home.to_path_buf(),
        _ if path.starts_with("~/") => home.join(path[2..].trim_start_matches('/')),
        _ => home.join(path),
    };
    let mut clean = PathBuf::from("/");
    for c in raw.components() {
        match c {
            Component::ParentDir => {
                clean.pop();
            }
            Component::Normal(name) => clean.push(name),
            _ => (),
        }
    }
    Ok(clean)
}

fn stat(path: &Path, m: &Metadata, link: bool, list: bool) -> Value {
    let mtime = m.mtime() as f64 * 1000. + m.mtime_nsec() as f64 / 1e6;
    let name = path
        .file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy();
    let mut r = json!({"name":name,"size":m.len(),"mode":m.mode()&0o777,"mtime":mtime.floor() as i64,"is_dir":m.is_dir()});
    if m.ino() <= MAX_SAFE {
        r["ino"] = m.ino().into();
    }
    if link {
        r["is_link"] = true.into();
    }
    if !list {
        r["path"] = json!(path);
        if !m.is_dir() {
            let ctime = m.ctime() as f64 * 1000. + m.ctime_nsec() as f64 / 1e6;
            let stamp = format!(
                "{}:{}:{}:{ctime}:{mtime}:{}",
                m.dev(),
                m.ino(),
                m.mode(),
                m.len()
            );
            r["stamp"] = hex::encode(&Sha256::digest(stamp)[..16]).into();
        }
    }
    r
}

fn entry(path: &Path, list: bool) -> Result<Value> {
    let meta = path.symlink_metadata()?;
    let link = meta.is_symlink();
    let meta = if link {
        path.metadata().unwrap_or(meta)
    } else {
        meta
    };
    Ok(stat(path, &meta, link, list))
}

fn listing(path: &Path) -> Result<(Value, Vec<u8>)> {
    let mut entries = Vec::new();
    for file in fs::read_dir(path)?.take(20000) {
        let file = file?;
        if let Ok(v) = entry(&file.path(), true) {
            entries.push(v);
        }
    }
    entries.sort_unstable_by(|a, b| {
        b["is_dir"]
            .as_bool()
            .cmp(&a["is_dir"].as_bool())
            .then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
    });
    let mut reply = json!({"ok":true,"stat":{"name":path.file_name().unwrap_or(path.as_os_str()).to_string_lossy(),"path":path,"size":0,"mode":0,"mtime":0,"is_dir":true}});
    let bytes = serde_json::to_vec(&entries).map_err(|_| invalid())?;
    if bytes.len() <= 32 << 10 {
        reply["entries"] = entries.into();
        Ok((reply, Vec::new()))
    } else {
        reply["entries_length"] = bytes.len().into();
        Ok((reply, bytes))
    }
}

fn prefix(file: &File, offset: u64, cancel: &WorkToken) -> Result<String> {
    let proof = compute_file_prefix_fd(
        file.as_raw_fd(),
        offset,
        PrefixOptions {
            max_full_prefix_bytes: offset,
            ..Default::default()
        },
        Some(&cancel.flag()),
    )?;
    if let Some(PrefixProof::Full { sha256, .. }) = proof {
        Ok(sha256)
    } else {
        Err(Failure::new("upload_mismatch"))
    }
}

enum Output {
    Reply(Value),
    Entries(Value, Vec<u8>),
    File(Value, File, u64, u64),
}
fn read(path: &Path, q: &Request, cancel: &WorkToken) -> Result<Output> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(path)?;
    let meta = file.metadata()?;
    if meta.is_dir() {
        return Err(io::Error::from_raw_os_error(libc::EISDIR).into());
    }
    if !meta.is_file() {
        return Err(invalid());
    }
    let info = stat(path, &meta, false, false);
    if q.max_size.is_some_and(|n| n >= 0 && meta.len() > n as u64) {
        return Ok(Output::Reply(
            json!({"ok":false,"code":"too_large","error":"file too large","stat":info}),
        ));
    }
    let remaining = meta.len().checked_sub(q.offset).ok_or_else(invalid)?;
    let len = q
        .length
        .filter(|n| *n > 0)
        .map_or(remaining, |n| (n as u64).min(remaining));
    let mut reply = json!({"ok":true,"stat":info});
    if q.verify_prefix && q.offset > 0 {
        reply["prefix_sha256"] = prefix(&file, q.offset, cancel)?.into();
    }
    Ok(Output::File(reply, file, q.offset, len))
}

async fn line(stream: &mut (impl AsyncWrite + Unpin), reply: Value) -> io::Result<()> {
    stream.write_all(format!("{reply}\n").as_bytes()).await
}

struct Cancel(WorkToken);
impl Drop for Cancel {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

#[derive(Clone)]
pub struct Files {
    home: PathBuf,
    base: PathBuf,
    pending: Arc<Pending>,
    slots: Arc<Semaphore>,
}

impl Files {
    pub fn new(home: &Path, base: &Path, host: &Path, slug: &str) -> Self {
        Self {
            home: home.into(),
            base: base.into(),
            pending: Arc::new(Pending::new(host, slug)),
            slots: Arc::new(Semaphore::new(64)),
        }
    }
    async fn sweep_pending(&self) -> io::Result<()> {
        let pending = self.pending.clone();
        spawn_blocking(move || pending.sweep()).await?
    }
    pub async fn collect(&self) -> io::Result<()> {
        self.sweep_pending().await?;
        let dir = self.base.join("uploads");
        let prefix = self.pending.prefix.clone();
        spawn_blocking(move || {
            // This directory is generated by the machine. A user-selected
            // destination, including a symlink substituted for it, is never swept.
            let Ok(meta) = dir.symlink_metadata() else {
                return Ok(());
            };
            if !meta.is_dir() || meta.uid() != machine_sys::service::uid() {
                return Ok(());
            }
            for entry in fs::read_dir(&dir)?.flatten() {
                if entry.file_name().to_string_lossy().starts_with(&prefix) {
                    continue;
                }
                let path = entry.path();
                let Ok(m) = path.symlink_metadata() else {
                    continue;
                };
                if m.modified()
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .is_some_and(|age| age > Duration::from_secs(7 * 86400))
                {
                    if !dir
                        .symlink_metadata()
                        .is_ok_and(|m| m.is_dir() && m.dev() == meta.dev() && m.ino() == meta.ino())
                    {
                        break;
                    }
                    if m.is_dir() {
                        let _ = fs::remove_dir_all(path);
                    } else {
                        let _ = fs::remove_file(path);
                    }
                }
            }
            Ok(())
        })
        .await?
    }
    pub async fn serve(
        &self,
        raw: &[u8],
        stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
        uploads: &AtomicU64,
        downloads: &AtomicU64,
    ) -> io::Result<()> {
        let result = self.operation(raw, stream, uploads).await;
        match result {
            Err(e) => line(stream, e.reply()).await?,
            Ok(Output::Reply(reply)) => line(stream, reply).await?,
            Ok(Output::Entries(reply, bytes)) => {
                line(stream, reply).await?;
                stream.write_all(&bytes).await?;
            }
            Ok(Output::File(reply, file, offset, len)) => {
                let mut file = tokio::fs::File::from_std(file);
                file.seek(io::SeekFrom::Start(offset)).await?;
                line(stream, reply).await?;
                let n = tokio::io::copy(&mut file.take(len), stream).await?;
                downloads.fetch_add(n, Ordering::Relaxed);
                if n != len {
                    return Err(io::ErrorKind::UnexpectedEof.into());
                }
            }
        }
        stream.shutdown().await
    }
    async fn operation(
        &self,
        raw: &[u8],
        stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
        uploads: &AtomicU64,
    ) -> Result<Output> {
        if raw.len() > MAX_HEADER {
            return Err(invalid());
        }
        let q: Request = serde_json::from_slice(raw).map_err(|_| invalid())?;
        if q.op == "fs.write" {
            match q.action.as_deref() {
                Some("query" | "abort") => {
                    let pending = self.pending.clone();
                    let id = q.upload_id.ok_or_else(invalid)?;
                    return spawn_blocking(move || {
                        pending
                            .control(&id, q.action.as_deref() == Some("abort"))
                            .map(Output::Reply)
                    })
                    .await?;
                }
                None => (),
                _ => return Err(invalid()),
            }
        }
        let path = expand(&self.home, q.path.as_deref().ok_or_else(invalid)?)?;
        let permit = self
            .slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| Failure::new("busy"))?;
        if q.op == "fs.write" {
            return self
                .upload(q, path, stream, uploads)
                .await
                .map(Output::Reply);
        }
        let cancel = Cancel(WorkToken::default());
        let task = cancel.0.clone();
        spawn_blocking(move || {
            let _permit = permit;
            match q.op.as_str() {
                "fs.stat" => Ok(Output::Reply(json!({"ok":true,"stat":entry(&path,false)?}))),
                "fs.list" => listing(&path).map(|(r, b)| Output::Entries(r, b)),
                "fs.read" => read(&path, &q, &task),
                _ => Err(invalid()),
            }
        })
        .await?
    }
}
