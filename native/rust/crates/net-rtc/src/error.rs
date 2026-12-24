//! Error types for `net-rtc` with machine-readable error codes matching the
//! hublink WebRTC signaling contract.

use thiserror::Error;

/// Error returned by `net-rtc` signaling, DataChannel, and fused session operations.
#[derive(Debug, Error)]
pub enum RtcError {
    #[error("invalid configuration: {0}")]
    InvalidConfig(String),
    #[error("rtc session closed: {0}")]
    SessionClosed(String),
    #[error("timed out: {0}")]
    Timeout(String),
    #[error("create offer failed: {0}")]
    OfferFailed(String),
    #[error("create answer failed: {0}")]
    AnswerFailed(String),
    #[error("set remote description failed: {0}")]
    RemoteDescFailed(String),
    #[error("add ICE candidate failed: {0}")]
    IceCandidateFailed(String),
    #[error("ICE restart failed: {0}")]
    IceRestartFailed(String),
    #[error("invalid channel config: {0}")]
    InvalidChannelConfig(String),
    #[error("negotiated SCTP maxMessageSize {got} is below required minimum {min}")]
    MaxMessageTooSmall { got: u32, min: u32 },
    #[error("payload {len} exceeds maxMessage {max}")]
    MessageTooLarge { len: usize, max: u32 },
    #[error("lane {0} not open")]
    LaneNotOpen(&'static str),
    #[error("send failed: {0}")]
    SendFailed(String),
    #[error("socket/network I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("hublink error: {0}")]
    Hublink(#[from] net_hublink::HublinkError),
}

impl RtcError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidConfig(_) => "invalid_config",
            Self::SessionClosed(_) => "session_closed",
            Self::Timeout(_) => "timeout",
            Self::OfferFailed(_) => "offer_failed",
            Self::AnswerFailed(_) => "answer_failed",
            Self::RemoteDescFailed(_) => "remote_desc_failed",
            Self::IceCandidateFailed(_) => "ice_candidate_failed",
            Self::IceRestartFailed(_) => "ice_restart_failed",
            Self::InvalidChannelConfig(_) => "invalid_channel_config",
            Self::MaxMessageTooSmall { .. } => "max_message_too_small",
            Self::MessageTooLarge { .. } => "message_too_large",
            Self::LaneNotOpen(_) => "send_failed",
            Self::SendFailed(_) => "send_failed",
            Self::Io(_) => "protocol_error",
            Self::Hublink(_) => "protocol_error",
        }
    }
}
