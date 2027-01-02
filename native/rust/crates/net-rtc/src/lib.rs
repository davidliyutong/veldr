//! Pure-Rust WebRTC transport built on `str0m` (sans-IO ICE/DTLS/SCTP with a
//! pure-Rust `dimpl`/`RustCrypto` DTLS provider) and fused directly in-memory
//! with `net-hublink` (Noise IK L2 + 3-lane L1 Multiplexer).

pub mod core;
pub mod crypto;
pub mod error;
pub mod fused;
pub mod ice_gather;
mod ice_net;
pub mod peer;
pub mod protocol;
mod stun;

pub use core::{parse_sdp_max_message_size, ChannelWriteResult, CoreAction, RtcCore};
pub use crypto::{generate_self_signed_dtls_cert, pure_rust_crypto_provider};
pub use error::RtcError;
pub use fused::{RtcHublinkSession, RtcSignalingHandle};
pub use ice_gather::{
    parse_ice_servers, IceGatherer, IceServerEndpoint, ParsedIceServers, TurnTransport,
};
pub use peer::{LanePacket, RtcPeer, RtcPeerControl};
pub use protocol::{
    IceRestartPhase, RtcCommand, RtcEvent, RtcIceCandidate, RtcIceServer, RtcOpenInfo, RtcRole,
    RtcSessionConfig, RtcSessionDescription, RtcStateInfo, SdpType, DEFAULT_FAILED_GRACE,
    DEFAULT_HIGH_WATER_MARK, DEFAULT_LOW_WATER_MARK, DEFAULT_MAX_MESSAGE_CAP, LANE_NAMES,
    MAX_MESSAGE_CAP_LIMIT, MAX_QUEUED_REMOTE_ICE, MIN_MAX_MESSAGE,
};
