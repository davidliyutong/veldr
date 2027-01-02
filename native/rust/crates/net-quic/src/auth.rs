//! Stream-0 one-time token authentication matching `native/quic/internal/session/auth.go`.
//!
//! Wire exchange on the first client-initiated bidirectional stream (QUIC stream ID 0):
//! 1. Client opens bidi stream 0, writes `[u16be len][token]` (`1..=4096` bytes),
//!    and half-closes write (`finish`).
//! 2. Server accepts stream 0 within `AUTH_HANDSHAKE_TIMEOUT` (`2s`), reads length
//!    and token, compares in constant time, replies with `0x01`, and closes stream 0.

use std::time::Duration;

use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::error::QuicError;

/// Caps the internal stream-0 token exchange on both client and server.
pub const AUTH_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(2);

/// Maximum allowed auth token byte length (avoids unbounded wire allocations).
pub const MAX_TOKEN_BYTES: usize = 4096;

/// Single-byte server acknowledgment sent on stream 0 upon valid token match.
pub const AUTH_ACK_OK: u8 = 0x01;

/// Validates a non-empty auth token within `[1, MAX_TOKEN_BYTES]`.
pub fn validate_token(token: &[u8]) -> Result<&[u8], QuicError> {
    if token.is_empty() {
        return Err(QuicError::InvalidToken(
            "token must not be empty".to_string(),
        ));
    }
    if token.len() > MAX_TOKEN_BYTES {
        return Err(QuicError::InvalidToken(format!(
            "token exceeds {MAX_TOKEN_BYTES} bytes"
        )));
    }
    Ok(token)
}

/// Client-side stream-0 authentication: opens the first bidi stream (ID 0),
/// writes `[u16be len][token]`, half-closes write, and waits for `0x01` ACK.
pub async fn perform_client_auth(conn: &quinn::Connection, token: &[u8]) -> Result<(), QuicError> {
    let token = validate_token(token)?;
    tokio::time::timeout(AUTH_HANDSHAKE_TIMEOUT, async {
        let (mut send, mut recv) = conn
            .open_bi()
            .await
            .map_err(|e| classify_auth_conn_err("open auth stream", &e))?;

        let stream_id = u64::from(send.id());
        if stream_id != 0 {
            return Err(QuicError::AuthFailed(format!(
                "unexpected client auth stream id {stream_id} (want 0)"
            )));
        }

        let mut payload = Zeroizing::new(Vec::with_capacity(2 + token.len()));
        payload.extend_from_slice(&(token.len() as u16).to_be_bytes());
        payload.extend_from_slice(token);

        send.write_all(&payload)
            .await
            .map_err(|e| QuicError::AuthFailed(format!("write auth token: {e}")))?;
        send.finish()
            .map_err(|e| QuicError::AuthFailed(format!("close auth stream write side: {e}")))?;

        let mut ack = [0u8; 1];
        recv.read_exact(&mut ack)
            .await
            .map_err(|e| classify_read_exact_err("read auth ack", &e))?;

        if ack[0] != AUTH_ACK_OK {
            return Err(QuicError::AuthFailed(format!(
                "unexpected ack byte 0x{:02x}",
                ack[0]
            )));
        }
        Ok(())
    })
    .await
    .map_err(|_| QuicError::AuthFailed("auth handshake timed out".to_string()))?
}

/// Server-side stream-0 authentication: accepts the first bidi stream, verifies
/// stream ID == 0, reads `[u16be len][token]`, compares in constant time, writes
/// `0x01`, and closes stream 0.
pub async fn perform_server_auth(
    conn: &quinn::Connection,
    expected_token: &[u8],
) -> Result<(), QuicError> {
    let expected_token = validate_token(expected_token)?;
    tokio::time::timeout(AUTH_HANDSHAKE_TIMEOUT, async {
        let (mut send, mut recv) = conn
            .accept_bi()
            .await
            .map_err(|e| classify_auth_conn_err("accept auth stream", &e))?;

        let stream_id = u64::from(send.id());
        if stream_id != 0 {
            return Err(QuicError::AuthFailed(format!(
                "unexpected auth stream id {stream_id} (want 0)"
            )));
        }

        let mut len_buf = [0u8; 2];
        recv.read_exact(&mut len_buf)
            .await
            .map_err(|e| classify_read_exact_err("read auth token length", &e))?;
        let tok_len = usize::from(u16::from_be_bytes(len_buf));
        if tok_len == 0 || tok_len > MAX_TOKEN_BYTES {
            return Err(QuicError::AuthFailed(format!(
                "invalid wire token length {tok_len}"
            )));
        }

        let mut got_token = Zeroizing::new(vec![0u8; tok_len]);
        recv.read_exact(&mut got_token)
            .await
            .map_err(|e| classify_read_exact_err("read auth token", &e))?;

        if !bool::from(got_token.as_slice().ct_eq(expected_token)) {
            return Err(QuicError::AuthFailed("auth token rejected".to_string()));
        }

        send.write_all(&[AUTH_ACK_OK])
            .await
            .map_err(|e| QuicError::AuthFailed(format!("write auth ack: {e}")))?;
        send.finish()
            .map_err(|e| QuicError::AuthFailed(format!("close auth stream: {e}")))?;

        Ok(())
    })
    .await
    .map_err(|_| QuicError::AuthFailed("auth handshake timed out".to_string()))?
}

fn classify_auth_conn_err(context: &str, err: &quinn::ConnectionError) -> QuicError {
    let is_crypto = match err {
        quinn::ConnectionError::TransportError(te) => {
            crate::error::is_crypto_error_code(u64::from(te.code))
        }
        quinn::ConnectionError::ConnectionClosed(frame) => {
            crate::error::is_crypto_error_code(u64::from(frame.error_code))
        }
        _ => false,
    };
    if is_crypto {
        return QuicError::SpkiMismatch(format!("{context}: {err}"));
    }
    QuicError::AuthFailed(format!("{context}: {err}"))
}

fn classify_read_exact_err(context: &str, err: &quinn::ReadExactError) -> QuicError {
    if let quinn::ReadExactError::ReadError(quinn::ReadError::ConnectionLost(conn_err)) = err {
        return classify_auth_conn_err(context, conn_err);
    }
    QuicError::AuthFailed(format!("{context}: {err}"))
}
