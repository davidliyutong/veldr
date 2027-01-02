#![deny(unsafe_code)]

mod excerpt;
mod pattern;
mod search;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use napi::bindgen_prelude::Object;
use napi::{Env, Error, Result, Status};
use napi_derive::napi;

use crate::search::{
    run_search, SearchCursor, SearchError, SearchOptions, SearchOutput, SearchState, MAX_FILES,
    MAX_FILE_SIZE, MAX_LINE_BYTES,
};

/// ABI version verified by the search plugin machine loader.
pub const ABI_VERSION: u32 = 3;

/// Searches at once in this process, whichever worker started them.
const MAX_RUNNING: usize = 4;
static RUNNING: AtomicUsize = AtomicUsize::new(0);

/// A search's place, held by its thread: a search stuck in a filesystem call
/// keeps it after its caller, or the caller's whole worker, has gone, so that
/// retries on a stalled mount cannot accumulate threads.
struct Slot;

impl Slot {
    fn take() -> Option<Self> {
        RUNNING
            .try_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < MAX_RUNNING).then_some(n + 1)
            })
            .ok()
            .map(|_| Self)
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        RUNNING.fetch_sub(1, Ordering::AcqRel);
    }
}

fn coded_error(code: &str, message: impl std::fmt::Display) -> Error {
    Error::new(Status::GenericFailure, format!("[{code}] {message}"))
}

fn map_error(err: SearchError) -> Error {
    match err {
        SearchError::BadRegex(msg) => coded_error("bad_regex", msg),
        SearchError::Cancelled => coded_error("cancelled", "the search was given up"),
        SearchError::NotFound(msg) => coded_error("not_found", msg),
        SearchError::NotDir(msg) => coded_error("not_dir", msg),
        SearchError::Denied(msg) => coded_error("denied", msg),
        SearchError::Failed(msg) => coded_error("failed", msg),
    }
}

/// Minimal liveness probe for addon verification.
#[napi]
pub fn ping() -> String {
    "pong".to_string()
}

/// Returns the numeric ABI version exported by this plugin native addon.
#[napi]
pub fn abi_version() -> u32 {
    ABI_VERSION
}

/// The caller's hold on one search.
#[napi]
pub struct SearchCancelToken {
    state: Arc<SearchState>,
}

#[napi]
impl SearchCancelToken {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            state: Arc::new(SearchState::default()),
        }
    }

    #[napi]
    pub fn cancel(&self) {
        self.state.cancel();
    }

    /// Gives up on a search that did not stop at its deadline and returns what
    /// it found. Its promise then rejects, if its thread ever ends.
    #[napi]
    pub fn expire(&self) -> NativeSearchResult {
        self.state.expire().into()
    }

    #[napi(getter)]
    pub fn is_cancelled(&self) -> bool {
        self.state.is_cancelled()
    }
}

impl Default for SearchCancelToken {
    fn default() -> Self {
        Self::new()
    }
}

#[napi(object)]
pub struct NativeSearchCursor {
    pub path: String,
    pub line: u32,
}

#[napi(object)]
pub struct NativeSearchOptions {
    pub dir: String,
    pub query: String,
    pub regex: Option<bool>,
    pub case_sensitive: Option<bool>,
    pub whole_word: Option<bool>,
    pub no_ignore: Option<bool>,
    pub includes: Option<Vec<String>>,
    pub excludes: Option<Vec<String>>,
    pub max_results: u32,
    pub timeout_ms: u32,
    pub max_file_size: Option<u32>,
    pub max_files: Option<u32>,
    pub max_line_bytes: Option<u32>,
    pub cursor: Option<NativeSearchCursor>,
}

#[napi(object)]
pub struct NativeSearchMatch {
    pub line: u32,
    pub col: u32,
    pub preview: String,
    pub ranges: Vec<Vec<u32>>,
}

#[napi(object)]
pub struct NativeSearchFile {
    pub path: String,
    pub matches: Vec<NativeSearchMatch>,
}

#[napi(object)]
pub struct NativeSearchResult {
    pub engine: String,
    pub files: Vec<NativeSearchFile>,
    pub match_count: u32,
    pub truncated: Option<bool>,
    pub reason: Option<String>,
    pub skipped_long_lines: Option<u32>,
    pub next_cursor: Option<NativeSearchCursor>,
}

impl From<SearchOutput> for NativeSearchResult {
    fn from(out: SearchOutput) -> Self {
        Self {
            engine: out.engine,
            files: out
                .files
                .into_iter()
                .map(|f| NativeSearchFile {
                    path: f.path,
                    matches: f
                        .matches
                        .into_iter()
                        .map(|m| NativeSearchMatch {
                            line: m.line,
                            col: m.col,
                            preview: m.preview,
                            ranges: m.ranges,
                        })
                        .collect(),
                })
                .collect(),
            match_count: out.match_count,
            truncated: out.truncated,
            reason: out.reason,
            skipped_long_lines: out.skipped_long_lines,
            next_cursor: out.next_cursor.map(|c| NativeSearchCursor {
                path: c.path,
                line: c.line,
            }),
        }
    }
}

type Resolver = Box<dyn FnOnce(Env) -> Result<NativeSearchResult> + Send>;

/// Runs a bounded project text search on a thread of its own: the runtime's
/// shared pool also serves the host's file I/O, which searches would hold up,
/// for ever on a stalled mount.
#[napi(ts_return_type = "Promise<NativeSearchResult>")]
pub fn search_project<'env>(
    env: &'env Env,
    options: NativeSearchOptions,
    token: &SearchCancelToken,
) -> Result<Object<'env>> {
    let busy = || coded_error("busy", "too many searches are running");
    let slot = Slot::take().ok_or_else(busy)?;
    let opts = SearchOptions {
        dir: options.dir,
        query: options.query,
        regex: options.regex.unwrap_or(false),
        case_sensitive: options.case_sensitive.unwrap_or(false),
        whole_word: options.whole_word.unwrap_or(false),
        no_ignore: options.no_ignore.unwrap_or(false),
        includes: options.includes.unwrap_or_default(),
        excludes: options.excludes.unwrap_or_default(),
        max_results: options.max_results as usize,
        timeout_ms: u64::from(options.timeout_ms),
        max_file_size: options
            .max_file_size
            .map(u64::from)
            .unwrap_or(MAX_FILE_SIZE),
        max_files: options.max_files.map(|v| v as usize).unwrap_or(MAX_FILES),
        max_line_bytes: options
            .max_line_bytes
            .map(|v| v as usize)
            .unwrap_or(MAX_LINE_BYTES),
        cursor: options.cursor.map(|c| SearchCursor {
            path: c.path,
            line: c.line,
        }),
    };
    let state = Arc::clone(&token.state);
    let (deferred, promise) = env.create_deferred::<NativeSearchResult, Resolver>()?;
    std::thread::Builder::new()
        .name("search".to_string())
        .spawn(move || {
            let result = run_search(&opts, &state);
            // Before the promise settles, or the next search could be refused.
            drop(slot);
            match result {
                Ok(out) => deferred.resolve(Box::new(move |_| Ok(out.into()))),
                Err(err) => deferred.reject(map_error(err)),
            }
        })
        .map_err(|_| busy())?;
    Ok(promise)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smoke_exports_match_contract() {
        assert_eq!(ping(), "pong");
        assert_eq!(abi_version(), ABI_VERSION);
        let token = SearchCancelToken::new();
        assert!(!token.is_cancelled());
        token.cancel();
        assert!(token.is_cancelled());
    }
}
