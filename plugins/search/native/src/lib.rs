#![deny(unsafe_code)]

mod excerpt;
mod pattern;
mod search;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Error, Result, Status, Task};
use napi_derive::napi;

use crate::search::{
    run_search, SearchError, SearchOptions, SearchOutput, MAX_FILES, MAX_FILE_SIZE, MAX_LINE_BYTES,
};

/// ABI version verified by the search plugin machine loader.
pub const ABI_VERSION: u32 = 1;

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

/// Lock-free cancellation handle passed to `searchProject`.
#[napi]
pub struct SearchCancelToken {
    cancelled: Arc<AtomicBool>,
}

#[napi]
impl SearchCancelToken {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
        }
    }

    #[napi]
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    #[napi(getter)]
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

impl Default for SearchCancelToken {
    fn default() -> Self {
        Self::new()
    }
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
    pub dir: String,
    pub files: Vec<NativeSearchFile>,
    pub match_count: u32,
    pub truncated: Option<bool>,
    pub reason: Option<String>,
    pub skipped_long_lines: Option<u32>,
}

impl From<SearchOutput> for NativeSearchResult {
    fn from(out: SearchOutput) -> Self {
        Self {
            engine: out.engine,
            dir: out.dir,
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
        }
    }
}

pub struct SearchTask {
    opts: SearchOptions,
    cancelled: Arc<AtomicBool>,
}

#[napi]
impl Task for SearchTask {
    type Output = SearchOutput;
    type JsValue = NativeSearchResult;

    fn compute(&mut self) -> Result<Self::Output> {
        run_search(&self.opts, &self.cancelled).map_err(map_error)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.into())
    }
}

/// Runs a bounded project text search asynchronously on a background worker
/// thread without blocking the host event loop.
#[napi]
pub fn search_project(
    options: NativeSearchOptions,
    cancel: Option<&SearchCancelToken>,
) -> AsyncTask<SearchTask> {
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
    };
    let cancelled = cancel
        .map(|t| Arc::clone(&t.cancelled))
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    AsyncTask::new(SearchTask { opts, cancelled })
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
