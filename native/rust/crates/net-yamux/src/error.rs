//! Error types for `net-yamux`.

use thiserror::Error;

/// Errors returned by [`crate::YamuxSession`] and [`crate::YamuxStream`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum YamuxError {
    #[error("session shutdown")]
    SessionShutdown,

    #[error("stream closed")]
    StreamClosed,

    #[error("stream reset")]
    StreamReset,

    #[error("remote end is not accepting connections")]
    RemoteGoAway,

    #[error("yamux protocol error: {0}")]
    Protocol(String),

    #[error("streams exhausted")]
    StreamsExhausted,

    #[error("connection write timeout")]
    WriteTimeout,

    #[error("stream open timeout")]
    StreamOpenTimeout,

    #[error("keepalive timeout")]
    KeepAliveTimeout,

    #[error("ping timeout")]
    PingTimeout,

    #[error("invalid yamux configuration: {0}")]
    InvalidConfig(String),

    #[error("I/O error: {0}")]
    Io(String),
}

impl YamuxError {
    /// Machine-readable error code matching `backend/shared/proto/yamux.ts`.
    pub fn code(&self) -> &'static str {
        match self {
            Self::SessionShutdown => "ESESSIONSHUTDOWN",
            Self::StreamClosed => "ESTREAMCLOSED",
            Self::StreamReset => "ECONNRESET",
            Self::RemoteGoAway => "EREMOTEGOAWAY",
            Self::Protocol(_) => "EPROTO",
            Self::StreamsExhausted => "EEXHAUSTED",
            Self::WriteTimeout
            | Self::StreamOpenTimeout
            | Self::KeepAliveTimeout
            | Self::PingTimeout => "ETIMEDOUT",
            Self::InvalidConfig(_) => "EINVAL",
            Self::Io(_) => "EIO",
        }
    }
}
