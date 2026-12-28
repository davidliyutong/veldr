mod endpoint;
mod error;
mod hublink;
mod loopback;
mod machine_io;
mod machine_sys;
mod quic;
mod rtc;
#[cfg(unix)]
mod socket;
mod splice;
mod wire;
mod yamux;

use napi_derive::napi;

pub use hublink::{
    NativeHello, NativeHublinkSession, NativeHublinkStream, NativeLaneCounters, NativeMuxOptions,
    NativeMuxStats, NativeOpenStreamOptions, NativeStdioBatch, NativeStdioL1Mux,
    NativeStdioL1MuxOptions, NativeStdioOpenResult, NativeStdioStreamEvent, NativeStdioStreamInfo,
    NativeStdioTrySendResult, NativeStreamEvent, NativeVersionRange,
};
pub use loopback::*;
pub use machine_io::{
    io_advance_file_prefix_fd, io_advance_file_prefix_fd_sync, io_compute_file_prefix_fd,
    io_compute_file_prefix_fd_sync, io_copy_descriptors, io_copy_file, io_copy_tree,
    io_measure_disk_usage, io_move_no_replace, io_mutable_file_stamp, io_remove_tree,
    io_sqlite_fingerprint, io_sqlite_read_only_query, io_verify_file_prefix_fd,
    io_verify_file_prefix_fd_sync, io_verify_file_prefix_path, io_walk_dir, NativeCancelToken,
    NativeCopyTreeOutcome, NativeDirWatch, NativeDirWatchEvent, NativeDirWatchOptions,
    NativeDiskUsageItem, NativeDiskUsageOptions, NativeDiskUsageResult, NativeFileLineBatch,
    NativeFileLineReader, NativeFileLineReaderOptions, NativeGzLineReader, NativePrefixHasher,
    NativePrefixOptions, NativePrefixProof, NativePrefixVerifyResult, NativeSqliteFingerprint,
    NativeSqliteReader, NativeWalkEntry, NativeWalkOptions, NativeWalkResult,
};
pub use machine_sys::{
    sys_argv_of, sys_cwd_of, sys_darwin_is_watchable_fs, sys_environ_of, sys_environ_of_async,
    sys_exec_replace, sys_flock, sys_funlock, sys_is_watchable_fs, sys_is_watchable_fs_async,
    sys_list_procs_async, sys_open_dir_at, sys_open_files_of, sys_open_files_of_async,
    sys_open_no_links, sys_parent_of, sys_peer_cred, sys_pgid_of, sys_process_group,
    sys_process_group_async, sys_rename_no_replace, sys_send_descriptor, sys_socket_pair,
    sys_start_of, sys_start_of_async, sys_start_token, sys_tpgid_of, sys_unlink_at, NativeDirBatch,
    NativeDirEntry, NativeDirPool, NativeDirPoolOptions, NativeDirReader, NativeEnvEntry,
    NativeOpenNoLinksResult, NativePeerCred, NativeProcEntry, NativeProcParent,
};
pub use quic::{
    NativeQuicDialOptions, NativeQuicListenHandle, NativeQuicListenOptions, NativeQuicPeer,
    NativeQuicSession, NativeQuicStream,
};
pub use rtc::{
    rtc_create_peer, rtc_start_fused_client, rtc_start_fused_server, NativeDeviceLookupRequest,
    NativeFusedClientOptions, NativeFusedRtcClient, NativeFusedRtcServer, NativeFusedServerOptions,
    NativeRtcEvent, NativeRtcIceCandidate, NativeRtcIceServer, NativeRtcLanePacket, NativeRtcPeer,
    NativeRtcSessionConfig, NativeRtcSessionDescription,
};
#[cfg(unix)]
pub use socket::*;
pub use splice::{splice_streams, NativeSpliceReport, NativeSpliceSession};
pub use wire::*;
pub use yamux::{NativeYamuxConfig, NativeYamuxSession, NativeYamuxStream};

/// Current native addon ABI version verified by the JS loader.
pub const ABI_VERSION: u32 = 6;

/// A source-run hub has no supervisor pipe. Use the same SQLite transaction
/// implementation after the host has prepared its database layout.
#[napi]
pub fn device_registry(path: String, command: String) -> napi::Result<String> {
    let command =
        serde_json::from_str(&command).map_err(|_| napi::Error::from_reason("invalid"))?;
    let result = device_registry::local(std::path::Path::new(&path), command)
        .map_err(napi::Error::from_reason)?;
    Ok(result.to_string())
}

/// Minimal liveness probe for cross-runtime addon verification.
#[napi]
pub fn ping() -> String {
    "pong".to_string()
}

/// Returns the numeric ABI version exported by this native addon.
#[napi]
pub fn abi_version() -> u32 {
    ABI_VERSION
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smoke_exports_match_contract() {
        assert_eq!(ping(), "pong");
        assert_eq!(abi_version(), ABI_VERSION);
    }
}
