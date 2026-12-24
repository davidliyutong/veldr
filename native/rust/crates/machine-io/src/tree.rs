//! Dirfd-safe async directory tree removal, copying, and non-replacing move.
//!
//! Removals open each directory relative to its parent with `O_NOFOLLOW` so a
//! symlink swapped in concurrently can never redirect deletions outside the
//! target tree. Copies and removals check their cancellation flag before every
//! entry and every 1 MiB chunk.

#[cfg(unix)]
use machine_sys::{open_dir_at, unlink_at};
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

fn check_cancel(cancel: &AtomicBool, syscall: &'static str, path: &str) -> Result<(), SysError> {
    if cancel.load(Ordering::Acquire) {
        Err(SysError::canceled(syscall, Some(path)))
    } else {
        Ok(())
    }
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
    use std::path::Path;

    check_cancel(cancel, "removeTree", path)?;
    let p = Path::new(path);
    let parent_raw = p.parent().unwrap_or_else(|| Path::new("/"));
    let base = p
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| SysError::invalid("removeTree", Some(path)))?;
    let real_parent = std::fs::canonicalize(parent_raw)
        .map_err(|e| SysError::from_io(e, "realpath", parent_raw.to_str()))?;
    let parent_str = real_parent
        .to_str()
        .ok_or_else(|| SysError::invalid("removeTree", Some(path)))?;
    let c_parent =
        CString::new(parent_str).map_err(|_| SysError::invalid("removeTree", Some(path)))?;
    let parent_fd = unsafe {
        libc::open(
            c_parent.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            0 as libc::c_uint,
        )
    };
    if parent_fd < 0 {
        return Err(SysError::last_os_error("open", Some(parent_str)));
    }
    struct FdGuard(i32);
    impl Drop for FdGuard {
        fn drop(&mut self) {
            if self.0 >= 0 {
                unsafe { libc::close(self.0) };
            }
        }
    }
    let _guard = FdGuard(parent_fd);
    remove_at_sync(parent_fd, parent_str, base, cancel)?;
    Ok(())
}

#[cfg(unix)]
fn remove_at_sync(
    parent_fd: i32,
    parent_path: &str,
    name: &str,
    cancel: &AtomicBool,
) -> Result<(), SysError> {
    use std::ffi::CStr;

    check_cancel(cancel, "removeTree", parent_path)?;
    let full = if parent_path == "/" {
        format!("/{name}")
    } else {
        format!("{parent_path}/{name}")
    };

    let unlink_err = match unlink_at(parent_fd, name, false, Some(&full)) {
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

    loop {
        let fd = match open_dir_at(parent_fd, parent_path, name) {
            Ok(fd) => fd,
            Err(e) => {
                if e.code == "ENOENT" {
                    return Ok(());
                }
                if e.code == "ENOTDIR" || e.code == "ELOOP" {
                    return Err(unlink_err);
                }
                return Err(e);
            }
        };
        let dir_ptr = unsafe { libc::fdopendir(fd) };
        if dir_ptr.is_null() {
            let err = SysError::last_os_error("fdopendir", Some(&full));
            unsafe { libc::close(fd) };
            return Err(err);
        }
        struct DirGuard(*mut libc::DIR);
        impl Drop for DirGuard {
            fn drop(&mut self) {
                unsafe { libc::closedir(self.0) };
            }
        }
        let _dir_guard = DirGuard(dir_ptr);
        let dirfd = unsafe { libc::dirfd(dir_ptr) };

        let mut names: Vec<String> = Vec::new();
        loop {
            let ent = unsafe { libc::readdir(dir_ptr) };
            if ent.is_null() {
                break;
            }
            let c_name = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()) };
            let bytes = c_name.to_bytes();
            if bytes == b"." || bytes == b".." {
                continue;
            }
            names.push(String::from_utf8_lossy(bytes).into_owned());
        }
        let had_entries = !names.is_empty();
        for child in names {
            remove_at_sync(dirfd, &full, &child, cancel)?;
        }
        drop(_dir_guard);
        if !had_entries {
            break;
        }
    }

    check_cancel(cancel, "removeTree", &full)?;
    match unlink_at(parent_fd, name, true, Some(&full)) {
        Ok(()) => Ok(()),
        Err(e) if e.code == "ENOENT" => Ok(()),
        Err(e) => Err(e),
    }
}

#[cfg(not(unix))]
fn remove_tree_sync(path: &str, _cancel: &AtomicBool) -> Result<(), SysError> {
    Err(SysError::unsupported("removeTree", Some(path)))
}

/// Copies a single regular file `src` to `dst` (which must not exist) with
/// permission `mode`, checking `cancel` before every 1 MiB chunk. Refuses
/// non-regular files (e.g. FIFOs) without blocking.
pub async fn copy_file(
    src: String,
    dst: String,
    mode: u32,
    cancel: Arc<AtomicBool>,
) -> Result<(), SysError> {
    check_cancel(&cancel, "copyFile", &src)?;
    tokio::task::spawn_blocking(move || copy_file_sync(&src, &dst, mode, &cancel))
        .await
        .map_err(|_| SysError::with_code("EIO", "copyFile", None))?
}

#[cfg(unix)]
fn copy_file_sync(src: &str, dst: &str, mode: u32, cancel: &AtomicBool) -> Result<(), SysError> {
    use std::ffi::CString;

    check_cancel(cancel, "copyFile", src)?;
    let c_src = CString::new(src).map_err(|_| SysError::invalid("open", Some(src)))?;
    let in_fd = unsafe {
        libc::open(
            c_src.as_ptr(),
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOCTTY | libc::O_CLOEXEC,
            0 as libc::c_uint,
        )
    };
    if in_fd < 0 {
        return Err(SysError::last_os_error("open", Some(src)));
    }
    struct FdGuard(i32);
    impl Drop for FdGuard {
        fn drop(&mut self) {
            if self.0 >= 0 {
                unsafe { libc::close(self.0) };
            }
        }
    }
    let _in_guard = FdGuard(in_fd);

    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(in_fd, &mut st) } != 0 {
        return Err(SysError::last_os_error("fstat", Some(src)));
    }
    if ((st.st_mode as u32) & (libc::S_IFMT as u32)) != (libc::S_IFREG as u32) {
        return Err(SysError::invalid("copyFile", Some(src)));
    }

    let c_dst = CString::new(dst).map_err(|_| SysError::invalid("open", Some(dst)))?;
    let out_fd = unsafe {
        libc::open(
            c_dst.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC,
            (mode & 0o777) as libc::c_uint,
        )
    };
    if out_fd < 0 {
        return Err(SysError::last_os_error("open", Some(dst)));
    }
    let _out_guard = FdGuard(out_fd);

    let mut buf = vec![0u8; COPY_CHUNK_BYTES];
    loop {
        check_cancel(cancel, "copyFile", dst)?;
        let n = unsafe { libc::read(in_fd, buf.as_mut_ptr().cast(), buf.len()) };
        if n < 0 {
            let e = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO);
            if e == libc::EINTR {
                continue;
            }
            return Err(SysError::from_errno(e, "read", Some(src)));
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
                return Err(SysError::from_errno(e, "write", Some(dst)));
            }
            off += w as usize;
        }
    }
    Ok(())
}

#[cfg(not(unix))]
fn copy_file_sync(src: &str, _dst: &str, _mode: u32, _cancel: &AtomicBool) -> Result<(), SysError> {
    Err(SysError::unsupported("copyFile", Some(src)))
}

/// Copies `src` to `dst` (which must not exist): regular files with their mode,
/// directories recursively, symlinks as symlinks; skips special files.
pub async fn copy_tree(src: String, dst: String, cancel: Arc<AtomicBool>) -> CopyTreeOutcome {
    if cancel.load(Ordering::Acquire) {
        return CopyTreeOutcome {
            made: false,
            error: Some(SysError::canceled("copyTree", Some(&src))),
        };
    }
    match tokio::task::spawn_blocking(move || copy_tree_sync(&src, &dst, &cancel)).await {
        Ok(outcome) => outcome,
        Err(_) => CopyTreeOutcome {
            made: false,
            error: Some(SysError::with_code("EIO", "copyTree", None)),
        },
    }
}

#[cfg(unix)]
fn copy_tree_sync(src: &str, dst: &str, cancel: &AtomicBool) -> CopyTreeOutcome {
    use std::fs;
    use std::os::unix::fs::{symlink, DirBuilderExt, MetadataExt};

    let mut made = false;

    fn visit(
        p: &str,
        to: &str,
        is_root: bool,
        made: &mut bool,
        cancel: &AtomicBool,
    ) -> Result<(), SysError> {
        check_cancel(cancel, "copyTree", p)?;
        let meta = fs::symlink_metadata(p).map_err(|e| SysError::from_io(e, "lstat", Some(p)))?;
        let ft = meta.file_type();
        if ft.is_symlink() {
            let target = fs::read_link(p).map_err(|e| SysError::from_io(e, "readlink", Some(p)))?;
            symlink(&target, to).map_err(|e| SysError::from_io(e, "symlink", Some(to)))?;
            if is_root {
                *made = true;
            }
            return Ok(());
        }
        if ft.is_dir() {
            let mode = (meta.mode() & 0o777) | 0o700;
            fs::DirBuilder::new()
                .mode(mode)
                .create(to)
                .map_err(|e| SysError::from_io(e, "mkdir", Some(to)))?;
            if is_root {
                *made = true;
            }
            let mut names: Vec<String> = Vec::new();
            for entry in fs::read_dir(p).map_err(|e| SysError::from_io(e, "readdir", Some(p)))? {
                let entry = entry.map_err(|e| SysError::from_io(e, "readdir", Some(p)))?;
                names.push(entry.file_name().to_string_lossy().into_owned());
            }
            names.sort();
            for name in names {
                let child_src = if p == "/" {
                    format!("/{name}")
                } else {
                    format!("{p}/{name}")
                };
                let child_dst = if to == "/" {
                    format!("/{name}")
                } else {
                    format!("{to}/{name}")
                };
                visit(&child_src, &child_dst, false, made, cancel)?;
            }
            return Ok(());
        }
        if ft.is_file() {
            copy_file_sync(p, to, meta.mode() & 0o777, cancel)?;
            if is_root {
                *made = true;
            }
        }
        Ok(())
    }

    match visit(src, dst, true, &mut made, cancel) {
        Ok(()) => CopyTreeOutcome { made, error: None },
        Err(err) => CopyTreeOutcome {
            made,
            error: Some(err),
        },
    }
}

#[cfg(not(unix))]
fn copy_tree_sync(src: &str, _dst: &str, _cancel: &AtomicBool) -> CopyTreeOutcome {
    CopyTreeOutcome {
        made: false,
        error: Some(SysError::unsupported("copyTree", Some(src))),
    }
}

/// Moves `src` to `dst` without replacing an existing `dst`. Falls back to
/// `copy_tree` + `remove_tree` on `EXDEV`, cleaning up any partial copy if the
/// copy fails.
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

    let outcome = copy_tree(src.clone(), dst.clone(), cancel).await;
    if let Some(err) = outcome.error {
        if outcome.made {
            let _ = remove_tree(dst, Arc::new(AtomicBool::new(false))).await;
        }
        return Err(err);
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

        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(&outside).unwrap();
    }
}
