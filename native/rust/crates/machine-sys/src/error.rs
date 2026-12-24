//! Structured OS error preserving POSIX errno, canonical code name, syscall,
//! and optional path so JS callers can reconstruct Node-compatible `SysError`s.

use std::fmt;

/// A POSIX system-call error carrying numeric errno, canonical POSIX error
/// code name (e.g. `ENOENT`, `ELOOP`, `ETIMEDOUT`), syscall name, and optional
/// path.
#[derive(Debug, Clone)]
pub struct SysError {
    /// Positive OS errno value (0 if synthesized on a non-POSIX platform).
    pub errno: i32,
    /// Canonical POSIX error code (e.g. `"ENOENT"`, `"ELOOP"`, `"ENOSYS"`).
    pub code: &'static str,
    /// Name of the failing system call or primitive.
    pub syscall: &'static str,
    /// Optional path associated with the error.
    pub path: Option<String>,
}

impl SysError {
    /// Constructs a `SysError` from a positive OS errno value.
    pub fn from_errno(errno: i32, syscall: &'static str, path: Option<&str>) -> Self {
        Self {
            errno,
            code: errno_code(errno),
            syscall,
            path: path.map(ToOwned::to_owned),
        }
    }

    /// Reads the calling thread's current OS errno via `std::io::Error::last_os_error`.
    pub fn last_os_error(syscall: &'static str, path: Option<&str>) -> Self {
        let e = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(fallback_eio());
        Self::from_errno(e, syscall, path)
    }

    /// Converts a `std::io::Error` into `SysError`.
    pub fn from_io(err: std::io::Error, syscall: &'static str, path: Option<&str>) -> Self {
        let e = err.raw_os_error().unwrap_or(fallback_eio());
        Self::from_errno(e, syscall, path)
    }

    /// Synthesizes a `SysError` with an explicit canonical POSIX code.
    pub fn with_code(code: &'static str, syscall: &'static str, path: Option<&str>) -> Self {
        Self {
            errno: code_to_errno(code),
            code,
            syscall,
            path: path.map(ToOwned::to_owned),
        }
    }

    /// Returns `ENOSYS` for POSIX-only APIs invoked on unsupported targets.
    pub fn unsupported(syscall: &'static str, path: Option<&str>) -> Self {
        Self::with_code("ENOSYS", syscall, path)
    }

    /// Returns `EINVAL`.
    pub fn invalid(syscall: &'static str, path: Option<&str>) -> Self {
        Self::with_code("EINVAL", syscall, path)
    }

    /// Returns `ECANCELED`.
    pub fn canceled(syscall: &'static str, path: Option<&str>) -> Self {
        Self::with_code("ECANCELED", syscall, path)
    }

    /// Returns `ETIMEDOUT`.
    pub fn timed_out(syscall: &'static str, path: Option<&str>) -> Self {
        Self::with_code("ETIMEDOUT", syscall, path)
    }

    /// Returns `EBUSY`.
    pub fn busy(syscall: &'static str, path: Option<&str>) -> Self {
        Self::with_code("EBUSY", syscall, path)
    }
}

impl fmt::Display for SysError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.path {
            Some(p) => write!(f, "{}: {} '{}'", self.code, self.syscall, p),
            None => write!(f, "{}: {}", self.code, self.syscall),
        }
    }
}

impl std::error::Error for SysError {}

#[cfg(unix)]
fn fallback_eio() -> i32 {
    libc::EIO
}

#[cfg(not(unix))]
fn fallback_eio() -> i32 {
    5
}

#[cfg(unix)]
#[allow(unreachable_patterns, clippy::match_overlapping_arm)]
pub(crate) fn errno_code(e: i32) -> &'static str {
    match e {
        libc::EPERM => "EPERM",
        libc::ENOENT => "ENOENT",
        libc::ESRCH => "ESRCH",
        libc::EINTR => "EINTR",
        libc::EIO => "EIO",
        libc::ENXIO => "ENXIO",
        libc::E2BIG => "E2BIG",
        libc::ENOEXEC => "ENOEXEC",
        libc::EBADF => "EBADF",
        libc::ECHILD => "ECHILD",
        libc::EAGAIN => "EAGAIN",
        #[allow(unreachable_patterns)]
        libc::EWOULDBLOCK => "EWOULDBLOCK",
        libc::ENOMEM => "ENOMEM",
        libc::EACCES => "EACCES",
        libc::EFAULT => "EFAULT",
        libc::EBUSY => "EBUSY",
        libc::EEXIST => "EEXIST",
        libc::EXDEV => "EXDEV",
        libc::ENODEV => "ENODEV",
        libc::ENOTDIR => "ENOTDIR",
        libc::EISDIR => "EISDIR",
        libc::EINVAL => "EINVAL",
        libc::ENFILE => "ENFILE",
        libc::EMFILE => "EMFILE",
        libc::ENOTTY => "ENOTTY",
        libc::ETXTBSY => "ETXTBSY",
        libc::EFBIG => "EFBIG",
        libc::ENOSPC => "ENOSPC",
        libc::ESPIPE => "ESPIPE",
        libc::EROFS => "EROFS",
        libc::EMLINK => "EMLINK",
        libc::EPIPE => "EPIPE",
        libc::ERANGE => "ERANGE",
        libc::ENAMETOOLONG => "ENAMETOOLONG",
        libc::ENOSYS => "ENOSYS",
        libc::ENOTEMPTY => "ENOTEMPTY",
        libc::ELOOP => "ELOOP",
        libc::EOPNOTSUPP => "EOPNOTSUPP",
        #[allow(unreachable_patterns)]
        libc::ENOTSUP => "ENOTSUP",
        libc::ETIMEDOUT => "ETIMEDOUT",
        libc::ECANCELED => "ECANCELED",
        libc::ESTALE => "ESTALE",
        libc::ENOTSOCK => "ENOTSOCK",
        libc::ENOPROTOOPT => "ENOPROTOOPT",
        libc::EPROTONOSUPPORT => "EPROTONOSUPPORT",
        _ => "EIO",
    }
}

#[cfg(not(unix))]
pub(crate) fn errno_code(e: i32) -> &'static str {
    match e {
        1 => "EPERM",
        2 => "ENOENT",
        5 => "EIO",
        9 => "EBADF",
        13 => "EACCES",
        16 => "EBUSY",
        17 => "EEXIST",
        18 => "EXDEV",
        20 => "ENOTDIR",
        21 => "EISDIR",
        22 => "EINVAL",
        38 => "ENOSYS",
        60 => "ETIMEDOUT",
        89 => "ECANCELED",
        _ => "EIO",
    }
}

#[cfg(unix)]
pub(crate) fn code_to_errno(code: &str) -> i32 {
    match code {
        "EPERM" => libc::EPERM,
        "ENOENT" => libc::ENOENT,
        "EINTR" => libc::EINTR,
        "EIO" => libc::EIO,
        "ENOEXEC" => libc::ENOEXEC,
        "EBADF" => libc::EBADF,
        "EAGAIN" => libc::EAGAIN,
        "EWOULDBLOCK" => libc::EWOULDBLOCK,
        "ENOMEM" => libc::ENOMEM,
        "EACCES" => libc::EACCES,
        "EBUSY" => libc::EBUSY,
        "EEXIST" => libc::EEXIST,
        "EXDEV" => libc::EXDEV,
        "ENOTDIR" => libc::ENOTDIR,
        "EISDIR" => libc::EISDIR,
        "EINVAL" => libc::EINVAL,
        "ENOSPC" => libc::ENOSPC,
        "EROFS" => libc::EROFS,
        "ENAMETOOLONG" => libc::ENAMETOOLONG,
        "ENOSYS" => libc::ENOSYS,
        "ENOTEMPTY" => libc::ENOTEMPTY,
        "ELOOP" => libc::ELOOP,
        "EOPNOTSUPP" => libc::EOPNOTSUPP,
        "ENOTSUP" => libc::ENOTSUP,
        "ETIMEDOUT" => libc::ETIMEDOUT,
        "ECANCELED" => libc::ECANCELED,
        _ => libc::EIO,
    }
}

#[cfg(not(unix))]
pub(crate) fn code_to_errno(code: &str) -> i32 {
    match code {
        "EPERM" => 1,
        "ENOENT" => 2,
        "EIO" => 5,
        "EBADF" => 9,
        "EACCES" => 13,
        "EBUSY" => 16,
        "EEXIST" => 17,
        "EXDEV" => 18,
        "ENOTDIR" => 20,
        "EISDIR" => 21,
        "EINVAL" => 22,
        "ENOSYS" => 38,
        "ETIMEDOUT" => 60,
        "ECANCELED" => 89,
        _ => 5,
    }
}
