//! Domain-agnostic OS syscall, process inspection, and hung-mount-isolated
//! directory reader primitives for POSIX hosts (returning `ENOSYS` errors on
//! unsupported platforms such as Windows).

pub mod dir_pool;
pub mod error;
pub mod exec;
pub mod fs;
pub mod proc;
#[cfg(unix)]
pub mod service;

pub use dir_pool::{
    DirBatch, DirEntry, DirKind, DirPool, DirPoolConfig, DirReader, DEFAULT_DIR_POOL_IDLE_MS,
    DEFAULT_DIR_POOL_SIZE, DEFAULT_DIR_POOL_WAIT_MS,
};
pub use error::SysError;
pub use exec::exec_replace;
pub use fs::{
    darwin_is_watchable_fs, flock_fd, funlock_fd, is_watchable_fs, open_dir_at, open_no_links,
    probe_watchable_fs, rename_no_replace, safe_stack_size, unlink_at, OpenNoLinksResult,
    WatchableFs, LINUX_NETWORK_FS_MAGICS,
};
pub use proc::{
    argv_of, cwd_of, environ_of, list_procs, open_files_of, parent_of, peer_cred, pgid_of,
    proc_args_and_env, process_group, socket_pair, start_of, start_token, tpgid_of, PeerCred,
    ProcArgsEnv, ProcEntry, ProcParent, DEFAULT_MAX_ENVIRON_BYTES, DEFAULT_MAX_FDS,
    DEFAULT_MAX_PROCS,
};

#[cfg(unix)]
pub mod rights;
