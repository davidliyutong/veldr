use crate::error::sys_error;
use machine_io::{
    advance_file_prefix_fd, compute_file_prefix_fd, copy_file, copy_tree, measure_disk_usage,
    move_no_replace, mutable_file_stamp, remove_tree, sqlite_fingerprint, sqlite_read_only_query,
    verify_file_prefix_fd, verify_file_prefix_path, walk_dir, DirWatch, DirWatchEvent,
    DirWatchOptions, DiskUsageOptions, FileLineReader, FileLineReaderOptions, GzLineReader,
    PrefixHasher, PrefixOptions, PrefixProof, SqlParam, SqlReadOnlyOptions, SqlReply, SqlValue,
    SqliteReader, WalkMode, WalkOptions, WorkToken, DEFAULT_DU_MAX_ENTRIES, DEFAULT_DU_TIMEOUT_MS,
    MAX_FULL_PREFIX_BYTES, MAX_LINE_BYTES, SAMPLE_ANCHORS, SAMPLE_WINDOW_BYTES,
};
use napi::bindgen_prelude::{Buffer, FromNapiValue, ToNapiValue};
use napi::sys::{self, napi_env, napi_value, napi_valuetype};
use napi::{Error, Result, Status};
use napi_derive::napi;
use std::ffi::CString;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

const MAX_SAFE_INT: i64 = (1i64 << 53) - 1;

// ---------------------------------------------------------------------------
// Cancellation bridge (`AbortSignal` -> `WorkToken`)
// ---------------------------------------------------------------------------

#[napi]
#[derive(Default)]
pub struct NativeCancelToken {
    work: WorkToken,
}

#[napi]
impl NativeCancelToken {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    #[napi]
    pub fn cancel(&self) {
        self.work.cancel();
    }

    /// Resolves once every thread of the walks started with this token ended,
    /// which a call on a dead mount delays past their answers.
    #[napi]
    pub async fn idle(&self) {
        self.work.idle().await;
    }

    #[napi(getter)]
    pub fn is_cancelled(&self) -> bool {
        self.work.is_cancelled()
    }
}

fn work_of(cancel: Option<&NativeCancelToken>) -> WorkToken {
    cancel.map(|c| c.work.clone()).unwrap_or_default()
}

fn clone_cancel(cancel: Option<&NativeCancelToken>) -> Arc<AtomicBool> {
    work_of(cancel).flag()
}

// ---------------------------------------------------------------------------
// Walk
// ---------------------------------------------------------------------------

#[napi(object)]
pub struct NativeWalkOptions {
    pub dir: String,
    pub mode: Option<String>,
    pub respect_gitignore: Option<bool>,
    pub include_hidden: Option<bool>,
    pub allow_names: Option<Vec<String>>,
    pub skip_dirs: Option<Vec<String>>,
    pub defer_dirs: Option<Vec<String>>,
    pub exclude_globs: Option<Vec<String>>,
    pub max_depth: Option<u32>,
    pub max_entries: Option<u32>,
    pub timeout_ms: Option<u32>,
    pub threads: Option<u32>,
    pub files_only: Option<bool>,
    pub sort: Option<bool>,
}

#[napi(object)]
pub struct NativeWalkEntry {
    pub rel: String,
    pub name: String,
    pub is_dir: bool,
}

#[napi(object)]
pub struct NativeWalkResult {
    pub entries: Vec<NativeWalkEntry>,
    pub visited: u32,
    pub unreadable: u32,
    pub truncated: bool,
    pub reason: Option<String>,
}

#[napi]
pub async fn io_walk_dir(
    opts: NativeWalkOptions,
    cancel: Option<&NativeCancelToken>,
) -> Result<NativeWalkResult> {
    let mode = match opts.mode.as_deref() {
        Some("bfs") => WalkMode::Bfs,
        _ => WalkMode::Parallel,
    };
    let res = walk_dir(
        WalkOptions {
            dir: opts.dir,
            mode,
            respect_gitignore: opts.respect_gitignore.unwrap_or(true),
            include_hidden: opts.include_hidden.unwrap_or(false),
            allow_names: opts.allow_names.unwrap_or_default(),
            skip_dirs: opts.skip_dirs.unwrap_or_default(),
            defer_dirs: opts.defer_dirs.unwrap_or_default(),
            exclude_globs: opts.exclude_globs.unwrap_or_default(),
            max_depth: opts.max_depth.map(|d| d as usize),
            max_entries: opts.max_entries.map(|m| m as usize).unwrap_or(50_000),
            timeout_ms: opts.timeout_ms.map(|t| t as u64).unwrap_or(5_000),
            threads: opts.threads.map(|t| t as usize).unwrap_or(4),
            files_only: opts.files_only.unwrap_or(false),
            sort: opts.sort.unwrap_or(false),
        },
        work_of(cancel),
    )
    .await
    .map_err(sys_error)?;
    Ok(NativeWalkResult {
        entries: res
            .entries
            .into_iter()
            .map(|e| NativeWalkEntry {
                rel: e.rel,
                name: e.name,
                is_dir: e.is_dir,
            })
            .collect(),
        visited: res.visited as u32,
        unreadable: res.unreadable as u32,
        truncated: res.truncated,
        reason: res.reason,
    })
}

// ---------------------------------------------------------------------------
// Disk Usage (`du -x`)
// ---------------------------------------------------------------------------

#[napi(object)]
pub struct NativeDiskUsageOptions {
    pub paths: Vec<String>,
    pub max_entries: Option<u32>,
    pub timeout_ms: Option<u32>,
}

#[napi(object)]
pub struct NativeDiskUsageItem {
    pub path: String,
    pub exists: bool,
    pub is_dir: Option<bool>,
    pub is_link: Option<bool>,
    pub size: f64,
    pub mtime: f64,
    pub mode: Option<u32>,
    pub error: Option<String>,
}

#[napi(object)]
pub struct NativeDiskUsageResult {
    pub items: Vec<NativeDiskUsageItem>,
    pub files: f64,
    pub dirs: f64,
    pub links: f64,
    pub others: f64,
    pub size: f64,
    pub disk: f64,
    pub skipped: f64,
    pub unreadable: f64,
    pub partial: Option<String>,
}

#[napi]
pub async fn io_measure_disk_usage(
    opts: NativeDiskUsageOptions,
    cancel: Option<&NativeCancelToken>,
) -> NativeDiskUsageResult {
    let res = measure_disk_usage(
        DiskUsageOptions {
            paths: opts.paths,
            max_entries: opts
                .max_entries
                .map(|m| m as usize)
                .unwrap_or(DEFAULT_DU_MAX_ENTRIES),
            timeout_ms: opts
                .timeout_ms
                .map(|t| t as u64)
                .unwrap_or(DEFAULT_DU_TIMEOUT_MS),
        },
        work_of(cancel),
    )
    .await;
    NativeDiskUsageResult {
        items: res
            .items
            .into_iter()
            .map(|it| NativeDiskUsageItem {
                path: it.path,
                exists: it.exists,
                is_dir: it.is_dir.then_some(true),
                is_link: it.is_link.then_some(true),
                size: it.size as f64,
                mtime: it.mtime as f64,
                mode: it.mode,
                error: it.error,
            })
            .collect(),
        files: res.files as f64,
        dirs: res.dirs as f64,
        links: res.links as f64,
        others: res.others as f64,
        size: res.size as f64,
        disk: res.disk as f64,
        skipped: res.skipped as f64,
        unreadable: res.unreadable as f64,
        partial: res.partial,
    }
}

// ---------------------------------------------------------------------------
// Tree ops
// ---------------------------------------------------------------------------

#[napi(object)]
pub struct NativeCopyTreeOutcome {
    pub made: bool,
    pub error_code: Option<String>,
    pub error_errno: Option<i32>,
    pub error_syscall: Option<String>,
    pub error_message: Option<String>,
}

#[napi]
pub async fn io_remove_tree(path: String, cancel: Option<&NativeCancelToken>) -> Result<()> {
    remove_tree(path, clone_cancel(cancel))
        .await
        .map_err(sys_error)
}

#[napi]
pub fn io_copy_descriptors(
    env: &napi::Env,
    src: i32,
    dst: i32,
    length: f64,
) -> Result<napi::bindgen_prelude::PromiseRaw<'_, ()>> {
    if !(0.0..=MAX_SAFE_INT as f64).contains(&length) || length.fract() != 0.0 {
        return Err(Error::new(Status::InvalidArg, "invalid copy length"));
    }
    let input = machine_io::dup_fd_cloexec(src).map_err(sys_error)?;
    let output = machine_io::dup_fd_cloexec(dst).map_err(sys_error)?;
    env.spawn_future(async move {
        tokio::task::spawn_blocking(move || {
            machine_io::tree::copy_descriptors(input, output, length as u64)
        })
        .await
        .map_err(|_| Error::new(Status::GenericFailure, "copy task failed"))?
        .map_err(sys_error)
    })
}

#[napi]
pub async fn io_copy_file(
    src: String,
    dst: String,
    mode: u32,
    cancel: Option<&NativeCancelToken>,
) -> Result<()> {
    copy_file(src, dst, mode, clone_cancel(cancel))
        .await
        .map_err(sys_error)
}

#[napi]
pub async fn io_copy_tree(
    src: String,
    dst: String,
    cancel: Option<&NativeCancelToken>,
) -> NativeCopyTreeOutcome {
    let out = copy_tree(src, dst, clone_cancel(cancel)).await;
    match out.error {
        None => NativeCopyTreeOutcome {
            made: out.made,
            error_code: None,
            error_errno: None,
            error_syscall: None,
            error_message: None,
        },
        Some(err) => NativeCopyTreeOutcome {
            made: out.made,
            error_code: Some(err.code.to_string()),
            error_errno: Some(err.errno),
            error_syscall: Some(err.syscall.to_string()),
            error_message: Some(err.to_string()),
        },
    }
}

#[napi]
pub async fn io_move_no_replace(
    src: String,
    dst: String,
    cancel: Option<&NativeCancelToken>,
) -> Result<()> {
    move_no_replace(src, dst, clone_cancel(cancel))
        .await
        .map_err(sys_error)
}

// ---------------------------------------------------------------------------
// Directory Watch
// ---------------------------------------------------------------------------

#[napi(object)]
pub struct NativeDirWatchOptions {
    pub check_watchable: Option<bool>,
    pub recursive: Option<bool>,
    pub settle_ms: Option<u32>,
}

#[napi(object)]
pub struct NativeDirWatchEvent {
    pub kind: String,
    pub name: Option<String>,
    pub message: Option<String>,
}

#[napi]
pub struct NativeDirWatch {
    inner: Arc<DirWatch>,
}

#[napi]
impl NativeDirWatch {
    #[napi(factory)]
    pub fn start(dir: String, opts: Option<NativeDirWatchOptions>) -> Result<Self> {
        let o = opts.unwrap_or(NativeDirWatchOptions {
            check_watchable: None,
            recursive: None,
            settle_ms: None,
        });
        let watch = DirWatch::start(
            &dir,
            DirWatchOptions {
                check_watchable: o.check_watchable.unwrap_or(true),
                recursive: o.recursive.unwrap_or(false),
                settle_ms: o.settle_ms.map(|v| v as u64),
            },
        )
        .map_err(sys_error)?;
        Ok(Self {
            inner: Arc::new(watch),
        })
    }

    #[napi]
    pub async fn next_event(&self) -> Option<NativeDirWatchEvent> {
        let inner = Arc::clone(&self.inner);
        inner.next_event().await.map(|ev| match ev {
            DirWatchEvent::Change(name) => NativeDirWatchEvent {
                kind: "change".to_string(),
                name,
                message: None,
            },
            DirWatchEvent::Error(message) => NativeDirWatchEvent {
                kind: "error".to_string(),
                name: None,
                message: Some(message),
            },
        })
    }

    #[napi]
    pub fn close(&self) {
        self.inner.close();
    }
}

// ---------------------------------------------------------------------------
// Prefix Verification & Streaming Line Readers
// ---------------------------------------------------------------------------

#[napi(object)]
pub struct NativePrefixProof {
    pub mode: String,
    pub off: f64,
    pub sha256: String,
    pub window: Option<u32>,
    pub anchors: Option<u32>,
    pub identity: Option<String>,
    pub ctime_ns: Option<String>,
}

#[napi(object)]
pub struct NativePrefixOptions {
    pub max_full_prefix_bytes: Option<f64>,
    pub window_bytes: Option<u32>,
    pub anchors: Option<u32>,
    pub require_newline: Option<bool>,
}

#[napi]
pub struct NativePrefixHasher {
    inner: Mutex<Option<PrefixHasher>>,
}

#[napi]
impl NativePrefixHasher {
    #[napi]
    pub fn update(&self, data: napi::bindgen_prelude::Uint8Array) {
        if let Some(ref mut h) = *self.inner.lock().unwrap() {
            h.update(&data);
        }
    }

    #[napi]
    pub fn digest_hex(&self) -> Option<String> {
        self.inner
            .lock()
            .unwrap()
            .as_ref()
            .map(PrefixHasher::clone_digest_hex)
    }

    pub(crate) fn clone_inner(&self) -> Option<PrefixHasher> {
        self.inner.lock().unwrap().clone()
    }
}

#[napi]
pub struct NativePrefixVerifyResult {
    pub ok: bool,
    hasher: Mutex<Option<PrefixHasher>>,
}

#[napi]
impl NativePrefixVerifyResult {
    #[napi]
    pub fn take_hasher(&self) -> Option<NativePrefixHasher> {
        self.hasher
            .lock()
            .unwrap()
            .take()
            .map(|h| NativePrefixHasher {
                inner: Mutex::new(Some(h)),
            })
    }
}

fn to_prefix_proof(p: NativePrefixProof) -> Result<PrefixProof> {
    if p.off < 0.0 || !p.off.is_finite() {
        return Err(Error::new(Status::InvalidArg, "invalid prefix offset"));
    }
    let off = p.off as u64;
    if p.mode == "full" {
        Ok(PrefixProof::Full {
            off,
            sha256: p.sha256,
        })
    } else if p.mode == "sampled" {
        Ok(PrefixProof::Sampled {
            off,
            window: p.window.map(|w| w as u64).unwrap_or(SAMPLE_WINDOW_BYTES),
            anchors: p.anchors.unwrap_or(SAMPLE_ANCHORS),
            sha256: p.sha256,
            identity: p.identity,
            ctime_ns: p.ctime_ns,
        })
    } else {
        Err(Error::new(Status::InvalidArg, "unknown prefix proof mode"))
    }
}

fn from_prefix_proof(p: PrefixProof) -> NativePrefixProof {
    match p {
        PrefixProof::Full { off, sha256 } => NativePrefixProof {
            mode: "full".to_string(),
            off: off as f64,
            sha256,
            window: None,
            anchors: None,
            identity: None,
            ctime_ns: None,
        },
        PrefixProof::Sampled {
            off,
            window,
            anchors,
            sha256,
            identity,
            ctime_ns,
        } => NativePrefixProof {
            mode: "sampled".to_string(),
            off: off as f64,
            sha256,
            window: Some(window as u32),
            anchors: Some(anchors),
            identity,
            ctime_ns,
        },
    }
}

fn to_prefix_opts(opts: Option<NativePrefixOptions>) -> PrefixOptions {
    match opts {
        None => PrefixOptions::default(),
        Some(o) => PrefixOptions {
            max_full_prefix_bytes: o
                .max_full_prefix_bytes
                .map(|v| v.max(0.0) as u64)
                .unwrap_or(MAX_FULL_PREFIX_BYTES),
            window_bytes: o
                .window_bytes
                .map(|v| v as u64)
                .unwrap_or(SAMPLE_WINDOW_BYTES),
            anchors: o.anchors.unwrap_or(SAMPLE_ANCHORS),
            require_newline: o.require_newline.unwrap_or(false),
        },
    }
}

#[napi]
pub async fn io_verify_file_prefix_fd(
    fd: i32,
    off: f64,
    proof: NativePrefixProof,
    require_newline: bool,
    check_stat: bool,
    cancel: Option<&NativeCancelToken>,
) -> Result<NativePrefixVerifyResult> {
    let proof = to_prefix_proof(proof)?;
    let dup = machine_io::dup_fd_cloexec(fd).map_err(sys_error)?;
    let flag = clone_cancel(cancel);
    let res = tokio::task::spawn_blocking(move || {
        verify_file_prefix_fd(
            dup.as_raw_fd(),
            off.max(0.0) as u64,
            &proof,
            require_newline,
            check_stat,
            Some(&flag),
        )
    })
    .await
    .map_err(|_| Error::new(Status::GenericFailure, "prefix task failed"))?
    .map_err(sys_error)?;
    Ok(NativePrefixVerifyResult {
        ok: res.ok,
        hasher: Mutex::new(res.hasher),
    })
}

#[napi]
pub fn io_verify_file_prefix_fd_sync(
    fd: i32,
    off: f64,
    proof: NativePrefixProof,
    require_newline: bool,
    check_stat: bool,
) -> Result<NativePrefixVerifyResult> {
    let proof = to_prefix_proof(proof)?;
    let res = verify_file_prefix_fd(
        fd,
        off.max(0.0) as u64,
        &proof,
        require_newline,
        check_stat,
        None,
    )
    .map_err(sys_error)?;
    Ok(NativePrefixVerifyResult {
        ok: res.ok,
        hasher: Mutex::new(res.hasher),
    })
}

#[napi]
pub async fn io_verify_file_prefix_path(
    path: String,
    off: f64,
    proof: NativePrefixProof,
    require_newline: bool,
    cancel: Option<&NativeCancelToken>,
) -> Result<bool> {
    let proof = to_prefix_proof(proof)?;
    let flag = clone_cancel(cancel);
    tokio::task::spawn_blocking(move || {
        verify_file_prefix_path(
            &path,
            off.max(0.0) as u64,
            &proof,
            require_newline,
            Some(&flag),
        )
    })
    .await
    .map_err(|_| Error::new(Status::GenericFailure, "prefix task failed"))?
    .map_err(sys_error)
}

#[napi]
pub async fn io_compute_file_prefix_fd(
    fd: i32,
    off: f64,
    opts: Option<NativePrefixOptions>,
    cancel: Option<&NativeCancelToken>,
) -> Result<Option<NativePrefixProof>> {
    let po = to_prefix_opts(opts);
    let dup = machine_io::dup_fd_cloexec(fd).map_err(sys_error)?;
    let flag = clone_cancel(cancel);
    let res = tokio::task::spawn_blocking(move || {
        compute_file_prefix_fd(dup.as_raw_fd(), off.max(0.0) as u64, po, Some(&flag))
    })
    .await
    .map_err(|_| Error::new(Status::GenericFailure, "prefix task failed"))?
    .map_err(sys_error)?;
    Ok(res.map(from_prefix_proof))
}

#[napi]
pub fn io_compute_file_prefix_fd_sync(
    fd: i32,
    off: f64,
    opts: Option<NativePrefixOptions>,
) -> Result<Option<NativePrefixProof>> {
    let po = to_prefix_opts(opts);
    let res = compute_file_prefix_fd(fd, off.max(0.0) as u64, po, None).map_err(sys_error)?;
    Ok(res.map(from_prefix_proof))
}

#[napi]
pub async fn io_advance_file_prefix_fd(
    fd: i32,
    from_off: f64,
    to_off: f64,
    prior: Option<&NativePrefixHasher>,
    opts: Option<NativePrefixOptions>,
    cancel: Option<&NativeCancelToken>,
) -> Result<Option<NativePrefixProof>> {
    let po = to_prefix_opts(opts);
    let dup = machine_io::dup_fd_cloexec(fd).map_err(sys_error)?;
    let cloned = prior.and_then(NativePrefixHasher::clone_inner);
    let flag = clone_cancel(cancel);
    let res = tokio::task::spawn_blocking(move || {
        advance_file_prefix_fd(
            dup.as_raw_fd(),
            from_off.max(0.0) as u64,
            to_off.max(0.0) as u64,
            cloned,
            po,
            Some(&flag),
        )
    })
    .await
    .map_err(|_| Error::new(Status::GenericFailure, "prefix task failed"))?
    .map_err(sys_error)?;
    Ok(res.map(from_prefix_proof))
}

#[napi]
pub fn io_advance_file_prefix_fd_sync(
    fd: i32,
    from_off: f64,
    to_off: f64,
    prior: Option<&NativePrefixHasher>,
    opts: Option<NativePrefixOptions>,
) -> Result<Option<NativePrefixProof>> {
    let po = to_prefix_opts(opts);
    let cloned = prior.and_then(NativePrefixHasher::clone_inner);
    let res = advance_file_prefix_fd(
        fd,
        from_off.max(0.0) as u64,
        to_off.max(0.0) as u64,
        cloned,
        po,
        None,
    )
    .map_err(sys_error)?;
    Ok(res.map(from_prefix_proof))
}

#[napi]
pub async fn io_mutable_file_stamp(path: String, max_bytes: u32, uid: Option<i32>) -> String {
    let req_uid = uid.and_then(|u| (u >= 0).then_some(u as u32));
    tokio::task::spawn_blocking(move || mutable_file_stamp(&path, max_bytes as usize, req_uid))
        .await
        .unwrap_or_else(|_| "-".to_string())
}

#[napi(object)]
pub struct NativeFileLineReaderOptions {
    pub from_off: Option<f64>,
    pub size: Option<f64>,
    pub include_final: Option<bool>,
    pub max_line_bytes: Option<u32>,
    pub batch_lines: Option<u32>,
    pub batch_bytes: Option<u32>,
    pub hash_prefix: Option<bool>,
}

#[napi(object)]
pub struct NativeFileLineBatch {
    pub lines: Vec<String>,
    pub ended_off: f64,
    pub done: bool,
}

#[napi(object)]
pub struct NativeFileChunkBatch {
    pub text: String,
    pub ended_off: f64,
    pub done: bool,
}

#[napi(object)]
pub struct NativeFileBytesBatch {
    pub data: Buffer,
    pub ended_off: f64,
    pub done: bool,
}

#[napi]
pub struct NativeFileLineReader {
    inner: Arc<Mutex<Option<FileLineReader>>>,
    closed: Arc<AtomicBool>,
}

#[napi]
impl NativeFileLineReader {
    #[napi(factory)]
    pub fn from_fd(
        fd: i32,
        opts: Option<NativeFileLineReaderOptions>,
        prior: Option<&NativePrefixHasher>,
    ) -> Result<Self> {
        let defaults = FileLineReaderOptions::default();
        let o = match opts {
            None => defaults,
            Some(x) => FileLineReaderOptions {
                from_off: x.from_off.map(|v| v.max(0.0) as u64).unwrap_or(0),
                size: x.size.map(|v| v.max(0.0) as u64).unwrap_or(u64::MAX),
                include_final: x.include_final.unwrap_or(false),
                max_line_bytes: x
                    .max_line_bytes
                    .map(|v| v as usize)
                    .unwrap_or(MAX_LINE_BYTES),
                batch_lines: x
                    .batch_lines
                    .map(|v| v as usize)
                    .unwrap_or(defaults.batch_lines),
                batch_bytes: x
                    .batch_bytes
                    .map(|v| v as usize)
                    .unwrap_or(defaults.batch_bytes),
                hash_prefix: x.hash_prefix.unwrap_or(false),
            },
        };
        let cloned = prior.and_then(NativePrefixHasher::clone_inner);
        let reader = FileLineReader::from_fd(fd, o, cloned).map_err(sys_error)?;
        Ok(Self {
            inner: Arc::new(Mutex::new(Some(reader))),
            closed: Arc::new(AtomicBool::new(false)),
        })
    }

    #[napi]
    pub async fn next_batch(&self) -> Result<NativeFileLineBatch> {
        let inner = Arc::clone(&self.inner);
        let closed = Arc::clone(&self.closed);
        let b = tokio::task::spawn_blocking(move || {
            let mut guard = inner.lock().unwrap();
            if closed.load(Ordering::Acquire) {
                guard.take();
                return Ok(machine_io::FileLineBatch {
                    lines: Vec::new(),
                    ended_off: 0,
                    done: true,
                });
            }
            let Some(reader) = guard.as_mut() else {
                return Ok(machine_io::FileLineBatch {
                    lines: Vec::new(),
                    ended_off: 0,
                    done: true,
                });
            };
            let res = reader.next_batch();
            if closed.load(Ordering::Acquire) {
                guard.take();
            }
            res
        })
        .await
        .map_err(|_| Error::new(Status::GenericFailure, "line reader task failed"))?
        .map_err(sys_error)?;
        Ok(NativeFileLineBatch {
            lines: b.lines,
            ended_off: b.ended_off as f64,
            done: b.done,
        })
    }

    #[napi]
    pub async fn next_chunk(&self) -> Result<NativeFileChunkBatch> {
        let inner = Arc::clone(&self.inner);
        let closed = Arc::clone(&self.closed);
        let b = tokio::task::spawn_blocking(move || {
            let mut guard = inner.lock().unwrap();
            if closed.load(Ordering::Acquire) {
                guard.take();
                return Ok(machine_io::FileChunkBatch {
                    text: String::new(),
                    ended_off: 0,
                    done: true,
                });
            }
            let Some(reader) = guard.as_mut() else {
                return Ok(machine_io::FileChunkBatch {
                    text: String::new(),
                    ended_off: 0,
                    done: true,
                });
            };
            let res = reader.next_chunk();
            if closed.load(Ordering::Acquire) {
                guard.take();
            }
            res
        })
        .await
        .map_err(|_| Error::new(Status::GenericFailure, "line reader task failed"))?
        .map_err(sys_error)?;
        Ok(NativeFileChunkBatch {
            text: b.text,
            ended_off: b.ended_off as f64,
            done: b.done,
        })
    }

    #[napi]
    pub async fn next_bytes(&self) -> Result<NativeFileBytesBatch> {
        let inner = Arc::clone(&self.inner);
        let closed = Arc::clone(&self.closed);
        let b = tokio::task::spawn_blocking(move || {
            let mut guard = inner.lock().unwrap();
            if closed.load(Ordering::Acquire) {
                guard.take();
                return Ok(machine_io::FileBytesBatch {
                    data: Vec::new(),
                    ended_off: 0,
                    done: true,
                });
            }
            let Some(reader) = guard.as_mut() else {
                return Ok(machine_io::FileBytesBatch {
                    data: Vec::new(),
                    ended_off: 0,
                    done: true,
                });
            };
            let res = reader.next_bytes();
            if closed.load(Ordering::Acquire) {
                guard.take();
            }
            res
        })
        .await
        .map_err(|_| Error::new(Status::GenericFailure, "line reader task failed"))?
        .map_err(sys_error)?;
        Ok(NativeFileBytesBatch {
            data: Buffer::from(b.data),
            ended_off: b.ended_off as f64,
            done: b.done,
        })
    }

    #[napi]
    pub fn finish_hash_hex(&self) -> Option<String> {
        if self.closed.load(Ordering::Acquire) {
            return None;
        }
        self.inner
            .try_lock()
            .ok()
            .and_then(|mut g| g.as_mut().and_then(FileLineReader::finish_hash_hex))
    }

    #[napi(getter)]
    pub fn ended_off(&self) -> f64 {
        self.inner
            .try_lock()
            .ok()
            .and_then(|g| g.as_ref().map(|r| r.ended_off() as f64))
            .unwrap_or(0.0)
    }

    #[napi]
    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
        if let Ok(mut guard) = self.inner.try_lock() {
            guard.take();
        } else {
            let inner = Arc::clone(&self.inner);
            napi::bindgen_prelude::spawn(async move {
                let _ = tokio::task::spawn_blocking(move || {
                    if let Ok(mut guard) = inner.lock() {
                        guard.take();
                    }
                })
                .await;
            });
        }
    }
}

#[napi]
pub struct NativeGzLineReader {
    inner: Arc<Mutex<Option<GzLineReader>>>,
    closed: Arc<AtomicBool>,
}

#[napi]
impl NativeGzLineReader {
    #[napi(factory)]
    pub fn from_fd(fd: i32, max_line_bytes: Option<u32>) -> Result<Self> {
        let reader = GzLineReader::from_fd(
            fd,
            max_line_bytes.map(|v| v as usize).unwrap_or(MAX_LINE_BYTES),
        )
        .map_err(sys_error)?;
        Ok(Self {
            inner: Arc::new(Mutex::new(Some(reader))),
            closed: Arc::new(AtomicBool::new(false)),
        })
    }

    #[napi(factory)]
    pub fn from_path(path: String, max_line_bytes: Option<u32>) -> Result<Self> {
        let reader = GzLineReader::from_path(
            &path,
            max_line_bytes.map(|v| v as usize).unwrap_or(MAX_LINE_BYTES),
        )
        .map_err(sys_error)?;
        Ok(Self {
            inner: Arc::new(Mutex::new(Some(reader))),
            closed: Arc::new(AtomicBool::new(false)),
        })
    }

    #[napi]
    pub async fn next_batch(&self) -> Result<NativeFileLineBatch> {
        let inner = Arc::clone(&self.inner);
        let closed = Arc::clone(&self.closed);
        let b = tokio::task::spawn_blocking(move || {
            let mut guard = inner.lock().unwrap();
            if closed.load(Ordering::Acquire) {
                guard.take();
                return Ok(machine_io::FileLineBatch {
                    lines: Vec::new(),
                    ended_off: 0,
                    done: true,
                });
            }
            let Some(reader) = guard.as_mut() else {
                return Ok(machine_io::FileLineBatch {
                    lines: Vec::new(),
                    ended_off: 0,
                    done: true,
                });
            };
            let res = reader.next_batch();
            if closed.load(Ordering::Acquire) {
                guard.take();
            }
            res
        })
        .await
        .map_err(|_| Error::new(Status::GenericFailure, "gz line reader task failed"))?
        .map_err(sys_error)?;
        Ok(NativeFileLineBatch {
            lines: b.lines,
            ended_off: b.ended_off as f64,
            done: b.done,
        })
    }

    #[napi]
    pub async fn next_chunk(&self) -> Result<NativeFileChunkBatch> {
        let inner = Arc::clone(&self.inner);
        let closed = Arc::clone(&self.closed);
        let b = tokio::task::spawn_blocking(move || {
            let mut guard = inner.lock().unwrap();
            if closed.load(Ordering::Acquire) {
                guard.take();
                return Ok(machine_io::FileChunkBatch {
                    text: String::new(),
                    ended_off: 0,
                    done: true,
                });
            }
            let Some(reader) = guard.as_mut() else {
                return Ok(machine_io::FileChunkBatch {
                    text: String::new(),
                    ended_off: 0,
                    done: true,
                });
            };
            let res = reader.next_chunk();
            if closed.load(Ordering::Acquire) {
                guard.take();
            }
            res
        })
        .await
        .map_err(|_| Error::new(Status::GenericFailure, "gz line reader task failed"))?
        .map_err(sys_error)?;
        Ok(NativeFileChunkBatch {
            text: b.text,
            ended_off: b.ended_off as f64,
            done: b.done,
        })
    }

    #[napi]
    pub async fn next_bytes(&self) -> Result<NativeFileBytesBatch> {
        let inner = Arc::clone(&self.inner);
        let closed = Arc::clone(&self.closed);
        let b = tokio::task::spawn_blocking(move || {
            let mut guard = inner.lock().unwrap();
            if closed.load(Ordering::Acquire) {
                guard.take();
                return Ok(machine_io::FileBytesBatch {
                    data: Vec::new(),
                    ended_off: 0,
                    done: true,
                });
            }
            let Some(reader) = guard.as_mut() else {
                return Ok(machine_io::FileBytesBatch {
                    data: Vec::new(),
                    ended_off: 0,
                    done: true,
                });
            };
            let res = reader.next_bytes();
            if closed.load(Ordering::Acquire) {
                guard.take();
            }
            res
        })
        .await
        .map_err(|_| Error::new(Status::GenericFailure, "gz line reader task failed"))?
        .map_err(sys_error)?;
        Ok(NativeFileBytesBatch {
            data: Buffer::from(b.data),
            ended_off: b.ended_off as f64,
            done: b.done,
        })
    }

    #[napi]
    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
        if let Ok(mut guard) = self.inner.try_lock() {
            guard.take();
        } else {
            let inner = Arc::clone(&self.inner);
            napi::bindgen_prelude::spawn(async move {
                let _ = tokio::task::spawn_blocking(move || {
                    if let Ok(mut guard) = inner.lock() {
                        guard.take();
                    }
                })
                .await;
            });
        }
    }
}

// ---------------------------------------------------------------------------
// SQLite Fingerprinting & Off-Thread Read-Only Queries
// ---------------------------------------------------------------------------

#[napi(object)]
pub struct NativeSqliteFingerprint {
    pub wal: bool,
    pub stamp: String,
    pub size: f64,
    pub mtime: f64,
}

#[napi]
pub async fn io_sqlite_fingerprint(
    path: String,
    uid: Option<i32>,
) -> Result<NativeSqliteFingerprint> {
    let req_uid = uid.and_then(|u| (u >= 0).then_some(u as u32));
    let fp = sqlite_fingerprint(path, req_uid).await.map_err(sys_error)?;
    Ok(NativeSqliteFingerprint {
        wal: fp.wal,
        stamp: fp.stamp,
        size: fp.size as f64,
        mtime: fp.mtime as f64,
    })
}

/// Zero-overhead N-API decoder for dynamic SQLite bind parameters
/// (`null | number | bigint | string | Uint8Array | Buffer`).
pub struct JsSqlParam(pub SqlParam);

impl FromNapiValue for JsSqlParam {
    unsafe fn from_napi_value(env: napi_env, val: napi_value) -> Result<Self> {
        let mut vtype: napi_valuetype = sys::ValueType::napi_undefined;
        let st = sys::napi_typeof(env, val, &mut vtype);
        if st != sys::Status::napi_ok {
            return Err(Error::from_status(Status::from(st)));
        }
        match vtype {
            sys::ValueType::napi_null | sys::ValueType::napi_undefined => {
                Ok(JsSqlParam(SqlParam::Null))
            }
            sys::ValueType::napi_number => {
                let mut f = 0.0f64;
                let st = sys::napi_get_value_double(env, val, &mut f);
                if st != sys::Status::napi_ok {
                    return Err(Error::from_status(Status::from(st)));
                }
                if f.is_finite()
                    && f.fract() == 0.0
                    && f >= (-MAX_SAFE_INT as f64)
                    && f <= (MAX_SAFE_INT as f64)
                {
                    Ok(JsSqlParam(SqlParam::Int(f as i64)))
                } else {
                    Ok(JsSqlParam(SqlParam::Float(f)))
                }
            }
            sys::ValueType::napi_bigint => {
                let mut i = 0i64;
                let mut lossless = false;
                let st = sys::napi_get_value_bigint_int64(env, val, &mut i, &mut lossless);
                if st != sys::Status::napi_ok {
                    return Err(Error::from_status(Status::from(st)));
                }
                if !lossless {
                    return Err(Error::new(
                        Status::InvalidArg,
                        "BigInt SQL parameter out of signed 64-bit integer range",
                    ));
                }
                Ok(JsSqlParam(SqlParam::Int(i)))
            }
            sys::ValueType::napi_string => {
                let s = String::from_napi_value(env, val)?;
                Ok(JsSqlParam(SqlParam::Text(s)))
            }
            sys::ValueType::napi_boolean => {
                let mut b = false;
                let st = sys::napi_get_value_bool(env, val, &mut b);
                if st != sys::Status::napi_ok {
                    return Err(Error::from_status(Status::from(st)));
                }
                Ok(JsSqlParam(SqlParam::Int(if b { 1 } else { 0 })))
            }
            sys::ValueType::napi_object => {
                let mut is_buf = false;
                if sys::napi_is_buffer(env, val, &mut is_buf) == sys::Status::napi_ok && is_buf {
                    let mut ptr = std::ptr::null_mut();
                    let mut len = 0usize;
                    let st = sys::napi_get_buffer_info(env, val, &mut ptr, &mut len);
                    if st != sys::Status::napi_ok {
                        return Err(Error::from_status(Status::from(st)));
                    }
                    let slice = if len == 0 || ptr.is_null() {
                        &[][..]
                    } else {
                        std::slice::from_raw_parts(ptr.cast::<u8>(), len)
                    };
                    return Ok(JsSqlParam(SqlParam::Blob(slice.to_vec())));
                }
                let mut is_ta = false;
                if sys::napi_is_typedarray(env, val, &mut is_ta) == sys::Status::napi_ok && is_ta {
                    let arr = napi::bindgen_prelude::Uint8Array::from_napi_value(env, val)?;
                    return Ok(JsSqlParam(SqlParam::Blob(arr.to_vec())));
                }
                Err(Error::new(
                    Status::InvalidArg,
                    "unsupported SQL parameter type",
                ))
            }
            _ => Err(Error::new(
                Status::InvalidArg,
                "unsupported SQL parameter type",
            )),
        }
    }
}

/// Zero-overhead N-API encoder producing native JS `{ ok, rows?, done?, errcode?, message? }`
/// where `rows` are plain `Record<string, null | number | bigint | string | Buffer>` objects
/// with column keys interned once per batch.
pub struct JsSqlReply(pub SqlReply);

unsafe fn set_named(env: napi_env, obj: napi_value, key: &str, val: napi_value) -> Result<()> {
    let ck = CString::new(key).map_err(|_| Error::new(Status::InvalidArg, "invalid key"))?;
    let st = sys::napi_set_named_property(env, obj, ck.as_ptr(), val);
    if st != sys::Status::napi_ok {
        return Err(Error::from_status(Status::from(st)));
    }
    Ok(())
}

unsafe fn sql_value_to_napi(env: napi_env, v: SqlValue) -> Result<napi_value> {
    let mut out = std::ptr::null_mut();
    let st = match v {
        SqlValue::Null => sys::napi_get_null(env, &mut out),
        SqlValue::Int(n) => {
            if (-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&n) {
                sys::napi_create_double(env, n as f64, &mut out)
            } else {
                sys::napi_create_bigint_int64(env, n, &mut out)
            }
        }
        SqlValue::Float(f) => sys::napi_create_double(env, f, &mut out),
        SqlValue::Text(s) => {
            sys::napi_create_string_utf8(env, s.as_ptr().cast(), s.len() as isize, &mut out)
        }
        SqlValue::Blob(bytes) => return ToNapiValue::to_napi_value(env, Buffer::from(bytes)),
    };
    if st != sys::Status::napi_ok {
        return Err(Error::from_status(Status::from(st)));
    }
    Ok(out)
}

impl ToNapiValue for JsSqlReply {
    unsafe fn to_napi_value(env: napi_env, val: Self) -> Result<napi_value> {
        let mut obj = std::ptr::null_mut();
        let st = sys::napi_create_object(env, &mut obj);
        if st != sys::Status::napi_ok {
            return Err(Error::from_status(Status::from(st)));
        }

        match val.0 {
            SqlReply::Err { errcode, message } => {
                let mut ok_val = std::ptr::null_mut();
                let st = sys::napi_get_boolean(env, false, &mut ok_val);
                if st != sys::Status::napi_ok {
                    return Err(Error::from_status(Status::from(st)));
                }
                set_named(env, obj, "ok", ok_val)?;

                let mut code_val = std::ptr::null_mut();
                let st = sys::napi_create_int32(env, errcode, &mut code_val);
                if st != sys::Status::napi_ok {
                    return Err(Error::from_status(Status::from(st)));
                }
                set_named(env, obj, "errcode", code_val)?;

                let mut msg_val = std::ptr::null_mut();
                let st = sys::napi_create_string_utf8(
                    env,
                    message.as_ptr().cast(),
                    message.len() as isize,
                    &mut msg_val,
                );
                if st != sys::Status::napi_ok {
                    return Err(Error::from_status(Status::from(st)));
                }
                set_named(env, obj, "message", msg_val)?;
            }
            SqlReply::Ok(None) => {
                let mut ok_val = std::ptr::null_mut();
                let st = sys::napi_get_boolean(env, true, &mut ok_val);
                if st != sys::Status::napi_ok {
                    return Err(Error::from_status(Status::from(st)));
                }
                set_named(env, obj, "ok", ok_val)?;
            }
            SqlReply::Ok(Some(batch)) => {
                let mut ok_val = std::ptr::null_mut();
                let st = sys::napi_get_boolean(env, true, &mut ok_val);
                if st != sys::Status::napi_ok {
                    return Err(Error::from_status(Status::from(st)));
                }
                set_named(env, obj, "ok", ok_val)?;

                let mut done_val = std::ptr::null_mut();
                let st = sys::napi_get_boolean(env, batch.done, &mut done_val);
                if st != sys::Status::napi_ok {
                    return Err(Error::from_status(Status::from(st)));
                }
                set_named(env, obj, "done", done_val)?;

                // Pre-create column key JS strings once per batch.
                let mut col_keys: Vec<napi_value> = Vec::with_capacity(batch.columns.len());
                for col in &batch.columns {
                    let mut key_val = std::ptr::null_mut();
                    let st = sys::napi_create_string_utf8(
                        env,
                        col.as_ptr().cast(),
                        col.len() as isize,
                        &mut key_val,
                    );
                    if st != sys::Status::napi_ok {
                        return Err(Error::from_status(Status::from(st)));
                    }
                    col_keys.push(key_val);
                }

                let mut arr = std::ptr::null_mut();
                let st = sys::napi_create_array_with_length(env, batch.rows.len(), &mut arr);
                if st != sys::Status::napi_ok {
                    return Err(Error::from_status(Status::from(st)));
                }

                for (row_idx, row) in batch.rows.into_iter().enumerate() {
                    let mut row_obj = std::ptr::null_mut();
                    let st = sys::napi_create_object(env, &mut row_obj);
                    if st != sys::Status::napi_ok {
                        return Err(Error::from_status(Status::from(st)));
                    }
                    for (col_idx, cell) in row.into_iter().enumerate() {
                        if let Some(&key_val) = col_keys.get(col_idx) {
                            let js_val = sql_value_to_napi(env, cell)?;
                            let st = sys::napi_set_property(env, row_obj, key_val, js_val);
                            if st != sys::Status::napi_ok {
                                return Err(Error::from_status(Status::from(st)));
                            }
                        }
                    }
                    let st = sys::napi_set_element(env, arr, row_idx as u32, row_obj);
                    if st != sys::Status::napi_ok {
                        return Err(Error::from_status(Status::from(st)));
                    }
                }
                set_named(env, obj, "rows", arr)?;
            }
        }
        Ok(obj)
    }
}

#[napi]
pub struct NativeSqliteReader {
    inner: SqliteReader,
}

#[napi]
impl NativeSqliteReader {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            inner: SqliteReader::new(),
        }
    }

    #[napi(getter)]
    pub fn running(&self) -> bool {
        self.inner.running()
    }

    #[napi]
    pub async fn open(&self, target: String, is_uri: bool, timeout_ms: u32) -> JsSqlReply {
        JsSqlReply(self.inner.open(target, is_uri, timeout_ms as u64).await)
    }

    #[napi]
    pub async fn all(&self, sql: String, params: Vec<JsSqlParam>, timeout_ms: u32) -> JsSqlReply {
        let p: Vec<SqlParam> = params.into_iter().map(|x| x.0).collect();
        JsSqlReply(self.inner.all(sql, p, timeout_ms as u64).await)
    }

    #[napi]
    pub async fn query(
        &self,
        sql: String,
        params: Vec<JsSqlParam>,
        max_rows: Option<u32>,
        max_bytes: Option<u32>,
        timeout_ms: Option<u32>,
    ) -> JsSqlReply {
        let p: Vec<SqlParam> = params.into_iter().map(|x| x.0).collect();
        JsSqlReply(
            self.inner
                .query(
                    sql,
                    p,
                    max_rows.map(|v| v as usize),
                    max_bytes.map(|v| v as usize),
                    timeout_ms.unwrap_or(30_000) as u64,
                )
                .await,
        )
    }

    #[napi]
    pub async fn more(&self, timeout_ms: u32) -> JsSqlReply {
        JsSqlReply(self.inner.more(timeout_ms as u64).await)
    }

    #[napi]
    pub async fn close_db(&self, timeout_ms: u32) -> JsSqlReply {
        JsSqlReply(self.inner.close_db(timeout_ms as u64).await)
    }

    #[napi]
    pub fn abort_worker(&self) {
        self.inner.abort_worker();
    }

    #[napi]
    pub fn close(&self) {
        self.inner.close();
    }
}

impl Default for NativeSqliteReader {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
pub async fn io_sqlite_read_only_query(
    target: String,
    is_uri: bool,
    sql: String,
    params: Vec<JsSqlParam>,
    timeout_ms: Option<u32>,
) -> JsSqlReply {
    let p: Vec<SqlParam> = params.into_iter().map(|x| x.0).collect();
    JsSqlReply(
        sqlite_read_only_query(SqlReadOnlyOptions {
            target,
            is_uri,
            sql,
            params: p,
            timeout_ms: timeout_ms.unwrap_or(30_000) as u64,
        })
        .await,
    )
}
