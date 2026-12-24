//! Bounded directory walker with symlink-safe `.gitignore` parsing,
//! linear-time exclude globs, depth/entry caps, and hung-mount timeout
//! isolation.
//!
//! Supports both bounded parallel traversal (via `ignore::WalkBuilder` / worker
//! threads) and deterministic breadth-first (`bfs`) traversal with optional
//! deferred directory names and exact name ordering.

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
#[cfg(unix)]
use machine_sys::open_no_links;
use machine_sys::{safe_stack_size, SysError};
use std::collections::{HashSet, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_GITIGNORE_BYTES: u64 = 128 << 10;
const MAX_RULE_BYTES_TOTAL: usize = 4 << 20;
const MAX_RULES_TOTAL: usize = 8192;

/// Traversal strategy for [`walk_dir`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WalkMode {
    /// Bounded parallel walk (up to 4 threads) for high-throughput scans.
    #[default]
    Parallel,
    /// Deterministic breadth-first walk (with optional `defer_dirs` queue and
    /// sorted directory entries per folder).
    Bfs,
}

/// Options for [`walk_dir`].
#[derive(Debug, Clone)]
pub struct WalkOptions {
    pub dir: String,
    pub mode: WalkMode,
    pub respect_gitignore: bool,
    pub include_hidden: bool,
    /// Exact filenames allowed even when `include_hidden` is `false` (e.g. `.env.example`).
    pub allow_names: Vec<String>,
    /// Exact directory names skipped (not entered or emitted).
    pub skip_dirs: Vec<String>,
    /// Directory names visited only after regular directories (BFS mode).
    pub defer_dirs: Vec<String>,
    /// Linear-time exclude globs matched against entry names (or relative paths if containing `/`).
    pub exclude_globs: Vec<String>,
    pub max_depth: Option<usize>,
    pub max_entries: usize,
    pub timeout_ms: u64,
    pub threads: usize,
    pub files_only: bool,
    pub sort: bool,
}

impl Default for WalkOptions {
    fn default() -> Self {
        Self {
            dir: String::new(),
            mode: WalkMode::Parallel,
            respect_gitignore: true,
            include_hidden: false,
            allow_names: Vec::new(),
            skip_dirs: Vec::new(),
            defer_dirs: Vec::new(),
            exclude_globs: Vec::new(),
            max_depth: None,
            max_entries: 50_000,
            timeout_ms: 5_000,
            threads: 4,
            files_only: false,
            sort: false,
        }
    }
}

/// One discovered entry from [`walk_dir`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalkEntry {
    pub rel: String,
    pub name: String,
    pub is_dir: bool,
}

/// Output of [`walk_dir`].
#[derive(Debug, Clone, Default)]
pub struct WalkResult {
    pub entries: Vec<WalkEntry>,
    pub visited: usize,
    pub truncated: bool,
    pub reason: Option<String>,
}

enum NameTerm {
    Star,
    Any,
    Lit(char),
    Class {
        negate: bool,
        ranges: Vec<(u32, u32)>,
    },
}

fn parse_name_glob(pattern: &str) -> Option<Vec<NameTerm>> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut terms = Vec::new();
    let mut i = 0usize;
    let member = |i: &mut usize| -> Option<char> {
        let c = *chars.get(*i)?;
        *i += 1;
        if c == '-' || c == ']' {
            return None;
        }
        if c == '\\' {
            let esc = *chars.get(*i)?;
            *i += 1;
            Some(esc)
        } else {
            Some(c)
        }
    };
    while i < chars.len() {
        let c = chars[i];
        i += 1;
        match c {
            '*' => {
                if !matches!(terms.last(), Some(NameTerm::Star)) {
                    terms.push(NameTerm::Star);
                }
            }
            '?' => terms.push(NameTerm::Any),
            '[' => {
                let negate = matches!(chars.get(i), Some('!' | '^'));
                if negate {
                    i += 1;
                }
                let mut ranges = Vec::new();
                while i < chars.len() && chars[i] != ']' {
                    let lo = member(&mut i)? as u32;
                    let mut hi = lo;
                    if chars.get(i) == Some(&'-') {
                        i += 1;
                        let end = member(&mut i)? as u32;
                        if end < lo {
                            return None;
                        }
                        hi = end;
                    }
                    ranges.push((lo, hi));
                }
                if ranges.is_empty() || chars.get(i) != Some(&']') {
                    return None;
                }
                i += 1;
                terms.push(NameTerm::Class { negate, ranges });
            }
            '\\' => {
                let lit = *chars.get(i)?;
                i += 1;
                terms.push(NameTerm::Lit(lit));
            }
            other => terms.push(NameTerm::Lit(other)),
        }
    }
    Some(terms)
}

fn name_glob_matches(terms: &[NameTerm], name: &[char]) -> bool {
    let (mut at, mut next) = (0usize, 0usize);
    let (mut star, mut resume) = (None::<usize>, 0usize);
    while at < name.len() {
        match terms.get(next) {
            Some(NameTerm::Star) => {
                star = Some(next);
                next += 1;
                resume = at;
            }
            Some(NameTerm::Any) => {
                next += 1;
                at += 1;
            }
            Some(NameTerm::Lit(c)) if *c == name[at] => {
                next += 1;
                at += 1;
            }
            Some(NameTerm::Class { negate, ranges }) => {
                let cp = name[at] as u32;
                let hit = ranges.iter().any(|&(lo, hi)| lo <= cp && cp <= hi) != *negate;
                if hit {
                    next += 1;
                    at += 1;
                } else if let Some(s) = star {
                    next = s + 1;
                    resume += 1;
                    at = resume;
                } else {
                    return false;
                }
            }
            _ => {
                if let Some(s) = star {
                    next = s + 1;
                    resume += 1;
                    at = resume;
                } else {
                    return false;
                }
            }
        }
    }
    next == terms.len() || (next + 1 == terms.len() && matches!(terms[next], NameTerm::Star))
}

struct ExcludeMatcher {
    name_literals: HashSet<String>,
    name_globs: Vec<Vec<NameTerm>>,
    path_set: GlobSet,
    has_path: bool,
}

impl ExcludeMatcher {
    fn compile(patterns: &[String]) -> Self {
        let mut name_literals = HashSet::new();
        let mut name_globs = Vec::new();
        let mut path_b = GlobSetBuilder::new();
        let mut has_path = false;
        for raw in patterns {
            let pat = raw.trim();
            if pat.is_empty() {
                continue;
            }
            let stripped = pat.strip_prefix("**/").unwrap_or(pat);
            if !stripped.contains('/') {
                if !stripped.contains(['?', '*', '\\', '[']) {
                    name_literals.insert(stripped.to_string());
                } else if let Some(terms) = parse_name_glob(stripped) {
                    name_globs.push(terms);
                }
            } else {
                let mut gb = GlobBuilder::new(pat);
                gb.backslash_escape(true).literal_separator(true);
                if let Ok(glob) = gb.build() {
                    path_b.add(glob);
                    has_path = true;
                }
            }
        }
        Self {
            name_literals,
            name_globs,
            path_set: path_b.build().unwrap_or_else(|_| GlobSet::empty()),
            has_path,
        }
    }

    fn is_excluded(&self, rel: &str, name: &str) -> bool {
        if self.name_literals.contains(name) {
            return true;
        }
        if !self.name_globs.is_empty() {
            let chars: Vec<char> = name.chars().collect();
            if self.name_globs.iter().any(|g| name_glob_matches(g, &chars)) {
                return true;
            }
        }
        self.has_path && self.path_set.is_match(rel)
    }
}

/// Reads `.gitignore` in `dir` ONLY if it is a regular non-symlink single-link
/// file within size/rule budgets. Never follows a symlinked `.gitignore`.
#[cfg(unix)]
fn read_gitignore_safe(
    dir: &Path,
    rules_left: &AtomicUsize,
    bytes_left: &AtomicUsize,
) -> Result<Option<Gitignore>, &'static str> {
    use std::io::Read;
    use std::os::fd::FromRawFd;
    use std::os::unix::fs::MetadataExt;

    let path = dir.join(".gitignore");
    let Some(path_str) = path.to_str() else {
        return Ok(None);
    };
    let Ok(lst) = std::fs::symlink_metadata(&path) else {
        return Ok(None);
    };
    if !lst.file_type().is_file() {
        return Ok(None);
    }
    let flags = libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW;
    let opened = match open_no_links(path_str, flags, 0) {
        Ok(o) => o,
        Err(_) => return Ok(None),
    };
    let file = unsafe { std::fs::File::from_raw_fd(opened.fd) };
    let Ok(meta) = file.metadata() else {
        return Ok(None);
    };
    if !meta.file_type().is_file() || meta.nlink() != 1 {
        return Ok(None);
    }
    let size = meta.len();
    if size == 0 {
        return Ok(None);
    }
    if size > MAX_GITIGNORE_BYTES {
        return Err("rules");
    }
    let size_usize = size as usize;
    let prev = bytes_left.load(Ordering::Acquire);
    if size_usize > prev {
        return Err("rules");
    }
    let mut buf = Vec::with_capacity(size_usize);
    if file
        .take(MAX_GITIGNORE_BYTES + 1)
        .read_to_end(&mut buf)
        .is_err()
    {
        return Ok(None);
    }
    if (buf.len() as u64) > MAX_GITIGNORE_BYTES {
        return Err("rules");
    }
    if bytes_left
        .try_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
            cur.checked_sub(buf.len())
        })
        .is_err()
    {
        return Err("rules");
    }
    let text = String::from_utf8_lossy(&buf);
    let mut builder = GitignoreBuilder::new(dir);
    let mut added = 0usize;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if rules_left
            .try_update(Ordering::AcqRel, Ordering::Acquire, |c| c.checked_sub(1))
            .is_err()
        {
            return Err("rules");
        }
        let _ = builder.add_line(None, line);
        added += 1;
    }
    if added == 0 {
        return Ok(None);
    }
    Ok(builder.build().ok())
}

#[cfg(not(unix))]
fn read_gitignore_safe(
    dir: &Path,
    rules_left: &AtomicUsize,
    bytes_left: &AtomicUsize,
) -> Result<Option<Gitignore>, &'static str> {
    use std::io::Read;

    let path = dir.join(".gitignore");
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
        return Ok(None);
    };
    if !meta.file_type().is_file() {
        return Ok(None);
    }
    let size = meta.len();
    if size == 0 {
        return Ok(None);
    }
    if size > MAX_GITIGNORE_BYTES || size as usize > bytes_left.load(Ordering::Acquire) {
        return Err("rules");
    }
    let Ok(file) = std::fs::File::open(&path) else {
        return Ok(None);
    };
    let mut buf = Vec::with_capacity(size as usize);
    if file
        .take(MAX_GITIGNORE_BYTES + 1)
        .read_to_end(&mut buf)
        .is_err()
    {
        return Ok(None);
    }
    if (buf.len() as u64) > MAX_GITIGNORE_BYTES {
        return Err("rules");
    }
    if bytes_left
        .try_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
            cur.checked_sub(buf.len())
        })
        .is_err()
    {
        return Err("rules");
    }
    let text = String::from_utf8_lossy(&buf);
    let mut builder = GitignoreBuilder::new(dir);
    let mut added = 0usize;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if rules_left
            .try_update(Ordering::AcqRel, Ordering::Acquire, |c| c.checked_sub(1))
            .is_err()
        {
            return Err("rules");
        }
        let _ = builder.add_line(None, line);
        added += 1;
    }
    if added == 0 {
        return Ok(None);
    }
    Ok(builder.build().ok())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EntryKind {
    Dir,
    File,
    Other,
}

#[cfg(unix)]
fn read_dir_no_links(dir: &Path) -> Option<Vec<(String, EntryKind)>> {
    use std::ffi::CStr;

    let dir_str = dir.to_str()?;
    let opened = open_no_links(
        dir_str,
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
        0,
    )
    .ok()?;
    let dir_ptr = unsafe { libc::fdopendir(opened.fd) };
    if dir_ptr.is_null() {
        unsafe { libc::close(opened.fd) };
        return None;
    }
    struct DirGuard(*mut libc::DIR);
    impl Drop for DirGuard {
        fn drop(&mut self) {
            unsafe { libc::closedir(self.0) };
        }
    }
    let _guard = DirGuard(dir_ptr);
    let dirfd = unsafe { libc::dirfd(dir_ptr) };
    let mut out = Vec::new();
    loop {
        let ent = unsafe { libc::readdir(dir_ptr) };
        if ent.is_null() {
            break;
        }
        let c_name = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()) };
        let bytes = c_name.to_bytes();
        if bytes.is_empty() || bytes == b"." || bytes == b".." || bytes.contains(&b'/') {
            continue;
        }
        let Ok(name) = std::str::from_utf8(bytes) else {
            continue;
        };
        let kind = match unsafe { (*ent).d_type } {
            libc::DT_DIR => EntryKind::Dir,
            libc::DT_REG => EntryKind::File,
            libc::DT_LNK => EntryKind::Other,
            libc::DT_UNKNOWN => {
                let mut st: libc::stat = unsafe { std::mem::zeroed() };
                if unsafe {
                    libc::fstatat(dirfd, c_name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW)
                } != 0
                {
                    continue;
                }
                let ft = (st.st_mode as u32) & (libc::S_IFMT as u32);
                if ft == (libc::S_IFDIR as u32) {
                    EntryKind::Dir
                } else if ft == (libc::S_IFREG as u32) {
                    EntryKind::File
                } else {
                    EntryKind::Other
                }
            }
            _ => EntryKind::Other,
        };
        out.push((name.to_string(), kind));
    }
    Some(out)
}

#[cfg(not(unix))]
fn read_dir_no_links(dir: &Path) -> Option<Vec<(String, EntryKind)>> {
    let rd = std::fs::read_dir(dir).ok()?;
    let mut out = Vec::new();
    for ent in rd {
        let Ok(ent) = ent else { continue };
        let name_os = ent.file_name();
        let Some(name) = name_os.to_str() else {
            continue;
        };
        if name.is_empty() || name == "." || name == ".." || name.contains('/') {
            continue;
        }
        let ft = match ent.file_type() {
            Ok(ft) => ft,
            Err(_) => match std::fs::symlink_metadata(ent.path()) {
                Ok(m) => m.file_type(),
                Err(_) => continue,
            },
        };
        let kind = if ft.is_symlink() {
            EntryKind::Other
        } else if ft.is_dir() {
            EntryKind::Dir
        } else if ft.is_file() {
            EntryKind::File
        } else {
            EntryKind::Other
        };
        out.push((name.to_string(), kind));
    }
    Some(out)
}

fn is_gitignored(abs: &Path, is_dir: bool, chain: &[Arc<Gitignore>]) -> bool {
    for gi in chain.iter().rev() {
        match gi.matched(abs, is_dir) {
            ignore::Match::Ignore(_) => return true,
            ignore::Match::Whitelist(_) => return false,
            ignore::Match::None => {}
        }
    }
    false
}

struct WalkSnapshot {
    entries: Vec<WalkEntry>,
    completed: bool,
}

/// Walks `opts.dir` bounded by `max_entries`, `max_depth`, `timeout_ms`, and
/// `cancel`, returning discovered entries without following symbolic links.
pub async fn walk_dir(opts: WalkOptions, cancel: Arc<AtomicBool>) -> Result<WalkResult, SysError> {
    if opts.dir.is_empty() || opts.dir.contains('\0') {
        return Err(SysError::invalid("walkDir", Some(&opts.dir)));
    }
    if cancel.load(Ordering::Acquire) {
        return Ok(WalkResult {
            entries: Vec::new(),
            visited: 0,
            truncated: true,
            reason: Some("cancelled".to_string()),
        });
    }

    let timeout_ms = opts.timeout_ms.max(1);
    let sort_result = opts.sort;
    let max_entries = opts.max_entries.max(1);
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let timed_out = Arc::new(AtomicBool::new(false));
    let snapshot: Arc<Mutex<WalkSnapshot>> = Arc::new(Mutex::new(WalkSnapshot {
        entries: Vec::new(),
        completed: false,
    }));
    let snapshot_visited = Arc::new(AtomicUsize::new(0));
    let cancel_w = Arc::clone(&cancel);
    let timed_w = Arc::clone(&timed_out);
    let snap_w = Arc::clone(&snapshot);
    let snap_visited_w = Arc::clone(&snapshot_visited);

    let (tx, mut rx) = tokio::sync::oneshot::channel::<Result<WalkResult, SysError>>();
    let dir_err = opts.dir.clone();

    std::thread::Builder::new()
        .name("machine-walk".to_string())
        .stack_size(safe_stack_size(512 * 1024))
        .spawn(move || {
            let res = run_walk(
                opts,
                deadline,
                &cancel_w,
                &timed_w,
                &snap_w,
                &snap_visited_w,
                tx,
            );
            // If `run_walk` returned early (e.g. root stat error) without
            // sending on `tx`, publish completion + error atomically under `snap_w`.
            if let Some((tx, err)) = res {
                let mut g = snap_w.lock().unwrap();
                g.completed = true;
                let _ = tx.send(Err(err));
            }
        })
        .map_err(|e| SysError::from_io(e, "spawn", Some(&dir_err)))?;

    let finish_partial = |why: &str,
                          rx: &mut tokio::sync::oneshot::Receiver<Result<WalkResult, SysError>>|
     -> Result<WalkResult, SysError> {
        if let Ok(res) = rx.try_recv() {
            return res;
        }
        let mut entries = {
            let g = snapshot.lock().unwrap();
            if g.completed {
                drop(g);
                if let Ok(res) = rx.try_recv() {
                    return res;
                }
                return Err(SysError::with_code("EIO", "walkDir", Some(&dir_err)));
            }
            g.entries.clone()
        };
        if sort_result {
            entries.sort_by(|a, b| a.rel.cmp(&b.rel));
        }
        let visited = snapshot_visited.load(Ordering::Acquire).min(max_entries);
        Ok(WalkResult {
            entries,
            visited,
            truncated: true,
            reason: Some(why.to_string()),
        })
    };

    let poll = Duration::from_millis(25);
    loop {
        if cancel.load(Ordering::Acquire) {
            return finish_partial("cancelled", &mut rx);
        }
        let now = Instant::now();
        if now >= deadline {
            timed_out.store(true, Ordering::Release);
            // Give cooperative workers a brief window to finish cleanly; if
            // blocked on a hung mount, return the partial snapshot collected so far.
            if let Ok(Ok(res)) = tokio::time::timeout(Duration::from_millis(40), &mut rx).await {
                return res;
            }
            return finish_partial("time", &mut rx);
        }
        let step = (deadline - now).min(poll);
        match tokio::time::timeout(step, &mut rx).await {
            Ok(Ok(res)) => return res,
            Ok(Err(_)) => return Err(SysError::with_code("EIO", "walkDir", Some(&dir_err))),
            Err(_) => continue,
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_walk(
    opts: WalkOptions,
    deadline: Instant,
    cancel: &Arc<AtomicBool>,
    timed_out: &Arc<AtomicBool>,
    snapshot: &Arc<Mutex<WalkSnapshot>>,
    snapshot_visited: &Arc<AtomicUsize>,
    tx: tokio::sync::oneshot::Sender<Result<WalkResult, SysError>>,
) -> Option<(
    tokio::sync::oneshot::Sender<Result<WalkResult, SysError>>,
    SysError,
)> {
    let meta = match std::fs::metadata(&opts.dir) {
        Ok(m) => m,
        Err(e) => return Some((tx, SysError::from_io(e, "stat", Some(&opts.dir)))),
    };
    if !meta.is_dir() {
        return Some((tx, SysError::with_code("ENOTDIR", "stat", Some(&opts.dir))));
    }
    let root = match std::fs::canonicalize(&opts.dir) {
        Ok(r) => r,
        Err(e) => return Some((tx, SysError::from_io(e, "realpath", Some(&opts.dir)))),
    };

    let exclude = Arc::new(ExcludeMatcher::compile(&opts.exclude_globs));
    let allow_names: Arc<HashSet<String>> = Arc::new(opts.allow_names.iter().cloned().collect());
    let skip_dirs: Arc<HashSet<String>> = Arc::new(opts.skip_dirs.iter().cloned().collect());
    let defer_dirs: Arc<HashSet<String>> = Arc::new(opts.defer_dirs.iter().cloned().collect());

    let use_parallel = opts.mode == WalkMode::Parallel && defer_dirs.is_empty() && opts.threads > 1;

    if use_parallel {
        let (visited, reason) = run_parallel_walk(
            &root,
            &opts,
            deadline,
            cancel,
            timed_out,
            exclude,
            allow_names,
            skip_dirs,
            Arc::clone(snapshot),
            Arc::clone(snapshot_visited),
        );
        // Atomically drain `snapshot.entries`, sort, mark `completed = true`, and
        // send on `tx` under one mutex so `finish_partial` can never observe a
        // drained empty snapshot alongside `visited > 0`.
        let mut g = snapshot.lock().unwrap();
        let mut entries = std::mem::take(&mut g.entries);
        if opts.sort {
            entries.sort_by(|a, b| a.rel.cmp(&b.rel));
        }
        g.completed = true;
        let _ = tx.send(Ok(WalkResult {
            entries,
            visited,
            truncated: reason.is_some(),
            reason,
        }));
    } else {
        let mut result = run_bfs_walk(
            &root,
            &opts,
            deadline,
            cancel,
            timed_out,
            &exclude,
            &allow_names,
            &skip_dirs,
            &defer_dirs,
            snapshot,
            snapshot_visited,
        );
        if opts.sort {
            result.entries.sort_by(|a, b| a.rel.cmp(&b.rel));
        }
        let mut g = snapshot.lock().unwrap();
        g.completed = true;
        let _ = tx.send(Ok(result));
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn run_bfs_walk(
    root: &Path,
    opts: &WalkOptions,
    deadline: Instant,
    cancel: &AtomicBool,
    timed_out: &AtomicBool,
    exclude: &ExcludeMatcher,
    allow_names: &HashSet<String>,
    skip_dirs: &HashSet<String>,
    defer_dirs: &HashSet<String>,
    snapshot: &Mutex<WalkSnapshot>,
    snapshot_visited: &AtomicUsize,
) -> WalkResult {
    struct Item {
        abs: std::path::PathBuf,
        rel: String,
        depth: usize,
        rules: Vec<Arc<Gitignore>>,
    }

    let rules_left = AtomicUsize::new(MAX_RULES_TOTAL);
    let bytes_left = AtomicUsize::new(MAX_RULE_BYTES_TOTAL);
    let max_entries = opts.max_entries.max(1);

    let mut queue: VecDeque<Item> = VecDeque::new();
    let mut deferred: VecDeque<Item> = VecDeque::new();
    queue.push_back(Item {
        abs: root.to_path_buf(),
        rel: String::new(),
        depth: 0,
        rules: Vec::new(),
    });

    let mut out = Vec::new();
    let mut visited = 0usize;
    let mut reason: Option<String> = None;

    let check_stop = || -> Option<&'static str> {
        if cancel.load(Ordering::Acquire) {
            Some("cancelled")
        } else if timed_out.load(Ordering::Acquire) || Instant::now() >= deadline {
            Some("time")
        } else {
            None
        }
    };

    'outer: while let Some(cur) = queue.pop_front().or_else(|| deferred.pop_front()) {
        if let Some(why) = check_stop() {
            reason = Some(why.to_string());
            break;
        }
        let mut rules = cur.rules;
        if opts.respect_gitignore {
            match read_gitignore_safe(&cur.abs, &rules_left, &bytes_left) {
                Ok(Some(gi)) => rules.push(Arc::new(gi)),
                Ok(None) => {}
                Err(why) => {
                    reason = Some(why.to_string());
                    break;
                }
            }
        }

        let Some(mut children) = read_dir_no_links(&cur.abs) else {
            continue;
        };
        children.sort_by(|a, b| a.0.cmp(&b.0));

        let mut batch_added: Vec<WalkEntry> = Vec::new();
        for (name, kind) in children {
            if let Some(why) = check_stop() {
                reason = Some(why.to_string());
                break 'outer;
            }
            visited += 1;
            if visited > max_entries {
                reason = Some("limit".to_string());
                break 'outer;
            }
            let is_dir = match kind {
                EntryKind::Dir => true,
                EntryKind::File => false,
                EntryKind::Other => continue,
            };
            if is_dir && skip_dirs.contains(&name) {
                continue;
            }
            if name.starts_with('.') && !opts.include_hidden && !allow_names.contains(&name) {
                continue;
            }
            let rel = if cur.rel.is_empty() {
                name.clone()
            } else {
                format!("{}/{name}", cur.rel)
            };
            if exclude.is_excluded(&rel, &name) {
                continue;
            }
            let abs = cur.abs.join(&name);
            if opts.respect_gitignore && is_gitignored(&abs, is_dir, &rules) {
                continue;
            }

            if !opts.files_only || !is_dir {
                let entry = WalkEntry {
                    rel: rel.clone(),
                    name: name.clone(),
                    is_dir,
                };
                out.push(entry.clone());
                batch_added.push(entry);
            }

            if is_dir {
                let next_depth = cur.depth + 1;
                let within_depth = opts.max_depth.is_none_or(|d| next_depth < d);
                if within_depth {
                    let next = Item {
                        abs,
                        rel,
                        depth: next_depth,
                        rules: rules.clone(),
                    };
                    if defer_dirs.contains(&name) {
                        deferred.push_back(next);
                    } else {
                        queue.push_back(next);
                    }
                }
            }
        }
        if !batch_added.is_empty() {
            snapshot.lock().unwrap().entries.extend(batch_added);
        }
        snapshot_visited.store(visited, Ordering::Release);
    }

    WalkResult {
        entries: out,
        visited: visited.min(max_entries),
        truncated: reason.is_some(),
        reason,
    }
}

#[allow(clippy::too_many_arguments)]
fn run_parallel_walk(
    root: &Path,
    opts: &WalkOptions,
    deadline: Instant,
    cancel: &Arc<AtomicBool>,
    timed_out: &Arc<AtomicBool>,
    exclude: Arc<ExcludeMatcher>,
    allow_names: Arc<HashSet<String>>,
    skip_dirs: Arc<HashSet<String>>,
    snapshot: Arc<Mutex<WalkSnapshot>>,
    snapshot_visited: Arc<AtomicUsize>,
) -> (usize, Option<String>) {
    struct WorkItem {
        abs: std::path::PathBuf,
        rel: String,
        depth: usize,
        rules: Vec<Arc<Gitignore>>,
    }

    struct Shared {
        queue: Mutex<(VecDeque<WorkItem>, usize /* active workers */)>,
        cv: std::sync::Condvar,
        snapshot: Arc<Mutex<WalkSnapshot>>,
        visited: Arc<AtomicUsize>,
        stop: AtomicBool,
        reason: Mutex<Option<String>>,
        rules_left: AtomicUsize,
        bytes_left: AtomicUsize,
    }

    let max_entries = opts.max_entries.max(1);
    let threads = opts.threads.clamp(1, 4);
    let mut initial = VecDeque::new();
    initial.push_back(WorkItem {
        abs: root.to_path_buf(),
        rel: String::new(),
        depth: 0,
        rules: Vec::new(),
    });

    let shared = Arc::new(Shared {
        queue: Mutex::new((initial, 0)),
        cv: std::sync::Condvar::new(),
        snapshot,
        visited: snapshot_visited,
        stop: AtomicBool::new(false),
        reason: Mutex::new(None),
        rules_left: AtomicUsize::new(MAX_RULES_TOTAL),
        bytes_left: AtomicUsize::new(MAX_RULE_BYTES_TOTAL),
    });

    let set_reason = |shared: &Shared, why: &str| {
        shared.stop.store(true, Ordering::Release);
        let mut r = shared.reason.lock().unwrap();
        if r.is_none() {
            *r = Some(why.to_string());
        }
        shared.cv.notify_all();
    };

    let mut handles = Vec::with_capacity(threads);
    for idx in 0..threads {
        let shared = Arc::clone(&shared);
        let cancel = Arc::clone(cancel);
        let timed_out = Arc::clone(timed_out);
        let exclude = Arc::clone(&exclude);
        let allow_names = Arc::clone(&allow_names);
        let skip_dirs = Arc::clone(&skip_dirs);
        let respect_gitignore = opts.respect_gitignore;
        let include_hidden = opts.include_hidden;
        let max_depth = opts.max_depth;
        let files_only = opts.files_only;

        let handle = std::thread::Builder::new()
            .name(format!("machine-walk-{idx}"))
            .stack_size(safe_stack_size(512 * 1024))
            .spawn(move || loop {
                if shared.stop.load(Ordering::Acquire) {
                    break;
                }
                if cancel.load(Ordering::Acquire) {
                    set_reason(&shared, "cancelled");
                    break;
                }
                if timed_out.load(Ordering::Acquire) || Instant::now() >= deadline {
                    set_reason(&shared, "time");
                    break;
                }

                let item = {
                    let mut guard = shared.queue.lock().unwrap();
                    loop {
                        if shared.stop.load(Ordering::Acquire) {
                            return;
                        }
                        if let Some(it) = guard.0.pop_front() {
                            guard.1 += 1;
                            break Some(it);
                        }
                        if guard.1 == 0 {
                            break None;
                        }
                        let (g, _) = shared
                            .cv
                            .wait_timeout(guard, Duration::from_millis(20))
                            .unwrap();
                        guard = g;
                        if cancel.load(Ordering::Acquire) {
                            drop(guard);
                            set_reason(&shared, "cancelled");
                            return;
                        }
                        if timed_out.load(Ordering::Acquire) || Instant::now() >= deadline {
                            drop(guard);
                            set_reason(&shared, "time");
                            return;
                        }
                    }
                };
                let Some(cur) = item else {
                    shared.cv.notify_all();
                    break;
                };

                let mut rules = cur.rules;
                let mut local_entries = Vec::new();
                let mut local_dirs = Vec::new();

                let gitignore_ok = if respect_gitignore {
                    match read_gitignore_safe(&cur.abs, &shared.rules_left, &shared.bytes_left) {
                        Ok(Some(gi)) => {
                            rules.push(Arc::new(gi));
                            true
                        }
                        Ok(None) => true,
                        Err(why) => {
                            set_reason(&shared, why);
                            false
                        }
                    }
                } else {
                    true
                };

                if gitignore_ok {
                    if let Some(children) = read_dir_no_links(&cur.abs) {
                        for (name, kind) in children {
                            if shared.stop.load(Ordering::Acquire) {
                                break;
                            }
                            if cancel.load(Ordering::Acquire) {
                                set_reason(&shared, "cancelled");
                                break;
                            }
                            if timed_out.load(Ordering::Acquire) || Instant::now() >= deadline {
                                set_reason(&shared, "time");
                                break;
                            }
                            let count = shared.visited.fetch_add(1, Ordering::AcqRel) + 1;
                            if count > max_entries {
                                set_reason(&shared, "limit");
                                break;
                            }
                            let is_dir = match kind {
                                EntryKind::Dir => true,
                                EntryKind::File => false,
                                EntryKind::Other => continue,
                            };
                            if is_dir && skip_dirs.contains(&name) {
                                continue;
                            }
                            if name.starts_with('.')
                                && !include_hidden
                                && !allow_names.contains(&name)
                            {
                                continue;
                            }
                            let rel = if cur.rel.is_empty() {
                                name.clone()
                            } else {
                                format!("{}/{name}", cur.rel)
                            };
                            if exclude.is_excluded(&rel, &name) {
                                continue;
                            }
                            let abs = cur.abs.join(&name);
                            if respect_gitignore && is_gitignored(&abs, is_dir, &rules) {
                                continue;
                            }
                            if !files_only || !is_dir {
                                local_entries.push(WalkEntry {
                                    rel: rel.clone(),
                                    name: name.clone(),
                                    is_dir,
                                });
                            }
                            if is_dir {
                                let next_depth = cur.depth + 1;
                                if max_depth.is_none_or(|d| next_depth < d) {
                                    local_dirs.push(WorkItem {
                                        abs,
                                        rel,
                                        depth: next_depth,
                                        rules: rules.clone(),
                                    });
                                }
                            }
                        }
                    }
                }

                if !local_entries.is_empty() {
                    shared
                        .snapshot
                        .lock()
                        .unwrap()
                        .entries
                        .extend(local_entries);
                }
                {
                    let mut guard = shared.queue.lock().unwrap();
                    if !shared.stop.load(Ordering::Acquire) {
                        guard.0.extend(local_dirs);
                    }
                    guard.1 -= 1;
                    shared.cv.notify_all();
                }
            });
        if let Ok(h) = handle {
            handles.push(h);
        }
    }

    for h in handles {
        let _ = h.join();
    }

    let reason = shared.reason.lock().unwrap().clone();
    let visited = shared.visited.load(Ordering::Acquire).min(max_entries);
    (visited, reason)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "machine-io-walk-{tag}-{}-{}",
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
    async fn respects_gitignore_excludes_and_bracket_escapes() {
        let root = temp_dir("basic");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("ignored_dir")).unwrap();
        fs::write(root.join(".gitignore"), "ignored_dir/\n*.log\n").unwrap();
        fs::write(root.join("README.md"), "hi").unwrap();
        fs::write(root.join("debug.log"), "noise").unwrap();
        fs::write(root.join("src/index.ts"), "").unwrap();
        fs::write(root.join("ignored_dir/a.ts"), "").unwrap();

        let res = walk_dir(
            WalkOptions {
                dir: root.to_str().unwrap().to_string(),
                mode: WalkMode::Parallel,
                respect_gitignore: true,
                sort: true,
                ..Default::default()
            },
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();
        let rels: Vec<&str> = res.entries.iter().map(|e| e.rel.as_str()).collect();
        assert!(rels.contains(&"README.md"));
        assert!(rels.contains(&"src/index.ts"));
        assert!(!rels.contains(&"debug.log"));
        assert!(!rels.contains(&"ignored_dir/a.ts"));

        // Bracket escapes inside exclude_globs
        let bdir = temp_dir("brackets");
        for name in ["x]y", "x-y", "xby", "xay", "x\\y"] {
            fs::write(bdir.join(name), "").unwrap();
        }
        let res2 = walk_dir(
            WalkOptions {
                dir: bdir.to_str().unwrap().to_string(),
                mode: WalkMode::Bfs,
                respect_gitignore: false,
                exclude_globs: vec![r"x[\]]y".into(), r"x[a\-z]y".into(), r"x[\\]y".into()],
                ..Default::default()
            },
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();
        let names: Vec<&str> = res2.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["xby"]);

        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(&bdir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn never_follows_symlinked_gitignore() {
        let root = temp_dir("symlink-gi");
        let outside = temp_dir("symlink-gi-out");
        fs::write(outside.join("ext"), "README.md\n").unwrap();
        fs::write(root.join("README.md"), "ok").unwrap();
        std::os::unix::fs::symlink(outside.join("ext"), root.join(".gitignore")).unwrap();

        let res = walk_dir(
            WalkOptions {
                dir: root.to_str().unwrap().to_string(),
                mode: WalkMode::Bfs,
                respect_gitignore: true,
                ..Default::default()
            },
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();
        assert!(res.entries.iter().any(|e| e.rel == "README.md"));

        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(&outside).unwrap();
    }
}
