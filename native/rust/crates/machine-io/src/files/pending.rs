// @state upload-leases | Host and upload ID or transient note | lease expiry, writer exit or file replacement | match the note to the staged inode before resuming | remove only verified files when inactive | Pending directory and staging files
//! A lease survives cancellation of a transport. Its note is replaceable,
//! so the exclusive claim lives on a separate, identity-checked inode.
use super::*;
use machine_sys::service::{lock_file, uid};
use std::{
    collections::HashMap,
    os::unix::fs::DirBuilderExt,
    sync::{Mutex, Weak},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::watch;
pub(super) const TTL: u64 = 86400000;
const QUOTA: u64 = 32 << 30;
pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Note {
    pub path: PathBuf,
    pub file_id: String,
    pub private: bool,
    pub owner: Owner,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "lowercase", deny_unknown_fields)]
pub(super) enum Owner {
    Process { pid: i32, start: Option<String> },
    Lease(Lease),
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Lease {
    pub id: String,
    pub expires: u64,
    pub target: PathBuf,
    pub mode: Mode,
    pub guarded: bool,
    pub executable: bool,
    pub total: Option<u64>,
    pub source: Option<String>,
    pub mtime_ms: Option<f64>,
    pub commit: Option<Commit>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Commit {
    pub path: PathBuf,
    pub size: u64,
    pub published: bool,
}

impl Lease {
    pub fn receipt(&self, offset: u64) -> Value {
        json!({"upload_id":self.id,"offset":offset,"total_bytes":self.total.unwrap_or(0),"lease_expires_at":self.expires})
    }
}
pub(super) fn identity(m: &Metadata) -> String {
    let birth = m
        .created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |t| t.as_nanos());
    format!("{}:{}:{birth}", m.dev(), m.ino())
}
pub(super) fn owns(path: &Path, file: &File) -> bool {
    file.metadata().is_ok_and(|a| {
        path.symlink_metadata()
            .is_ok_and(|b| a.dev() == b.dev() && a.ino() == b.ino())
    })
}
pub(super) fn unlink_owned(path: &Path, file: &File) {
    if owns(path, file) {
        let _ = fs::remove_file(path);
    }
}
pub(super) fn private(path: &Path) -> io::Result<()> {
    if let Err(e) = fs::DirBuilder::new().mode(0o700).create(path) {
        if e.kind() != io::ErrorKind::AlreadyExists {
            return Err(e);
        }
    }
    let meta = path.symlink_metadata()?;
    if !meta.is_dir() || meta.uid() != uid() || meta.mode() & 0o077 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}
pub(super) fn valid(id: &str) -> bool {
    (8..=64).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

impl Note {
    pub fn matches(&self, m: &Metadata) -> bool {
        m.is_file() && m.nlink() == 1 && m.uid() == uid() && self.file_id == identity(m)
    }
    pub fn stage(&self) -> Option<Metadata> {
        self.path
            .symlink_metadata()
            .ok()
            .filter(|m| self.matches(m))
    }
    pub fn write(&self, path: &Path) -> Result<()> {
        let data = serde_json::to_vec(self).map_err(|_| invalid())?;
        crate::assets::atomic_write(
            path,
            0o600,
            |file| std::io::Write::write_all(file, &data),
            |_| Ok(()),
        )?;
        Ok(())
    }
    pub fn discard(&self, record: &Path) {
        if self.stage().is_some() {
            let _ = fs::remove_file(&self.path);
        }
        let _ = fs::remove_file(record);
    }
    pub fn lease(&self) -> Option<&Lease> {
        match &self.owner {
            Owner::Lease(l) => Some(l),
            Owner::Process { .. } => None,
        }
    }
    pub fn lease_mut(&mut self) -> Option<&mut Lease> {
        match &mut self.owner {
            Owner::Lease(l) => Some(l),
            Owner::Process { .. } => None,
        }
    }
    pub fn committing(&self) -> bool {
        self.lease().is_some_and(|l| l.commit.is_some())
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Phase {
    Receiving,
    Cancelled,
    Committing,
}

pub(super) struct Claim {
    file: File,
    path: PathBuf,
    pub state: watch::Sender<Phase>,
}
impl Drop for Claim {
    fn drop(&mut self) {
        unlink_owned(&self.path, &self.file);
    }
}
impl Claim {
    pub fn check(&self) -> Result<()> {
        if *self.state.borrow() == Phase::Cancelled {
            Err(Failure::new("cancelled"))
        } else {
            Ok(())
        }
    }
    pub fn committing(&self) -> Result<()> {
        self.state.send_if_modified(|phase| {
            if *phase != Phase::Receiving {
                return false;
            }
            *phase = Phase::Committing;
            true
        });
        self.check()
    }
}
pub(super) struct Pending {
    dir: PathBuf,
    pub prefix: String,
    active: Mutex<HashMap<String, Weak<Claim>>>,
}
impl Pending {
    pub fn new(host: &Path, slug: &str) -> Self {
        Self {
            dir: host.join("pending"),
            prefix: format!(".{slug}-upload-"),
            active: Default::default(),
        }
    }
    pub fn record(&self, id: Option<&str>) -> Result<PathBuf> {
        private(&self.dir)?;
        let name = match id {
            Some(id) if valid(id) => format!("upload-{id}.json"),
            None => format!(
                "{:016x}.json",
                getrandom::u64().map_err(|_| Failure::new("failed"))?
            ),
            _ => return Err(invalid()),
        };
        Ok(self.dir.join(name))
    }
    pub fn claim(&self, id: &str, register: bool) -> Result<Arc<Claim>> {
        let path = self.record(Some(id))?.with_extension("json.lock");
        let file = lock_file(&path)?;
        file.try_lock().map_err(|_| Failure::new("busy"))?;
        if !owns(&path, &file) {
            return Err(Failure::new("busy"));
        }
        let claim = Arc::new(Claim {
            file,
            path,
            state: watch::Sender::new(Phase::Receiving),
        });
        if register {
            let mut active = self.active.lock().unwrap();
            active.retain(|_, v| v.strong_count() > 0);
            active.insert(id.to_owned(), Arc::downgrade(&claim));
        }
        Ok(claim)
    }
    pub fn load(&self, path: &Path, id: Option<&str>) -> Result<Option<Note>> {
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
        {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let m = file.metadata()?;
        if !m.is_file()
            || m.len() > 2 << 20
            || m.uid() != uid()
            || m.nlink() != 1
            || m.mode() & 0o077 != 0
        {
            return Err(invalid());
        }
        let note: Note =
            serde_json::from_reader(std::io::BufReader::new(std::io::Read::take(file, 2 << 20)))
                .map_err(|_| invalid())?;
        let valid = match &note.owner {
            Owner::Process { pid, .. } => id.is_none() && *pid > 0,
            Owner::Lease(l) => {
                id == Some(&l.id)
                    && l.target.is_absolute()
                    && l.commit
                        .as_ref()
                        .is_none_or(|c| c.path.is_absolute() && c.size <= MAX_FILE)
            }
        };
        if !valid
            || !note.path.is_absolute()
            || note
                .path
                .components()
                .any(|c| matches!(c, Component::ParentDir))
            || !note
                .path
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.starts_with(&self.prefix))
        {
            return Err(invalid());
        }
        Ok(Some(note))
    }

    pub fn control(&self, id: &str, abort: bool) -> Result<Value> {
        let path = self.record(Some(id))?;
        let active = self.active.lock().unwrap().get(id).and_then(Weak::upgrade);
        let missing = || Failure::new("not_found");
        let mut cancelled = false;
        if let Some(claim) = &active {
            let state = &claim.state;
            if abort {
                cancelled = state.send_if_modified(|p| {
                    if *p != Phase::Receiving {
                        return false;
                    }
                    *p = Phase::Cancelled;
                    true
                });
                if !cancelled {
                    return Ok(json!({"ok":true,"removed":false}));
                }
            } else if *state.borrow() == Phase::Cancelled {
                return Err(missing());
            }
        }
        let _claim = if active.is_some() {
            None
        } else {
            match self.claim(id, false) {
                Ok(claim) => Some(claim),
                Err(e) if !abort && e.code == "busy" => None,
                Err(e) => return Err(e),
            }
        };
        let note = self.load(&path, Some(id))?;
        if abort {
            if let Some(note) = note.filter(|n| !n.committing()) {
                note.discard(&path);
                cancelled = true;
            }
            return Ok(json!({"ok":true,"removed":cancelled}));
        }
        let note = note.ok_or_else(missing)?;
        let lease = note.lease().ok_or_else(invalid)?;
        if _claim.is_some() && lease.expires <= now() {
            note.discard(&path);
            return Err(missing());
        }
        let upload = if let Some(commit) = &lease.commit {
            let size = commit.size;
            let published = commit.published
                || commit
                    .path
                    .symlink_metadata()
                    .is_ok_and(|m| note.matches(&m) && m.len() == size);
            let mut r = lease.receipt(size);
            r["total_bytes"] = size.into();
            r["commit"] = if published {
                json!({"state":"committed","path":commit.path})
            } else {
                json!({"state":"unknown"})
            };
            r
        } else {
            let m = note.stage().ok_or_else(missing)?;
            lease.receipt(m.len())
        };
        Ok(json!({"ok":true,"upload":upload}))
    }

    pub fn sweep(&self) -> io::Result<()> {
        self.sweep_to(QUOTA)
    }
    pub(super) fn sweep_to(&self, quota: u64) -> io::Result<()> {
        if !self.dir.try_exists()? {
            return Ok(());
        }
        private(&self.dir)?;
        let now = now();
        let mut candidates = Vec::new();
        let mut total = 0u64;
        for item in fs::read_dir(&self.dir)?.take(4096).flatten() {
            let Some(name) = item.file_name().into_string().ok() else {
                continue;
            };
            let path = item.path();
            let Ok(meta) = path.symlink_metadata() else {
                continue;
            };
            if !meta.is_file() || meta.uid() != uid() {
                continue;
            }
            let old = meta
                .modified()
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age > Duration::from_millis(TTL));
            if let Some(id) = name
                .strip_prefix("upload-")
                .and_then(|s| s.strip_suffix(".json.lock"))
                .filter(|s| valid(s))
            {
                if old {
                    let _ = self.claim(id, false);
                }
                continue;
            }
            if name.starts_with(".tmp-") || name.starts_with(".note-") {
                if old {
                    let _ = fs::remove_file(path);
                }
                continue;
            }
            let Some(key) = name.strip_suffix(".json") else {
                continue;
            };
            let id = key.strip_prefix("upload-").filter(|s| valid(s));
            if id.is_none() && !(key.len() == 16 && key.bytes().all(|b| b.is_ascii_hexdigit())) {
                continue;
            }
            let _claim = if let Some(id) = id {
                let Ok(claim) = self.claim(id, false) else {
                    continue;
                };
                Some(claim)
            } else {
                None
            };
            let Ok(Some(note)) = self.load(&path, id) else {
                if old && path.symlink_metadata().is_ok_and(|m| m.ino() == meta.ino()) {
                    let _ = fs::remove_file(path);
                }
                continue;
            };
            if let Owner::Process { pid, start } = &note.owner {
                if start
                    .as_ref()
                    .is_some_and(|token| machine_sys::start_token(*pid).as_ref() == Some(token))
                    || start.is_none() && unsafe { libc::kill(*pid, 0) } == 0
                {
                    continue;
                }
                if !note.private
                    || note.stage().is_none_or(|m| {
                        m.modified()
                            .ok()
                            .and_then(|t| t.elapsed().ok())
                            .is_some_and(|d| d.as_secs() > 7 * 86400)
                    })
                {
                    note.discard(&path);
                }
                continue;
            }
            let Some(lease) = note.lease() else { continue };
            let expiry = lease.expires;
            if expiry <= now {
                note.discard(&path);
                continue;
            }
            if lease.commit.is_some() {
                continue;
            }
            let Some(m) = note.stage() else {
                note.discard(&path);
                continue;
            };
            total = total.saturating_add(m.len());
            candidates.push((expiry, m.len(), note, path));
        }
        candidates.sort_unstable_by_key(|e| e.0);
        for (expiry, size, note, path) in candidates {
            if total <= quota {
                break;
            }
            let Some(id) = note.lease().map(|l| l.id.as_str()) else {
                continue;
            };
            let Ok(_claim) = self.claim(id, false) else {
                continue;
            };
            if let Ok(Some(current)) = self.load(&path, Some(id)) {
                if current.file_id == note.file_id
                    && current
                        .lease()
                        .is_some_and(|l| l.expires == expiry && l.commit.is_none())
                {
                    current.discard(&path);
                    total -= size;
                }
            }
        }
        Ok(())
    }
}
