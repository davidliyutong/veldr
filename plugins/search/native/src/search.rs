// Core directory walk and streaming file search backed by `ignore`,
// `grep-searcher`, and `regex` with bounded memory, file/line/result limits,
// cancellation, deadline enforcement, and deterministic UTF-8 byte-order output.
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use grep_searcher::{BinaryDetection, MmapChoice, Searcher, SearcherBuilder, Sink, SinkMatch};
use ignore::gitignore::{Gitignore, GitignoreBuilder};

use crate::excerpt::{decode_lossy_1to1, excerpt};
use crate::pattern::{GlobMatcher, MatchAbort, QueryMatcher, DEFAULT_IGNORED_DIRS, VCS_DIRS};

/// Maximum size of a single searched file (4 MiB).
pub const MAX_FILE_SIZE: u64 = 4 << 20;
/// Maximum number of regular files read in one search (100,000).
pub const MAX_FILES: usize = 100_000;
/// Maximum line length searched/returned (256 KiB); longer matching lines are
/// skipped and counted in `skipped_long_lines`.
pub const MAX_LINE_BYTES: usize = 256 << 10;

/// Safety bounds on ignore files (`.gitignore`, `.ignore`, `.rgignore`).
const MAX_IGNORE_FILE_BYTES: u64 = 128 << 10;
const MAX_IGNORE_TOTAL_BYTES: usize = 4 << 20;
const MAX_IGNORE_TOTAL_RULES: usize = 8192;
/// Marks a repository's root: a directory, or a file in a worktree or submodule.
const REPOSITORY_MARKER: &str = ".git";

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

#[derive(Default)]
struct Found {
    files: Vec<SearchFile>,
    match_count: usize,
    skipped_long_lines: u32,
}

/// What a running search shares with the thread that waits for it. A search
/// stuck in a filesystem call never holds `found`, so its waiter can still
/// take the matches.
#[derive(Default)]
pub struct SearchState {
    cancelled: AtomicBool,
    found: Mutex<Found>,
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
        self.take(Some(StopReason::Timeout))
    }

    fn take(&self, stopped: Option<StopReason>) -> SearchOutput {
        let mut found =
            std::mem::take(&mut *self.found.lock().unwrap_or_else(PoisonError::into_inner));
        found
            .files
            .sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
        let skipped = found.skipped_long_lines;
        let reason = stopped.or((skipped > 0).then_some(StopReason::LongLine));
        SearchOutput {
            engine: "native".to_string(),
            files: found.files,
            match_count: found.match_count.min(u32::MAX as usize) as u32,
            truncated: reason.map(|_| true),
            reason: reason.map(|r| r.as_str().to_string()),
            skipped_long_lines: (skipped > 0).then_some(skipped),
        }
    }

    fn add(&self, file: Option<SearchFile>, match_count: usize, skipped_long_lines: u32) {
        let mut found = self.found.lock().unwrap_or_else(PoisonError::into_inner);
        found.files.extend(file);
        found.match_count = match_count;
        found.skipped_long_lines = skipped_long_lines;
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
    match_count: &'a mut usize,
    skipped_long_lines: &'a mut u32,
    matches: Vec<SearchMatch>,
    cancelled_hit: bool,
    timed_out: bool,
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
            *self.skipped_long_lines = self.skipped_long_lines.saturating_add(1);
            return Ok(true);
        }

        let left = self.max_results.saturating_sub(*self.match_count);
        if left == 0 {
            return Ok(false);
        }

        let spans =
            match self
                .matcher
                .line_matches_bounded(line, left, self.cancelled, self.deadline)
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

        let ex = excerpt(line, &spans);
        let line_no = mat.line_number().unwrap_or(0).min(u64::from(u32::MAX)) as u32;
        self.matches.push(SearchMatch {
            line: line_no,
            col: ex.col,
            preview: ex.preview,
            ranges: ex.ranges,
        });
        *self.match_count += spans.len();
        Ok(*self.match_count < self.max_results)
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

pub fn run_search(opts: &SearchOptions, state: &SearchState) -> Result<SearchOutput, SearchError> {
    if opts.timeout_ms == 0 {
        return Ok(state.take(Some(StopReason::Timeout)));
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

    let mut searcher = SearcherBuilder::new()
        .line_number(true)
        .binary_detection(BinaryDetection::quit(b'\x00'))
        .memory_map(MmapChoice::never())
        .build();

    let mut match_count: usize = 0;
    let mut files_read: usize = 0;
    let mut skipped_long_lines: u32 = 0;
    let mut stopped: Option<StopReason> = None;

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
                return Ok(state.take(Some(StopReason::Rules)));
            }
        }
    }

    struct WalkFrame {
        dir: PathBuf,
        ignores: IgnoreChain,
    }
    let mut stack: Vec<WalkFrame> = vec![WalkFrame {
        dir: root.clone(),
        ignores: initial_ignores,
    }];

    'walk: while let Some(frame) = stack.pop() {
        if state.is_cancelled() {
            return Err(SearchError::Cancelled);
        }
        if Instant::now() >= deadline {
            stopped = Some(StopReason::Timeout);
            break;
        }
        if frame.dir != root && !verify_non_symlink_dir(&frame.dir) {
            continue;
        }

        let Ok(rd) = fs::read_dir(&frame.dir) else {
            continue;
        };
        let mut entries: Vec<(std::ffi::OsString, PathBuf, Option<fs::FileType>)> = Vec::new();
        for ent in rd {
            if state.is_cancelled() {
                return Err(SearchError::Cancelled);
            }
            if Instant::now() >= deadline {
                stopped = Some(StopReason::Timeout);
                break 'walk;
            }
            let Ok(ent) = ent else {
                continue;
            };
            let ft = ent.file_type().ok();
            entries.push((ent.file_name(), ent.path(), ft));
        }
        // Deterministic UTF-8 raw byte order per directory.
        entries.sort_by(|a, b| a.0.as_encoded_bytes().cmp(b.0.as_encoded_bytes()));

        let mut ignores = frame.ignores;
        if !opts.no_ignore {
            let has = |name: &str| {
                entries
                    .binary_search_by(|e| e.0.as_encoded_bytes().cmp(name.as_bytes()))
                    .is_ok()
            };
            if ignores.enter(&frame.dir, has, &mut ignore_budget).is_err() {
                stopped = Some(StopReason::Rules);
                break;
            }
        }

        let mut subdirs: Vec<PathBuf> = Vec::new();
        for (_name, entry_path, ft_opt) in entries {
            if state.is_cancelled() {
                return Err(SearchError::Cancelled);
            }
            if Instant::now() >= deadline {
                stopped = Some(StopReason::Timeout);
                break 'walk;
            }

            let Some(rel) = rel_posix(&root, &entry_path) else {
                continue;
            };
            if exclude.self_matches(&rel) {
                continue;
            }

            let ft = match ft_opt {
                Some(ft) => ft,
                None => match fs::symlink_metadata(&entry_path) {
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
            if !opts.no_ignore && ignores.is_ignored(&entry_path, is_dir) {
                continue;
            }

            if is_dir {
                subdirs.push(entry_path);
                continue;
            }

            if !include.is_empty() && !include.any_matches(&rel) {
                continue;
            }

            let Ok(meta) = fs::symlink_metadata(&entry_path) else {
                continue;
            };
            if !meta.file_type().is_file() || meta.len() > opts.max_file_size {
                continue;
            }

            if files_read >= opts.max_files {
                stopped = Some(StopReason::MaxFiles);
                break 'walk;
            }
            files_read += 1;

            let Ok(file) = open_regular_nonblocking(&entry_path) else {
                continue;
            };
            // Re-check fstat on the open descriptor to prevent TOCTOU with symlinks/FIFOs.
            let Ok(fd_meta) = file.metadata() else {
                continue;
            };
            if !fd_meta.file_type().is_file() || fd_meta.len() > opts.max_file_size {
                continue;
            }

            let mut sink = FileSink {
                matcher: &matcher,
                cancelled: &state.cancelled,
                deadline,
                max_line_bytes: opts.max_line_bytes,
                max_results: opts.max_results,
                match_count: &mut match_count,
                skipped_long_lines: &mut skipped_long_lines,
                matches: Vec::new(),
                cancelled_hit: false,
                timed_out: false,
            };

            // Cap bytes read to `opts.max_file_size` so growing/virtual files cannot exceed it,
            // and wrap `matcher` with per-search cancellation and deadline enforcement.
            let bounded = matcher.bounded(&state.cancelled, deadline);
            let _ = searcher.search_reader(&bounded, file.take(opts.max_file_size), &mut sink);
            match bounded.abort_reason() {
                Some(MatchAbort::Cancelled) => sink.cancelled_hit = true,
                Some(MatchAbort::TimedOut) => sink.timed_out = true,
                None => {}
            }
            if sink.cancelled_hit {
                return Err(SearchError::Cancelled);
            }
            let timed_out = sink.timed_out;
            let file = (!sink.matches.is_empty()).then_some(SearchFile {
                path: rel,
                matches: sink.matches,
            });
            state.add(file, match_count, skipped_long_lines);
            if timed_out {
                stopped = Some(StopReason::Timeout);
                break 'walk;
            }
            if match_count >= opts.max_results {
                stopped = Some(StopReason::MaxResults);
                break 'walk;
            }
        }

        // Push subdirectories in reverse sorted order so DFS pops them in ascending byte order.
        for sub in subdirs.into_iter().rev() {
            stack.push(WalkFrame {
                dir: sub,
                ignores: ignores.clone(),
            });
        }
    }

    if state.is_cancelled() && stopped != Some(StopReason::Timeout) {
        return Err(SearchError::Cancelled);
    }
    Ok(state.take(stopped))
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
}
