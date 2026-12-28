// @state upload-operations | Node and upload ID | new transfer, cancellation or commit | resume from the verified offset or reject a mismatch | release the staging descriptor and active claim | Live transfer and persisted lease
// @state-input upload-leases | An expired or replaced stage cannot be resumed
//! A write is a private file until a complete body and its end marker
//! arrive. The upload claim covers receipt publication as well as data.
use super::pending::{
    identity, now, owns, unlink_owned, Claim, Commit, Lease, Note, Owner, Phase, TTL,
};
use super::*;
use std::{
    os::{
        fd::FromRawFd,
        unix::fs::{DirBuilderExt, PermissionsExt},
    },
    time::UNIX_EPOCH,
};

pub trait Progress {
    fn refresh(&mut self, size: u64) -> impl std::future::Future<Output = io::Result<()>> + Send;
}

/// Both a descriptor granted by an extension and a native transfer use the
/// same bounded reader. A short connection is never an end marker.
pub async fn receive(
    file: &mut tokio::fs::File,
    stream: &mut (impl AsyncRead + Unpin),
    mut size: u64,
    limit: u64,
    early_reply: bool,
    progress: &mut impl Progress,
) -> io::Result<u64> {
    let mut buf = vec![0; 64 << 10];
    let mut reported = size;
    let mut failure = None;
    file.seek(io::SeekFrom::Start(size)).await?;
    loop {
        let mut remaining = u64::from(stream.read_u32().await?);
        if remaining == 0 {
            if let Some(error) = failure {
                return Err(error);
            }
            file.flush().await?;
            return Ok(size);
        }
        if failure.is_none() && remaining > limit.saturating_sub(size) {
            if early_reply {
                return Err(io::ErrorKind::FileTooLarge.into());
            }
            failure = Some(io::ErrorKind::FileTooLarge.into());
        }
        while remaining > 0 {
            let len = remaining.min(buf.len() as u64) as usize;
            stream.read_exact(&mut buf[..len]).await?;
            remaining -= len as u64;
            if failure.is_some() {
                continue;
            }
            if let Err(error) = file.write_all(&buf[..len]).await {
                if early_reply {
                    return Err(error);
                }
                failure = Some(error);
                continue;
            }
            size += len as u64;
            if size - reported >= 8 << 20 {
                file.flush().await?;
                progress.refresh(size).await?;
                reported = size;
            }
        }
    }
}

fn name(path: &Path) -> Result<&str> {
    path.to_str().ok_or_else(invalid)
}

fn open(path: &Path, flags: i32) -> Result<File> {
    let opened = machine_sys::open_no_links(
        name(path)?,
        flags | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY,
        0o600,
    )?;
    // open_no_links transfers exactly one descriptor on success.
    Ok(unsafe { File::from_raw_fd(opened.fd) })
}

fn numbered(path: &Path, i: usize) -> Result<PathBuf> {
    if i == 0 {
        return Ok(path.to_owned());
    }
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or_else(invalid)?;
    let ext = path
        .extension()
        .map_or(String::new(), |s| format!(".{}", s.to_string_lossy()));
    Ok(path.with_file_name(format!("{stem}-{i}{ext}")))
}

fn conflict() -> Failure {
    Failure::new("conflict")
}
fn mismatch() -> Failure {
    Failure::new("upload_mismatch")
}
fn busy() -> Failure {
    Failure::new("busy")
}

fn same(a: &Metadata, b: &Metadata) -> bool {
    a.dev() == b.dev() && a.ino() == b.ino()
}

fn protect(path: &Path, home: &Path, base: &Path) -> Result<()> {
    let refused = || Failure::new("refused");
    if home.starts_with(path) || path.starts_with(base) {
        return Err(refused());
    }
    if let Ok(meta) = path.symlink_metadata() {
        for parent in home.canonicalize()?.ancestors() {
            if same(&meta, &parent.metadata()?) {
                return Err(refused());
            }
        }
    }
    let data = base.metadata()?;
    for parent in path.ancestors() {
        if let Ok(m) = parent.symlink_metadata() {
            if same(&data, &m) {
                return Err(refused());
            }
        }
    }
    Ok(())
}

fn set_time(file: &File, time: Option<f64>) {
    if let Some(time) = time.and_then(|ms| {
        let d = Duration::try_from_secs_f64(ms.abs() / 1000.).ok()?;
        if ms < 0. {
            UNIX_EPOCH.checked_sub(d)
        } else {
            UNIX_EPOCH.checked_add(d)
        }
    }) {
        let _ = file.set_times(fs::FileTimes::new().set_accessed(time).set_modified(time));
    }
}

struct Target {
    path: PathBuf,
    real: PathBuf,
    dir: Metadata,
    mode: Mode,
    create_mode: u32,
    guarded: bool,
    mtime: Option<f64>,
}

impl Files {
    fn target(&self, mut path: PathBuf, q: &Request, mode: Mode, record: &Path) -> Result<Target> {
        if q.guarded {
            protect(&path, &self.home, &self.base)?;
            if mode == Mode::Overwrite && path.is_symlink() {
                path = path.canonicalize()?;
                protect(&path, &self.home, &self.base)?;
            }
        }
        let parent = path.parent().ok_or_else(invalid)?;
        // A protected destination must be checked before any filesystem changes.
        if q.mkdirs {
            if q.guarded {
                return Err(invalid());
            }
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o755)
                .create(parent)?;
        }
        let dir = parent.canonicalize()?;
        let real = dir.join(path.file_name().ok_or_else(invalid)?);
        if q.guarded {
            protect(&real, &self.home, &self.base)?;
        }
        if mode == Mode::Overwrite {
            match real.symlink_metadata() {
                Ok(m) if m.is_symlink() => return Err(conflict()),
                Ok(m) if !m.is_file() => return Err(invalid()),
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e.into()),
                _ => (),
            }
        }
        let create_mode = if q.guarded {
            // Observe the process umask on an empty private probe. Changing
            // umask in one worker would also change every other worker.
            let tmp = record.with_file_name(format!(".tmp-{:016x}", random()?));
            let probe = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o666)
                .open(&tmp)?;
            fs::remove_file(tmp)?;
            probe.metadata()?.mode() & 0o666
        } else if q.args.first().is_some_and(|s| s == "exec") {
            0o755
        } else {
            0o644
        };
        Ok(Target {
            path,
            real,
            dir: dir.metadata()?,
            mode,
            create_mode,
            guarded: q.guarded,
            mtime: q.mtime_ms,
        })
    }
}

fn random() -> Result<u64> {
    getrandom::u64().map_err(|_| Failure::new("failed"))
}

fn create_stage(dir: &Path, prefix: &str) -> Result<(PathBuf, File)> {
    let path = dir.join(format!("{prefix}{:016x}", random()?));
    let file = open(&path, libc::O_CREAT | libc::O_EXCL | libc::O_RDWR)?;
    Ok((path, file))
}

// Holding the descriptor through cleanup makes deletion conditional on the
// name still denoting this file, even after a local rename or replacement.
struct Stage {
    file: File,
    record: PathBuf,
    note: Note,
    claim: Option<Arc<Claim>>,
    target: Target,
    keep: bool,
}

impl Drop for Stage {
    fn drop(&mut self) {
        if self.keep && self.claim.as_ref().is_some_and(|c| c.check().is_ok()) {
            return;
        }
        unlink_owned(&self.note.path, &self.file);
        if !self.note.committing() {
            let _ = fs::remove_file(&self.record);
        }
    }
}

impl Files {
    fn prepare(&self, q: Request, path: PathBuf, cancel: &WorkToken) -> Result<(Stage, Value)> {
        if q.offset > MAX_SAFE {
            return Err(invalid());
        }
        if q.total_bytes.is_some_and(|n| n > MAX_FILE) {
            return Err(Failure::new("too_large"));
        }
        let id = q.upload_id.as_deref();
        let record = self.pending.record(id)?;
        let claim = id.map(|id| self.pending.claim(id, true)).transpose()?;
        let mode = if q.unique && q.upload_mode == Mode::Overwrite {
            Mode::Rename
        } else {
            q.upload_mode
        };
        let mut target = self.target(path, &q, mode, &record)?;
        let mut previous = if id.is_some() {
            self.pending.load(&record, id)?
        } else {
            None
        };
        if let Some(note) = &previous {
            if note.lease().is_some_and(|l| l.expires <= now()) {
                note.discard(&record);
                previous = None;
            }
        }
        let executable = q.args.first().is_some_and(|s| s == "exec");
        let mut total = q.total_bytes;
        let (tmp, file, private) = if let Some(note) = &previous {
            let lease = note.lease().ok_or_else(invalid)?;
            if lease.commit.is_some() {
                return Err(Failure::new("upload_committed"));
            }
            if lease.target != target.path
                || lease.guarded != q.guarded
                || lease.executable != executable
                || lease.mode != mode
                || lease.source.as_deref().unwrap_or_default()
                    != q.source_fingerprint.as_deref().unwrap_or_default()
                || lease.total.zip(total).is_some_and(|(n, m)| n != m)
            {
                return Err(mismatch());
            }
            let dir = if note.private {
                self.base.canonicalize()?.join("staging")
            } else {
                target.real.parent().ok_or_else(invalid)?.to_owned()
            };
            if note.path.parent() != Some(&dir) {
                return Err(mismatch());
            }
            if note.stage().is_none() {
                fs::remove_file(&record)?;
                return Err(mismatch());
            }
            let file = open(&note.path, libc::O_RDWR)?;
            file.try_lock().map_err(|_| busy())?;
            let m = file.metadata()?;
            if !note.matches(&m) || !owns(&note.path, &file) {
                return Err(mismatch());
            }
            if q.offset != m.len() {
                return Err(Failure::offset(m.len()));
            }
            target.mtime = target.mtime.or(lease.mtime_ms);
            total = total.or(lease.total);
            (note.path.clone(), file, note.private)
        } else {
            if q.offset != 0 {
                return Err(Failure::offset(0));
            }
            let dir = target.real.parent().ok_or_else(invalid)?;
            let prefix = &self.pending.prefix;
            let (tmp, file, private) = match create_stage(dir, prefix) {
                Ok((p, f)) => (p, f, false),
                Err(e)
                    if mode == Mode::Overwrite && matches!(e.code, "denied" | "read_only_fs") =>
                {
                    let staging = self.base.canonicalize()?.join("staging");
                    pending::private(&staging)?;
                    let (p, f) = create_stage(&staging, prefix)?;
                    (p, f, true)
                }
                Err(e) => return Err(e),
            };
            if file.try_lock().is_err() {
                unlink_owned(&tmp, &file);
                return Err(busy());
            }
            (tmp, file, private)
        };
        let pid = std::process::id() as i32;
        let note = Note {
            path: tmp,
            file_id: identity(&file.metadata()?),
            private,
            owner: match id {
                None => Owner::Process {
                    pid,
                    start: machine_sys::start_token(pid),
                },
                Some(id) => Owner::Lease(Lease {
                    id: id.to_owned(),
                    expires: now() + TTL,
                    target: target.path.clone(),
                    mode,
                    guarded: q.guarded,
                    executable,
                    total,
                    source: q.source_fingerprint,
                    mtime_ms: target.mtime,
                    commit: None,
                }),
            },
        };
        let mut stage = Stage {
            file,
            record,
            note,
            claim,
            target,
            keep: previous.is_some(),
        };
        stage.save()?;
        stage.keep = id.is_some();
        let mut ready = json!({"ok":true});
        if let Some(lease) = stage.note.lease() {
            ready["upload"] = lease.receipt(q.offset);
            if q.verify_prefix && q.offset > 0 {
                ready["prefix_sha256"] = prefix(&stage.file, q.offset, cancel)?.into();
            }
        }
        if let Some(c) = &stage.claim {
            c.check()?;
        }
        Ok((stage, ready))
    }
}

impl Stage {
    fn save(&self) -> Result<()> {
        let phase = self.claim.as_ref().map(|c| c.state.borrow());
        if phase.as_deref() == Some(&Phase::Cancelled) {
            return Err(Failure::new("cancelled"));
        }
        self.note.write(&self.record)
    }

    fn check(&self) -> Result<Metadata> {
        let current = self.file.metadata()?;
        let parent = self.target.real.parent().ok_or_else(invalid)?;
        if !self.note.matches(&current)
            || !owns(&self.note.path, &self.file)
            || !same(&self.target.dir, &parent.symlink_metadata()?)
            || parent.canonicalize()? != parent
            || self
                .target
                .path
                .parent()
                .ok_or_else(invalid)?
                .canonicalize()?
                != parent
        {
            return Err(conflict());
        }
        Ok(current)
    }

    fn begin(&mut self, path: &Path, size: u64) -> Result<()> {
        if let Some(claim) = &self.claim {
            claim.committing()?;
            let lease = self.note.lease_mut().ok_or_else(invalid)?;
            lease.expires = now() + TTL;
            lease.commit = Some(Commit {
                path: path.to_owned(),
                size,
                published: false,
            });
            self.save()?;
        }
        Ok(())
    }

    fn copy(&self, to: &File, size: u64) -> Result<Metadata> {
        crate::tree::copy_descriptors(
            crate::dup_fd_cloexec(self.file.as_raw_fd())?,
            crate::dup_fd_cloexec(to.as_raw_fd())?,
            size,
        )?;
        to.sync_all()?;
        set_time(to, self.target.mtime);
        Ok(to.metadata()?)
    }

    fn create(&mut self, dest: &Path, size: u64) -> Result<Metadata> {
        self.begin(dest, size)?;
        if self.check()?.len() != size {
            return Err(conflict());
        }
        match machine_sys::rename_no_replace(name(&self.note.path)?, name(dest)?) {
            Ok(()) => {
                self.file
                    .set_permissions(fs::Permissions::from_mode(self.target.create_mode))?;
                Ok(self.file.metadata()?)
            }
            Err(error) if error.errno == libc::EXDEV => {
                let dest_file = open(dest, libc::O_CREAT | libc::O_EXCL | libc::O_WRONLY)?;
                let fill = || {
                    dest_file.try_lock().map_err(|_| busy())?;
                    self.copy(&dest_file, size)?;
                    if !owns(dest, &dest_file) {
                        return Err(conflict());
                    }
                    dest_file
                        .set_permissions(fs::Permissions::from_mode(self.target.create_mode))?;
                    Ok(dest_file.metadata()?)
                };
                fill().inspect_err(|_| unlink_owned(dest, &dest_file))
            }
            Err(error) => Err(error.into()),
        }
    }

    fn replace(&mut self, path: &Path, size: u64) -> Result<Metadata> {
        let current = match path.symlink_metadata() {
            Ok(m) if m.is_symlink() => return Err(conflict()),
            Ok(m) if !m.is_file() => return Err(invalid()),
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => match self.create(path, size) {
                Err(e) if e.code == "exists" => return Err(conflict()),
                result => return result,
            },
            Err(e) => return Err(e.into()),
        };
        let dest = open(path, libc::O_WRONLY)?;
        dest.try_lock().map_err(|_| busy())?;
        self.begin(path, size)?;
        let orig = dest.metadata()?;
        let stage = self.check()?;
        if !same(&current, &orig)
            || !owns(path, &dest)
            || stage.len() != size
            || same(&orig, &stage)
        {
            return Err(conflict());
        }
        if !self.note.private
            && orig.nlink() == 1
            && stage.uid() == orig.uid()
            && stage.gid() == orig.gid()
            && stage.dev() == orig.dev()
        {
            let mode = if self.target.guarded {
                orig.mode() & 0o777
            } else {
                self.target.create_mode
            };
            self.file
                .set_permissions(fs::Permissions::from_mode(mode))?;
            match fs::rename(&self.note.path, path) {
                Ok(()) => return Ok(self.file.metadata()?),
                Err(e) if e.raw_os_error() == Some(libc::EXDEV) => self
                    .file
                    .set_permissions(fs::Permissions::from_mode(0o600))?,
                Err(e) => return Err(e.into()),
            }
        }
        if !owns(path, &dest) {
            return Err(conflict());
        }
        dest.set_len(0)?;
        self.copy(&dest, size)
            .map_err(|_| Failure::new("partial_write"))
    }

    fn publish(&mut self, size: u64) -> Result<(PathBuf, Metadata)> {
        let path = self.target.path.clone();
        let target = self.target.real.clone();
        if self.target.mode == Mode::Overwrite {
            return self.replace(&target, size).map(|m| (path, m));
        }
        for i in 0..1000 {
            let dest = numbered(&target, i)?;
            if self.target.mode == Mode::Rename && dest.symlink_metadata().is_ok() {
                continue;
            }
            match self.create(&dest, size) {
                Ok(m) => return Ok((numbered(&path, i)?, m)),
                Err(e) if e.code == "exists" => match self.target.mode {
                    Mode::Rename => continue,
                    Mode::Skip => return Ok((path, dest.symlink_metadata()?)),
                    _ => return Err(e),
                },
                Err(e) => return Err(e),
            }
        }
        Err(Failure::new("exists"))
    }

    fn finish(mut self, result: Result<u64>, total: Option<u64>) -> Result<Value> {
        let m = self.file.metadata()?;
        let size = m.len();
        let outcome = result.and_then(|sent| {
            if sent != size || total.is_some_and(|n| n != size) {
                return Err(Failure::new("incomplete"));
            }
            self.file.sync_all()?;
            Ok(())
        });
        self.keep = false;
        if let Err(e) = outcome {
            if self.claim.is_some()
                && (matches!(e.code, "interrupted" | "no_space")
                    || (e.code == "incomplete" && total.is_some_and(|n| size < n)))
                && owns(&self.note.path, &self.file)
            {
                self.keep = true;
                let _ = self.file.sync_data();
                if let Some(lease) = self.note.lease_mut() {
                    lease.expires = now() + TTL;
                }
                let _ = self.save();
            }
            return Err(e);
        }
        self.check()?;
        set_time(&self.file, self.target.mtime);
        // Some filesystems move birth time backwards along with mtime.
        self.note.file_id = identity(&self.file.metadata()?);
        let (path, meta) = self.publish(size).inspect_err(|e| {
            if e.code != "partial_write" {
                if let Some(lease) = self.note.lease_mut() {
                    lease.commit = None;
                }
            }
        })?;
        if let Some(lease) = self.note.lease_mut() {
            lease.commit = Some(Commit {
                path: path.clone(),
                size,
                published: true,
            });
            self.save()?;
        }
        Ok(json!({"ok":true,"stat":stat(&path,&meta,false,false)}))
    }
}
impl Progress for Stage {
    async fn refresh(&mut self, _size: u64) -> io::Result<()> {
        let Some(claim) = self.claim.clone() else {
            return Ok(());
        };
        if let Some(lease) = self.note.lease_mut() {
            lease.expires = now() + TTL;
        }
        let note = self.note.clone();
        let record = self.record.clone();
        spawn_blocking(move || {
            let phase = claim.state.borrow();
            if *phase == Phase::Receiving {
                let _ = note.write(&record);
            }
        })
        .await?;
        Ok(())
    }
}

impl Files {
    pub(super) async fn upload(
        &self,
        q: Request,
        path: PathBuf,
        stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
        uploads: &AtomicU64,
    ) -> Result<Value> {
        let cancel = Cancel(WorkToken::default());
        let task = cancel.0.clone();
        let store = self.clone();
        let (offset, expected, early) = (q.offset, q.total_bytes, q.early_reply);
        let (mut stage, ready) = spawn_blocking(move || store.prepare(q, path, &task)).await??;
        line(stream, ready).await?;
        let total = stage.note.lease().and_then(|l| l.total).or(expected);
        let mut file = tokio::fs::File::from_std(stage.file.try_clone()?);
        let mut phase = stage.claim.as_ref().map(|c| c.state.subscribe());
        let cancelled = async {
            match &mut phase {
                Some(rx) => {
                    let _ = rx.wait_for(|p| *p == Phase::Cancelled).await;
                }
                None => std::future::pending().await,
            }
        };
        let result = tokio::select! {
            biased;
            _=cancelled=>Err(Failure::new("cancelled")),
            result=receive(&mut file,stream,offset,MAX_FILE,early,&mut stage)=>result.map_err(Failure::from),
        };
        // Don't release a lease until even a cancelled blocking write is done.
        let file = file.into_std().await;
        let bytes = file.metadata()?.len().saturating_sub(offset);
        drop(file);
        uploads.fetch_add(bytes, Ordering::Relaxed);
        let leased = stage.claim.is_some();
        let answer = spawn_blocking(move || stage.finish(result, total)).await?;
        if leased && answer.is_err() {
            let _ = self.sweep_pending().await;
        }
        answer
    }
}
