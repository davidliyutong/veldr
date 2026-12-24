//! Error types and close-reason classification for `net-quic`.

use std::fmt;
use thiserror::Error;

/// QUIC application error code for normal graceful session close.
pub const APP_ERR_NORMAL_CLOSE: u32 = 0x0000;

/// QUIC application error code when stream-0 token authentication fails.
pub const APP_ERR_AUTH_FAILED: u32 = 0x1001;

/// QUIC stream error code used when resetting or stopping a stream.
pub const STREAM_ERR_RESET: u32 = 0x2001;

/// Returns true when a QUIC transport error code falls in RFC 9000 §20.1
/// `CRYPTO_ERROR` range (`0x0100..=0x01ff`, TLS alert codes).
pub fn is_crypto_error_code(code: u64) -> bool {
    (0x0100..=0x01ff).contains(&code)
}

/// Reason a peer SPKI verification callback rejected a TLS certificate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpkiRejectReason {
    InvalidCertChain { count: usize },
    CertParseError(String),
    SpkiMismatch,
}

impl fmt::Display for SpkiRejectReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidCertChain { count } => {
                write!(f, "peer must present exactly one certificate, got {count}")
            }
            Self::CertParseError(msg) => write!(f, "parse peer certificate: {msg}"),
            Self::SpkiMismatch => {
                write!(f, "peer SPKI SHA-256 does not match pinned digest")
            }
        }
    }
}

/// Classified reason why a [`crate::QuicSession`] closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloseReason {
    /// Clean application close with `APP_ERR_NORMAL_CLOSE` (`0x0000`).
    Normal(String),
    /// Peer closed with a non-zero QUIC application error code.
    AppError { code: u64, reason: String },
    /// Connection timed out due to idle timeout.
    IdleTimeout,
    /// Peer sent a QUIC stateless reset token.
    StatelessReset,
    /// QUIC transport-level error.
    TransportError(String),
    /// Closed locally by the application.
    LocallyClosed,
}

impl CloseReason {
    /// Wire-compatible string representation matching `native/quic`.
    pub fn as_reason_string(&self) -> String {
        match self {
            Self::Normal(msg) if !msg.is_empty() => msg.clone(),
            Self::Normal(_) | Self::LocallyClosed => "closed".to_string(),
            Self::AppError { code, reason } if !reason.is_empty() => {
                format!("app_error:{code}:{reason}")
            }
            Self::AppError { code, .. } => format!("app_error:{code}"),
            Self::IdleTimeout => "idle_timeout".to_string(),
            Self::StatelessReset => "stateless_reset".to_string(),
            Self::TransportError(msg) => format!("transport_error:{msg}"),
        }
    }

    pub(crate) fn from_quinn(err: &quinn::ConnectionError) -> Self {
        match err {
            quinn::ConnectionError::ApplicationClosed(app) => {
                let code = app.error_code.into_inner();
                let reason = String::from_utf8_lossy(&app.reason).into_owned();
                if code == u64::from(APP_ERR_NORMAL_CLOSE) {
                    Self::Normal(reason)
                } else {
                    Self::AppError { code, reason }
                }
            }
            quinn::ConnectionError::TimedOut => Self::IdleTimeout,
            quinn::ConnectionError::Reset => Self::StatelessReset,
            quinn::ConnectionError::LocallyClosed => Self::LocallyClosed,
            quinn::ConnectionError::TransportError(te) => {
                Self::TransportError(format!("{}", te.code))
            }
            other => Self::TransportError(other.to_string()),
        }
    }
}

/// Errors produced by `net-quic`.
#[derive(Debug, Error)]
pub enum QuicError {
    #[error("invalid SPKI SHA-256 hex digest: {0}")]
    InvalidSpki(String),

    #[error("invalid auth token: {0}")]
    InvalidToken(String),

    #[error("invalid configuration: {0}")]
    InvalidConfig(String),

    #[error("certificate generation or parsing failed: {0}")]
    CertError(String),

    #[error("UDP bind failed: {0}")]
    BindFailed(String),

    #[error("peer SPKI SHA-256 mismatch: {0}")]
    SpkiMismatch(String),

    #[error("stream-0 authentication failed: {0}")]
    AuthFailed(String),

    #[error("accept timeout exceeded: {0}")]
    AcceptTimeout(String),

    #[error("accept failed: {0}")]
    AcceptFailed(String),

    #[error("dial timeout exceeded: {0}")]
    DialTimeout(String),

    #[error("dial failed: {0}")]
    DialFailed(String),

    #[error("session closed: {0}")]
    Closed(String),

    #[error("stream reset: {0}")]
    StreamReset(String),

    #[error("stream closed")]
    StreamClosed,

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

impl QuicError {
    /// Stable machine-readable error code matching `native/quic` and `quicmux.ts`.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidSpki(_) => "invalid_spki",
            Self::InvalidToken(_) => "invalid_token",
            Self::InvalidConfig(_) => "invalid_config",
            Self::CertError(_) => "cert_error",
            Self::BindFailed(_) => "bind_failed",
            Self::SpkiMismatch(_) => "spki_mismatch",
            Self::AuthFailed(_) => "auth_failed",
            Self::AcceptTimeout(_) => "accept_timeout",
            Self::AcceptFailed(_) => "accept_failed",
            Self::DialTimeout(_) => "dial_timeout",
            Self::DialFailed(_) => "dial_failed",
            Self::Closed(_) => "closed",
            Self::StreamReset(_) => "stream_reset",
            Self::StreamClosed => "stream_closed",
            Self::Io(_) => "io_error",
        }
    }
}
