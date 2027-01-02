//! Domain-agnostic high-throughput machine I/O primitives:
//! - bounded parallel / BFS directory walk (`walk`)
//! - cross-mount-safe disk usage (`du`)
//! - dirfd-safe async tree operations (`tree`)
//! - OS directory watch with network-FS refusal & macOS FSEvents settle (`watch`)
//! - streaming prefix verification & `.gz`/plain line readers (`prefix`)
//! - lockless SQLite fingerprinting & off-thread read-only queries (`sqlite`)
//!
//! Zero plugin business logic belongs here.

#[cfg(unix)]
pub mod assets;
pub mod du;
#[cfg(unix)]
pub mod files;
pub mod prefix;
pub mod sqlite;
pub mod tree;
pub mod walk;
pub mod watch;
pub mod work;

pub use du::{
    measure_disk_usage, DiskUsageItem, DiskUsageOptions, DiskUsageResult, DEFAULT_DU_MAX_ENTRIES,
    DEFAULT_DU_TIMEOUT_MS,
};
pub use prefix::{
    advance_file_prefix_fd, compute_file_prefix_fd, dup_fd_cloexec, mutable_file_stamp,
    sample_offsets, verify_file_prefix_fd, verify_file_prefix_path, FileBytesBatch, FileChunkBatch,
    FileLineBatch, FileLineReader, FileLineReaderOptions, GzLineReader, OwnedDupFd, PrefixHasher,
    PrefixOptions, PrefixProof, PrefixVerifyResult, MAX_FULL_PREFIX_BYTES, MAX_LINE_BYTES,
    SAMPLE_ANCHORS, SAMPLE_WINDOW_BYTES,
};
pub use sqlite::{
    sqlite_fingerprint, sqlite_read_only_query, SqlParam, SqlQueryBatch, SqlReadOnlyOptions,
    SqlReply, SqlRow, SqlValue, SqliteFingerprint, SqliteReader, SQLITE_NO_ANSWER,
};
pub use tree::{copy_file, copy_tree, move_no_replace, remove_tree, CopyTreeOutcome};
pub use walk::{walk_dir, WalkEntry, WalkMode, WalkOptions, WalkResult};
pub use watch::{DirWatch, DirWatchEvent, DirWatchOptions, DEFAULT_FSEVENTS_SETTLE_MS};
pub use work::WorkToken;

/// File types and modes as `u32`: `mode_t` is `u16` on macOS and `u32` on Linux,
/// where the casts would be refused as unnecessary.
#[cfg(unix)]
#[allow(clippy::unnecessary_cast)]
mod mode {
    pub const FMT: u32 = libc::S_IFMT as u32;
    pub const DIR: u32 = libc::S_IFDIR as u32;
    pub const REG: u32 = libc::S_IFREG as u32;
    pub const LNK: u32 = libc::S_IFLNK as u32;

    pub fn of(st: &libc::stat) -> u32 {
        st.st_mode as u32
    }
}

/// `readdir` tells an error from the end only by an errno set before it.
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
