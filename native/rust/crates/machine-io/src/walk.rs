//! Bounded directory walker with symlink-safe `.gitignore` parsing,
//! linear-time exclude globs, depth/entry caps, and hung-mount timeout
//! isolation.
//!
//! Supports both bounded parallel traversal (via `ignore::WalkBuilder` / worker
//! threads) and deterministic breadth-first (`bfs`) traversal with optional
//! deferred directory names and exact name ordering.

#[cfg(unix)]
use crate::clear_errno;
use crate::work::WorkToken;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
#[cfg(unix)]
use machine_sys::open_no_links;
use machine_sys::{safe_stack_size, SysError};
use std::collections::{HashSet, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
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
    /// Folders whose names could not be read, or not all of them (not those
    /// that were gone).
    pub unreadable: usize,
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

/// How many names of a folder are read before they are published, so that a
/// walk stopped within a large folder keeps what it read of it.
const NAMES_CHUNK: usize = 1024;

struct NamesChunk {
    names: Vec<(String, EntryKind)>,
    next: AfterChunk,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AfterChunk {
    /// Names may be left, or the reading was stopped.
    More,
    End,
    Failed,
}

/// Why a folder's names are not read.
enum NoNames {
    /// Removed or replaced since its parent named it.
    Gone,
    Unreadable,
}

/// An open folder whose names are read a chunk at a time.
#[cfg(unix)]
struct FolderNames(*mut libc::DIR);

#[cfg(unix)]
impl Drop for FolderNames {
    fn drop(&mut self) {
        unsafe { libc::closedir(self.0) };
    }
}

#[cfg(unix)]
impl FolderNames {
    fn open(dir: &Path) -> Result<Self, NoNames> {
        let dir_str = dir.to_str().ok_or(NoNames::Unreadable)?;
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW;
        let opened = open_no_links(dir_str, flags, 0).map_err(|e| match e.code {
            "ENOENT" | "ENOTDIR" | "ELOOP" => NoNames::Gone,
            _ => NoNames::Unreadable,
        })?;
        let dir_ptr = unsafe { libc::fdopendir(opened.fd) };
        if dir_ptr.is_null() {
            unsafe { libc::close(opened.fd) };
            return Err(NoNames::Unreadable);
        }
        Ok(Self(dir_ptr))
    }

    fn next_chunk(&mut self, max: usize, stopped: impl Fn() -> bool) -> NamesChunk {
        use std::ffi::CStr;

        let dirfd = unsafe { libc::dirfd(self.0) };
        let mut names = Vec::new();
        let next = loop {
            if names.len() >= max || stopped() {
                break AfterChunk::More;
            }
            clear_errno();
            let ent = unsafe { libc::readdir(self.0) };
            if ent.is_null() {
                break match std::io::Error::last_os_error().raw_os_error() {
                    None | Some(0) => AfterChunk::End,
                    Some(_) => AfterChunk::Failed,
                };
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
                    let ft = crate::mode::of(&st) & crate::mode::FMT;
                    if ft == crate::mode::DIR {
                        EntryKind::Dir
                    } else if ft == crate::mode::REG {
                        EntryKind::File
                    } else {
                        EntryKind::Other
                    }
                }
                _ => EntryKind::Other,
            };
            names.push((name.to_string(), kind));
        };
        NamesChunk { names, next }
    }
}

/// An open folder whose names are read a chunk at a time.
#[cfg(not(unix))]
struct FolderNames(std::fs::ReadDir);

#[cfg(not(unix))]
impl FolderNames {
    fn open(dir: &Path) -> Result<Self, NoNames> {
        std::fs::read_dir(dir).map(Self).map_err(|e| {
            use std::io::ErrorKind::{NotADirectory, NotFound};
            match e.kind() {
                NotFound | NotADirectory => NoNames::Gone,
                _ => NoNames::Unreadable,
            }
        })
    }

    fn next_chunk(&mut self, max: usize, stopped: impl Fn() -> bool) -> NamesChunk {
        let mut names = Vec::new();
        let next = loop {
            if names.len() >= max || stopped() {
                break AfterChunk::More;
            }
            let ent = match self.0.next() {
                None => break AfterChunk::End,
                Some(Err(_)) => break AfterChunk::Failed,
                Some(Ok(ent)) => ent,
            };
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
            names.push((name.to_string(), kind));
        };
        NamesChunk { names, next }
    }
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

#[derive(Default)]
struct WalkSnapshot {
    entries: Vec<WalkEntry>,
    completed: bool,
}

/// What the walk's threads and the caller waiting for them share.
struct WalkShared {
    opts: WalkOptions,
    exclude: ExcludeMatcher,
    allow_names: HashSet<String>,
    skip_dirs: HashSet<String>,
    defer_dirs: HashSet<String>,
    deadline: Instant,
    cancel: Arc<AtomicBool>,
    snapshot: Mutex<WalkSnapshot>,
    visited: AtomicUsize,
    unreadable: AtomicUsize,
    rules_left: AtomicUsize,
    bytes_left: AtomicUsize,
    /// Why the walk ended early, the first reason of any thread.
    reason: OnceLock<&'static str>,
}

/// A folder to walk, with the ignore rules of those above it.
struct Folder {
    abs: std::path::PathBuf,
    rel: String,
    name: String,
    depth: usize,
    rules: Vec<Arc<Gitignore>>,
}

impl WalkShared {
    fn new(opts: WalkOptions, cancel: Arc<AtomicBool>) -> Self {
        let set = |names: &[String]| names.iter().cloned().collect();
        Self {
            exclude: ExcludeMatcher::compile(&opts.exclude_globs),
            allow_names: set(&opts.allow_names),
            skip_dirs: set(&opts.skip_dirs),
            defer_dirs: set(&opts.defer_dirs),
            deadline: Instant::now() + Duration::from_millis(opts.timeout_ms.max(1)),
            cancel,
            snapshot: Mutex::default(),
            visited: AtomicUsize::new(0),
            unreadable: AtomicUsize::new(0),
            rules_left: AtomicUsize::new(MAX_RULES_TOTAL),
            bytes_left: AtomicUsize::new(MAX_RULE_BYTES_TOTAL),
            reason: OnceLock::new(),
            opts,
        }
    }

    fn max_entries(&self) -> usize {
        self.opts.max_entries.max(1)
    }

    /// Whether the walk ended early, by now also for its caller or its time.
    fn stopped(&self) -> bool {
        if self.reason.get().is_some() {
            return true;
        }
        if self.cancel.load(Ordering::Acquire) {
            self.stop("cancelled");
        } else if Instant::now() >= self.deadline {
            self.stop("time");
        } else {
            return false;
        }
        true
    }

    fn stop(&self, why: &'static str) {
        let _ = self.reason.set(why);
    }

    fn result(&self, mut entries: Vec<WalkEntry>) -> WalkResult {
        if self.opts.sort {
            entries.sort_by(|a, b| a.rel.cmp(&b.rel));
        }
        let reason = self.reason.get();
        WalkResult {
            entries,
            visited: self.visited.load(Ordering::Acquire).min(self.max_entries()),
            unreadable: self.unreadable.load(Ordering::Acquire),
            truncated: reason.is_some(),
            reason: reason.map(|why| why.to_string()),
        }
    }

    /// Publishes what `folder` holds and returns the folders in it to walk,
    /// both in name order when `ordered` (only one thread may walk then).
    fn walk_folder(&self, folder: Folder, ordered: bool) -> Vec<Folder> {
        let mut rules = folder.rules;
        if self.opts.respect_gitignore {
            match read_gitignore_safe(&folder.abs, &self.rules_left, &self.bytes_left) {
                Ok(Some(gi)) => rules.push(Arc::new(gi)),
                Ok(None) => {}
                Err(why) => {
                    self.stop(why);
                    return Vec::new();
                }
            }
        }
        let mut names = match FolderNames::open(&folder.abs) {
            Ok(names) => names,
            Err(NoNames::Gone) => return Vec::new(),
            Err(NoNames::Unreadable) => {
                self.unreadable.fetch_add(1, Ordering::AcqRel);
                return Vec::new();
            }
        };
        let first = self.snapshot.lock().unwrap().entries.len();
        let mut below = Vec::new();
        loop {
            // One name more than may be looked at tells that there is more.
            let left = self
                .max_entries()
                .saturating_sub(self.visited.load(Ordering::Acquire));
            let chunk = names.next_chunk(NAMES_CHUNK.min(left + 1), || self.stopped());
            let mut entries = Vec::new();
            for (name, kind) in chunk.names {
                if self.visited.fetch_add(1, Ordering::AcqRel) >= self.max_entries() {
                    self.stop("limit");
                    break;
                }
                let is_dir = match kind {
                    EntryKind::Dir => true,
                    EntryKind::File => false,
                    EntryKind::Other => continue,
                };
                if is_dir && self.skip_dirs.contains(&name) {
                    continue;
                }
                if name.starts_with('.')
                    && !self.opts.include_hidden
                    && !self.allow_names.contains(&name)
                {
                    continue;
                }
                let rel = if folder.rel.is_empty() {
                    name.clone()
                } else {
                    format!("{}/{name}", folder.rel)
                };
                if self.exclude.is_excluded(&rel, &name) {
                    continue;
                }
                let abs = folder.abs.join(&name);
                if self.opts.respect_gitignore && is_gitignored(&abs, is_dir, &rules) {
                    continue;
                }
                if !self.opts.files_only || !is_dir {
                    entries.push(WalkEntry {
                        rel: rel.clone(),
                        name: name.clone(),
                        is_dir,
                    });
                }
                let depth = folder.depth + 1;
                if is_dir && self.opts.max_depth.is_none_or(|max| depth < max) {
                    below.push(Folder {
                        abs,
                        rel,
                        name,
                        depth,
                        rules: rules.clone(),
                    });
                }
            }
            self.snapshot.lock().unwrap().entries.extend(entries);
            if chunk.next == AfterChunk::Failed {
                self.unreadable.fetch_add(1, Ordering::AcqRel);
            }
            if chunk.next != AfterChunk::More || self.stopped() {
                break;
            }
        }
        if ordered {
            self.snapshot.lock().unwrap().entries[first..].sort_by(|a, b| a.name.cmp(&b.name));
            below.sort_by(|a, b| a.name.cmp(&b.name));
        }
        below
    }
}

/// Walks `opts.dir` bounded by `max_entries`, `max_depth`, `timeout_ms`, and
/// `work`, returning discovered entries without following symbolic links.
pub async fn walk_dir(opts: WalkOptions, work: WorkToken) -> Result<WalkResult, SysError> {
    if opts.dir.is_empty() || opts.dir.contains('\0') {
        return Err(SysError::invalid("walkDir", Some(&opts.dir)));
    }
    let dir = opts.dir.clone();
    let shared = Arc::new(WalkShared::new(opts, work.flag()));
    if work.is_cancelled() {
        shared.stop("cancelled");
        return Ok(shared.result(Vec::new()));
    }

    let (tx, mut rx) = tokio::sync::oneshot::channel::<Result<WalkResult, SysError>>();
    let walker = Arc::clone(&shared);
    let running = work.running();
    std::thread::Builder::new()
        .name("machine-walk".to_string())
        .stack_size(safe_stack_size(512 * 1024))
        .spawn(move || {
            let _running = running;
            let res = run_walk(&walker);
            // Drained, marked and sent under one lock, so that the caller never
            // sees a drained snapshot without the result.
            let mut snapshot = walker.snapshot.lock().unwrap();
            let entries = std::mem::take(&mut snapshot.entries);
            snapshot.completed = true;
            let _ = tx.send(res.map(|()| walker.result(entries)));
        })
        .map_err(|e| SysError::from_io(e, "spawn", Some(&dir)))?;

    let ended = || SysError::with_code("EIO", "walkDir", Some(&dir));
    let poll = Duration::from_millis(25);
    while !shared.stopped() {
        let left = shared.deadline.saturating_duration_since(Instant::now());
        if let Ok(res) = tokio::time::timeout(left.min(poll), &mut rx).await {
            return res.map_err(|_| ended())?;
        }
    }
    // Its threads stop at their next check; one in a call on a dead mount does
    // not, and what was found so far is the answer.
    if let Ok(res) = tokio::time::timeout(Duration::from_millis(40), &mut rx).await {
        return res.map_err(|_| ended())?;
    }
    let entries = {
        let snapshot = shared.snapshot.lock().unwrap();
        if snapshot.completed {
            return rx.try_recv().map_err(|_| ended())?;
        }
        snapshot.entries.clone()
    };
    Ok(shared.result(entries))
}

fn run_walk(shared: &Arc<WalkShared>) -> Result<(), SysError> {
    let dir = &shared.opts.dir;
    let meta = std::fs::metadata(dir).map_err(|e| SysError::from_io(e, "stat", Some(dir)))?;
    if !meta.is_dir() {
        return Err(SysError::with_code("ENOTDIR", "stat", Some(dir)));
    }
    let abs =
        std::fs::canonicalize(dir).map_err(|e| SysError::from_io(e, "realpath", Some(dir)))?;
    let root = Folder {
        abs,
        rel: String::new(),
        name: String::new(),
        depth: 0,
        rules: Vec::new(),
    };
    let opts = &shared.opts;
    if opts.mode == WalkMode::Parallel && shared.defer_dirs.is_empty() && opts.threads > 1 {
        run_parallel_walk(shared, root);
    } else {
        run_bfs_walk(shared, root);
    }
    Ok(())
}

fn run_bfs_walk(shared: &WalkShared, root: Folder) {
    let mut queue = VecDeque::from([root]);
    let mut deferred = VecDeque::new();
    while let Some(folder) = queue.pop_front().or_else(|| deferred.pop_front()) {
        if shared.stopped() {
            return;
        }
        for below in shared.walk_folder(folder, true) {
            if shared.defer_dirs.contains(&below.name) {
                deferred.push_back(below);
            } else {
                queue.push_back(below);
            }
        }
    }
}

fn run_parallel_walk(shared: &Arc<WalkShared>, root: Folder) {
    #[derive(Default)]
    struct Queue {
        folders: VecDeque<Folder>,
        active: usize,
    }

    let queue = Arc::new((
        Mutex::new(Queue {
            folders: VecDeque::from([root]),
            active: 0,
        }),
        Condvar::new(),
    ));
    let work = |shared: &WalkShared, queue: &(Mutex<Queue>, Condvar)| {
        let (state, changed) = queue;
        let mut guard = state.lock().unwrap();
        while !shared.stopped() {
            let Some(folder) = guard.folders.pop_front() else {
                if guard.active == 0 {
                    break;
                }
                let step = Duration::from_millis(20);
                guard = changed.wait_timeout(guard, step).unwrap().0;
                continue;
            };
            guard.active += 1;
            drop(guard);
            let below = shared.walk_folder(folder, false);
            guard = state.lock().unwrap();
            guard.folders.extend(below);
            guard.active -= 1;
            changed.notify_all();
        }
        changed.notify_all();
    };

    let mut handles = Vec::new();
    for idx in 1..shared.opts.threads.min(4) {
        let (shared, queue) = (Arc::clone(shared), Arc::clone(&queue));
        let handle = std::thread::Builder::new()
            .name(format!("machine-walk-{idx}"))
            .stack_size(safe_stack_size(512 * 1024))
            .spawn(move || work(&shared, &queue));
        handles.extend(handle);
    }
    // This thread walks too, so a walk ends also when no other can be started,
    // and joins the others: it runs as long as any of them does.
    work(shared, &queue);
    for handle in handles {
        let _ = handle.join();
    }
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
            WorkToken::default(),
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
            WorkToken::default(),
        )
        .await
        .unwrap();
        let names: Vec<&str> = res2.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["xby"]);

        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(&bdir).unwrap();
    }

    fn walk(dir: &Path, mode: WalkMode) -> WalkOptions {
        WalkOptions {
            dir: dir.to_str().unwrap().to_string(),
            mode,
            respect_gitignore: false,
            ..Default::default()
        }
    }

    /// A stop within one folder takes effect there, and keeps what was read.
    #[test]
    fn stops_within_a_large_folder_with_what_it_read() {
        let root = fs::canonicalize(temp_dir("large")).unwrap();
        for i in 0..3 * NAMES_CHUNK {
            fs::write(root.join(format!("f{i:05}")), "").unwrap();
        }
        let read = |max: usize, stop_after: usize| {
            let asked = std::cell::Cell::new(0);
            let mut names = FolderNames::open(&root).ok().unwrap();
            let chunk = names.next_chunk(max, || {
                asked.set(asked.get() + 1);
                asked.get() > stop_after
            });
            chunk.names.len()
        };
        assert_eq!(read(10, usize::MAX), 10);
        assert!((1..=20).contains(&read(usize::MAX, 20)));

        for mode in [WalkMode::Bfs, WalkMode::Parallel] {
            let opts = WalkOptions {
                max_entries: 2 * NAMES_CHUNK,
                ..walk(&root, mode)
            };
            let shared = Arc::new(WalkShared::new(opts, Arc::default()));
            run_walk(&shared).unwrap();
            let entries = std::mem::take(&mut shared.snapshot.lock().unwrap().entries);
            let res = shared.result(entries);
            assert_eq!(res.entries.len(), 2 * NAMES_CHUNK);
            assert_eq!(res.visited, 2 * NAMES_CHUNK);
            assert_eq!(res.reason.as_deref(), Some("limit"));
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn counts_unreadable_folders_and_tells_when_its_threads_ended() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_dir("unreadable");
        fs::create_dir(root.join("closed")).unwrap();
        fs::write(root.join("a"), "").unwrap();
        fs::set_permissions(root.join("closed"), fs::Permissions::from_mode(0o000)).unwrap();
        let as_root = unsafe { libc::geteuid() } == 0;
        let work = WorkToken::default();
        let res = walk_dir(walk(&root, WalkMode::Parallel), work.clone())
            .await
            .unwrap();
        assert_eq!(res.unreadable, usize::from(!as_root));
        assert!(!res.truncated);
        work.idle().await;

        let hung = work.running();
        let idle = tokio::time::timeout(Duration::from_millis(20), work.idle()).await;
        assert!(idle.is_err());
        drop(hung);
        work.idle().await;
        fs::set_permissions(root.join("closed"), fs::Permissions::from_mode(0o700)).unwrap();
        fs::remove_dir_all(&root).unwrap();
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
            WorkToken::default(),
        )
        .await
        .unwrap();
        assert!(res.entries.iter().any(|e| e.rel == "README.md"));

        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(&outside).unwrap();
    }
}
