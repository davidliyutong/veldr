//! Error types for hublink L0 framing, L1 multiplexing, and L2 Noise IK sessions.

use thiserror::Error;

use crate::hello::{HandshakeErrorCode, VersionRange};

/// Errors produced by L1 frame encoding and decoding.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum FrameCodecError {
    #[error("frame length {len} shorter than header {expected}")]
    TruncatedFrame { len: usize, expected: usize },
    #[error("unknown frame type {0}")]
    UnknownFrameType(u8),
    #[error("invalid frame flags: 0x{0:02x}")]
    InvalidFlags(u8),
    #[error("invalid stream id {stream_id} for frame type {frame_type}")]
    InvalidStreamId { frame_type: u8, stream_id: u32 },
    #[error("message length {len} exceeds limit {limit}")]
    MessageTooLarge { len: usize, limit: usize },
    #[error("max_payload must be >= 1")]
    InvalidMaxPayload,
}

impl FrameCodecError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::TruncatedFrame { .. } => "truncated_frame",
            Self::UnknownFrameType(_) => "unknown_frame_type",
            Self::InvalidFlags(_) => "invalid_flags",
            Self::InvalidStreamId { .. } => "invalid_stream_id",
            Self::MessageTooLarge { .. } => "message_too_large",
            Self::InvalidMaxPayload => "invalid_max_payload",
        }
    }
}

/// Errors produced by L0 length-prefixed framing.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum FramingError {
    #[error("transport message {len} exceeds max_message {max_message}")]
    MessageTooLarge { len: usize, max_message: usize },
    #[error("transport frame length {len} exceeds max_message {max_message}")]
    FrameTooLarge { len: usize, max_message: usize },
    #[error("invalid max_message {0}: must be >= 65536")]
    InvalidMaxMessage(usize),
}

impl FramingError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::MessageTooLarge { .. } => "message_too_large",
            Self::FrameTooLarge { .. } => "frame_too_large",
            Self::InvalidMaxMessage(_) => "invalid_max_message",
        }
    }
}

/// Errors produced by Noise IK cryptographic operations.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum CryptoError {
    #[error("invalid key: {0}")]
    InvalidKey(&'static str),
    #[error("invalid nonce: {0}")]
    InvalidNonce(&'static str),
    #[error("X25519 DH produced low-order all-zero shared secret")]
    InvalidDh,
    #[error("ChaCha20-Poly1305 authentication failed")]
    DecryptFailed,
    #[error("Noise CipherState nonce exhausted")]
    NonceExhausted,
    #[error("invalid Noise handshake state: {0}")]
    InvalidState(&'static str),
    #[error("invalid Noise message: {0}")]
    InvalidMessage(String),
    #[error("Noise message length {len} exceeds {max}")]
    MessageTooLarge { len: usize, max: usize },
}

impl CryptoError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidKey(_) => "invalid_key",
            Self::InvalidNonce(_) => "invalid_nonce",
            Self::InvalidDh => "invalid_dh",
            Self::DecryptFailed => "decrypt_failed",
            Self::NonceExhausted => "nonce_exhausted",
            Self::InvalidState(_) => "invalid_state",
            Self::InvalidMessage(_) => "invalid_message",
            Self::MessageTooLarge { .. } => "message_too_large",
        }
    }
}

/// Peer version/build metadata attached to handshake rejection errors.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PeerMetadata {
    pub proto: Option<VersionRange>,
    pub api: Option<VersionRange>,
    pub build: Option<String>,
}

/// Errors produced during L2 Noise IK + Hello handshake.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
#[error("{message}")]
pub struct HandshakeError {
    pub code: HandshakeErrorCode,
    pub message: String,
    pub peer: PeerMetadata,
    pub transport_lost: bool,
}

impl HandshakeError {
    pub fn new(code: HandshakeErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            peer: PeerMetadata::default(),
            transport_lost: false,
        }
    }

    pub fn with_peer(mut self, peer: PeerMetadata) -> Self {
        self.peer = peer;
        self
    }

    pub fn with_transport_lost(mut self, lost: bool) -> Self {
        self.transport_lost = lost;
        self
    }
}

/// Top-level hublink error for stream and multiplexer operations.
#[derive(Debug, Error)]
pub enum HublinkError {
    #[error("frame codec error: {0}")]
    Frame(#[from] FrameCodecError),
    #[error("framing error: {0}")]
    Framing(#[from] FramingError),
    #[error("crypto error: {0}")]
    Crypto(#[from] CryptoError),
    #[error("handshake error: {0}")]
    Handshake(#[from] HandshakeError),
    #[error("multiplexer closing")]
    MuxClosing,
    #[error("multiplexer closed: {0}")]
    MuxClosed(String),
    #[error("stream closed")]
    StreamClosed,
    #[error("stream cancelled ({code}): {reason}")]
    StreamCancelled { code: u8, reason: String },
    #[error("max concurrent streams ({0}) reached")]
    MaxStreamsReached(usize),
    #[error("stream ID space exhausted")]
    StreamIdExhausted,
    #[error("ping payload exceeds 64 bytes")]
    PingPayloadTooLarge,
    #[error("ping {seq} timed out after {timeout_ms}ms")]
    PingTimeout { seq: u32, timeout_ms: u64 },
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}
