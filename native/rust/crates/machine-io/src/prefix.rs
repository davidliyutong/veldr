//! Streaming file prefix verification (`<= 16 MiB` full SHA-256 and `> 16 MiB`
//! `16 x 4 KiB` sampled multi-anchor SHA-256), mutable-file stamps, and
//! streaming plain / `.gz` line readers.
//!
//! 100% domain-agnostic: knows nothing about JSONL schemas or plugin log types.

use flate2::read::MultiGzDecoder;
use machine_sys::SysError;
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::io;
use std::io::{BufReader, Read};
use std::sync::atomic::AtomicBool;
#[cfg(unix)]
use std::sync::atomic::Ordering;

/// Files up to this consumed offset (16 MiB) use exact full-prefix SHA-256.
pub const MAX_FULL_PREFIX_BYTES: u64 = 16 << 20;
/// Default anchor window size (4 KiB) in sampled mode.
pub const SAMPLE_WINDOW_BYTES: u64 = 4096;
/// Default anchor count (head + interior + tail) in sampled mode.
pub const SAMPLE_ANCHORS: u32 = 16;
/// Default maximum line length (16 MiB); longer lines are skipped cleanly.
pub const MAX_LINE_BYTES: usize = 16 << 20;

#[cfg(unix)]
const HASH_CHUNK_BYTES: usize = 256 << 10;
#[cfg(unix)]
const LINE_READ_CHUNK: usize = 1 << 20;
const GZ_READ_CHUNK: usize = 256 << 10;
const DEFAULT_BATCH_LINES: usize = 512;
const DEFAULT_BATCH_BYTES: usize = 4 << 20;

/// Owned duplicated file descriptor closed on Drop so async `spawn_blocking`
/// prefix tasks never `pread` a descriptor closed/reused concurrently by JS.
pub struct OwnedDupFd(i32);

impl OwnedDupFd {
    pub fn as_raw_fd(&self) -> i32 {
        self.0
    }

    #[cfg(unix)]
    pub(crate) fn into_file(mut self) -> std::fs::File {
        use std::os::fd::FromRawFd;
        // The duplicate is exclusively owned. Only File now closes it.
        unsafe { std::fs::File::from_raw_fd(std::mem::replace(&mut self.0, -1)) }
    }
}

impl Drop for OwnedDupFd {
    fn drop(&mut self) {
        #[cfg(unix)]
        if self.0 >= 0 {
            unsafe { libc::close(self.0) };
            self.0 = -1;
        }
    }
}

/// Duplicates `fd` with `O_CLOEXEC` (Unix `F_DUPFD_CLOEXEC`), rejecting negative
/// descriptors with `EBADF`.
pub fn dup_fd_cloexec(fd: i32) -> Result<OwnedDupFd, SysError> {
    #[cfg(unix)]
    {
        if fd < 0 {
            return Err(SysError::from_errno(libc::EBADF, "fcntl", None));
        }
        let dup = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
        if dup < 0 {
            return Err(SysError::last_os_error("fcntl", None));
        }
        Ok(OwnedDupFd(dup))
    }
    #[cfg(not(unix))]
    {
        Ok(OwnedDupFd(fd))
    }
}

/// Cryptographic proof of consumed prefix `[0, off)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrefixProof {
    Full {
        off: u64,
        sha256: String,
    },
    Sampled {
        off: u64,
        window: u64,
        anchors: u32,
        sha256: String,
        identity: Option<String>,
        ctime_ns: Option<String>,
    },
}

/// Options controlling prefix verification/computation.
#[derive(Debug, Clone, Copy)]
pub struct PrefixOptions {
    pub max_full_prefix_bytes: u64,
    pub window_bytes: u64,
    pub anchors: u32,
    pub require_newline: bool,
}

impl Default for PrefixOptions {
    fn default() -> Self {
        Self {
            max_full_prefix_bytes: MAX_FULL_PREFIX_BYTES,
            window_bytes: SAMPLE_WINDOW_BYTES,
            anchors: SAMPLE_ANCHORS,
            require_newline: false,
        }
    }
}

/// Live SHA-256 state positioned at a verified `off` so incremental extension
/// avoids re-reading `[0, off)`.
#[derive(Clone)]
pub struct PrefixHasher {
    hasher: Sha256,
}

impl PrefixHasher {
    pub fn new() -> Self {
        Self {
            hasher: Sha256::new(),
        }
    }

    pub fn update(&mut self, data: &[u8]) {
        self.hasher.update(data);
    }

    pub fn finalize_hex(self) -> String {
        hex::encode(self.hasher.finalize())
    }

    pub fn clone_digest_hex(&self) -> String {
        hex::encode(self.hasher.clone().finalize())
    }
}

impl Default for PrefixHasher {
    fn default() -> Self {
        Self::new()
    }
}

/// Outcome of prefix verification.
pub struct PrefixVerifyResult {
    pub ok: bool,
    pub hasher: Option<PrefixHasher>,
}

/// Deterministic, strictly increasing anchor byte offsets covering `[0, off)`.
pub fn sample_offsets(off: u64, window: u64, anchors: u32) -> Vec<u64> {
    if off == 0 {
        return Vec::new();
    }
    let win = off.min(window.max(1));
    let last = off - win;
    if last == 0 || anchors <= 1 {
        return vec![0];
    }
    let count = anchors.max(2) as u64;
    let mut out = Vec::with_capacity(count as usize);
    for i in 0..count {
        let pos = if i == count - 1 {
            last
        } else {
            ((last as u128 * i as u128) / (count - 1) as u128) as u64
        };
        if out.last().is_none_or(|&prev| pos > prev) {
            out.push(pos);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Offset-preserving raw fd pread helpers
// ---------------------------------------------------------------------------

#[cfg(unix)]
fn pread_exact(fd: i32, buf: &mut [u8], pos: u64) -> Result<bool, SysError> {
    let mut got = 0usize;
    while got < buf.len() {
        let n = unsafe {
            libc::pread(
                fd,
                buf.as_mut_ptr().add(got).cast(),
                buf.len() - got,
                (pos + got as u64) as libc::off_t,
            )
        };
        if n < 0 {
            let e = io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO);
            if e == libc::EINTR {
                continue;
            }
            return Err(SysError::from_errno(e, "pread", None));
        }
        if n == 0 {
            return Ok(false);
        }
        got += n as usize;
    }
    Ok(true)
}

#[cfg(unix)]
fn pread_some(fd: i32, buf: &mut [u8], pos: u64) -> Result<usize, SysError> {
    loop {
        let n = unsafe { libc::pread(fd, buf.as_mut_ptr().cast(), buf.len(), pos as libc::off_t) };
        if n >= 0 {
            return Ok(n as usize);
        }
        let e = io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        if e != libc::EINTR {
            return Err(SysError::from_errno(e, "pread", None));
        }
    }
}

#[cfg(unix)]
pub(crate) struct StatProofParts {
    pub identity: String,
    pub stamp: String,
    pub size: u64,
    pub mtime_ns: i128,
    pub ctime_ns: i128,
}

#[cfg(unix)]
pub(crate) fn fstat_proof(fd: i32, require_uid: Option<u32>) -> Result<StatProofParts, SysError> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return Err(SysError::last_os_error("fstat", None));
    }
    if (crate::mode::of(&st) & crate::mode::FMT) != crate::mode::REG {
        return Err(SysError::with_code("EINVAL", "fstat", None));
    }
    if let Some(uid) = require_uid {
        if st.st_uid != uid {
            return Err(SysError::with_code("EACCES", "fstat", None));
        }
    }
    let btime_ns = birthtime_ns(fd, &st);
    #[allow(clippy::unnecessary_cast)]
    let mtime_ns = (st.st_mtime as i128) * 1_000_000_000 + (st.st_mtime_nsec as i128);
    #[allow(clippy::unnecessary_cast)]
    let ctime_ns = (st.st_ctime as i128) * 1_000_000_000 + (st.st_ctime_nsec as i128);
    #[allow(clippy::unnecessary_cast)]
    let size = if st.st_size > 0 { st.st_size as u64 } else { 0 };
    #[allow(clippy::unnecessary_cast)]
    let identity = format!("{}:{}:{}", st.st_dev as u64, st.st_ino as u64, btime_ns);
    let stamp = format!("{identity}:{size}:{mtime_ns}:{ctime_ns}");
    Ok(StatProofParts {
        identity,
        stamp,
        size,
        mtime_ns,
        ctime_ns,
    })
}

#[cfg(target_os = "macos")]
fn birthtime_ns(_fd: i32, st: &libc::stat) -> i128 {
    (st.st_birthtime as i128) * 1_000_000_000 + (st.st_birthtime_nsec as i128)
}

#[cfg(target_os = "linux")]
fn birthtime_ns(fd: i32, _st: &libc::stat) -> i128 {
    // Query statx(fd, "", AT_EMPTY_PATH, STATX_BTIME) so birthtime matches Node/Bun
    // fs.stat({ bigint: true }) on kernels >= 4.11; falls back to 0 on older kernels.
    #[repr(C)]
    struct StatxTimestamp {
        tv_sec: i64,
        tv_nsec: u32,
        __reserved: i32,
    }
    #[repr(C)]
    struct StatxBuf {
        stx_mask: u32,
        stx_blksize: u32,
        stx_attributes: u64,
        stx_nlink: u32,
        stx_uid: u32,
        stx_gid: u32,
        stx_mode: u16,
        __spare0: [u16; 1],
        stx_ino: u64,
        stx_size: u64,
        stx_blocks: u64,
        stx_attributes_mask: u64,
        stx_atime: StatxTimestamp,
        stx_btime: StatxTimestamp,
        stx_ctime: StatxTimestamp,
        stx_mtime: StatxTimestamp,
        stx_rdev_major: u32,
        stx_rdev_minor: u32,
        stx_dev_major: u32,
        stx_dev_minor: u32,
        __spare2: [u64; 14],
    }
    const STATX_BTIME: libc::c_uint = 0x0000_0800;
    let mut stx: StatxBuf = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::syscall(
            libc::SYS_statx,
            fd as libc::c_long,
            c"".as_ptr(),
            libc::AT_EMPTY_PATH as libc::c_long,
            STATX_BTIME as libc::c_long,
            &mut stx as *mut StatxBuf,
        )
    };
    if rc == 0 && (stx.stx_mask & STATX_BTIME) != 0 {
        (stx.stx_btime.tv_sec as i128) * 1_000_000_000 + (stx.stx_btime.tv_nsec as i128)
    } else {
        0
    }
}

#[cfg(unix)]
fn hash_range_fd(
    fd: i32,
    from: u64,
    to: u64,
    hasher: &mut Sha256,
    cancel: Option<&AtomicBool>,
) -> Result<Option<u8>, SysError> {
    if to <= from {
        return Ok(None);
    }
    let buf_len = (to - from).min(HASH_CHUNK_BYTES as u64) as usize;
    let mut buf = vec![0u8; buf_len];
    let mut pos = from;
    let mut last_byte = None;
    while pos < to {
        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
            return Err(SysError::canceled("verifyPrefix", None));
        }
        let want = ((to - pos) as usize).min(buf.len());
        let n = pread_some(fd, &mut buf[..want], pos)?;
        if n == 0 {
            return Ok(None);
        }
        hasher.update(&buf[..n]);
        last_byte = Some(buf[n - 1]);
        pos += n as u64;
    }
    Ok(last_byte)
}

#[cfg(unix)]
fn compute_sampled_hash_fd(
    fd: i32,
    off: u64,
    window: u64,
    anchors: u32,
    require_newline: bool,
    cancel: Option<&AtomicBool>,
) -> Result<Option<String>, SysError> {
    let offsets = sample_offsets(off, window, anchors);
    if offsets.is_empty() {
        return Ok(None);
    }
    let win = off.min(window.max(1)) as usize;
    let mut buf = vec![0u8; win];
    let mut h = Sha256::new();
    h.update(format!("s:{off}:{win}:{anchors}\0").as_bytes());
    let last_idx = offsets.len() - 1;
    for (i, pos) in offsets.into_iter().enumerate() {
        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
            return Err(SysError::canceled("verifyPrefix", None));
        }
        if !pread_exact(fd, &mut buf, pos)? {
            return Ok(None);
        }
        if require_newline && i == last_idx && buf[win - 1] != b'\n' {
            return Ok(None);
        }
        h.update(format!("{pos}:").as_bytes());
        h.update(&buf);
    }
    Ok(Some(hex::encode(h.finalize())))
}

/// Verifies `fd[0..off)` against `proof` without mutating the file offset.
/// When `check_stat` is `true`, sampled proofs also validate `identity` and
/// non-growing `ctime_ns` directly via `fstat(fd)`.
#[cfg(unix)]
pub fn verify_file_prefix_fd(
    fd: i32,
    off: u64,
    proof: &PrefixProof,
    require_newline: bool,
    check_stat: bool,
    cancel: Option<&AtomicBool>,
) -> Result<PrefixVerifyResult, SysError> {
    if off == 0 {
        return Ok(PrefixVerifyResult {
            ok: false,
            hasher: None,
        });
    }
    match proof {
        PrefixProof::Full {
            off: proof_off,
            sha256,
        } => {
            if *proof_off != off {
                return Ok(PrefixVerifyResult {
                    ok: false,
                    hasher: None,
                });
            }
            let mut h = PrefixHasher::new();
            let Some(last) = hash_range_fd(fd, 0, off, &mut h.hasher, cancel)? else {
                return Ok(PrefixVerifyResult {
                    ok: false,
                    hasher: None,
                });
            };
            if require_newline && last != b'\n' {
                return Ok(PrefixVerifyResult {
                    ok: false,
                    hasher: None,
                });
            }
            if h.clone_digest_hex() != *sha256 {
                return Ok(PrefixVerifyResult {
                    ok: false,
                    hasher: None,
                });
            }
            Ok(PrefixVerifyResult {
                ok: true,
                hasher: Some(h),
            })
        }
        PrefixProof::Sampled {
            off: proof_off,
            window,
            anchors,
            sha256,
            identity,
            ctime_ns,
        } => {
            if *proof_off != off {
                return Ok(PrefixVerifyResult {
                    ok: false,
                    hasher: None,
                });
            }
            if check_stat {
                let Ok(st) = fstat_proof(fd, None) else {
                    return Ok(PrefixVerifyResult {
                        ok: false,
                        hasher: None,
                    });
                };
                if let Some(ref want_id) = identity {
                    if st.identity != *want_id {
                        return Ok(PrefixVerifyResult {
                            ok: false,
                            hasher: None,
                        });
                    }
                }
                if let Some(ref want_ctime) = ctime_ns {
                    if st.size <= off && st.ctime_ns.to_string() != *want_ctime {
                        return Ok(PrefixVerifyResult {
                            ok: false,
                            hasher: None,
                        });
                    }
                }
            }
            let digest =
                compute_sampled_hash_fd(fd, off, *window, *anchors, require_newline, cancel)?;
            Ok(PrefixVerifyResult {
                ok: digest.as_deref() == Some(sha256.as_str()),
                hasher: None,
            })
        }
    }
}

#[cfg(not(unix))]
pub fn verify_file_prefix_fd(
    _fd: i32,
    _off: u64,
    _proof: &PrefixProof,
    _require_newline: bool,
    _check_stat: bool,
    _cancel: Option<&AtomicBool>,
) -> Result<PrefixVerifyResult, SysError> {
    Err(SysError::unsupported("verifyPrefix", None))
}

/// Path-based symlink-safe prefix verification.
#[cfg(unix)]
pub fn verify_file_prefix_path(
    path: &str,
    off: u64,
    proof: &PrefixProof,
    require_newline: bool,
    cancel: Option<&AtomicBool>,
) -> Result<bool, SysError> {
    let c_path = std::ffi::CString::new(path).map_err(|_| SysError::invalid("open", Some(path)))?;
    let fd = unsafe {
        libc::open(
            c_path.as_ptr(),
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_NOCTTY | libc::O_CLOEXEC,
            0 as libc::c_uint,
        )
    };
    if fd < 0 {
        return Err(SysError::last_os_error("open", Some(path)));
    }
    struct FdGuard(i32);
    impl Drop for FdGuard {
        fn drop(&mut self) {
            unsafe { libc::close(self.0) };
        }
    }
    let _g = FdGuard(fd);
    let _ = fstat_proof(fd, None)?;
    Ok(verify_file_prefix_fd(fd, off, proof, require_newline, true, cancel)?.ok)
}

#[cfg(not(unix))]
pub fn verify_file_prefix_path(
    path: &str,
    _off: u64,
    _proof: &PrefixProof,
    _require_newline: bool,
    _cancel: Option<&AtomicBool>,
) -> Result<bool, SysError> {
    Err(SysError::unsupported("verifyPrefix", Some(path)))
}

/// Computes or extends a [`PrefixProof`] over `fd[0..to_off)`.
#[cfg(unix)]
pub fn advance_file_prefix_fd(
    fd: i32,
    from_off: u64,
    to_off: u64,
    prior: Option<PrefixHasher>,
    opts: PrefixOptions,
    cancel: Option<&AtomicBool>,
) -> Result<Option<PrefixProof>, SysError> {
    if to_off == 0 {
        return Ok(None);
    }
    if to_off <= opts.max_full_prefix_bytes {
        let (mut h, start) = match prior {
            Some(p) => (p, from_off),
            None => (PrefixHasher::new(), 0),
        };
        if to_off > start {
            let Some(last) = hash_range_fd(fd, start, to_off, &mut h.hasher, cancel)? else {
                return Ok(None);
            };
            if opts.require_newline && last != b'\n' {
                return Ok(None);
            }
        } else if opts.require_newline {
            let mut b = [0u8; 1];
            if !pread_exact(fd, &mut b, to_off - 1)? || b[0] != b'\n' {
                return Ok(None);
            }
        }
        return Ok(Some(PrefixProof::Full {
            off: to_off,
            sha256: h.finalize_hex(),
        }));
    }

    let Ok(st) = fstat_proof(fd, None) else {
        return Ok(None);
    };
    let Some(sha256) = compute_sampled_hash_fd(
        fd,
        to_off,
        opts.window_bytes,
        opts.anchors,
        opts.require_newline,
        cancel,
    )?
    else {
        return Ok(None);
    };
    Ok(Some(PrefixProof::Sampled {
        off: to_off,
        window: opts.window_bytes,
        anchors: opts.anchors,
        sha256,
        identity: Some(st.identity),
        ctime_ns: Some(st.ctime_ns.to_string()),
    }))
}

#[cfg(not(unix))]
pub fn advance_file_prefix_fd(
    _fd: i32,
    _from_off: u64,
    _to_off: u64,
    _prior: Option<PrefixHasher>,
    _opts: PrefixOptions,
    _cancel: Option<&AtomicBool>,
) -> Result<Option<PrefixProof>, SysError> {
    Err(SysError::unsupported("advancePrefix", None))
}

/// Computes a fresh [`PrefixProof`] for `fd[0..off)`.
pub fn compute_file_prefix_fd(
    fd: i32,
    off: u64,
    opts: PrefixOptions,
    cancel: Option<&AtomicBool>,
) -> Result<Option<PrefixProof>, SysError> {
    advance_file_prefix_fd(fd, 0, off, None, opts, cancel)
}

/// Content-addressed stamp (`"{size}:{sha256_prefix32}"`) of a small regular
/// file (refusing symlinks, FIFOs, and foreign UIDs); returns `"-"` if missing
/// or refused.
#[cfg(unix)]
pub fn mutable_file_stamp(path: &str, max_bytes: usize, require_uid: Option<u32>) -> String {
    let Ok(c_path) = std::ffi::CString::new(path) else {
        return "-".to_string();
    };
    let fd = unsafe {
        libc::open(
            c_path.as_ptr(),
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_NOCTTY | libc::O_CLOEXEC,
            0 as libc::c_uint,
        )
    };
    if fd < 0 {
        return "-".to_string();
    }
    struct FdGuard(i32);
    impl Drop for FdGuard {
        fn drop(&mut self) {
            unsafe { libc::close(self.0) };
        }
    }
    let _g = FdGuard(fd);
    let Ok(st) = fstat_proof(fd, require_uid) else {
        return "-".to_string();
    };
    let to_read = (st.size as usize).min(max_bytes);
    let mut buf = vec![0u8; to_read];
    let mut got = 0usize;
    while got < to_read {
        match pread_some(fd, &mut buf[got..to_read], got as u64) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(_) => return "-".to_string(),
        }
    }
    let digest = hex::encode(Sha256::digest(&buf[..got]));
    format!("{}:{}", st.size, &digest[..32])
}

#[cfg(not(unix))]
pub fn mutable_file_stamp(_path: &str, _max_bytes: usize, _require_uid: Option<u32>) -> String {
    "-".to_string()
}

// ---------------------------------------------------------------------------
// Shared raw-byte line splitter (splits on 0x0a before UTF-8 decoding)
// ---------------------------------------------------------------------------

struct LineSplitter {
    carry: Vec<u8>,
    long: bool,
    max_line_bytes: usize,
    ended: u64,
    seen: u64,
}

impl LineSplitter {
    fn new(max_line_bytes: usize) -> Self {
        Self {
            carry: Vec::new(),
            long: false,
            max_line_bytes,
            ended: 0,
            seen: 0,
        }
    }

    fn push(&mut self, data: &[u8], out: &mut Vec<String>, out_bytes: &mut usize) {
        let mut start = 0usize;
        while let Some(rel) = data[start..].iter().position(|&b| b == b'\n') {
            let nl = start + rel;
            if !self.long {
                if self.carry.is_empty() {
                    self.emit(&data[start..nl], out, out_bytes);
                } else if self.carry.len() + (nl - start) <= self.max_line_bytes {
                    self.carry.extend_from_slice(&data[start..nl]);
                    let line = std::mem::take(&mut self.carry);
                    self.emit(&line, out, out_bytes);
                } else {
                    self.carry.clear();
                }
            } else {
                self.carry.clear();
                self.long = false;
            }
            start = nl + 1;
            self.ended = self.seen + start as u64;
        }
        self.seen += data.len() as u64;
        let rest = &data[start..];
        if self.long || rest.is_empty() {
            return;
        }
        if self.carry.len() + rest.len() > self.max_line_bytes {
            self.carry.clear();
            self.long = true;
            return;
        }
        self.carry.extend_from_slice(rest);
    }

    fn finish(&mut self, out: &mut Vec<String>, out_bytes: &mut usize) {
        if !self.long && !self.carry.is_empty() {
            let line = std::mem::take(&mut self.carry);
            self.emit(&line, out, out_bytes);
        }
        self.carry.clear();
    }

    fn emit(&self, raw: &[u8], out: &mut Vec<String>, out_bytes: &mut usize) {
        if raw.len() > self.max_line_bytes {
            return;
        }
        let s = String::from_utf8_lossy(raw);
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            *out_bytes += trimmed.len();
            out.push(trimmed.to_string());
        }
    }

    fn push_text(&mut self, data: &[u8], out: &mut String) {
        let mut start = 0usize;
        while let Some(rel) = data[start..].iter().position(|&b| b == b'\n') {
            let nl = start + rel;
            if !self.long {
                if self.carry.is_empty() {
                    self.emit_text(&data[start..nl], out);
                } else if self.carry.len() + (nl - start) <= self.max_line_bytes {
                    self.carry.extend_from_slice(&data[start..nl]);
                    let line = std::mem::take(&mut self.carry);
                    self.emit_text(&line, out);
                } else {
                    self.carry.clear();
                }
            } else {
                self.carry.clear();
                self.long = false;
            }
            start = nl + 1;
            self.ended = self.seen + start as u64;
        }
        self.seen += data.len() as u64;
        let rest = &data[start..];
        if self.long || rest.is_empty() {
            return;
        }
        if self.carry.len() + rest.len() > self.max_line_bytes {
            self.carry.clear();
            self.long = true;
            return;
        }
        self.carry.extend_from_slice(rest);
    }

    fn finish_text(&mut self, out: &mut String) {
        if !self.long && !self.carry.is_empty() {
            let line = std::mem::take(&mut self.carry);
            self.emit_text(&line, out);
        }
        self.carry.clear();
    }

    fn emit_text(&self, raw: &[u8], out: &mut String) {
        if raw.len() > self.max_line_bytes {
            return;
        }
        match std::str::from_utf8(raw) {
            Ok(s) => {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    if !out.is_empty() {
                        out.push('\n');
                    }
                    out.push_str(trimmed);
                }
            }
            Err(_) => {
                let s = String::from_utf8_lossy(raw);
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    if !out.is_empty() {
                        out.push('\n');
                    }
                    out.push_str(trimmed);
                }
            }
        }
    }

    fn push_bytes(&mut self, data: &[u8], out: &mut Vec<u8>) {
        if data.is_empty() {
            return;
        }
        let mut start = 0usize;
        if self.long {
            match data.iter().position(|&b| b == b'\n') {
                Some(nl) => {
                    self.long = false;
                    start = nl + 1;
                    self.ended = self.seen + start as u64;
                }
                None => {
                    self.seen += data.len() as u64;
                    return;
                }
            }
        }

        if !self.carry.is_empty() && start < data.len() {
            match data[start..].iter().position(|&b| b == b'\n') {
                Some(rel) => {
                    let nl = start + rel;
                    if self.carry.len() + rel <= self.max_line_bytes {
                        out.extend_from_slice(&self.carry);
                        out.extend_from_slice(&data[start..=nl]);
                    }
                    self.carry.clear();
                    start = nl + 1;
                    self.ended = self.seen + start as u64;
                }
                None => {
                    let rest = &data[start..];
                    if self.carry.len() + rest.len() > self.max_line_bytes {
                        self.carry.clear();
                        self.long = true;
                    } else {
                        self.carry.extend_from_slice(rest);
                    }
                    self.seen += data.len() as u64;
                    return;
                }
            }
        }

        let rem = &data[start..];
        if rem.len() <= self.max_line_bytes {
            // Fast path: every complete line within `rem` is guaranteed
            // <= `max_line_bytes`, so a single reverse scan suffices.
            if let Some(rel) = rem.iter().rposition(|&b| b == b'\n') {
                out.extend_from_slice(&rem[..=rel]);
                let after = start + rel + 1;
                self.ended = self.seen + after as u64;
                let tail = &rem[rel + 1..];
                if !tail.is_empty() {
                    self.carry.extend_from_slice(tail);
                }
            } else if !rem.is_empty() {
                self.carry.extend_from_slice(rem);
            }
            self.seen += data.len() as u64;
            return;
        }

        while let Some(rel) = data[start..].iter().position(|&b| b == b'\n') {
            let nl = start + rel;
            if rel <= self.max_line_bytes {
                out.extend_from_slice(&data[start..=nl]);
            }
            start = nl + 1;
            self.ended = self.seen + start as u64;
        }
        self.seen += data.len() as u64;
        let rest = &data[start..];
        if rest.is_empty() {
            return;
        }
        if rest.len() > self.max_line_bytes {
            self.long = true;
        } else {
            self.carry.extend_from_slice(rest);
        }
    }

    fn finish_bytes(&mut self, out: &mut Vec<u8>) {
        if !self.long && !self.carry.is_empty() && self.carry.len() <= self.max_line_bytes {
            out.extend_from_slice(&self.carry);
            out.push(b'\n');
        }
        self.carry.clear();
    }
}

/// One batch of trimmed non-empty lines returned by [`FileLineReader`] or
/// [`GzLineReader`].
#[derive(Debug, Clone)]
pub struct FileLineBatch {
    pub lines: Vec<String>,
    pub ended_off: u64,
    pub done: bool,
}

/// One packed chunk of trimmed non-empty lines separated by `'\n'`, avoiding
/// per-line N-API string allocations on large files.
#[derive(Debug, Clone)]
pub struct FileChunkBatch {
    pub text: String,
    pub ended_off: u64,
    pub done: bool,
}

/// One packed raw-byte chunk of `\n`-terminated lines (`<= max_line_bytes`),
/// returned as raw bytes so callers can decode UTF-8 once without extra N-API
/// string transcoding.
#[derive(Debug, Clone)]
pub struct FileBytesBatch {
    pub data: Vec<u8>,
    pub ended_off: u64,
    pub done: bool,
}

/// Options for [`FileLineReader`].
#[derive(Debug, Clone)]
pub struct FileLineReaderOptions {
    pub from_off: u64,
    pub size: u64,
    pub include_final: bool,
    pub max_line_bytes: usize,
    pub batch_lines: usize,
    pub batch_bytes: usize,
    pub hash_prefix: bool,
}

impl Default for FileLineReaderOptions {
    fn default() -> Self {
        Self {
            from_off: 0,
            size: u64::MAX,
            include_final: false,
            max_line_bytes: MAX_LINE_BYTES,
            batch_lines: DEFAULT_BATCH_LINES,
            batch_bytes: DEFAULT_BATCH_BYTES,
            hash_prefix: false,
        }
    }
}

/// Streaming plain-file line reader backed by `pread` on a duplicated fd, with
/// optional inline SHA-256 hashing of `[from_off, ended_off)`.
#[allow(dead_code)]
pub struct FileLineReader {
    #[cfg(unix)]
    fd: i32,
    pos: u64,
    from_off: u64,
    size: u64,
    include_final: bool,
    batch_lines: usize,
    batch_bytes: usize,
    splitter: LineSplitter,
    queued: std::collections::VecDeque<String>,
    read_buf: Vec<u8>,
    eof: bool,
    hasher: Option<PrefixHasher>,
    hash_pending: Vec<u8>,
    hash_overflowed: bool,
}

#[cfg(unix)]
impl Drop for FileLineReader {
    fn drop(&mut self) {
        if self.fd >= 0 {
            unsafe { libc::close(self.fd) };
            self.fd = -1;
        }
    }
}

impl FileLineReader {
    /// Creates a streaming line reader over a duplicated descriptor of `fd`
    /// (does not modify the caller's seek position or close the caller's fd).
    #[cfg(unix)]
    pub fn from_fd(
        fd: i32,
        opts: FileLineReaderOptions,
        initial_hasher: Option<PrefixHasher>,
    ) -> Result<Self, SysError> {
        let dup_fd = dup_cloexec(fd)?;
        let hasher = if opts.hash_prefix {
            Some(initial_hasher.unwrap_or_default())
        } else {
            None
        };
        Ok(Self {
            fd: dup_fd,
            pos: opts.from_off,
            from_off: opts.from_off,
            size: opts.size,
            include_final: opts.include_final,
            batch_lines: opts.batch_lines.max(1),
            batch_bytes: opts.batch_bytes.max(1024),
            splitter: LineSplitter::new(opts.max_line_bytes.max(1)),
            queued: std::collections::VecDeque::new(),
            read_buf: vec![0u8; LINE_READ_CHUNK],
            eof: false,
            hasher,
            hash_pending: Vec::new(),
            hash_overflowed: false,
        })
    }

    #[cfg(not(unix))]
    pub fn from_fd(
        _fd: i32,
        _opts: FileLineReaderOptions,
        _initial_hasher: Option<PrefixHasher>,
    ) -> Result<Self, SysError> {
        Err(SysError::unsupported("readLines", None))
    }

    #[cfg(unix)]
    fn feed_hash(&mut self, slice: &[u8]) {
        let Some(ref mut hasher) = self.hasher else {
            return;
        };
        if self.hash_overflowed {
            return;
        }
        if let Some(last_nl) = slice.iter().rposition(|&b| b == b'\n') {
            if !self.hash_pending.is_empty() {
                hasher.update(&self.hash_pending);
                self.hash_pending.clear();
            }
            hasher.update(&slice[..=last_nl]);
            let tail = &slice[last_nl + 1..];
            if !tail.is_empty() {
                if tail.len() <= (1 << 20) {
                    self.hash_pending.extend_from_slice(tail);
                } else {
                    self.hash_overflowed = true;
                }
            }
        } else if self.hash_pending.len() + slice.len() <= (1 << 20) {
            self.hash_pending.extend_from_slice(slice);
        } else {
            self.hash_pending.clear();
            self.hash_overflowed = true;
        }
    }

    /// Reads the next batch of lines.
    #[cfg(unix)]
    pub fn next_batch(&mut self) -> Result<FileLineBatch, SysError> {
        let mut out = Vec::new();
        let mut out_bytes = 0usize;

        while let Some(line) = self.queued.pop_front() {
            out_bytes += line.len();
            out.push(line);
            if out.len() >= self.batch_lines || out_bytes >= self.batch_bytes {
                return Ok(FileLineBatch {
                    lines: out,
                    ended_off: self.from_off + self.splitter.ended,
                    done: false,
                });
            }
        }

        let mut input_bytes = 0usize;
        let max_input = self.batch_bytes.saturating_mul(2).max(LINE_READ_CHUNK);
        while !self.eof
            && out.len() < self.batch_lines
            && out_bytes < self.batch_bytes
            && input_bytes < max_input
        {
            if self.pos >= self.size {
                self.eof = true;
                break;
            }
            let want = ((self.size - self.pos) as usize).min(self.read_buf.len());
            let n = pread_some(self.fd, &mut self.read_buf[..want], self.pos)?;
            if n == 0 {
                self.eof = true;
                break;
            }
            self.pos += n as u64;
            input_bytes += n;
            let mut tmp = std::mem::take(&mut self.read_buf);
            let slice = &tmp[..n];
            self.feed_hash(slice);

            let mut chunk_lines = Vec::new();
            let mut chunk_bytes = 0usize;
            self.splitter
                .push(slice, &mut chunk_lines, &mut chunk_bytes);
            self.read_buf = std::mem::take(&mut tmp);
            for line in chunk_lines {
                if out.len() < self.batch_lines && out_bytes < self.batch_bytes {
                    out_bytes += line.len();
                    out.push(line);
                } else {
                    self.queued.push_back(line);
                }
            }
        }

        if self.eof && self.include_final {
            let mut tail_lines = Vec::new();
            let mut tail_bytes = 0usize;
            self.splitter.finish(&mut tail_lines, &mut tail_bytes);
            for line in tail_lines {
                if out.len() < self.batch_lines && out_bytes < self.batch_bytes {
                    out_bytes += line.len();
                    out.push(line);
                } else {
                    self.queued.push_back(line);
                }
            }
            self.include_final = false;
        }

        let done = self.eof && self.queued.is_empty();
        Ok(FileLineBatch {
            lines: out,
            ended_off: self.from_off + self.splitter.ended,
            done,
        })
    }

    #[cfg(not(unix))]
    pub fn next_batch(&mut self) -> Result<FileLineBatch, SysError> {
        Err(SysError::unsupported("readLines", None))
    }

    /// Reads up to `batch_bytes` of trimmed non-empty lines packed into a
    /// single `\n`-separated string (zero per-line heap/N-API allocations).
    #[cfg(unix)]
    pub fn next_chunk(&mut self) -> Result<FileChunkBatch, SysError> {
        let mut out = String::with_capacity(self.batch_bytes.min(4 << 20));

        while let Some(line) = self.queued.pop_front() {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(&line);
            if out.len() >= self.batch_bytes {
                return Ok(FileChunkBatch {
                    text: out,
                    ended_off: self.from_off + self.splitter.ended,
                    done: false,
                });
            }
        }

        let mut input_bytes = 0usize;
        let max_input = self.batch_bytes.saturating_mul(2).max(LINE_READ_CHUNK);
        while !self.eof && out.len() < self.batch_bytes && input_bytes < max_input {
            if self.pos >= self.size {
                self.eof = true;
                break;
            }
            let want = ((self.size - self.pos) as usize).min(self.read_buf.len());
            let n = pread_some(self.fd, &mut self.read_buf[..want], self.pos)?;
            if n == 0 {
                self.eof = true;
                break;
            }
            self.pos += n as u64;
            input_bytes += n;
            let mut tmp = std::mem::take(&mut self.read_buf);
            let slice = &tmp[..n];
            self.feed_hash(slice);
            self.splitter.push_text(slice, &mut out);
            self.read_buf = std::mem::take(&mut tmp);
        }

        if self.eof && self.include_final {
            self.splitter.finish_text(&mut out);
            self.include_final = false;
        }

        let done = self.eof && self.queued.is_empty();
        Ok(FileChunkBatch {
            text: out,
            ended_off: self.from_off + self.splitter.ended,
            done,
        })
    }

    #[cfg(not(unix))]
    pub fn next_chunk(&mut self) -> Result<FileChunkBatch, SysError> {
        Err(SysError::unsupported("readLines", None))
    }

    /// Reads up to `batch_bytes` of raw `\n`-terminated lines (skipping lines
    /// longer than `max_line_bytes`), avoiding double UTF-8 validation across N-API.
    #[cfg(unix)]
    pub fn next_bytes(&mut self) -> Result<FileBytesBatch, SysError> {
        let mut out = Vec::with_capacity(self.batch_bytes.min(4 << 20));

        while let Some(line) = self.queued.pop_front() {
            out.extend_from_slice(line.as_bytes());
            out.push(b'\n');
            if out.len() >= self.batch_bytes {
                return Ok(FileBytesBatch {
                    data: out,
                    ended_off: self.from_off + self.splitter.ended,
                    done: false,
                });
            }
        }

        let mut input_bytes = 0usize;
        let max_input = self.batch_bytes.saturating_mul(2).max(LINE_READ_CHUNK);
        while !self.eof && out.len() < self.batch_bytes && input_bytes < max_input {
            if self.pos >= self.size {
                self.eof = true;
                break;
            }
            let want = ((self.size - self.pos) as usize).min(self.read_buf.len());
            let n = pread_some(self.fd, &mut self.read_buf[..want], self.pos)?;
            if n == 0 {
                self.eof = true;
                break;
            }
            self.pos += n as u64;
            input_bytes += n;
            let mut tmp = std::mem::take(&mut self.read_buf);
            let slice = &tmp[..n];
            self.feed_hash(slice);
            self.splitter.push_bytes(slice, &mut out);
            self.read_buf = std::mem::take(&mut tmp);
        }

        if self.eof && self.include_final {
            self.splitter.finish_bytes(&mut out);
            self.include_final = false;
        }

        let done = self.eof && self.queued.is_empty();
        Ok(FileBytesBatch {
            data: out,
            ended_off: self.from_off + self.splitter.ended,
            done,
        })
    }

    #[cfg(not(unix))]
    pub fn next_bytes(&mut self) -> Result<FileBytesBatch, SysError> {
        Err(SysError::unsupported("readLines", None))
    }

    /// Consumes the inline SHA-256 digest (if enabled and not overflowed).
    pub fn finish_hash_hex(&mut self) -> Option<String> {
        if self.hash_overflowed {
            return None;
        }
        self.hasher.take().map(PrefixHasher::finalize_hex)
    }

    pub fn ended_off(&self) -> u64 {
        self.from_off + self.splitter.ended
    }
}

// ---------------------------------------------------------------------------
// Streaming `.gz` line reader (pure-Rust flate2::read::MultiGzDecoder)
// ---------------------------------------------------------------------------

#[cfg(unix)]
struct PreadSource {
    fd: i32,
    pos: u64,
}

#[cfg(unix)]
impl Drop for PreadSource {
    fn drop(&mut self) {
        if self.fd >= 0 {
            unsafe { libc::close(self.fd) };
            self.fd = -1;
        }
    }
}

#[cfg(unix)]
impl Read for PreadSource {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            let n = unsafe {
                libc::pread(
                    self.fd,
                    buf.as_mut_ptr().cast(),
                    buf.len(),
                    self.pos as libc::off_t,
                )
            };
            if n >= 0 {
                self.pos += n as u64;
                return Ok(n as usize);
            }
            let e = io::Error::last_os_error();
            if e.kind() != io::ErrorKind::Interrupted {
                return Err(e);
            }
        }
    }
}

#[cfg(unix)]
fn dup_cloexec(fd: i32) -> Result<i32, SysError> {
    if fd < 0 {
        return Err(SysError::from_errno(libc::EBADF, "fcntl", None));
    }
    let dup = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
    if dup < 0 {
        return Err(SysError::last_os_error("fcntl", None));
    }
    Ok(dup)
}

/// Safety ceiling on total decompressed bytes produced by one [`GzLineReader`]
/// (1 GiB) to defend against gzip bombs while allowing large real logs.
pub const MAX_GZ_DECOMPRESSED_BYTES: u64 = 1 << 30;

/// Streaming gzip-compressed line reader (supports multi-member `.gz` files).
pub struct GzLineReader {
    #[cfg(unix)]
    decoder: MultiGzDecoder<BufReader<PreadSource>>,
    #[cfg(not(unix))]
    decoder: MultiGzDecoder<BufReader<std::fs::File>>,
    splitter: LineSplitter,
    queued: std::collections::VecDeque<String>,
    read_buf: Vec<u8>,
    batch_lines: usize,
    batch_bytes: usize,
    decompressed_bytes: u64,
    eof: bool,
}

impl GzLineReader {
    /// Opens a `.gz` line reader from an already-open file descriptor (dups fd
    /// and reads from offset 0 via `pread` without affecting the caller's fd).
    #[cfg(unix)]
    pub fn from_fd(fd: i32, max_line_bytes: usize) -> Result<Self, SysError> {
        let dup = dup_cloexec(fd)?;
        let src = PreadSource { fd: dup, pos: 0 };
        let decoder = MultiGzDecoder::new(BufReader::with_capacity(GZ_READ_CHUNK, src));
        Ok(Self {
            decoder,
            splitter: LineSplitter::new(max_line_bytes.max(1)),
            queued: std::collections::VecDeque::new(),
            read_buf: vec![0u8; GZ_READ_CHUNK],
            batch_lines: DEFAULT_BATCH_LINES,
            batch_bytes: DEFAULT_BATCH_BYTES,
            decompressed_bytes: 0,
            eof: false,
        })
    }

    #[cfg(not(unix))]
    pub fn from_fd(_fd: i32, _max_line_bytes: usize) -> Result<Self, SysError> {
        Err(SysError::unsupported("readGzLines", None))
    }

    /// Opens a `.gz` line reader from a regular file path without following
    /// symlinks or blocking on FIFOs.
    pub fn from_path(path: &str, max_line_bytes: usize) -> Result<Self, SysError> {
        #[cfg(unix)]
        {
            let c_path =
                std::ffi::CString::new(path).map_err(|_| SysError::invalid("open", Some(path)))?;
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
                return Err(SysError::last_os_error("open", Some(path)));
            }
            if let Err(e) = fstat_proof(fd, None) {
                unsafe { libc::close(fd) };
                return Err(e);
            }
            let src = PreadSource { fd, pos: 0 };
            let decoder = MultiGzDecoder::new(BufReader::with_capacity(GZ_READ_CHUNK, src));
            Ok(Self {
                decoder,
                splitter: LineSplitter::new(max_line_bytes.max(1)),
                queued: std::collections::VecDeque::new(),
                read_buf: vec![0u8; GZ_READ_CHUNK],
                batch_lines: DEFAULT_BATCH_LINES,
                batch_bytes: DEFAULT_BATCH_BYTES,
                decompressed_bytes: 0,
                eof: false,
            })
        }
        #[cfg(not(unix))]
        {
            let file =
                std::fs::File::open(path).map_err(|e| SysError::from_io(e, "open", Some(path)))?;
            let decoder = MultiGzDecoder::new(BufReader::with_capacity(GZ_READ_CHUNK, file));
            Ok(Self {
                decoder,
                splitter: LineSplitter::new(max_line_bytes.max(1)),
                queued: std::collections::VecDeque::new(),
                read_buf: vec![0u8; GZ_READ_CHUNK],
                batch_lines: DEFAULT_BATCH_LINES,
                batch_bytes: DEFAULT_BATCH_BYTES,
                decompressed_bytes: 0,
                eof: false,
            })
        }
    }

    fn read_gz_chunk(&mut self) -> Result<usize, SysError> {
        let n = self
            .decoder
            .read(&mut self.read_buf)
            .map_err(|e| SysError::from_io(e, "gunzip", None))?;
        self.decompressed_bytes = self.decompressed_bytes.saturating_add(n as u64);
        if self.decompressed_bytes > MAX_GZ_DECOMPRESSED_BYTES {
            self.eof = true;
            return Err(SysError::with_code("EFBIG", "gunzip", None));
        }
        Ok(n)
    }

    /// Reads the next batch of decompressed, trimmed non-empty lines.
    pub fn next_batch(&mut self) -> Result<FileLineBatch, SysError> {
        let mut out = Vec::new();
        let mut out_bytes = 0usize;

        while let Some(line) = self.queued.pop_front() {
            out_bytes += line.len();
            out.push(line);
            if out.len() >= self.batch_lines || out_bytes >= self.batch_bytes {
                return Ok(FileLineBatch {
                    lines: out,
                    ended_off: self.splitter.ended,
                    done: false,
                });
            }
        }

        let mut input_bytes = 0usize;
        let max_input = self.batch_bytes.saturating_mul(2).max(GZ_READ_CHUNK);
        while !self.eof
            && out.len() < self.batch_lines
            && out_bytes < self.batch_bytes
            && input_bytes < max_input
        {
            let n = self.read_gz_chunk()?;
            if n == 0 {
                self.eof = true;
                let mut tail = Vec::new();
                let mut tail_bytes = 0usize;
                self.splitter.finish(&mut tail, &mut tail_bytes);
                for line in tail {
                    if out.len() < self.batch_lines && out_bytes < self.batch_bytes {
                        out_bytes += line.len();
                        out.push(line);
                    } else {
                        self.queued.push_back(line);
                    }
                }
                break;
            }
            input_bytes += n;
            let mut chunk_lines = Vec::new();
            let mut chunk_bytes = 0usize;
            self.splitter
                .push(&self.read_buf[..n], &mut chunk_lines, &mut chunk_bytes);
            for line in chunk_lines {
                if out.len() < self.batch_lines && out_bytes < self.batch_bytes {
                    out_bytes += line.len();
                    out.push(line);
                } else {
                    self.queued.push_back(line);
                }
            }
        }

        let done = self.eof && self.queued.is_empty();
        Ok(FileLineBatch {
            lines: out,
            ended_off: self.splitter.ended,
            done,
        })
    }

    /// Reads up to `batch_bytes` of decompressed, trimmed non-empty lines
    /// packed into a single `\n`-separated string.
    pub fn next_chunk(&mut self) -> Result<FileChunkBatch, SysError> {
        let mut out = String::with_capacity(self.batch_bytes.min(4 << 20));

        while let Some(line) = self.queued.pop_front() {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(&line);
            if out.len() >= self.batch_bytes {
                return Ok(FileChunkBatch {
                    text: out,
                    ended_off: self.splitter.ended,
                    done: false,
                });
            }
        }

        let mut input_bytes = 0usize;
        let max_input = self.batch_bytes.saturating_mul(2).max(GZ_READ_CHUNK);
        while !self.eof && out.len() < self.batch_bytes && input_bytes < max_input {
            let n = self.read_gz_chunk()?;
            if n == 0 {
                self.eof = true;
                self.splitter.finish_text(&mut out);
                break;
            }
            input_bytes += n;
            self.splitter.push_text(&self.read_buf[..n], &mut out);
        }

        let done = self.eof && self.queued.is_empty();
        Ok(FileChunkBatch {
            text: out,
            ended_off: self.splitter.ended,
            done,
        })
    }

    /// Reads up to `batch_bytes` of decompressed raw `\n`-terminated lines
    /// (skipping lines longer than `max_line_bytes`).
    pub fn next_bytes(&mut self) -> Result<FileBytesBatch, SysError> {
        let mut out = Vec::with_capacity(self.batch_bytes.min(4 << 20));

        while let Some(line) = self.queued.pop_front() {
            out.extend_from_slice(line.as_bytes());
            out.push(b'\n');
            if out.len() >= self.batch_bytes {
                return Ok(FileBytesBatch {
                    data: out,
                    ended_off: self.splitter.ended,
                    done: false,
                });
            }
        }

        let mut input_bytes = 0usize;
        let max_input = self.batch_bytes.saturating_mul(2).max(GZ_READ_CHUNK);
        while !self.eof && out.len() < self.batch_bytes && input_bytes < max_input {
            let n = self.read_gz_chunk()?;
            if n == 0 {
                self.eof = true;
                self.splitter.finish_bytes(&mut out);
                break;
            }
            input_bytes += n;
            self.splitter.push_bytes(&self.read_buf[..n], &mut out);
        }

        let done = self.eof && self.queued.is_empty();
        Ok(FileBytesBatch {
            data: out,
            ended_off: self.splitter.ended,
            done,
        })
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::fs::{self, File, OpenOptions};
    use std::io::{Seek, SeekFrom, Write};
    use std::os::fd::AsRawFd;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "machine-io-prefix-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn full_and_sampled_prefix_verification_and_gz_reader() {
        let dir = temp_dir("all");
        let p = dir.join("log.jsonl");
        let mut content = String::new();
        for i in 0..200 {
            content.push_str(&format!("{{\"i\":{i},\"pad\":\"{}\"}}\n", "a".repeat(100)));
        }
        fs::write(&p, &content).unwrap();
        let off = content.len() as u64;

        let f = File::open(&p).unwrap();
        let full = compute_file_prefix_fd(
            f.as_raw_fd(),
            off,
            PrefixOptions {
                require_newline: true,
                ..Default::default()
            },
            None,
        )
        .unwrap()
        .unwrap();
        assert!(matches!(full, PrefixProof::Full { .. }));
        assert!(
            verify_file_prefix_fd(f.as_raw_fd(), off, &full, true, true, None)
                .unwrap()
                .ok
        );

        let sampled = compute_file_prefix_fd(
            f.as_raw_fd(),
            off,
            PrefixOptions {
                max_full_prefix_bytes: 4096,
                window_bytes: 256,
                anchors: 8,
                require_newline: true,
            },
            None,
        )
        .unwrap()
        .unwrap();
        assert!(matches!(sampled, PrefixProof::Sampled { .. }));
        assert!(
            verify_file_prefix_fd(f.as_raw_fd(), off, &sampled, true, true, None)
                .unwrap()
                .ok
        );

        // Mutate 1 byte in place at offset 10 -> both proofs must fail.
        let mut rw = OpenOptions::new().read(true).write(true).open(&p).unwrap();
        rw.seek(SeekFrom::Start(10)).unwrap();
        rw.write_all(b"Z").unwrap();
        drop(rw);
        assert!(
            !verify_file_prefix_fd(f.as_raw_fd(), off, &full, true, true, None)
                .unwrap()
                .ok
        );
        assert!(
            !verify_file_prefix_fd(f.as_raw_fd(), off, &sampled, true, true, None)
                .unwrap()
                .ok
        );

        // Multi-member .gz streaming line reader with multi-byte UTF-8.
        let gz_path = dir.join("multi.jsonl.gz");
        let mut enc1 = GzEncoder::new(Vec::new(), Compression::fast());
        enc1.write_all("line-1-你好\nline-2\n".as_bytes()).unwrap();
        let mut bytes = enc1.finish().unwrap();
        let mut enc2 = GzEncoder::new(Vec::new(), Compression::fast());
        enc2.write_all("line-3-世界".as_bytes()).unwrap();
        bytes.extend(enc2.finish().unwrap());
        fs::write(&gz_path, &bytes).unwrap();

        let mut gz = GzLineReader::from_path(gz_path.to_str().unwrap(), MAX_LINE_BYTES).unwrap();
        let mut all_lines = Vec::new();
        loop {
            let b = gz.next_batch().unwrap();
            all_lines.extend(b.lines);
            if b.done {
                break;
            }
        }
        assert_eq!(all_lines, vec!["line-1-你好", "line-2", "line-3-世界"]);

        // `next_bytes` with small `max_line_bytes`, chunk boundaries, oversized lines, and inline hash.
        let bp = dir.join("bytes.jsonl");
        let raw_content = "ok-1\n".to_string()
            + &"X".repeat(80)
            + "\nok-2-你好\n"
            + &"Y".repeat(90)
            + "\ntail-no-nl";
        fs::write(&bp, &raw_content).unwrap();
        let bf = File::open(&bp).unwrap();
        let mut reader = FileLineReader::from_fd(
            bf.as_raw_fd(),
            FileLineReaderOptions {
                from_off: 0,
                size: raw_content.len() as u64,
                include_final: true,
                max_line_bytes: 32,
                batch_bytes: 1024,
                hash_prefix: true,
                ..Default::default()
            },
            None,
        )
        .unwrap();
        let mut got_bytes = Vec::new();
        let mut last_ended;
        loop {
            let b = reader.next_bytes().unwrap();
            got_bytes.extend_from_slice(&b.data);
            last_ended = b.ended_off;
            if b.done {
                break;
            }
        }
        let got_lines: Vec<&str> = std::str::from_utf8(&got_bytes).unwrap().lines().collect();
        assert_eq!(got_lines, vec!["ok-1", "ok-2-你好", "tail-no-nl"]);
        let expected_ended = raw_content.rfind('\n').unwrap() as u64 + 1;
        assert_eq!(last_ended, expected_ended);
        let expected_hash = hex::encode(Sha256::digest(
            &raw_content.as_bytes()[..expected_ended as usize],
        ));
        assert_eq!(
            reader.finish_hash_hex().as_deref(),
            Some(expected_hash.as_str())
        );

        // Multi-member .gz via `next_bytes`.
        let mut gz_b = GzLineReader::from_path(gz_path.to_str().unwrap(), MAX_LINE_BYTES).unwrap();
        let mut gz_raw = Vec::new();
        loop {
            let b = gz_b.next_bytes().unwrap();
            gz_raw.extend_from_slice(&b.data);
            if b.done {
                break;
            }
        }
        let gz_lines: Vec<&str> = std::str::from_utf8(&gz_raw).unwrap().lines().collect();
        assert_eq!(gz_lines, vec!["line-1-你好", "line-2", "line-3-世界"]);

        fs::remove_dir_all(&dir).unwrap();
    }
}
