//! Async QUIC listener, session, and bidirectional stream abstractions built on
//! `quinn` with mutual SPKI pinning, single-shot listener teardown, and native
//! QUIC backpressure (zero stdio framing).

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use quinn::{ClientConfig, Endpoint, EndpointConfig, IdleTimeout, ServerConfig, TransportConfig};
use quinn_proto::VarInt;
use socket2::{Domain, Protocol, Socket, Type};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::task::JoinSet;
use zeroize::{Zeroize, Zeroizing};

use crate::auth::{perform_client_auth, perform_server_auth, validate_token};
use crate::error::{
    is_crypto_error_code, CloseReason, QuicError, SpkiRejectReason, APP_ERR_AUTH_FAILED,
    APP_ERR_NORMAL_CLOSE, STREAM_ERR_RESET,
};
use crate::quinn_crypto::{
    PureHandshakeTokenKey, PureHmacKey, PureQuicClientConfig, PureQuicServerConfig,
};
use crate::tls::{client_tls_config, new_reject_slot, server_tls_config, QuicIdentity, RejectSlot};

/// Default ephemeral UDP listener accept deadline.
pub const DEFAULT_ACCEPT_TIMEOUT: Duration = Duration::from_secs(10);

/// Default QUIC dial + stream-0 auth deadline.
pub const DEFAULT_DIAL_TIMEOUT: Duration = Duration::from_millis(1500);

/// Maximum time allowed for an individual TLS/QUIC handshake.
pub const HANDSHAKE_IDLE_TIMEOUT: Duration = Duration::from_secs(5);

/// Periodic QUIC keepalive ping interval.
pub const KEEP_ALIVE_INTERVAL: Duration = Duration::from_secs(15);

/// Connection idle timeout after which an unresponsive peer is closed.
pub const MAX_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

/// Maximum concurrent peer-initiated bidirectional streams.
pub const MAX_CONCURRENT_BIDI_STREAMS: u32 = 1024;

/// Unidirectional streams are disabled (bidirectional streams only).
pub const MAX_CONCURRENT_UNI_STREAMS: u32 = 0;

/// Receive window of each stream: 80 MB/s at a round trip of 100 ms. quinn closes
/// the connection once a stream's window holds more than 1024 separate gaps, and
/// a window of 16 MiB reaches that when slow start overshoots a long fast path.
pub const STREAM_RECV_WINDOW: u32 = 8 << 20;

/// Receive window of the connection, which is also the most memory unread data
/// can take. Streams nobody reads each hold one stream window of it, so it leaves
/// room for new and interactive streams beside two dozen of them.
pub const CONN_RECV_WINDOW: u32 = 256 << 20;

/// Unacknowledged data kept for retransmission across all streams.
pub const SEND_WINDOW: u64 = 16 << 20;

/// Maximum concurrent in-flight QUIC handshakes on a single-shot listener
/// (bounds memory/CPU against handshake floods while keeping legitimate peer unblocked).
const MAX_INFLIGHT_HANDSHAKES: usize = 64;

/// Synthetic SNI passed to `quinn::Endpoint::connect` (certificates are
/// self-signed and verified strictly by pinned SPKI SHA-256, not hostname).
const SYNTHETIC_SNI: &str = "agent-quic-ephemeral";

/// Returns the [`TransportConfig`] both ends use.
pub fn default_transport_config() -> TransportConfig {
    let mut cfg = TransportConfig::default();
    cfg.keep_alive_interval(Some(KEEP_ALIVE_INTERVAL));
    cfg.max_idle_timeout(Some(
        IdleTimeout::try_from(MAX_IDLE_TIMEOUT).expect("60s fits in VarInt"),
    ));
    cfg.max_concurrent_bidi_streams(VarInt::from_u32(MAX_CONCURRENT_BIDI_STREAMS));
    cfg.max_concurrent_uni_streams(VarInt::from_u32(MAX_CONCURRENT_UNI_STREAMS));
    // quinn has no window tuning: a stream's window is fixed when it connects.
    cfg.stream_receive_window(VarInt::from_u32(STREAM_RECV_WINDOW));
    cfg.receive_window(VarInt::from_u32(CONN_RECV_WINDOW));
    cfg.send_window(SEND_WINDOW);
    cfg
}

/// Information describing a bound ephemeral UDP listener socket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListenInfo {
    pub port: u16,
    pub addr: SocketAddr,
    pub spki_sha256: String,
}

/// Configuration for a single-shot ephemeral QUIC listener.
#[derive(Debug, Clone)]
pub struct ListenConfig {
    /// Optional bind address (e.g. `"127.0.0.1:0"` or `"[::]:0"`).
    /// When `None` or empty, attempts dual-stack `[::]:0` and falls back to `0.0.0.0:0`.
    pub bind: Option<String>,
    pub identity: QuicIdentity,
    pub peer_spki: [u8; 32],
    pub token: Vec<u8>,
    pub accept_timeout: Duration,
}

impl ListenConfig {
    pub fn new(identity: QuicIdentity, peer_spki: [u8; 32], token: impl Into<Vec<u8>>) -> Self {
        Self {
            bind: None,
            identity,
            peer_spki,
            token: token.into(),
            accept_timeout: DEFAULT_ACCEPT_TIMEOUT,
        }
    }
}

impl Drop for ListenConfig {
    fn drop(&mut self) {
        self.token.zeroize();
    }
}

/// Configuration for an outbound QUIC dialer.
#[derive(Debug, Clone)]
pub struct DialConfig {
    pub addr: SocketAddr,
    pub identity: QuicIdentity,
    pub peer_spki: [u8; 32],
    pub token: Vec<u8>,
    pub timeout: Duration,
}

impl Drop for DialConfig {
    fn drop(&mut self) {
        self.token.zeroize();
    }
}

impl DialConfig {
    pub fn new(
        addr: SocketAddr,
        identity: QuicIdentity,
        peer_spki: [u8; 32],
        token: impl Into<Vec<u8>>,
    ) -> Self {
        Self {
            addr,
            identity,
            peer_spki,
            token: token.into(),
            timeout: DEFAULT_DIAL_TIMEOUT,
        }
    }
}

/// Binds a UDP socket for the listener: dual-stack `[::]:0` with fallback to `0.0.0.0:0`
/// when `bind` is `None`, empty, or `":0"`.
fn bind_listener_udp(bind: Option<&str>) -> Result<UdpSocket, QuicError> {
    match bind.map(str::trim) {
        None | Some("") | Some(":0") => bind_dual_stack_ephemeral(),
        Some(raw) => {
            let addr: SocketAddr = raw
                .parse()
                .map_err(|e| QuicError::BindFailed(format!("invalid bind address {raw:?}: {e}")))?;
            bind_udp_addr(addr)
        }
    }
}

fn bind_dual_stack_ephemeral() -> Result<UdpSocket, QuicError> {
    if let Ok(sock) = Socket::new(Domain::IPV6, Type::DGRAM, Some(Protocol::UDP)) {
        // Best-effort dual-stack so IPv4 and IPv6 clients can both reach the port.
        let _ = sock.set_only_v6(false);
        let addr = SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0);
        if sock.bind(&addr.into()).is_ok() {
            let std_sock: UdpSocket = sock.into();
            return Ok(std_sock);
        }
    }
    bind_udp_addr(SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0))
}

fn bind_client_udp(remote: SocketAddr) -> Result<UdpSocket, QuicError> {
    if remote.is_ipv4() {
        bind_udp_addr(SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0))
    } else {
        bind_udp_addr(SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0))
            .or_else(|_| bind_dual_stack_ephemeral())
    }
}

fn bind_udp_addr(addr: SocketAddr) -> Result<UdpSocket, QuicError> {
    let domain = if addr.is_ipv4() {
        Domain::IPV4
    } else {
        Domain::IPV6
    };
    let sock = Socket::new(domain, Type::DGRAM, Some(Protocol::UDP))
        .map_err(|e| QuicError::BindFailed(format!("create UDP socket for {addr}: {e}")))?;
    if addr.is_ipv6() && addr.ip().is_unspecified() {
        let _ = sock.set_only_v6(false);
    }
    sock.bind(&addr.into())
        .map_err(|e| QuicError::BindFailed(format!("bind UDP {addr}: {e}")))?;
    Ok(sock.into())
}

fn make_endpoint_config() -> Result<EndpointConfig, QuicError> {
    let hmac_key = PureHmacKey::random()
        .map_err(|e| QuicError::BindFailed(format!("generate stateless reset key: {e}")))?;
    Ok(EndpointConfig::new(Arc::new(hmac_key)))
}

/// A single-shot ephemeral QUIC listener.
///
/// Consuming [`QuicListener::accept`] accepts at most one mutually-pinned and
/// token-authenticated peer, immediately disabling the listener so no second
/// peer can connect on the UDP port. Dropping an unaccepted listener releases
/// the UDP socket immediately.
pub struct QuicListener {
    endpoint: Option<Endpoint>,
    info: ListenInfo,
    token: Zeroizing<Vec<u8>>,
    accept_timeout: Duration,
    reject_slot: RejectSlot,
}

impl QuicListener {
    /// Binds an ephemeral UDP port and configures TLS 1.3 mutual SPKI pinning.
    ///
    /// Returns synchronously-bound [`ListenInfo`] via [`QuicListener::info`]
    /// before any peer is accepted.
    pub async fn bind(cfg: ListenConfig) -> Result<Self, QuicError> {
        validate_token(&cfg.token)?;
        let accept_timeout = if cfg.accept_timeout.is_zero() {
            DEFAULT_ACCEPT_TIMEOUT
        } else {
            cfg.accept_timeout
        };

        let reject_slot = new_reject_slot();
        let tls_cfg = server_tls_config(&cfg.identity, cfg.peer_spki, Some(reject_slot.clone()))?;
        let quic_crypto = PureQuicServerConfig::new(Arc::new(tls_cfg))
            .map_err(|e| QuicError::InvalidConfig(e.to_string()))?;
        let token_key = PureHandshakeTokenKey::random()
            .map_err(|e| QuicError::BindFailed(format!("generate handshake token key: {e}")))?;

        let mut server_cfg = ServerConfig::new(Arc::new(quic_crypto), Arc::new(token_key));
        server_cfg.transport_config(Arc::new(default_transport_config()));

        let udp = bind_listener_udp(cfg.bind.as_deref())?;
        let local_addr = udp
            .local_addr()
            .map_err(|e| QuicError::BindFailed(format!("query bound UDP addr: {e}")))?;

        let runtime = quinn::default_runtime()
            .ok_or_else(|| QuicError::InvalidConfig("no async runtime available".to_string()))?;
        let endpoint = Endpoint::new(make_endpoint_config()?, Some(server_cfg), udp, runtime)
            .map_err(|e| QuicError::BindFailed(format!("create QUIC endpoint: {e}")))?;

        let info = ListenInfo {
            port: local_addr.port(),
            addr: local_addr,
            spki_sha256: cfg.identity.spki_sha256_hex().to_string(),
        };

        Ok(Self {
            endpoint: Some(endpoint),
            info,
            token: Zeroizing::new(cfg.token.clone()),
            accept_timeout,
            reject_slot,
        })
    }

    pub fn info(&self) -> &ListenInfo {
        &self.info
    }

    /// Waits up to `accept_timeout` for one mutually-authenticated peer, runs
    /// stream-0 token authentication, and immediately disables the UDP listener
    /// so no second peer can connect.
    pub async fn accept(mut self) -> Result<QuicSession, QuicError> {
        let endpoint = self
            .endpoint
            .as_ref()
            .expect("listener endpoint always present before accept")
            .clone();
        let deadline = Instant::now() + self.accept_timeout;
        let mut handshakes: JoinSet<Result<quinn::Connection, quinn::ConnectionError>> =
            JoinSet::new();

        let conn = loop {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                handshakes.abort_all();
                drop(endpoint);
                self.close_listener_socket().await;
                return Err(self.timeout_error());
            };

            tokio::select! {
                biased;
                Some(joined) = handshakes.join_next(), if !handshakes.is_empty() => {
                    match joined {
                        Ok(Ok(conn)) => break conn,
                        Ok(Err(_)) | Err(_) => {
                            // Unauthorized peer failed TLS handshake (e.g. bad client SPKI);
                            // keep listening so a legitimate client cannot be DoS'd.
                            continue;
                        }
                    }
                }
                incoming_opt = tokio::time::timeout(remaining, endpoint.accept()) => {
                    match incoming_opt {
                        Err(_) => {
                            handshakes.abort_all();
                            drop(endpoint);
                            self.close_listener_socket().await;
                            return Err(self.timeout_error());
                        }
                        Ok(None) => {
                            handshakes.abort_all();
                            drop(endpoint);
                            self.close_listener_socket().await;
                            return Err(QuicError::AcceptFailed("endpoint closed".to_string()));
                        }
                        Ok(Some(incoming)) => {
                            if handshakes.len() >= MAX_INFLIGHT_HANDSHAKES {
                                incoming.refuse();
                                continue;
                            }
                            let Ok(connecting) = incoming.accept() else {
                                continue;
                            };
                            let hs_budget = remaining.min(HANDSHAKE_IDLE_TIMEOUT);
                            handshakes.spawn(async move {
                                match tokio::time::timeout(hs_budget, connecting).await {
                                    Ok(res) => res,
                                    Err(_) => Err(quinn::ConnectionError::TimedOut),
                                }
                            });
                        }
                    }
                }
            }
        };

        // Immediately stop accepting any further peers and cancel any in-flight
        // parallel handshakes before running stream-0 auth.
        endpoint.set_server_config(None);
        handshakes.abort_all();
        while let Some(res) = handshakes.join_next().await {
            if let Ok(Ok(extra)) = res {
                extra.close(VarInt::from_u32(APP_ERR_AUTH_FAILED), b"listener closed");
            }
        }

        // Verify one-time auth token on internal stream 0 before activating session.
        if let Err(err) = perform_server_auth(&conn, &self.token).await {
            conn.close(VarInt::from_u32(APP_ERR_AUTH_FAILED), b"invalid auth token");
            drop(conn);
            drop(endpoint);
            self.close_listener_socket().await;
            return Err(err);
        }

        let ep = self
            .endpoint
            .take()
            .expect("listener endpoint always present");
        drop(endpoint);
        Ok(QuicSession::from_parts(ep, conn))
    }

    fn timeout_error(&self) -> QuicError {
        let last_reject = self.reject_slot.lock().ok().and_then(|guard| guard.clone());
        match last_reject {
            Some(reason) => QuicError::AcceptTimeout(format!(
                "accept timeout exceeded (last handshake rejection: {reason})"
            )),
            None => QuicError::AcceptTimeout("accept timeout exceeded".to_string()),
        }
    }

    async fn close_listener_socket(&mut self) {
        if let Some(ep) = self.endpoint.take() {
            ep.set_server_config(None);
            ep.close(VarInt::from_u32(APP_ERR_NORMAL_CLOSE), b"listener closed");
            ep.wait_idle().await;
            drop(ep);
            // Yield so quinn's background EndpointDriver wakes and drops the UdpSocket.
            for _ in 0..4 {
                tokio::task::yield_now().await;
            }
        }
    }
}

impl Drop for QuicListener {
    fn drop(&mut self) {
        if let Some(ep) = self.endpoint.take() {
            ep.set_server_config(None);
            ep.close(VarInt::from_u32(APP_ERR_NORMAL_CLOSE), b"listener dropped");
        }
    }
}

/// An authenticated, mutually-pinned QUIC session multiplexing bidirectional
/// [`QuicStream`]s directly over UDP.
#[derive(Clone)]
pub struct QuicSession {
    endpoint: Endpoint,
    conn: quinn::Connection,
    closed: Arc<AtomicBool>,
}

impl QuicSession {
    fn from_parts(endpoint: Endpoint, conn: quinn::Connection) -> Self {
        Self {
            endpoint,
            conn,
            closed: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Dials a remote QUIC listener, verifying TLS 1.3 mutual SPKI pinning and
    /// stream-0 one-time token authentication.
    pub async fn dial(cfg: DialConfig) -> Result<Self, QuicError> {
        validate_token(&cfg.token)?;
        let timeout = if cfg.timeout.is_zero() {
            DEFAULT_DIAL_TIMEOUT
        } else {
            cfg.timeout
        };

        let reject_slot = new_reject_slot();
        let tls_cfg = client_tls_config(&cfg.identity, cfg.peer_spki, Some(reject_slot.clone()))?;
        let quic_crypto = PureQuicClientConfig::new(Arc::new(tls_cfg))
            .map_err(|e| QuicError::InvalidConfig(e.to_string()))?;

        let mut client_cfg = ClientConfig::new(Arc::new(quic_crypto));
        client_cfg.transport_config(Arc::new(default_transport_config()));

        let udp = bind_client_udp(cfg.addr)?;
        let runtime = quinn::default_runtime()
            .ok_or_else(|| QuicError::InvalidConfig("no async runtime available".to_string()))?;
        let mut endpoint = Endpoint::new(make_endpoint_config()?, None, udp, runtime)
            .map_err(|e| QuicError::BindFailed(format!("create client QUIC endpoint: {e}")))?;
        endpoint.set_default_client_config(client_cfg);

        let connecting = endpoint
            .connect(cfg.addr, SYNTHETIC_SNI)
            .map_err(|e| QuicError::DialFailed(e.to_string()))?;

        let deadline = Instant::now() + timeout;
        let hs_timeout = timeout.min(HANDSHAKE_IDLE_TIMEOUT);
        let conn = match tokio::time::timeout(hs_timeout, connecting).await {
            Ok(Ok(conn)) => conn,
            Ok(Err(conn_err)) => {
                endpoint.close(VarInt::from_u32(APP_ERR_NORMAL_CLOSE), b"dial failed");
                return Err(classify_dial_error(&conn_err, &reject_slot));
            }
            Err(_) => {
                endpoint.close(VarInt::from_u32(APP_ERR_NORMAL_CLOSE), b"dial timeout");
                if let Some(SpkiRejectReason::SpkiMismatch) =
                    reject_slot.lock().ok().and_then(|g| g.clone())
                {
                    return Err(QuicError::SpkiMismatch(
                        "peer SPKI SHA-256 mismatch".to_string(),
                    ));
                }
                return Err(QuicError::DialTimeout("dial timed out".to_string()));
            }
        };

        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            conn.close(VarInt::from_u32(APP_ERR_AUTH_FAILED), b"dial timeout");
            endpoint.close(VarInt::from_u32(APP_ERR_AUTH_FAILED), b"dial timeout");
            return Err(QuicError::DialTimeout(
                "dial timed out before auth".to_string(),
            ));
        }

        let auth_res =
            tokio::time::timeout(remaining, perform_client_auth(&conn, &cfg.token)).await;
        match auth_res {
            Ok(Ok(())) => Ok(Self::from_parts(endpoint, conn)),
            Ok(Err(err)) => {
                conn.close(VarInt::from_u32(APP_ERR_AUTH_FAILED), b"auth failed");
                endpoint.close(VarInt::from_u32(APP_ERR_AUTH_FAILED), b"auth failed");
                Err(err)
            }
            Err(_) => {
                conn.close(VarInt::from_u32(APP_ERR_AUTH_FAILED), b"dial timeout");
                endpoint.close(VarInt::from_u32(APP_ERR_AUTH_FAILED), b"dial timeout");
                Err(QuicError::DialTimeout("auth timed out".to_string()))
            }
        }
    }

    pub fn remote_addr(&self) -> SocketAddr {
        self.conn.remote_address()
    }

    pub fn local_addr(&self) -> Result<SocketAddr, QuicError> {
        self.endpoint
            .local_addr()
            .map_err(|e| QuicError::BindFailed(e.to_string()))
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire) || self.conn.close_reason().is_some()
    }

    /// Opens a new bidirectional QUIC stream with native flow-control backpressure.
    pub async fn open_stream(&self) -> Result<QuicStream, QuicError> {
        let (send, recv) = self
            .conn
            .open_bi()
            .await
            .map_err(|e| QuicError::Closed(CloseReason::from_quinn(&e).as_reason_string()))?;
        Ok(QuicStream::new(send, recv))
    }

    /// Accepts the next peer-initiated bidirectional QUIC stream.
    pub async fn accept_stream(&self) -> Result<QuicStream, QuicError> {
        let (send, recv) = self
            .conn
            .accept_bi()
            .await
            .map_err(|e| QuicError::Closed(CloseReason::from_quinn(&e).as_reason_string()))?;
        Ok(QuicStream::new(send, recv))
    }

    /// Waits until the underlying QUIC connection closes and returns the
    /// classified close reason.
    pub async fn closed(&self) -> CloseReason {
        let err = self.conn.closed().await;
        self.closed.store(true, Ordering::Release);
        CloseReason::from_quinn(&err)
    }

    /// Closes the QUIC connection with an explicit QUIC application error code
    /// and reason phrase, and shuts down the endpoint's UDP socket.
    pub fn close(&self, code: u32, reason: &str) {
        self.closed.store(true, Ordering::Release);
        let msg = if reason.is_empty() { "closed" } else { reason };
        self.conn.close(VarInt::from_u32(code), msg.as_bytes());
        self.endpoint.close(VarInt::from_u32(code), msg.as_bytes());
    }

    /// Gracefully closes the session with `APP_ERR_NORMAL_CLOSE` (`0x0000`).
    pub fn close_graceful(&self, reason: &str) {
        self.close(APP_ERR_NORMAL_CLOSE, reason);
    }

    /// Waits for the endpoint's UDP socket and close packets to drain cleanly.
    pub async fn wait_idle(&self) {
        self.endpoint.wait_idle().await;
    }
}

fn classify_dial_error(err: &quinn::ConnectionError, reject_slot: &RejectSlot) -> QuicError {
    if let Some(reason) = reject_slot.lock().ok().and_then(|g| g.clone()) {
        return match reason {
            SpkiRejectReason::SpkiMismatch | SpkiRejectReason::InvalidCertChain { .. } => {
                QuicError::SpkiMismatch(reason.to_string())
            }
            SpkiRejectReason::CertParseError(msg) => QuicError::SpkiMismatch(msg),
        };
    }
    match err {
        quinn::ConnectionError::TransportError(te) if is_crypto_error_code(u64::from(te.code)) => {
            QuicError::SpkiMismatch(err.to_string())
        }
        quinn::ConnectionError::ConnectionClosed(frame)
            if is_crypto_error_code(u64::from(frame.error_code)) =>
        {
            QuicError::SpkiMismatch(err.to_string())
        }
        quinn::ConnectionError::TimedOut => QuicError::DialTimeout(err.to_string()),
        other => QuicError::DialFailed(other.to_string()),
    }
}

/// Receive half of a bidirectional [`QuicStream`].
pub struct QuicRecvStream {
    recv: quinn::RecvStream,
}

impl QuicRecvStream {
    pub fn id(&self) -> u64 {
        u64::from(self.recv.id())
    }

    /// Sends a QUIC `STOP_SENDING` frame with the specified error code.
    pub fn stop(&mut self, code: u32) {
        let _ = self.recv.stop(VarInt::from_u32(code));
    }

    /// Awaits a peer stream reset error code, if any.
    pub async fn received_reset(&mut self) -> Result<Option<u64>, QuicError> {
        match self.recv.received_reset().await {
            Ok(Some(code)) => Ok(Some(code.into_inner())),
            Ok(None) => Ok(None),
            Err(e) => Err(QuicError::Closed(e.to_string())),
        }
    }
}

impl AsyncRead for QuicRecvStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.recv).poll_read(cx, buf)
    }
}

/// Send half of a bidirectional [`QuicStream`].
pub struct QuicSendStream {
    send: quinn::SendStream,
}

impl QuicSendStream {
    pub fn id(&self) -> u64 {
        u64::from(self.send.id())
    }

    /// Explicitly half-closes the write side (sends FIN) without affecting reads.
    pub fn finish(&mut self) -> Result<(), QuicError> {
        self.send.finish().map_err(|_| QuicError::StreamClosed)
    }

    /// Immediately aborts the write side with a QUIC `RESET_STREAM` frame.
    pub fn reset(&mut self, code: u32) {
        let _ = self.send.reset(VarInt::from_u32(code));
    }
}

impl AsyncWrite for QuicSendStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        quinn::SendStream::poll_write(Pin::new(&mut self.send), cx, buf).map_err(io::Error::from)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.send).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.send).poll_shutdown(cx)
    }
}

/// A bidirectional QUIC stream implementing [`AsyncRead`] + [`AsyncWrite`] with
/// explicit half-close (`finish`), `reset(code)`, and native QUIC backpressure.
pub struct QuicStream {
    send: QuicSendStream,
    recv: QuicRecvStream,
}

impl QuicStream {
    fn new(send: quinn::SendStream, recv: quinn::RecvStream) -> Self {
        Self {
            send: QuicSendStream { send },
            recv: QuicRecvStream { recv },
        }
    }

    /// QUIC stream identifier.
    pub fn id(&self) -> u64 {
        self.send.id()
    }

    /// Splits the stream into independent receive and send halves.
    pub fn into_split(self) -> (QuicRecvStream, QuicSendStream) {
        (self.recv, self.send)
    }

    /// Explicitly half-closes the write side (sends FIN) while keeping reads open.
    pub fn finish(&mut self) -> Result<(), QuicError> {
        self.send.finish()
    }

    /// Aborts both directions immediately with `code` (`RESET_STREAM` + `STOP_SENDING`).
    pub fn reset(&mut self, code: u32) {
        self.send.reset(code);
        self.recv.stop(code);
    }

    /// Aborts both directions with the default [`STREAM_ERR_RESET`] (`0x2001`).
    pub fn reset_default(&mut self) {
        self.reset(STREAM_ERR_RESET);
    }

    /// Aborts only the write direction with `code`.
    pub fn reset_write(&mut self, code: u32) {
        self.send.reset(code);
    }

    /// Aborts only the read direction with `code`.
    pub fn stop_read(&mut self, code: u32) {
        self.recv.stop(code);
    }
}

impl AsyncRead for QuicStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.recv).poll_read(cx, buf)
    }
}

impl AsyncWrite for QuicStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.send).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.send).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.send).poll_shutdown(cx)
    }
}
