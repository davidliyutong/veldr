// Core directory walk and streaming file search backed by `ignore`,
// `grep-searcher`, and `regex` with bounded memory, file/line/result limits,
// cancellation, deadline enforcement, and deterministic UTF-8 byte-order output.
use std::fs::{self, File, OpenOptions};
use std::io;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use grep_searcher::{BinaryDetection, MmapChoice, Searcher, SearcherBuilder, Sink, SinkMatch};
use ignore::WalkBuilder;

use crate::excerpt::{decode_lossy_1to1, excerpt};
use crate::pattern::{GlobMatcher, QueryMatcher, DEFAULT_IGNORED_DIRS, VCS_DIRS};

/// Maximum size of a single searched file (4 MiB).
pub const MAX_FILE_SIZE: u64 = 4 << 20;
/// Maximum number of regular files read in one search (100,000).
pub const MAX_FILES: usize = 100_000;
/// Maximum line length searched/returned (256 KiB); longer matching lines are
/// skipped and counted in `skipped_long_lines`.
pub const MAX_LINE_BYTES: usize = 256 << 10;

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
    pub dir: String,
    pub files: Vec<SearchFile>,
    pub match_count: u32,
    pub truncated: Option<bool>,
    pub reason: Option<String>,
    pub skipped_long_lines: Option<u32>,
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
        if line.last() == Some(&b'\r') {
            line = &line[..line.len() - 1];
        }

        if line.len() > self.max_line_bytes {
            *self.skipped_long_lines = self.skipped_long_lines.saturating_add(1);
            return Ok(true);
        }

        let left = self.max_results.saturating_sub(*self.match_count);
        if left == 0 {
            return Ok(false);
        }

        let spans = self.matcher.line_matches(line, left);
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

fn check_root(dir: &str) -> Result<(), SearchError> {
    let meta = fs::metadata(dir).map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => SearchError::NotFound(format!("{dir}: {e}")),
        io::ErrorKind::PermissionDenied => SearchError::Denied(format!("{dir}: {e}")),
        _ => SearchError::Failed(format!("{dir}: {e}")),
    })?;
    if !meta.is_dir() {
        return Err(SearchError::NotDir(format!("{dir} is not a directory")));
    }
    Ok(())
}

pub fn run_search(
    opts: &SearchOptions,
    cancelled: &Arc<AtomicBool>,
) -> Result<SearchOutput, SearchError> {
    if opts.timeout_ms == 0 {
        return Ok(SearchOutput {
            engine: "native".to_string(),
            dir: opts.dir.clone(),
            files: Vec::new(),
            match_count: 0,
            truncated: Some(true),
            reason: Some("timeout".to_string()),
            skipped_long_lines: None,
        });
    }
    if cancelled.load(Ordering::Relaxed) {
        return Err(SearchError::Cancelled);
    }

    check_root(&opts.dir)?;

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

    let root = Path::new(&opts.dir).to_path_buf();
    let root_for_filter = root.clone();
    let exclude_for_filter = exclude.clone();
    let cancel_for_filter = Arc::clone(cancelled);

    let mut builder = WalkBuilder::new(&root);
    builder
        .hidden(false)
        .follow_links(false)
        .same_file_system(false)
        .standard_filters(false)
        .sort_by_file_name(|a, b| a.as_encoded_bytes().cmp(b.as_encoded_bytes()));

    if !opts.no_ignore {
        builder
            .git_ignore(true)
            .ignore(true)
            .require_git(false)
            .parents(true)
            .git_global(false)
            .git_exclude(false);
    }

    builder.filter_entry(move |entry| {
        if entry.depth() == 0 {
            return true;
        }
        if cancel_for_filter.load(Ordering::Relaxed) {
            return false;
        }
        let Some(rel) = rel_posix(&root_for_filter, entry.path()) else {
            return true;
        };
        !exclude_for_filter.self_matches(&rel)
    });

    let mut searcher = SearcherBuilder::new()
        .line_number(true)
        .binary_detection(BinaryDetection::quit(b'\x00'))
        .memory_map(MmapChoice::never())
        .build();

    let deadline = Instant::now() + Duration::from_millis(opts.timeout_ms);
    let mut files: Vec<SearchFile> = Vec::new();
    let mut match_count: usize = 0;
    let mut files_read: usize = 0;
    let mut skipped_long_lines: u32 = 0;
    let mut truncated = false;
    let mut reason: Option<String> = None;

    let mut set_reason = |why: &str| {
        if !truncated {
            truncated = true;
            reason = Some(why.to_string());
        }
    };

    for entry in builder.build() {
        if cancelled.load(Ordering::Relaxed) {
            return Err(SearchError::Cancelled);
        }
        if Instant::now() >= deadline {
            set_reason("timeout");
            break;
        }
        let Ok(entry) = entry else {
            continue;
        };
        if entry.depth() == 0 {
            continue;
        }
        // Only regular files (never directories, symlinks, FIFOs, sockets, or devices).
        if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
            continue;
        }
        let Some(rel) = rel_posix(&root, entry.path()) else {
            continue;
        };
        if !include.is_empty() && !include.any_matches(&rel) {
            continue;
        }

        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.len() > opts.max_file_size {
            continue;
        }

        if files_read >= opts.max_files {
            set_reason("max_files");
            break;
        }
        files_read += 1;

        let Ok(file) = open_regular_nonblocking(entry.path()) else {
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
            cancelled: cancelled.as_ref(),
            deadline,
            max_line_bytes: opts.max_line_bytes,
            max_results: opts.max_results,
            match_count: &mut match_count,
            skipped_long_lines: &mut skipped_long_lines,
            matches: Vec::new(),
            cancelled_hit: false,
            timed_out: false,
        };

        let _ = searcher.search_reader(&matcher, file, &mut sink);
        if sink.cancelled_hit {
            return Err(SearchError::Cancelled);
        }
        if !sink.matches.is_empty() {
            files.push(SearchFile {
                path: rel,
                matches: sink.matches,
            });
        }
        if sink.timed_out {
            set_reason("timeout");
            break;
        }
        if match_count >= opts.max_results {
            set_reason("max_results");
            break;
        }
    }

    if skipped_long_lines > 0 {
        set_reason("long_line");
    }
    drop(set_reason);

    if cancelled.load(Ordering::Relaxed) && reason.as_deref() != Some("timeout") {
        return Err(SearchError::Cancelled);
    }

    files.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));

    Ok(SearchOutput {
        engine: "native".to_string(),
        dir: opts.dir.clone(),
        files,
        match_count: match_count.min(u32::MAX as usize) as u32,
        truncated: if truncated { Some(true) } else { None },
        reason,
        skipped_long_lines: if skipped_long_lines > 0 {
            Some(skipped_long_lines)
        } else {
            None
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicU64;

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
}
