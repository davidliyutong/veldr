//! Pure-Rust hublink protocol implementation:
//! - L0 byte-stream length-prefixed framing & `DIAL_RELAY_MAGIC` detection
//! - L1 3-lane multiplexer (`control`, `events`, `bulk`) with flow control,
//!   reassembly caps, pause-bypass, PING/PONG liveness, GOAWAY, and L1-only mode
//! - L2 `Noise_IK_25519_ChaChaPoly_BLAKE2s` handshake, Hello negotiation, 6-way
//!   per-lane AEAD encryption, and HKDF-SHA256 vault verify key derivation

pub mod crypto;
pub mod error;
pub mod frame;
pub mod framing;
pub mod hello;
pub mod liveness;
pub mod mux;
pub mod noise;
pub mod session;
#[cfg(unix)]
pub mod socket;
#[cfg(unix)]
pub mod stdio;
pub mod stream;
pub mod transport;
pub mod verify;

pub use crypto::{
    blake2s_256, chacha20_poly1305_decrypt, chacha20_poly1305_encrypt, constant_time_equal,
    hmac_blake2s, noise_hkdf2, noise_hkdf3, x25519_dh, x25519_public_from_private, X25519KeyPair,
    AEAD_KEY_LEN, AEAD_NONCE_LEN, AEAD_TAG_LEN, BLOCK_LEN, DH_LEN, HASH_LEN,
};
pub use error::{
    CryptoError, FrameCodecError, FramingError, HandshakeError, HublinkError, PeerMetadata,
};
pub use frame::{
    concat_chunks, decode_cancel_reason, decode_credit_payload, decode_frame,
    decode_goaway_payload, decode_open_aux, encode_cancel_reason, encode_credit_payload,
    encode_frame, encode_goaway_payload, encode_open_aux, flags, fragment_message, CancelCode,
    DecodedFrame, FrameType, StreamKind, StreamLanes, ENCRYPTED_OVERHEAD, FRAME_HEADER_LEN,
    MAX_FRAME_PAYLOAD, MAX_MESSAGE_BYTES, MAX_PLAINTEXT_FRAME, MAX_WIRE_FRAME,
};
pub use framing::{
    detect_relay_prefix, encode_length_prefixed, spawn_byte_stream_transport,
    spawn_byte_stream_transport_watched, ByteStreamCloseHandle, ByteStreamFramer,
    ByteStreamOptions, RelayDetectOutcome, RelayDetector, DIAL_RELAY_MAGIC, LENGTH_PREFIX_BYTES,
};
pub use hello::{
    decode_hello, decode_hello_reply, encode_hello, encode_hello_reply, is_valid_cap_name,
    negotiate_hello, negotiate_version, validate_hello, validate_hello_reply, HandshakeErrorCode,
    Hello, HelloAccept, HelloReject, HelloReply, NegotiatedHello, NegotiationOutcome, PeerRanges,
    SessionMode, VersionRange, BROWSER_CONTROL_CAPABILITY, FORWARD_CAPABILITY, HUBLINK_API_VERSION,
    HUBLINK_PROLOGUE, HUBLINK_PROTO_VERSION, MAX_BUILD_LEN, MAX_CAPS, MAX_HELLO_BYTES,
    PAIRING_REQUEST_CAPABILITY, SAVE_PRECONDITIONS_CAPABILITY, VAULT_PROOF_CAPABILITY,
};
pub use liveness::{keep_alive, probe_peer, KeepAliveHandle, KeepAliveOptions};
pub use mux::{
    FrameCommit, Multiplexer, MuxEngine, MuxOptions, MuxStats, PollOutbound,
    DEFAULT_BULK_STREAM_WINDOW, DEFAULT_INITIAL_STREAM_WINDOW, DEFAULT_MAX_CONCURRENT_STREAMS,
    DEFAULT_MAX_OUT_OF_ORDER_IDS, DEFAULT_MAX_SESSION_REASSEMBLY_BYTES,
    DEFAULT_MAX_SESSION_RECV_BYTES, DEFAULT_MAX_STREAM_RECV_BYTES, DEFAULT_SINGLE_PIPE_BULK_BURST,
    QUEUED_MESSAGE_OVERHEAD,
};
pub use noise::{
    derive_per_lane_ciphers, CipherState, NoiseHandshakeResult, NoiseIKInitiator, NoiseIKResponder,
    NoiseSplit, PerLaneCiphers, Role, SymmetricState, MAX_NOISE_MESSAGE, MAX_NONCE,
    NOISE_PROTOCOL_NAME,
};
pub use session::{
    accept_server_session, open_client_session, open_l1_only_session, validate_client_hello_reply,
    ClientSessionOptions, DeviceLookupResult, HublinkSession, ServerSessionOptions,
    DEFAULT_HANDSHAKE_TIMEOUT, DEFAULT_REJECT_CLOSE_DELAY,
};
pub use stream::{
    bridge_control_bypass, is_bypass_bridge_control, BridgeControl, BypassPredicate,
    InboundMessage, MuxStream, MuxStreamHandle, MuxStreamIo, OpenStreamOptions, StreamEvent,
    StreamSendOptions, AUX_CHUNK, AUX_JSON, BRIDGE_BULK_WINDOW, BRIDGE_WINDOW,
    MAX_BYPASS_CONTROL_BYTES,
};
pub use transport::{
    memory_transport_pair, BoundedLaneQueue, L0Event, L0Sender, L0Transport, LaneClass,
    MemoryTransportConfig, QueueOverflow, SendOutcome, TransportKind, DEFAULT_PENDING_BYTES,
    MAX_PENDING_MESSAGES, MIN_MAX_MESSAGE,
};
pub use verify::{derive_session_verify_key, SESSION_VERIFY_KEY_INFO};
