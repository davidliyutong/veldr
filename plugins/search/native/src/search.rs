// Core directory walk and streaming file search backed by `ignore`,
// `grep-searcher`, and `regex` with bounded memory, file/line/result limits,
// bounded parallel file scanning, cancellation, deadline enforcement, and
// deterministic UTF-8 byte-order output.
use std::collections::VecDeque;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::{Duration, Instant};

use grep_searcher::{BinaryDetection, MmapChoice, Searcher, SearcherBuilder, Sink, SinkMatch};
use ignore::gitignore::{Gitignore, GitignoreBuilder};

use crate::excerpt::{decode_lossy_1to1, excerpt, MAX_PREVIEW};
use crate::pattern::{GlobMatcher, MatchAbort, QueryMatcher, DEFAULT_IGNORED_DIRS, VCS_DIRS};

/// Maximum size of a single searched file (4 MiB).
pub const MAX_FILE_SIZE: u64 = 4 << 20;
/// Maximum number of regular files read in one search (100,000).
pub const MAX_FILES: usize = 100_000;
/// Maximum line length searched/returned (256 KiB); longer matching lines are
/// skipped and counted in `skipped_long_lines`.
pub const MAX_LINE_BYTES: usize = 256 << 10;

/// Candidate file count up to which searches stay inline on the coordinator
/// thread with zero thread-spawn overhead.
const PARALLEL_THRESHOLD: usize = 16;
/// Upper bound on scoped file-scanning workers per search.
const MAX_WORKERS: usize = 4;
/// Smaller initial batches fan out medium trees across workers quickly before
/// ramping up to `STEADY_BATCH_SIZE` to amortize queue locking on large trees.
const INITIAL_BATCH_SIZE: usize = 4;
const STEADY_BATCH_SIZE: usize = 16;
const INITIAL_BATCH_COUNT: usize = 8;
/// Maximum candidate batches buffered between coordinator and workers.
const WORK_QUEUE_CAPACITY: usize = 32;
/// Maximum time a blocked queue waiter sleeps before rechecking cancel/deadline.
const QUEUE_WAIT_SLICE: Duration = Duration::from_millis(10);

/// Safety bounds on ignore files (`.gitignore`, `.ignore`, `.rgignore`).
const MAX_IGNORE_FILE_BYTES: u64 = 128 << 10;
const MAX_IGNORE_TOTAL_BYTES: usize = 4 << 20;
const MAX_IGNORE_TOTAL_RULES: usize = 8192;
/// Marks a repository's root: a directory, or a file in a worktree or submodule.
const REPOSITORY_MARKER: &str = ".git";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchCursor {
    pub path: String,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct SearchOptions {
    pub dir: String,
    pub query: String,
    pub regex: bool,
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub no_ignore: bool,
    pub includes: Vec<String>,
    pub excludes: Vec<String>,
    pub max_results: usize,
    pub timeout_ms: u64,
    pub max_file_size: u64,
    pub max_files: usize,
    pub max_line_bytes: usize,
    pub cursor: Option<SearchCursor>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchMatch {
    pub line: u32,
    pub col: u32,
    pub preview: String,
    pub ranges: Vec<Vec<u32>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchFile {
    pub path: String,
    pub matches: Vec<SearchMatch>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchOutput {
    pub engine: String,
    pub files: Vec<SearchFile>,
    pub match_count: u32,
    pub truncated: Option<bool>,
    pub reason: Option<String>,
    pub skipped_long_lines: Option<u32>,
    pub next_cursor: Option<SearchCursor>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopReason {
    MaxResults,
    Timeout,
    MaxFiles,
    Rules,
    LongLine,
}

impl StopReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::MaxResults => "max_results",
            Self::Timeout => "timeout",
            Self::MaxFiles => "max_files",
            Self::Rules => "rules",
            Self::LongLine => "long_line",
        }
    }
}

enum FileHit {
    Match {
        item: SearchMatch,
        span_count: usize,
    },
    SkippedLongLine,
}

struct CollectedFile {
    seq: usize,
    path: String,
    hits: Vec<FileHit>,
    /// Set when scanning this file stopped at `max_results`; resuming from
    /// `(path, line)` continues strictly after that line.
    stopped_after_line: Option<u32>,
}

#[derive(Default)]
struct Found {
    files: Vec<CollectedFile>,
    match_count: usize,
    max_match_seq: usize,
}

/// What a running search shares with the thread that waits for it. A search
/// stuck in a filesystem call never holds `found`, so its waiter can still
/// take the matches.
pub struct SearchState {
    cancelled: AtomicBool,
    max_results: AtomicUsize,
    found: Mutex<Found>,
}

impl Default for SearchState {
    fn default() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            max_results: AtomicUsize::new(usize::MAX),
            found: Mutex::new(Found::default()),
        }
    }
}

impl SearchState {
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    /// Gives up on the search at its deadline and takes what it found.
    pub fn expire(&self) -> SearchOutput {
        self.cancel();
        self.take(Some(StopReason::Timeout), None)
    }

    fn take(&self, stopped: Option<StopReason>, max_files_cutoff: Option<usize>) -> SearchOutput {
        let mut found =
            std::mem::take(&mut *self.found.lock().unwrap_or_else(PoisonError::into_inner));
        let max_results = self.max_results.load(Ordering::Acquire);

        // Trim in deterministic traversal order (= UTF-8 raw byte order) so
        // parallel overshoot yields the exact same prefix and resume cursor
        // as single-threaded traversal.
        if let Some(max_seq) = max_files_cutoff {
            found.files.retain(|f| f.seq <= max_seq);
        }
        found.files.sort_by_key(|f| f.seq);

        let mut kept_files: Vec<SearchFile> = Vec::with_capacity(found.files.len());
        let mut match_count: usize = 0;
        let mut skipped_long_lines: u32 = 0;
        let mut next_cursor: Option<SearchCursor> = None;

        for cf in found.files {
            if next_cursor.is_some() {
                break;
            }
            let mut file_matches: Vec<SearchMatch> = Vec::new();
            for hit in cf.hits {
                match hit {
                    FileHit::SkippedLongLine => {
                        skipped_long_lines = skipped_long_lines.saturating_add(1);
                    }
                    FileHit::Match { item, span_count } => {
                        if max_results == 0 {
                            next_cursor = Some(SearchCursor {
                                path: cf.path.clone(),
                                line: item.line.saturating_sub(1),
                            });
                            break;
                        }
                        let left = max_results.saturating_sub(match_count);
                        if match_count > 0 && span_count > left {
                            // Keep lines atomic: do not split a line across pages.
                            next_cursor = Some(SearchCursor {
                                path: cf.path.clone(),
                                line: item.line.saturating_sub(1),
                            });
                            break;
                        }
                        let line_no = item.line;
                        match_count += span_count;
                        file_matches.push(item);
                        if match_count >= max_results {
                            next_cursor = Some(SearchCursor {
                                path: cf.path.clone(),
                                line: line_no,
                            });
                            break;
                        }
                    }
                }
            }
            if next_cursor.is_none() {
                if let Some(stopped_line) = cf.stopped_after_line {
                    next_cursor = Some(SearchCursor {
                        path: cf.path.clone(),
                        line: stopped_line,
                    });
                }
            }
            if !file_matches.is_empty() {
                kept_files.push(SearchFile {
                    path: cf.path,
                    matches: file_matches,
                });
            }
        }

        // Priority mirrors single-threaded run_inline:
        // Timeout > MaxResults (within 0..=max_files_cutoff) > MaxFiles / Rules > LongLine.
        let reason = if stopped == Some(StopReason::Timeout) {
            next_cursor = None;
            Some(StopReason::Timeout)
        } else if next_cursor.is_some() {
            Some(StopReason::MaxResults)
        } else {
            stopped.or((skipped_long_lines > 0).then_some(StopReason::LongLine))
        };
        SearchOutput {
            engine: "native".to_string(),
            files: kept_files,
            match_count: match_count.min(u32::MAX as usize) as u32,
            truncated: reason.map(|_| true),
            reason: reason.map(|r| r.as_str().to_string()),
            skipped_long_lines: (skipped_long_lines > 0).then_some(skipped_long_lines),
            next_cursor,
        }
    }

    /// Records a file with at least one match, skipped long line, or page cutoff.
    /// Returns `Some(cutoff_seq)` once cumulative matches reach `max_results`
    /// or this file alone hit `max_results`.
    fn record_file(
        &self,
        file: CollectedFile,
        file_matches: usize,
        max_results: usize,
    ) -> Option<usize> {
        let mut found = self.found.lock().unwrap_or_else(PoisonError::into_inner);
        let file_stopped = file.stopped_after_line.is_some();
        let seq = file.seq;
        if file_matches > 0 {
            found.match_count = found.match_count.saturating_add(file_matches);
            if seq > found.max_match_seq {
                found.max_match_seq = seq;
            }
        }
        let mut cutoff = (found.match_count >= max_results
            && (max_results > 0 || file_matches > 0))
            .then_some(found.max_match_seq);
        if file_stopped {
            cutoff = Some(cutoff.map_or(seq, |c| c.min(seq)));
        }
        found.files.push(file);
        cutoff
    }
}

#[derive(Debug)]
pub enum SearchError {
    BadRegex(String),
    Cancelled,
    NotFound(String),
    NotDir(String),
    Denied(String),
    Failed(String),
}

struct FileSink<'a> {
    matcher: &'a QueryMatcher,
    cancelled: &'a AtomicBool,
    deadline: Instant,
    max_line_bytes: usize,
    max_results: usize,
    allow_first_overflow: bool,
    after_line: u32,
    match_count: usize,
    hits: Vec<FileHit>,
    cancelled_hit: bool,
    timed_out: bool,
    stopped_after_line: Option<u32>,
    seq: usize,
    cutoff_seq: Option<&'a AtomicUsize>,
}

impl Sink for FileSink<'_> {
    type Error = io::Error;

    fn matched(&mut self, _searcher: &Searcher, mat: &SinkMatch<'_>) -> Result<bool, Self::Error> {
        if self.cancelled.load(Ordering::Relaxed) {
            self.cancelled_hit = true;
            return Ok(false);
        }
        if Instant::now() >= self.deadline {
            self.timed_out = true;
            return Ok(false);
        }
        if let Some(cutoff) = self.cutoff_seq {
            if self.seq > cutoff.load(Ordering::Relaxed) {
                return Ok(false);
            }
        }

        let line_no = mat.line_number().unwrap_or(0).min(u64::from(u32::MAX)) as u32;
        if line_no <= self.after_line {
            return Ok(true);
        }

        let mut line = mat.bytes();
        if line.last() == Some(&b'\n') {
            line = &line[..line.len() - 1];
        }
        let had_cr = line.last() == Some(&b'\r');
        if had_cr {
            line = &line[..line.len() - 1];
        }

        if line.len() > self.max_line_bytes {
            if had_cr {
                // `grep-regex` excludes `\n` but leaves `\r` matchable by `\s`,
                // `[^a]`, etc.; verify the stripped line itself matches before
                // counting a long-line skip.
                match self
                    .matcher
                    .has_match_bounded(line, self.cancelled, self.deadline)
                {
                    Ok(true) => {}
                    Ok(false) => return Ok(true),
                    Err(MatchAbort::Cancelled) => {
                        self.cancelled_hit = true;
                        return Ok(false);
                    }
                    Err(MatchAbort::TimedOut) => {
                        self.timed_out = true;
                        return Ok(false);
                    }
                }
            }
            self.hits.push(FileHit::SkippedLongLine);
            return Ok(true);
        }

        if self.max_results == 0 {
            match self
                .matcher
                .has_match_bounded(line, self.cancelled, self.deadline)
            {
                Ok(true) => {
                    self.stopped_after_line = Some(line_no.saturating_sub(1));
                    return Ok(false);
                }
                Ok(false) => return Ok(true),
                Err(MatchAbort::Cancelled) => {
                    self.cancelled_hit = true;
                    return Ok(false);
                }
                Err(MatchAbort::TimedOut) => {
                    self.timed_out = true;
                    return Ok(false);
                }
            }
        }

        let left = self.max_results.saturating_sub(self.match_count);
        let first_line_of_page = self.match_count == 0 && self.allow_first_overflow;
        let span_cap = if first_line_of_page {
            self.max_results.max(MAX_PREVIEW)
        } else {
            left.saturating_add(1)
        };

        let spans =
            match self
                .matcher
                .line_matches_bounded(line, span_cap, self.cancelled, self.deadline)
            {
                Ok(s) => s,
                Err(MatchAbort::Cancelled) => {
                    self.cancelled_hit = true;
                    return Ok(false);
                }
                Err(MatchAbort::TimedOut) => {
                    self.timed_out = true;
                    return Ok(false);
                }
            };
        if spans.is_empty() {
            return Ok(true);
        }
        if !first_line_of_page && spans.len() > left {
            // Stop cleanly before this straddling line so the next page emits it whole.
            self.stopped_after_line = Some(line_no.saturating_sub(1));
            return Ok(false);
        }

        let ex = excerpt(line, &spans);
        self.hits.push(FileHit::Match {
            item: SearchMatch {
                line: line_no,
                col: ex.col,
                preview: ex.preview,
                ranges: ex.ranges,
            },
            span_count: spans.len(),
        });
        self.match_count += spans.len();
        if self.match_count >= self.max_results {
            self.stopped_after_line = Some(line_no);
            return Ok(false);
        }
        Ok(true)
    }
}

fn rel_posix(root: &Path, entry_path: &Path) -> Option<String> {
    let rel = entry_path.strip_prefix(root).ok()?;
    let bytes = rel.as_os_str().as_encoded_bytes();
    if bytes.is_empty() {
        return None;
    }
    let decoded = decode_lossy_1to1(bytes);
    #[cfg(windows)]
    let decoded = decoded.replace('\\', "/");
    let trimmed = decoded.strip_prefix("./").unwrap_or(&decoded);
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn open_regular_nonblocking(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        opts.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_NOCTTY);
    }
    opts.open(path)
}

/// The ignore files exceed the budget: which files they name is unknown, so
/// the search has to stop.
struct RuleLimit;

struct IgnoreBudget {
    rules_left: usize,
    bytes_left: usize,
}

impl IgnoreBudget {
    fn new() -> Self {
        Self {
            rules_left: MAX_IGNORE_TOTAL_RULES,
            bytes_left: MAX_IGNORE_TOTAL_BYTES,
        }
    }
}

/// Reads one ignore file without following symlinks or blocking on FIFOs;
/// one that cannot be read has no rules.
fn read_ignore_file_safe(
    dir: &Path,
    filename: &str,
    budget: &mut IgnoreBudget,
) -> Result<Option<Gitignore>, RuleLimit> {
    let path = dir.join(filename);
    let Ok(file) = open_regular_nonblocking(&path) else {
        return Ok(None);
    };
    let Ok(meta) = file.metadata() else {
        return Ok(None);
    };
    if !meta.file_type().is_file() {
        return Ok(None);
    }
    #[cfg(unix)]
    if meta.nlink() != 1 {
        return Ok(None);
    }
    let limit = MAX_IGNORE_FILE_BYTES.min(budget.bytes_left as u64);
    let mut buf = Vec::new();
    if file.take(limit + 1).read_to_end(&mut buf).is_err() {
        return Ok(None);
    }
    if buf.len() as u64 > limit {
        return Err(RuleLimit);
    }
    budget.bytes_left -= buf.len();
    let text = String::from_utf8_lossy(&buf);
    let mut builder = GitignoreBuilder::new(dir);
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        budget.rules_left = budget.rules_left.checked_sub(1).ok_or(RuleLimit)?;
        let _ = builder.add_line(None, line);
    }
    Ok(builder.build().ok().filter(|gi| !gi.is_empty()))
}

/// The rules that apply in a directory, each kind from the outermost
/// directory inwards. As in ripgrep, the kinds do not mix by depth: a
/// `.rgignore` anywhere overrides every `.ignore`, and that every
/// `.gitignore`.
#[derive(Clone, Default)]
struct IgnoreChain {
    git: Vec<Arc<Gitignore>>,
    ignore: Vec<Arc<Gitignore>>,
    rgignore: Vec<Arc<Gitignore>>,
}

impl IgnoreChain {
    /// Adds the rules of `dir`, whose entries `has` knows. A repository starts
    /// without the `.gitignore` rules around it; `.ignore` and `.rgignore` are
    /// not Git's and carry on into it.
    fn enter(
        &mut self,
        dir: &Path,
        has: impl Fn(&str) -> bool,
        budget: &mut IgnoreBudget,
    ) -> Result<(), RuleLimit> {
        if has(REPOSITORY_MARKER) {
            self.git.clear();
        }
        for (name, rules) in [
            (".gitignore", &mut self.git),
            (".ignore", &mut self.ignore),
            (".rgignore", &mut self.rgignore),
        ] {
            if has(name) {
                rules.extend(read_ignore_file_safe(dir, name, budget)?.map(Arc::new));
            }
        }
        Ok(())
    }

    fn is_ignored(&self, abs: &Path, is_dir: bool) -> bool {
        for gi in [&self.rgignore, &self.ignore, &self.git]
            .into_iter()
            .flat_map(|rules| rules.iter().rev())
        {
            match gi.matched(abs, is_dir) {
                ignore::Match::Ignore(_) => return true,
                ignore::Match::Whitelist(_) => return false,
                ignore::Match::None => {}
            }
        }
        false
    }
}

/// The directories above `root` up to that of its repository, outermost
/// first; none when `root` is a repository's or in no repository.
fn repository_ancestors(root: &Path) -> Vec<&Path> {
    let exists = |dir: &Path| fs::symlink_metadata(dir.join(REPOSITORY_MARKER)).is_ok();
    let mut out: Vec<&Path> = Vec::new();
    for dir in root.ancestors() {
        if exists(dir) {
            if dir != root {
                out.push(dir);
            }
            out.reverse();
            return out;
        }
        if dir != root {
            out.push(dir);
        }
    }
    Vec::new()
}

#[cfg(unix)]
fn verify_non_symlink_dir(path: &Path) -> bool {
    let mut opts = OpenOptions::new();
    opts.read(true);
    opts.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_DIRECTORY | libc::O_NOCTTY);
    opts.open(path).is_ok()
}

#[cfg(not(unix))]
fn verify_non_symlink_dir(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_dir())
        .unwrap_or(false)
}

/// The searched directory without symbolic links: its repository is that of
/// the real path.
fn resolve_root(dir: &str) -> Result<PathBuf, SearchError> {
    let failed = |e: io::Error| match e.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => {
            SearchError::NotFound(format!("{dir}: {e}"))
        }
        io::ErrorKind::PermissionDenied => SearchError::Denied(format!("{dir}: {e}")),
        _ => SearchError::Failed(format!("{dir}: {e}")),
    };
    let root = fs::canonicalize(dir).map_err(failed)?;
    if !fs::metadata(&root).map_err(failed)?.is_dir() {
        return Err(SearchError::NotDir(format!("{dir} is not a directory")));
    }
    Ok(root)
}

struct SearchCtx<'a> {
    opts: &'a SearchOptions,
    state: &'a SearchState,
    matcher: &'a QueryMatcher,
    deadline: Instant,
}

struct Candidate {
    seq: usize,
    rel: String,
    path: PathBuf,
    after_line: u32,
}

struct DirEntry {
    decoded_name: String,
    raw_name: OsString,
    path: PathBuf,
    is_dir: bool,
}

struct WalkFrame {
    ignores: IgnoreChain,
    entries: std::vec::IntoIter<DirEntry>,
}

enum WalkEvent {
    File(Candidate),
    Done,
    Stopped(StopReason),
    Cancelled,
}

enum EnterDir {
    Pushed,
    Skipped,
    Stopped(StopReason),
    Cancelled,
}

/// Compares two entries in the same directory so that DFS pre-order traversal
/// visits every file in exact UTF-8 raw byte order of its full relative path:
/// a regular file uses `name`, while a directory uses `name + "/"`.
fn compare_entry_key(a: (&[u8], bool), b: (&[u8], bool)) -> std::cmp::Ordering {
    let (an, ad) = a;
    let (bn, bd) = b;
    let common = an.len().min(bn.len());
    match an[..common].cmp(&bn[..common]) {
        std::cmp::Ordering::Equal => {
            let a_next = an.get(common).copied().or(ad.then_some(b'/'));
            let b_next = bn.get(common).copied().or(bd.then_some(b'/'));
            a_next.cmp(&b_next)
        }
        ord => ord,
    }
}

/// Compares `dir_rel + "/"` against `cursor_path` in UTF-8 raw byte order,
/// assuming `cursor_path` does not start with `dir_rel + "/"`.
fn compare_dir_prefix_to_path(dir_rel: &[u8], cursor_path: &[u8]) -> std::cmp::Ordering {
    let common = dir_rel.len().min(cursor_path.len());
    match dir_rel[..common].cmp(&cursor_path[..common]) {
        std::cmp::Ordering::Equal => {
            if cursor_path.len() <= dir_rel.len() {
                std::cmp::Ordering::Greater
            } else {
                b'/'.cmp(&cursor_path[dir_rel.len()])
            }
        }
        ord => ord,
    }
}

/// Deterministic DFS directory walker emitting files in exact UTF-8 raw byte
/// order of their relative paths, with O(depth) cursor seeking (pruning
/// subtrees strictly before the cursor while still loading ancestor ignore
/// rules) and repository-bounded `.gitignore`/`.ignore`/`.rgignore` rules.
struct Walker<'a> {
    root: &'a Path,
    ctx: &'a SearchCtx<'a>,
    include: &'a GlobMatcher,
    exclude: &'a GlobMatcher,
    ignore_budget: IgnoreBudget,
    pending_root: Option<(PathBuf, IgnoreChain)>,
    stack: Vec<WalkFrame>,
    seek_cursor: Option<SearchCursor>,
    next_seq: usize,
    checks: u32,
}

impl<'a> Walker<'a> {
    fn new(
        root: &'a Path,
        ctx: &'a SearchCtx<'a>,
        include: &'a GlobMatcher,
        exclude: &'a GlobMatcher,
        ignore_budget: IgnoreBudget,
        initial_ignores: IgnoreChain,
        cursor: Option<SearchCursor>,
    ) -> Self {
        Self {
            root,
            ctx,
            include,
            exclude,
            ignore_budget,
            pending_root: Some((root.to_path_buf(), initial_ignores)),
            stack: Vec::new(),
            seek_cursor: cursor,
            next_seq: 0,
            checks: 0,
        }
    }

    #[inline]
    fn check_deadline_amortized(&mut self) -> bool {
        let n = self.checks;
        self.checks = n.wrapping_add(1);
        (n & 63) == 0 && Instant::now() >= self.ctx.deadline
    }

    fn enter_dir(&mut self, dir: &Path, mut ignores: IgnoreChain) -> EnterDir {
        if self.ctx.state.is_cancelled() {
            return EnterDir::Cancelled;
        }
        if Instant::now() >= self.ctx.deadline {
            return EnterDir::Stopped(StopReason::Timeout);
        }
        if dir != self.root && !verify_non_symlink_dir(dir) {
            return EnterDir::Skipped;
        }
        let Ok(rd) = fs::read_dir(dir) else {
            return EnterDir::Skipped;
        };

        let mut has_git = false;
        let mut has_gitignore = false;
        let mut has_ignore = false;
        let mut has_rgignore = false;
        let mut entries: Vec<DirEntry> = Vec::new();

        for ent in rd {
            if self.ctx.state.is_cancelled() {
                return EnterDir::Cancelled;
            }
            if self.check_deadline_amortized() {
                return EnterDir::Stopped(StopReason::Timeout);
            }
            let Ok(ent) = ent else {
                continue;
            };
            let raw_name = ent.file_name();
            let raw_bytes = raw_name.as_encoded_bytes();
            if raw_bytes == REPOSITORY_MARKER.as_bytes() {
                has_git = true;
            } else if raw_bytes == b".gitignore" {
                has_gitignore = true;
            } else if raw_bytes == b".ignore" {
                has_ignore = true;
            } else if raw_bytes == b".rgignore" {
                has_rgignore = true;
            }

            let path = ent.path();
            let ft = match ent.file_type() {
                Ok(ft) => ft,
                Err(_) => match fs::symlink_metadata(&path) {
                    Ok(m) => m.file_type(),
                    Err(_) => continue,
                },
            };
            if ft.is_symlink() {
                continue;
            }
            let is_dir = ft.is_dir();
            if !is_dir && !ft.is_file() {
                continue;
            }
            let decoded_name = decode_lossy_1to1(raw_bytes);
            entries.push(DirEntry {
                decoded_name,
                raw_name,
                path,
                is_dir,
            });
        }

        if !self.ctx.opts.no_ignore {
            let has = |name: &str| match name {
                REPOSITORY_MARKER => has_git,
                ".gitignore" => has_gitignore,
                ".ignore" => has_ignore,
                ".rgignore" => has_rgignore,
                _ => false,
            };
            if ignores.enter(dir, has, &mut self.ignore_budget).is_err() {
                return EnterDir::Stopped(StopReason::Rules);
            }
        }

        // Exact UTF-8 raw byte order of full relative paths (`name + "/"` for dirs).
        entries.sort_by(|a, b| {
            compare_entry_key(
                (a.decoded_name.as_bytes(), a.is_dir),
                (b.decoded_name.as_bytes(), b.is_dir),
            )
            .then_with(|| {
                a.raw_name
                    .as_encoded_bytes()
                    .cmp(b.raw_name.as_encoded_bytes())
            })
        });

        self.stack.push(WalkFrame {
            ignores,
            entries: entries.into_iter(),
        });
        EnterDir::Pushed
    }

    fn next_file(&mut self) -> WalkEvent {
        if let Some((root_dir, initial_ignores)) = self.pending_root.take() {
            match self.enter_dir(&root_dir, initial_ignores) {
                EnterDir::Pushed | EnterDir::Skipped => {}
                EnterDir::Stopped(reason) => return WalkEvent::Stopped(reason),
                EnterDir::Cancelled => return WalkEvent::Cancelled,
            }
        }

        loop {
            let ent = {
                let Some(frame) = self.stack.last_mut() else {
                    return WalkEvent::Done;
                };
                match frame.entries.next() {
                    Some(ent) => ent,
                    None => {
                        self.stack.pop();
                        continue;
                    }
                }
            };
            if self.ctx.state.is_cancelled() {
                return WalkEvent::Cancelled;
            }
            if self.check_deadline_amortized() {
                return WalkEvent::Stopped(StopReason::Timeout);
            }

            let Some(rel) = rel_posix(self.root, &ent.path) else {
                continue;
            };
            if self.exclude.self_matches(&rel) {
                continue;
            }
            if !self.ctx.opts.no_ignore
                && self
                    .stack
                    .last()
                    .is_some_and(|frame| frame.ignores.is_ignored(&ent.path, ent.is_dir))
            {
                continue;
            }

            if ent.is_dir {
                if let Some(ref cur) = self.seek_cursor {
                    let cur_bytes = cur.path.as_bytes();
                    let rel_bytes = rel.as_bytes();
                    let is_ancestor = cur_bytes.len() > rel_bytes.len()
                        && cur_bytes.starts_with(rel_bytes)
                        && cur_bytes[rel_bytes.len()] == b'/';
                    if !is_ancestor {
                        if compare_dir_prefix_to_path(rel_bytes, cur_bytes)
                            == std::cmp::Ordering::Less
                        {
                            continue;
                        }
                        self.seek_cursor = None;
                    }
                }
                let child_ignores = self
                    .stack
                    .last()
                    .map(|frame| frame.ignores.clone())
                    .unwrap_or_default();
                match self.enter_dir(&ent.path, child_ignores) {
                    EnterDir::Pushed | EnterDir::Skipped => continue,
                    EnterDir::Stopped(reason) => return WalkEvent::Stopped(reason),
                    EnterDir::Cancelled => return WalkEvent::Cancelled,
                }
            }

            let mut after_line: u32 = 0;
            if let Some(ref cur) = self.seek_cursor {
                match rel.as_bytes().cmp(cur.path.as_bytes()) {
                    std::cmp::Ordering::Less => continue,
                    std::cmp::Ordering::Equal => {
                        let line = cur.line;
                        self.seek_cursor = None;
                        if line == u32::MAX {
                            continue;
                        }
                        after_line = line;
                    }
                    std::cmp::Ordering::Greater => {
                        self.seek_cursor = None;
                    }
                }
            }

            if !self.include.is_empty() && !self.include.any_matches(&rel) {
                continue;
            }

            let seq = self.next_seq;
            self.next_seq += 1;
            return WalkEvent::File(Candidate {
                seq,
                rel,
                path: ent.path,
                after_line,
            });
        }
    }
}

fn build_searcher() -> Searcher {
    SearcherBuilder::new()
        .line_number(true)
        .binary_detection(BinaryDetection::quit(b'\x00'))
        .memory_map(MmapChoice::never())
        .build()
}

struct QueueInner {
    batches: VecDeque<Vec<Candidate>>,
    closed: bool,
}

struct WorkQueue {
    inner: Mutex<QueueInner>,
    not_empty: Condvar,
    not_full: Condvar,
}

impl WorkQueue {
    fn new() -> Self {
        Self {
            inner: Mutex::new(QueueInner {
                batches: VecDeque::with_capacity(WORK_QUEUE_CAPACITY),
                closed: false,
            }),
            not_empty: Condvar::new(),
            not_full: Condvar::new(),
        }
    }

    fn close(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        guard.closed = true;
        self.not_empty.notify_all();
        self.not_full.notify_all();
    }

    /// Pushes one non-empty candidate batch, returning `false` when the search
    /// should stop walking (queue closed, cancelled, timed out, or past cutoff).
    fn push(&self, batch: Vec<Candidate>, shared: &SharedSearch<'_>) -> bool {
        let first_seq = match batch.first() {
            Some(c) => c.seq,
            None => return true,
        };
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        loop {
            if guard.closed
                || shared.check_hard_stop()
                || first_seq > shared.cutoff_seq.load(Ordering::Acquire)
            {
                return false;
            }
            if guard.batches.len() < WORK_QUEUE_CAPACITY {
                guard.batches.push_back(batch);
                self.not_empty.notify_one();
                return true;
            }
            let Some(wait) = shared.wait_slice() else {
                shared.timed_out.store(true, Ordering::Release);
                shared.stop_flag.store(true, Ordering::Release);
                return false;
            };
            let (g, _) = self
                .not_full
                .wait_timeout(guard, wait)
                .unwrap_or_else(PoisonError::into_inner);
            guard = g;
        }
    }

    fn pop(&self, shared: &SharedSearch<'_>) -> Option<Vec<Candidate>> {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        loop {
            if shared.check_hard_stop() {
                return None;
            }
            if let Some(batch) = guard.batches.pop_front() {
                self.not_full.notify_one();
                return Some(batch);
            }
            if guard.closed {
                return None;
            }
            let Some(wait) = shared.wait_slice() else {
                shared.timed_out.store(true, Ordering::Release);
                shared.stop_flag.store(true, Ordering::Release);
                return None;
            };
            let (g, _) = self
                .not_empty
                .wait_timeout(guard, wait)
                .unwrap_or_else(PoisonError::into_inner);
            guard = g;
        }
    }
}

struct QueueCloser<'a>(&'a WorkQueue);

impl Drop for QueueCloser<'_> {
    fn drop(&mut self) {
        self.0.close();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SeqOutcome {
    Pending,
    Skipped,
    Valid,
}

/// Deterministic DFS-order tracker for `max_files`. Resolves the exact `seq`
/// of the `max_files`-th valid regular file once all earlier `seq`s complete,
/// then stops dispatching past it as soon as any later valid file is observed
/// — without ever aborting in-flight workers on `seq <= cutoff_seq`.
#[derive(Default)]
struct FileBudget {
    resolved_next: usize,
    valid_resolved: usize,
    outcomes: VecDeque<SeqOutcome>,
    cutoff_seq: Option<usize>,
    saw_valid_beyond: bool,
}

impl FileBudget {
    /// Records whether candidate `seq` is a valid regular file within
    /// `max_file_size`. Returns `(should_scan, hit_max_files_cutoff)`.
    fn record(&mut self, seq: usize, is_valid: bool, max_files: usize) -> (bool, Option<usize>) {
        if let Some(k) = self.cutoff_seq {
            if seq > k {
                if is_valid && !self.saw_valid_beyond {
                    self.saw_valid_beyond = true;
                    return (false, Some(k));
                }
                return (false, None);
            }
            return (is_valid, None);
        }

        if seq >= self.resolved_next {
            let idx = seq - self.resolved_next;
            if idx >= self.outcomes.len() {
                self.outcomes.resize(idx + 1, SeqOutcome::Pending);
            }
            self.outcomes[idx] = if is_valid {
                SeqOutcome::Valid
            } else {
                SeqOutcome::Skipped
            };
        }

        let mut hit_cutoff = None;
        while let Some(&front) = self.outcomes.front() {
            if front == SeqOutcome::Pending {
                break;
            }
            self.outcomes.pop_front();
            let cur_seq = self.resolved_next;
            self.resolved_next += 1;
            if front == SeqOutcome::Valid {
                self.valid_resolved += 1;
                if self.valid_resolved == max_files {
                    self.cutoff_seq = Some(cur_seq);
                    if self.outcomes.iter().any(|&o| o == SeqOutcome::Valid) {
                        self.saw_valid_beyond = true;
                        hit_cutoff = Some(cur_seq);
                    }
                    break;
                }
            }
        }

        let should_scan = is_valid && self.cutoff_seq.is_none_or(|k| seq <= k);
        (should_scan, hit_cutoff)
    }
}

struct SharedSearch<'a> {
    ctx: &'a SearchCtx<'a>,
    file_budget: Mutex<FileBudget>,
    cutoff_seq: AtomicUsize,
    stop_flag: AtomicBool,
    max_files_hit: AtomicBool,
    timed_out: AtomicBool,
    cancelled_hit: AtomicBool,
}

impl<'a> SharedSearch<'a> {
    fn new(ctx: &'a SearchCtx<'a>) -> Self {
        Self {
            ctx,
            file_budget: Mutex::new(FileBudget::default()),
            cutoff_seq: AtomicUsize::new(usize::MAX),
            stop_flag: AtomicBool::new(false),
            max_files_hit: AtomicBool::new(false),
            timed_out: AtomicBool::new(false),
            cancelled_hit: AtomicBool::new(false),
        }
    }

    fn record_file_outcome(&self, seq: usize, is_valid: bool, queue: &WorkQueue) -> bool {
        let (should_scan, hit_cutoff) = {
            let mut budget = self
                .file_budget
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            budget.record(seq, is_valid, self.ctx.opts.max_files)
        };
        if let Some(k) = hit_cutoff {
            self.max_files_hit.store(true, Ordering::Release);
            self.cutoff_seq.fetch_min(k, Ordering::AcqRel);
            queue.close();
        }
        should_scan
    }

    #[inline]
    fn check_hard_stop(&self) -> bool {
        if self.ctx.state.is_cancelled() {
            self.cancelled_hit.store(true, Ordering::Release);
            self.stop_flag.store(true, Ordering::Release);
            return true;
        }
        if self.stop_flag.load(Ordering::Acquire) {
            return true;
        }
        if Instant::now() >= self.ctx.deadline {
            self.timed_out.store(true, Ordering::Release);
            self.stop_flag.store(true, Ordering::Release);
            return true;
        }
        false
    }

    #[inline]
    fn wait_slice(&self) -> Option<Duration> {
        let now = Instant::now();
        if now >= self.ctx.deadline {
            return None;
        }
        Some((self.ctx.deadline - now).min(QUEUE_WAIT_SLICE))
    }
}

enum ScanFileOutcome {
    Skipped,
    MaxFiles,
    Cancelled,
    Done {
        matches: usize,
        timed_out: bool,
        stopped_after_line: Option<u32>,
        cutoff: Option<usize>,
    },
}

/// Opens a candidate regular file without pre-open `lstat`, validates `fstat`
/// regular-file type and `max_file_size`, reserves a `files_read` slot only
/// after validation, and scans with `searcher`. Acquires `state.found` only
/// when the file produced at least one match, skipped long line, or page stop.
#[allow(clippy::too_many_arguments)]
fn scan_candidate(
    cand: Candidate,
    ctx: &SearchCtx<'_>,
    matcher: &QueryMatcher,
    searcher: &mut Searcher,
    file_max_results: usize,
    allow_first_overflow: bool,
    cutoff_seq: Option<&AtomicUsize>,
    on_outcome: impl FnOnce(bool) -> bool,
) -> ScanFileOutcome {
    let Ok(file) = open_regular_nonblocking(&cand.path) else {
        on_outcome(false);
        return ScanFileOutcome::Skipped;
    };
    // Validate via fstat on the open descriptor to reject symlinks/FIFOs and
    // oversized files without a redundant pre-open `symlink_metadata` lstat.
    let Ok(fd_meta) = file.metadata() else {
        on_outcome(false);
        return ScanFileOutcome::Skipped;
    };
    if !fd_meta.file_type().is_file() || fd_meta.len() > ctx.opts.max_file_size {
        on_outcome(false);
        return ScanFileOutcome::Skipped;
    }

    // Reserve a `files_read` slot only after verifying the file is a regular
    // file within `max_file_size`, so oversized/non-regular files never count
    // toward `max_files`.
    if !on_outcome(true) {
        return ScanFileOutcome::MaxFiles;
    }

    let mut sink = FileSink {
        matcher,
        cancelled: &ctx.state.cancelled,
        deadline: ctx.deadline,
        max_line_bytes: ctx.opts.max_line_bytes,
        max_results: file_max_results,
        allow_first_overflow,
        after_line: cand.after_line,
        match_count: 0,
        hits: Vec::new(),
        cancelled_hit: false,
        timed_out: false,
        stopped_after_line: None,
        seq: cand.seq,
        cutoff_seq,
    };

    // Cap bytes read to `ctx.opts.max_file_size` so growing/virtual files cannot exceed it,
    // and wrap `matcher` with per-search cancellation and deadline enforcement.
    let bounded = matcher.bounded(&ctx.state.cancelled, ctx.deadline);
    let _ = searcher.search_reader(&bounded, file.take(ctx.opts.max_file_size), &mut sink);
    match bounded.abort_reason() {
        Some(MatchAbort::Cancelled) => sink.cancelled_hit = true,
        Some(MatchAbort::TimedOut) => sink.timed_out = true,
        None => {}
    }
    if sink.cancelled_hit {
        return ScanFileOutcome::Cancelled;
    }

    let file_matches = sink.match_count;
    let stopped_after_line = sink.stopped_after_line;
    let cutoff = if !sink.hits.is_empty() || stopped_after_line.is_some() {
        ctx.state.record_file(
            CollectedFile {
                seq: cand.seq,
                path: cand.rel,
                hits: sink.hits,
                stopped_after_line,
            },
            file_matches,
            ctx.opts.max_results,
        )
    } else {
        None
    };

    ScanFileOutcome::Done {
        matches: file_matches,
        timed_out: sink.timed_out,
        stopped_after_line,
        cutoff,
    }
}

fn run_inline(
    prebuf: Vec<Candidate>,
    walker: &mut Walker<'_>,
    prebuf_stop: Option<StopReason>,
    ctx: &SearchCtx<'_>,
) -> Result<SearchOutput, SearchError> {
    let mut searcher = build_searcher();
    let mut match_count: usize = 0;
    let mut files_read: usize = 0;
    let mut stopped: Option<StopReason> = None;

    let mut process = |cand: Candidate| -> Result<bool, SearchError> {
        if ctx.state.is_cancelled() {
            return Err(SearchError::Cancelled);
        }
        if Instant::now() >= ctx.deadline {
            stopped = Some(StopReason::Timeout);
            return Ok(false);
        }
        let remaining = ctx.opts.max_results.saturating_sub(match_count);
        match scan_candidate(
            cand,
            ctx,
            ctx.matcher,
            &mut searcher,
            remaining,
            match_count == 0,
            None,
            |is_valid| {
                if !is_valid || files_read >= ctx.opts.max_files {
                    false
                } else {
                    files_read += 1;
                    true
                }
            },
        ) {
            ScanFileOutcome::Skipped => Ok(true),
            ScanFileOutcome::MaxFiles => {
                stopped = Some(StopReason::MaxFiles);
                Ok(false)
            }
            ScanFileOutcome::Cancelled => Err(SearchError::Cancelled),
            ScanFileOutcome::Done {
                matches,
                timed_out,
                stopped_after_line,
                ..
            } => {
                match_count += matches;
                if timed_out {
                    stopped = Some(StopReason::Timeout);
                    return Ok(false);
                }
                if stopped_after_line.is_some()
                    || (ctx.opts.max_results > 0 && match_count >= ctx.opts.max_results)
                {
                    stopped = Some(StopReason::MaxResults);
                    return Ok(false);
                }
                Ok(true)
            }
        }
    };

    let mut keep_going = true;
    for cand in prebuf {
        if !process(cand)? {
            keep_going = false;
            break;
        }
    }

    if keep_going {
        if let Some(reason) = prebuf_stop {
            stopped = Some(reason);
        } else {
            loop {
                match walker.next_file() {
                    WalkEvent::File(cand) => {
                        if !process(cand)? {
                            break;
                        }
                    }
                    WalkEvent::Done => break,
                    WalkEvent::Stopped(reason) => {
                        stopped = Some(reason);
                        break;
                    }
                    WalkEvent::Cancelled => return Err(SearchError::Cancelled),
                }
            }
        }
    }

    if ctx.state.is_cancelled() && stopped != Some(StopReason::Timeout) {
        return Err(SearchError::Cancelled);
    }
    Ok(ctx.state.take(stopped, None))
}

fn run_parallel(
    prebuf: Vec<Candidate>,
    walker: &mut Walker<'_>,
    ctx: &SearchCtx<'_>,
    worker_count: usize,
) -> Result<SearchOutput, SearchError> {
    let queue = WorkQueue::new();
    let shared = SharedSearch::new(ctx);
    let mut rules_hit = false;
    let mut fallback_prebuf: Option<Vec<Candidate>> = None;

    std::thread::scope(|scope| {
        let mut spawned: usize = 0;
        for _ in 0..worker_count {
            let worker_matcher = ctx.matcher.clone();
            let q = &queue;
            let s = &shared;
            let spawn_res = std::thread::Builder::new()
                .name("search-worker".to_string())
                .spawn_scoped(scope, move || {
                    let mut searcher = build_searcher();
                    'worker: while let Some(batch) = q.pop(s) {
                        for cand in batch {
                            if s.check_hard_stop() {
                                break 'worker;
                            }
                            let seq = cand.seq;
                            if seq > s.cutoff_seq.load(Ordering::Acquire) {
                                break 'worker;
                            }
                            match scan_candidate(
                                cand,
                                s.ctx,
                                &worker_matcher,
                                &mut searcher,
                                s.ctx.opts.max_results,
                                true,
                                Some(&s.cutoff_seq),
                                |is_valid| s.record_file_outcome(seq, is_valid, q),
                            ) {
                                ScanFileOutcome::Skipped => {}
                                ScanFileOutcome::MaxFiles => {
                                    // Past the resolved DFS max_files cutoff: skip remaining
                                    // higher-seq candidates in this batch without setting
                                    // stop_flag so earlier in-flight seq <= cutoff complete.
                                    break 'worker;
                                }
                                ScanFileOutcome::Cancelled => {
                                    s.cancelled_hit.store(true, Ordering::Release);
                                    s.stop_flag.store(true, Ordering::Release);
                                    q.close();
                                    break 'worker;
                                }
                                ScanFileOutcome::Done {
                                    timed_out,
                                    stopped_after_line,
                                    cutoff,
                                    ..
                                } => {
                                    if timed_out {
                                        s.timed_out.store(true, Ordering::Release);
                                        s.stop_flag.store(true, Ordering::Release);
                                        q.close();
                                        break 'worker;
                                    }
                                    let effective_cutoff = cutoff.or_else(|| {
                                        (stopped_after_line.is_some()
                                            && s.ctx.opts.max_results == 0)
                                            .then_some(seq)
                                    });
                                    if let Some(c) = effective_cutoff {
                                        s.cutoff_seq.fetch_min(c, Ordering::AcqRel);
                                        q.close();
                                    }
                                }
                            }
                        }
                    }
                });
            if spawn_res.is_ok() {
                spawned += 1;
            }
        }

        if spawned == 0 {
            fallback_prebuf = Some(prebuf);
            return;
        }

        let _close_on_exit = QueueCloser(&queue);
        let mut batches_pushed: usize = 0;
        let mut batch: Vec<Candidate> = Vec::with_capacity(INITIAL_BATCH_SIZE);

        let push_batch = |batch: &mut Vec<Candidate>, batches_pushed: &mut usize| -> bool {
            if batch.is_empty() {
                return true;
            }
            let next_cap = if *batches_pushed + 1 < INITIAL_BATCH_COUNT {
                INITIAL_BATCH_SIZE
            } else {
                STEADY_BATCH_SIZE
            };
            let full = std::mem::replace(batch, Vec::with_capacity(next_cap));
            *batches_pushed += 1;
            queue.push(full, &shared)
        };

        // Feed pre-buffered candidates first in exact DFS sequence order.
        let mut keep_walking = true;
        for cand in prebuf {
            let target = if batches_pushed < INITIAL_BATCH_COUNT {
                INITIAL_BATCH_SIZE
            } else {
                STEADY_BATCH_SIZE
            };
            batch.push(cand);
            if batch.len() >= target && !push_batch(&mut batch, &mut batches_pushed) {
                keep_walking = false;
                break;
            }
        }

        if keep_walking {
            loop {
                if shared.check_hard_stop()
                    || shared.max_files_hit.load(Ordering::Acquire)
                    || walker.next_seq > shared.cutoff_seq.load(Ordering::Acquire)
                {
                    break;
                }
                match walker.next_file() {
                    WalkEvent::File(cand) => {
                        let target = if batches_pushed < INITIAL_BATCH_COUNT {
                            INITIAL_BATCH_SIZE
                        } else {
                            STEADY_BATCH_SIZE
                        };
                        batch.push(cand);
                        if batch.len() >= target && !push_batch(&mut batch, &mut batches_pushed) {
                            break;
                        }
                    }
                    WalkEvent::Done => break,
                    WalkEvent::Stopped(StopReason::Timeout) => {
                        shared.timed_out.store(true, Ordering::Release);
                        shared.stop_flag.store(true, Ordering::Release);
                        break;
                    }
                    WalkEvent::Stopped(StopReason::Rules) => {
                        rules_hit = true;
                        break;
                    }
                    WalkEvent::Stopped(_) => break,
                    WalkEvent::Cancelled => {
                        shared.cancelled_hit.store(true, Ordering::Release);
                        shared.stop_flag.store(true, Ordering::Release);
                        break;
                    }
                }
            }
        }

        if !batch.is_empty() && !shared.check_hard_stop() {
            let _ = push_batch(&mut batch, &mut batches_pushed);
        }
    });

    if let Some(prebuf) = fallback_prebuf {
        return run_inline(prebuf, walker, None, ctx);
    }

    let timed_out = shared.timed_out.load(Ordering::Acquire);
    let cancelled_hit = shared.cancelled_hit.load(Ordering::Acquire);
    if cancelled_hit || (ctx.state.is_cancelled() && !timed_out) {
        return Err(SearchError::Cancelled);
    }

    let (max_files_cutoff, saw_valid_beyond) = {
        let budget = shared
            .file_budget
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        (budget.cutoff_seq, budget.saw_valid_beyond)
    };

    let stopped = if timed_out {
        Some(StopReason::Timeout)
    } else if saw_valid_beyond {
        Some(StopReason::MaxFiles)
    } else if rules_hit {
        Some(StopReason::Rules)
    } else {
        None
    };

    Ok(ctx.state.take(stopped, max_files_cutoff))
}

pub fn run_search(opts: &SearchOptions, state: &SearchState) -> Result<SearchOutput, SearchError> {
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .clamp(1, MAX_WORKERS);
    run_search_with_workers(opts, state, workers)
}

fn run_search_with_workers(
    opts: &SearchOptions,
    state: &SearchState,
    max_workers: usize,
) -> Result<SearchOutput, SearchError> {
    state.max_results.store(opts.max_results, Ordering::Release);
    if opts.timeout_ms == 0 {
        return Ok(state.take(Some(StopReason::Timeout), None));
    }
    if state.is_cancelled() {
        return Err(SearchError::Cancelled);
    }
    let deadline = Instant::now() + Duration::from_millis(opts.timeout_ms);
    let root = resolve_root(&opts.dir)?;

    let matcher = QueryMatcher::compile(
        &opts.query,
        opts.regex,
        opts.case_sensitive,
        opts.whole_word,
    )
    .map_err(SearchError::BadRegex)?;

    let include = GlobMatcher::new(&opts.includes);
    let mut exclude_patterns: Vec<String> = VCS_DIRS.iter().map(|s| (*s).to_string()).collect();
    if !opts.no_ignore {
        exclude_patterns.extend(DEFAULT_IGNORED_DIRS.iter().map(|s| (*s).to_string()));
    }
    exclude_patterns.extend(opts.excludes.iter().cloned());
    let exclude = GlobMatcher::new(&exclude_patterns);

    let mut ignore_budget = IgnoreBudget::new();
    let mut initial_ignores = IgnoreChain::default();
    if !opts.no_ignore {
        for dir in repository_ancestors(&root) {
            if initial_ignores
                .enter(
                    dir,
                    |name| fs::symlink_metadata(dir.join(name)).is_ok(),
                    &mut ignore_budget,
                )
                .is_err()
            {
                return Ok(state.take(Some(StopReason::Rules), None));
            }
        }
    }

    let ctx = SearchCtx {
        opts,
        state,
        matcher: &matcher,
        deadline,
    };
    let mut walker = Walker::new(
        &root,
        &ctx,
        &include,
        &exclude,
        ignore_budget,
        initial_ignores,
        opts.cursor.clone(),
    );

    let worker_count = max_workers.clamp(1, MAX_WORKERS);
    if worker_count <= 1 || opts.max_files <= PARALLEL_THRESHOLD {
        return run_inline(Vec::new(), &mut walker, None, &ctx);
    }

    // Buffer up to `PARALLEL_THRESHOLD + 1` candidate paths first so small
    // searches (<= 16 candidate files) stay inline with zero thread-spawn
    // overhead, while larger searches immediately parallelize from file #0.
    let mut prebuf: Vec<Candidate> = Vec::with_capacity(PARALLEL_THRESHOLD + 1);
    let mut prebuf_stop: Option<StopReason> = None;
    while prebuf.len() <= PARALLEL_THRESHOLD {
        match walker.next_file() {
            WalkEvent::File(cand) => prebuf.push(cand),
            WalkEvent::Done => break,
            WalkEvent::Stopped(reason) => {
                prebuf_stop = Some(reason);
                break;
            }
            WalkEvent::Cancelled => return Err(SearchError::Cancelled),
        }
    }

    if prebuf.len() <= PARALLEL_THRESHOLD || prebuf_stop.is_some() {
        return run_inline(prebuf, &mut walker, prebuf_stop, &ctx);
    }

    run_parallel(prebuf, &mut walker, &ctx, worker_count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicU64;

    /// Each search starts from nothing found.
    fn run_search(
        opts: &SearchOptions,
        cancelled: &Arc<AtomicBool>,
    ) -> Result<SearchOutput, SearchError> {
        let state = SearchState::default();
        if cancelled.load(Ordering::Relaxed) {
            state.cancel();
        }
        super::run_search(opts, &state)
    }

    static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempTree {
        dir: PathBuf,
    }

    impl TempTree {
        fn new(files: &[(&str, &[u8])]) -> Self {
            let n = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir =
                std::env::temp_dir().join(format!("search-native-test-{}-{n}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            for (rel, body) in files {
                let p = dir.join(rel);
                if let Some(parent) = p.parent() {
                    fs::create_dir_all(parent).unwrap();
                }
                fs::write(&p, body).unwrap();
            }
            Self { dir }
        }

        fn opts(&self, query: &str) -> SearchOptions {
            SearchOptions {
                dir: self.dir.to_string_lossy().into_owned(),
                query: query.to_string(),
                regex: false,
                case_sensitive: false,
                whole_word: false,
                no_ignore: false,
                includes: Vec::new(),
                excludes: Vec::new(),
                max_results: 2000,
                timeout_ms: 10_000,
                max_file_size: MAX_FILE_SIZE,
                max_files: MAX_FILES,
                max_line_bytes: MAX_LINE_BYTES,
                cursor: None,
            }
        }
    }

    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn searches_with_gitignore_hidden_binary_and_deterministic_sort() {
        let t = TempTree::new(&[
            (".gitignore", b"out/\n/top.log\n"),
            ("out/ignored.txt", b"needle\n"),
            ("top.log", b"needle\n"),
            ("sub/top.log", b"needle\n"),
            ("sub/.gitignore", b"*.tmp\n!keep.tmp\n"),
            ("sub/drop.tmp", b"needle\n"),
            ("sub/keep.tmp", b"needle\n"),
            (".hidden/h.txt", b"needle\n"),
            (".git/config", b"needle\n"),
            ("node_modules/pkg/i.js", b"needle\n"),
            ("bin.dat", b"needle\x00\x01\x02"),
            ("z.txt", b"needle\n"),
            ("a.txt", b"needle\r\n"),
        ]);

        let cancel = Arc::new(AtomicBool::new(false));
        let res = run_search(&t.opts("needle"), &cancel).unwrap();
        let paths: Vec<&str> = res.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            paths,
            vec![
                ".hidden/h.txt",
                "a.txt",
                "sub/keep.tmp",
                "sub/top.log",
                "z.txt"
            ]
        );
        assert_eq!(res.engine, "native");
        assert_eq!(res.truncated, None);

        // noIgnore includes .gitignore and node_modules while keeping .git skipped.
        let mut all_opts = t.opts("needle");
        all_opts.no_ignore = true;
        let all = run_search(&all_opts, &cancel).unwrap();
        let all_paths: Vec<&str> = all.files.iter().map(|f| f.path.as_str()).collect();
        assert!(all_paths.contains(&"out/ignored.txt"));
        assert!(all_paths.contains(&"node_modules/pkg/i.js"));
        assert!(!all_paths.iter().any(|p| p.starts_with(".git/")));
    }

    #[test]
    fn enforces_max_files_max_line_max_results_timeout_and_cancel() {
        let mut long_line = vec![b'a'; 1024];
        long_line.extend_from_slice(b"needle\nsecond needle\n");
        let t = TempTree::new(&[
            ("a.txt", b"needle\nneedle\n"),
            ("b.txt", &long_line),
            ("c.txt", b"needle\n"),
        ]);
        let cancel = Arc::new(AtomicBool::new(false));

        // Long line skipped while subsequent line still matches.
        let mut line_opts = t.opts("needle");
        line_opts.max_line_bytes = 512;
        let res = run_search(&line_opts, &cancel).unwrap();
        assert_eq!(res.skipped_long_lines, Some(1));
        assert_eq!(res.truncated, Some(true));
        assert_eq!(res.reason.as_deref(), Some("long_line"));
        let b_file = res.files.iter().find(|f| f.path == "b.txt").unwrap();
        assert_eq!(b_file.matches.len(), 1);
        assert_eq!(b_file.matches[0].line, 2);
        assert_eq!(b_file.matches[0].col, 8);

        // max_files limit.
        let mut files_opts = t.opts("needle");
        files_opts.max_files = 1;
        let res = run_search(&files_opts, &cancel).unwrap();
        assert_eq!(res.truncated, Some(true));
        assert_eq!(res.reason.as_deref(), Some("max_files"));
        assert_eq!(res.files.len(), 1);

        // max_results limit.
        let mut max_opts = t.opts("needle");
        max_opts.max_results = 2;
        let res = run_search(&max_opts, &cancel).unwrap();
        assert_eq!(res.match_count, 2);
        assert_eq!(res.truncated, Some(true));
        assert_eq!(res.reason.as_deref(), Some("max_results"));

        // timeout_ms == 0 returns timeout immediately.
        let mut to_opts = t.opts("needle");
        to_opts.timeout_ms = 0;
        let res = run_search(&to_opts, &cancel).unwrap();
        assert_eq!(res.truncated, Some(true));
        assert_eq!(res.reason.as_deref(), Some("timeout"));

        // Cancelled token returns Cancelled.
        let aborted = Arc::new(AtomicBool::new(true));
        assert!(matches!(
            run_search(&t.opts("needle"), &aborted),
            Err(SearchError::Cancelled)
        ));
    }

    #[test]
    fn respects_escaped_gitignore_rules_with_crlf() {
        let t = TempTree::new(&[
            (".git/HEAD", b"ref: refs/heads/main\n"),
            (
                ".gitignore",
                b"\\#cache\r\n\\!local\r\nliteral\\*\r\nsrc/**/temp\r\nsrc/**/file?.ts\r\n!src/nested/file1.ts\r\n",
            ),
            ("#cache", b"needle\n"),
            ("!local", b"needle\n"),
            ("literal*", b"needle\n"),
            ("literalx", b"needle\n"),
            ("src/temp", b"needle\n"),
            ("src/nested/temp", b"needle\n"),
            ("src/file1.ts", b"needle\n"),
            ("src/nested/file1.ts", b"needle\n"),
            ("src/nested/file2.ts", b"needle\n"),
        ]);
        let cancel = Arc::new(AtomicBool::new(false));
        let res = run_search(&t.opts("needle"), &cancel).unwrap();
        let paths: Vec<&str> = res.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, vec!["literalx", "src/nested/file1.ts"]);
    }

    #[test]
    fn regexes_that_can_match_newline_still_match_every_line() {
        let t = TempTree::new(&[
            ("a.txt", b"foo\nbar\nbaz\n"),
            ("b.txt", b"bar\nfoo\n  foo\n"),
            ("c.txt", b"\"a\nb\"\n\"cd\"\n"),
            ("d.txt", b"foo\nbar\nfooXbar\n"),
            ("e.txt", b"abc\x80d\n"),
        ]);
        let cancel = Arc::new(AtomicBool::new(false));

        let run_re = |file: &str, pattern: &str| -> Vec<(u32, String)> {
            let mut opts = t.opts(pattern);
            opts.regex = true;
            opts.includes = vec![file.to_string()];
            let out = run_search(&opts, &cancel).unwrap();
            out.files
                .into_iter()
                .flat_map(|f| f.matches.into_iter().map(|m| (m.line, m.preview)))
                .collect()
        };

        assert_eq!(run_re("a.txt", r"foo\s*"), vec![(1, "foo".to_string())]);
        assert_eq!(run_re("a.txt", r"bar\s*"), vec![(2, "bar".to_string())]);
        assert_eq!(
            run_re("a.txt", r"\w+\s*"),
            vec![
                (1, "foo".to_string()),
                (2, "bar".to_string()),
                (3, "baz".to_string())
            ]
        );
        assert_eq!(
            run_re("a.txt", r"[^x]+"),
            vec![
                (1, "foo".to_string()),
                (2, "bar".to_string()),
                (3, "baz".to_string())
            ]
        );
        assert_eq!(run_re("b.txt", r"\s+foo"), vec![(3, "  foo".to_string())]);
        assert_eq!(
            run_re("c.txt", r#"[^"]+""#),
            vec![(2, "b\"".to_string()), (3, "\"cd\"".to_string())]
        );
        // Single-line mode: `(?s)foo.bar` must not match across lines 1..2, only line 3.
        assert_eq!(
            run_re("d.txt", r"(?s)foo.bar"),
            vec![(3, "fooXbar".to_string())]
        );

        // Standalone invalid continuation byte immediately after match preserves full range.
        let mut opts_e = t.opts("abc");
        opts_e.includes = vec!["e.txt".to_string()];
        let out_e = run_search(&opts_e, &cancel).unwrap();
        assert_eq!(out_e.files.len(), 1);
        assert_eq!(out_e.files[0].matches[0].preview, "abc\u{FFFD}d");
        assert_eq!(out_e.files[0].matches[0].ranges, vec![vec![0, 3]]);
    }

    #[test]
    fn respects_rgignore_and_skips_symlinked_or_fifo_ignore_files() {
        let t = TempTree::new(&[
            (".gitignore", b"*.log\n"),
            (".rgignore", b"!important.log\nsecret.txt\n"),
            ("drop.log", b"needle\n"),
            ("important.log", b"needle\n"),
            ("secret.txt", b"needle\n"),
            ("ok.txt", b"needle\n"),
        ]);
        let cancel = Arc::new(AtomicBool::new(false));
        let res = run_search(&t.opts("needle"), &cancel).unwrap();
        let paths: Vec<&str> = res.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, vec!["important.log", "ok.txt"]);

        // Symlinked and FIFO `.gitignore` must not hang or bypass timeout.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            use std::process::Command;

            let fifo_tree = TempTree::new(&[("ok.txt", b"needle\n")]);
            let fifo_path = fifo_tree.dir.join("pipe");
            let status = Command::new("mkfifo").arg(&fifo_path).status().unwrap();
            assert!(status.success());
            symlink(&fifo_path, fifo_tree.dir.join(".gitignore")).unwrap();
            let mut opts = fifo_tree.opts("needle");
            opts.timeout_ms = 500;
            let out = run_search(&opts, &cancel).unwrap();
            assert_eq!(out.files.len(), 1);
            assert_eq!(out.files[0].path, "ok.txt");

            let direct_fifo = TempTree::new(&[("ok.txt", b"needle\n")]);
            let status2 = Command::new("mkfifo")
                .arg(direct_fifo.dir.join(".gitignore"))
                .status()
                .unwrap();
            assert!(status2.success());
            let mut opts2 = direct_fifo.opts("needle");
            opts2.timeout_ms = 500;
            let out2 = run_search(&opts2, &cancel).unwrap();
            assert_eq!(out2.files.len(), 1);
            assert_eq!(out2.files[0].path, "ok.txt");
        }
    }

    #[test]
    fn regex_with_newline_classes_stays_strictly_linear() {
        let mut chunk = Vec::with_capacity(32_760 * 2 + 7);
        for _ in 0..32_760 {
            chunk.extend_from_slice(b"a\n");
        }
        chunk.extend_from_slice(b"NEEDLE\n");
        let mut big = Vec::with_capacity(chunk.len() * 4);
        for _ in 0..4 {
            big.extend_from_slice(&chunk);
        }
        let t = TempTree::new(&[("big.txt", &big)]);
        let cancel = Arc::new(AtomicBool::new(false));

        for (query, max_results, expected_matches) in [
            (r"(?s)a.*NEEDLE", 100, 0),
            (r"[^z]+", 5000, 5000),
            (r"a*", 5000, 5000),
            (r"^", 5000, 0),
        ] {
            let mut opts = t.opts(query);
            opts.regex = true;
            opts.max_results = max_results;
            opts.timeout_ms = 3000;
            let t0 = Instant::now();
            let out = run_search(&opts, &cancel).unwrap();
            let elapsed = t0.elapsed();
            assert_eq!(
                out.match_count, expected_matches,
                "unexpected match count for {query}"
            );
            assert!(
                elapsed < Duration::from_millis(500),
                "query {query} took {elapsed:?}, expected strictly linear (< 500ms)"
            );
        }

        // Nullable regexes with failing long prefixes on a single 150 KiB line
        // (`a+c|`, `a+c|\B`, `a+c|a{0}`, `(?:a+c)?b?`) must stay strictly linear
        // instead of quadratic O(N²), and still match real occurrences cleanly.
        let mut long_a = vec![b'a'; 150_000];
        long_a.push(b'\n');
        let t_null = TempTree::new(&[("long.txt", &long_a), ("hit.txt", b"aac\naab\n")]);
        for (query, expected_hits) in [
            (r"a+c|", 1),
            (r"a+c|\B", 1),
            (r"a+c|a{0}", 1),
            (r"(?:a+c)?b?", 2),
            (r"(|a+c)$", 1),
            (r"^(|a+c|a+b)$", 2),
        ] {
            let mut opts = t_null.opts(query);
            opts.regex = true;
            opts.timeout_ms = 200;
            let t0 = Instant::now();
            let out = run_search(&opts, &cancel).unwrap();
            let elapsed = t0.elapsed();
            assert_eq!(out.match_count, expected_hits, "matches for {query}");
            assert_eq!(out.reason, None, "unexpected truncation for {query}");
            assert!(
                elapsed < Duration::from_millis(200),
                "nullable query {query} took {elapsed:?}, expected linear (< 200ms)"
            );
        }

        // False `skipped_long_lines` regression: CRLF line > max_line_bytes must
        // not be counted when `\s+` only matched the stripped trailing `\r`.
        let mut crlf_long = vec![b'a'; 1000];
        crlf_long.extend_from_slice(b"\r\nneedle\r\n");
        let t_crlf = TempTree::new(&[("crlf.txt", &crlf_long)]);
        let mut opts_crlf = t_crlf.opts(r"\s+");
        opts_crlf.regex = true;
        opts_crlf.max_line_bytes = 512;
        let out_crlf = run_search(&opts_crlf, &cancel).unwrap();
        assert_eq!(out_crlf.match_count, 0);
        assert_eq!(out_crlf.skipped_long_lines, None);
        assert_eq!(out_crlf.reason, None);

        // Regression test (#109): `(?:^|a){2}` must match both `"a"` and `"aa"`,
        // and lazy `a*?` must yield 0 non-empty matches.
        let t_rep = TempTree::new(&[("rep.txt", b"a\naa\n")]);
        let mut opts_look = t_rep.opts(r"(?:^|a){2}");
        opts_look.regex = true;
        let out_look = run_search(&opts_look, &cancel).unwrap();
        let look_hits: Vec<(u32, String)> = out_look
            .files
            .into_iter()
            .flat_map(|f| f.matches.into_iter().map(|m| (m.line, m.preview)))
            .collect();
        assert_eq!(look_hits, vec![(1, "a".to_string()), (2, "aa".to_string())]);

        let mut opts_lazy = t_rep.opts(r"a*?");
        opts_lazy.regex = true;
        let out_lazy = run_search(&opts_lazy, &cancel).unwrap();
        assert_eq!(out_lazy.match_count, 0);
    }

    fn paths_below(root: &TempTree, dir: &str) -> Vec<String> {
        let mut opts = root.opts("needle");
        opts.dir = root.dir.join(dir).to_string_lossy().into_owned();
        let out = run_search(&opts, &Arc::new(AtomicBool::new(false))).unwrap();
        assert_eq!(out.reason, None);
        out.files.into_iter().map(|f| f.path).collect()
    }

    #[test]
    fn rules_above_the_directory_stop_at_its_repository() {
        let t = TempTree::new(&[
            (".gitignore", b"*\n"),
            (".ignore", b"*\n"),
            ("plain/a.txt", b"needle\n"),
            ("repo/.git/HEAD", b"ref\n"),
            ("repo/.gitignore", b"*.log\n"),
            ("repo/.ignore", b"*.tmp\n"),
            ("repo/a.txt", b"needle\n"),
            ("repo/sub/a.log", b"needle\n"),
            ("repo/sub/a.tmp", b"needle\n"),
            ("repo/sub/a.txt", b"needle\n"),
            // A worktree's `.git` is a file.
            ("worktree/.git", b"gitdir: elsewhere\n"),
            ("worktree/sub/a.txt", b"needle\n"),
        ]);
        assert_eq!(paths_below(&t, "plain"), ["a.txt"]);
        assert_eq!(paths_below(&t, "repo"), ["a.txt", "sub/a.txt"]);
        assert_eq!(paths_below(&t, "repo/sub"), ["a.txt"]);
        assert_eq!(paths_below(&t, "worktree/sub"), ["a.txt"]);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(t.dir.join("repo/sub"), t.dir.join("link")).unwrap();
            assert_eq!(paths_below(&t, "link"), ["a.txt"]);
        }
    }

    #[test]
    fn a_nested_repository_drops_outer_gitignore_but_not_ignore_rules() {
        let t = TempTree::new(&[
            (".git/HEAD", b"ref\n"),
            (".gitignore", b"*.log\n/pruned/\n"),
            (".ignore", b"*.tmp\n!kept.gen\n"),
            ("a.log", b"needle\n"),
            ("module/.git", b"gitdir: elsewhere\n"),
            ("module/.gitignore", b"*.gen\n"),
            ("module/a.log", b"needle\n"),
            ("module/a.tmp", b"needle\n"),
            ("module/a.gen", b"needle\n"),
            // An outer `.ignore` outranks an inner `.gitignore`.
            ("module/kept.gen", b"needle\n"),
            ("pruned/.git/HEAD", b"ref\n"),
            ("pruned/a.txt", b"needle\n"),
        ]);
        assert_eq!(paths_below(&t, ""), ["module/a.log", "module/kept.gen"]);
    }

    #[test]
    fn exceeding_the_ignore_rule_limits_stops_the_search_and_says_so() {
        let rules = "x\n".repeat(MAX_IGNORE_TOTAL_RULES);
        let large = vec![b'#'; MAX_IGNORE_FILE_BYTES as usize + 1];
        for (outer, inner) in [
            (rules.as_bytes(), &b"secret.txt\n"[..]),
            (&b""[..], &large[..]),
        ] {
            let t = TempTree::new(&[
                (".gitignore", outer),
                ("a.txt", b"needle\n"),
                ("sub/.gitignore", inner),
                ("sub/secret.txt", b"needle\n"),
            ]);
            let out = run_search(&t.opts("needle"), &Arc::new(AtomicBool::new(false))).unwrap();
            let paths: Vec<&str> = out.files.iter().map(|f| f.path.as_str()).collect();
            assert_eq!(paths, ["a.txt"]);
            assert_eq!(out.truncated, Some(true));
            assert_eq!(out.reason.as_deref(), Some("rules"));
        }
    }

    #[test]
    fn parallel_search_matches_single_threaded_deterministically_on_large_tree() {
        let mut owned: Vec<(String, Vec<u8>)> = Vec::new();
        owned.push((".gitignore".to_string(), b"ignored_dir/\n*.skip\n".to_vec()));
        for i in 0..160usize {
            let dir = format!("pkg_{:02}", i / 20);
            let path = format!("{dir}/file_{i:03}.txt");
            let body = if i % 7 == 0 {
                // Mix of multi-match lines, CRLF, and long skipped lines.
                let mut b = format!("header {i}\r\nfirst needle and needle here\r\n").into_bytes();
                if i % 14 == 0 {
                    b.extend(std::iter::repeat_n(b'x', 600));
                    b.extend_from_slice(b"needle\n");
                }
                b.extend_from_slice(b"tail needle\n");
                b
            } else if i % 11 == 0 {
                b"binary\x00needle\n".to_vec()
            } else {
                format!("no match in file {i}\nsecond line\n").into_bytes()
            };
            owned.push((path, body));
        }
        owned.push(("ignored_dir/hit.txt".to_string(), b"needle\n".to_vec()));
        owned.push(("pkg_00/drop.skip".to_string(), b"needle\n".to_vec()));
        // Also test DFS vs path byte order difference (`a_file.txt` vs `a/sub.txt`).
        owned.push(("a_file.txt".to_string(), b"needle\n".to_vec()));
        owned.push(("a/sub.txt".to_string(), b"needle\n".to_vec()));

        let refs: Vec<(&str, &[u8])> = owned
            .iter()
            .map(|(p, b)| (p.as_str(), b.as_slice()))
            .collect();
        let t = TempTree::new(&refs);

        let mut opts = t.opts("needle");
        opts.max_line_bytes = 512;
        let s1 = SearchState::default();
        let single = run_search_with_workers(&opts, &s1, 1).unwrap();
        assert!(!single.files.is_empty());
        assert!(single.skipped_long_lines.unwrap_or(0) > 0);

        for _ in 0..5 {
            let s4 = SearchState::default();
            let parallel = run_search_with_workers(&opts, &s4, 4).unwrap();
            assert_eq!(parallel, single);
        }

        // Regex search with inner literal + nullable fallback also match single-threaded.
        for (query, regex) in [(r"\w+needle\w*", true), (r"a*?", true), (r"needle", false)] {
            let mut ropts = t.opts(query);
            ropts.regex = regex;
            ropts.max_line_bytes = 512;
            let single_r = run_search_with_workers(&ropts, &SearchState::default(), 1).unwrap();
            let parallel_r = run_search_with_workers(&ropts, &SearchState::default(), 4).unwrap();
            assert_eq!(parallel_r, single_r, "parity failed for {query}");
        }
    }

    #[test]
    fn max_results_truncation_is_deterministic_under_parallel_workers() {
        let mut owned: Vec<(String, Vec<u8>)> = Vec::new();
        for i in 0..140usize {
            let path = format!("dir_{:02}/f_{i:03}.txt", i / 10);
            // Put heavier match density in later files so later workers can reach
            // `max_results` before earlier workers finish.
            let body = if i >= 80 {
                "needle needle needle needle needle\n".repeat(4)
            } else {
                "needle and needle\nsecond needle\n".to_string()
            };
            owned.push((path, body.into_bytes()));
        }
        let refs: Vec<(&str, &[u8])> = owned
            .iter()
            .map(|(p, b)| (p.as_str(), b.as_slice()))
            .collect();
        let t = TempTree::new(&refs);

        for limit in [1, 5, 25, 50, 123] {
            let mut opts = t.opts("needle");
            opts.max_results = limit;
            let single = run_search_with_workers(&opts, &SearchState::default(), 1).unwrap();
            assert!(single.match_count > 0);
            assert_eq!(single.truncated, Some(true));
            assert_eq!(single.reason.as_deref(), Some("max_results"));
            assert!(single.next_cursor.is_some());

            for iter in 0..8 {
                let parallel = run_search_with_workers(&opts, &SearchState::default(), 4).unwrap();
                assert_eq!(
                    parallel, single,
                    "parallel max_results={limit} diverged on iteration {iter}"
                );
            }
        }
    }

    /// Merges paginated outputs the same way the client does, asserting strict
    /// monotonic path order, no duplicate lines, and exact cursor advancement.
    fn collect_all_pages(base_opts: &SearchOptions, workers: usize) -> SearchOutput {
        let mut opts = base_opts.clone();
        opts.cursor = None;
        let mut files: Vec<SearchFile> = Vec::new();
        let mut match_count: u32 = 0;
        let mut skipped_long_lines: u32 = 0;
        let mut prev_cursor: Option<SearchCursor> = None;
        let mut pages = 0usize;

        loop {
            pages += 1;
            assert!(pages <= 2000, "pagination exceeded safety bound");
            let page = run_search_with_workers(&opts, &SearchState::default(), workers).unwrap();
            match_count += page.match_count;
            skipped_long_lines += page.skipped_long_lines.unwrap_or(0);
            for incoming in page.files {
                if let Some(last) = files.last_mut() {
                    if last.path == incoming.path {
                        let prev_line = last.matches.last().map(|m| m.line).unwrap_or(0);
                        let first_line = incoming.matches.first().map(|m| m.line).unwrap_or(0);
                        assert!(
                            first_line > prev_line,
                            "overlapping line in {}: {first_line} <= {prev_line}",
                            incoming.path
                        );
                        last.matches.extend(incoming.matches);
                        continue;
                    }
                    assert!(
                        incoming.path.as_bytes() > last.path.as_bytes(),
                        "out-of-order file: {:?} <= {:?}",
                        incoming.path,
                        last.path
                    );
                }
                files.push(incoming);
            }
            match page.next_cursor {
                Some(cur) => {
                    if let Some(ref prev) = prev_cursor {
                        assert!(
                            (cur.path.as_bytes(), cur.line) > (prev.path.as_bytes(), prev.line),
                            "cursor did not strictly advance: {cur:?} <= {prev:?}"
                        );
                    }
                    prev_cursor = Some(cur.clone());
                    opts.cursor = Some(cur);
                }
                None => {
                    let reason =
                        if page.reason.as_deref() == Some("long_line") || skipped_long_lines > 0 {
                            page.reason.or(Some("long_line".to_string()))
                        } else {
                            page.reason
                        };
                    return SearchOutput {
                        engine: page.engine,
                        files,
                        match_count,
                        truncated: reason.as_ref().map(|_| true),
                        reason,
                        skipped_long_lines: (skipped_long_lines > 0).then_some(skipped_long_lines),
                        next_cursor: None,
                    };
                }
            }
        }
    }

    #[test]
    fn cursor_pagination_reconstructs_exact_unbounded_results_across_limits_and_workers() {
        let mut owned: Vec<(String, Vec<u8>)> = vec![
            (".git/HEAD".to_string(), b"ref\n".to_vec()),
            (".gitignore".to_string(), b"ignored/\n*.skip\n".to_vec()),
            ("sub/.gitignore".to_string(), b"drop.txt\n".to_vec()),
            // Tricky path byte-order neighbors around `'/'` (0x2F): `'.'` (0x2E) < `'/'` < `'_'` (0x5F).
            ("a.txt".to_string(), b"needle one\nneedle needle\n".to_vec()),
            ("a/nested.txt".to_string(), b"needle in dir\n".to_vec()),
            ("a_file.txt".to_string(), b"needle after dir\n".to_vec()),
            ("ignored/nope.txt".to_string(), b"needle\n".to_vec()),
            ("sub/drop.txt".to_string(), b"needle\n".to_vec()),
            (
                "sub/keep.txt".to_string(),
                b"needle\nneedle needle\n".to_vec(),
            ),
        ];
        for i in 0..80usize {
            let dir = format!("pkg_{:02}", i / 10);
            let path = format!("{dir}/f_{i:03}.txt");
            let mut body = Vec::new();
            body.extend_from_slice(format!("head {i}\n").as_bytes());
            if i % 5 == 0 {
                body.extend_from_slice(b"needle and needle\n");
                body.extend(std::iter::repeat_n(b'x', 400));
                body.extend_from_slice(b"needle\n");
                body.extend_from_slice(b"needle and needle and needle\n");
            } else if i % 3 == 0 {
                body.extend_from_slice(b"single needle\nsecond needle\n");
            } else {
                body.extend_from_slice(b"nothing here\n");
            }
            owned.push((path, body));
        }

        let refs: Vec<(&str, &[u8])> = owned
            .iter()
            .map(|(p, b)| (p.as_str(), b.as_slice()))
            .collect();
        let t = TempTree::new(&refs);

        let mut full_opts = t.opts("needle");
        full_opts.max_results = 100_000;
        full_opts.max_line_bytes = 256;
        let expected = run_search_with_workers(&full_opts, &SearchState::default(), 1).unwrap();
        assert_eq!(expected.next_cursor, None);
        assert!(expected.match_count > 100);
        assert!(expected.skipped_long_lines.unwrap_or(0) > 0);
        // Verify exact UTF-8 byte order of emitted paths.
        for pair in expected.files.windows(2) {
            assert!(pair[0].path.as_bytes() < pair[1].path.as_bytes());
        }

        for limit in [1, 2, 3, 5, 17, 50, 123] {
            let mut paged_opts = full_opts.clone();
            paged_opts.max_results = limit;
            for workers in [1, 4] {
                let got = collect_all_pages(&paged_opts, workers);
                assert_eq!(
                    got, expected,
                    "pagination mismatch for limit={limit}, workers={workers}"
                );
            }
        }

        // Cursor pointing to a deleted file or line = u32::MAX advances cleanly.
        let mut after_deleted = full_opts.clone();
        after_deleted.cursor = Some(SearchCursor {
            path: "a/missing.txt".to_string(),
            line: 0,
        });
        let after_del_out =
            run_search_with_workers(&after_deleted, &SearchState::default(), 4).unwrap();
        let expected_after_del: Vec<&str> = expected
            .files
            .iter()
            .filter(|f| f.path.as_bytes() > b"a/missing.txt".as_slice())
            .map(|f| f.path.as_str())
            .collect();
        let got_after_del: Vec<&str> = after_del_out
            .files
            .iter()
            .map(|f| f.path.as_str())
            .collect();
        assert_eq!(got_after_del, expected_after_del);

        let mut skip_file = full_opts.clone();
        skip_file.cursor = Some(SearchCursor {
            path: "a.txt".to_string(),
            line: u32::MAX,
        });
        let skip_out = run_search_with_workers(&skip_file, &SearchState::default(), 4).unwrap();
        assert!(!skip_out.files.iter().any(|f| f.path == "a.txt"));
        assert_eq!(
            skip_out.files.first().map(|f| f.path.as_str()),
            Some("a/nested.txt")
        );
    }

    #[test]
    fn cursor_pagination_handles_wide_line_and_preserves_subsequent_files() {
        let wide = "ab ".repeat(5000) + "\nsecond ab\n";
        let t = TempTree::new(&[("a_wide.txt", wide.as_bytes()), ("b_next.txt", b"ab\n")]);
        let mut opts = t.opts("ab");
        opts.max_results = 200;
        let p1 = run_search_with_workers(&opts, &SearchState::default(), 1).unwrap();
        assert_eq!(p1.files.len(), 1);
        assert_eq!(p1.files[0].path, "a_wide.txt");
        assert_eq!(p1.files[0].matches.len(), 1);
        assert_eq!(p1.files[0].matches[0].line, 1);
        assert_eq!(
            p1.next_cursor,
            Some(SearchCursor {
                path: "a_wide.txt".to_string(),
                line: 1,
            })
        );

        opts.cursor = p1.next_cursor;
        let p2 = run_search_with_workers(&opts, &SearchState::default(), 1).unwrap();
        assert_eq!(p2.next_cursor, None);
        let got: Vec<(&str, u32)> = p2
            .files
            .iter()
            .flat_map(|f| f.matches.iter().map(move |m| (f.path.as_str(), m.line)))
            .collect();
        assert_eq!(got, vec![("a_wide.txt", 2), ("b_next.txt", 1)]);
    }

    #[test]
    fn max_files_excludes_oversized_and_non_regular_files() {
        let mut owned: Vec<(String, Vec<u8>)> = Vec::new();
        // 25 valid small files and 10 oversized files interleaved before and after them.
        for i in 0..25usize {
            owned.push((format!("ok_{i:02}.txt"), b"needle\n".to_vec()));
        }
        let oversized = vec![b'z'; 2048];
        for i in 0..10usize {
            owned.push((format!("aa_big_{i:02}.txt"), oversized.clone()));
            owned.push((format!("zz_big_{i:02}.txt"), oversized.clone()));
        }
        let refs: Vec<(&str, &[u8])> = owned
            .iter()
            .map(|(p, b)| (p.as_str(), b.as_slice()))
            .collect();
        let t = TempTree::new(&refs);

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            use std::process::Command;
            symlink(t.dir.join("ok_00.txt"), t.dir.join("aa_link.txt")).unwrap();
            let status = Command::new("mkfifo")
                .arg(t.dir.join("aa_fifo"))
                .status()
                .unwrap();
            assert!(status.success());
        }

        // Exactly 25 valid regular files <= 512 bytes: max_files = 25 must NOT truncate,
        // both inline (1 worker) and parallel (4 workers).
        let mut opts = t.opts("needle");
        opts.max_file_size = 512;
        opts.max_files = 25;
        let single_25 = run_search_with_workers(&opts, &SearchState::default(), 1).unwrap();
        assert_eq!(single_25.files.len(), 25);
        assert_eq!(single_25.truncated, None);
        assert_eq!(single_25.reason, None);
        for _ in 0..5 {
            let par_25 = run_search_with_workers(&opts, &SearchState::default(), 4).unwrap();
            assert_eq!(par_25, single_25);
        }

        // With max_files = 24, parallel must produce exact DFS-order parity with single-threaded
        // (even when later files are much smaller/faster than early files).
        opts.max_files = 24;
        let single_24 = run_search_with_workers(&opts, &SearchState::default(), 1).unwrap();
        assert_eq!(single_24.files.len(), 24);
        assert_eq!(single_24.truncated, Some(true));
        assert_eq!(single_24.reason.as_deref(), Some("max_files"));
        for iter in 0..8 {
            let par_24 = run_search_with_workers(&opts, &SearchState::default(), 4).unwrap();
            assert_eq!(
                par_24, single_24,
                "max_files parity diverged on iter {iter}"
            );
        }

        // Heavy early files + light later files + tight max_results inside max_files:
        // parallel must never drop early files or report max_files instead of max_results.
        let mut skew: Vec<(String, Vec<u8>)> = Vec::new();
        for i in 0..60usize {
            let body = if i < 6 {
                let mut b = "padding line without match\n".repeat(400);
                b.push_str("needle early\n");
                b.into_bytes()
            } else {
                format!("needle late {i}\n").into_bytes()
            };
            skew.push((format!("f_{i:03}.txt"), body));
        }
        let skew_refs: Vec<(&str, &[u8])> = skew
            .iter()
            .map(|(p, b)| (p.as_str(), b.as_slice()))
            .collect();
        let t_skew = TempTree::new(&skew_refs);
        for (max_files, max_results) in [(20, 1000), (20, 4), (20, 12)] {
            let mut sopts = t_skew.opts("needle");
            sopts.max_files = max_files;
            sopts.max_results = max_results;
            let s_out = run_search_with_workers(&sopts, &SearchState::default(), 1).unwrap();
            for iter in 0..8 {
                let p_out = run_search_with_workers(&sopts, &SearchState::default(), 4).unwrap();
                assert_eq!(
                    p_out, s_out,
                    "skew parity failed for max_files={max_files} max_results={max_results} iter={iter}"
                );
            }
        }

        // max_results == 0 with SkippedLongLine must stop at the exact same file under parallel workers.
        let mut long_tree: Vec<(String, Vec<u8>)> = Vec::new();
        let long_hit = format!("{}needle\nshort needle\n", "x".repeat(600));
        for i in 0..30usize {
            long_tree.push((format!("l_{i:02}.txt"), long_hit.as_bytes().to_vec()));
        }
        let long_refs: Vec<(&str, &[u8])> = long_tree
            .iter()
            .map(|(p, b)| (p.as_str(), b.as_slice()))
            .collect();
        let t_long = TempTree::new(&long_refs);
        let mut zopts = t_long.opts("needle");
        zopts.max_line_bytes = 256;
        zopts.max_results = 0;
        let single_zero = run_search_with_workers(&zopts, &SearchState::default(), 1).unwrap();
        assert_eq!(single_zero.reason.as_deref(), Some("max_results"));
        assert_eq!(single_zero.skipped_long_lines, Some(1));
        for iter in 0..8 {
            let par_zero = run_search_with_workers(&zopts, &SearchState::default(), 4).unwrap();
            assert_eq!(
                par_zero, single_zero,
                "max_results=0 long-line parity diverged on iter {iter}"
            );
        }

        // Small inline limit (max_files = 2) with oversized files sorted before valid files.
        let mut small = t.opts("needle");
        small.max_file_size = 512;
        small.max_files = 2;
        let out_small = run_search_with_workers(&small, &SearchState::default(), 4).unwrap();
        assert_eq!(out_small.files.len(), 2);
        assert_eq!(out_small.truncated, Some(true));
        assert_eq!(out_small.reason.as_deref(), Some("max_files"));
    }

    #[test]
    fn cancellation_and_timeout_stop_parallel_workers_promptly() {
        let big_line = "a".repeat(200_000);
        let mut owned: Vec<(String, Vec<u8>)> = Vec::new();
        for i in 0..40usize {
            owned.push((format!("slow_{i:02}.txt"), big_line.as_bytes().to_vec()));
        }
        let refs: Vec<(&str, &[u8])> = owned
            .iter()
            .map(|(p, b)| (p.as_str(), b.as_slice()))
            .collect();
        let t = TempTree::new(&refs);

        // Mid-search cancellation stops parallel workers promptly with Cancelled.
        let mut cancel_opts = t.opts(r"a.*b|a");
        cancel_opts.regex = true;
        cancel_opts.max_results = 100_000_000;
        cancel_opts.timeout_ms = 10_000;
        let state = Arc::new(SearchState::default());
        let state_bg = Arc::clone(&state);
        let canceller = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            state_bg.cancel();
        });
        let t0 = Instant::now();
        let res = run_search_with_workers(&cancel_opts, &state, 4);
        canceller.join().unwrap();
        assert!(matches!(res, Err(SearchError::Cancelled)));
        assert!(
            t0.elapsed() < Duration::from_secs(2),
            "parallel cancellation took {:?}",
            t0.elapsed()
        );

        // Short timeout stops parallel workers promptly with Timeout.
        let mut timeout_opts = t.opts(r"a.*b|a");
        timeout_opts.regex = true;
        timeout_opts.max_results = 100_000_000;
        timeout_opts.timeout_ms = 40;
        let t1 = Instant::now();
        let to_out = run_search_with_workers(&timeout_opts, &SearchState::default(), 4).unwrap();
        assert_eq!(to_out.truncated, Some(true));
        assert_eq!(to_out.reason.as_deref(), Some("timeout"));
        assert!(
            t1.elapsed() < Duration::from_secs(2),
            "parallel timeout took {:?}",
            t1.elapsed()
        );

        // `expire()` mid-search returns sorted, bounded timeout results while
        // the parallel workers wind down cleanly.
        let exp_state = Arc::new(SearchState::default());
        let exp_bg = Arc::clone(&exp_state);
        let mut exp_opts = t.opts(r"a.*b|a");
        exp_opts.regex = true;
        exp_opts.max_results = 100_000_000;
        exp_opts.timeout_ms = 10_000;
        let exp_handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            exp_bg.expire()
        });
        let exp_res = run_search_with_workers(&exp_opts, &exp_state, 4);
        let expired_out = exp_handle.join().unwrap();
        assert!(matches!(exp_res, Err(SearchError::Cancelled)));
        assert_eq!(expired_out.truncated, Some(true));
        assert_eq!(expired_out.reason.as_deref(), Some("timeout"));
    }

    #[test]
    fn rule_limit_stops_parallel_search_and_keeps_earlier_files() {
        let mut owned: Vec<(String, Vec<u8>)> = Vec::new();
        for i in 0..40usize {
            owned.push((format!("a_{i:02}.txt"), b"needle\n".to_vec()));
        }
        let large = vec![b'#'; MAX_IGNORE_FILE_BYTES as usize + 1];
        owned.push(("z_sub/.gitignore".to_string(), large));
        owned.push(("z_sub/secret.txt".to_string(), b"needle\n".to_vec()));
        let refs: Vec<(&str, &[u8])> = owned
            .iter()
            .map(|(p, b)| (p.as_str(), b.as_slice()))
            .collect();
        let t = TempTree::new(&refs);

        let single =
            run_search_with_workers(&t.opts("needle"), &SearchState::default(), 1).unwrap();
        let parallel =
            run_search_with_workers(&t.opts("needle"), &SearchState::default(), 4).unwrap();
        assert_eq!(parallel, single);
        assert_eq!(parallel.files.len(), 40);
        assert_eq!(parallel.truncated, Some(true));
        assert_eq!(parallel.reason.as_deref(), Some("rules"));
        assert!(!parallel.files.iter().any(|f| f.path.starts_with("z_sub/")));
    }
}
