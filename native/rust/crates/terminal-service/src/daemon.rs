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
    process::Stdio,
    time::Duration,
};
use tokio::{
    process::Command,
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

async fn invoke(mut cmd: Command) -> io::Result<std::process::Output> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (key, _) in std::env::vars_os() {
        let name = key.to_string_lossy().to_ascii_uppercase();
        if name.starts_with("BUN_") || name == "NODE_OPTIONS" || name == "NODE_PATH" {
            cmd.env_remove(key);
        }
    }
    timeout(Duration::from_secs(15), cmd.output()).await?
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
        let lock = lock_file(&self.run.join("termcore.lock"))?;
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
            Probe::Absent(Some(id)) if id.matches(&self.run.join("hc.sock")) => {
                fs::remove_file(self.run.join("hc.sock"))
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
        let (core_digest, holder_digest) = spawn_blocking(move || -> io::Result<_> {
            let holder_digest = holder.install()?;
            Ok((core.install()?, holder_digest))
        })
        .await??;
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
        inherit_lock(cmd.as_std_mut(), &lock, 3)?;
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
        if !matches!(peer.kind, Kind::Standalone { .. }) || !peer.current(&self.run) {
            return Err(occupied());
        }
        if unsafe { libc::kill(peer.identity.pid, libc::SIGTERM) } != 0 {
            let e = io::Error::last_os_error();
            if e.raw_os_error() != Some(libc::ESRCH) {
                return Err(e);
            }
        }
        // The daemon closes its socket before releasing the lock.
        // launch() also verifies the socket after acquisition.
        self.wait_for_release(peer).await
    }
    pub async fn wait_for_release(&self, peer: &Peer) -> io::Result<()> {
        timeout(Duration::from_secs(15), async {
            while peer.current(&self.run) {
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
        let _lock = self.lock().await?;
        self.prepare_socket().await?;
        let binary = self.binary.clone();
        spawn_blocking(move || binary.install()).await??;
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
