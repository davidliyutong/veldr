//! Lockless SQLite file fingerprinting (`.db` / `-wal` / `-shm` / `-journal`)
//! and schema-agnostic off-thread read-only SQLite query execution via
//! `rusqlite`.
//!
//! Zero plugin table names or business logic exist in this module.

use machine_sys::{safe_stack_size, SysError};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, InterruptHandle, OpenFlags};
#[cfg(unix)]
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tokio::sync::{oneshot, Notify};

/// Error code returned when a request timed out or was cancelled (worker stopped).
pub const SQLITE_NO_ANSWER: i32 = -2;

const DEFAULT_BATCH_ROWS: usize = 1024;
const DEFAULT_BATCH_BYTES: usize = 4 << 20;
const SQLITE_WORKER_STACK_BYTES: usize = 512 * 1024;

#[cfg(unix)]
const SQLITE_HEADER_BYTES: usize = 100;
#[cfg(unix)]
const WAL_HEADER_BYTES: usize = 32;
#[cfg(unix)]
const WAL_FRAME_HEADER_BYTES: usize = 24;
#[cfg(unix)]
const SHM_HEADER_BYTES: usize = 96;
#[cfg(unix)]
const JOURNAL_HEADER_BYTES: usize = 28;
#[cfg(unix)]
const WAL_MAGIC_LE: u32 = 0x377f_0682;
#[cfg(unix)]
const WAL_MAGIC_BE: u32 = 0x377f_0683;

/// Result of lockless read-only inspection of a SQLite database and its side files.
#[derive(Debug, Clone)]
pub struct SqliteFingerprint {
    pub wal: bool,
    pub stamp: String,
    pub size: u64,
    pub mtime: i64,
}

/// Bind parameter value for schema-agnostic SQLite queries.
#[derive(Debug, Clone)]
pub enum SqlParam {
    Null,
    Int(i64),
    Float(f64),
    Text(String),
    Blob(Vec<u8>),
}

impl rusqlite::ToSql for SqlParam {
    fn to_sql(&self) -> rusqlite::Result<rusqlite::types::ToSqlOutput<'_>> {
        match self {
            Self::Null => Ok(rusqlite::types::ToSqlOutput::Owned(
                rusqlite::types::Value::Null,
            )),
            Self::Int(v) => Ok(rusqlite::types::ToSqlOutput::Owned(
                rusqlite::types::Value::Integer(*v),
            )),
            Self::Float(v) => Ok(rusqlite::types::ToSqlOutput::Owned(
                rusqlite::types::Value::Real(*v),
            )),
            Self::Text(s) => Ok(rusqlite::types::ToSqlOutput::Borrowed(ValueRef::Text(
                s.as_bytes(),
            ))),
            Self::Blob(b) => Ok(rusqlite::types::ToSqlOutput::Borrowed(ValueRef::Blob(b))),
        }
    }
}

/// Dynamic cell value returned from a read-only SQLite query.
#[derive(Debug, Clone, PartialEq)]
pub enum SqlValue {
    Null,
    Int(i64),
    Float(f64),
    Text(String),
    Blob(Vec<u8>),
}

impl SqlValue {
    fn approx_bytes(&self) -> usize {
        match self {
            Self::Null | Self::Int(_) | Self::Float(_) => 8,
            Self::Text(s) => s.len(),
            Self::Blob(b) => b.len(),
        }
    }
}

/// One row of a SQLite result set (values ordered identically to `columns`).
pub type SqlRow = Vec<SqlValue>;

/// One batch of rows returned by `all`, `query`, or `more`.
#[derive(Debug, Clone)]
pub struct SqlQueryBatch {
    pub columns: Vec<String>,
    pub rows: Vec<SqlRow>,
    pub done: bool,
}

/// Reply from a [`SqliteReader`] operation.
#[derive(Debug, Clone)]
pub enum SqlReply {
    Ok(Option<SqlQueryBatch>),
    Err { errcode: i32, message: String },
}

// ---------------------------------------------------------------------------
// Lockless SQLite file fingerprinting
// ---------------------------------------------------------------------------

#[cfg(unix)]
fn read_at_most_fd(fd: i32, pos: u64, n: usize) -> Result<Vec<u8>, SysError> {
    if n == 0 {
        return Ok(Vec::new());
    }
    let mut buf = vec![0u8; n];
    let mut got = 0usize;
    while got < n {
        let r = unsafe {
            libc::pread(
                fd,
                buf.as_mut_ptr().add(got).cast(),
                n - got,
                (pos + got as u64) as libc::off_t,
            )
        };
        if r < 0 {
            let e = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO);
            if e == libc::EINTR {
                continue;
            }
            return Err(SysError::from_errno(e, "pread", None));
        }
        if r == 0 {
            break;
        }
        got += r as usize;
    }
    buf.truncate(got);
    Ok(buf)
}

#[cfg(unix)]
fn fingerprint_wal_fd(fd: i32, size: u64) -> Result<String, SysError> {
    if size == 0 {
        return Ok("0".to_string());
    }
    let hdr = read_at_most_fd(fd, 0, (size as usize).min(WAL_HEADER_BYTES))?;
    let mut h = Sha256::new();
    h.update(&hdr);
    if hdr.len() < WAL_HEADER_BYTES {
        return Ok(hex::encode(h.finalize())[..32].to_string());
    }

    let magic = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]);
    let page_size = u32::from_be_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]);
    let valid_page = (512..=65536).contains(&page_size) && (page_size & (page_size - 1)) == 0;
    if (magic != WAL_MAGIC_LE && magic != WAL_MAGIC_BE) || !valid_page {
        let tail_len = (size as usize).min(WAL_FRAME_HEADER_BYTES);
        let tail = read_at_most_fd(fd, size - tail_len as u64, tail_len)?;
        h.update(&tail);
        return Ok(hex::encode(h.finalize())[..32].to_string());
    }

    let frame_size = WAL_FRAME_HEADER_BYTES as u64 + page_size as u64;
    let total_frames = (size.saturating_sub(WAL_HEADER_BYTES as u64)) / frame_size;
    if total_frames == 0 {
        return Ok(hex::encode(h.finalize())[..32].to_string());
    }

    let salt = &hdr[16..24];
    let read_frame_hdr = |index1: u64| -> Result<Vec<u8>, SysError> {
        let off = WAL_HEADER_BYTES as u64 + (index1 - 1) * frame_size;
        read_at_most_fd(fd, off, WAL_FRAME_HEADER_BYTES)
    };
    let matches_salt = |fhdr: &[u8]| fhdr.len() == WAL_FRAME_HEADER_BYTES && &fhdr[8..16] == salt;

    let mut lo = 1u64;
    let mut hi = total_frames;
    let mut active_idx = 0u64;
    let mut active_hdr: Option<Vec<u8>> = None;
    while lo <= hi {
        let mid = lo + (hi - lo) / 2;
        let fhdr = read_frame_hdr(mid)?;
        if matches_salt(&fhdr) {
            active_idx = mid;
            active_hdr = Some(fhdr);
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }

    h.update(format!(":{active_idx}:").as_bytes());
    if let Some(ah) = active_hdr {
        h.update(&ah);
    }
    if total_frames != active_idx {
        h.update(b":last:");
        let last_hdr = read_frame_hdr(total_frames)?;
        h.update(&last_hdr);
    }
    Ok(hex::encode(h.finalize())[..32].to_string())
}

/// Locklessly fingerprints a SQLite database and its `-wal`, `-shm`, `-journal`
/// side files without creating any file or acquiring SQLite locks.
///
/// Refuses symlinks, FIFOs, devices, and files not owned by `require_uid`
/// (returning `SysError` with code `EINVAL` / `EACCES` / `ELOOP` / `ENOENT`).
pub async fn sqlite_fingerprint(
    path: String,
    require_uid: Option<u32>,
) -> Result<SqliteFingerprint, SysError> {
    tokio::task::spawn_blocking(move || sqlite_fingerprint_sync(&path, require_uid))
        .await
        .map_err(|_| SysError::with_code("EIO", "sqliteFingerprint", None))?
}

#[cfg(unix)]
fn sqlite_fingerprint_sync(
    path: &str,
    require_uid: Option<u32>,
) -> Result<SqliteFingerprint, SysError> {
    use crate::prefix::fstat_proof;
    use std::ffi::CString;

    let mut parts: Vec<String> = Vec::with_capacity(4);
    let mut wal = false;
    let mut total_size = 0u64;
    let mut max_mtime = 0i64;

    for suffix in ["", "-wal", "-shm", "-journal"] {
        let file_path = format!("{path}{suffix}");
        let c_path = CString::new(file_path.as_str())
            .map_err(|_| SysError::invalid("open", Some(&file_path)))?;
        let fd = unsafe {
            libc::open(
                c_path.as_ptr(),
                libc::O_RDONLY
                    | libc::O_NONBLOCK
                    | libc::O_NOFOLLOW
                    | libc::O_NOCTTY
                    | libc::O_CLOEXEC,
                0 as libc::c_uint,
            )
        };
        if fd < 0 {
            let err = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO);
            if !suffix.is_empty() && err == libc::ENOENT {
                parts.push("-".to_string());
                continue;
            }
            return Err(SysError::from_errno(err, "open", Some(&file_path)));
        }
        struct FdGuard(i32);
        impl Drop for FdGuard {
            fn drop(&mut self) {
                unsafe { libc::close(self.0) };
            }
        }
        let _g = FdGuard(fd);
        let st = fstat_proof(fd, require_uid)?;

        let sig = match suffix {
            "" => {
                let hdr = read_at_most_fd(fd, 0, (st.size as usize).min(SQLITE_HEADER_BYTES))?;
                total_size += st.size;
                max_mtime = max_mtime.max(st.mtime_ns as i64);
                hex::encode(Sha256::digest(&hdr))[..32].to_string()
            }
            "-wal" => {
                wal = true;
                total_size += st.size;
                max_mtime = max_mtime.max(st.mtime_ns as i64);
                fingerprint_wal_fd(fd, st.size)?
            }
            "-shm" => {
                let shm = read_at_most_fd(fd, 0, (st.size as usize).min(SHM_HEADER_BYTES))?;
                // Rebuilding a WAL-index resets iChange and the header checksum
                // without changing the committed snapshot. For two identical
                // SQLite WalIndexHdr copies use isInit through aSalt, including
                // mxFrame and its checksum. Keep torn or unfamiliar headers whole.
                let snapshot = if shm.len() == SHM_HEADER_BYTES
                    && shm.starts_with(&3_007_000u32.to_ne_bytes())
                    && shm[..48] == shm[48..]
                {
                    &shm[12..40]
                } else {
                    &shm[..]
                };
                hex::encode(Sha256::digest(snapshot))[..32].to_string()
            }
            "-journal" => {
                let jrn = read_at_most_fd(fd, 0, (st.size as usize).min(JOURNAL_HEADER_BYTES))?;
                hex::encode(Sha256::digest(&jrn))[..32].to_string()
            }
            _ => String::new(),
        };
        // SQLite readers update the read marks after the two WAL-index
        // headers. Those writes can change the shm timestamps even when
        // the snapshot is unchanged. Keep its identity, size and headers.
        let proof = if suffix == "-shm" {
            format!("{}:{}", st.identity, st.size)
        } else {
            st.stamp
        };
        parts.push(format!("{proof}#{sig}"));
    }

    Ok(SqliteFingerprint {
        wal,
        stamp: parts.join("|"),
        size: total_size,
        mtime: max_mtime,
    })
}

#[cfg(not(unix))]
fn sqlite_fingerprint_sync(
    path: &str,
    _require_uid: Option<u32>,
) -> Result<SqliteFingerprint, SysError> {
    Err(SysError::unsupported("sqliteFingerprint", Some(path)))
}

// ---------------------------------------------------------------------------
// Off-thread schema-agnostic read-only SQLite session (`SqliteReader`)
// ---------------------------------------------------------------------------

enum SqlCmd {
    Open {
        target: String,
        is_uri: bool,
        reply: oneshot::Sender<SqlReply>,
    },
    All {
        sql: String,
        params: Vec<SqlParam>,
        reply: oneshot::Sender<SqlReply>,
    },
    Query {
        sql: String,
        params: Vec<SqlParam>,
        max_rows: usize,
        max_bytes: usize,
        reply: oneshot::Sender<SqlReply>,
    },
    More {
        reply: oneshot::Sender<SqlReply>,
    },
    Close {
        reply: oneshot::Sender<SqlReply>,
    },
}

struct WorkerHandle {
    gen: u64,
    tx: mpsc::SyncSender<SqlCmd>,
    interrupt: Arc<Mutex<Option<InterruptHandle>>>,
}

struct ReaderInner {
    worker: Mutex<Option<WorkerHandle>>,
    gen: AtomicU64,
    cancel_notify: Notify,
    closed: AtomicBool,
}

impl Drop for ReaderInner {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release);
        let handle = if let Ok(mut guard) = self.worker.lock() {
            self.gen.fetch_add(1, Ordering::AcqRel);
            guard.take()
        } else {
            self.gen.fetch_add(1, Ordering::AcqRel);
            None
        };
        if let Some(h) = handle {
            if let Ok(ih) = h.interrupt.lock() {
                if let Some(ref handle) = *ih {
                    handle.interrupt();
                }
            }
            drop(h.tx);
        }
        self.cancel_notify.notify_waiters();
    }
}

/// Dedicated lightweight OS-thread read-only SQLite session.
///
/// Supports `?immutable=1` URIs, batched streaming (`query` + `more`),
/// `PRAGMA query_only = 1; PRAGMA busy_timeout = 0;`, `sqlite3_interrupt` on
/// query timeout/cancellation, and detached thread retirement on hung-FIFO
/// `open()` timeouts so the caller's event loop is never blocked.
#[derive(Clone)]
pub struct SqliteReader {
    inner: Arc<ReaderInner>,
}

impl Default for SqliteReader {
    fn default() -> Self {
        Self::new()
    }
}

impl SqliteReader {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(ReaderInner {
                worker: Mutex::new(None),
                gen: AtomicU64::new(1),
                cancel_notify: Notify::new(),
                closed: AtomicBool::new(false),
            }),
        }
    }

    /// Whether the underlying worker thread is currently active.
    pub fn running(&self) -> bool {
        self.inner.worker.lock().unwrap().is_some()
    }

    fn ensure_worker(&self) -> Result<(mpsc::SyncSender<SqlCmd>, u64), SqlReply> {
        if self.inner.closed.load(Ordering::Acquire) {
            return Err(SqlReply::Err {
                errcode: SQLITE_NO_ANSWER,
                message: "reader closed".to_string(),
            });
        }
        let mut guard = self.inner.worker.lock().unwrap();
        if self.inner.closed.load(Ordering::Acquire) {
            return Err(SqlReply::Err {
                errcode: SQLITE_NO_ANSWER,
                message: "reader closed".to_string(),
            });
        }
        if let Some(ref handle) = *guard {
            return Ok((handle.tx.clone(), handle.gen));
        }

        let (tx, rx) = mpsc::sync_channel::<SqlCmd>(2);
        let interrupt: Arc<Mutex<Option<InterruptHandle>>> = Arc::new(Mutex::new(None));
        let interrupt_w = Arc::clone(&interrupt);

        let spawned = std::thread::Builder::new()
            .name("sqlite-ro".to_string())
            .stack_size(safe_stack_size(SQLITE_WORKER_STACK_BYTES))
            .spawn(move || sqlite_worker_loop(rx, interrupt_w));
        if let Err(e) = spawned {
            return Err(SqlReply::Err {
                errcode: -1,
                message: e.to_string(),
            });
        }

        let gen = self.inner.gen.load(Ordering::Acquire);
        *guard = Some(WorkerHandle {
            gen,
            tx: tx.clone(),
            interrupt,
        });
        Ok((tx, gen))
    }

    /// Retires the current worker thread immediately (interrupting any active
    /// SQL query and dropping its command sender so it exits once any blocked
    /// kernel open returns). Does not permanently close the `SqliteReader`, so
    /// subsequent calls may spawn a fresh thread unless `close()` was called.
    pub fn abort_worker(&self) {
        let handle = {
            let mut guard = self.inner.worker.lock().unwrap();
            self.inner.gen.fetch_add(1, Ordering::AcqRel);
            guard.take()
        };
        if let Some(h) = handle {
            if let Some(ih) = h.interrupt.lock().unwrap().as_ref() {
                ih.interrupt();
            }
            drop(h.tx);
        }
        self.inner.cancel_notify.notify_waiters();
    }

    /// Permanently closes this reader and retires any running worker thread.
    pub fn close(&self) {
        self.inner.closed.store(true, Ordering::Release);
        self.abort_worker();
    }

    async fn send_cmd(&self, cmd: SqlCmd, timeout_ms: u64) -> SqlReply {
        let is_close = matches!(cmd, SqlCmd::Close { .. });
        if is_close && !self.running() {
            return SqlReply::Ok(None);
        }
        let (tx, my_gen) = match self.ensure_worker() {
            Ok(pair) => pair,
            Err(r) => return r,
        };

        let (reply_rx, cmd) = attach_reply_channel(cmd);
        // Never block a Tokio worker thread on a full `SyncSender`: fail fast
        // with `worker busy` when the dedicated SQLite thread is saturated or
        // wedged (e.g. opening a FIFO), and drop `tx` immediately so
        // `abort_worker()` dropping `h.tx` disconnects the channel.
        let send_res = tx.try_send(cmd);
        drop(tx);
        match send_res {
            Ok(()) => {}
            Err(mpsc::TrySendError::Full(_)) => {
                return SqlReply::Err {
                    errcode: SQLITE_NO_ANSWER,
                    message: "worker busy".to_string(),
                };
            }
            Err(mpsc::TrySendError::Disconnected(_)) => {
                if self.inner.gen.load(Ordering::Acquire) == my_gen {
                    self.abort_worker();
                }
                return SqlReply::Err {
                    errcode: SQLITE_NO_ANSWER,
                    message: "worker stopped".to_string(),
                };
            }
        }

        let cancelled = self.inner.cancel_notify.notified();
        tokio::pin!(cancelled);
        cancelled.as_mut().enable();
        if self.inner.closed.load(Ordering::Acquire)
            || self.inner.gen.load(Ordering::Acquire) != my_gen
        {
            return SqlReply::Err {
                errcode: SQLITE_NO_ANSWER,
                message: "cancelled".to_string(),
            };
        }
        let timeout = Duration::from_millis(timeout_ms.max(1));

        tokio::select! {
            biased;
            _ = &mut cancelled => {
                if self.inner.gen.load(Ordering::Acquire) == my_gen {
                    self.abort_worker();
                }
                SqlReply::Err {
                    errcode: SQLITE_NO_ANSWER,
                    message: "cancelled".to_string(),
                }
            }
            res = tokio::time::timeout(timeout, reply_rx) => match res {
                Ok(Ok(reply)) => reply,
                Ok(Err(_)) => {
                    if self.inner.gen.load(Ordering::Acquire) == my_gen {
                        self.abort_worker();
                    }
                    SqlReply::Err {
                        errcode: SQLITE_NO_ANSWER,
                        message: "worker exited".to_string(),
                    }
                }
                Err(_) => {
                    if self.inner.gen.load(Ordering::Acquire) == my_gen {
                        self.abort_worker();
                    }
                    SqlReply::Err {
                        errcode: SQLITE_NO_ANSWER,
                        message: "timed out".to_string(),
                    }
                }
            }
        }
    }

    /// Opens `target` read-only (`is_uri = true` for `file://...?immutable=1`).
    pub async fn open(&self, target: String, is_uri: bool, timeout_ms: u64) -> SqlReply {
        let (dummy_tx, _) = oneshot::channel();
        self.send_cmd(
            SqlCmd::Open {
                target,
                is_uri,
                reply: dummy_tx,
            },
            timeout_ms,
        )
        .await
    }

    /// Executes `sql` with `params` and returns all rows at once (`done = true`).
    pub async fn all(&self, sql: String, params: Vec<SqlParam>, timeout_ms: u64) -> SqlReply {
        let (dummy_tx, _) = oneshot::channel();
        self.send_cmd(
            SqlCmd::All {
                sql,
                params,
                reply: dummy_tx,
            },
            timeout_ms,
        )
        .await
    }

    /// Starts a batched streaming query (at most `max_rows` rows or `max_bytes`
    /// per batch).
    pub async fn query(
        &self,
        sql: String,
        params: Vec<SqlParam>,
        max_rows: Option<usize>,
        max_bytes: Option<usize>,
        timeout_ms: u64,
    ) -> SqlReply {
        let (dummy_tx, _) = oneshot::channel();
        self.send_cmd(
            SqlCmd::Query {
                sql,
                params,
                max_rows: max_rows.unwrap_or(DEFAULT_BATCH_ROWS).max(1),
                max_bytes: max_bytes.unwrap_or(DEFAULT_BATCH_BYTES).max(1024),
                reply: dummy_tx,
            },
            timeout_ms,
        )
        .await
    }

    /// Fetches the next batch from the active streaming query.
    pub async fn more(&self, timeout_ms: u64) -> SqlReply {
        let (dummy_tx, _) = oneshot::channel();
        self.send_cmd(SqlCmd::More { reply: dummy_tx }, timeout_ms)
            .await
    }

    /// Closes the currently open database on the worker thread (keeping the
    /// worker thread alive for reuse).
    pub async fn close_db(&self, timeout_ms: u64) -> SqlReply {
        let (dummy_tx, _) = oneshot::channel();
        self.send_cmd(SqlCmd::Close { reply: dummy_tx }, timeout_ms)
            .await
    }
}

fn attach_reply_channel(cmd: SqlCmd) -> (oneshot::Receiver<SqlReply>, SqlCmd) {
    let (tx, rx) = oneshot::channel();
    let wrapped = match cmd {
        SqlCmd::Open { target, is_uri, .. } => SqlCmd::Open {
            target,
            is_uri,
            reply: tx,
        },
        SqlCmd::All { sql, params, .. } => SqlCmd::All {
            sql,
            params,
            reply: tx,
        },
        SqlCmd::Query {
            sql,
            params,
            max_rows,
            max_bytes,
            ..
        } => SqlCmd::Query {
            sql,
            params,
            max_rows,
            max_bytes,
            reply: tx,
        },
        SqlCmd::More { .. } => SqlCmd::More { reply: tx },
        SqlCmd::Close { .. } => SqlCmd::Close { reply: tx },
    };
    (rx, wrapped)
}

fn sqlite_error_reply(err: rusqlite::Error) -> SqlReply {
    let errcode = match &err {
        rusqlite::Error::SqliteFailure(ffi_err, _) => ffi_err.extended_code,
        _ => -1,
    };
    SqlReply::Err {
        errcode,
        message: err.to_string(),
    }
}

fn extract_row(row: &rusqlite::Row<'_>, col_count: usize) -> rusqlite::Result<(SqlRow, usize)> {
    let mut vals = Vec::with_capacity(col_count);
    let mut approx = 0usize;
    for i in 0..col_count {
        let v = match row.get_ref(i)? {
            ValueRef::Null => SqlValue::Null,
            ValueRef::Integer(n) => SqlValue::Int(n),
            ValueRef::Real(f) => SqlValue::Float(f),
            ValueRef::Text(bytes) => SqlValue::Text(String::from_utf8_lossy(bytes).into_owned()),
            ValueRef::Blob(bytes) => SqlValue::Blob(bytes.to_vec()),
        };
        approx += v.approx_bytes();
        vals.push(v);
    }
    Ok((vals, approx))
}

fn sqlite_worker_loop(
    rx: mpsc::Receiver<SqlCmd>,
    interrupt_slot: Arc<Mutex<Option<InterruptHandle>>>,
) {
    let mut conn: Option<Connection> = None;
    let mut pending: Option<SqlCmd> = None;

    loop {
        let cmd = match pending.take() {
            Some(c) => c,
            None => match rx.recv() {
                Ok(c) => c,
                Err(_) => break,
            },
        };

        match cmd {
            SqlCmd::Open {
                target,
                is_uri,
                reply,
            } => {
                *interrupt_slot.lock().unwrap() = None;
                conn.take();

                let mut flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
                if is_uri {
                    flags |= OpenFlags::SQLITE_OPEN_URI;
                }
                match Connection::open_with_flags(&target, flags) {
                    Ok(c) => {
                        match c.execute_batch("PRAGMA query_only = 1; PRAGMA busy_timeout = 0;") {
                            Ok(()) => {
                                *interrupt_slot.lock().unwrap() = Some(c.get_interrupt_handle());
                                conn = Some(c);
                                let _ = reply.send(SqlReply::Ok(None));
                            }
                            Err(e) => {
                                drop(c);
                                let _ = reply.send(sqlite_error_reply(e));
                            }
                        }
                    }
                    Err(e) => {
                        let _ = reply.send(sqlite_error_reply(e));
                    }
                }
            }
            SqlCmd::Close { reply } => {
                *interrupt_slot.lock().unwrap() = None;
                conn.take();
                let _ = reply.send(SqlReply::Ok(None));
            }
            SqlCmd::All { sql, params, reply } => {
                let res = match conn.as_ref() {
                    None => SqlReply::Err {
                        errcode: -1,
                        message: "no database open".to_string(),
                    },
                    Some(c) => run_all_on_conn(c, &sql, &params),
                };
                let _ = reply.send(res);
            }
            SqlCmd::More { reply } => {
                let _ = reply.send(SqlReply::Err {
                    errcode: -1,
                    message: "no active query".to_string(),
                });
            }
            SqlCmd::Query {
                sql,
                params,
                max_rows,
                max_bytes,
                reply,
            } => {
                let Some(c) = conn.as_ref() else {
                    let _ = reply.send(SqlReply::Err {
                        errcode: -1,
                        message: "no database open".to_string(),
                    });
                    continue;
                };
                let mut stmt = match c.prepare(&sql) {
                    Ok(s) => s,
                    Err(e) => {
                        let _ = reply.send(sqlite_error_reply(e));
                        continue;
                    }
                };
                let columns: Vec<String> = stmt
                    .column_names()
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect();
                let col_count = columns.len();
                let mut rows_iter = match stmt.query(rusqlite::params_from_iter(params.iter())) {
                    Ok(r) => r,
                    Err(e) => {
                        let _ = reply.send(sqlite_error_reply(e));
                        continue;
                    }
                };

                let mut current_reply = reply;
                loop {
                    let mut batch_rows = Vec::new();
                    let mut batch_bytes = 0usize;
                    let mut done = false;
                    let mut err_reply: Option<SqlReply> = None;

                    loop {
                        match rows_iter.next() {
                            Ok(Some(row)) => match extract_row(row, col_count) {
                                Ok((vals, approx)) => {
                                    batch_bytes += approx;
                                    batch_rows.push(vals);
                                    if batch_rows.len() >= max_rows || batch_bytes >= max_bytes {
                                        break;
                                    }
                                }
                                Err(e) => {
                                    err_reply = Some(sqlite_error_reply(e));
                                    break;
                                }
                            },
                            Ok(None) => {
                                done = true;
                                break;
                            }
                            Err(e) => {
                                err_reply = Some(sqlite_error_reply(e));
                                break;
                            }
                        }
                    }

                    if let Some(er) = err_reply {
                        let _ = current_reply.send(er);
                        break;
                    }
                    let sent = current_reply.send(SqlReply::Ok(Some(SqlQueryBatch {
                        columns: columns.clone(),
                        rows: batch_rows,
                        done,
                    })));
                    if done || sent.is_err() {
                        break;
                    }
                    match rx.recv() {
                        Ok(SqlCmd::More { reply: next_reply }) => {
                            current_reply = next_reply;
                        }
                        Ok(other) => {
                            pending = Some(other);
                            break;
                        }
                        Err(_) => {
                            return;
                        }
                    }
                }
            }
        }
    }

    *interrupt_slot.lock().unwrap() = None;
    drop(conn);
}

fn run_all_on_conn(c: &Connection, sql: &str, params: &[SqlParam]) -> SqlReply {
    let mut stmt = match c.prepare(sql) {
        Ok(s) => s,
        Err(e) => return sqlite_error_reply(e),
    };
    let columns: Vec<String> = stmt
        .column_names()
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    let col_count = columns.len();
    let mut rows_iter = match stmt.query(rusqlite::params_from_iter(params.iter())) {
        Ok(r) => r,
        Err(e) => return sqlite_error_reply(e),
    };
    let mut rows = Vec::new();
    loop {
        match rows_iter.next() {
            Ok(Some(row)) => match extract_row(row, col_count) {
                Ok((vals, _)) => rows.push(vals),
                Err(e) => return sqlite_error_reply(e),
            },
            Ok(None) => break,
            Err(e) => return sqlite_error_reply(e),
        }
    }
    SqlReply::Ok(Some(SqlQueryBatch {
        columns,
        rows,
        done: true,
    }))
}

/// Options for one-shot [`sqlite_read_only_query`].
#[derive(Debug, Clone)]
pub struct SqlReadOnlyOptions {
    pub target: String,
    pub is_uri: bool,
    pub sql: String,
    pub params: Vec<SqlParam>,
    pub timeout_ms: u64,
}

/// Convenience one-shot read-only SQLite query (opens, executes, closes on an
/// isolated worker thread).
pub async fn sqlite_read_only_query(opts: SqlReadOnlyOptions) -> SqlReply {
    let reader = SqliteReader::new();
    let opened = reader.open(opts.target, opts.is_uri, opts.timeout_ms).await;
    if let SqlReply::Err { .. } = opened {
        reader.close();
        return opened;
    }
    let res = reader.all(opts.sql, opts.params, opts.timeout_ms).await;
    reader.close();
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "machine-io-sqlite-{tag}-{}-{}",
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
    async fn readonly_batched_query_and_fingerprint() {
        let dir = temp_dir("basic");
        let db_path = dir.join("test.db");
        {
            let c = Connection::open(&db_path).unwrap();
            c.execute_batch(
                "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, payload BLOB);",
            )
            .unwrap();
            let mut ins = c
                .prepare("INSERT INTO items (id, label, payload) VALUES (?1, ?2, ?3)")
                .unwrap();
            for i in 0..300 {
                ins.execute(rusqlite::params![i, format!("row-{i}"), vec![1u8, 2, 3]])
                    .unwrap();
            }
        }

        #[cfg(unix)]
        {
            let fp1 = sqlite_fingerprint(db_path.to_str().unwrap().to_string(), None)
                .await
                .unwrap();
            assert!(!fp1.wal);
            assert!(fp1.size > 0);
            let fp2 = sqlite_fingerprint(db_path.to_str().unwrap().to_string(), None)
                .await
                .unwrap();
            assert_eq!(fp1.stamp, fp2.stamp);
        }

        let reader = SqliteReader::new();
        let uri = format!("file:{}?immutable=1", db_path.to_str().unwrap());
        assert!(matches!(
            reader.open(uri, true, 5_000).await,
            SqlReply::Ok(_)
        ));
        assert!(reader.running());

        let mut total = 0usize;
        let mut reply = reader
            .query(
                "SELECT id, label, payload FROM items WHERE id >= ? ORDER BY id".to_string(),
                vec![SqlParam::Int(10)],
                Some(100),
                Some(1 << 20),
                5_000,
            )
            .await;
        loop {
            match reply {
                SqlReply::Ok(Some(batch)) => {
                    assert_eq!(batch.columns, vec!["id", "label", "payload"]);
                    total += batch.rows.len();
                    if batch.done {
                        break;
                    }
                    reply = reader.more(5_000).await;
                }
                other => panic!("unexpected reply: {other:?}"),
            }
        }
        assert_eq!(total, 290);

        // Read-only enforcement: write must fail.
        let write_res = reader
            .all(
                "INSERT INTO items VALUES (999, 'bad', X'00')".to_string(),
                vec![],
                5_000,
            )
            .await;
        assert!(matches!(write_res, SqlReply::Err { .. }));

        reader.close();
        assert!(!reader.running());

        // Regression test (#9): abort_worker() cancels an in-flight slow query promptly.
        let r2 = SqliteReader::new();
        let uri2 = format!("file:{}?immutable=1", db_path.to_str().unwrap());
        assert!(matches!(r2.open(uri2, true, 5_000).await, SqlReply::Ok(_)));
        let r2_c = r2.clone();
        let slow = tokio::spawn(async move {
            r2_c.all(
                "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 50000000) SELECT sum(x) FROM cnt".to_string(),
                vec![],
                30_000,
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        r2.abort_worker();
        let res = tokio::time::timeout(Duration::from_secs(2), slow)
            .await
            .expect("abort_worker must cancel in-flight query promptly")
            .unwrap();
        assert!(matches!(
            res,
            SqlReply::Err {
                errcode: SQLITE_NO_ANSWER,
                ..
            }
        ));
        r2.close();

        // Regression test (#3): worker blocked on FIFO open must not block
        // Tokio threads on concurrent sends or miss short timeouts.
        #[cfg(unix)]
        {
            let fifo = dir.join("blocked.fifo");
            let c_fifo = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600) }, 0);
            let r3 = SqliteReader::new();
            let fifo_path = fifo.to_str().unwrap().to_string();
            let t0 = std::time::Instant::now();
            let f_open = {
                let r = r3.clone();
                tokio::spawn(async move { r.open(fifo_path, false, 150).await })
            };
            tokio::time::sleep(Duration::from_millis(20)).await;
            let mut futs = Vec::new();
            for _ in 0..4 {
                let r = r3.clone();
                futs.push(tokio::spawn(async move {
                    r.all("SELECT 1".to_string(), vec![], 150).await
                }));
            }
            let open_res = tokio::time::timeout(Duration::from_millis(800), f_open)
                .await
                .expect("FIFO open must time out promptly")
                .unwrap();
            assert!(matches!(open_res, SqlReply::Err { .. }));
            for f in futs {
                let r = tokio::time::timeout(Duration::from_millis(800), f)
                    .await
                    .expect("concurrent query must not block Tokio worker on sync_channel")
                    .unwrap();
                assert!(matches!(r, SqlReply::Err { .. }));
            }
            assert!(t0.elapsed() < Duration::from_millis(800));
            r3.close();
            // Unblock the detached FIFO opener thread cleanly before removing dir.
            let _ = std::fs::OpenOptions::new().write(true).open(&fifo);
        }

        fs::remove_dir_all(&dir).unwrap();
    }
}
