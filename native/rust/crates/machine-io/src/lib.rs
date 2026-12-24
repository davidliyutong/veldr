//! Domain-agnostic high-throughput machine I/O primitives:
//! - bounded parallel / BFS directory walk (`walk`)
//! - cross-mount-safe disk usage (`du`)
//! - dirfd-safe async tree operations (`tree`)
//! - OS directory watch with network-FS refusal & macOS FSEvents settle (`watch`)
//! - streaming prefix verification & `.gz`/plain line readers (`prefix`)
//! - lockless SQLite fingerprinting & off-thread read-only queries (`sqlite`)
//!
//! Zero plugin business logic belongs here.

pub mod du;
pub mod prefix;
pub mod sqlite;
pub mod tree;
pub mod walk;
pub mod watch;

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
