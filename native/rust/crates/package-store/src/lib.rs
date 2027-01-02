// @state node-plugin-modules | One Hub transport and release | Node reconnect, package change or disconnect | Check the requested digest before binding | Drop session workers on withdrawal, evict unused caches after 30 days | Hub-selected machine code only
//! Authoritative per-transport package selection. The host can be absent
//! during synchronization. Only admitted, digest-bound calls get a worker.
#![cfg(unix)]
mod catalog;
mod lease;
use catalog::Catalog;
use lease::{Selected, Selection};
use machine_io::assets::atomic_write;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::future::Future;
use std::{
    collections::{HashMap, HashSet},
    fs::OpenOptions,
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
    time::SystemTime,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{RwLock, RwLockReadGuard, Semaphore},
    task::spawn_blocking,
};

struct Artifact {
    id: String,
    path: PathBuf,
    size: usize,
    integrity: String,
    platform: Option<String>,
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}
fn private(path: &Path) -> io::Result<()> {
    let meta = path.symlink_metadata()?;
    if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}
impl Artifact {
    fn mode(&self) -> u32 {
        if self.platform.is_some() {
            0o700
        } else {
            0o600
        }
    }
    fn validate(&self) -> io::Result<()> {
        let max = if self.platform.is_some() {
            16 << 20
        } else {
            8 << 20
        };
        if !(1..=max).contains(&self.size)
            || !self.path.is_absolute()
            || self.integrity.len() != 64
            || !self.integrity.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(invalid());
        }
        let parent = self.path.parent().ok_or_else(invalid)?;
        private(parent)?;
        let expected = if self.platform.is_some() {
            format!("{}-{}.node", self.id, &self.integrity[..16])
        } else {
            "machine.mjs".into()
        };
        if self.path.file_name().and_then(|s| s.to_str()) != Some(&expected) {
            return Err(invalid());
        }
        Ok(())
    }

    fn cached(&self) -> io::Result<bool> {
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&self.path)
        {
            Ok(f) => f,
            Err(e)
                if e.kind() == io::ErrorKind::NotFound || e.raw_os_error() == Some(libc::ELOOP) =>
            {
                return Ok(false)
            }
            Err(e) => return Err(e),
        };
        let meta = file.metadata()?;
        if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } || meta.nlink() != 1 {
            return Err(invalid());
        }
        if meta.mode() & 0o777 != self.mode() || meta.len() != self.size as u64 {
            return Ok(false);
        }
        let mut hash = Sha256::new();
        let mut buf = [0; 65536];
        let mut n = 0;
        let mut input = file.take(self.size as u64 + 1);
        loop {
            let read = input.read(&mut buf)?;
            if read == 0 {
                break;
            }
            n += read as u64;
            hash.update(&buf[..read]);
        }
        Ok(n == self.size as u64 && hex::encode(hash.finalize()) == self.integrity)
    }

    fn publish(self, bytes: Vec<u8>) -> io::Result<()> {
        if bytes.len() != self.size || hex::encode(Sha256::digest(&bytes)) != self.integrity {
            return Err(invalid());
        }
        self.validate()?;
        atomic_write(&self.path, self.mode(), |f| f.write_all(&bytes), |_| Ok(()))?;
        if !self.cached()? {
            return Err(invalid());
        }
        Ok(())
    }
}

async fn read_module(stream: &mut (impl AsyncRead + Unpin), size: usize) -> io::Result<Vec<u8>> {
    let mut bytes = vec![0; size];
    let mut used = 0;
    loop {
        let n = stream.read_u32().await? as usize;
        if n == 0 {
            break;
        }
        if n > size - used || n > 1 << 20 {
            return Err(invalid());
        }
        stream.read_exact(&mut bytes[used..used + n]).await?;
        used += n;
    }
    if used != size {
        return Err(invalid());
    }
    Ok(bytes)
}

pub struct Store {
    root: PathBuf,
    reserved: HashSet<String>,
    platform: String,
    platforms: HashSet<String>,
    api: node_semver::Version,
    owners: Mutex<HashMap<String, Weak<Selected>>>,
    transfers: Semaphore,
}
impl Store {
    pub fn new(
        host: &Path,
        reserved: &[String],
        platform: &str,
        platforms: &[String],
        api: &str,
    ) -> io::Result<Arc<Self>> {
        if !platforms.iter().any(|p| p == platform) {
            return Err(invalid());
        }
        Ok(Arc::new(Self {
            root: host.join("node-plugins"),
            reserved: reserved.iter().cloned().collect(),
            platform: platform.into(),
            platforms: platforms.iter().cloned().collect(),
            api: node_semver::Version::parse(api).map_err(|_| invalid())?,
            owners: Mutex::new(HashMap::new()),
            transfers: Semaphore::new(8),
        }))
    }
    pub fn session(self: &Arc<Self>) -> Session {
        Session {
            store: self.clone(),
            current: RwLock::new(None),
            writer: tokio::sync::Mutex::new(()),
        }
    }
    pub async fn collect(self: &Arc<Self>) -> io::Result<()> {
        let store = self.clone();
        spawn_blocking(move || store.reap(SystemTime::now())).await?
    }
}

pub struct Session {
    store: Arc<Store>,
    current: RwLock<Option<Selection>>,
    writer: tokio::sync::Mutex<()>,
}
pub struct Services<'a> {
    pub programs: Vec<Value>,
    _active: RwLockReadGuard<'a, Option<Selection>>,
}
pub struct Grant<'a> {
    pub program: Value,
    _active: RwLockReadGuard<'a, Option<Selection>>,
}
impl Drop for Session {
    fn drop(&mut self) {
        let Some(old) = self.current.get_mut().take() else {
            return;
        };
        let dir = old.directory.clone();
        let selected = old.selected.clone();
        let withdrawn = old
            .entries
            .values()
            .any(|p| !selected.lock().unwrap().contains(&p.directory));
        drop(old);
        if withdrawn {
            if let Ok(rt) = tokio::runtime::Handle::try_current() {
                rt.spawn_blocking(move || {
                    lease::prune(&dir, &selected);
                });
            }
        }
    }
}

impl Session {
    /// Metadata crosses only the private host channel. The machine host
    /// re-opens each immutable module and checks its size and integrity.
    /// Keep the selection live until the private loader acknowledges it.
    pub async fn services(&self) -> Services<'_> {
        let current = self.current.read().await;
        let programs = current
            .iter()
            .flat_map(|selection| selection.entries.values())
            .filter(|r| r.module.service == Some(true))
            .map(|r| json!({"module":r.module,"directory":r.directory}))
            .collect();
        Services {
            programs,
            _active: current,
        }
    }
    pub async fn grant(&self, id: &str, digest: &str, action: &str) -> io::Result<Grant<'_>> {
        let current = self.current.read().await;
        let program = current
            .as_ref()
            .ok_or(io::ErrorKind::NotFound)?
            .program(id, digest, action)?;
        Ok(Grant {
            program,
            _active: current,
        })
    }

    pub async fn sync<F: Future<Output = io::Result<()>>>(
        &self,
        stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
        size: u64,
        withdraw: impl FnOnce(Vec<String>) -> F,
    ) -> io::Result<()> {
        if !(1..=2 << 20).contains(&size) {
            return Err(invalid());
        }
        let _writer = self
            .writer
            .try_lock()
            .map_err(|_| io::ErrorKind::WouldBlock)?;
        let _transfer = self
            .store
            .transfers
            .acquire()
            .await
            .map_err(io::Error::other)?;
        let mut body = vec![0; size as usize];
        stream.read_exact(&mut body).await?;
        let store = self.store.clone();
        let catalog = spawn_blocking(move || Catalog::parse(&body, &store)).await??;
        if let Some(old) = &*self.current.read().await {
            if old.owner != catalog.owner
                || catalog.entries.iter().any(|m| {
                    old.entries
                        .get(&m.id)
                        .is_some_and(|prev| prev.module.digest == m.digest && prev.module != *m)
                })
            {
                return Err(invalid());
            }
        }
        let store = self.store.clone();
        let (next, missing) = spawn_blocking(move || store.prepare(catalog)).await??;
        // A previous import of a damaged release may have left a rejected
        // module promise in its worker, even when the digest did not change.
        let repaired: HashSet<String> = missing.iter().map(|f| f.id.clone()).collect();
        if !missing.is_empty() {
            let js: Vec<_> = missing
                .iter()
                .filter(|a| a.platform.is_none())
                .map(|a| &a.id)
                .collect();
            let native: Vec<_> = missing
                .iter()
                .filter_map(|a| a.platform.as_ref().map(|p| json!({"id":a.id,"platform":p})))
                .collect();
            let mut request = json!({"ok":true,"plugin":js});
            if !native.is_empty() {
                request["plugin_native"] = native.into();
            }
            stream.write_all(format!("{request}\n").as_bytes()).await?;
            for item in missing {
                let bytes = read_module(stream, item.size).await?;
                spawn_blocking(move || item.publish(bytes)).await??;
            }
        }
        // The write lock fences new calls across withdrawal. Never replay a
        // half-completed operation or infer success from a worker's exit.
        let mut current = self.current.write().await;
        if let Some(old) = &*current {
            let removed = old
                .entries
                .iter()
                .filter(|(id, p)| {
                    repaired.contains(*id)
                        || next
                            .entries
                            .get(*id)
                            .is_none_or(|new| new.module.digest != p.module.digest)
                })
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            if !removed.is_empty() {
                withdraw(removed).await?;
            }
        }
        let dir = next.directory.clone();
        let selected = next.selected.clone();
        let next = spawn_blocking(move || {
            next.commit()?;
            Ok::<_, io::Error>(next)
        })
        .await??;
        *current = Some(next);
        drop(current);
        spawn_blocking(move || lease::prune(&dir, &selected)).await?;
        stream.write_all(b"{\"ok\":true,\"plugin\":[]}\n").await?;
        stream.shutdown().await
    }
}

#[cfg(test)]
mod tests;
