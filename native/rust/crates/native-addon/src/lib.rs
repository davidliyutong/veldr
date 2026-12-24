mod error;
mod hublink;
mod quic;
mod rtc;
mod splice;
mod yamux;

use napi_derive::napi;

pub use hublink::{
    NativeHello, NativeHublinkSession, NativeHublinkStream, NativeLaneCounters, NativeMuxOptions,
    NativeMuxStats, NativeOpenStreamOptions, NativeStdioBatch, NativeStdioL1Mux,
    NativeStdioL1MuxOptions, NativeStdioOpenResult, NativeStdioStreamEvent, NativeStdioStreamInfo,
    NativeStdioTrySendResult, NativeStreamEvent, NativeVersionRange,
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
pub use splice::{splice_streams, NativeSpliceReport, NativeSpliceSession};
pub use yamux::{NativeYamuxConfig, NativeYamuxSession, NativeYamuxStream};

/// Current native addon ABI version verified by the JS loader.
pub const ABI_VERSION: u32 = 2;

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
