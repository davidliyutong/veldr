//! Dirfd-safe async directory tree removal, copying, and non-replacing move.
//!
//! Removals and directory copies open each directory and child relative to its
//! parent with `O_NOFOLLOW` so a symlink swapped in concurrently can never
//! redirect operations outside the target tree. Copies and removals check their
//! cancellation flag before every entry and every 1 MiB chunk.

use machine_sys::{rename_no_replace, SysError};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// Outcome of [`copy_tree`], indicating whether `dst` was created so callers
/// can clean up partial copies on error without deleting pre-existing targets.
#[derive(Debug)]
pub struct CopyTreeOutcome {
    pub made: bool,
    pub error: Option<SysError>,
}

#[cfg(unix)]
const COPY_CHUNK_BYTES: usize = 1 << 20;
/// Maximum open parent dirfds cached on the iterative removal stack so deep
/// trees (>256 levels on macOS) never hit `EMFILE`.
#[cfg(unix)]
const MAX_CACHED_DIRFDS: usize = 64;

fn check_cancel(cancel: &AtomicBool, syscall: &'static str, path: &str) -> Result<(), SysError> {
    if cancel.load(Ordering::Acquire) {
        Err(SysError::canceled(syscall, Some(path)))
    } else {
        Ok(())
    }
}

#[cfg(unix)]
struct FdGuard(i32);

#[cfg(unix)]
impl Drop for FdGuard {
    fn drop(&mut self) {
        if self.0 >= 0 {
            unsafe { libc::close(self.0) };
            self.0 = -1;
        }
    }
}

#[cfg(unix)]
impl FdGuard {
    /// Closes the fd, telling its error: a network file system or a quota may
    /// refuse the data only now. Never tried again, as the fd is gone either
    /// way.
    fn close(mut self) -> std::io::Result<()> {
        let fd = std::mem::replace(&mut self.0, -1);
        if unsafe { libc::close(fd) } == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
}

/// When a copied file counts as written.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Commit {
    /// Once its close succeeded.
    Closed,
    /// Once it is on its device too: its source is removed next.
    Synced,
}

#[cfg(unix)]
fn commit_file(out: FdGuard, commit: Commit, display: &str) -> Result<(), SysError> {
    if commit == Commit::Synced {
        while unsafe { libc::fsync(out.0) } != 0 {
            match get_errno() {
                libc::EINTR => continue,
                // A file system with no fsync.
                libc::EINVAL | libc::ENOTSUP => break,
                e => return Err(SysError::from_errno(e, "fsync", Some(display))),
            }
        }
    }
    out.close()
        .map_err(|e| SysError::from_io(e, "close", Some(display)))
}

#[cfg(unix)]
struct DirGuard(*mut libc::DIR);

#[cfg(unix)]
impl Drop for DirGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { libc::closedir(self.0) };
            self.0 = std::ptr::null_mut();
        }
    }
}

#[cfg(unix)]
fn join_posix(parent: &str, name: &str) -> String {
    if parent == "/" {
        format!("/{name}")
    } else {
        format!("{parent}/{name}")
    }
}

#[cfg(unix)]
fn join_display(parent: &str, name: &std::ffi::CStr) -> String {
    let lossy = String::from_utf8_lossy(name.to_bytes());
    join_posix(parent, &lossy)
}

#[cfg(unix)]
fn get_errno() -> libc::c_int {
    std::io::Error::last_os_error().raw_os_error().unwrap_or(0)
}

#[cfg(unix)]
fn valid_entry_cstr(name: &std::ffi::CStr) -> bool {
    let b = name.to_bytes();
    !b.is_empty() && b != b"." && b != b".." && !b.contains(&b'/')
}

#[cfg(unix)]
fn open_dir_at_cstr(dir_fd: i32, name: &std::ffi::CStr, display: &str) -> Result<i32, SysError> {
    if dir_fd < 0 {
        return Err(SysError::from_errno(libc::EBADF, "openat", Some(display)));
    }
    if !valid_entry_cstr(name) {
        return Err(SysError::invalid("openat", Some(display)));
    }
    let fd = unsafe {
        libc::openat(
            dir_fd,
            name.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0 as libc::c_uint,
        )
    };
    if fd < 0 {
        return Err(SysError::last_os_error("openat", Some(display)));
    }
    Ok(fd)
}

#[cfg(unix)]
fn unlink_at_cstr(
    dir_fd: i32,
    name: &std::ffi::CStr,
    is_dir: bool,
    display: &str,
) -> Result<(), SysError> {
    if dir_fd < 0 {
        return Err(SysError::from_errno(libc::EBADF, "unlinkat", Some(display)));
    }
    if !valid_entry_cstr(name) {
        return Err(SysError::invalid("unlinkat", Some(display)));
    }
    let flags = if is_dir { libc::AT_REMOVEDIR } else { 0 };
    if unsafe { libc::unlinkat(dir_fd, name.as_ptr(), flags) } != 0 {
        return Err(SysError::last_os_error("unlinkat", Some(display)));
    }
    Ok(())
}

/// Removes `path` and (if a directory) everything beneath it without following
/// any symbolic link below `path`'s parent directory.
pub async fn remove_tree(path: String, cancel: Arc<AtomicBool>) -> Result<(), SysError> {
    check_cancel(&cancel, "removeTree", &path)?;
    tokio::task::spawn_blocking(move || remove_tree_sync(&path, &cancel))
        .await
        .map_err(|_| SysError::with_code("EIO", "removeTree", None))?
}

#[cfg(unix)]
fn remove_tree_sync(path: &str, cancel: &AtomicBool) -> Result<(), SysError> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    check_cancel(cancel, "removeTree", path)?;
    let p = Path::new(path);
    let parent_raw = match p.parent() {
        Some(par) if !par.as_os_str().is_empty() => par,
        _ => Path::new("."),
    };
    let base_os = p
        .file_name()
        .ok_or_else(|| SysError::invalid("removeTree", Some(path)))?;
    let c_base = CString::new(base_os.as_bytes())
        .map_err(|_| SysError::invalid("removeTree", Some(path)))?;
    let real_parent = std::fs::canonicalize(parent_raw)
        .map_err(|e| SysError::from_io(e, "realpath", parent_raw.to_str()))?;
    let parent_display = real_parent.to_string_lossy().into_owned();
    let c_parent = CString::new(real_parent.as_os_str().as_bytes())
        .map_err(|_| SysError::invalid("removeTree", Some(path)))?;
    let parent_fd = unsafe {
        libc::open(
            c_parent.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            0 as libc::c_uint,
        )
    };
    if parent_fd < 0 {
        return Err(SysError::last_os_error("open", Some(&parent_display)));
    }
    let _guard = FdGuard(parent_fd);
    remove_at_iterative(parent_fd, &parent_display, &c_base, cancel)
}

#[cfg(unix)]
struct RemoveFrame {
    name: std::ffi::CString,
    full_path: String,
    cached_fd: Option<i32>,
    children: Vec<std::ffi::CString>,
    listed: bool,
    retries: u8,
}

#[cfg(unix)]
impl Drop for RemoveFrame {
    fn drop(&mut self) {
        if let Some(fd) = self.cached_fd.take() {
            if fd >= 0 {
                unsafe { libc::close(fd) };
            }
        }
    }
}

/// Resolves a dirfd for `stack[target_idx]` (or `parent_fd` when `target_idx`
/// is `None`), walking step-by-step via `open_dir_at_cstr` from the nearest
/// cached ancestor so deep trees never exceed `MAX_CACHED_DIRFDS + 2` open
/// descriptors.
#[cfg(unix)]
fn acquire_frame_fd(
    parent_fd: i32,
    stack: &[RemoveFrame],
    target_idx: Option<usize>,
) -> Result<(i32, Option<FdGuard>), SysError> {
    let Some(idx) = target_idx else {
        return Ok((parent_fd, None));
    };
    if let Some(fd) = stack[idx].cached_fd {
        return Ok((fd, None));
    }
    let mut start_fd = parent_fd;
    let mut start_i = 0usize;
    for i in (0..idx).rev() {
        if let Some(fd) = stack[i].cached_fd {
            start_fd = fd;
            start_i = i + 1;
            break;
        }
    }
    let mut cur_fd = start_fd;
    let mut cur_owned: Option<FdGuard> = None;
    for frame in &stack[start_i..=idx] {
        let next_fd = open_dir_at_cstr(cur_fd, &frame.name, &frame.full_path)?;
        cur_owned = Some(FdGuard(next_fd));
        cur_fd = next_fd;
    }
    Ok((cur_fd, cur_owned))
}

#[cfg(unix)]
fn list_dir_entries(fd: i32, full_path: &str) -> Result<Vec<std::ffi::CString>, SysError> {
    use std::ffi::CStr;

    let dup_fd = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
    if dup_fd < 0 {
        return Err(SysError::last_os_error("fcntl", Some(full_path)));
    }
    let dir_ptr = unsafe { libc::fdopendir(dup_fd) };
    if dir_ptr.is_null() {
        let err = SysError::last_os_error("fdopendir", Some(full_path));
        unsafe { libc::close(dup_fd) };
        return Err(err);
    }
    let _dir_guard = DirGuard(dir_ptr);
    let mut names = Vec::new();
    loop {
        crate::clear_errno();
        let ent = unsafe { libc::readdir(dir_ptr) };
        if ent.is_null() {
            let err = get_errno();
            if err != 0 {
                return Err(SysError::from_errno(err, "readdir", Some(full_path)));
            }
            break;
        }
        let c_name = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()) };
        let bytes = c_name.to_bytes();
        if bytes.is_empty() || bytes == b"." || bytes == b".." || bytes.contains(&b'/') {
            continue;
        }
        names.push(c_name.to_owned());
    }
    Ok(names)
}

#[cfg(unix)]
fn remove_at_iterative(
    parent_fd: i32,
    parent_path: &str,
    base: &std::ffi::CStr,
    cancel: &AtomicBool,
) -> Result<(), SysError> {
    check_cancel(cancel, "removeTree", parent_path)?;
    let root_full = join_display(parent_path, base);

    let root_unlink_err = match unlink_at_cstr(parent_fd, base, false, &root_full) {
        Ok(()) => return Ok(()),
        Err(e) => {
            if e.code == "ENOENT" {
                return Ok(());
            }
            if !matches!(e.code, "EISDIR" | "EPERM" | "EACCES") {
                return Err(e);
            }
            e
        }
    };

    let root_fd = match open_dir_at_cstr(parent_fd, base, &root_full) {
        Ok(fd) => fd,
        Err(e) => {
            if e.code == "ENOENT" {
                return Ok(());
            }
            if e.code == "ENOTDIR" || e.code == "ELOOP" {
                return Err(root_unlink_err);
            }
            return Err(e);
        }
    };

    let mut stack = vec![RemoveFrame {
        name: base.to_owned(),
        full_path: root_full,
        cached_fd: Some(root_fd),
        children: Vec::new(),
        listed: false,
        retries: 0,
    }];

    while let Some(top_idx) = stack.len().checked_sub(1) {
        check_cancel(cancel, "removeTree", &stack[top_idx].full_path)?;

        if !stack[top_idx].listed {
            let (dir_fd, _fd_guard) = match acquire_frame_fd(parent_fd, &stack, Some(top_idx)) {
                Ok(pair) => pair,
                Err(e) if e.code == "ENOENT" => {
                    stack.pop();
                    continue;
                }
                Err(e) => return Err(e),
            };
            let names = list_dir_entries(dir_fd, &stack[top_idx].full_path)?;
            stack[top_idx].children = names;
            stack[top_idx].listed = true;
        }

        if let Some(child) = stack[top_idx].children.pop() {
            let child_full = join_display(&stack[top_idx].full_path, &child);
            let (dir_fd, _fd_guard) = match acquire_frame_fd(parent_fd, &stack, Some(top_idx)) {
                Ok(pair) => pair,
                Err(e) if e.code == "ENOENT" => {
                    stack.pop();
                    continue;
                }
                Err(e) => return Err(e),
            };
            let unlink_err = match unlink_at_cstr(dir_fd, &child, false, &child_full) {
                Ok(()) => continue,
                Err(e) => {
                    if e.code == "ENOENT" {
                        continue;
                    }
                    if !matches!(e.code, "EISDIR" | "EPERM" | "EACCES") {
                        return Err(e);
                    }
                    e
                }
            };

            let child_fd = match open_dir_at_cstr(dir_fd, &child, &child_full) {
                Ok(fd) => fd,
                Err(e) => {
                    if e.code == "ENOENT" {
                        continue;
                    }
                    if e.code == "ENOTDIR" || e.code == "ELOOP" {
                        return Err(unlink_err);
                    }
                    return Err(e);
                }
            };
            drop(_fd_guard);
            let cached_fd = if stack.len() < MAX_CACHED_DIRFDS {
                Some(child_fd)
            } else {
                unsafe { libc::close(child_fd) };
                None
            };
            stack.push(RemoveFrame {
                name: child,
                full_path: child_full,
                cached_fd,
                children: Vec::new(),
                listed: false,
                retries: 0,
            });
            continue;
        }

        // All listed children removed: release this frame's cached fd before rmdir.
        let mut frame = stack.pop().unwrap();
        if let Some(fd) = frame.cached_fd.take() {
            unsafe { libc::close(fd) };
        }
        check_cancel(cancel, "removeTree", &frame.full_path)?;
        let parent_idx = stack.len().checked_sub(1);
        let (par_fd, _par_guard) = acquire_frame_fd(parent_fd, &stack, parent_idx)?;
        match unlink_at_cstr(par_fd, &frame.name, true, &frame.full_path) {
            Ok(()) => {}
            Err(e) if e.code == "ENOENT" => {}
            Err(e) if (e.code == "ENOTEMPTY" || e.code == "EEXIST") && frame.retries < 8 => {
                frame.listed = false;
                frame.retries += 1;
                stack.push(frame);
            }
            Err(e) => return Err(e),
        }
    }

    Ok(())
}

#[cfg(not(unix))]
fn remove_tree_sync(path: &str, _cancel: &AtomicBool) -> Result<(), SysError> {
    Err(SysError::unsupported("removeTree", Some(path)))
}

/// Copy exactly the verified stage into the already checked destination.
/// Both offsets are positional. Once an in-place commit starts it must drain
/// even if the remote reader has left.
#[cfg(unix)]
pub fn copy_descriptors(
    src: crate::OwnedDupFd,
    dst: crate::OwnedDupFd,
    length: u64,
) -> Result<(), SysError> {
    use std::os::unix::fs::{FileExt, MetadataExt};
    let input = src.into_file();
    let output = dst.into_file();
    let err = |e: std::io::Error| {
        SysError::from_errno(e.raw_os_error().unwrap_or(libc::EIO), "copy", None)
    };
    let a = input.metadata().map_err(err)?;
    let b = output.metadata().map_err(err)?;
    if !a.is_file() || !b.is_file() || (a.dev(), a.ino()) == (b.dev(), b.ino()) || a.len() != length
    {
        return Err(SysError::invalid("copy", None));
    }
    let mut buf = vec![0; length.min(256 << 10) as usize];
    let mut off = 0;
    while off < length {
        let n = (length - off).min(buf.len() as u64) as usize;
        input.read_exact_at(&mut buf[..n], off).map_err(err)?;
        output.write_all_at(&buf[..n], off).map_err(err)?;
        off += n as u64;
    }
    Ok(())
}

#[cfg(not(unix))]
pub fn copy_descriptors(
    _: crate::OwnedDupFd,
    _: crate::OwnedDupFd,
    _: u64,
) -> Result<(), SysError> {
    Err(SysError::unsupported("copy", None))
}

/// Copies a single regular file `src` to `dst` (which must not exist) with
/// permission `mode`, checking `cancel` before every 1 MiB chunk. Refuses
/// symlinks and non-regular files (e.g. FIFOs) without blocking, and removes
/// any partial `dst` if the copy fails or is cancelled mid-write.
pub async fn copy_file(
    src: String,
    dst: String,
    mode: u32,
    cancel: Arc<AtomicBool>,
) -> Result<(), SysError> {
    check_cancel(&cancel, "copyFile", &src)?;
    tokio::task::spawn_blocking(move || {
        copy_file_sync(&src, &dst, mode, Commit::Closed, None, &cancel)
    })
    .await
    .map_err(|_| SysError::with_code("EIO", "copyFile", None))?
}

#[cfg(unix)]
fn copy_from_in_fd(
    in_fd: i32,
    src_display: &str,
    dst: &std::path::Path,
    mode: u32,
    commit: Commit,
    made: Option<&mut bool>,
    cancel: &AtomicBool,
) -> Result<(), SysError> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let dst_display: &str = &dst.to_string_lossy();
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(in_fd, &mut st) } != 0 {
        return Err(SysError::last_os_error("fstat", Some(src_display)));
    }
    if (crate::mode::of(&st) & crate::mode::FMT) != crate::mode::REG {
        return Err(SysError::invalid("copyFile", Some(src_display)));
    }

    let c_dst = CString::new(dst.as_os_str().as_bytes())
        .map_err(|_| SysError::invalid("open", Some(dst_display)))?;
    let out_fd = unsafe {
        libc::open(
            c_dst.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC,
            (mode & 0o777) as libc::c_uint,
        )
    };
    if out_fd < 0 {
        return Err(SysError::last_os_error("open", Some(dst_display)));
    }
    if let Some(m) = made {
        *m = true;
    }
    let out_guard = FdGuard(out_fd);

    let copy_res = (|| -> Result<(), SysError> {
        let mut buf = vec![0u8; COPY_CHUNK_BYTES];
        loop {
            check_cancel(cancel, "copyFile", dst_display)?;
            let n = unsafe { libc::read(in_fd, buf.as_mut_ptr().cast(), buf.len()) };
            if n < 0 {
                let e = std::io::Error::last_os_error()
                    .raw_os_error()
                    .unwrap_or(libc::EIO);
                if e == libc::EINTR {
                    continue;
                }
                return Err(SysError::from_errno(e, "read", Some(src_display)));
            }
            if n == 0 {
                break;
            }
            let mut off = 0usize;
            let total = n as usize;
            while off < total {
                let w = unsafe { libc::write(out_fd, buf.as_ptr().add(off).cast(), total - off) };
                if w < 0 {
                    let e = std::io::Error::last_os_error()
                        .raw_os_error()
                        .unwrap_or(libc::EIO);
                    if e == libc::EINTR {
                        continue;
                    }
                    return Err(SysError::from_errno(e, "write", Some(dst_display)));
                }
                off += w as usize;
            }
        }
        Ok(())
    })();

    let copy_res = copy_res.and_then(|()| commit_file(out_guard, commit, dst_display));
    if copy_res.is_err() {
        let _ = unsafe { libc::unlink(c_dst.as_ptr()) };
    }
    copy_res
}

#[cfg(unix)]
fn copy_file_sync(
    src: &str,
    dst: &str,
    mode: u32,
    commit: Commit,
    made: Option<&mut bool>,
    cancel: &AtomicBool,
) -> Result<(), SysError> {
    use std::ffi::CString;

    check_cancel(cancel, "copyFile", src)?;
    let c_src = CString::new(src).map_err(|_| SysError::invalid("open", Some(src)))?;
    let in_fd = unsafe {
        libc::open(
            c_src.as_ptr(),
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_NOCTTY | libc::O_CLOEXEC,
            0 as libc::c_uint,
        )
    };
    if in_fd < 0 {
        return Err(SysError::last_os_error("open", Some(src)));
    }
    let _in_guard = FdGuard(in_fd);
    copy_from_in_fd(
        in_fd,
        src,
        std::path::Path::new(dst),
        mode,
        commit,
        made,
        cancel,
    )
}

#[cfg(not(unix))]
fn copy_file_sync(
    src: &str,
    _dst: &str,
    _mode: u32,
    _commit: Commit,
    _made: Option<&mut bool>,
    _cancel: &AtomicBool,
) -> Result<(), SysError> {
    Err(SysError::unsupported("copyFile", Some(src)))
}

/// Copies `src` to `dst` (which must not exist): regular files with their mode,
/// directories recursively via dirfd-relative `O_NOFOLLOW` opens, symlinks as
/// symlinks; skips special files inside directories and rejects special files
/// at root.
pub async fn copy_tree(src: String, dst: String, cancel: Arc<AtomicBool>) -> CopyTreeOutcome {
    copy_tree_committed(src, dst, Commit::Closed, cancel).await
}

async fn copy_tree_committed(
    src: String,
    dst: String,
    commit: Commit,
    cancel: Arc<AtomicBool>,
) -> CopyTreeOutcome {
    if cancel.load(Ordering::Acquire) {
        return CopyTreeOutcome {
            made: false,
            error: Some(SysError::canceled("copyTree", Some(&src))),
        };
    }
    match tokio::task::spawn_blocking(move || copy_tree_sync(&src, &dst, commit, &cancel)).await {
        Ok(outcome) => outcome,
        Err(_) => CopyTreeOutcome {
            made: false,
            error: Some(SysError::with_code("EIO", "copyTree", None)),
        },
    }
}

#[cfg(unix)]
fn readlink_at(
    dirfd: i32,
    c_name: &std::ffi::CStr,
    display: &str,
) -> Result<std::ffi::OsString, SysError> {
    use std::os::unix::ffi::OsStringExt;

    let mut cap = 256usize;
    loop {
        let mut buf = vec![0u8; cap];
        let n =
            unsafe { libc::readlinkat(dirfd, c_name.as_ptr(), buf.as_mut_ptr().cast(), buf.len()) };
        if n < 0 {
            return Err(SysError::last_os_error("readlink", Some(display)));
        }
        let n = n as usize;
        if n < cap || cap >= (1 << 20) {
            buf.truncate(n);
            return Ok(std::ffi::OsString::from_vec(buf));
        }
        cap *= 2;
    }
}

#[cfg(unix)]
struct CopyFrame {
    name: std::ffi::CString,
    src_display: String,
    dst_path: std::path::PathBuf,
    dst_display: String,
    cached_fd: Option<i32>,
    children: Vec<std::ffi::CString>,
    listed: bool,
}

#[cfg(unix)]
impl Drop for CopyFrame {
    fn drop(&mut self) {
        if let Some(fd) = self.cached_fd.take() {
            if fd >= 0 {
                unsafe { libc::close(fd) };
            }
        }
    }
}

/// Resolves a dirfd for `stack[target_idx]` during iterative directory copy,
/// walking down from the nearest cached ancestor so deep trees never exceed
/// `MAX_CACHED_DIRFDS + 2` open file descriptors.
#[cfg(unix)]
fn acquire_copy_fd(
    root_fd: i32,
    stack: &[CopyFrame],
    target_idx: usize,
) -> Result<(i32, Option<FdGuard>), SysError> {
    if target_idx == 0 {
        return Ok((root_fd, None));
    }
    if let Some(fd) = stack[target_idx].cached_fd {
        return Ok((fd, None));
    }
    let mut start_fd = root_fd;
    let mut start_i = 1usize;
    for i in (1..target_idx).rev() {
        if let Some(fd) = stack[i].cached_fd {
            start_fd = fd;
            start_i = i + 1;
            break;
        }
    }
    let mut cur_fd = start_fd;
    let mut cur_owned: Option<FdGuard> = None;
    for frame in &stack[start_i..=target_idx] {
        let next_fd = open_dir_at_cstr(cur_fd, &frame.name, &frame.src_display)?;
        cur_owned = Some(FdGuard(next_fd));
        cur_fd = next_fd;
    }
    Ok((cur_fd, cur_owned))
}

#[cfg(unix)]
fn copy_tree_sync(src: &str, dst: &str, commit: Commit, cancel: &AtomicBool) -> CopyTreeOutcome {
    use std::ffi::{CString, OsStr};
    use std::fs;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{symlink, DirBuilderExt, MetadataExt};
    use std::path::PathBuf;

    let mut made = false;

    fn copy_dir_iterative(
        root_fd: i32,
        root_src: &str,
        root_dst: &str,
        commit: Commit,
        cancel: &AtomicBool,
    ) -> Result<(), SysError> {
        let mut stack = vec![CopyFrame {
            name: CString::default(),
            src_display: root_src.to_string(),
            dst_path: PathBuf::from(root_dst),
            dst_display: root_dst.to_string(),
            cached_fd: None, // owned by caller's `_root_guard`
            children: Vec::new(),
            listed: false,
        }];

        while let Some(top_idx) = stack.len().checked_sub(1) {
            check_cancel(cancel, "copyTree", &stack[top_idx].src_display)?;

            if !stack[top_idx].listed {
                let (dir_fd, _fd_guard) = acquire_copy_fd(root_fd, &stack, top_idx)?;
                let mut names = list_dir_entries(dir_fd, &stack[top_idx].src_display)?;
                // Sort in reverse byte order so `.pop()` visits entries in ascending order.
                names.sort_by(|a, b| b.as_bytes().cmp(a.as_bytes()));
                stack[top_idx].children = names;
                stack[top_idx].listed = true;
            }

            let Some(c_name) = stack[top_idx].children.pop() else {
                stack.pop();
                continue;
            };

            let child_src = join_display(&stack[top_idx].src_display, &c_name);
            let child_dst_path = stack[top_idx]
                .dst_path
                .join(OsStr::from_bytes(c_name.as_bytes()));
            let child_dst_display = join_display(&stack[top_idx].dst_display, &c_name);

            let (src_fd, _fd_guard) = acquire_copy_fd(root_fd, &stack, top_idx)?;
            let mut st: libc::stat = unsafe { std::mem::zeroed() };
            if unsafe { libc::fstatat(src_fd, c_name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) }
                != 0
            {
                return Err(SysError::last_os_error("lstat", Some(&child_src)));
            }
            let ftype = crate::mode::of(&st) & crate::mode::FMT;
            if ftype == crate::mode::LNK {
                let target = readlink_at(src_fd, &c_name, &child_src)?;
                symlink(&target, &child_dst_path)
                    .map_err(|e| SysError::from_io(e, "symlink", Some(&child_dst_display)))?;
            } else if ftype == crate::mode::DIR {
                let sub_fd = open_dir_at_cstr(src_fd, &c_name, &child_src)?;
                drop(_fd_guard);
                let mode = (crate::mode::of(&st) & 0o777) | 0o700;
                if let Err(e) = fs::DirBuilder::new().mode(mode).create(&child_dst_path) {
                    unsafe { libc::close(sub_fd) };
                    return Err(SysError::from_io(e, "mkdir", Some(&child_dst_display)));
                }
                let cached_fd = if stack.len() < MAX_CACHED_DIRFDS {
                    Some(sub_fd)
                } else {
                    unsafe { libc::close(sub_fd) };
                    None
                };
                stack.push(CopyFrame {
                    name: c_name,
                    src_display: child_src,
                    dst_path: child_dst_path,
                    dst_display: child_dst_display,
                    cached_fd,
                    children: Vec::new(),
                    listed: false,
                });
            } else if ftype == crate::mode::REG {
                let in_fd = unsafe {
                    libc::openat(
                        src_fd,
                        c_name.as_ptr(),
                        libc::O_RDONLY
                            | libc::O_NONBLOCK
                            | libc::O_NOFOLLOW
                            | libc::O_NOCTTY
                            | libc::O_CLOEXEC,
                        0 as libc::c_uint,
                    )
                };
                if in_fd < 0 {
                    return Err(SysError::last_os_error("open", Some(&child_src)));
                }
                let _in_guard = FdGuard(in_fd);
                copy_from_in_fd(
                    in_fd,
                    &child_src,
                    &child_dst_path,
                    crate::mode::of(&st) & 0o777,
                    commit,
                    None,
                    cancel,
                )?;
            }
        }
        Ok(())
    }

    let res = (|| -> Result<(), SysError> {
        check_cancel(cancel, "copyTree", src)?;
        let meta =
            fs::symlink_metadata(src).map_err(|e| SysError::from_io(e, "lstat", Some(src)))?;
        let ft = meta.file_type();
        if ft.is_symlink() {
            let target =
                fs::read_link(src).map_err(|e| SysError::from_io(e, "readlink", Some(src)))?;
            symlink(&target, dst).map_err(|e| SysError::from_io(e, "symlink", Some(dst)))?;
            made = true;
            return Ok(());
        }
        if ft.is_dir() {
            let c_src = CString::new(src).map_err(|_| SysError::invalid("open", Some(src)))?;
            let root_fd = unsafe {
                libc::open(
                    c_src.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                    0 as libc::c_uint,
                )
            };
            if root_fd < 0 {
                return Err(SysError::last_os_error("open", Some(src)));
            }
            let _root_guard = FdGuard(root_fd);
            let mode = (meta.mode() & 0o777) | 0o700;
            fs::DirBuilder::new()
                .mode(mode)
                .create(dst)
                .map_err(|e| SysError::from_io(e, "mkdir", Some(dst)))?;
            made = true;
            return copy_dir_iterative(root_fd, src, dst, commit, cancel);
        }
        if ft.is_file() {
            return copy_file_sync(
                src,
                dst,
                meta.mode() & 0o777,
                commit,
                Some(&mut made),
                cancel,
            );
        }
        // Reject special files (FIFOs, sockets, devices) at root so move_no_replace
        // never deletes a source that was not copied.
        Err(SysError::invalid("copyTree", Some(src)))
    })();

    match res {
        Ok(()) => CopyTreeOutcome { made, error: None },
        Err(err) => CopyTreeOutcome {
            made,
            error: Some(err),
        },
    }
}

#[cfg(not(unix))]
fn copy_tree_sync(src: &str, _dst: &str, _commit: Commit, _cancel: &AtomicBool) -> CopyTreeOutcome {
    CopyTreeOutcome {
        made: false,
        error: Some(SysError::unsupported("copyTree", Some(src))),
    }
}

/// Moves `src` to `dst` without replacing an existing `dst`. Falls back to
/// a copy + `remove_tree` on `EXDEV`: `src` is removed only once every file of
/// the copy is synced and closed without an error, else the copy is.
pub async fn move_no_replace(
    src: String,
    dst: String,
    cancel: Arc<AtomicBool>,
) -> Result<(), SysError> {
    check_cancel(&cancel, "moveNoReplace", &src)?;
    let src_c = src.clone();
    let dst_c = dst.clone();
    let rename_res = tokio::task::spawn_blocking(move || rename_no_replace(&src_c, &dst_c))
        .await
        .map_err(|_| SysError::with_code("EIO", "rename", Some(&dst)))?;
    match rename_res {
        Ok(()) => return Ok(()),
        Err(e) if e.code == "EXDEV" => {}
        Err(e) => return Err(e),
    }

    let outcome = copy_tree_committed(src.clone(), dst.clone(), Commit::Synced, cancel).await;
    if let Some(err) = outcome.error {
        if outcome.made {
            let _ = remove_tree(dst, Arc::new(AtomicBool::new(false))).await;
        }
        return Err(err);
    }
    if !outcome.made {
        return Err(SysError::invalid("moveNoReplace", Some(&src)));
    }
    // Copied completely: source must be removed even if caller later cancelled.
    remove_tree(src, Arc::new(AtomicBool::new(false))).await
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "machine-io-tree-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A copy whose data the system refuses late is no copy. (No fd has so high
    /// a number, so nothing of another test is closed.)
    #[test]
    fn a_file_whose_sync_or_close_fails_is_not_copied() {
        let bad = || FdGuard(i32::MAX);
        let synced = commit_file(bad(), Commit::Synced, "dst").unwrap_err();
        assert_eq!((synced.syscall, synced.code), ("fsync", "EBADF"));
        let closed = commit_file(bad(), Commit::Closed, "dst").unwrap_err();
        assert_eq!((closed.syscall, closed.code), ("close", "EBADF"));
    }

    #[tokio::test]
    async fn copy_move_and_dirfd_safe_remove() {
        let root = temp_dir("ops");
        let outside = temp_dir("out");
        fs::write(outside.join("keep"), b"safe").unwrap();

        let src = root.join("src");
        fs::create_dir_all(src.join("a/b")).unwrap();
        fs::write(src.join("a/f.txt"), b"hello").unwrap();
        fs::write(src.join("a/b/deep.txt"), b"world").unwrap();
        symlink(&outside, src.join("link_out")).unwrap();

        let dst = root.join("copy");
        let out = copy_tree(
            src.to_str().unwrap().to_string(),
            dst.to_str().unwrap().to_string(),
            Arc::new(AtomicBool::new(false)),
        )
        .await;
        assert!(out.made);
        assert!(out.error.is_none());
        assert_eq!(fs::read(dst.join("a/f.txt")).unwrap(), b"hello");
        assert!(fs::symlink_metadata(dst.join("link_out"))
            .unwrap()
            .file_type()
            .is_symlink());

        let moved = root.join("moved");
        move_no_replace(
            dst.to_str().unwrap().to_string(),
            moved.to_str().unwrap().to_string(),
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();
        assert!(!dst.exists());
        assert!(moved.exists());

        remove_tree(
            moved.to_str().unwrap().to_string(),
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();
        assert!(!moved.exists());
        assert_eq!(fs::read(outside.join("keep")).unwrap(), b"safe");

        // Pre-cancelled stops immediately
        let cancel = Arc::new(AtomicBool::new(true));
        let err = remove_tree(src.to_str().unwrap().to_string(), cancel)
            .await
            .unwrap_err();
        assert_eq!(err.code, "ECANCELED");
        assert!(src.join("a/f.txt").exists());

        // Deep tree (150 levels) copies AND removes cleanly without EMFILE or stack overflow.
        let deep_root = root.join("deep");
        let mut cur = deep_root.clone();
        for i in 0..150 {
            cur = cur.join(format!("d{i}"));
        }
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join("leaf.txt"), b"ok").unwrap();
        let deep_copy = root.join("deep-copy");
        let deep_out = copy_tree(
            deep_root.to_str().unwrap().to_string(),
            deep_copy.to_str().unwrap().to_string(),
            Arc::new(AtomicBool::new(false)),
        )
        .await;
        assert!(deep_out.made);
        assert!(deep_out.error.is_none());
        let mut copied_leaf = deep_copy.clone();
        for i in 0..150 {
            copied_leaf = copied_leaf.join(format!("d{i}"));
        }
        assert_eq!(fs::read(copied_leaf.join("leaf.txt")).unwrap(), b"ok");
        remove_tree(
            deep_copy.to_str().unwrap().to_string(),
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();
        assert!(!deep_copy.exists());
        remove_tree(
            deep_root.to_str().unwrap().to_string(),
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();
        assert!(!deep_root.exists());

        // Non-UTF-8 filenames on Linux copy and remove losslessly.
        #[cfg(target_os = "linux")]
        {
            use std::ffi::OsStr;
            use std::os::unix::ffi::OsStrExt;
            let raw_src = root.join("nonutf8-src");
            let raw_dst = root.join("nonutf8-dst");
            fs::create_dir_all(&raw_src).unwrap();
            let bad_name = OsStr::from_bytes(b"bad-\xff-file.bin");
            fs::write(raw_src.join(bad_name), b"raw-bytes").unwrap();
            let raw_out = copy_tree(
                raw_src.to_str().unwrap().to_string(),
                raw_dst.to_str().unwrap().to_string(),
                Arc::new(AtomicBool::new(false)),
            )
            .await;
            assert!(raw_out.made && raw_out.error.is_none());
            assert_eq!(fs::read(raw_dst.join(bad_name)).unwrap(), b"raw-bytes");
            remove_tree(
                raw_dst.to_str().unwrap().to_string(),
                Arc::new(AtomicBool::new(false)),
            )
            .await
            .unwrap();
            remove_tree(
                raw_src.to_str().unwrap().to_string(),
                Arc::new(AtomicBool::new(false)),
            )
            .await
            .unwrap();
            assert!(!raw_dst.exists() && !raw_src.exists());
        }

        // Special file (FIFO) at root fails copy_tree with EINVAL and sets made=false.
        let fifo = root.join("pipe");
        let c_fifo = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600) }, 0);
        let fifo_out = copy_tree(
            fifo.to_str().unwrap().to_string(),
            root.join("pipe-copy").to_str().unwrap().to_string(),
            Arc::new(AtomicBool::new(false)),
        )
        .await;
        assert!(!fifo_out.made);
        assert_eq!(fifo_out.error.unwrap().code, "EINVAL");

        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(&outside).unwrap();
    }
}
