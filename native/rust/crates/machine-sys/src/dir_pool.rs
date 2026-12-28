//! Hung-mount / dead-NFS isolated directory reading on lightweight 64 KiB-stack
//! OS threads.
//!
//! - [`DirReader`]: single dedicated lightweight thread reading a directory in
//!   bounded batches via `getdents64` (Linux) or `__getdirentries64` (macOS)
//!   using a heap-allocated 32 KiB buffer. On `end()`, pending reads fail
//!   immediately with `ECANCELED`, while open file descriptors remain owned by
//!   the worker thread until any blocked kernel syscall returns and the thread
//!   exits.
//! - [`DirPool`]: bounded pool (default 4 slots) of lightweight 64 KiB-stack
//!   worker threads for one-shot bounded directory listings. A call that times
//!   out (its open, or one batch of names) returns `ETIMEDOUT`, retires the hung thread (keeping its fd open and
//!   holding its pool slot until the blocked kernel syscall exits), and caps
//!   dead-mount thread usage at `size`.

use crate::error::SysError;
#[cfg(unix)]
use crate::fs::safe_stack_size;
#[cfg(unix)]
use std::collections::HashMap;
#[cfg(unix)]
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(unix)]
use std::sync::{mpsc, Arc, Mutex};
#[cfg(unix)]
use std::time::{Duration, Instant};
#[cfg(unix)]
use tokio::sync::{mpsc as tokio_mpsc, oneshot, Notify};

/// Default maximum threads held by a [`DirPool`] (active, idle, or retired).
pub const DEFAULT_DIR_POOL_SIZE: usize = 4;
/// Default per-call and slot-wait timeout in milliseconds.
pub const DEFAULT_DIR_POOL_WAIT_MS: u64 = 10_000;
/// Default idle lifetime before an unused worker thread exits.
pub const DEFAULT_DIR_POOL_IDLE_MS: u64 = 10_000;

/// Minimum OS thread stack size (256 KiB; demand-paged, respects `PTHREAD_STACK_MIN`).
#[cfg(unix)]
const WORKER_STACK_BYTES: usize = 256 * 1024;
/// Heap-allocated dirent syscall buffer size (32 KiB).
#[cfg(unix)]
const DIRENT_BUF_BYTES: usize = 32 * 1024;

/// Directory entry kind from `d_type`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum DirKind {
    Unknown = 0,
    Dir = 4,
    File = 8,
    Link = 10,
    Other = 255,
}

impl DirKind {
    pub fn from_dtype(d_type: u8) -> Self {
        match d_type {
            0 => Self::Unknown,
            4 => Self::Dir,
            8 => Self::File,
            10 => Self::Link,
            _ => Self::Other,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::Dir => "dir",
            Self::File => "file",
            Self::Link => "link",
            Self::Other => "other",
        }
    }
}

/// Single directory entry (name and `d_type` kind).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirEntry {
    pub name: String,
    pub kind: DirKind,
}

/// One batch returned by [`DirReader::read`].
#[derive(Debug, Clone)]
pub struct DirBatch {
    pub entries: Vec<DirEntry>,
    pub end: bool,
}

// ---------------------------------------------------------------------------
// Low-level POSIX batched directory reading (getdents64 / __getdirentries64)
// ---------------------------------------------------------------------------

#[cfg(unix)]
struct OpenDirState {
    fd: i32,
    at: usize,
    len: usize,
    eof: bool,
    #[cfg(target_os = "macos")]
    basep: i64,
    buf: Vec<u8>,
}

#[cfg(unix)]
impl Drop for OpenDirState {
    fn drop(&mut self) {
        if self.fd >= 0 {
            unsafe { libc::close(self.fd) };
            self.fd = -1;
        }
    }
}

#[cfg(unix)]
impl OpenDirState {
    fn open(path: &str, follow: bool, resolved: bool) -> Result<Self, SysError> {
        let fd = if resolved {
            let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW;
            crate::fs::open_no_links(path, flags, 0)?.fd
        } else {
            let c_path =
                std::ffi::CString::new(path).map_err(|_| SysError::invalid("open", Some(path)))?;
            let mut flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC;
            if !follow {
                flags |= libc::O_NOFOLLOW;
            }
            loop {
                let fd = unsafe { libc::open(c_path.as_ptr(), flags, 0 as libc::c_uint) };
                if fd >= 0 {
                    break fd;
                }
                let err = std::io::Error::last_os_error()
                    .raw_os_error()
                    .unwrap_or(libc::EIO);
                if err != libc::EINTR {
                    return Err(SysError::from_errno(err, "open", Some(path)));
                }
            }
        };
        Ok(Self {
            fd,
            at: 0,
            len: 0,
            eof: false,
            #[cfg(target_os = "macos")]
            basep: 0,
            buf: vec![0u8; DIRENT_BUF_BYTES],
        })
    }

    fn read_batch(&mut self, max: usize, path_for_err: &str) -> Result<DirBatch, SysError> {
        let limit = max.max(1);
        let mut entries = Vec::with_capacity(limit.min(256));
        while entries.len() < limit {
            if self.at >= self.len {
                if self.eof {
                    break;
                }
                let n = self.fill_buf(path_for_err)?;
                if n == 0 {
                    self.eof = true;
                    break;
                }
                self.at = 0;
                self.len = n;
            }
            let Some((ino, name, d_type, reclen)) = self.parse_record() else {
                return Err(SysError::from_errno(
                    libc::EIO,
                    dirent_syscall_name(),
                    Some(path_for_err),
                ));
            };
            self.at += reclen;
            if ino == 0 {
                continue;
            }
            #[cfg(target_os = "macos")]
            {
                // macOS `<sys/dirent.h>` whiteout entry (`DT_WHT == 14`).
                const DT_WHT: u8 = 14;
                if d_type == DT_WHT {
                    continue;
                }
            }
            if name != "." && name != ".." {
                entries.push(DirEntry {
                    name,
                    kind: DirKind::from_dtype(d_type),
                });
            }
        }
        Ok(DirBatch {
            entries,
            end: self.eof && self.at >= self.len,
        })
    }

    #[cfg(target_os = "linux")]
    fn fill_buf(&mut self, path_for_err: &str) -> Result<usize, SysError> {
        loop {
            let n = unsafe {
                libc::syscall(
                    libc::SYS_getdents64,
                    self.fd as libc::c_long,
                    self.buf.as_mut_ptr(),
                    self.buf.len() as libc::size_t,
                )
            };
            if n >= 0 {
                return Ok(n as usize);
            }
            let err = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO);
            if err != libc::EINTR {
                return Err(SysError::from_errno(err, "getdents64", Some(path_for_err)));
            }
        }
    }

    #[cfg(target_os = "linux")]
    fn parse_record(&self) -> Option<(u64, String, u8, usize)> {
        // Linux `struct linux_dirent64`: d_ino(8) + d_off(8) + d_reclen(2) + d_type(1) = 19 bytes.
        const HEAD_LEN: usize = 19;
        if self.at + HEAD_LEN > self.len {
            return None;
        }
        let ino = u64::from_ne_bytes(self.buf[self.at..self.at + 8].try_into().ok()?);
        let reclen = u16::from_ne_bytes([self.buf[self.at + 16], self.buf[self.at + 17]]) as usize;
        let d_type = self.buf[self.at + 18];
        if reclen < HEAD_LEN || self.at + reclen > self.len {
            return None;
        }
        let name_slice = &self.buf[self.at + HEAD_LEN..self.at + reclen];
        let nul = name_slice
            .iter()
            .position(|&b| b == 0)
            .unwrap_or(name_slice.len());
        let name = String::from_utf8_lossy(&name_slice[..nul]).into_owned();
        Some((ino, name, d_type, reclen))
    }

    #[cfg(target_os = "macos")]
    fn fill_buf(&mut self, path_for_err: &str) -> Result<usize, SysError> {
        extern "C" {
            fn __getdirentries64(
                fd: libc::c_int,
                buf: *mut libc::c_void,
                bufsize: libc::size_t,
                basep: *mut i64,
            ) -> libc::ssize_t;
        }
        loop {
            let n = unsafe {
                __getdirentries64(
                    self.fd,
                    self.buf.as_mut_ptr().cast(),
                    self.buf.len(),
                    &mut self.basep,
                )
            };
            if n >= 0 {
                return Ok(n as usize);
            }
            let err = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO);
            if err != libc::EINTR {
                return Err(SysError::from_errno(
                    err,
                    "__getdirentries64",
                    Some(path_for_err),
                ));
            }
        }
    }

    #[cfg(target_os = "macos")]
    fn parse_record(&self) -> Option<(u64, String, u8, usize)> {
        // Compile-time offsets verified against libc::dirent (64-bit inode ABI).
        const INO_OFF: usize = std::mem::offset_of!(libc::dirent, d_ino);
        const RECLEN_OFF: usize = std::mem::offset_of!(libc::dirent, d_reclen);
        const NAMLEN_OFF: usize = std::mem::offset_of!(libc::dirent, d_namlen);
        const TYPE_OFF: usize = std::mem::offset_of!(libc::dirent, d_type);
        const NAME_OFF: usize = std::mem::offset_of!(libc::dirent, d_name);

        if self.at + NAME_OFF > self.len {
            return None;
        }
        let ino = u64::from_ne_bytes(
            self.buf[self.at + INO_OFF..self.at + INO_OFF + 8]
                .try_into()
                .ok()?,
        );
        let reclen = u16::from_ne_bytes([
            self.buf[self.at + RECLEN_OFF],
            self.buf[self.at + RECLEN_OFF + 1],
        ]) as usize;
        if reclen < NAME_OFF || self.at + reclen > self.len {
            return None;
        }
        let namlen = u16::from_ne_bytes([
            self.buf[self.at + NAMLEN_OFF],
            self.buf[self.at + NAMLEN_OFF + 1],
        ]) as usize;
        if NAME_OFF + namlen > reclen {
            return None;
        }
        let d_type = self.buf[self.at + TYPE_OFF];
        let name_slice = &self.buf[self.at + NAME_OFF..self.at + NAME_OFF + namlen];
        let name = String::from_utf8_lossy(name_slice).into_owned();
        Some((ino, name, d_type, reclen))
    }

    #[cfg(all(unix, not(target_os = "linux"), not(target_os = "macos")))]
    fn fill_buf(&mut self, path_for_err: &str) -> Result<usize, SysError> {
        Err(SysError::unsupported("getdents64", Some(path_for_err)))
    }

    #[cfg(all(unix, not(target_os = "linux"), not(target_os = "macos")))]
    fn parse_record(&self) -> Option<(u64, String, u8, usize)> {
        None
    }
}

#[cfg(unix)]
fn dirent_syscall_name() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "__getdirentries64"
    }
    #[cfg(not(target_os = "macos"))]
    {
        "getdents64"
    }
}

// ---------------------------------------------------------------------------
// DirReader: dedicated 64 KiB-stack OS thread for one walk's sequential reads
// ---------------------------------------------------------------------------

#[cfg(unix)]
enum ReaderCmd {
    Open {
        id: u64,
        path: String,
        follow: bool,
        resolved: bool,
        reply: oneshot::Sender<Result<(), SysError>>,
    },
    Read {
        id: u64,
        max: usize,
        path: String,
        reply: oneshot::Sender<Result<DirBatch, SysError>>,
    },
    Close {
        id: u64,
        reply: oneshot::Sender<()>,
    },
}

#[cfg(unix)]
struct EndedState {
    ended_flag: AtomicBool,
    ended_notify: Notify,
}

#[cfg(unix)]
struct ReaderInner {
    done: AtomicBool,
    cancel_notify: Notify,
    ended: Arc<EndedState>,
    tx: Mutex<Option<mpsc::Sender<ReaderCmd>>>,
    next_id: AtomicU64,
}

#[cfg(unix)]
impl Drop for ReaderInner {
    fn drop(&mut self) {
        self.done.store(true, Ordering::Release);
        if let Ok(mut guard) = self.tx.lock() {
            guard.take();
        }
        self.cancel_notify.notify_waiters();
    }
}

/// Dedicated isolated OS-thread directory reader (backing TS `DirNames`).
#[cfg(unix)]
#[derive(Clone)]
pub struct DirReader {
    inner: Arc<ReaderInner>,
}

#[cfg(unix)]
impl Default for DirReader {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(unix)]
impl DirReader {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(ReaderInner {
                done: AtomicBool::new(false),
                cancel_notify: Notify::new(),
                ended: Arc::new(EndedState {
                    ended_flag: AtomicBool::new(true),
                    ended_notify: Notify::new(),
                }),
                tx: Mutex::new(None),
                next_id: AtomicU64::new(1),
            }),
        }
    }

    /// Whether raw batched directory reading is supported on this host.
    pub fn supported() -> bool {
        cfg!(any(target_os = "linux", target_os = "macos"))
    }

    fn ensure_worker(&self, path: &str) -> Result<mpsc::Sender<ReaderCmd>, SysError> {
        if !Self::supported() {
            return Err(SysError::unsupported("getdents64", Some(path)));
        }
        if self.inner.done.load(Ordering::Acquire) {
            return Err(SysError::canceled("open", Some(path)));
        }
        let mut guard = self.inner.tx.lock().unwrap();
        if self.inner.done.load(Ordering::Acquire) {
            return Err(SysError::canceled("open", Some(path)));
        }
        if let Some(ref tx) = *guard {
            return Ok(tx.clone());
        }
        let (tx, rx) = mpsc::channel::<ReaderCmd>();
        self.inner.ended.ended_flag.store(false, Ordering::Release);
        let ended = Arc::clone(&self.inner.ended);
        std::thread::Builder::new()
            .name("dir-reader".to_string())
            .stack_size(safe_stack_size(WORKER_STACK_BYTES))
            .spawn(move || {
                struct ExitGuard(Arc<EndedState>);
                impl Drop for ExitGuard {
                    fn drop(&mut self) {
                        self.0.ended_flag.store(true, Ordering::Release);
                        self.0.ended_notify.notify_waiters();
                    }
                }
                let _guard = ExitGuard(ended);
                let mut open_dirs: HashMap<u64, OpenDirState> = HashMap::new();
                while let Ok(cmd) = rx.recv() {
                    match cmd {
                        ReaderCmd::Open {
                            id,
                            path,
                            follow,
                            resolved,
                            reply,
                        } => match OpenDirState::open(&path, follow, resolved) {
                            Ok(state) => {
                                // Keep fd owned by worker until Close or worker exit.
                                if reply.send(Ok(())).is_ok() {
                                    open_dirs.insert(id, state);
                                }
                            }
                            Err(e) => {
                                let _ = reply.send(Err(e));
                            }
                        },
                        ReaderCmd::Read {
                            id,
                            max,
                            path,
                            reply,
                        } => {
                            let res = match open_dirs.get_mut(&id) {
                                Some(state) => state.read_batch(max, &path),
                                None => Err(SysError::canceled("getdents64", Some(&path))),
                            };
                            let _ = reply.send(res);
                        }
                        ReaderCmd::Close { id, reply } => {
                            open_dirs.remove(&id);
                            let _ = reply.send(());
                        }
                    }
                }
                // Dropping `open_dirs` closes every remaining fd cleanly once
                // any blocked kernel syscall has returned.
                drop(open_dirs);
            })
            .map_err(|e| {
                self.inner.ended.ended_flag.store(true, Ordering::Release);
                self.inner.ended.ended_notify.notify_waiters();
                SysError::from_io(e, "spawn", Some(path))
            })?;
        *guard = Some(tx.clone());
        Ok(tx)
    }

    /// Opens directory `path` on the reader's worker thread and returns a folder
    /// handle id.
    pub async fn open(&self, path: String, follow: bool, resolved: bool) -> Result<u64, SysError> {
        let tx = self.ensure_worker(&path)?;
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let (reply_tx, reply_rx) = oneshot::channel();
        if tx
            .send(ReaderCmd::Open {
                id,
                path: path.clone(),
                follow,
                resolved,
                reply: reply_tx,
            })
            .is_err()
        {
            return Err(SysError::canceled("open", Some(&path)));
        }
        drop(tx);
        let canceled = self.inner.cancel_notify.notified();
        tokio::pin!(canceled);
        canceled.as_mut().enable();
        if self.inner.done.load(Ordering::Acquire) {
            return Err(SysError::canceled("open", Some(&path)));
        }
        tokio::select! {
            biased;
            _ = &mut canceled => Err(SysError::canceled("open", Some(&path))),
            res = reply_rx => match res {
                Ok(Ok(())) => Ok(id),
                Ok(Err(e)) => Err(e),
                Err(_) => Err(SysError::canceled("open", Some(&path))),
            }
        }
    }

    /// Reads at most `max` entries from open folder `id`. Returns `Ok(None)` at
    /// end-of-directory.
    pub async fn read(
        &self,
        id: u64,
        max: usize,
        path: String,
    ) -> Result<Option<DirBatch>, SysError> {
        if self.inner.done.load(Ordering::Acquire) {
            return Err(SysError::canceled("getdents64", Some(&path)));
        }
        let tx = {
            let guard = self.inner.tx.lock().unwrap();
            guard.clone()
        };
        let Some(tx) = tx else {
            return Err(SysError::canceled("getdents64", Some(&path)));
        };
        let (reply_tx, reply_rx) = oneshot::channel();
        if tx
            .send(ReaderCmd::Read {
                id,
                max: max.max(1),
                path: path.clone(),
                reply: reply_tx,
            })
            .is_err()
        {
            return Err(SysError::canceled("getdents64", Some(&path)));
        }
        drop(tx);
        let canceled = self.inner.cancel_notify.notified();
        tokio::pin!(canceled);
        canceled.as_mut().enable();
        if self.inner.done.load(Ordering::Acquire) {
            return Err(SysError::canceled("getdents64", Some(&path)));
        }
        tokio::select! {
            biased;
            _ = &mut canceled => Err(SysError::canceled("getdents64", Some(&path))),
            res = reply_rx => match res {
                Ok(Ok(batch)) => {
                    if batch.entries.is_empty() {
                        Ok(None)
                    } else {
                        Ok(Some(batch))
                    }
                }
                Ok(Err(e)) => Err(e),
                Err(_) => Err(SysError::canceled("getdents64", Some(&path))),
            }
        }
    }

    /// Closes folder `id` on the worker thread (or waits for thread shutdown if
    /// the reader was already ended, ensuring the fd is never closed early).
    pub async fn close_folder(&self, id: u64) {
        let tx = {
            let guard = self.inner.tx.lock().unwrap();
            guard.clone()
        };
        if let Some(tx) = tx {
            let (reply_tx, reply_rx) = oneshot::channel();
            if tx
                .send(ReaderCmd::Close {
                    id,
                    reply: reply_tx,
                })
                .is_ok()
            {
                drop(tx);
                let _ = reply_rx.await;
                return;
            }
        }
        self.wait_ended().await;
    }

    /// Ends the reader: fails waiting calls immediately with `ECANCELED`, drops
    /// the worker channel, and resolves once the OS worker thread has exited
    /// (after any blocked kernel syscall returns and releases its held fds).
    pub async fn end(&self) {
        self.inner.done.store(true, Ordering::Release);
        {
            let mut guard = self.inner.tx.lock().unwrap();
            guard.take();
        }
        self.inner.cancel_notify.notify_waiters();
        self.wait_ended().await;
    }

    async fn wait_ended(&self) {
        loop {
            let notified = self.inner.ended.ended_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.inner.ended.ended_flag.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    }
}

/// Dedicated isolated OS-thread directory reader (backing TS `DirNames`).
#[cfg(not(unix))]
#[derive(Clone, Default)]
pub struct DirReader {
    _private: (),
}

#[cfg(not(unix))]
impl DirReader {
    pub fn new() -> Self {
        Self { _private: () }
    }

    /// Whether raw batched directory reading is supported on this host.
    pub fn supported() -> bool {
        false
    }

    /// Opens directory `path` on the reader's worker thread and returns a folder
    /// handle id.
    pub async fn open(
        &self,
        path: String,
        _follow: bool,
        _resolved: bool,
    ) -> Result<u64, SysError> {
        Err(SysError::unsupported("getdents64", Some(&path)))
    }

    /// Reads at most `max` entries from open folder `id`. Returns `Ok(None)` at
    /// end-of-directory.
    pub async fn read(
        &self,
        _id: u64,
        _max: usize,
        path: String,
    ) -> Result<Option<DirBatch>, SysError> {
        Err(SysError::canceled("getdents64", Some(&path)))
    }

    /// Closes folder `id` on the worker thread.
    pub async fn close_folder(&self, _id: u64) {}

    /// Ends the reader.
    pub async fn end(&self) {}
}

// ---------------------------------------------------------------------------
// DirPool: bounded 64 KiB-stack OS thread pool with hung-mount isolation
// ---------------------------------------------------------------------------

/// Configuration for [`DirPool`].
#[derive(Debug, Clone, Copy)]
pub struct DirPoolConfig {
    pub size: usize,
    pub wait_ms: u64,
    pub idle_ms: u64,
}

impl Default for DirPoolConfig {
    fn default() -> Self {
        Self {
            size: DEFAULT_DIR_POOL_SIZE,
            wait_ms: DEFAULT_DIR_POOL_WAIT_MS,
            idle_ms: DEFAULT_DIR_POOL_IDLE_MS,
        }
    }
}

/// One kernel call of a listing that returned.
#[cfg(unix)]
enum ListStep {
    Opened,
    Batch(Vec<DirEntry>),
    /// The last step: the worker holds no fd any more.
    Done(Result<(), SysError>),
}

#[cfg(unix)]
struct PoolJob {
    path: String,
    max: usize,
    follow: bool,
    steps: tokio_mpsc::UnboundedSender<ListStep>,
}

#[cfg(unix)]
struct WorkerSlot {
    id: u64,
    tx: mpsc::SyncSender<PoolJob>,
}

#[cfg(unix)]
struct PoolState {
    held: usize,
    next_id: u64,
    free: Vec<WorkerSlot>,
}

#[cfg(unix)]
struct PoolInner {
    cfg: DirPoolConfig,
    state: Mutex<PoolState>,
    notify: Notify,
}

#[cfg(unix)]
struct PoolHandle {
    inner: Arc<PoolInner>,
}

#[cfg(unix)]
impl Drop for PoolHandle {
    fn drop(&mut self) {
        if let Ok(mut state) = self.inner.state.lock() {
            state.free.clear();
        }
    }
}

/// Bounded pool of isolated OS threads for one-shot directory listings.
#[cfg(unix)]
#[derive(Clone)]
pub struct DirPool {
    handle: Arc<PoolHandle>,
}

#[cfg(unix)]
impl Default for DirPool {
    fn default() -> Self {
        Self::new(DirPoolConfig::default())
    }
}

#[cfg(unix)]
impl DirPool {
    pub fn new(mut cfg: DirPoolConfig) -> Self {
        cfg.size = cfg.size.max(1);
        let inner = Arc::new(PoolInner {
            cfg,
            state: Mutex::new(PoolState {
                held: 0,
                next_id: 1,
                free: Vec::new(),
            }),
            notify: Notify::new(),
        });
        Self {
            handle: Arc::new(PoolHandle { inner }),
        }
    }

    fn inner(&self) -> &Arc<PoolInner> {
        &self.handle.inner
    }

    /// Number of threads currently held (active, idle, or retired while still
    /// blocked in a kernel syscall).
    pub fn readers(&self) -> usize {
        self.inner().state.lock().unwrap().held
    }

    /// Lists at most `max` entries of `path` (following a symlink at the last
    /// component, matching `readdir`).
    ///
    /// - Returns `EBUSY` if all `size` pool slots stay occupied for `wait_ms`.
    /// - Returns `ETIMEDOUT` if one call (the open, or a batch of names) does
    ///   not return within `wait_ms`; the blocked thread is retired (keeping its
    ///   fd open and holding its pool slot until the kernel syscall returns).
    ///   A large directory that keeps answering takes as long as it needs.
    pub async fn list(&self, path: String, max: usize) -> Result<Vec<DirEntry>, SysError> {
        if max < 1 {
            return Ok(Vec::new());
        }
        if !DirReader::supported() {
            return Err(SysError::unsupported("getdents64", Some(&path)));
        }

        let wait = Duration::from_millis(self.inner().cfg.wait_ms);
        let deadline = Instant::now() + wait;
        let slot = self.acquire_slot(&path, deadline).await?;

        let (steps, reply) = tokio_mpsc::unbounded_channel();
        let job = PoolJob {
            path: path.clone(),
            max,
            follow: true,
            steps,
        };
        if slot.tx.send(job).is_err() {
            // Worker exited on idle race; caller can retry or fail.
            return Err(SysError::busy("opendir", Some(&path)));
        }

        match collect_steps(reply, wait).await {
            Some(Ok(entries)) => {
                self.return_slot(slot);
                Ok(entries)
            }
            Some(Err(e)) => {
                self.return_slot(slot);
                Err(e)
            }
            None => {
                // Dropping `slot.tx` makes the worker exit as soon as its
                // blocked syscall returns, keeping the fd open and holding its
                // `held` pool slot until then.
                drop(slot);
                Err(SysError::timed_out("opendir", Some(&path)))
            }
        }
    }

    async fn acquire_slot(&self, path: &str, deadline: Instant) -> Result<WorkerSlot, SysError> {
        loop {
            let notified = self.inner().notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut state = self.inner().state.lock().unwrap();
                if let Some(slot) = state.free.pop() {
                    return Ok(slot);
                }
                if state.held < self.inner().cfg.size {
                    let id = state.next_id;
                    state.next_id += 1;
                    state.held += 1;
                    drop(state);
                    return self.spawn_worker(id, path);
                }
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(SysError::busy("opendir", Some(path)));
            }
            if tokio::time::timeout(deadline - now, &mut notified)
                .await
                .is_err()
            {
                return Err(SysError::busy("opendir", Some(path)));
            }
        }
    }

    fn spawn_worker(&self, id: u64, path: &str) -> Result<WorkerSlot, SysError> {
        let (tx, rx) = mpsc::sync_channel::<PoolJob>(1);
        let inner = Arc::clone(self.inner());
        let idle = Duration::from_millis(self.inner().cfg.idle_ms);
        let spawned = std::thread::Builder::new()
            .name(format!("dir-pool-{id}"))
            .stack_size(safe_stack_size(WORKER_STACK_BYTES))
            .spawn(move || {
                struct HeldGuard {
                    inner: Arc<PoolInner>,
                    id: u64,
                }
                impl Drop for HeldGuard {
                    fn drop(&mut self) {
                        let mut state = self.inner.state.lock().unwrap();
                        state.free.retain(|s| s.id != self.id);
                        state.held = state.held.saturating_sub(1);
                        drop(state);
                        self.inner.notify.notify_one();
                    }
                }
                let _guard = HeldGuard {
                    inner: Arc::clone(&inner),
                    id,
                };

                loop {
                    let job = match rx.recv_timeout(idle) {
                        Ok(job) => job,
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            // Only retire on idle if our slot is still sitting in `free`.
                            // If a caller just popped it, stay alive to receive their job.
                            let mut state = inner.state.lock().unwrap();
                            if let Some(pos) = state.free.iter().position(|s| s.id == id) {
                                state.free.remove(pos);
                                break;
                            }
                            drop(state);
                            match rx.recv() {
                                Ok(job) => job,
                                Err(_) => break,
                            }
                        }
                    };

                    let res = run_list_job(&job);
                    // A caller that timed out took the slot out of the pool:
                    // exit so that `HeldGuard` frees it.
                    if job.steps.send(ListStep::Done(res)).is_err() {
                        break;
                    }
                }
            });

        match spawned {
            Ok(_) => Ok(WorkerSlot { id, tx }),
            Err(e) => {
                let mut state = self.inner().state.lock().unwrap();
                state.held = state.held.saturating_sub(1);
                drop(state);
                self.inner().notify.notify_one();
                Err(SysError::from_io(e, "spawn", Some(path)))
            }
        }
    }

    fn return_slot(&self, slot: WorkerSlot) {
        let mut state = self.inner().state.lock().unwrap();
        state.free.push(slot);
        drop(state);
        self.inner().notify.notify_one();
    }
}

/// The entries of a listing whose every step came within `wait` of the one
/// before; `None` when one did not.
#[cfg(unix)]
async fn collect_steps(
    mut steps: tokio_mpsc::UnboundedReceiver<ListStep>,
    wait: Duration,
) -> Option<Result<Vec<DirEntry>, SysError>> {
    let mut entries = Vec::new();
    loop {
        match tokio::time::timeout(wait, steps.recv()).await.ok()?? {
            ListStep::Opened => {}
            ListStep::Batch(batch) => entries.extend(batch),
            ListStep::Done(res) => return Some(res.map(|()| entries)),
        }
    }
}

#[cfg(unix)]
fn run_list_job(job: &PoolJob) -> Result<(), SysError> {
    let mut state = OpenDirState::open(&job.path, job.follow, false)?;
    let mut left = job.max;
    // Nobody listens once the caller timed out.
    let mut listening = job.steps.send(ListStep::Opened).is_ok();
    while listening && left > 0 {
        let batch = state.read_batch(left.min(256), &job.path)?;
        if batch.entries.is_empty() {
            break;
        }
        left = left.saturating_sub(batch.entries.len());
        listening = job.steps.send(ListStep::Batch(batch.entries)).is_ok();
        if batch.end {
            break;
        }
    }
    Ok(())
}

/// Bounded pool of isolated OS threads for one-shot directory listings.
#[cfg(not(unix))]
#[derive(Clone, Default)]
pub struct DirPool {
    _private: (),
}

#[cfg(not(unix))]
impl DirPool {
    pub fn new(_cfg: DirPoolConfig) -> Self {
        Self { _private: () }
    }

    /// Number of threads currently held (active, idle, or retired while still
    /// blocked in a kernel syscall).
    pub fn readers(&self) -> usize {
        0
    }

    /// Lists at most `max` entries of `path`.
    pub async fn list(&self, path: String, max: usize) -> Result<Vec<DirEntry>, SysError> {
        if max < 1 {
            return Ok(Vec::new());
        }
        Err(SysError::unsupported("getdents64", Some(&path)))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::fs;
    use std::os::unix::fs::symlink;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "machine-sys-dirpool-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn dir_reader_reads_many_entries_in_batches_and_ends_cleanly() {
        let root = temp_dir("reader");
        let pad = "é".repeat(30);
        let mut want = HashSet::new();
        for i in 0..400 {
            let name = format!("f{i}-{pad}-{}", i % 25);
            fs::write(root.join(&name), b"").unwrap();
            want.insert(name);
        }
        fs::create_dir(root.join("sub")).unwrap();
        want.insert("sub".into());
        symlink(root.join("sub"), root.join("lnk")).unwrap();
        want.insert("lnk".into());

        let reader = DirReader::new();
        let fid = reader
            .open(root.to_str().unwrap().to_string(), false, false)
            .await
            .unwrap();
        let mut got = Vec::new();
        let mut kinds = HashMap::new();
        while let Some(batch) = reader
            .read(fid, 13, root.to_str().unwrap().to_string())
            .await
            .unwrap()
        {
            assert!(batch.entries.len() <= 13);
            for e in batch.entries {
                kinds.insert(e.name.clone(), e.kind);
                got.push(e.name);
            }
        }
        assert_eq!(got.len(), want.len());
        assert_eq!(got.into_iter().collect::<HashSet<_>>(), want);
        assert_eq!(kinds.get("sub"), Some(&DirKind::Dir));
        assert_eq!(kinds.get("lnk"), Some(&DirKind::Link));

        reader.close_folder(fid).await;
        reader.end().await;
        let err = reader
            .open(root.to_str().unwrap().to_string(), false, false)
            .await
            .unwrap_err();
        assert_eq!(err.code, "ECANCELED");
        fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn dir_pool_lists_and_retires_idle_threads() {
        let root = temp_dir("pool");
        for i in 0..100 {
            fs::write(root.join(format!("f{i}")), b"").unwrap();
        }
        let pool = DirPool::new(DirPoolConfig {
            size: 2,
            wait_ms: 5_000,
            idle_ms: 50,
        });
        let ten = pool
            .list(root.to_str().unwrap().to_string(), 10)
            .await
            .unwrap();
        assert_eq!(ten.len(), 10);
        assert_eq!(pool.readers(), 1);
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(pool.readers(), 0);
        fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_listing_is_timed_call_by_call() {
        let wait = Duration::from_millis(100);
        let batch = |n: usize| {
            let name = format!("f{n}");
            ListStep::Batch(vec![DirEntry {
                name,
                kind: DirKind::File,
            }])
        };

        // Ten slow batches take ten times the wait of one call.
        let (tx, rx) = tokio_mpsc::unbounded_channel();
        let slow = tokio::spawn(async move {
            let _ = tx.send(ListStep::Opened);
            for i in 0..10 {
                tokio::time::sleep(Duration::from_millis(90)).await;
                let _ = tx.send(batch(i));
            }
            let _ = tx.send(ListStep::Done(Ok(())));
        });
        let entries = collect_steps(rx, wait).await.unwrap().unwrap();
        assert_eq!(entries.len(), 10);
        slow.await.unwrap();

        // One call that does not return ends it.
        let (tx, rx) = tokio_mpsc::unbounded_channel();
        tx.send(ListStep::Opened).unwrap();
        assert!(collect_steps(rx, wait).await.is_none());
        drop(tx);
    }

    #[tokio::test]
    async fn dir_reader_drop_exits_worker_without_end() {
        let root = temp_dir("drop-reader");
        fs::write(root.join("a"), b"").unwrap();
        let reader = DirReader::new();
        let _fid = reader
            .open(root.to_str().unwrap().to_string(), false, false)
            .await
            .unwrap();
        let ended = Arc::clone(&reader.inner.ended);
        assert!(!ended.ended_flag.load(Ordering::Acquire));
        drop(reader);
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let notified = ended.ended_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if ended.ended_flag.load(Ordering::Acquire) {
                    return;
                }
                notified.await;
            }
        })
        .await
        .expect("worker thread must exit promptly when DirReader is dropped");
        fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn dir_pool_drop_retires_idle_workers_immediately() {
        let root = temp_dir("drop-pool");
        fs::write(root.join("a"), b"").unwrap();
        let pool = DirPool::new(DirPoolConfig {
            size: 2,
            wait_ms: 5_000,
            idle_ms: 60_000,
        });
        let _ = pool
            .list(root.to_str().unwrap().to_string(), 10)
            .await
            .unwrap();
        let inner = Arc::clone(pool.inner());
        assert_eq!(inner.state.lock().unwrap().held, 1);
        drop(pool);
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let notified = inner.notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if inner.state.lock().unwrap().held == 0 {
                    return;
                }
                notified.await;
            }
        })
        .await
        .expect("idle pool workers must exit promptly when DirPool is dropped");
        fs::remove_dir_all(&root).unwrap();
    }
}
