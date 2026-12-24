//! Cross-mount-safe, hardlink-deduplicating, bounded disk usage (`du -x`).
//!
//! Runs on a dedicated OS thread with an atomic cancellation flag and shared
//! snapshot so a hung NFS/FUSE mount returns partial results immediately on
//! timeout or cancellation while the thread cleans up once the blocked kernel
//! call returns.

use machine_sys::safe_stack_size;
#[cfg(unix)]
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(unix)]
fn clear_errno() {
    #[cfg(target_os = "macos")]
    unsafe {
        *libc::__error() = 0;
    }
    #[cfg(target_os = "linux")]
    unsafe {
        *libc::__errno_location() = 0;
    }
}

/// Default entry cap for a single disk-usage walk.
pub const DEFAULT_DU_MAX_ENTRIES: usize = 200_000;
/// Default timeout in milliseconds for a single disk-usage walk.
pub const DEFAULT_DU_TIMEOUT_MS: u64 = 10_000;

/// Options for [`measure_disk_usage`].
#[derive(Debug, Clone)]
pub struct DiskUsageOptions {
    pub paths: Vec<String>,
    pub max_entries: usize,
    pub timeout_ms: u64,
}

impl Default for DiskUsageOptions {
    fn default() -> Self {
        Self {
            paths: Vec::new(),
            max_entries: DEFAULT_DU_MAX_ENTRIES,
            timeout_ms: DEFAULT_DU_TIMEOUT_MS,
        }
    }
}

/// Top-level stat item matching the caller's input order.
#[derive(Debug, Clone, Default)]
pub struct DiskUsageItem {
    pub path: String,
    pub exists: bool,
    pub is_dir: bool,
    pub is_link: bool,
    pub size: u64,
    pub mtime: i64,
    pub mode: Option<u32>,
    pub error: Option<String>,
}

/// Aggregate result of [`measure_disk_usage`].
#[derive(Debug, Clone, Default)]
pub struct DiskUsageResult {
    pub items: Vec<DiskUsageItem>,
    pub files: u64,
    pub dirs: u64,
    pub links: u64,
    pub others: u64,
    pub size: u64,
    pub disk: u64,
    pub skipped: u64,
    pub unreadable: u64,
    pub partial: Option<String>,
}

/// Measures disk usage across `opts.paths` without following symlinks, staying
/// on each root path's filesystem (`du -x`), deduplicating `(dev, ino)` for
/// directories and multi-link files, and respecting `max_entries`, `timeout_ms`
/// and `cancel`.
pub async fn measure_disk_usage(
    opts: DiskUsageOptions,
    cancel: Arc<AtomicBool>,
) -> DiskUsageResult {
    let timeout_ms = opts.timeout_ms.max(1);
    let max_entries = opts.max_entries.max(1);
    let paths = opts.paths;

    if cancel.load(Ordering::Acquire) {
        return DiskUsageResult {
            items: paths
                .into_iter()
                .map(|path| DiskUsageItem {
                    path,
                    error: Some("cancelled".to_string()),
                    ..Default::default()
                })
                .collect(),
            partial: Some("cancelled".to_string()),
            ..Default::default()
        };
    }

    let snapshot = Arc::new(Mutex::new(DiskUsageResult {
        items: paths
            .iter()
            .map(|p| DiskUsageItem {
                path: p.clone(),
                error: Some("timeout".to_string()),
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    }));
    let timed_out = Arc::new(AtomicBool::new(false));
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<DiskUsageResult>();

    let snap_w = Arc::clone(&snapshot);
    let cancel_w = Arc::clone(&cancel);
    let timeout_w = Arc::clone(&timed_out);
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);

    let spawned = std::thread::Builder::new()
        .name("machine-du".to_string())
        .stack_size(safe_stack_size(256 * 1024))
        .spawn(move || {
            let res = run_du(paths, max_entries, deadline, &cancel_w, &timeout_w, &snap_w);
            let _ = done_tx.send(res);
        });

    if spawned.is_err() {
        return DiskUsageResult {
            partial: Some("failed".to_string()),
            ..Default::default()
        };
    }

    let wait = Duration::from_millis(timeout_ms);
    let poll_step = Duration::from_millis(25);
    tokio::pin!(done_rx);

    loop {
        if cancel.load(Ordering::Acquire) {
            let mut snap = snapshot.lock().unwrap().clone();
            snap.partial.get_or_insert_with(|| "cancelled".to_string());
            for item in &mut snap.items {
                if !item.exists && item.error.as_deref() == Some("timeout") {
                    item.error = Some("cancelled".to_string());
                }
            }
            return snap;
        }
        let now = Instant::now();
        if now >= deadline {
            timed_out.store(true, Ordering::Release);
            let mut snap = snapshot.lock().unwrap().clone();
            snap.partial.get_or_insert_with(|| "time".to_string());
            return snap;
        }
        let step = (deadline - now).min(poll_step).min(wait);
        match tokio::time::timeout(step, &mut done_rx).await {
            Ok(Ok(res)) => return res,
            Ok(Err(_)) => {
                let mut snap = snapshot.lock().unwrap().clone();
                snap.partial.get_or_insert_with(|| "failed".to_string());
                return snap;
            }
            Err(_) => continue,
        }
    }
}

#[cfg(unix)]
fn run_du(
    input_paths: Vec<String>,
    max_entries: usize,
    deadline: Instant,
    cancel: &AtomicBool,
    timed_out: &AtomicBool,
    snapshot: &Mutex<DiskUsageResult>,
) -> DiskUsageResult {
    use std::collections::HashMap;
    use std::ffi::{CStr, CString};

    struct StatInfo {
        dev: u64,
        ino: u64,
        mode: u32,
        nlink: u64,
        size: u64,
        disk: u64,
        mtime_ms: i64,
        is_dir: bool,
        is_file: bool,
        is_link: bool,
    }

    fn from_libc_stat(st: &libc::stat) -> StatInfo {
        let ftype = (st.st_mode as u32) & (libc::S_IFMT as u32);
        let is_dir = ftype == (libc::S_IFDIR as u32);
        let is_file = ftype == (libc::S_IFREG as u32);
        let is_link = ftype == (libc::S_IFLNK as u32);
        #[allow(clippy::unnecessary_cast)]
        let mtime_ms = (st.st_mtime as i64)
            .saturating_mul(1000)
            .saturating_add((st.st_mtime_nsec as i64) / 1_000_000);
        #[allow(clippy::unnecessary_cast)]
        let blocks = if st.st_blocks > 0 {
            st.st_blocks as u64
        } else {
            0
        };
        #[allow(clippy::unnecessary_cast)]
        let size = if st.st_size > 0 { st.st_size as u64 } else { 0 };
        #[allow(clippy::unnecessary_cast)]
        StatInfo {
            dev: st.st_dev as u64,
            ino: st.st_ino as u64,
            mode: (st.st_mode as u32) & 0o7777,
            nlink: st.st_nlink as u64,
            size,
            disk: blocks.saturating_mul(512),
            mtime_ms,
            is_dir,
            is_file,
            is_link,
        }
    }

    fn lstat_path(path: &str) -> Result<StatInfo, i32> {
        let c_path = CString::new(path).map_err(|_| libc::EINVAL)?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::lstat(c_path.as_ptr(), &mut st) } == 0 {
            Ok(from_libc_stat(&st))
        } else {
            Err(std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO))
        }
    }

    fn fstatat_no_follow(dirfd: i32, name: &CStr) -> Result<StatInfo, i32> {
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstatat(dirfd, name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } == 0 {
            Ok(from_libc_stat(&st))
        } else {
            Err(std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO))
        }
    }

    let check_stop = || -> Option<&'static str> {
        if cancel.load(Ordering::Acquire) {
            Some("cancelled")
        } else if timed_out.load(Ordering::Acquire) || Instant::now() >= deadline {
            Some("time")
        } else {
            None
        }
    };

    let mut unique_paths: Vec<String> = Vec::with_capacity(input_paths.len());
    let mut seen_input: HashSet<String> = HashSet::new();
    for p in &input_paths {
        if seen_input.insert(p.clone()) {
            unique_paths.push(p.clone());
        }
    }

    let mut by_path: HashMap<String, DiskUsageItem> = HashMap::new();
    let mut tops: Vec<(String, StatInfo)> = Vec::new();
    let mut res = DiskUsageResult::default();

    for p in &unique_paths {
        if let Some(why) = check_stop() {
            res.partial.get_or_insert_with(|| why.to_string());
            by_path.insert(
                p.clone(),
                DiskUsageItem {
                    path: p.clone(),
                    error: Some(if why == "cancelled" {
                        "cancelled".to_string()
                    } else {
                        "timeout".to_string()
                    }),
                    ..Default::default()
                },
            );
            continue;
        }
        match lstat_path(p) {
            Ok(st) => {
                by_path.insert(
                    p.clone(),
                    DiskUsageItem {
                        path: p.clone(),
                        exists: true,
                        is_dir: st.is_dir,
                        is_link: st.is_link,
                        size: st.size,
                        mtime: st.mtime_ms,
                        mode: Some(st.mode),
                        error: None,
                    },
                );
                tops.push((p.clone(), st));
            }
            Err(e) => {
                let gone = e == libc::ENOENT || e == libc::ENOTDIR;
                let error = if gone {
                    None
                } else if e == libc::EACCES || e == libc::EPERM {
                    Some("denied".to_string())
                } else {
                    Some("failed".to_string())
                };
                by_path.insert(
                    p.clone(),
                    DiskUsageItem {
                        path: p.clone(),
                        exists: false,
                        error,
                        ..Default::default()
                    },
                );
            }
        }
    }

    res.items = input_paths
        .iter()
        .map(|p| {
            by_path.get(p).cloned().unwrap_or_else(|| DiskUsageItem {
                path: p.clone(),
                ..Default::default()
            })
        })
        .collect();
    *snapshot.lock().unwrap() = res.clone();

    let selected_dirs: HashSet<(u64, u64)> = tops
        .iter()
        .filter(|(_, st)| st.is_dir)
        .map(|(_, st)| (st.dev, st.ino))
        .collect();
    let other_selected: HashSet<String> = tops
        .iter()
        .filter(|(_, st)| !st.is_dir)
        .map(|(p, _)| p.clone())
        .collect();
    let mut others_counted: HashSet<String> = HashSet::new();
    let mut dirs_seen: HashSet<(u64, u64)> = HashSet::new();
    let mut files_seen: HashSet<(u64, u64)> = HashSet::new();
    let mut entries: usize = 0;

    let mut count_entry =
        |res: &mut DiskUsageResult, st: &StatInfo, dev: u64, selected: bool| -> bool {
            if st.is_dir {
                let id = (st.dev, st.ino);
                if !dirs_seen.insert(id) {
                    return false;
                }
                res.dirs += 1;
                res.disk = res.disk.saturating_add(st.disk);
                if st.dev != dev && !selected {
                    res.skipped += 1;
                    return false;
                }
                return true;
            }
            if st.is_file && st.nlink > 1 {
                let id = (st.dev, st.ino);
                if !files_seen.insert(id) {
                    res.files += 1;
                    return false;
                }
            }
            if st.is_file {
                res.files += 1;
            } else if st.is_link {
                res.links += 1;
            } else {
                res.others += 1;
                return false;
            }
            res.size = res.size.saturating_add(st.size);
            res.disk = res.disk.saturating_add(st.disk);
            false
        };

    let mut snapshot_ticks: usize = 0;

    for (top_path, top_st) in &tops {
        if let Some(why) = check_stop() {
            res.partial.get_or_insert_with(|| why.to_string());
            break;
        }
        if other_selected.contains(top_path) && !others_counted.insert(top_path.clone()) {
            continue;
        }
        if !count_entry(&mut res, top_st, top_st.dev, true) {
            continue;
        }

        // Depth-first stack of directories to walk: (path, expected_dev, expected_ino).
        let mut stack: Vec<(String, u64, u64)> = vec![(top_path.clone(), top_st.dev, top_st.ino)];
        'walk: while let Some((dir_path, dir_dev, expected_ino)) = stack.pop() {
            if let Some(why) = check_stop() {
                res.partial.get_or_insert_with(|| why.to_string());
                break 'walk;
            }
            let Ok(c_dir) = CString::new(dir_path.as_str()) else {
                res.unreadable += 1;
                continue;
            };
            let fd = unsafe {
                libc::open(
                    c_dir.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                    0 as libc::c_uint,
                )
            };
            if fd < 0 {
                res.unreadable += 1;
                continue;
            }
            // Verify fstat matches expected (dev, ino) to close ancestor-symlink
            // or mount-swap TOCTOU (`du -x`).
            let mut open_st: libc::stat = unsafe { std::mem::zeroed() };
            #[allow(clippy::unnecessary_cast)]
            let identity_ok = unsafe { libc::fstat(fd, &mut open_st) } == 0
                && (open_st.st_dev as u64) == dir_dev
                && (open_st.st_ino as u64) == expected_ino;
            if !identity_ok {
                unsafe { libc::close(fd) };
                res.skipped += 1;
                continue;
            }
            let dir_ptr = unsafe { libc::fdopendir(fd) };
            if dir_ptr.is_null() {
                unsafe { libc::close(fd) };
                res.unreadable += 1;
                continue;
            }

            struct DirGuard(*mut libc::DIR);
            impl Drop for DirGuard {
                fn drop(&mut self) {
                    unsafe { libc::closedir(self.0) };
                }
            }
            let _dir_guard = DirGuard(dir_ptr);
            let dirfd = unsafe { libc::dirfd(dir_ptr) };

            loop {
                if let Some(why) = check_stop() {
                    res.partial.get_or_insert_with(|| why.to_string());
                    break 'walk;
                }
                clear_errno();
                let ent = unsafe { libc::readdir(dir_ptr) };
                if ent.is_null() {
                    if std::io::Error::last_os_error().raw_os_error().unwrap_or(0) != 0 {
                        res.unreadable += 1;
                    }
                    break;
                }
                let name_cstr = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()) };
                let name_bytes = name_cstr.to_bytes();
                if name_bytes == b"." || name_bytes == b".." {
                    continue;
                }
                if entries >= max_entries {
                    res.partial.get_or_insert_with(|| "entries".to_string());
                    break 'walk;
                }
                entries += 1;

                let st = match fstatat_no_follow(dirfd, name_cstr) {
                    Ok(st) => st,
                    Err(e) => {
                        if e != libc::ENOENT {
                            res.unreadable += 1;
                        }
                        continue;
                    }
                };

                let name = String::from_utf8_lossy(name_bytes);
                let child_path = if dir_path == "/" {
                    format!("/{name}")
                } else {
                    format!("{dir_path}/{name}")
                };

                if other_selected.contains(&child_path)
                    && !others_counted.insert(child_path.clone())
                {
                    continue;
                }

                let is_selected = st.is_dir && selected_dirs.contains(&(st.dev, st.ino));
                if count_entry(&mut res, &st, dir_dev, is_selected) {
                    stack.push((child_path, st.dev, st.ino));
                }

                snapshot_ticks += 1;
                if snapshot_ticks & 1023 == 0 {
                    *snapshot.lock().unwrap() = res.clone();
                }
            }
        }
        if res.partial.is_some() {
            break;
        }
    }

    *snapshot.lock().unwrap() = res.clone();
    res
}

#[cfg(not(unix))]
fn run_du(
    input_paths: Vec<String>,
    _max_entries: usize,
    _deadline: Instant,
    _cancel: &AtomicBool,
    _timed_out: &AtomicBool,
    snapshot: &Mutex<DiskUsageResult>,
) -> DiskUsageResult {
    let res = DiskUsageResult {
        items: input_paths
            .into_iter()
            .map(|path| DiskUsageItem {
                path,
                error: Some("failed".to_string()),
                ..Default::default()
            })
            .collect(),
        partial: Some("unsupported".to_string()),
        ..Default::default()
    };
    *snapshot.lock().unwrap() = res.clone();
    res
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "machine-io-du-{tag}-{}-{}",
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
    async fn counts_tree_hardlinks_symlinks_and_entry_cap() {
        let root = temp_dir("basic");
        let outside = temp_dir("outside");
        fs::write(outside.join("big"), vec![b'x'; 1000]).unwrap();

        fs::create_dir_all(root.join("a/b")).unwrap();
        fs::write(root.join("a/f1"), vec![b'x'; 100]).unwrap();
        fs::hard_link(root.join("a/f1"), root.join("a/f1-link")).unwrap();
        fs::write(root.join("a/b/f2"), vec![b'x'; 25]).unwrap();
        symlink(&outside, root.join("dirlink")).unwrap();

        let res = measure_disk_usage(
            DiskUsageOptions {
                paths: vec![root.to_str().unwrap().to_string()],
                max_entries: DEFAULT_DU_MAX_ENTRIES,
                timeout_ms: DEFAULT_DU_TIMEOUT_MS,
            },
            Arc::new(AtomicBool::new(false)),
        )
        .await;
        assert_eq!(res.files, 3);
        assert_eq!(res.dirs, 3);
        assert_eq!(res.links, 1);
        assert!(res.size >= 125);
        assert!(res.size < 1000); // symlink not followed
        assert!(res.partial.is_none());

        // Exact cap vs cap-1
        let d2 = temp_dir("cap");
        for i in 0..20 {
            fs::write(d2.join(format!("f{i}")), b"x").unwrap();
        }
        let exact = measure_disk_usage(
            DiskUsageOptions {
                paths: vec![d2.to_str().unwrap().to_string()],
                max_entries: 20,
                timeout_ms: 5_000,
            },
            Arc::new(AtomicBool::new(false)),
        )
        .await;
        assert_eq!(exact.files, 20);
        assert!(exact.partial.is_none());

        let capped = measure_disk_usage(
            DiskUsageOptions {
                paths: vec![d2.to_str().unwrap().to_string()],
                max_entries: 19,
                timeout_ms: 5_000,
            },
            Arc::new(AtomicBool::new(false)),
        )
        .await;
        assert_eq!(capped.files, 19);
        assert_eq!(capped.partial.as_deref(), Some("entries"));

        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(&outside).unwrap();
        fs::remove_dir_all(&d2).unwrap();
    }
}
