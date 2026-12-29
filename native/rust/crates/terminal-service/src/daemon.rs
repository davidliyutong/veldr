use super::{
    peer::{probe, Kind, Peer, Probe},
    Config,
};
use machine_io::assets::Executable;
use machine_sys::service::{inherit_lock, lock_file};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io,
    os::unix::fs::FileTypeExt,
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};
use tokio::{
    task::spawn_blocking,
    time::{sleep, timeout},
};

fn decimal(field: &Value) -> Option<u64> {
    field.as_str()?.parse().ok()
}

fn occupied() -> io::Error {
    io::Error::other("unverified terminal service")
}

fn holders(run: &Path) -> io::Result<bool> {
    for name in ["pty", "pty-exec"] {
        let entries = match fs::read_dir(run.join(name)) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        for item in entries {
            let item = item?;
            if item.path().extension().is_some_and(|ext| ext == "sock")
                && item.file_type()?.is_socket()
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

pub async fn facts(binary: Executable) -> io::Result<Value> {
    spawn_blocking(move || {
        let mut facts = json!({});
        if let Some(digest) = binary.installed() {
            facts["digest"] = digest.into();
        }
        if let Some(digest) = binary.embedded() {
            facts["embedded"] = digest.into();
        }
        facts
    })
    .await
    .map_err(io::Error::other)
}

struct SpawnedProcess(Option<(tokio::process::Child, tokio::runtime::Handle)>);

impl SpawnedProcess {
    fn into_inner(mut self) -> tokio::process::Child {
        self.0.take().expect("child already taken").0
    }
}

impl Drop for SpawnedProcess {
    fn drop(&mut self) {
        if let Some((mut child, rt)) = self.0.take() {
            let _ = child.start_kill();
            rt.spawn(async move {
                let _ = child.wait().await;
            });
        }
    }
}

async fn invoke(mut cmd: Command) -> io::Result<std::process::Output> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, _) in std::env::vars_os() {
        let name = key.to_string_lossy().to_ascii_uppercase();
        if name.starts_with("BUN_") || name == "NODE_OPTIONS" || name == "NODE_PATH" {
            cmd.env_remove(key);
        }
    }
    timeout(Duration::from_secs(15), async move {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let rt = tokio::runtime::Handle::current();
        spawn_blocking(move || {
            if tx.is_closed() {
                return;
            }
            let res = {
                let _enter = rt.enter();
                tokio::process::Command::from(cmd)
                    .kill_on_drop(true)
                    .spawn()
                    .map(|child| SpawnedProcess(Some((child, rt.clone()))))
            };
            // If the receiver dropped before send, dropping the `SpawnedProcess`
            // kills and reaps the child asynchronously via the captured runtime handle.
            let _ = tx.send(res);
        });
        let child = rx.await.map_err(io::Error::other)??.into_inner();
        child.wait_with_output().await
    })
    .await?
}

// Dropping a waiter cannot cancel a running installer. The worker owns
// termcore.lock until it stops publishing binaries, even on retirement.
pub(super) async fn install_locked<T: Send + 'static>(
    lock: File,
    install: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> io::Result<(File, T)> {
    spawn_blocking(move || install().map(|result| (lock, result))).await?
}

impl Config {
    pub async fn available(&self) -> io::Result<(String, String)> {
        let core = self.binary.clone();
        let holder = self.holder.clone();
        spawn_blocking(move || Ok((core.expected()?, holder.expected()?))).await?
    }
    pub async fn matches(&self, peer: &Peer) -> bool {
        let Kind::Standalone {
            digest,
            holder_digest,
        } = &peer.kind
        else {
            return false;
        };
        peer.version == self.version
            && self
                .available()
                .await
                .is_ok_and(|(binary, holder)| binary == *digest && holder == *holder_digest)
    }

    pub async fn has_holders(&self) -> io::Result<bool> {
        let run = self.run.clone();
        spawn_blocking(move || holders(&run)).await?
    }

    async fn lock(&self) -> io::Result<File> {
        let path = self.run.join("termcore.lock");
        let lock = spawn_blocking(move || lock_file(&path))
            .await
            .map_err(io::Error::other)??;
        timeout(Duration::from_secs(15), async {
            loop {
                match lock.try_lock() {
                    Ok(()) => return Ok(lock),
                    Err(fs::TryLockError::WouldBlock) => sleep(Duration::from_millis(50)).await,
                    Err(e) => return Err(e.into()),
                }
            }
        })
        .await?
    }

    async fn prepare_socket(&self) -> io::Result<()> {
        match probe(&self.run).await? {
            Probe::Absent(None) => Ok(()),
            Probe::Absent(Some(id)) => {
                let path = self.run.join("hc.sock");
                spawn_blocking(move || {
                    if id.matches(&path) {
                        fs::remove_file(&path)
                    } else {
                        Err(occupied())
                    }
                })
                .await
                .map_err(io::Error::other)?
            }
            _ => Err(occupied()),
        }
    }

    // The previous generation can have dropped node.lock but still hold
    // termcore.lock. Only the new lock owner can decide to restore holders.
    pub async fn launch(&self, handover: bool) -> io::Result<Option<Peer>> {
        let lock = self.lock().await?;
        if handover && !self.has_holders().await? {
            return Ok(None);
        }
        self.prepare_socket().await?;
        let core = self.binary.clone();
        let holder = self.holder.clone();
        let (lock, (core_digest, holder_digest)) = install_locked(lock, move || {
            let holder_digest = holder.install()?;
            Ok((core.install()?, holder_digest))
        })
        .await?;
        self.prepare_socket().await?;
        let mut cmd = Command::new(self.binary.path());
        cmd.current_dir(&self.home)
            .env("HOME", &self.home)
            .arg("--detach")
            .arg("--sock")
            .arg(self.run.join("hc.sock"))
            .arg("--pty-dir")
            .arg(self.run.join("pty"))
            .arg("--exec-dir")
            .arg(self.run.join("pty-exec"))
            .arg("--db")
            .arg(&self.db)
            .arg("--holder-bin")
            .arg(self.holder.path())
            .arg("--session")
            .arg(&self.session)
            .arg("--home")
            .arg(&self.home)
            .arg("--version")
            .arg(&self.version)
            .arg("--digest")
            .arg(&core_digest)
            .arg("--holder-digest")
            .arg(&holder_digest)
            .arg("--meta")
            .arg(self.run.join("termcore.meta"))
            .arg("--log")
            .arg(&self.log)
            .args([
                "--owner-grace-ms",
                "10000",
                "--keep-env-prefix",
                &self.prefix,
                "--lock-fd",
                "3",
            ]);
        inherit_lock(&mut cmd, &lock, 3)?;
        let output = invoke(cmd).await?;
        drop(lock);
        let reply: Value = serde_json::from_slice(&output.stdout)?;
        if !output.status.success() || reply["ok"] != true {
            return Err(match reply["errno"].as_str() {
                Some("ENOSPC") => io::Error::from_raw_os_error(libc::ENOSPC),
                Some("EACCES") => io::ErrorKind::PermissionDenied.into(),
                _ => io::Error::other("terminal launcher failed"),
            });
        }
        let Probe::Active(peer) = probe(&self.run).await? else {
            return Err(occupied());
        };
        if reply["pid"] != peer.identity.pid
            || reply["core_id"] != peer.core_id
            || decimal(&reply["socket_ino"]) != Some(peer.socket.ino)
            || !self.matches(&peer).await
        {
            return Err(occupied());
        }
        Ok(Some(*peer))
    }

    pub async fn detach(&self, peer: &Peer) -> io::Result<()> {
        self.available().await?;
        if !matches!(peer.kind, Kind::Standalone { .. }) {
            return Err(occupied());
        }
        peer.with_current(&self.run, |pid| {
            if unsafe { libc::kill(pid, libc::SIGTERM) } != 0 {
                let e = io::Error::last_os_error();
                if e.raw_os_error() != Some(libc::ESRCH) {
                    return Err(e);
                }
            }
            Ok(())
        })
        .await
        .ok_or_else(occupied)??;
        // The daemon closes its socket before releasing the lock.
        // launch() also verifies the socket after acquisition.
        self.wait_for_release(peer).await
    }
    pub async fn wait_for_release(&self, peer: &Peer) -> io::Result<()> {
        timeout(Duration::from_secs(15), async {
            while peer.is_current(&self.run).await {
                sleep(Duration::from_millis(35)).await;
            }
        })
        .await?;
        Ok(())
    }
    pub async fn stop_holders(&self) -> io::Result<()> {
        if !self.has_holders().await? {
            return Ok(());
        }
        let lock = self.lock().await?;
        self.prepare_socket().await?;
        let binary = self.binary.clone();
        let (_lock, _) = install_locked(lock, move || binary.install()).await?;
        let mut cmd = Command::new(self.binary.path());
        cmd.arg("--stop-all")
            .arg("--pty-dir")
            .arg(self.run.join("pty"))
            .arg("--exec-dir")
            .arg(self.run.join("pty-exec"));
        if !invoke(cmd).await?.status.success() {
            return Err(io::Error::other("terminal programs still running"));
        }
        Ok(())
    }
}
