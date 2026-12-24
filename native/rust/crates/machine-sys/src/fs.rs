//! Symlink-safe filesystem primitives, directory-relative operations, advisory
//! locks (`flock`), and watchable-filesystem detection (`statfs`).

use crate::error::SysError;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

/// Returns a demand-paged OS thread stack size at least `min_bytes` and at
/// least `PTHREAD_STACK_MIN` (rounded up to a multiple of the OS page size),
/// leaving ample headroom for static TLS and kernel structs on glibc 2.17,
/// musl, and macOS.
pub fn safe_stack_size(min_bytes: usize) -> usize {
    #[cfg(unix)]
    {
        let min_pthread = unsafe { libc::sysconf(libc::_SC_THREAD_STACK_MIN) };
        let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        let page = if page > 0 { page as usize } else { 4096 };
        let floor = if min_pthread > 0 {
            min_bytes.max(min_pthread as usize)
        } else {
            min_bytes
        };
        let rem = floor % page;
        if rem == 0 {
            floor
        } else {
            floor.saturating_add(page - rem)
        }
    }
    #[cfg(not(unix))]
    {
        min_bytes
    }
}

/// Linux `statfs.f_type` magic values for network and FUSE filesystems whose
/// remote modifications raise no local inotify events.
pub const LINUX_NETWORK_FS_MAGICS: &[u32] = &[
    0x6969,     // NFS
    0x517b,     // SMB
    0xff534d42, // CIFS
    0xfe534d42, // SMB2
    0x65735546, // FUSE
    0x01021997, // 9P
    0x00c36400, // Ceph
    0x5346414f, // AFS
    0x6b414653, // kAFS
    0x0bd00bd0, // Lustre
    0x47504653, // GPFS
    0x73757245, // Coda
];

/// macOS `statfs.f_fstypename` values whose remote modifications raise no local
/// FSEvents.
#[cfg(target_os = "macos")]
const DARWIN_UNWATCHED_FS: &[&str] = &[
    "nfs", "smbfs", "afpfs", "webdav", "cifs", "osxfuse", "macfuse", "fusefs", "sshfs",
];

/// Result of [`open_no_links`].
#[derive(Debug, Clone, Copy)]
pub struct OpenNoLinksResult {
    /// Opened raw file descriptor (caller takes ownership).
    pub fd: i32,
    /// `true` when the kernel enforced link refusal across all path components
    /// (`openat2(RESOLVE_NO_SYMLINKS)` on Linux or `O_NOFOLLOW_ANY` on macOS).
    pub refused_everywhere: bool,
}

#[cfg(unix)]
fn to_cstring(s: &str, syscall: &'static str) -> Result<std::ffi::CString, SysError> {
    std::ffi::CString::new(s).map_err(|_| SysError::invalid(syscall, Some(s)))
}

#[cfg(target_os = "linux")]
#[repr(C)]
struct OpenHow {
    flags: u64,
    mode: u64,
    resolve: u64,
}

#[cfg(target_os = "linux")]
const RESOLVE_NO_SYMLINKS: u64 = 0x04;
#[cfg(target_os = "linux")]
const RENAME_NOREPLACE: libc::c_uint = 1;

/// Opens `path` with OS `flags` and `mode`, refusing symbolic links anywhere
/// along the path where the kernel supports it:
/// - Linux 5.6+: `openat2(AT_FDCWD, path, RESOLVE_NO_SYMLINKS | O_CLOEXEC)`
///   with automatic fallback on `ENOSYS` / `EPERM` (pre-5.6 or seccomp).
/// - macOS 11+: `open(path, (flags & !O_NOFOLLOW) | O_NOFOLLOW_ANY | O_CLOEXEC)`
///   with automatic fallback on `EINVAL` (older macOS).
#[cfg(target_os = "linux")]
pub fn open_no_links(path: &str, flags: i32, mode: u32) -> Result<OpenNoLinksResult, SysError> {
    let c_path = to_cstring(path, "openat2")?;
    let effective_flags = (flags as u32 as u64) | (libc::O_CLOEXEC as u32 as u64);
    let create_mode = if (flags & libc::O_CREAT) != 0 {
        (mode & 0o7777) as u64
    } else {
        0
    };
    let how = OpenHow {
        flags: effective_flags,
        mode: create_mode,
        resolve: RESOLVE_NO_SYMLINKS,
    };

    loop {
        let fd = unsafe {
            libc::syscall(
                libc::SYS_openat2,
                libc::AT_FDCWD as libc::c_long,
                c_path.as_ptr(),
                &how as *const OpenHow,
                std::mem::size_of::<OpenHow>() as libc::size_t,
            )
        };
        if fd >= 0 {
            return Ok(OpenNoLinksResult {
                fd: fd as i32,
                refused_everywhere: true,
            });
        }
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        if err == libc::EINTR {
            continue;
        }
        if err == libc::ENOSYS || err == libc::EPERM {
            // Missing syscall (<5.6) or seccomp filter: retry plain open(2).
            // A real EPERM fails open(2) with EPERM too.
            loop {
                let plain = unsafe {
                    libc::open(
                        c_path.as_ptr(),
                        flags | libc::O_CLOEXEC,
                        (mode & 0o7777) as libc::c_uint,
                    )
                };
                if plain >= 0 {
                    return Ok(OpenNoLinksResult {
                        fd: plain,
                        refused_everywhere: false,
                    });
                }
                let e2 = std::io::Error::last_os_error()
                    .raw_os_error()
                    .unwrap_or(libc::EIO);
                if e2 != libc::EINTR {
                    return Err(SysError::from_errno(e2, "open", Some(path)));
                }
            }
        }
        return Err(SysError::from_errno(err, "openat2", Some(path)));
    }
}

#[cfg(target_os = "macos")]
pub fn open_no_links(path: &str, flags: i32, mode: u32) -> Result<OpenNoLinksResult, SysError> {
    let c_path = to_cstring(path, "open")?;
    // macOS refuses O_NOFOLLOW beside O_NOFOLLOW_ANY with EINVAL.
    let guarded = (flags & !libc::O_NOFOLLOW) | libc::O_NOFOLLOW_ANY | libc::O_CLOEXEC;
    loop {
        let fd = unsafe { libc::open(c_path.as_ptr(), guarded, (mode & 0o7777) as libc::c_uint) };
        if fd >= 0 {
            return Ok(OpenNoLinksResult {
                fd,
                refused_everywhere: true,
            });
        }
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        if err == libc::EINTR {
            continue;
        }
        if err == libc::EINVAL {
            loop {
                let plain = unsafe {
                    libc::open(
                        c_path.as_ptr(),
                        flags | libc::O_CLOEXEC,
                        (mode & 0o7777) as libc::c_uint,
                    )
                };
                if plain >= 0 {
                    return Ok(OpenNoLinksResult {
                        fd: plain,
                        refused_everywhere: false,
                    });
                }
                let e2 = std::io::Error::last_os_error()
                    .raw_os_error()
                    .unwrap_or(libc::EIO);
                if e2 != libc::EINTR {
                    return Err(SysError::from_errno(e2, "open", Some(path)));
                }
            }
        }
        return Err(SysError::from_errno(err, "open", Some(path)));
    }
}

#[cfg(all(unix, not(target_os = "linux"), not(target_os = "macos")))]
pub fn open_no_links(path: &str, flags: i32, mode: u32) -> Result<OpenNoLinksResult, SysError> {
    let c_path = to_cstring(path, "open")?;
    loop {
        let fd = unsafe {
            libc::open(
                c_path.as_ptr(),
                flags | libc::O_CLOEXEC,
                (mode & 0o7777) as libc::c_uint,
            )
        };
        if fd >= 0 {
            return Ok(OpenNoLinksResult {
                fd,
                refused_everywhere: false,
            });
        }
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        if err != libc::EINTR {
            return Err(SysError::from_errno(err, "open", Some(path)));
        }
    }
}

#[cfg(not(unix))]
pub fn open_no_links(path: &str, _flags: i32, _mode: u32) -> Result<OpenNoLinksResult, SysError> {
    Err(SysError::unsupported("open", Some(path)))
}

/// Opens child directory `name` relative to open parent directory descriptor
/// `dir_fd`, never following symbolic links (`O_RDONLY | O_DIRECTORY |
/// O_NOFOLLOW | O_CLOEXEC`).
#[cfg(unix)]
pub fn open_dir_at(dir_fd: i32, dir_path: &str, name: &str) -> Result<i32, SysError> {
    if dir_fd < 0 {
        return Err(SysError::from_errno(libc::EBADF, "openat", Some(name)));
    }
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\0') {
        return Err(SysError::invalid("openat", Some(name)));
    }
    let c_name = to_cstring(name, "openat")?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    loop {
        let fd = unsafe { libc::openat(dir_fd, c_name.as_ptr(), flags, 0 as libc::c_uint) };
        if fd >= 0 {
            return Ok(fd);
        }
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        if err != libc::EINTR {
            let full = join_posix(dir_path, name);
            return Err(SysError::from_errno(err, "openat", Some(&full)));
        }
    }
}

#[cfg(not(unix))]
pub fn open_dir_at(_dir_fd: i32, dir_path: &str, name: &str) -> Result<i32, SysError> {
    let full = join_posix(dir_path, name);
    Err(SysError::unsupported("openat", Some(&full)))
}

/// Removes entry `name` relative to open directory descriptor `dir_fd`.
#[cfg(unix)]
pub fn unlink_at(
    dir_fd: i32,
    name: &str,
    remove_dir: bool,
    err_path: Option<&str>,
) -> Result<(), SysError> {
    if dir_fd < 0 {
        return Err(SysError::from_errno(
            libc::EBADF,
            "unlinkat",
            err_path.or(Some(name)),
        ));
    }
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\0') {
        return Err(SysError::invalid("unlinkat", err_path.or(Some(name))));
    }
    let c_name = to_cstring(name, "unlinkat")?;
    let flags = if remove_dir { libc::AT_REMOVEDIR } else { 0 };
    if unsafe { libc::unlinkat(dir_fd, c_name.as_ptr(), flags) } == 0 {
        return Ok(());
    }
    Err(SysError::last_os_error("unlinkat", err_path.or(Some(name))))
}

#[cfg(not(unix))]
pub fn unlink_at(
    _dir_fd: i32,
    name: &str,
    _remove_dir: bool,
    err_path: Option<&str>,
) -> Result<(), SysError> {
    Err(SysError::unsupported("unlinkat", err_path.or(Some(name))))
}

/// Renames `from` to `to`, failing with `EEXIST` when `to` already exists.
/// Uses `renameat2(RENAME_NOREPLACE)` on Linux and `renamex_np(RENAME_EXCL)` on
/// macOS, falling back to `lstat(to)` + `rename` on filesystems/kernels that
/// return `ENOTSUP` / `EOPNOTSUPP` / `EINVAL` / `ENOSYS`.
#[cfg(unix)]
pub fn rename_no_replace(from: &str, to: &str) -> Result<(), SysError> {
    let c_from = to_cstring(from, "rename")?;
    let c_to = to_cstring(to, "rename")?;

    #[cfg(target_os = "linux")]
    {
        let rc = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD as libc::c_long,
                c_from.as_ptr(),
                libc::AT_FDCWD as libc::c_long,
                c_to.as_ptr(),
                RENAME_NOREPLACE as libc::c_long,
            )
        };
        if rc == 0 {
            return Ok(());
        }
        let e = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        #[allow(unreachable_patterns)]
        if !matches!(
            e,
            libc::EINVAL | libc::ENOSYS | libc::ENOTSUP | libc::EOPNOTSUPP
        ) {
            return Err(SysError::from_errno(e, "rename", Some(to)));
        }
    }

    #[cfg(target_os = "macos")]
    {
        let rc = unsafe { libc::renamex_np(c_from.as_ptr(), c_to.as_ptr(), libc::RENAME_EXCL) };
        if rc == 0 {
            return Ok(());
        }
        let e = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        #[allow(unreachable_patterns)]
        if !matches!(
            e,
            libc::ENOTSUP | libc::EOPNOTSUPP | libc::EINVAL | libc::ENOSYS
        ) {
            return Err(SysError::from_errno(e, "rename", Some(to)));
        }
    }

    rename_checked(&c_from, &c_to, to)
}

#[cfg(unix)]
fn rename_checked(
    c_from: &std::ffi::CStr,
    c_to: &std::ffi::CStr,
    to_display: &str,
) -> Result<(), SysError> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::lstat(c_to.as_ptr(), &mut st) } == 0 {
        return Err(SysError::from_errno(
            libc::EEXIST,
            "rename",
            Some(to_display),
        ));
    }
    let e = std::io::Error::last_os_error()
        .raw_os_error()
        .unwrap_or(libc::EIO);
    if e != libc::ENOENT {
        return Err(SysError::from_errno(e, "rename", Some(to_display)));
    }
    if unsafe { libc::rename(c_from.as_ptr(), c_to.as_ptr()) } == 0 {
        return Ok(());
    }
    Err(SysError::last_os_error("rename", Some(to_display)))
}

#[cfg(not(unix))]
pub fn rename_no_replace(_from: &str, to: &str) -> Result<(), SysError> {
    Err(SysError::unsupported("rename", Some(to)))
}

/// Acquires an advisory `flock(2)` lock on `fd` (non-blocking when
/// `nonblocking` is true). Returns `Ok(true)` if acquired, `Ok(false)` on
/// `EWOULDBLOCK` / `EAGAIN`.
#[cfg(unix)]
pub fn flock_fd(fd: i32, shared: bool, nonblocking: bool) -> Result<bool, SysError> {
    use rustix::fd::BorrowedFd;
    use rustix::fs::{flock, FlockOperation};

    if fd < 0 {
        return Err(SysError::from_errno(libc::EBADF, "flock", None));
    }
    let op = match (shared, nonblocking) {
        (true, true) => FlockOperation::NonBlockingLockShared,
        (true, false) => FlockOperation::LockShared,
        (false, true) => FlockOperation::NonBlockingLockExclusive,
        (false, false) => FlockOperation::LockExclusive,
    };
    let borrowed = unsafe { BorrowedFd::borrow_raw(fd) };
    loop {
        match flock(borrowed, op) {
            Ok(()) => return Ok(true),
            Err(e) if e == rustix::io::Errno::INTR => continue,
            Err(e) if e == rustix::io::Errno::WOULDBLOCK || e == rustix::io::Errno::AGAIN => {
                return Ok(false);
            }
            Err(e) => return Err(SysError::from_errno(e.raw_os_error(), "flock", None)),
        }
    }
}

#[cfg(not(unix))]
pub fn flock_fd(_fd: i32, _shared: bool, _nonblocking: bool) -> Result<bool, SysError> {
    Err(SysError::unsupported("flock", None))
}

/// Releases an advisory `flock(2)` lock on `fd`.
#[cfg(unix)]
pub fn funlock_fd(fd: i32) -> Result<(), SysError> {
    use rustix::fd::BorrowedFd;
    use rustix::fs::{flock, FlockOperation};

    if fd < 0 {
        return Err(SysError::from_errno(libc::EBADF, "flock", None));
    }
    let borrowed = unsafe { BorrowedFd::borrow_raw(fd) };
    match flock(borrowed, FlockOperation::Unlock) {
        Ok(()) => Ok(()),
        Err(e) => Err(SysError::from_errno(e.raw_os_error(), "flock", None)),
    }
}

#[cfg(not(unix))]
pub fn funlock_fd(_fd: i32) -> Result<(), SysError> {
    Err(SysError::unsupported("flock", None))
}

/// Checks whether `path` resides on a local filesystem that supports OS file
/// watches (not a network mount or FUSE). Missing paths (`ENOENT` / `ENOTDIR`)
/// return `Ok(true)` so directory watchers can retry waiting for their creation.
#[cfg(target_os = "linux")]
pub fn is_watchable_fs(path: &str) -> Result<bool, SysError> {
    let c_path = to_cstring(path, "statfs")?;
    let mut st: libc::statfs = unsafe { std::mem::zeroed() };
    loop {
        if unsafe { libc::statfs(c_path.as_ptr(), &mut st) } == 0 {
            let fs_type = st.f_type as u32;
            return Ok(!LINUX_NETWORK_FS_MAGICS.contains(&fs_type));
        }
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        if err == libc::EINTR {
            continue;
        }
        if err == libc::ENOENT || err == libc::ENOTDIR {
            return Ok(true);
        }
        return Err(SysError::from_errno(err, "statfs", Some(path)));
    }
}

#[cfg(target_os = "macos")]
pub fn is_watchable_fs(path: &str) -> Result<bool, SysError> {
    let c_path = to_cstring(path, "statfs")?;
    let mut st: libc::statfs = unsafe { std::mem::zeroed() };
    loop {
        if unsafe { libc::statfs(c_path.as_ptr(), &mut st) } == 0 {
            if (st.f_flags & (libc::MNT_LOCAL as u32)) == 0 {
                return Ok(false);
            }
            let bytes: &[u8] = unsafe {
                std::slice::from_raw_parts(
                    st.f_fstypename.as_ptr().cast::<u8>(),
                    st.f_fstypename.len(),
                )
            };
            let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
            let name = String::from_utf8_lossy(&bytes[..end]).to_ascii_lowercase();
            return Ok(!DARWIN_UNWATCHED_FS.contains(&name.as_str()));
        }
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        if err == libc::EINTR {
            continue;
        }
        if err == libc::ENOENT || err == libc::ENOTDIR {
            return Ok(true);
        }
        return Err(SysError::from_errno(err, "statfs", Some(path)));
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn is_watchable_fs(_path: &str) -> Result<bool, SysError> {
    Ok(true)
}

/// Alias matching existing macOS helper semantics: returns `true` on non-macOS,
/// otherwise delegates to [`is_watchable_fs`], returning `false` on error.
pub fn darwin_is_watchable_fs(path: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        is_watchable_fs(path).unwrap_or(false)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        true
    }
}

const MAX_INFLIGHT_STATFS_PROBES: usize = 16;
static INFLIGHT_STATFS_PROBES: AtomicUsize = AtomicUsize::new(0);

/// Runs [`is_watchable_fs`] on an isolated bounded thread with `timeout`
/// so a hung network mount returns `false` instead of stalling the caller or
/// spawning unbounded threads.
pub async fn is_watchable_fs_async(path: String, timeout: Duration) -> bool {
    if INFLIGHT_STATFS_PROBES
        .try_update(Ordering::AcqRel, Ordering::Acquire, |n| {
            (n < MAX_INFLIGHT_STATFS_PROBES).then_some(n + 1)
        })
        .is_err()
    {
        return false;
    }
    struct ProbeGuard;
    impl Drop for ProbeGuard {
        fn drop(&mut self) {
            INFLIGHT_STATFS_PROBES.fetch_sub(1, Ordering::AcqRel);
        }
    }
    let guard = ProbeGuard;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let spawned = std::thread::Builder::new()
        .name("statfs-probe".to_string())
        .stack_size(safe_stack_size(256 * 1024))
        .spawn(move || {
            let _guard = guard;
            let res = is_watchable_fs(&path).unwrap_or(false);
            let _ = tx.send(res);
        });
    if spawned.is_err() {
        return false;
    }
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(watchable)) => watchable,
        _ => false,
    }
}

fn join_posix(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_string()
    } else if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs::{self, File};
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::symlink;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "machine-sys-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    #[test]
    fn open_no_links_and_dir_ops() {
        let root = temp_dir("fs");
        let real = root.join("real");
        fs::create_dir(&real).unwrap();
        fs::write(real.join("f"), b"ok").unwrap();
        symlink(&real, root.join("link")).unwrap();
        symlink(real.join("f"), root.join("flink")).unwrap();

        let opened = open_no_links(real.join("f").to_str().unwrap(), libc::O_RDONLY, 0).unwrap();
        unsafe { libc::close(opened.fd) };

        let err = open_no_links(
            root.join("flink").to_str().unwrap(),
            libc::O_RDONLY | libc::O_NOFOLLOW,
            0,
        )
        .unwrap_err();
        assert_eq!(err.code, "ELOOP");

        if opened.refused_everywhere {
            let err2 = open_no_links(root.join("link/f").to_str().unwrap(), libc::O_RDONLY, 0)
                .unwrap_err();
            assert_eq!(err2.code, "ELOOP");
        }

        let dir_fd = open_no_links(
            root.to_str().unwrap(),
            libc::O_RDONLY | libc::O_DIRECTORY,
            0,
        )
        .unwrap()
        .fd;
        assert_eq!(
            open_dir_at(-1, root.to_str().unwrap(), "real")
                .unwrap_err()
                .code,
            "EBADF"
        );
        assert_eq!(
            unlink_at(-1, "real", false, None).unwrap_err().code,
            "EBADF"
        );
        assert_eq!(
            unlink_at(dir_fd, "..", false, None).unwrap_err().code,
            "EINVAL"
        );
        assert_eq!(
            unlink_at(dir_fd, "real/f", false, None).unwrap_err().code,
            "EINVAL"
        );
        assert!(open_dir_at(dir_fd, root.to_str().unwrap(), "link").is_err());
        let sub_fd = open_dir_at(dir_fd, root.to_str().unwrap(), "real").unwrap();
        unlink_at(sub_fd, "f", false, None).unwrap();
        unsafe { libc::close(sub_fd) };
        unlink_at(dir_fd, "real", true, None).unwrap();
        unsafe { libc::close(dir_fd) };

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rename_no_replace_and_flock() {
        let root = temp_dir("rename");
        let a = root.join("a");
        let b = root.join("b");
        let c = root.join("c");
        fs::write(&a, b"a").unwrap();
        fs::write(&b, b"b").unwrap();

        let err = rename_no_replace(a.to_str().unwrap(), b.to_str().unwrap()).unwrap_err();
        assert_eq!(err.code, "EEXIST");
        rename_no_replace(a.to_str().unwrap(), c.to_str().unwrap()).unwrap();
        assert!(!a.exists());
        assert_eq!(fs::read(&c).unwrap(), b"a");

        let f1 = File::open(&c).unwrap();
        let f2 = File::open(&c).unwrap();
        assert!(flock_fd(f1.as_raw_fd(), false, true).unwrap());
        assert!(!flock_fd(f2.as_raw_fd(), false, true).unwrap());
        funlock_fd(f1.as_raw_fd()).unwrap();
        assert!(flock_fd(f2.as_raw_fd(), false, true).unwrap());
        funlock_fd(f2.as_raw_fd()).unwrap();

        assert!(is_watchable_fs(root.to_str().unwrap()).unwrap());
        assert!(is_watchable_fs(root.join("missing").to_str().unwrap()).unwrap());

        fs::remove_dir_all(&root).unwrap();
    }
}
